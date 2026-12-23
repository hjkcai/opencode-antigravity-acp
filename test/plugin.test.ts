import type { LanguageModelV3CallOptions, LanguageModelV3Usage } from "@ai-sdk/provider"
import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DateTime, Effect } from "effect"
import {
  AgyNotFoundError,
  FALLBACK_MODELS,
  buildAgySpawnEnv,
  buildModelCatalog,
  discoverAcpModels,
  resolveAcpAuthMethod,
  resolveAgyBinary,
  type AcpDiscoveredModel,
  type AcpProcess,
  type AcpContentBlock,
  type AcpPromptResult,
  type AcpSessionUpdate,
} from "../src/acp-client.js"
import {
  ACP_COMPACTION_ID_OPTION,
  ACP_NATIVE_TOOL_ID_PREFIX,
  ACP_PROVIDER_ID,
  API_ERROR_ABORT_PATTERN,
  TEXT_ONLY_HANDOFF_HEADER,
  UNSAFE_INTERNAL_SIGNATURE,
  buildTextOnlyHandoffPromptBlocks,
  buildThinAcpPromptBlocks,
  extractSafeAcpContext,
  hasNonAcpAssistantHistory,
  hasUnseenNonAcpAssistantHistory,
  isSyntheticRestartAfterError,
  readAcpCompactionID,
  restoreAcpHistoryMarkers,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
  stripUnsafeInternalLines,
} from "../src/history-sanitizer.js"
import { McpRelayServer } from "../src/mcp-relay.js"
import { BackgroundShells } from "../src/background-shells.js"
import { readBackgroundTaskUpdates } from "../src/subagent-transcript.js"
import { elicitationToQuestions, parseQuestionToolAnswers } from "../src/question-bridge.js"
import { createAcpUserIdTag, markAcpSteerBoundary } from "../src/steering.js"
import { ACP_SUBAGENT_NOTICE_OPTION, ACP_SUBAGENT_RUN_OPTION, isAcpLocalNotice, SubagentSessions } from "../src/subagent-sessions.js"
import {
  SessionBridgeManager,
  quotaBucketForModel,
  resetSharedCatalogForTests,
} from "../src/session-bridge.js"

function makeMockCtx(initialStorage?: Record<string, unknown>) {
  const store = new Map<string, unknown>(Object.entries(initialStorage ?? {}))
  return {
    location: { directory: "/tmp/acp-test-dir" },
    storage: {
      get: (k: string) => Effect.succeed(store.get(k)),
      set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
      remove: (k: string) => Effect.sync(() => void store.delete(k)),
    },
    session: {
      get: () => Effect.succeed({ location: { directory: "/tmp/acp-test-dir" } }),
      context: () => Effect.succeed([]),
      synthetic: () => Effect.void,
      update: () => Effect.void,
    },
    permission: {
      assert: () => Effect.void,
    },
  } as any
}

async function readAllParts(stream: ReadableStream<any>) {
  const reader = stream.getReader()
  const parts: any[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for background warm")
    await new Promise((r) => setTimeout(r, 10))
  }
}

function withUserIds(headers: LanguageModelV3CallOptions["headers"], input: LanguageModelV3CallOptions["prompt"], ids: readonly string[], boundary = false): LanguageModelV3CallOptions {
  const providerOptions = {}
  const tag = createAcpUserIdTag(providerOptions)
  if (boundary) markAcpSteerBoundary(providerOptions)
  let cursor = 0
  const prompt = input.map((message) => message.role === "user"
    ? { ...message, content: [...message.content, { type: "text" as const, text: tag + ids[cursor++] }] }
    : message)
  return { prompt, headers, providerOptions: { "antigravity-acp": providerOptions } }
}

function captureAdditionalUsage(ctx: ReturnType<typeof makeMockCtx>, bridge: SessionBridgeManager, afterGenerate?: () => Promise<void>) {
  const recordings: LanguageModelV3Usage[] = []
  ctx.session.generate = ({ sessionID, prompt }: { sessionID: string; prompt: string }) => Effect.promise(async () => {
    const providerOptions = {}
    expect(bridge.prepareUsageRecording(sessionID, "antigravity-acp", prompt, providerOptions)).toBe(true)
    const result = await bridge.createLanguageModel("gemini-4-neon").doGenerate({
      prompt: [],
      headers: { "x-opencode-session-id": sessionID, "x-opencode-request-kind": "generate" },
      providerOptions: { "antigravity-acp": providerOptions },
    })
    recordings.push(result.usage)
    await afterGenerate?.()
    const receipt = result.content.find((item) => item.type === "text")
    return { text: receipt?.text }
  })
  return recordings
}

const mirrorNotice = { source: "subagent", childID: "ses_acp_child_fixture", state: "completed" }

describe("OpenCode Steer", () => {
  test("forwards OpenCode reports together on Steer while filtering the AGY mirror notice", async () => {
    const sid = "ses-mixed-reports"
    const headers = { "x-opencode-session-id": sid }
    const original = Promise.withResolvers<AcpPromptResult>()
    const requests: Array<readonly AcpContentBlock[]> = []
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => ({
        isClosed: false,
        initialize: async () => ({}), authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "agy-mixed" }),
        setModel: async () => {}, setMode: async () => {}, dispose: async () => {},
        prompt: (_id: string, blocks: readonly AcpContentBlock[]) => {
          requests.push(blocks)
          return requests.length === 1 ? original.promise : Promise.resolve({ stopReason: "end_turn" })
        },
      }) as AcpProcess,
    })
    const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] })
    const reports = [
      { id: "gpt", metadata: { source: "subagent", childID: "ses_gpt", state: "completed" }, text: '<background-result kind="subagent" sessionID="ses_gpt">Needs Revision\n完整报告</background-result>' },
      { id: "mirror", metadata: mirrorNotice, text: "Already delivered by AGY" },
      { id: "other", metadata: { source: "subagent", childID: "ses_other", state: "error" }, text: '<background-result kind="subagent" sessionID="ses_other" state="error">Failed</background-result>' },
    ]
    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const first = await lm.doStream(withUserIds(headers, [user("Review")], ["start"]))
      bridge.trackInboxInput(sid, "gpt", "steer")
      bridge.trackInboxInput(sid, "mirror", "steer")
      expect((await readAllParts(first.stream)).at(-1)?.finishReason.raw).toBe("steer")
      bridge.settleInboxInput(sid, "gpt", true)
      for (const report of reports) bridge.observeDeliveredSubagentNotice(sid, report.id, report.metadata)
      bridge.trackInboxInput(sid, "other", "steer")
      const forwarded = reports.filter((report) => !isAcpLocalNotice(report.metadata))
      const next = await lm.doStream(withUserIds(headers, [user("Review"), ...forwarded.map((r) => user(r.text))], ["start", ...forwarded.map((r) => r.id)], true))
      original.resolve({ stopReason: "end_turn" })
      await readAllParts(next.stream)
      expect(requests).toEqual([
        [{ type: "text", text: "Review" }],
        [{ type: "text", text: reports[0].text }, { type: "text", text: reports[2].text }],
      ])
    } finally {
      original.resolve({})
      await bridge.disposeAll()
    }
  })

  test.each(["none", "before reservation", "during reservation"])("delivers a subagent notice on the original ACP request (interaction: %s)", async (interaction) => {
    const original = Promise.withResolvers<AcpPromptResult>()
    const reservation = Promise.withResolvers<void>()
    const interactionChecked = Promise.withResolvers<void>()
    const ctx = makeMockCtx()
    let waiting = interaction === "before reservation"
    let settleInteraction: (() => void) | undefined
    let emitUpdate: ((sessionID: string, update: AcpSessionUpdate) => void) | undefined
    let boundaries = 0
    let prompts = 0
    ctx.session.synthetic = () => Effect.promise(() => {
      boundaries++
      return reservation.promise
    })
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: ({ onUpdate, onInteractionSettled }) => {
        settleInteraction = onInteractionSettled
        emitUpdate = onUpdate
        return {
          isClosed: false,
          get awaitingInteraction() {
            if (waiting && boundaries > 0) interactionChecked.resolve()
            return waiting
          },
          initialize: async () => ({}), authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "agy-notice" }),
          setModel: async () => {}, setMode: async () => {}, dispose: async () => {},
          prompt: () => { prompts++; return original.promise },
        } as AcpProcess
      },
    })
    const sid = "ses-notice"
    const headers = { "x-opencode-session-id": sid }
    const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "Start" }] }]
    const lm = bridge.createLanguageModel("gemini-4-neon")
    try {
      await bridge.setCodeMode(sid, false)
      const first = await lm.doStream(withUserIds(headers, prompt, ["original"]))
      bridge.trackInboxInput(sid, "notice-1", "steer")
      bridge.trackInboxInput(sid, "notice-2", "steer")
      if (interaction === "before reservation") {
        expect(boundaries).toBe(0)
        waiting = false
        settleInteraction?.()
      }
      if (interaction === "during reservation") waiting = true
      reservation.resolve()
      if (interaction === "during reservation") {
        await interactionChecked.promise
        waiting = false
        settleInteraction?.()
      }

      expect((await readAllParts(first.stream)).at(-1)?.finishReason.raw).toBe("steer")
      expect(boundaries).toBe(1)
      for (const id of ["notice-1", "notice-2", "notice-3"]) bridge.observeDeliveredSubagentNotice(sid, id, mirrorNotice)
      bridge.trackInboxInput(sid, "notice-3", "steer")
      const resumed = await lm.doStream({
        prompt,
        headers,
        providerOptions: { [ACP_PROVIDER_ID]: { [ACP_SUBAGENT_NOTICE_OPTION]: true } },
      })
      emitUpdate?.("agy-notice", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Continued" } })
      original.resolve({ stopReason: "end_turn" })
      const parts = await readAllParts(resumed.stream)
      expect(parts.find((part) => part.type === "text-delta")?.delta).toBe("Continued")
      expect(parts.at(-1)?.finishReason.raw).toBe("end_turn")
      expect(prompts).toBe(1)
      expect(boundaries).toBe(1)
    } finally {
      reservation.resolve()
      original.resolve({})
      await bridge.disposeAll()
    }
  })

  test("finishes the original stream when an interaction clears during final usage recording", async () => {
    const original = Promise.withResolvers<AcpPromptResult>()
    const reservation = Promise.withResolvers<void>()
    const interactionChecked = Promise.withResolvers<void>()
    const recordingStarted = Promise.withResolvers<void>()
    const recordingRelease = Promise.withResolvers<void>()
    const ctx = makeMockCtx()
    const acpID = "agy-notice-usage"
    let waiting = false
    let settleInteraction: (() => void) | undefined
    let emitUpdate: ((sessionID: string, update: AcpSessionUpdate) => void) | undefined
    ctx.session.synthetic = () => Effect.promise(() => reservation.promise)
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: ({ onUpdate, onInteractionSettled }) => {
        settleInteraction = onInteractionSettled
        emitUpdate = onUpdate
        return {
          isClosed: false,
          get awaitingInteraction() {
            if (waiting) interactionChecked.resolve()
            return waiting
          },
          initialize: async () => ({}), authenticate: async () => ({}),
          newSession: async () => ({ sessionId: acpID }),
          setModel: async () => {}, setMode: async () => {}, dispose: async () => {},
          prompt: () => original.promise,
        } as AcpProcess
      },
    })
    const sid = "ses-notice-usage"
    const recordings = captureAdditionalUsage(ctx, bridge, () => {
      recordingStarted.resolve()
      return recordingRelease.promise
    })
    try {
      await bridge.setCodeMode(sid, false)
      const first = await bridge.createLanguageModel("gemini-4-neon").doStream({
        headers: { "x-opencode-session-id": sid },
        prompt: [{ role: "user", content: [{ type: "text", text: "Start" }] }],
      })
      bridge.trackInboxInput(sid, "notice", "steer")
      waiting = true
      reservation.resolve()
      await interactionChecked.promise
      emitUpdate?.(acpID, { sessionUpdate: "usage_update", used: 20 })
      original.resolve({ stopReason: "end_turn", usage: { inputTokens: 25, outputTokens: 5, cachedReadTokens: 50, totalTokens: 80 } })
      await recordingStarted.promise
      waiting = false
      settleInteraction?.()
      recordingRelease.resolve()
      expect((await readAllParts(first.stream)).at(-1)?.finishReason.raw).toBe("end_turn")
      expect(recordings).toHaveLength(1)
      expect(bridge.getState(sid).busy).toBe(false)
    } finally {
      reservation.resolve()
      original.resolve({})
      recordingRelease.resolve()
      await bridge.disposeAll()
    }
  })

  test.skipIf(process.platform !== "linux")("does not let a delayed child card close the stream after Steer takes over", async () => {
    const original = Promise.withResolvers<AcpPromptResult>()
    const steered = Promise.withResolvers<AcpPromptResult>()
    const boundary = Promise.withResolvers<void>()
    const childCreation = Promise.withResolvers<void>()
    const ctx = makeMockCtx()
    ctx.session.synthetic = () => Effect.promise(() => boundary.promise)
    ctx.session.create = () => Effect.promise(() => childCreation.promise)
    let childPrompted = false
    ctx.session.prompt = () => Effect.sync(() => { childPrompted = true })
    let requests = 0
    const acpID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    let update: (id: string, update: AcpSessionUpdate) => void = () => {}
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: ({ onUpdate }) => {
        if (onUpdate) update = onUpdate
        return {
          isClosed: false,
          initialize: async () => ({}), authenticate: async () => ({}),
          newSession: async () => ({ sessionId: acpID }),
          setModel: async () => {}, setMode: async () => {},
          dispose: async () => {},
          prompt: () => ++requests === 1 ? original.promise : steered.promise,
        } as AcpProcess
      },
    })
    const sid = "ses-child-steer"
    const headers = { "x-opencode-session-id": sid }
    const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    try {
      const first = await lm.doStream(withUserIds(headers, [user("start")], ["original"]))
      update(acpID, { sessionUpdate: "tool_call", toolCallId: "call_child", name: "invoke_subagent", status: "completed", rawInput: { Role: "Check", Prompt: "Read the fixture", TypeName: "research" } })
      bridge.trackInboxInput(sid, "steer", "steer")
      original.resolve({ stopReason: "end_turn" })
      await Promise.resolve()
      boundary.resolve()
      expect((await readAllParts(first.stream)).at(-1)?.finishReason.raw).toBe("steer")
      bridge.settleInboxInput(sid, "steer", true)
      const next = await lm.doStream(withUserIds(headers, [user("start"), user("keep going")], ["original", "steer"]))
      const result = readAllParts(next.stream)
      childCreation.resolve()
      await waitFor(() => childPrompted)
      expect(bridge.getState(sid).busy).toBe(true)
      update(acpID, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Continued after creating the child" } })
      steered.resolve({ stopReason: "end_turn" })
      const parts = await result
      expect(parts.some((part) => part.type === "text-delta" && part.delta === "Continued after creating the child")).toBe(true)
      expect(parts.filter((part) => part.type === "tool-call")).toHaveLength(1)
      expect(requests).toBe(2)
    } finally {
      boundary.resolve()
      childCreation.resolve()
      original.resolve({})
      steered.resolve({})
      await bridge.disposeAll()
    }
  })

  test("rebinds a running ACP shell, batches delivered user messages and retains both usages", async () => {
    const original = Promise.withResolvers<AcpPromptResult>()
    const steered = Promise.withResolvers<AcpPromptResult>()
    const requests: Array<{ id: string; blocks: readonly AcpContentBlock[] }> = []
    let update: (id: string, update: AcpSessionUpdate) => void = () => {}
    let cancelled = 0
    const ctx = makeMockCtx()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: ({ onUpdate }) => {
        if (onUpdate) update = onUpdate
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "agy-steer" }),
          setModel: async () => {},
          setMode: async () => {},
          cancel: async () => { cancelled++; return true },
          closeSession: async () => {},
          dispose: async () => {},
          prompt: (id: string, blocks: readonly AcpContentBlock[]) => {
            requests.push({ id, blocks })
            return requests.length === 1 ? original.promise : steered.promise
          },
        } as AcpProcess
      },
    })
    const recordings = captureAdditionalUsage(ctx, bridge)
    const sid = "ses-steer"
    const headers = { "x-opencode-session-id": sid }
    const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    try {
      await bridge.setCodeMode(sid, false)
      const first = await lm.doStream(withUserIds(headers, [user("start")], ["original"]))
      update("agy-steer", { sessionUpdate: "tool_call", toolCallId: "shell", name: "run_command", kind: "execute", status: "in_progress", rawInput: { CommandLine: "sleep 1" } })
      bridge.trackInboxInput(sid, "withdrawn", "steer")
      const firstParts = await readAllParts(first.stream)
      expect(firstParts.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "steer" } })
      expect(firstParts.filter((part) => part.toolName === "shell")).toMatchObject([
        { type: "tool-call", providerExecuted: true, toolCallId: ACP_NATIVE_TOOL_ID_PREFIX + "shell" },
        { type: "tool-result", isError: false, toolCallId: ACP_NATIVE_TOOL_ID_PREFIX + "shell" },
      ])
      bridge.settleInboxInput(sid, "withdrawn", false)
      const resumed = await lm.doStream(withUserIds(headers, [user("start")], ["original"], true))
      expect(requests).toHaveLength(1)
      bridge.trackInboxInput(sid, "queued", "steer")
      expect((await readAllParts(resumed.stream)).at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "steer" } })
      bridge.changeInboxDelivery(sid, "queued", "queue")
      const afterQueue = await lm.doStream(withUserIds(headers, [user("start")], ["original"], true))
      expect(requests).toHaveLength(1)
      bridge.trackInboxInput(sid, "original", "steer")
      expect(bridge.getState(sid).busy).toBe(true)
      bridge.changeInboxDelivery(sid, "queued", "steer")
      bridge.trackInboxInput(sid, "no-longer-pending", "steer")
      bridge.settleInboxInput(sid, "no-longer-pending", false)
      bridge.trackInboxInput(sid, "subagent-notice", "steer")
      bridge.trackInboxInput(sid, "second", "steer")
      expect((await readAllParts(afterQueue.stream)).at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "steer" } })
      bridge.observeDeliveredSubagentNotice(sid, "subagent-notice", mirrorNotice)
      bridge.settleInboxInput(sid, "queued", true)
      bridge.settleInboxInput(sid, "second", true)
      const next = await lm.doStream(withUserIds(headers, [user("start"), user("same text"), user("same text")], ["original", "queued", "second"]))
      expect(requests).toEqual([
        { id: "agy-steer", blocks: [{ type: "text", text: "start" }] },
        { id: "agy-steer", blocks: [{ type: "text", text: "same text" }, { type: "text", text: "same text" }] },
      ])
      original.resolve({ stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 200, thoughtTokens: 9, totalTokens: 320 } })
      await Promise.resolve()
      expect(bridge.getState(sid).busy).toBe(true)
      update("agy-steer", { sessionUpdate: "tool_call_update", toolCallId: "shell", name: "run_command", status: "completed", rawOutput: "done" })
      update("agy-steer", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "steered" } })
      update("agy-steer", { sessionUpdate: "usage_update", used: 245 })
      steered.resolve({ stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 15, cachedReadTokens: 350, thoughtTokens: 4, totalTokens: 415 } })
      const parts = await readAllParts(next.stream)
      expect(parts.filter((part) => part.type === "tool-result")).toHaveLength(1)
      expect(parts.find((part) => part.type === "text-delta")?.delta).toBe("steered")
      expect(recordings).toMatchObject([{
        inputTokens: { noCache: 100, cacheRead: 370, total: 470 },
        outputTokens: { total: 20, text: 11, reasoning: 9 },
      }])
      expect(parts.at(-1)).toMatchObject({ type: "finish", usage: {
        inputTokens: { noCache: 50, cacheRead: 180, total: 230 },
        outputTokens: { total: 15, text: 11, reasoning: 4 },
      } })
      expect(requests).toHaveLength(2)
      expect(cancelled).toBe(0)
    } finally {
      original.resolve({})
      steered.resolve({})
      await bridge.disposeAll()
    }
  })

  test("forwards all delivered inputs and their attachments on the first ACP request", async () => {
    const sent: Array<readonly AcpContentBlock[]> = []
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "agy-cold" }),
        setModel: async () => {},
        setMode: async () => {},
        dispose: async () => {},
        prompt: async (_id: string, blocks: readonly AcpContentBlock[]) => {
          sent.push(blocks)
          return { stopReason: "end_turn" }
        },
      }) as AcpProcess,
    })
    const sid = "ses-cold-steer"
    try {
      expect(bridge.hasSession(sid)).toBe(false)
      for (const id of ["first", "second"]) {
        bridge.trackInboxInput(sid, id, "steer")
        bridge.settleInboxInput(sid, id, true)
      }
      await bridge.setCodeMode(sid, false)
      const options = withUserIds({ "x-opencode-session-id": sid }, [
        { role: "user", content: [{ type: "text", text: "earlier" }, { type: "file", data: new Uint8Array([1, 2, 3]), mediaType: "image/png" }] },
        { role: "user", content: [{ type: "text", text: "later" }] },
      ], ["first", "second"])
      const response = await bridge.createLanguageModel("gemini-4-neon").doStream(options)
      await readAllParts(response.stream)
      expect(sent).toEqual([[{ type: "text", text: "earlier" }, { type: "image", data: "AQID", mimeType: "image/png" }, { type: "text", text: "later" }]])
    } finally {
      await bridge.disposeAll()
    }
  })
})

describe("resolveAgyBinary & missing binary handling", () => {
  test("respects AGY_BIN env override", () => {
    expect(resolveAgyBinary({ AGY_BIN: " /custom/path/agy " })).toBe("/custom/path/agy")
  })

  test("finds executable agy on PATH when present", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bin-test-"))
    try {
      const fakeBin = path.join(tmpDir, process.platform === "win32" ? "agy.exe" : "agy")
      fs.writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n")
      fs.chmodSync(fakeBin, 0o755)
      expect(resolveAgyBinary({ PATH: tmpDir })).toBe(fakeBin)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("discoverAcpModels throws AgyNotFoundError on missing binary", async () => {
    await expect(
      discoverAcpModels("/tmp", { binaryPath: "/nonexistent/path/agy-missing-bin" }),
    ).rejects.toBeInstanceOf(AgyNotFoundError)
  })
})

describe("McpRelayServer", () => {
  test("supports start -> stop -> start, concurrent stop, auth, and tool scrubbing", async () => {
    const relay = new McpRelayServer({
      getTools: () => [
        {
          name: "mcp_oc_execute",
          description: "Run JS code.\ntools.opencode.session_move({})\nSafe tool line.",
          inputSchema: { type: "object", properties: { code: { type: "string" } } },
        },
      ],
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
    })

    expect(() => relay.urlForSession("s1")).toThrow(/McpRelayServer has not started/)

    await relay.start()
    const url1 = relay.urlForSession("s1")
    expect(url1).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/s1$/)

    const unauth = await fetch(url1, { method: "POST", body: "{}" })
    expect(unauth.status).toBe(401)

    const listRes = await fetch(url1, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${relay.token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    })
    expect(listRes.status).toBe(200)
    const listJson = (await listRes.json()) as any
    const desc = listJson.result.tools[0].description as string
    expect(UNSAFE_INTERNAL_SIGNATURE.test(desc)).toBe(false)
    expect(desc).toContain("Safe tool line.")

    await relay.stop()
    expect(() => relay.urlForSession("s1")).toThrow(/McpRelayServer has not started/)

    await relay.start()
    const url2 = relay.urlForSession("s1")
    expect(url2).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/s1$/)
    await relay.stop()

    const startP = relay.start()
    const stopP = relay.stop()
    await Promise.allSettled([startP, stopP])
    expect(() => relay.urlForSession("s1")).toThrow(/McpRelayServer has not started/)
  })
})

describe("SessionBridgeManager native ACP tool results", () => {
  test.skipIf(process.platform !== "linux")("rejects ambiguous mirrors and coordinates concurrent first-time message recovery", async () => {
    const brain = fs.mkdtempSync(path.join(os.tmpdir(), "agy-message-ownership-"))
    const acpParent = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    const children = ["bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", "cccccccc-cccc-cccc-cccc-cccccccccccc"]
    const launch = { Role: "Same reviewer", TypeName: "research", Prompt: "Same request" }
    const launches = [{ role: launch.Role, agent: launch.TypeName, prompt: launch.Prompt }, { role: launch.Role, agent: launch.TypeName, prompt: launch.Prompt }]
    const opened: Array<{ id: string; parentID: string; title: string; metadata?: Record<string, unknown> }> = []
    const prompts: Array<{ sessionID: string; text: string; metadata: Record<string, unknown> }> = []
    const ctx = makeMockCtx()
    ctx.session.create = (input: typeof opened[number]) => Effect.sync(() => { opened.push(input) })
    ctx.session.get = ({ sessionID }: { sessionID: string }) => Effect.sync(() => {
      const session = opened.find((entry) => entry.id === sessionID)
      if (!session) throw new Error("Missing fixture session")
      return session
    })
    ctx.session.update = ({ sessionID, metadata }: { sessionID: string; metadata: Record<string, unknown> }) => Effect.sync(() => {
      const session = opened.find((entry) => entry.id === sessionID)
      if (session) session.metadata = metadata
    })
    ctx.session.list = ({ parentID }: { parentID: string }) => Effect.succeed({ data: opened.filter((entry) => entry.parentID === parentID), cursor: {} })
    ctx.session.prompt = (input: typeof prompts[number]) => Effect.sync(() => { prompts.push(input) })
    const sessions = new SubagentSessions(ctx, brain)
    const signal = new AbortController().signal
    const writeRecord = (filename: string, value: unknown) => {
      fs.mkdirSync(path.dirname(filename), { recursive: true })
      fs.writeFileSync(filename, JSON.stringify(value))
    }
    try {
      for (const [index, nativeChild] of children.entries()) {
        writeRecord(path.join(brain, acpParent, ".system_generated", "subagents", `${nativeChild}.json`), { conversationId: nativeChild, subagentDescriptor: { role: launch.Role, typeName: launch.TypeName } })
        const mailbox = path.join(brain, nativeChild, ".system_generated", "messages")
        writeRecord(path.join(mailbox, "dddddddd-dddd-dddd-dddd-dddddddddddd.json"), {
          sender: acpParent, recipient: nativeChild, content: launch.Prompt,
          sourceMetadata: { tool: { conversationId: acpParent, toolCall: { name: "invoke_subagent", id: "call_launch", argumentsJson: JSON.stringify({ Subagents: [launch, launch] }) } } },
        })
        for (const [offset, filename] of ["eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee.json", "ffffffff-ffff-ffff-ffff-ffffffffffff.json"].entries()) {
          writeRecord(path.join(mailbox, filename), {
            sender: acpParent, recipient: nativeChild, content: `Message ${offset}`, timestamp: "2026-11-26T14:39:37Z", priority: "MESSAGE_PRIORITY_HIGH",
            sourceMetadata: { tool: { conversationId: acpParent, toolCall: { name: "send_message", id: `call_send_${offset}` } } },
          })
        }
        await sessions.create("ses-ambiguous-parent", { parentID: acpParent, callID: "call_launch", launches, index }, "gemini-4-neon", signal)
      }
      expect(opened).toHaveLength(2)
      expect(prompts).toHaveLength(2)
      await sessions.stop(opened[1].id)
      for (const recipient of children) {
        expect(await sessions.send("ses-ambiguous-parent", acpParent, "call_send_0", { Recipient: recipient, Message: "Message 0" }, "gemini-4-neon", signal)).toBeUndefined()
      }
      expect(opened).toHaveLength(2)
      expect(prompts).toHaveLength(2)

      const cards = await Promise.all([0, 1].map((index) => sessions.send("ses-new-parent", acpParent, `call_send_${index}`, { Recipient: children[0], Message: `Message ${index}` }, "gemini-4-neon", signal)))
      expect(cards[0]?.sessionID).toBeDefined()
      expect(cards[0]?.sessionID).toBe(cards[1]?.sessionID)
      expect(opened.filter((session) => session.parentID === "ses-new-parent")).toHaveLength(1)
      expect(prompts.filter((prompt) => prompt.sessionID === cards[0]?.sessionID).map((prompt) => prompt.text)).toEqual([launch.Prompt, "Message 0", "Message 1"])

      const sibling = await sessions.send("ses-new-parent", acpParent, "call_send_0", { Recipient: children[1], Message: "Message 0" }, "gemini-4-neon", signal)
      expect(sibling?.sessionID).toBeDefined()
      expect(sibling?.sessionID).not.toBe(cards[0]?.sessionID)
    } finally {
      sessions.dispose()
      fs.rmSync(brain, { recursive: true })
    }
  })

  test.skipIf(process.platform !== "linux")("reuses a legacy child for send_message and projects only its continuation", async () => {
    const brain = fs.mkdtempSync(path.join(os.tmpdir(), "agy-send-message-"))
    const parentID = "ses-send-parent"
    const childID = "ses_acp_child_legacy"
    const acpParent = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    const acpChild = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
    const launch = { Role: "Reviewer", TypeName: "research", Prompt: "Initial request", Model: "flash" }
    const delivered = "Continue the check"
    const timestamp = "2026-11-26T14:39:37Z"
    const childData = path.join(brain, acpChild, ".system_generated")
    const writeRecord = (filename: string, value: unknown) => {
      fs.mkdirSync(path.dirname(filename), { recursive: true })
      fs.writeFileSync(filename, JSON.stringify(value))
    }
    const prompts: Array<{ sessionID: string; text: string; metadata: Record<string, unknown>; delivery: string }> = []
    const ctx = makeMockCtx()
    let created = 0
    let metadata: Record<string, unknown> = { unrelated: "Keep inherited metadata" }
    ctx.session.get = () => Effect.succeed({ id: childID, parentID, title: "Reviewer · legacy", metadata })
    ctx.session.list = () => Effect.succeed({ data: [], cursor: {} })
    ctx.session.context = ({ sessionID }: { sessionID: string }) => Effect.succeed(sessionID === parentID ? [{
      type: "assistant", content: [{ type: "tool", id: ACP_NATIVE_TOOL_ID_PREFIX + "call_launch", name: "subagent", state: { input: { agent: "research", prompt: launch.Prompt, sessionID: childID } } }],
    }] : [])
    ctx.session.update = (input: { metadata: Record<string, unknown> }) => Effect.sync(() => { metadata = input.metadata })
    ctx.session.create = () => Effect.sync(() => { created++ })
    ctx.session.prompt = (input: typeof prompts[number]) => Effect.sync(() => { prompts.push(input) })
    const sessions = new SubagentSessions(ctx, brain)
    try {
      writeRecord(path.join(brain, acpParent, ".system_generated", "subagents", `${acpChild}.json`), { conversationId: acpChild, subagentDescriptor: { role: launch.Role, typeName: launch.TypeName } })
      for (const [filename, name, id, content] of [
        ["cccccccc-cccc-cccc-cccc-cccccccccccc.json", "invoke_subagent", "call_launch", launch.Prompt],
        ["dddddddd-dddd-dddd-dddd-dddddddddddd.json", "send_message", "call_continue", delivered],
      ]) {
        writeRecord(path.join(childData, "messages", filename), {
          sender: acpParent, recipient: acpChild, content, timestamp, priority: "MESSAGE_PRIORITY_HIGH",
          sourceMetadata: { tool: { conversationId: acpParent, toolCall: { id, name, argumentsJson: JSON.stringify(launch) } } },
        })
      }
      const steps = [
        { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: `[Message] sender=${acpParent} priority=MESSAGE_PRIORITY_HIGH content=Initial request` },
        { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Original answer" },
        { step_index: 2, type: "SYSTEM_MESSAGE", status: "DONE", content: `[Message] timestamp=${timestamp} sender=${acpParent} priority=MESSAGE_PRIORITY_HIGH content=${delivered}\n</SYSTEM_MESSAGE>` },
        { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command", args: { CommandLine: '"du -sh /fixture"' } }] },
        { step_index: 4, type: "GENERIC", status: "RUNNING", content: "Background command" },
        { step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", content: "Continuation answer" },
        { step_index: 6, type: "SYSTEM_MESSAGE", status: "DONE", content: `[Message] sender=${acpParent} priority=MESSAGE_PRIORITY_HIGH content=A later request` },
        { step_index: 7, type: "PLANNER_RESPONSE", status: "DONE", content: "A later answer" },
      ]
      const log = path.join(childData, "logs", "transcript.jsonl")
      const taskID = `${acpChild}/task-4`
      writeRecord(path.join(childData, "messages", `${crypto.randomUUID()}.json`), {
        sender: taskID, recipient: acpChild, content: `Task id "${taskID}" was canceled with result:\nTool execution was canceled`,
        sourceMetadata: { tool: { conversationId: acpChild, stepIndex: 4, toolCall: { name: "run_command" } } },
      })
      fs.mkdirSync(path.dirname(log), { recursive: true })
      fs.writeFileSync(log, steps.map((step) => JSON.stringify(step) + "\n").join(""))
      const parentRequest = new AbortController()
      const [card, repeated] = await Promise.all([0, 1].map(() => sessions.send(parentID, acpParent, "call_continue", { Recipient: acpChild, Message: delivered }, "gemini-4-neon", parentRequest.signal)))
      expect(card).toMatchObject({ sessionID: childID, description: "Reviewer · legacy", prompt: delivered, created: false })
      expect(repeated?.sessionID).toBe(childID)
      expect(created).toBe(0)
      expect(prompts).toMatchObject([{ sessionID: childID, text: delivered, delivery: "queue" }])
      expect(prompts).toHaveLength(1)
      expect(metadata.unrelated).toBe("Keep inherited metadata")
      const runID = String(prompts[0].metadata[ACP_SUBAGENT_RUN_OPTION])
      parentRequest.abort()
      const stream = sessions.stream(childID, runID)
      if (!stream) throw new Error("Continuation stream was not registered")
      const parts = await readAllParts(stream)
      expect(parts.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["Continuation answer"])
      expect(parts.filter((part) => part.type === "tool-call")).toMatchObject([{ toolName: "shell", providerExecuted: true }])
      expect(parts.find((part) => part.type === "tool-result")).toMatchObject({ isError: true, result: expect.stringContaining("Tool execution was canceled") })

      sessions.dispose()
      ctx.session.context = ({ sessionID }: { sessionID: string }) => Effect.succeed(sessionID === childID ? [
        { type: "user", text: delivered, metadata: prompts[0].metadata },
        { type: "assistant", content: [
          { type: "text", text: "Continuation ", native: { acpTranscriptRun: runID, acpTranscriptPart: "text_5" } },
          { type: "tool", id: ACP_NATIVE_TOOL_ID_PREFIX + "child_3_0", native: { acpTranscriptRun: runID, acpTranscriptPart: ACP_NATIVE_TOOL_ID_PREFIX + "child_3_0", acpTranscriptToolFinal: true }, state: { status: "error" } },
        ] },
      ] : [])
      ctx.session.list = () => Effect.succeed({ data: [{ id: childID, metadata }], cursor: {} })
      const restored = new SubagentSessions(ctx, brain)
      try {
        const resumed = await restored.restoreStream(childID, runID)
        if (!resumed) throw new Error("The unfinished run was not restored after reload")
        const remaining = await readAllParts(resumed)
        expect(remaining.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["answer"])
        expect(remaining.some((part) => part.type === "tool-call")).toBe(false)
        expect(remaining.at(-1)).toMatchObject({ providerMetadata: { [ACP_PROVIDER_ID]: { acpTranscriptComplete: runID } } })

        let releaseHistory!: () => void
        let historyStarted!: () => void
        const historyGate = new Promise<void>((resolve) => { releaseHistory = resolve })
        const readingHistory = new Promise<void>((resolve) => { historyStarted = resolve })
        ctx.session.context = () => Effect.promise(async () => {
          historyStarted()
          await historyGate
          return [{ type: "user", text: delivered, metadata: prompts[0].metadata, time: { created: { epochMilliseconds: Date.now() - 1000 } } }]
        })
        const cancelling = new SubagentSessions(ctx, brain)
        try {
          const recovering = cancelling.restoreStream(childID, runID)
          await readingHistory
          await cancelling.stop(parentID, true)
          releaseHistory()
          expect(await recovering).toBeUndefined()
          expect(await cancelling.restoreStream(childID, runID)).toBeUndefined()
          expect(prompts).toHaveLength(1)
          await cancelling.dispose()
          const afterCancelReload = new SubagentSessions(ctx, brain)
          try {
            expect(await afterCancelReload.restoreStream(childID, runID)).toBeUndefined()
          } finally {
            await afterCancelReload.dispose()
          }
        } finally {
          releaseHistory()
          await cancelling.dispose()
        }

        ctx.session.context = ({ sessionID }: { sessionID: string }) => Effect.succeed(sessionID === childID ? [
          { type: "user", text: delivered, metadata: prompts[0].metadata },
          { type: "assistant", native: { acpTranscriptComplete: runID } },
        ] : [])
        expect((await restored.send(parentID, acpParent, "call_continue", { Recipient: acpChild, Message: delivered }, "gemini-4-neon", new AbortController().signal))?.sessionID).toBe(childID)
        expect(created).toBe(0)
        expect(prompts).toHaveLength(1)
        expect(restored.stream(childID, runID)).toBeUndefined()
      } finally {
        restored.dispose()
      }
    } finally {
      sessions.dispose()
      fs.rmSync(brain, { recursive: true })
    }
  })

  test.skipIf(process.platform !== "linux")("links distinct child sessions and keeps their notices out of ACP", async () => {
    const parent = "ses-subagent-parent"
    const acpParent = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    const paths = fs.mkdtempSync(path.join(os.tmpdir(), "agy-child-bridge-"))
    const opened: { id: string; parentID: string; title: string }[] = []
    const childPrompts: { sessionID: string; text: string }[] = []
    const ctx = makeMockCtx()
    ctx.session.create = (input: typeof opened[number]) => Effect.sync(() => { opened.push(input) })
    ctx.session.prompt = (input: typeof childPrompts[number]) => Effect.sync(() => { childPrompts.push(input) })
    let promptCount = 0
    const bridge = new SessionBridgeManager(ctx, paths, undefined, {
      subagentBrain: paths,
      createProc: ({ onUpdate }) => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: acpParent }),
        setModel: async () => {},
        setMode: async () => {},
        closeSession: async () => {},
        dispose: async () => {},
        prompt: async () => {
          promptCount++
          onUpdate?.(acpParent, { sessionUpdate: "tool_call", toolCallId: "call_children", name: "invoke_subagent", status: "in_progress" })
          onUpdate?.(acpParent, { sessionUpdate: "tool_call_update", toolCallId: "call_children", status: "completed" })
          onUpdate?.(acpParent, { sessionUpdate: "tool_call_update", toolCallId: "call_children", rawInput: { Subagents: [
            { Role: "Review", Prompt: "Look at A", TypeName: "research", Model: "flash" },
            { Role: "Review", Prompt: "Look at B", TypeName: "research", Model: "flash" },
          ] } })
          return { stopReason: "end_turn" }
        },
      } as AcpProcess),
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    try {
      const parentRequest = { prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "Delegate two checks" }] }], headers: { "x-opencode-session-id": parent } }
      const parts = await readAllParts((await lm.doStream(parentRequest)).stream)
      expect(opened.map((session) => session.parentID)).toEqual([parent, parent])
      expect(new Set(opened.map((session) => session.title)).size).toBe(2)
      expect(childPrompts).toMatchObject(opened.map((session, index) => ({ sessionID: session.id, text: `Look at ${index ? "B" : "A"}`, delivery: "queue" })))
      expect(parts.filter((part) => part.type === "tool-call" && part.toolName === "subagent").map((part) => [part.toolName, part.providerExecuted, JSON.parse(part.input)])).toEqual(
        opened.map((session, index) => ["subagent", true, { agent: "research", description: session.title, model: "flash", prompt: childPrompts[index].text, sessionID: session.id }]),
      )

      const child = (await lm.doStream({ prompt: [], headers: { "x-opencode-session-id": opened[0].id } })).stream
      const reader = child.getReader()
      expect((await reader.read()).value?.type).toBe("stream-start")
      await bridge.handleInterrupt(parent)
      const notice = await readAllParts((await lm.doStream({ ...parentRequest, providerOptions: { "antigravity-acp": { [ACP_SUBAGENT_NOTICE_OPTION]: true } } })).stream)
      expect(notice.at(-1)?.finishReason.raw).toBe("acp_subagent_notice")
      await bridge.deleteSession(parent)
      expect((await reader.read()).value?.type).toBe("text-start")
      expect((await reader.read()).value).toMatchObject({ type: "text-delta", delta: "Stopped following the local Antigravity transcript." })
      await reader.cancel()
      expect(promptCount).toBe(1)
    } finally {
      await bridge.disposeAll()
      fs.rmSync(paths, { recursive: true })
    }
  })

  async function streamToolUpdates(updates: readonly AcpSessionUpdate[], requestKind = "primary") {
    const ctx = makeMockCtx({ "antigravity-acp:session:ses-native-tools": "acp-native-tools" })
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: ({ onUpdate }) => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-native-tools" }),
        resumeSession: async ({ sessionId }: Parameters<AcpProcess["resumeSession"]>[0]) => ({ sessionId }),
        setModel: async () => {},
        setMode: async () => {},
        notifyCancel: () => {},
        dispose: async () => {},
        prompt: async (sessionId: string) => {
          for (const update of updates) onUpdate?.(sessionId, update)
          return { stopReason: "end_turn" }
        },
      } as any),
    })
    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const { stream } = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Check the tool result" }] }],
        headers: { "x-opencode-session-id": "ses-native-tools", "x-opencode-request-kind": requestKind },
      })
      return await readAllParts(stream)
    } finally {
      await bridge.disposeAll()
    }
  }

  test("opens two identical shell commands before either result and settles them in reverse order", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "a", name: "run_command", status: "in_progress", rawInput: { CommandLine: "pwd" } },
      { sessionUpdate: "tool_call", toolCallId: "b", name: "run_command", status: "pending" },
      { sessionUpdate: "tool_call_update", toolCallId: "b", status: "in_progress", rawInput: { CommandLine: "pwd" } },
      { sessionUpdate: "tool_call_update", toolCallId: "b", status: "completed", rawOutput: "second" },
      { sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed", rawOutput: "first" },
    ])
    expect(parts.filter((part) => part.toolName === "shell").map((part) => [part.type, part.toolCallId])).toEqual([
      ["tool-call", ACP_NATIVE_TOOL_ID_PREFIX + "a"], ["tool-call", ACP_NATIVE_TOOL_ID_PREFIX + "b"],
      ["tool-result", ACP_NATIVE_TOOL_ID_PREFIX + "b"], ["tool-result", ACP_NATIVE_TOOL_ID_PREFIX + "a"],
    ])
  })

  test("keeps the announced tool name on terminal updates with an omitted or changed name", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "read", name: "read_file", status: "pending", rawInput: { Path: "/project/a.txt" } },
      { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", status: "in_progress", rawInput: { CommandLine: "pwd" } },
      { sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed", rawOutput: "file text" },
      { sessionUpdate: "tool_call_update", toolCallId: "run", name: "read_file", status: "failed", rawOutput: "command failed" },
    ])

    const calls = parts.filter((p) => p.type === "tool-call")
    expect(calls.map((p) => [p.toolCallId, p.toolName])).toEqual([
      [ACP_NATIVE_TOOL_ID_PREFIX + "run", "shell"],
      [ACP_NATIVE_TOOL_ID_PREFIX + "read", "read"],
    ])
    const results = parts.filter((p) => p.type === "tool-result")
    expect(results.map((p) => [p.toolCallId, p.toolName, p.result, p.isError])).toEqual([
      [ACP_NATIVE_TOOL_ID_PREFIX + "read", "read", { type: "content", value: [{ type: "text", text: "file text" }] }, false],
      [ACP_NATIVE_TOOL_ID_PREFIX + "run", "shell", "command failed", true],
    ])
  })

  test("marks an unfinished tool as unknown with its original name when the turn ends", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", status: "pending", rawInput: { CommandLine: "pwd" } },
      { sessionUpdate: "tool_call_update", toolCallId: "run", status: "in_progress", kind: "execute" },
    ])

    const results = parts.filter((p) => p.type === "tool-result")
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      toolCallId: ACP_NATIVE_TOOL_ID_PREFIX + "run",
      toolName: "shell",
      result: "ACP did not report a final status for this tool call.",
      isError: true,
    })
    expect(parts.at(-1)?.finishReason?.unified).toBe("stop")
  })

  test("uses the result when the initial tool call already reports a terminal status", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "read", kind: "read", status: "completed", locations: [{ path: "/project/a.txt" }], rawOutput: "file text" },
    ])

    const results = parts.filter((p) => p.type === "tool-result")
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      toolCallId: ACP_NATIVE_TOOL_ID_PREFIX + "read",
      toolName: "read",
      result: { type: "content", value: [{ type: "text", text: "file text" }] },
      isError: false,
    })
  })

  test("renders the actual ACP file diffs even when rawOutput is empty", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "edit", name: "edit_file", kind: "edit", status: "in_progress", rawInput: { Path: "/project/a.txt", Target: "old", Replacement: "new" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Applying the change" } },
      { sessionUpdate: "tool_call_update", toolCallId: "edit", status: "completed", rawOutput: {}, content: [
        { type: "diff", path: "/project/a.txt", oldText: "before\nold\n", newText: "before\nnew\n" },
        { type: "diff", path: "/project/b.txt", oldText: "removed\n", newText: "" },
      ] },
      { sessionUpdate: "tool_call", toolCallId: "write", name: "write_to_file", status: "completed", content: [
        { type: "diff", path: "/project/c.txt", oldText: null, newText: "created\n" },
      ] },
      { sessionUpdate: "tool_call", toolCallId: "overwrite", name: "write_to_file", status: "in_progress", rawInput: { Path: "/project/d.txt", Content: "after\n" } },
      { sessionUpdate: "tool_call_update", toolCallId: "overwrite", status: "completed", content: [
        { type: "diff", path: "/project/d.txt", oldText: "before\n", newText: "after\n" },
      ] },
    ])

    expect(parts.some((p) => p.type === "reasoning-delta")).toBe(false)
    const calls = parts.filter((p) => p.type === "tool-call")
    expect(calls.map((p) => [p.toolName, JSON.parse(p.input)])).toEqual([
      ["edit", { path: "/project/a.txt", oldString: "before\nold\n", newString: "before\nnew\n" }],
      ["edit", { path: "/project/b.txt", oldString: "removed\n", newString: "" }],
      ["write", { path: "/project/c.txt", content: "created\n" }],
      ["edit", { path: "/project/d.txt", oldString: "before\n", newString: "after\n" }],
    ])
    expect(calls.every((p) => p.providerExecuted && p.dynamic)).toBe(true)
    expect(parts.filter((p) => p.type === "tool-result").map((p) => p.toolCallId)).toEqual(calls.map((p) => p.toolCallId))
  })

  test("keeps late shell arguments, earlier output and a single terminal result", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking the files" } },
      { sessionUpdate: "tool_call", toolCallId: "shell", name: "run_command", status: "in_progress", title: "Print greeting" },
      { sessionUpdate: "tool_call_update", toolCallId: "shell", rawInput: { COMMAND_LINE: "printf hello", Cwd: "/project", Summary: "Print greeting" } },
      { sessionUpdate: "tool_call_update", toolCallId: "shell", rawOutput: { stdout: "hello\n", stderr: "warning\n", exit_code: 2 } },
      { sessionUpdate: "tool_call_update", toolCallId: "shell", status: "failed", rawOutput: null, content: [{ type: "content", content: { type: "text", text: "hello\n" } }] },
      { sessionUpdate: "tool_call", toolCallId: "shell", status: "failed" },
    ])

    const calls = parts.filter((p) => p.type === "tool-call")
    expect(calls).toHaveLength(1)
    expect(JSON.parse(calls[0].input)).toEqual({ command: "printf hello", description: "Print greeting", workdir: "/project" })
    expect(parts.filter((p) => p.type === "tool-result")).toMatchObject([
      { toolCallId: calls[0].toolCallId, toolName: "shell", isError: true, result: "hello\nwarning\nExit code 2" },
    ])
    expect(parts.filter((p) => p.type === "reasoning-delta").map((p) => p.delta)).toEqual(["Checking the files"])
  })

  test("maps search arguments and output to the native grep block", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "search", name: "search", status: "in_progress", args: { SearchPath: "/project", Query: "needle", Includes: ["*.txt", "*.md"] }, content: [{ type: "content", content: { type: "text", text: "Searching" } }] },
      { sessionUpdate: "tool_call_update", toolCallId: "search", status: "completed", rawInput: null, args: { Query: "different query" }, rawOutput: { matches: ["sample.txt:2:needle"] }, content: [] },
    ])
    const call = parts.find((p) => p.type === "tool-call")
    expect(call).toMatchObject({ toolName: "grep", providerExecuted: true })
    expect(JSON.parse(call.input)).toEqual({ path: "/project", pattern: "needle", include: "*.txt, *.md" })
    expect(parts.find((p) => p.type === "tool-result")).toMatchObject({
      toolCallId: call.toolCallId,
      toolName: "grep",
      result: { type: "content", value: [{ type: "text", text: "sample.txt:2:needle" }] },
    })
  })

  test("maps late Read paths and line ranges for successful and failed reads without duplicate reasoning", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "read", name: "view_file", status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed", rawInput: { AbsolutePath: "/project/a.txt", start_line: 2, EndLine: 8 } },
      { sessionUpdate: "tool_call", toolCallId: "missing", name: "read_file", status: "in_progress", locations: [{ path: "/project/missing.txt" }] },
      { sessionUpdate: "tool_call_update", toolCallId: "missing", status: "failed", rawOutput: { error: "File not found" } },
    ])
    expect(parts.filter((p) => p.type === "tool-call").map((p) => [p.toolName, JSON.parse(p.input)])).toEqual([
      ["read", { path: "/project/a.txt", offset: 2, limit: 6 }],
      ["read", { path: "/project/missing.txt" }],
    ])
    expect(parts.filter((p) => p.type === "tool-result").at(-1)).toMatchObject({ toolName: "read", result: "File not found", isError: true })
    expect(parts.some((p) => p.type === "reasoning-delta")).toBe(false)
  })

  test("renders successful full SKILL.md reads as provider-executed skill calls", async () => {
    const skillPath = "/home/user/.gemini/config/skills/writing-style/SKILL.md"
    const content = [{ type: "content", content: { type: "text", text: "Skill instructions from Antigravity" } }]
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "skill", name: "read_file", status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "skill", rawInput: { AbsolutePath: skillPath }, content },
      { sessionUpdate: "tool_call_update", toolCallId: "skill", status: "completed", rawInput: null },
      { sessionUpdate: "tool_call_update", toolCallId: "skill", status: "completed" },
      { sessionUpdate: "tool_call", toolCallId: "grouped", kind: "read", status: "completed", locations: [{ path: ".agents/skills/team/release/SKILL.md" }] },
      { sessionUpdate: "tool_call", toolCallId: "windows", name: "view_file", status: "completed", args: { file_path: "C:\\project\\.agents\\skills\\review\\SKILL.md" } },
    ])

    const calls = parts.filter((p) => p.type === "tool-call")
    expect(calls.map((p) => [p.toolCallId, p.toolName, JSON.parse(p.input)])).toEqual([
      [ACP_NATIVE_TOOL_ID_PREFIX + "skill", "skill", { path: skillPath, id: "writing-style" }],
      [ACP_NATIVE_TOOL_ID_PREFIX + "grouped", "skill", { path: ".agents/skills/team/release/SKILL.md", id: "release" }],
      [ACP_NATIVE_TOOL_ID_PREFIX + "windows", "skill", { path: "C:\\project\\.agents\\skills\\review\\SKILL.md", id: "review" }],
    ])
    expect(calls.every((p) => p.providerExecuted && p.dynamic)).toBe(true)
    const results = parts.filter((p) => p.type === "tool-result")
    expect(results.map((p) => p.toolCallId)).toEqual(calls.map((p) => p.toolCallId))
    expect(results[0]).toMatchObject({ toolName: "skill", isError: false, result: { type: "content", value: [{ type: "text", text: "Skill instructions from Antigravity" }] } })
    expect(parts.some((p) => p.type === "reasoning-delta")).toBe(false)
  })

  test("keeps failed, partial and ordinary SKILL.md reads as Read calls", async () => {
    const skillPath = "/project/.agents/skills/review/SKILL.md"
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "failed", name: "read_file", status: "failed", rawInput: { Path: skillPath }, rawOutput: "File not found" },
      { sessionUpdate: "tool_call", toolCallId: "pending", name: "read_file", status: "in_progress", rawInput: { Path: skillPath } },
      { sessionUpdate: "tool_call", toolCallId: "offset", name: "read_file", status: "completed", rawInput: { Path: skillPath, StartLineNumber: 2 } },
      { sessionUpdate: "tool_call", toolCallId: "limit", name: "read_file", status: "completed", rawInput: { Path: skillPath, LineLimit: 5 } },
      { sessionUpdate: "tool_call", toolCallId: "end", name: "read_file", status: "completed", rawInput: { Path: skillPath, EndLine: 5 } },
      { sessionUpdate: "tool_call", toolCallId: "location", kind: "read", status: "completed", locations: [{ path: skillPath, line: 3 }] },
      { sessionUpdate: "tool_call", toolCallId: "outline", name: "view_file_outline", status: "completed", rawInput: { AbsolutePath: skillPath } },
      { sessionUpdate: "tool_call", toolCallId: "ordinary", name: "read_file", status: "completed", rawInput: { Path: "/project/docs/SKILL.md" } },
      { sessionUpdate: "tool_call", toolCallId: "root", name: "read_file", status: "completed", rawInput: { Path: "/project/skills/SKILL.md" } },
      { sessionUpdate: "tool_call", toolCallId: "escape", name: "read_file", status: "completed", rawInput: { Path: "/project/skills/review/../../docs/SKILL.md" } },
      { sessionUpdate: "tool_call", toolCallId: "write", name: "write_file", status: "completed", rawInput: { Path: skillPath, Content: "Updated instructions" } },
    ])

    const calls = parts.filter((p) => p.type === "tool-call")
    expect(calls).toHaveLength(11)
    expect(calls.filter((p) => p.toolName === "read")).toHaveLength(10)
    expect(calls.some((p) => p.toolName === "skill")).toBe(false)
    expect(parts.filter((p) => p.type === "tool-result").find((p) => p.toolCallId === ACP_NATIVE_TOOL_ID_PREFIX + "failed")).toMatchObject({ toolName: "read", isError: true, result: "File not found" })
    expect(parts.some((p) => p.type === "reasoning-delta")).toBe(false)
  })

  test("maps ACP kinds, replacement chunks and both forms of web search", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "search", kind: "search", status: "completed", rawInput: { search_path: "/project", Pattern: "needle" } },
      { sessionUpdate: "tool_call", toolCallId: "edit", name: "multi_replace_file_content", status: "completed", rawInput: {
        target_file: "/project/a.txt",
        replacement_chunks: [{ target_content: "old", replacement_content: "" }, { target_content: "old2", replacement_content: "new2" }],
      } },
      { sessionUpdate: "tool_call", toolCallId: "write", kind: "edit", status: "completed", rawInput: { TargetFile: "/project/b.txt", code_content: "text", target_content: "old", replacement_content: "new" } },
      { sessionUpdate: "tool_call", toolCallId: "url", name: "search_web", status: "completed", rawInput: { URL: "https://example.com" } },
      { sessionUpdate: "tool_call", toolCallId: "query", name: "search_web", status: "completed", rawInput: { Query: "needle" } },
    ])
    expect(parts.filter((p) => p.type === "tool-call").map((p) => [p.toolName, JSON.parse(p.input)])).toEqual([
      ["grep", { path: "/project", pattern: "needle" }],
      ["edit", { path: "/project/a.txt", oldString: "old", newString: "" }],
      ["write", { path: "/project/b.txt", content: "text" }],
      ["webfetch", { url: "https://example.com" }],
      ["websearch", { query: "needle" }],
    ])
    expect(parts.some((p) => p.type === "reasoning-delta")).toBe(false)
  })

  test("keeps raw details in reasoning when a recognized tool lacks renderer arguments", async () => {
    const rawInput = { Path: "/project/a.txt", ReplacementChunks: [{ TargetContent: "old" }] }
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "edit", name: "edit_file", status: "in_progress", rawInput },
      { sessionUpdate: "tool_call_update", toolCallId: "edit", status: "failed", rawOutput: { error: "Replacement is missing" } },
    ])
    const call = parts.find((p) => p.type === "tool-call")
    expect(call).toMatchObject({ toolName: "Tool", providerExecuted: true })
    expect(JSON.parse(call.input)).toEqual({ Name: "edit_file" })
    const details = parts.filter((p) => p.type === "reasoning-delta").map((p) => p.delta)
    expect(details).toHaveLength(1)
    expect(details[0]).toContain("<details>\n<summary>edit_file (failed)</summary>")
    expect(details[0]).toContain(`**Arguments**\n\n\`\`\`json\n${JSON.stringify(rawInput, null, 2)}\n\`\`\``)
    expect(details[0]).toContain("**Error**\n\n```text\nReplacement is missing\n```")
    expect(details[0]).toContain("</details>")
  })

  test("publishes complete agy step lists as native Todo updates", async () => {
    const steps = [
      { title: "Prepare", status: "done" },
      { title: "Review", status: "in_progress" },
      { title: "Send", status: "pending" },
      { title: "Archive", status: "skipped" },
      { title: "Verify", status: "failed" },
    ]
    const revised = [{ title: "Review", status: "done" }, ...steps.slice(2)]
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "first", name: "update_steps", status: "in_progress", args: { steps } },
      { sessionUpdate: "tool_call_update", toolCallId: "first", status: "completed" },
      { sessionUpdate: "tool_call", toolCallId: "second", name: "update_steps", status: "in_progress", rawInput: { steps } },
      { sessionUpdate: "tool_call_update", toolCallId: "second", status: "completed", rawInput: { steps: revised } },
      { sessionUpdate: "tool_call", toolCallId: "late", name: "update_steps", status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "late", status: "completed" },
      { sessionUpdate: "tool_call_update", toolCallId: "late", rawInput: { steps: [steps[0]] } },
    ])

    const todos = [
      { content: "Prepare", status: "completed" },
      { content: "Review", status: "in_progress" },
      { content: "Send", status: "pending" },
      { content: "Archive", status: "cancelled" },
      { content: "Verify", status: "cancelled" },
    ]
    const calls = parts.filter((p) => p.type === "tool-call")
    expect(calls.map((p) => [p.toolCallId, p.toolName, p.providerExecuted, JSON.parse(p.input)])).toEqual([
      [ACP_NATIVE_TOOL_ID_PREFIX + "first", "todowrite", true, { todos }],
      [ACP_NATIVE_TOOL_ID_PREFIX + "second", "todowrite", true, { todos: [{ content: "Review", status: "completed" }, ...todos.slice(2)] }],
      [ACP_NATIVE_TOOL_ID_PREFIX + "late", "todowrite", true, { todos: todos.slice(0, 1) }],
    ])
    const results = parts.filter((p) => p.type === "tool-result")
    expect(results.map((p) => [p.toolCallId, p.toolName, p.isError])).toEqual(calls.map((p) => [p.toolCallId, "todowrite", false]))
    expect(results[0].result).toEqual({ type: "content", value: [{ type: "text", text: JSON.stringify(steps, null, 2) }] })
    expect(parts.some((p) => p.type === "reasoning-delta")).toBe(false)
  })

  test("keeps failed and unrecognized step lists out of the native Todo history", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "empty", name: "update_steps", status: "in_progress", rawInput: { steps: [] } },
      { sessionUpdate: "tool_call_update", toolCallId: "empty", status: "failed", rawOutput: "steps must not be empty" },
      { sessionUpdate: "tool_call", toolCallId: "unknown", name: "update_steps", status: "completed", rawInput: { steps: [
        { title: "Known", status: "pending" },
        { title: "Unknown", status: "paused" },
      ] } },
      { sessionUpdate: "tool_call", toolCallId: "unfinished", name: "update_steps", status: "in_progress", rawInput: { steps: [{ title: "Wait", status: "pending" }] } },
    ])

    const results = parts.filter((p) => p.type === "tool-result")
    expect(results.map((p) => [p.toolName, p.isError])).toEqual([
      ["Tool", true],
      ["Tool", false],
      ["Tool", true],
    ])
    expect(results[0].result).toBe("steps must not be empty")
    expect(parts.filter((p) => p.type === "tool-call").map((p) => [p.toolName, JSON.parse(p.input)])).toEqual([
      ["Tool", { Name: "update_steps" }],
      ["Tool", { Name: "update_steps" }],
      ["Tool", { Name: "update_steps" }],
    ])
  })

  test("formats unknown ACP tools as display-only blocks and keeps media", async () => {
    const rawOutput = { message: "Rendered", metadata: { dimensions: [800, 600] } }
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "mcp", name: "editor/render", title: "Render <preview> & check", rawInput: ["screen"], rawOutput, status: "completed", content: [
        { type: "content", content: { type: "text", text: "Rendered" } },
        { type: "content", content: { type: "image", data: "AQID", mimeType: "image/png" } },
        { type: "session", sessionId: "child_1" },
      ] },
    ])

    const call = parts.find((p) => p.type === "tool-call")
    expect(call).toMatchObject({ toolName: "Tool", providerExecuted: true, dynamic: true })
    expect(JSON.parse(call.input)).toEqual({ Name: "editor/render" })
    expect(parts.find((p) => p.type === "tool-result").result).toEqual({ type: "content", value: [
      { type: "text", text: JSON.stringify(rawOutput, null, 2) },
      { type: "file", mime: "image/png", uri: "data:image/png;base64,AQID" },
      { type: "text", text: "ACP session: child_1" },
    ] })
    const details = parts.find((p) => p.type === "reasoning-delta").delta
    expect(details).toContain("<summary>Render &lt;preview&gt; &amp; check (completed)</summary>")
    expect(details).toContain(`**Arguments**\n\n\`\`\`json\n${JSON.stringify(["screen"], null, 2)}\n\`\`\``)
    expect(details).toContain(`**Result**\n\n\`\`\`text\n${JSON.stringify(rawOutput, null, 2)}\n[image/png]\nACP session: child_1\n\`\`\``)
  })

  test("rewrites completed Run titles in thinking details to Ran without status suffix", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "ok", name: "manage_subagents", title: "Run manage_subagents", status: "completed", rawInput: { Action: "list" } },
      { sessionUpdate: "tool_call", toolCallId: "lower", name: "manage_task", title: "run manage_task", status: "completed", rawInput: { Action: "list" } },
      { sessionUpdate: "tool_call", toolCallId: "fail", name: "manage_task", title: "Run manage_task", status: "failed", rawOutput: "denied" },
      { sessionUpdate: "tool_call", toolCallId: "running", name: "custom_tool", title: "Running checks", status: "completed" },
    ])
    const details = parts.filter((part) => part.type === "reasoning-delta").map((part) => part.delta)
    expect(details).toHaveLength(4)
    expect(details[0]).toContain("<summary>Ran manage_subagents</summary>")
    expect(details[1]).toContain("<summary>ran manage_task</summary>")
    expect(details[2]).toContain("<summary>Run manage_task (failed)</summary>")
    expect(details[3]).toContain("<summary>Running checks (completed)</summary>")
  })

  test("shows MCP with a single Name field and keeps arguments and results in foldable details", async () => {
    const rawInput = { ServerName: "gongfeng", ToolName: "create_merge_request", Arguments: { target_branch: "main" } }
    const rawOutput = { message: "Created", metadata: { number: 7 } }
    const error = "Denied\n```\n</details>\nA literal closing tag"
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "create", name: "call_mcp_tool", status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "create", status: "completed", rawOutput },
      { sessionUpdate: "tool_call_update", toolCallId: "create", rawInput },
      { sessionUpdate: "tool_call", toolCallId: "denied", name: "call_mcp_tool", status: "failed", args: { ...rawInput, ToolName: "update_merge_request" }, rawOutput: error },
      { sessionUpdate: "tool_call", toolCallId: "unknown", name: "call_mcp_tool", status: "completed", rawInput: { ToolName: "unknown" } },
    ])

    const calls = parts.filter((part) => part.type === "tool-call")
    expect(calls.map((part) => part.toolName)).toEqual(["MCP", "MCP", "Tool"])
    expect(calls[0]).toMatchObject({ providerExecuted: true, dynamic: true })
    expect(JSON.parse(calls[0].input)).toEqual({ Name: "gongfeng.create_merge_request" })
    expect(JSON.parse(calls[1].input)).toEqual({ Name: "gongfeng.update_merge_request" })
    expect(JSON.parse(calls[2].input)).toEqual({ Name: "call_mcp_tool" })
    const results = parts.filter((part) => part.type === "tool-result")
    expect(results.map((part) => [part.toolCallId, part.toolName])).toEqual(calls.map((part) => [part.toolCallId, part.toolName]))
    expect(results[0].result).toEqual({ type: "content", value: [{ type: "text", text: JSON.stringify(rawOutput, null, 2) }] })
    expect(results[1]).toMatchObject({ isError: true, result: error })

    const details = parts.filter((part) => part.type === "reasoning-delta").map((part) => part.delta)
    expect(details[0]).toContain("<summary>gongfeng.create_merge_request (completed)</summary>")
    expect(details[0]).toContain(`\`\`\`json\n${JSON.stringify(rawInput.Arguments, null, 2)}\n\`\`\``)
    expect(details[0]).toContain(`\`\`\`text\n${JSON.stringify(rawOutput, null, 2)}\n\`\`\``)
    expect(details[1]).toContain("<summary>gongfeng.update_merge_request (failed)</summary>")
    expect(details[1]).toContain(`\`\`\`\`text\n${error}\n\`\`\`\``)
  })

  test("keeps the MCP thinking details unchanged when agy returns no output", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "noop", name: "call_mcp_tool", status: "completed", rawInput: { ServerName: "gongfeng", ToolName: "noop", Arguments: { x: 1 } } },
    ])

    const details = parts.find((part) => part.type === "reasoning-delta")?.delta
    expect(details).toContain("<summary>gongfeng.noop (completed)</summary>")
    expect(details).toContain("**Arguments**\n\n```json\n{\n  \"x\": 1\n}\n```")
    // MCP 详情沿用旧格式，即便结果是 nativeToolOutput 填入的占位文本也照常展示。
    expect(details).toContain("**Result**\n\n```text\nCompleted\n```")
  })

  test("keeps details for empty writes and ACP child session references", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "empty", name: "write_to_file", status: "completed", content: [
        { type: "diff", path: "/project/empty.txt", oldText: null, newText: "" },
      ] },
      { sessionUpdate: "tool_call", toolCallId: "child", name: "task", status: "completed", title: "Inspect notes", content: [
        { type: "session", sessionId: "child_1" },
      ] },
    ])
    expect(parts.filter((p) => p.type === "tool-call").map((p) => [p.toolName, JSON.parse(p.input)])).toEqual([
      ["Tool", { Name: "write_to_file" }],
      ["Tool", { Name: "task" }],
    ])
    const details = parts.filter((p) => p.type === "reasoning-delta").map((p) => p.delta)
    expect(details).toHaveLength(2)
    expect(details[0]).toContain("<summary>write_to_file (completed)</summary>")
    expect(details[0]).toContain('"path": "/project/empty.txt"')
    expect(details[0]).not.toContain("**Result**")
    expect(details[1]).toContain("<summary>Inspect notes (completed)</summary>")
    expect(details[1]).toContain("**Result**\n\n```text\nACP session: child_1\n```")
  })

  test("ignores a relayed tool when ACP supplies its name after the initial update", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "relay", name: "pending_tool", kind: "execute", status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "relay", name: "mcp_oc_execute", status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "relay", status: "completed" },
    ])
    expect(parts.some((p) => p.type.startsWith("tool-") || p.type === "reasoning-delta")).toBe(false)
  })

  test("dispatches oc.subagent while its ACP wrapper and a background command are still running", async () => {
    const sessionID = "ses-oc-relay"
    const headers = { "x-opencode-session-id": sessionID }
    const args = { agent: "general", prompt: "Review the design" }
    const wrapper = { ServerName: "oc", ToolName: "subagent", Arguments: args }
    let server: NonNullable<Parameters<AcpProcess["newSession"]>[0]["mcpServers"]>[number] | undefined
    const responses: unknown[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: ({ onUpdate }) => ({
        isClosed: false,
        initialize: async () => {},
        authenticate: async () => {},
        newSession: async ({ mcpServers }: Parameters<AcpProcess["newSession"]>[0]) => {
          server = mcpServers?.[0]
          return { sessionId: "agy-oc-relay" }
        },
        setModel: async () => {},
        setMode: async () => {},
        dispose: async () => {},
        prompt: async (sid: string) => {
          if (!server) throw new Error("Missing oc relay")
          onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", status: "in_progress", rawInput: { CommandLine: "review" } })
          onUpdate?.(sid, { sessionUpdate: "tool_call", toolCallId: "relay", name: "call_mcp_tool", status: "in_progress", rawInput: wrapper })
          const response = await fetch(server.url, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...Object.fromEntries((server.headers ?? []).map(({ name, value }) => [name, value])) },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "subagent", arguments: args } }),
            signal: AbortSignal.timeout(2000),
          })
          responses.push(await response.json())
          onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "relay", status: "completed", rawOutput: "started" })
          onUpdate?.(sid, { sessionUpdate: "tool_call_update", toolCallId: "run", status: "completed", rawOutput: "done" })
          return { stopReason: "end_turn" }
        },
      }) as unknown as AcpProcess,
    })
    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const first = await readAllParts((await lm.doStream({ headers, prompt: [{ role: "user", content: [{ type: "text", text: "Review" }] }] })).stream)
      expect(first.at(-1)?.finishReason?.unified).toBe("tool-calls")
      const call = first.find((part) => part.type === "tool-call" && part.toolName === "subagent")
      expect(call).toMatchObject({ providerExecuted: false, input: JSON.stringify(args) })
      const second = await readAllParts((await lm.doStream({ headers, prompt: [{ role: "tool", content: [
        { type: "tool-result", toolName: "subagent", toolCallId: call.toolCallId, output: { type: "text", value: "started" } },
      ] }] })).stream)
      expect(responses).toMatchObject([{ result: { content: [{ type: "text", text: "started" }] } }])
      expect(first.filter((part) => part.type === "tool-call").map((part) => part.toolName)).toEqual(["New Session", "shell", "subagent"])
      expect(first.find((part) => part.type === "tool-result" && part.toolName === "shell")).toMatchObject({ isError: false })
      expect(second.filter((part) => part.toolName === "shell").map((part) => part.toolCallId)).toEqual(Array(2).fill(ACP_NATIVE_TOOL_ID_PREFIX + "run_result"))
      expect(second.at(-1)?.finishReason?.unified).toBe("stop")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("recognizes the oc wrapper when ACP supplies the server name on completion", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "relay", name: "call_mcp_tool", status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId: "relay", status: "completed", args: { ServerName: "oc", ToolName: "execute" } },
    ])
    expect(parts.some((part) => part.type === "tool-call" || part.type === "reasoning-delta")).toBe(false)
  })

  test("shows tool activity as reasoning during compaction", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "read", name: "read_file", rawInput: { Path: "/project/a.txt" }, status: "completed" },
    ], "compaction")
    expect(parts.some((p) => p.type.startsWith("tool-"))).toBe(false)
    const details = parts.find((p) => p.type === "reasoning-delta").delta
    expect(details).toContain("<details>\n<summary>read_file (completed)</summary>")
    expect(details).toContain('**Arguments**\n\n```json\n{\n  "path": "/project/a.txt"\n}\n```')
    expect(details).not.toContain("**Result**")
  })

  test("runs compaction without interrupting or replacing the primary ACP session", async () => {
    const ctx = makeMockCtx()
    const stored = new Map<string, unknown>()
    ctx.storage.set = (key: string, value: unknown) => Effect.sync(() => void stored.set(key, value))
    const primary = Promise.withResolvers<void>()
    const interrupts: string[] = []
    let nextProc = 0
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: ({ onUpdate }) => {
        const id = `agy-${++nextProc}`
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: id }),
          setModel: async () => {},
          setMode: async () => {},
          notifyCancel: () => {},
          cancel: async () => { interrupts.push(id) },
          dispose: async () => {},
          prompt: async (sid: string) => {
            if (id === "agy-1") await primary.promise
            if (id === "agy-3") {
              onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "## Work State\nPartial summary" } })
              return { stopReason: "cancelled" }
            }
            onUpdate?.(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: id } })
            return { stopReason: "end_turn" }
          },
        } as AcpProcess
      },
    })
    try {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const sessionID = "ses-native-summary"
      await bridge.setCodeMode(sessionID, false)
      const headers = { "x-opencode-session-id": sessionID }
      const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Check the tool result" }] }]
      const main = await lm.doStream({ prompt, headers })
      const auxiliary = await lm.doStream({ prompt, headers: { ...headers, "x-opencode-request-kind": "compaction" } })
      expect((await readAllParts(auxiliary.stream)).find((p) => p.type === "text-delta").delta).toBe("agy-2")
      const cancelled = await lm.doStream({ prompt, headers: { ...headers, "x-opencode-request-kind": "compaction" } })
      const cancelledParts = await readAllParts(cancelled.stream)
      expect(cancelledParts.find((p) => p.type === "text-delta")?.delta).toContain("## Work State")
      expect(cancelledParts.find((p) => p.type === "error")?.error.message).toBe("Antigravity compaction was cancelled.")
      expect(cancelledParts.some((p) => p.type === "finish")).toBe(false)
      expect(bridge.getState(sessionID)).toMatchObject({ busy: true, acpSessionId: "agy-1" })
      expect([...stored.values()]).toContain("agy-1")
      expect([...stored.values()]).not.toContain("agy-2")
      expect(interrupts).toEqual([])
      primary.resolve()
      const mainParts = await readAllParts(main.stream)
      expect(mainParts.find((p) => p.type === "text-delta").delta).toBe("agy-1")
      expect(mainParts.find((p) => p.type === "tool-call")).toMatchObject({ toolName: "New Session", input: JSON.stringify({ id: "agy-1" }), providerExecuted: true })
    } finally {
      primary.resolve()
      await bridge.disposeAll()
    }
  })

  test("recognizes native names after OpenCode strips provider metadata on a model switch", () => {
    const id = ACP_NATIVE_TOOL_ID_PREFIX + "edit"
    const messages = [{ role: "assistant", content: [
      { type: "tool-call", name: "edit", id, providerExecuted: true, input: { path: "/project/a.txt" } },
      { type: "tool-result", name: "edit", id, providerExecuted: true, result: { type: "text", value: "Done" } },
      { type: "tool-result", toolName: "read", providerExecuted: true, providerOptions: { "antigravity-acp": { acp: true } }, result: { type: "text", value: "File text" } },
      { type: "tool-call", name: "edit", id: "other_edit", providerExecuted: true, input: {} },
    ] }]
    sanitizeForNonAcpModel(messages)
    expect(messages[0].content).toMatchObject([
      { type: "text", text: expect.stringContaining("[Antigravity tool `edit` result: Done]\n[Antigravity tool `read` result: File text]") },
      { type: "tool-call", id: "other_edit" },
    ])
  })
})

describe("SessionBridgeManager lifecycle & cached discovery", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  test("post-dispose cached LanguageModelV3 returns non-retryable plugin_disposed stop stream", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
    const cachedLm = bridge.createLanguageModel("gemini-4-neon")
    expect(bridge.getState("sess-1").cooldownUntil).toBeNull()

    await bridge.disposeAll()

    const res = await cachedLm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "sess-1" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    const finish = parts.find((p) => p.type === "finish")
    expect(finish?.finishReason?.unified).toBe("stop")
    expect(finish?.finishReason?.raw).toBe("plugin_disposed")
  })

  test("mid-turn disposeAll() cleanly terminates stream with plugin_unloaded", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
    const sessionObj = (bridge as any).getOrCreateSession("sess-active")
    let resolvedMcp!: (res: any) => void
    const mcpPromise = new Promise((resolve) => {
      resolvedMcp = resolve
    })
    const turnObj: any = {
      bufferedParts: [],
      partSeq: 0,
      activeNativeTools: new Map(),
      ignoredNativeToolIds: new Set(),
      toolDisplay: "blocks",
      pendingMcpCalls: new Map([
        [
          "call-1",
          {
            toolCallId: "call-1",
            mcpName: "mcp_oc_execute",
            openCodeToolName: "mcp_oc_execute",
            args: {},
            emittedToOpenCode: false,
            resolved: false,
            resolve: resolvedMcp,
          },
        ],
      ]),
      dispatchedCallIds: new Set(),
      promptSettled: false,
    }
    const activeStream = (bridge as any).createBoundStream(sessionObj, turnObj, undefined, () => {})
    sessionObj.activeTurn = turnObj
    ;(bridge as any).handleAcpUpdate(sessionObj, {
      sessionUpdate: "tool_call",
      toolCallId: "native-1",
      name: "run_command",
      status: "in_progress",
      rawInput: { CommandLine: "pwd" },
    })
    const rejectedTodo = await (bridge as any).handleIncomingMcpCall("sess-active", "todowrite", { todos: [] }, new AbortController().signal)
    expect(rejectedTodo).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("update_steps") }] })
    expect(turnObj.pendingMcpCalls.size).toBe(1)

    const streamReaderPromise = readAllParts(activeStream)
    await bridge.disposeAll()
    const midTurnParts = await streamReaderPromise
    const mcpResult = (await mcpPromise) as any
    expect(mcpResult.isError).toBe(true)
    expect(midTurnParts.some((p) => p.type === "error")).toBe(false)
    expect(midTurnParts.find((p) => p.type === "tool-result")).toMatchObject({
      toolCallId: ACP_NATIVE_TOOL_ID_PREFIX + "native-1",
      toolName: "shell",
      result: "ACP did not report a final status for this tool call.",
      isError: true,
    })
    const midFinish = midTurnParts.find((p) => p.type === "finish")
    expect(midFinish?.finishReason?.unified).toBe("stop")
    expect(midFinish?.finishReason?.raw).toBe("plugin_unloaded")
  })

  test("surfaces AgyNotFoundError as non-retryable agy_unavailable stream", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
    ;(bridge as any).ensureAcpSession = async () => {
      throw new AgyNotFoundError("/missing/agy")
    }
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      headers: { "x-opencode-session-id": "sess-missing" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    const text = parts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("")
    expect(text).toContain("Antigravity CLI")
    const finish = parts.find((p) => p.type === "finish")
    expect(finish?.finishReason?.raw).toBe("agy_unavailable")
    await bridge.disposeAll()
  })

  test("exposes cooldownUntil when circuit breaker is tripped", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
    ;(bridge as any).tripCircuitBreaker("RESOURCE_EXHAUSTED (code 429)")
    const st = bridge.getState("s3")
    expect(typeof st.cooldownUntil).toBe("number")
    expect(st.cooldownUntil!).toBeGreaterThan(Date.now())
    await bridge.disposeAll()
  })

  test("deduplicates live discovery and loads fresh catalog from storage cache", async () => {
    const liveModels: AcpDiscoveredModel[] = [
      {
        id: "gemini-4-carbon",
        name: "Gemini 4 Carbon",
        family: "gemini-4-carbon",
        defaultAcpModelId: "gemini-4-carbon-high",
        variants: [{ id: "high", acpModelId: "gemini-4-carbon-high", thoughtLevel: "high" }],
      },
    ]

    let discoverCalls = 0
    let reloadNotifications = 0
    const ctx = makeMockCtx()
    const discoverModels = async () => {
      discoverCalls++
      await new Promise((r) => setTimeout(r, 15))
      return liveModels
    }

    const b1 = new SessionBridgeManager(ctx, "/tmp/w1", undefined, {
      onCatalogChanged: () => reloadNotifications++,
      discoverModels,
    })
    const b2 = new SessionBridgeManager(ctx, "/tmp/w2", undefined, {
      onCatalogChanged: () => reloadNotifications++,
      discoverModels,
    })

    const c1 = await b1.loadCachedModels()
    const c2 = await b2.loadCachedModels()
    expect(c1.stale).toBe(true)
    expect(c2.stale).toBe(true)

    const [changed1, changed2] = await Promise.all([
      b1.refreshModelsInBackground(),
      b2.refreshModelsInBackground(),
    ])
    expect(discoverCalls).toBe(1)
    expect(changed1).toBe(true)
    expect(changed2).toBe(true)
    expect(reloadNotifications).toBe(2)
    expect(b1.getModels().map((m) => m.id)).toEqual(["gemini-4-carbon"])

    // Simulate fresh server restart where memory cache is cleared but storage persists
    resetSharedCatalogForTests()
    let warmDiscoverCalls = 0
    const b3 = new SessionBridgeManager(ctx, "/tmp/w1", undefined, {
      discoverModels: async () => {
        warmDiscoverCalls++
        return liveModels
      },
    })
    const c3 = await b3.loadCachedModels()
    expect(c3.stale).toBe(false)
    expect(c3.changed).toBe(true)
    expect(b3.getModels().map((m) => m.id)).toEqual(["gemini-4-carbon"])
    expect(warmDiscoverCalls).toBe(0)

    await Promise.all([b1.disposeAll(), b2.disposeAll(), b3.disposeAll()])
  })
})

describe("Model catalog & family visibility", () => {
  test("FALLBACK_MODELS has 9 distinct families and all 23 (model, variant) targets", () => {
    expect(FALLBACK_MODELS).toHaveLength(9)
    const families = new Set<string>()
    let totalTargets = 0
    for (const m of FALLBACK_MODELS) {
      expect(m.name).not.toContain("(ACP)")
      expect(m.family).toBe(m.id)
      expect(families.has(m.family!)).toBe(false)
      families.add(m.family!)
      totalTargets += m.variants.length > 0 ? m.variants.length : 1
    }
    expect(totalTargets).toBe(23)
    expect(FALLBACK_MODELS.find((m) => m.id === "gemini-pro-orchestrator-neon")?.name).toBe(
      "Orchestrator (Neon)",
    )
    expect(FALLBACK_MODELS.find((m) => m.id === "gemini-pro-orchestrator-g1-pro")?.name).toBe(
      "Orchestrator (Argon)",
    )
  })

  test("buildModelCatalog strips (ACP), discovers extra suffixes and standalone models", () => {
    const cat1 = buildModelCatalog({
      models: {
        availableModels: [{ modelId: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium) (ACP)" }],
      },
      configOptions: [
        { id: "model", options: [{ value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium) (ACP)" }] },
      ],
    })
    expect(cat1[0].name).toBe("GPT-OSS 120B (Medium)")
    expect(cat1[0].family).toBe("gpt-oss-120b-medium")

    const cat2 = buildModelCatalog({
      models: {
        availableModels: [
          { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
          { modelId: "gemini-4-neon-minimal", name: "Gemini 4 Neon (Minimal)" },
          { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        ],
      },
      configOptions: [
        { id: "model", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
        { id: "thought_level", options: [{ value: "low" }, { value: "high" }] },
      ],
    })
    expect(cat2).toHaveLength(2)
    expect(cat2[0].variants.map((v) => v.id)).toEqual(["low", "minimal"])
    expect(cat2[0].family).toBe("gemini-4-neon")
    expect(cat2[1].id).toBe("gemini-4-carbon")
    expect(cat2[1].family).toBe("gemini-4-carbon")
  })
})

describe("History sanitizer & cross-model context handoff", () => {
  test("extractSafeAcpContext strips opencode internal signatures and keeps safe context", () => {
    const safeCtx = extractSafeAcpContext([
      {
        metadata: {
          experimental: {
            instructions: [
              { key: "core/instructions", text: "Repo AGENTS.md rule" },
              { key: "internal/opencode-system", text: "SHOULD BE DROPPED tools.opencode.session_move" },
              {
                key: "core/codemode",
                text: [
                  "- opencode: Internal controls",
                  "  opencode.session_move({ id })",
                  "  await tools.opencode.session_move()",
                  "- external_ns: Safe workspace tool",
                  "  external_ns.open({ url })",
                ].join("\n"),
              },
            ],
          },
        },
      },
    ])
    expect(safeCtx).toContain("Repo AGENTS.md rule")
    expect(safeCtx).toContain("external_ns")
    expect(UNSAFE_INTERNAL_SIGNATURE.test(safeCtx)).toBe(false)
    expect(safeCtx).not.toContain("SHOULD BE DROPPED")

    expect(stripUnsafeInternalLines("keep\ntools.opencode.session_move()\nsession_move\nok")).toBe(
      "keep\nok",
    )
    expect(API_ERROR_ABORT_PATTERN.test("⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429)")).toBe(
      true,
    )
    expect(API_ERROR_ABORT_PATTERN.test("Normal response chunk")).toBe(false)
  })

  test("thin prompt blocks send ONLY the raw latest human prompt (zero replay)", () => {
    const thinBlocks = buildThinAcpPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "Secret codeword is ALPHA_9" }] },
        { role: "assistant", content: [{ type: "text", text: "Noted codeword ALPHA_9." }] },
        { role: "user", content: [{ type: "text", text: "Now switch to Antigravity and repeat it" }] },
      ] as any,
    )
    expect(thinBlocks).toHaveLength(1)
    expect((thinBlocks[0] as any).text).toBe("Now switch to Antigravity and repeat it")
    expect(JSON.stringify(thinBlocks)).not.toContain("ALPHA_9")
    expect(JSON.stringify(thinBlocks)).not.toContain("conversation_context_from_other_models")
    expect(JSON.stringify(thinBlocks)).not.toContain("workspace_tools_bridge")
    expect(JSON.stringify(thinBlocks)).not.toContain("workspace_context")

    const thinAfterAcp = buildThinAcpPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "First ACP prompt" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "ACP already knows this" }],
          providerOptions: { "antigravity-acp": { acp: true } },
        },
        { role: "user", content: [{ type: "text", text: "Back to ACP now" }] },
      ] as any,
    )
    expect(thinAfterAcp).toHaveLength(1)
    expect((thinAfterAcp[0] as any).text).toBe("Back to ACP now")

    const thinImages = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "Look at this" },
            { type: "file", data: `data:image/png;base64,${Buffer.from("imgbytes").toString("base64")}`, mediaType: "image/png", filename: "shot.png" },
          ],
        },
      ] as any,
    )
    expect(thinImages).toHaveLength(2)
    expect((thinImages[0] as any).text).toBe("Look at this")
    expect((thinImages[1] as any).type).toBe("image")

    // Non-data: strings are NOT inline base64 — they fall back to a placeholder.
    const thinPlainStringFile = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "Look at this" },
            { type: "file", data: Buffer.from("imgbytes").toString("base64"), mediaType: "image/png", filename: "shot.png" },
          ],
        },
      ] as any,
    )
    expect(thinPlainStringFile).toHaveLength(2)
    expect((thinPlainStringFile[1] as any).type).toBe("text")
    expect((thinPlainStringFile[1] as any).text).toContain("[Attached file: shot.png (image/png)]")
  })

  test("hasNonAcpAssistantHistory locks threads with foreign model turns", () => {
    expect(hasNonAcpAssistantHistory([{ role: "user", content: [{ type: "text", text: "hi" }] }] as any)).toBe(false)
    expect(
      hasNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "hi" }] },
        { role: "assistant", content: [{ type: "text", text: "foreign model reply" }] },
      ] as any),
    ).toBe(true)
    expect(
      hasNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "hi" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "ACP reply" }],
          providerOptions: { "antigravity-acp": { acp: true } },
        },
        { role: "user", content: [{ type: "text", text: "follow-up" }] },
      ] as any),
    ).toBe(false)
  })

  test("resolveAcpAuthMethod honors override, GEMINI_API_KEY, and oauth-personal default", () => {
    expect(resolveAcpAuthMethod({ ANTIGRAVITY_ACP_AUTH_METHOD: "agent-platform" } as any)).toBe("agent-platform")
    expect(resolveAcpAuthMethod({ GEMINI_API_KEY: "key-123" } as any)).toBe("gemini-api-key")
    expect(
      resolveAcpAuthMethod({
        ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key",
        GEMINI_API_KEY: "key-123",
      } as any),
    ).toBe("gemini-api-key")
    expect(resolveAcpAuthMethod({} as any)).toBe("oauth-personal")
  })

  test("thin-mode bridge defaults to Code Mode and hands off non-ACP history without a thread lock", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
    const initial = bridge.getState("thin-sess")
    expect(initial.codeModeEnabled).toBe(true)
    expect(initial.relayedToolCount).toBe(0)

    bridge.updateContextSnapshot("thin-sess", {
      systemText: "",
      agent: "build",
      tools: {
        read: { description: "r", input: { type: "object" } },
        todowrite: { description: "Update the host Todo list", input: { type: "object" } },
      },
    })
    expect(bridge.getState("thin-sess").relayedToolCount).toBe(0)

    bridge.updateContextSnapshot("thin-sess", {
      systemText: "",
      agent: "build",
      tools: { mytool: { description: "r", input: { type: "object" } } },
    })
    expect(bridge.getState("thin-sess").relayedToolCount).toBe(1)

    const disabled = await bridge.setCodeMode("thin-sess", false)
    expect(disabled.codeModeEnabled).toBe(false)
    expect(disabled.relayedToolCount).toBe(0)
    const enabled = await bridge.setCodeMode("thin-sess", true)
    expect(enabled.codeModeEnabled).toBe(true)
    expect(enabled.relayedToolCount).toBe(1)

    // v0.2.0: non-ACP history no longer returns thin_history_locked. It resets
    // to a fresh agy session and sends a plain-text-only handoff instead.
    // Mock the ACP transport so no real `agy` binary is spawned.
    let resetCalls = 0
    const origSoftReset = (bridge as any).softResetForHandoff.bind(bridge)
    ;(bridge as any).softResetForHandoff = async (sid: string) => {
      resetCalls++
      return origSoftReset(sid)
    }
    let capturedPrompt: any[] | undefined
    ;(bridge as any).ensureAcpSession = async (s: any) => {
      const fakeProc = {
        setModel: async () => {},
        setConfigOption: async () => {},
        prompt: async (_sid: string, prompt: any[]) => {
          capturedPrompt = prompt
          return { stopReason: "end_turn" }
        },
      }
      return { proc: fakeProc, acpSessionId: "acp-fresh", freshSession: true }
    }

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "assistant", content: [{ type: "text", text: "foreign reply" }] },
        { role: "user", content: [{ type: "text", text: "continue in ACP" }] },
      ],
      headers: { "x-opencode-session-id": "thin-sess" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    const text = parts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
    // Handoff prompt itself isn't echoed; the turn just completes cleanly.
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(resetCalls).toBeGreaterThan(0)
    expect(capturedPrompt).toBeDefined()
    const handoffText = (capturedPrompt as any[]).find((b) => b.type === "text")?.text ?? ""
    expect(handoffText).toContain("Historical conversation context")
    expect(handoffText).toContain("foreign reply")
    expect(JSON.stringify(capturedPrompt)).not.toContain("thin_history_locked")
    expect(bridge.hasSession("thin-sess")).toBe(true)
    await bridge.disposeAll()
  })

  test("buildTextOnlyHandoffPromptBlocks caps at 16k and drops tool/reasoning parts", () => {
    const blocks = buildTextOnlyHandoffPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "first question" }] },
        {
          role: "assistant",
          content: [
            { type: "text", text: "foreign answer with tool work" },
            { type: "tool-call", toolName: "bash", input: "{}" },
            { type: "tool-result", toolCallId: "c1", toolName: "bash", output: { type: "text", value: "secret-output" } },
          ],
        } as any,
        {
          role: "assistant",
          content: [{ type: "reasoning", text: "should never leak" }] as any,
        } as any,
        { role: "user", content: [{ type: "text", text: "second question" }] },
        { role: "assistant", content: [{ type: "text", text: "second foreign reply" }] },
        { role: "user", content: [{ type: "text", text: "continue in ACP now" }] },
      ] as any,
      { openCodeSessionID: "ses_original" },
    )
    const joined = JSON.stringify(blocks)
    expect(blocks[0].type).toBe("text")
    expect((blocks[0] as any).text).toContain(TEXT_ONLY_HANDOFF_HEADER)
    expect(joined).not.toContain("<system-reminder>")
    expect((blocks[0] as any).text).toContain("[Historical user]")
    expect((blocks[0] as any).text).toContain("[Historical assistant]")
    expect((blocks[0] as any).text).toContain("foreign answer with tool work")
    // Tool/reasoning internals are dropped, never replayed.
    expect(joined).not.toContain("secret-output")
    expect(joined).not.toContain("should never leak")
    expect(joined).not.toContain("tool-call")
    expect(joined).not.toContain("workspace_tools_bridge")
    expect(joined).not.toContain("workspace_context")
    // Latest raw prompt is appended last.
    expect((blocks[blocks.length - 1] as any).text).toBe("continue in ACP now")

    // 16k cap: oversized history keeps the newest turns and stays bounded.
    const bigText = "x".repeat(20_000)
    const capped = buildTextOnlyHandoffPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "old question" }] },
        { role: "assistant", content: [{ type: "text", text: bigText }] },
        { role: "user", content: [{ type: "text", text: "continue in ACP now" }] },
      ] as any,
      { openCodeSessionID: "ses_original" },
    )
    const reminder = capped[0].type === "text" ? capped[0].text : ""
    expect(reminder).toStartWith("<system-reminder>\n")
    expect(reminder).toEndWith("\n</system-reminder>")
    expect(reminder).toContain("opencode session export ses_original")
    expect(reminder).toContain('for `type: "user"`, use `text`')
    expect(reminder).toContain('for `type: "assistant"`, join the `text` fields of `content` entries with `type: "text"`')
    expect(reminder).not.toContain("opencode.session.read")
    expect(capped[1].type === "text" ? capped[1].text.length : Infinity).toBeLessThanOrEqual(16_000)
    expect((capped[capped.length - 1] as any).text).toBe("continue in ACP now")
  })

  test("hasUnseenNonAcpAssistantHistory only fires after a model switch", () => {
    // Normal ACP-to-ACP flow: no handoff.
    expect(
      hasUnseenNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "First ACP prompt" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "ACP reply" }],
          providerOptions: { "antigravity-acp": { acp: true } },
        },
        { role: "user", content: [{ type: "text", text: "follow-up in ACP" }] },
      ] as any),
    ).toBe(false)
    // Muse Spark -> ACP, or ACP -> Muse Spark -> ACP: handoff.
    expect(
      hasUnseenNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "assistant", content: [{ type: "text", text: "foreign reply" }] },
        { role: "user", content: [{ type: "text", text: "continue in ACP" }] },
      ] as any),
    ).toBe(true)
    expect(
      hasUnseenNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "First ACP prompt" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "ACP reply" }],
          providerOptions: { "antigravity-acp": { acp: true } },
        },
        { role: "user", content: [{ type: "text", text: "ask Muse Spark" }] },
        { role: "assistant", content: [{ type: "text", text: "spark reply" }] },
        { role: "user", content: [{ type: "text", text: "back to ACP" }] },
      ] as any),
    ).toBe(true)
  })

  test("keeps the AGY session across ACP model switches and hands off foreign replies", async () => {
    type Request = Parameters<typeof restoreAcpHistoryMarkers>[0]
    type StoredMessage = Effect.Success<ReturnType<Parameters<typeof restoreAcpHistoryMarkers>[1]>>[number]
    type StoredAssistant = Extract<StoredMessage, { type: "assistant" }>
    const sessionID = "ses-model-switch" as Request["sessionID"]
    const history: StoredAssistant[] = []
    const models: Array<[string, string]> = []
    const prompts: Array<{ session: string; blocks: readonly AcpContentBlock[] }> = []
    const closed: string[] = []
    let created = 0
    let historyReads = 0
    const readHistory = () => Effect.sync(() => {
      historyReads++
      return history
    })
    const proc = {
      isClosed: false,
      initialize: async () => {},
      authenticate: async () => {},
      newSession: async () => ({ sessionId: `acp-${++created}` }),
      setMode: async () => {},
      setModel: async (session: string, model: string) => { models.push([session, model]) },
      closeSession: async (session: string) => { closed.push(session) },
      prompt: async (session: string, blocks: readonly AcpContentBlock[]) => {
        prompts.push({ session, blocks })
        return { stopReason: "end_turn" }
      },
      dispose: async () => {},
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => proc as unknown as AcpProcess,
    })
    function assistant(text: string, modelID: string, providerID = ACP_PROVIDER_ID, status?: "local" | "mixed"): StoredAssistant {
      const content: StoredAssistant["content"] = status === "mixed"
        ? [{ type: "text", text }, { type: "text", text: "plugin reloaded", native: { localStatus: true } }]
        : [{ type: "text", text, ...(status === "local" ? { native: { localStatus: true } } : {}) }]
      const message: StoredAssistant = {
        type: "assistant",
        id: `msg-${history.length}` as StoredAssistant["id"],
        agent: "build" as StoredAssistant["agent"],
        model: { id: modelID, providerID } as StoredAssistant["model"],
        content,
        time: { created: DateTime.makeUnsafe(0) },
      }
      history.push(message)
      return message
    }
    async function send(model: string, text: string, replies: readonly StoredAssistant[] = [], keepMarker = false) {
      const input: Request = { sessionID, messages: replies.map((reply) => ({
        id: reply.id,
        role: "assistant",
        content: reply.content.flatMap((part) => part.type === "text" ? [{
          type: "text" as const,
          text: part.text,
          ...(keepMarker && reply.model.id === model ? { providerMetadata: { [ACP_PROVIDER_ID]: part.native ?? { acp: true } } } : {}),
        }] : []),
      })) }
      await Effect.runPromise(restoreAcpHistoryMarkers(input, readHistory))
      const prompt: LanguageModelV3CallOptions["prompt"] = input.messages.flatMap((message) => message.role === "assistant" ? [{
        role: "assistant" as const,
        content: message.content.flatMap((part) => part.type === "text" ? [{
          type: "text" as const,
          text: part.text,
          providerOptions: part.providerMetadata as LanguageModelV3CallOptions["providerOptions"],
        }] : []),
      }] : [])
      prompt.push({ role: "user", content: [{ type: "text", text }] })
      const { stream } = await bridge.createLanguageModel(model).doStream({ prompt, headers: { "x-opencode-session-id": sessionID } })
      expect((await readAllParts(stream)).some((part) => part.type === "error")).toBe(false)
    }
    try {
      await send("gemini-4-neon", "start")
      const neon = assistant("Neon reply", "gemini-4-neon")
      await send("gemini-4-neon", "same model", [neon], true)
      expect(historyReads).toBe(0)

      await send("gemini-4-hydrogen", "switch to Hydrogen", [neon])
      const hydrogen = assistant("Hydrogen reply", "gemini-4-hydrogen")
      await send("gemini-4-neon", "switch back to Neon", [neon, hydrogen])
      expect(historyReads).toBe(2)
      expect(created).toBe(1)
      expect(closed).toEqual([])
      expect(models).toEqual([
        ["acp-1", "gemini-4-neon-high"],
        ["acp-1", "gemini-4-hydrogen-high"],
        ["acp-1", "gemini-4-neon-high"],
      ])
      expect(prompts.slice(2)).toEqual([
        { session: "acp-1", blocks: [{ type: "text", text: "switch to Hydrogen" }] },
        { session: "acp-1", blocks: [{ type: "text", text: "switch back to Neon" }] },
      ])

      const mixed = assistant("partial reply", "gemini-4-neon", ACP_PROVIDER_ID, "mixed")
      await send("gemini-4-neon", "continue after a local notice", [hydrogen, mixed], true)
      expect(historyReads).toBe(3)
      expect(created).toBe(1)
      expect(closed).toEqual([])

      const olderStatus = assistant("earlier cooldown", "gemini-4-hydrogen", ACP_PROVIDER_ID, "local")
      const foreign = assistant("foreign reply", "other-model", "other-provider")
      const status = assistant("later cooldown", "gemini-4-hydrogen", ACP_PROVIDER_ID, "local")
      await send("gemini-4-neon", "back from another provider", [hydrogen, olderStatus, foreign, status])
      expect(closed).toEqual(["acp-1"])
      expect(prompts.at(-1)?.session).toBe("acp-2")
      expect(JSON.stringify(prompts.at(-1)?.blocks)).toContain("foreign reply")
      expect(JSON.stringify(prompts.at(-1)?.blocks)).not.toContain("cooldown")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("buildAgySpawnEnv scrubs ambient keys only for oauth-personal", () => {
    // Explicit oauth-personal with stray ambient keys: scrubbed (the collision case).
    const oauthEnv = buildAgySpawnEnv({
      ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal",
      GEMINI_API_KEY: "k",
      GOOGLE_API_KEY: "g",
      GOOGLE_APPLICATION_CREDENTIALS: "/creds.json",
      OTHER: "keep",
    } as any)
    expect(oauthEnv.GEMINI_API_KEY).toBeUndefined()
    expect(oauthEnv.GOOGLE_API_KEY).toBeUndefined()
    expect(oauthEnv.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined()
    expect(oauthEnv.OTHER).toBe("keep")

    const keyEnv = buildAgySpawnEnv({
      ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key",
      GEMINI_API_KEY: "k",
      GOOGLE_API_KEY: "g",
    } as any)
    expect(keyEnv.GEMINI_API_KEY).toBe("k")
    expect(keyEnv.GOOGLE_API_KEY).toBe("g")

    const platformEnv = buildAgySpawnEnv({
      ANTIGRAVITY_ACP_AUTH_METHOD: "agent-platform",
      GOOGLE_APPLICATION_CREDENTIALS: "/creds.json",
    } as any)
    expect(platformEnv.GOOGLE_APPLICATION_CREDENTIALS).toBe("/creds.json")

    // oauth-business is also a browser OAuth flow: ambient keys are scrubbed too.
    const businessEnv = buildAgySpawnEnv({
      ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-business",
      GEMINI_API_KEY: "k",
      GOOGLE_API_KEY: "g",
      GOOGLE_APPLICATION_CREDENTIALS: "/creds.json",
    } as any)
    expect(businessEnv.GEMINI_API_KEY).toBeUndefined()
    expect(businessEnv.GOOGLE_API_KEY).toBeUndefined()
    expect(businessEnv.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined()
  })

  test("freshSession fallback sends a text handoff for prior ACP turns, thin for brand-new threads", async () => {
    // Even when all prior turns were ACP-marked (no model switch), a fresh
    // session/new after a failed resume owns no history — hand it off as text
    // so the earlier conversation isn't silently lost.
    const acpPrompt = [
      { role: "user", content: [{ type: "text", text: "First ACP question" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "ACP answer one" }],
        providerOptions: { "antigravity-acp": { acp: true } },
      },
      { role: "user", content: [{ type: "text", text: "Follow-up in ACP" }] },
    ] as any

    async function runWithFresh(freshSession: boolean, prompt = acpPrompt) {
      const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
      let capturedPrompt: any[] | undefined
      ;(bridge as any).ensureAcpSession = async (s: any) => {
        const fakeProc = {
          setModel: async () => {},
          setConfigOption: async () => {},
          prompt: async (_sid: string, prompt: any[]) => {
            capturedPrompt = prompt
            return { stopReason: "end_turn" }
          },
        }
        return { proc: fakeProc, acpSessionId: "acp-fresh", freshSession }
      }
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt,
        headers: { "x-opencode-session-id": "fresh-sess" },
      } as any)
      const parts = await readAllParts(res.stream)
      expect(parts.some((p) => p.type === "error")).toBe(false)
      expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
      await bridge.disposeAll()
      return capturedPrompt as any[] | undefined
    }

    const handoffPrompt = await runWithFresh(true)
    expect(handoffPrompt).toBeDefined()
    const handoffHead = handoffPrompt!.find((b) => b.type === "text")?.text ?? ""
    expect(handoffHead).toContain(TEXT_ONLY_HANDOFF_HEADER)
    expect(handoffHead).toContain("ACP answer one")
    expect((handoffPrompt![handoffPrompt!.length - 1] as any).text).toBe("Follow-up in ACP")

    const truncated = await runWithFresh(true, [
      { role: "user", content: [{ type: "text", text: "x".repeat(20_000) }] },
      ...acpPrompt.slice(1),
    ])
    expect(truncated?.[0].text).toStartWith("<system-reminder>\n")
    expect(truncated?.[0].text).toContain("opencode session export fresh-sess")
    expect(truncated?.[1].text).toContain("ACP answer one")
    expect(truncated?.[2].text).toBe("Follow-up in ACP")

    // Brand-new conversation (single user turn, nothing prior): raw thin prompt.
    const thinOnly = await (async () => {
      const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
      let capturedPrompt: any[] | undefined
      ;(bridge as any).ensureAcpSession = async (s: any) => {
        const fakeProc = {
          setModel: async () => {},
          setConfigOption: async () => {},
          prompt: async (_sid: string, prompt: any[]) => {
            capturedPrompt = prompt
            return { stopReason: "end_turn" }
          },
        }
        return { proc: fakeProc, acpSessionId: "acp-new", freshSession: true }
      }
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Hello fresh thread" }] }],
        headers: { "x-opencode-session-id": "brand-new" },
      } as any)
      await readAllParts(res.stream)
      await bridge.disposeAll()
      return capturedPrompt as any[] | undefined
    })()
    expect(thinOnly).toHaveLength(1)
    expect((thinOnly![0] as any).text).toBe("Hello fresh thread")
  })

  test("concurrent starters join one in-flight start; invalidation yields exactly one retry install", async () => {
    const factoryCalls: any[] = []
    let openFirstInit!: () => void
    const makeFakeProc = () => {
      const callIndex = factoryCalls.length
      const state = { disposed: false, closed: false }
      let resolveFirstInit!: () => void
      const firstGate = new Promise<void>((r) => {
        resolveFirstInit = r
      })
      if (callIndex === 0) openFirstInit = () => resolveFirstInit()
      const fake: any = {
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: () => (callIndex === 0 ? firstGate : Promise.resolve()),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: `acp-fan-${callIndex}` }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        dispose: async () => {
          state.disposed = true
          state.closed = true
        },
      }
      factoryCalls.push(fake)
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => makeFakeProc(),
    })
    const s = (bridge as any).getOrCreateSession("fan-sess")

    // Two concurrent starters while the first initialize is gated: single spawn.
    const p1 = (bridge as any).ensureAcpSession(s)
    const p2 = (bridge as any).ensureAcpSession(s)
    await new Promise((r) => setTimeout(r, 20))
    expect(factoryCalls.length).toBe(1)

    // Invalidate mid-flight via a real reset (bumps generation, awaits the lock).
    const pr = bridge.resetSession("fan-sess")
    expect((bridge as any).getOrCreateSession("fan-sess").startGeneration).toBe(1)
    openFirstInit()
    await pr
    const [r1, r2] = await Promise.all([p1, p2])

    // Exactly one retry install; the stale proc was disposed, never installed.
    expect(factoryCalls.length).toBe(2)
    expect(factoryCalls[0].disposed).toBe(true)
    expect(factoryCalls[1].disposed).toBe(false)
    expect(r1.proc).toBe(factoryCalls[1])
    expect(r2.proc).toBe(factoryCalls[1])
    expect(r1.acpSessionId).toBe("acp-fan-1")
    expect((bridge as any).getOrCreateSession("fan-sess").proc).toBe(factoryCalls[1])
    // No orphan procs: only the installed one remains tracked.
    expect((bridge as any).activeProcs.size).toBe(1)
    expect((bridge as any).activeProcs.has(factoryCalls[1])).toBe(true)
    await bridge.disposeAll()
  })

  test.each(["initialize", "setMode"])("setCodeMode during startup invalidates the stale start at %s", async (pauseAt) => {
    const factoryCalls: any[][] = []
    const startupGate = Promise.withResolvers<void>()
    let paused = false
    const makeFakeProc = () => {
      const callIndex = factoryCalls.length
      const state = { disposed: false, newSessionServers: [] as any[], closed: false }
      const pause = async (step: string) => {
        if (callIndex !== 0 || step !== pauseAt) return
        paused = true
        await startupGate.promise
      }
      const fake: any = {
        newSessionServers: state.newSessionServers,
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: () => pause("initialize"),
        authenticate: async () => ({}),
        newSession: async (params: any) => {
          state.newSessionServers.push(params.mcpServers)
          return { sessionId: `acp-${callIndex}` }
        },
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setMode: () => pause("setMode"),
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        dispose: async () => {
          state.disposed = true
        },
      }
      factoryCalls.push([fake])
      return fake
    }

    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => makeFakeProc(),
    })
    const s = (bridge as any).getOrCreateSession("race-sess")
    s.mode = "auto"
    expect(s.startGeneration).toBe(0)

    const startP = (bridge as any).ensureAcpSession(s)
    await waitFor(() => paused)
    expect(factoryCalls.length).toBe(1)

    // Flip the mode mid-startup: reset invalidates the in-flight start...
    const modeP = bridge.setCodeMode("race-sess", true)
    expect((bridge as any).getOrCreateSession("race-sess").startGeneration).toBe(1)
    // ...then let the stale start proceed; it must dispose itself, not install.
    startupGate.resolve()
    await modeP
    // The original ensure transparently retried and installed with the new mode.
    const ensured = await startP
    expect(factoryCalls[0][0].disposed).toBe(true)
    expect(factoryCalls.length).toBe(2)
    expect(ensured.acpSessionId).toBe("acp-1")
    expect(factoryCalls[1][0].disposed).toBe(false)
    // Retry installed with the NEW mode: single oc MCP server.
    expect(factoryCalls[1][0].newSessionServers).toHaveLength(1)
    expect(factoryCalls[1][0].newSessionServers[0]).toHaveLength(1)
    expect(factoryCalls[1][0].newSessionServers[0][0].name).toBe("oc")
    expect((bridge as any).getOrCreateSession("race-sess").proc).toBe(factoryCalls[1][0])
    expect(bridge.getState("race-sess").codeModeEnabled).toBe(true)
    await bridge.disposeAll()
  })

  test("warmSession(sessionID) pre-warms so the first turn reuses it without a second spawn", async () => {
    const factoryCalls: any[] = []
    const makeFakeProc = () => {
      const state = { disposed: false, closed: false, prompts: [] as any[] }
      const fake: any = {
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-warm-1" }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setModel: async () => {},
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        prompt: async (_sid: string, prompt: any[]) => {
          state.prompts.push(prompt)
          return { stopReason: "end_turn" }
        },
        dispose: async () => {
          state.disposed = true
          state.closed = true
        },
        _prompts: state.prompts,
      }
      factoryCalls.push(fake)
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => makeFakeProc(),
    })

    const st = await bridge.warmSession("ses-warm-1")
    expect(st.sessionID).toBe("ses-warm-1")
    await waitFor(() => (bridge as any).getOrCreateSession("ses-warm-1").proc !== undefined)
    expect(factoryCalls.length).toBe(1)
    expect(bridge.getState("ses-warm-1").connected).toBe(true)

    // First real turn must reuse the warmed session — no second spawn.
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello warmed ACP" }] }],
      headers: { "x-opencode-session-id": "ses-warm-1" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(factoryCalls.length).toBe(1)
    expect(factoryCalls[0]._prompts).toHaveLength(1)
    await bridge.disposeAll()
  })

  test("first turn after prewarming reloads tools and prompts the original AGY session", async () => {
    const sessionID = "ses-tools-refresh"
    const originalID = "acp-with-history"
    const storageKey = `antigravity-acp:session:${sessionID}`
    const ctx = makeMockCtx({ [storageKey]: originalID })
    const resumed: Array<{ worker: number; id: string; tools: string[] }> = []
    const prompts: Array<{ worker: number; id: string; blocks: readonly AcpContentBlock[] }> = []
    let workers = 0
    let disposed = 0
    let created = 0
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const worker = ++workers
        let closed = false
        return {
          get isClosed() { return closed },
          initialize: async () => {},
          authenticate: async () => {},
          newSession: async () => ({ sessionId: `unexpected-${++created}` }),
          resumeSession: async ({ sessionId, mcpServers }: Parameters<AcpProcess["resumeSession"]>[0]) => {
            const server = mcpServers?.[0]
            if (!server) throw new Error("missing Code Mode MCP server")
            const response = await fetch(server.url, {
              method: "POST",
              headers: { "Content-Type": "application/json", ...Object.fromEntries((server.headers ?? []).map(({ name, value }) => [name, value])) },
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
            })
            if (!response.ok) throw new Error(`tools/list failed: ${response.status}`)
            const data = await response.json() as { result: { tools: Array<{ name: string }> } }
            resumed.push({ worker, id: sessionId, tools: data.result.tools.map(({ name }) => name) })
            return { sessionId }
          },
          setMode: async () => {},
          setModel: async () => {},
          closeSession: async () => {},
          prompt: async (id: string, blocks: readonly AcpContentBlock[]) => {
            if (closed) throw new Error("prompt sent to closed worker")
            prompts.push({ worker, id, blocks })
            return { stopReason: "end_turn" }
          },
          dispose: async () => {
            closed = true
            disposed++
          },
        } as unknown as AcpProcess
      },
    })
    try {
      await bridge.warmSession(sessionID)
      await waitFor(() => bridge.getState(sessionID).connected)
      expect(resumed).toEqual([{ worker: 1, id: originalID, tools: [] }])

      bridge.updateContextSnapshot(sessionID, {
        systemText: "",
        agent: "build",
        tools: { mytool: { description: "read a value", input: { type: "object" } } },
      })

      const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream({
        headers: { "x-opencode-session-id": sessionID },
        prompt: [
          { role: "assistant", content: [{ type: "text", text: "original AGY reply", providerOptions: { [ACP_PROVIDER_ID]: { acp: true } } }] },
          { role: "user", content: [{ type: "text", text: "continue with tools" }] },
        ],
      })
      const parts = await readAllParts(stream)
      expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
      expect(parts.some((part) => part.type === "tool-call" && part.toolName === "New Session")).toBe(false)
      expect(resumed).toEqual([{ worker: 1, id: originalID, tools: [] }, { worker: 2, id: originalID, tools: ["mytool"] }])
      expect(disposed).toBe(1)
      expect(created).toBe(0)
      expect(await Effect.runPromise(ctx.storage.get(storageKey))).toBe(originalID)
      expect(prompts).toEqual([{ worker: 2, id: originalID, blocks: [{ type: "text", text: "continue with tools" }] }])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("shows the ID of a session created during warmup on the first primary turn only", async () => {
    const sessionID = "ses-warmed-new"
    const acpSessionId = "agy-warmed-new"
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => ({
        isClosed: false,
        initialize: async () => {},
        authenticate: async () => {},
        newSession: async () => ({ sessionId: acpSessionId }),
        resumeSession: async ({ sessionId }: Parameters<AcpProcess["resumeSession"]>[0]) => ({ sessionId }),
        setModel: async () => {},
        setMode: async () => {},
        prompt: async () => ({ stopReason: "end_turn" }),
        dispose: async () => {},
      }) as unknown as AcpProcess,
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const request: LanguageModelV3CallOptions = {
      headers: { "x-opencode-session-id": sessionID },
      prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    }

    try {
      await bridge.warmSession(sessionID)
      await waitFor(() => bridge.getState(sessionID).acpSessionId === acpSessionId)
      const first = await readAllParts((await lm.doStream(request)).stream)
      expect(first.slice(1, 3)).toMatchObject([
        { type: "tool-call", toolCallId: `${ACP_NATIVE_TOOL_ID_PREFIX}session_new_${acpSessionId}`, toolName: "New Session", input: JSON.stringify({ id: acpSessionId }), providerExecuted: true },
        { type: "tool-result", toolCallId: `${ACP_NATIVE_TOOL_ID_PREFIX}session_new_${acpSessionId}`, toolName: "New Session", result: { type: "content", value: [{ type: "text", text: acpSessionId }] } },
      ])
      const next = await readAllParts((await lm.doStream(request)).stream)
      expect(next.some((part) => part.type === "tool-call")).toBe(false)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("a completed checkpoint starts one AGY session from its summary, even across plugin reload", async () => {
    type Request = Parameters<typeof readAcpCompactionID>[0]
    type StoredMessage = Effect.Success<ReturnType<Parameters<typeof readAcpCompactionID>[1]>>[number]
    const sessionID = "ses-compacted" as Request["sessionID"]
    const checkpointID = "msg-compaction" as StoredMessage["id"]
    const checkpointText = "<conversation-checkpoint>\n<summary>Keep the design decisions.</summary>\n</conversation-checkpoint>"
    const rendered: Request = { sessionID, messages: [{ id: checkpointID, role: "user", content: [{ type: "text", text: checkpointText }] }] }
    const base = { id: checkpointID, type: "compaction", reason: "manual", time: { created: DateTime.makeUnsafe(0) } } as const
    const cancelled = await Effect.runPromise(readAcpCompactionID(rendered, () => Effect.succeed([
      { ...base, status: "failed", error: { type: "aborted", message: "Compaction cancelled" } },
    ])))
    expect(cancelled).toBeUndefined()
    const completed = await Effect.runPromise(readAcpCompactionID(rendered, () => Effect.succeed([
      { ...base, status: "completed", summary: "Keep the design decisions." },
    ])))
    expect(completed).toBe(checkpointID)

    const mappingKey = `antigravity-acp:session:${sessionID}`
    const ctx = makeMockCtx({ [mappingKey]: "agy-original" })
    ctx.storage.remove = () => Effect.fail(new Error("Cannot delete old mapping"))
    const setStorage = ctx.storage.set
    let failSeedWrite = false
    ctx.storage.set = (key: string, value: { compaction?: { seeded: boolean } } | string) => {
      if (failSeedWrite && key === mappingKey && typeof value !== "string" && value.compaction?.seeded) {
        return Effect.fail(new Error("Cannot confirm summary handoff"))
      }
      return setStorage(key, value)
    }
    const prompts: Array<{ id: string; blocks: readonly AcpContentBlock[] }> = []
    const resumed: string[] = []
    const closed: string[] = []
    const modelEntered = Promise.withResolvers<void>()
    const releaseModel = Promise.withResolvers<void>()
    const releasePrompt = Promise.withResolvers<void>()
    let holdModel = false
    let created = 0
    const makeBridge = () => new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: () => ({
        isClosed: false,
        initialize: async () => {},
        authenticate: async () => {},
        newSession: async () => ({ sessionId: `agy-${++created}` }),
        resumeSession: async ({ sessionId }: Parameters<AcpProcess["resumeSession"]>[0]) => {
          resumed.push(sessionId)
          return { sessionId }
        },
        setMode: async () => {},
        setModel: async () => {
          if (!holdModel) return
          modelEntered.resolve()
          await releaseModel.promise
        },
        closeSession: async (id: string) => { closed.push(id) },
        prompt: async (id: string, blocks: readonly AcpContentBlock[]) => {
          prompts.push({ id, blocks })
          if (blocks.some((block) => block.type === "text" && block.text === "after compact")) await releasePrompt.promise
          return { stopReason: "end_turn" }
        },
        dispose: async () => {},
      }) as unknown as AcpProcess,
    })
    function request(text: string | undefined, compactionID?: string): LanguageModelV3CallOptions {
      const user = (value: string) => ({ role: "user" as const, content: [{ type: "text" as const, text: value }] })
      const headers = { "x-opencode-session-id": sessionID }
      if (!compactionID) return { headers, prompt: [user(text ?? "Continue.")] }
      const prompt = [user("old transcript"), user(checkpointText)]
      const ids = ["old", compactionID]
      if (text !== undefined) {
        prompt.push(user(text))
        ids.push("new")
      }
      const options = withUserIds(headers, prompt, ids)
      return { ...options, providerOptions: { [ACP_PROVIDER_ID]: { ...options.providerOptions?.[ACP_PROVIDER_ID], [ACP_COMPACTION_ID_OPTION]: compactionID } } }
    }
    async function send(bridge: SessionBridgeManager, options: LanguageModelV3CallOptions) {
      const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream(options)
      expect((await readAllParts(stream)).find((part) => part.type === "finish")?.finishReason.unified).toBe("stop")
    }

    const first = makeBridge()
    try {
      await send(first, request("after cancellation", cancelled))
      expect(prompts).toEqual([{ id: "agy-original", blocks: [{ type: "text", text: "after cancellation" }] }])
      expect(created).toBe(0)
      holdModel = true
      const lm = first.createLanguageModel("gemini-4-neon")
      const pending = lm.doStream(request("after compact", completed))
      await modelEntered.promise
      const overlap = await lm.doStream(request("overlapping request", completed))
      expect((await readAllParts(overlap.stream)).find((part) => part.type === "finish")?.finishReason.raw).toBe("acp_compaction_starting")
      holdModel = false
      releaseModel.resolve()
      const { stream } = await pending
      expect(closed).toEqual(["agy-original"])
      expect(prompts.at(-1)).toEqual({ id: "agy-1", blocks: [{ type: "text", text: checkpointText }, { type: "text", text: "after compact" }] })
      expect(await Effect.runPromise(ctx.storage.get(mappingKey))).toEqual({ acpSessionId: "agy-1", compaction: { id: completed, seeded: false } })
      await first.disposeAll()
      const parts = await readAllParts(stream)
      expect(parts.find((part) => part.type === "tool-call")).toMatchObject({ toolName: "New Session", input: JSON.stringify({ id: "agy-1" }) })
      expect(parts.find((part) => part.type === "finish")?.finishReason.raw).toBe("plugin_unloaded")
    } finally {
      await first.disposeAll()
      releaseModel.resolve()
      releasePrompt.resolve()
    }

    const reloaded = makeBridge()
    try {
      await send(reloaded, request("retry", completed))
      expect(prompts.at(-1)).toEqual({ id: "agy-1", blocks: [{ type: "text", text: checkpointText }, { type: "text", text: "retry" }] })
      expect(await Effect.runPromise(ctx.storage.get(mappingKey))).toEqual({ acpSessionId: "agy-1", compaction: { id: completed, seeded: true } })
    } finally {
      await reloaded.disposeAll()
    }
    const resumedAfterSeed = makeBridge()
    try {
      await send(resumedAfterSeed, request("follow-up", completed))
      expect(resumed).toEqual(["agy-original", "agy-1", "agy-1"])
      expect(created).toBe(1)
      expect(prompts.at(-1)).toEqual({ id: "agy-1", blocks: [{ type: "text", text: "follow-up" }] })
      failSeedWrite = true
      await send(resumedAfterSeed, request(undefined, "msg-auto-compaction"))
      expect(closed).toEqual(["agy-original", "agy-1"])
      expect(created).toBe(2)
      expect(prompts.at(-1)).toEqual({ id: "agy-2", blocks: [{ type: "text", text: checkpointText }, { type: "text", text: "Continue." }] })
      expect(await Effect.runPromise(ctx.storage.get(mappingKey))).toEqual({ acpSessionId: "agy-2", compaction: { id: "msg-auto-compaction", seeded: false } })
    } finally {
      await resumedAfterSeed.disposeAll()
    }
    failSeedWrite = false
    const resumedAfterWriteFailure = makeBridge()
    try {
      await send(resumedAfterWriteFailure, request("follow-up after write failure", "msg-auto-compaction"))
      expect(resumed.at(-1)).toBe("agy-2")
      expect(created).toBe(2)
      expect(await Effect.runPromise(ctx.storage.get(mappingKey))).toEqual({ acpSessionId: "agy-2", compaction: { id: "msg-auto-compaction", seeded: true } })
    } finally {
      await resumedAfterWriteFailure.disposeAll()
    }
  })

  test("warmSession('') parks a spare that the first real session claims; disposeAll cleans unclaimed spares", async () => {
    const factoryCalls: any[] = []
    const makeFakeProc = () => {
      const state = { disposed: false, closed: false, prompts: [] as any[] }
      const fake: any = {
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-claimed-1" }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        prompt: async (_sid: string, prompt: any[]) => {
          state.prompts.push(prompt)
          return { stopReason: "end_turn" }
        },
        dispose: async () => {
          state.disposed = true
          state.closed = true
        },
        _prompts: state.prompts,
      }
      factoryCalls.push(fake)
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => makeFakeProc(),
    })

    await bridge.warmSession("")
    await waitFor(() => (bridge as any).warmSpare?.proc !== undefined)
    expect(factoryCalls.length).toBe(1)
    const spare = factoryCalls[0]
    expect(spare.disposed).toBe(false)

    // First real turn with a fresh ses_... id claims the spare — no new spawn.
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "first message in new tab" }] }],
      headers: { "x-opencode-session-id": "ses-claim-1" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(factoryCalls.length).toBe(1)
    expect((bridge as any).warmSpare).toBeUndefined()
    expect((bridge as any).getOrCreateSession("ses-claim-1").proc).toBe(spare)
    expect(spare._prompts).toHaveLength(1)

    // Park another spare, then dispose: the unclaimed spare must be disposed, zero leaks.
    await bridge.warmSession("")
    await waitFor(() => (bridge as any).warmSpare?.proc !== undefined)
    expect(factoryCalls.length).toBe(2)
    const spare2 = factoryCalls[1]
    await bridge.disposeAll()
    expect(spare2.disposed).toBe(true)
    expect((bridge as any).warmSpare).toBeUndefined()
    expect((bridge as any).activeProcs.size).toBe(0)
  })

  test("warmSession stays quiet during circuit-breaker cooldown", async () => {
    let spawns = 0
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        spawns++
        throw new Error("must not spawn during cooldown")
      },
    })
    ;(bridge as any).tripCircuitBreaker("RESOURCE_EXHAUSTED (code 429)")
    expect(bridge.isCircuitOpen()).toBe(true)
    await bridge.warmSession("ses-cool-1")
    await bridge.warmSession("")
    expect(spawns).toBe(0)
    await bridge.disposeAll()
  })

  test("warmSession does not reinstall after a reset invalidates it", async () => {
    const factoryCalls: any[] = []
    let openInit!: () => void
    const makeFakeProc = () => {
      const callIndex = factoryCalls.length
      const state = { disposed: false, closed: false }
      let resolveInit!: () => void
      const gate = new Promise<void>((r) => {
        resolveInit = r
      })
      if (callIndex === 0) openInit = () => resolveInit()
      const fake: any = {
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: () => (callIndex === 0 ? gate : Promise.resolve()),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: `acp-warm-${callIndex}` }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        dispose: async () => {
          state.disposed = true
          state.closed = true
        },
      }
      factoryCalls.push(fake)
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => makeFakeProc(),
    })

    // Kick off a background warm, then reset while it is still starting.
    const warmP = bridge.warmSession("ses-quiet-1")
    await waitFor(() => factoryCalls.length === 1)
    const resetP = bridge.resetSession("ses-quiet-1")
    expect((bridge as any).getOrCreateSession("ses-quiet-1").startGeneration).toBe(1)
    // Let the stale warm proceed: it must dispose itself and NOT reinstall.
    openInit()
    await resetP
    await warmP
    await new Promise((r) => setTimeout(r, 50))
    expect(factoryCalls.length).toBe(1)
    expect(factoryCalls[0].disposed).toBe(true)
    expect((bridge as any).getOrCreateSession("ses-quiet-1").proc).toBeUndefined()
    expect(bridge.getState("ses-quiet-1").connected).toBe(false)
    await bridge.disposeAll()
  })

  test("quotaBucketForModel maps models to their upstream quota pools", () => {
    expect(quotaBucketForModel("claude-opus-5-5")).toBe("claude-gpt")
    expect(quotaBucketForModel("claude-sonnet-5-5")).toBe("claude-gpt")
    expect(quotaBucketForModel("claude-opus-5-5-medium")).toBe("claude-gpt")
    expect(quotaBucketForModel("gpt-oss-120b-medium")).toBe("claude-gpt")
    expect(quotaBucketForModel("gemini-4-neon")).toBe("gemini")
    expect(quotaBucketForModel("gemini-4-hydrogen-high")).toBe("gemini")
    expect(quotaBucketForModel("gemini-pro-orchestrator-neon")).toBe("gemini")
    expect(quotaBucketForModel("gemini-3.8-flash")).toBe("gemini")
    expect(quotaBucketForModel("some-future-model")).toBe("other")
    expect(quotaBucketForModel("")).toBe("other")
  })

  test("quota trip on claude blocks its pool but preserves the session; gemini proceeds immediately", async () => {
    const factoryCalls: any[] = []
    let failNextPrompt: Error | undefined = new Error(
      "API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached",
    )
    const makeFakeProc = () => {
      const state = { disposed: false, closed: false, prompts: [] as any[], setModels: [] as string[] }
      const fake: any = {
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-quota-1" }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setModel: async (sid: string, modelId: string) => {
          state.setModels.push(modelId)
        },
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        prompt: async (_sid: string, prompt: any[]) => {
          state.prompts.push(prompt)
          if (failNextPrompt) {
            const err = failNextPrompt
            failNextPrompt = undefined
            throw err
          }
          return { stopReason: "end_turn" }
        },
        dispose: async () => {
          state.disposed = true
          state.closed = true
        },
        _state: state,
      }
      factoryCalls.push(fake)
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => makeFakeProc(),
    })

    // Turn 1 on claude-opus-5-5 hits pool quota.
    const lmClaude = bridge.createLanguageModel("claude-opus-5-5")
    const res1 = await lmClaude.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello claude" }] }],
      headers: { "x-opencode-session-id": "ses-quota-1" },
    } as any)
    const parts1 = await readAllParts(res1.stream)
    expect(parts1.some((p) => p.type === "error")).toBe(false)
    expect(parts1.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    const text1 = parts1.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
    expect(text1).toContain("quota")
    expect(factoryCalls.length).toBe(1)

    // Proc, session id, and storage all survive a pool-quota halt.
    const s = (bridge as any).getOrCreateSession("ses-quota-1")
    expect(s.proc).toBe(factoryCalls[0])
    expect(s.proc.isClosed).toBe(false)
    expect(s.acpSessionId).toBe("acp-quota-1")
    expect(factoryCalls[0].disposed).toBe(false)
    expect(await (bridge as any).runStorageGet("ses-quota-1")).toEqual({ acpSessionId: "acp-quota-1" })

    // Same-pool retry is gated without spawning or prompting.
    const promptsBefore = factoryCalls[0]._state.prompts.length
    const lmSonnet = bridge.createLanguageModel("claude-sonnet-5-5")
    const resBlocked = await lmSonnet.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello sonnet" }] }],
      headers: { "x-opencode-session-id": "ses-quota-1" },
    } as any)
    const blockedParts = await readAllParts(resBlocked.stream)
    expect(blockedParts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("circuit_open")
    expect(factoryCalls.length).toBe(1)
    expect(factoryCalls[0]._state.prompts.length).toBe(promptsBefore)
    // Session-bucket cooldown is exposed for the GUI banner.
    expect(bridge.getState("ses-quota-1").cooldownUntil).toBeGreaterThan(Date.now())

    // Other pool proceeds immediately on the SAME live session.
    const lmGemini = bridge.createLanguageModel("gemini-4-hydrogen")
    const resOk = await lmGemini.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello gemini" }] }],
      headers: { "x-opencode-session-id": "ses-quota-1" },
    } as any)
    const okParts = await readAllParts(resOk.stream)
    expect(okParts.some((p) => p.type === "error")).toBe(false)
    expect(okParts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(factoryCalls.length).toBe(1)
    expect((bridge as any).getOrCreateSession("ses-quota-1").proc).toBe(factoryCalls[0])
    expect(factoryCalls[0]._state.prompts.length).toBe(promptsBefore + 1)
    expect(factoryCalls[0]._state.setModels).toContain("gemini-4-hydrogen-high")
    await bridge.disposeAll()
  })

  test("fatal 403 trips the global breaker and tears the session down", async () => {
    const factoryCalls: any[] = []
    const makeFakeProc = () => {
      const state = { disposed: false, closed: false, prompts: [] as any[] }
      const fake: any = {
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-fatal-1" }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setModel: async () => {},
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        killImmediate: () => {
          state.closed = true
        },
        prompt: async () => {
          throw new Error("API error (attempt 1): PERMISSION_DENIED (code 403): access denied")
        },
        dispose: async () => {
          state.disposed = true
          state.closed = true
        },
      }
      factoryCalls.push(fake)
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => makeFakeProc(),
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "ses-fatal-1" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("api_error_halted")

    // Global path kills the proc, clears the session id + storage.
    const s = (bridge as any).getOrCreateSession("ses-fatal-1")
    expect(s.proc).toBeUndefined()
    expect(s.acpSessionId).toBeUndefined()
    expect(factoryCalls[0].isClosed).toBe(true)
    expect(await (bridge as any).runStorageGet("ses-fatal-1")).toBeUndefined()
    expect(bridge.getState("ses-fatal-1").cooldownUntil).toBeGreaterThan(Date.now())

    // Global cooldown blocks every pool — the turn never reaches prompt.
    const resBlocked = await bridge.createLanguageModel("claude-opus-5-5").doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello again" }] }],
      headers: { "x-opencode-session-id": "ses-fatal-1" },
    } as any)
    const blockedParts = await readAllParts(resBlocked.stream)
    expect(blockedParts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("circuit_open")
    expect(factoryCalls.length).toBe(1)
    await bridge.disposeAll()
  })

  test("sanitizes synthetic restart and cross-provider parts safely", () => {
    expect(
      isSyntheticRestartAfterError([
        {
          role: "assistant",
          content: [{ type: "text", text: "Antigravity ACP halted immediately after 1st upstream error" }],
        },
        {
          role: "user",
          content: [{ type: "text", text: "The server restarted while you were working. Continue." }],
        },
      ] as any),
    ).toBe(true)

    const nonAcpMsgs = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            name: "acp_bash",
            input: { command: "ls" },
            providerExecuted: true,
            providerMetadata: { "antigravity-acp": { acp: true } },
          },
        ],
      },
    ]
    sanitizeForNonAcpModel(nonAcpMsgs)
    expect(nonAcpMsgs[0].content[0].type).toBe("text")

    const acpMsgs = [
      {
        role: "assistant",
        content: [
          { type: "compaction", text: "Summary" },
          { type: "effort", value: "high" },
        ],
      },
    ]
    sanitizeForAcpModel(acpMsgs)
    expect(acpMsgs[0].content).toHaveLength(1)
    expect(acpMsgs[0].content[0].type).toBe("text")
  })
})

describe("CodeRabbit review findings: races, handoffs, scrubbing, budgets", () => {
  const SESSION_KEY_PREFIX = "antigravity-acp:session:"

  function makeIdleFakeProc(onPrompt?: (prompt: any[]) => Promise<any>) {
    const state = {
      disposed: false,
      closed: false,
      prompts: [] as any[],
      setModels: [] as string[],
    }
    const fake: any = {
      get disposed() {
        return state.disposed
      },
      get isClosed() {
        return state.closed
      },
      initialize: async () => ({}),
      authenticate: async () => ({}),
      newSession: async () => ({ sessionId: `acp-test-${Math.random().toString(36).slice(2, 8)}` }),
      resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
      setModel: async (_sid: string, modelId: string) => {
        state.setModels.push(modelId)
      },
      setMode: async () => {},
      setConfigOption: async () => {},
      closeSession: async () => {},
      notifyCancel: () => {},
      cancel: async () => {},
      prompt: async (_sid: string, prompt: any[]) => {
        state.prompts.push(prompt)
        if (onPrompt) return onPrompt(prompt)
        return { stopReason: "end_turn" }
      },
      dispose: async () => {
        state.disposed = true
        state.closed = true
      },
      _state: state,
    }
    return fake
  }

  test("finding 1: stale-start retry waits for reset cleanup before reading storage", async () => {
    const events: string[] = []
    const SESSION_ID = "ses-race-barrier"
    const SESSION_KEY = `${SESSION_KEY_PREFIX}${SESSION_ID}`
    let releaseRemove!: () => void
    const removeGate = new Promise<void>((r) => {
      releaseRemove = r
    })
    const ctx = makeMockCtx({ [SESSION_KEY]: "acp-stale" })
    const rawGet = ctx.storage.get.bind(ctx.storage)
    const rawRemove = ctx.storage.remove.bind(ctx.storage)
    ctx.storage.get = ((key: string) => {
      if (String(key) === SESSION_KEY) events.push(`get:${key}`)
      return rawGet(key)
    }) as any
    ctx.storage.remove = ((key: string) => {
      if (String(key) !== SESSION_KEY) return rawRemove(key)
      return Effect.promise(async () => {
        events.push(`remove-start:${key}`)
        await removeGate
        events.push(`remove-end:${key}`)
        await Effect.runPromise(rawRemove(key) as Effect.Effect<unknown>)
      }) as any
    }) as any

    const factoryCalls: any[] = []
    let openInit!: () => void
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const callIndex = factoryCalls.length
        const state = { disposed: false, closed: false }
        let resolveInit!: () => void
        const gate = new Promise<void>((r) => {
          resolveInit = r
        })
        if (callIndex === 0) openInit = () => resolveInit()
        const fake: any = {
          get disposed() {
            return state.disposed
          },
          get isClosed() {
            return state.closed
          },
          initialize: () => (callIndex === 0 ? gate : Promise.resolve()),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: `acp-race-${callIndex}` }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async () => ({ stopReason: "end_turn" }),
          dispose: async () => {
            state.disposed = true
            state.closed = true
          },
        }
        factoryCalls.push(fake)
        return fake
      },
    })

    // Start 1 parks at initialize; a reset invalidates it mid-flight.
    const s = (bridge as any).getOrCreateSession(SESSION_ID)
    const startP = (bridge as any).ensureAcpSession(s)
    await waitFor(() => factoryCalls.length === 1)
    const resetP = bridge.resetSession(SESSION_ID)
    expect((bridge as any).getOrCreateSession(SESSION_ID).startGeneration).toBe(1)
    openInit()
    await new Promise((r) => setTimeout(r, 50))
    // The stale start disposed itself; the retry is parked on the reset
    // barrier — no second spawn, and storage hasn't been read yet.
    expect(factoryCalls.length).toBe(1)
    expect(factoryCalls[0].disposed).toBe(true)
    expect(events.filter((e) => e === `get:${SESSION_KEY}`).length).toBe(0)
    expect(events).toContain(`remove-start:${SESSION_KEY}`)
    // Release cleanup; the retry may now read storage and spawn fresh.
    releaseRemove()
    const ensured = await startP
    await resetP
    expect(factoryCalls.length).toBe(2)
    expect(ensured.proc).toBe(factoryCalls[1])
    expect((bridge as any).getOrCreateSession(SESSION_ID).proc).toBe(factoryCalls[1])
    const readIdx = events.findIndex((e) => e === `get:${SESSION_KEY}`)
    const removeEndIdx = events.indexOf(`remove-end:${SESSION_KEY}`)
    expect(removeEndIdx).toBeGreaterThanOrEqual(0)
    expect(readIdx).toBeGreaterThan(removeEndIdx)
    await bridge.disposeAll()
  })

  test("finding 2: concurrent cooldown loads share one in-flight read", async () => {
    const getCalls: string[] = []
    let releaseReads!: () => void
    const readGate = new Promise<void>((r) => {
      releaseReads = r
    })
    const ctx = makeMockCtx({
      "antigravity-acp:cooldown:global": { until: Date.now() + 60_000, reason: "test-quota" },
    })
    const rawGet = ctx.storage.get.bind(ctx.storage)
    ctx.storage.get = ((key: string) => {
      getCalls.push(String(key))
      return Effect.promise(async () => {
        await readGate
        return await Effect.runPromise(rawGet(key))
      }) as any
    }) as any
    let spawns = 0
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: (() => {
        spawns++
        throw new Error("must not spawn during cooldown")
      }) as any,
    })
    const p1 = bridge.warmSession("ses-shared-a")
    const p2 = bridge.warmSession("ses-shared-b")
    await new Promise((r) => setTimeout(r, 50))
    // Both wait on the same in-flight load: no proc spawned while hydrating.
    expect(spawns).toBe(0)
    releaseReads()
    const [s1, s2] = await Promise.all([p1, p2])
    expect(s1.cooldownUntil).not.toBeNull()
    expect(s2.cooldownUntil).not.toBeNull()
    // Exactly one read pass over the cooldown keys (legacy + 4 buckets).
    expect(getCalls.filter((k) => k.startsWith("antigravity-acp:cooldown")).length).toBe(5)
    await bridge.disposeAll()
  })

  test("finding 3: idle warmed sessions are LRU-capped; active turns are never evicted", async () => {
    const factoryCalls: any[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const fake = makeIdleFakeProc()
        factoryCalls.push(fake)
        return fake as any
      },
    })
    for (const sid of ["w1", "w2", "w3"]) {
      await bridge.warmSession(sid)
      await waitFor(() => bridge.getState(sid).connected)
    }
    // Cap is 2: the oldest idle session was torn down.
    await waitFor(() => factoryCalls[0].disposed)
    expect(bridge.getState("w1").connected).toBe(false)
    expect(bridge.getState("w2").connected).toBe(true)
    expect(bridge.getState("w3").connected).toBe(true)
    // Pin w2 with an active turn: eviction must skip it.
    ;(bridge as any).getOrCreateSession("w2").activeTurn = { bufferedParts: [] } as any
    for (const sid of ["w4", "w5"]) {
      await bridge.warmSession(sid)
      await waitFor(() => bridge.getState(sid).connected)
    }
    await waitFor(() => factoryCalls[3].disposed)
    expect(bridge.getState("w2").connected).toBe(true)
    expect(factoryCalls[1].disposed).toBe(false)
    expect(bridge.getState("w5").connected).toBe(true)
    expect(bridge.getState("w4").connected).toBe(false)
    expect(factoryCalls[3].disposed).toBe(true)
    expect(factoryCalls[2].disposed).toBe(true)
    ;(bridge as any).getOrCreateSession("w2").activeTurn = undefined
    await bridge.disposeAll()
  })

  test("a title notification on ACP resume preserves the OpenCode session title", async () => {
    const sessionID = "ses-renamed-in-opencode"
    const acpSessionID = "acp-saved-title"
    const ctx = makeMockCtx({ [`${SESSION_KEY_PREFIX}${sessionID}`]: acpSessionID })
    const titleUpdates: string[] = []
    ctx.session.update = (update: { title?: string }) => {
      if (update.title !== undefined) titleUpdates.push(update.title)
      return Effect.void
    }
    let resumedID: string | undefined
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: ({ onUpdate }) => {
        const proc = makeIdleFakeProc()
        proc.resumeSession = async ({ sessionId }: { sessionId: string }) => {
          resumedID = sessionId
          onUpdate?.(sessionId, { sessionUpdate: "session_info_update", title: "Old AGY title" })
          return { sessionId }
        }
        return proc
      },
    })
    try {
      await bridge.warmSession(sessionID)
      await waitFor(() => bridge.getState(sessionID).connected)
      expect(resumedID).toBe(acpSessionID)
      expect(titleUpdates).toEqual([])
    } finally {
      await bridge.disposeAll()
    }
  })

  test("closing the last tab reclaims the process and reopening resumes its AGY session", async () => {
    const processes: ReturnType<typeof makeIdleFakeProc>[] = []
    const resumed: string[] = []
    const sessionID = "ses_tab_reclaim"
    const ctx = makeMockCtx()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const proc = makeIdleFakeProc()
        proc.resumeSession = async ({ sessionId }: { sessionId: string }) => {
          resumed.push(sessionId)
          return { sessionId }
        }
        processes.push(proc)
        return proc
      },
    })
    try {
      bridge.setTabOpen(sessionID, "window-1", true)
      bridge.setTabOpen(sessionID, "window-2", true)
      await bridge.warmSession(sessionID)
      await waitFor(() => bridge.getState(sessionID).connected)
      const acpSessionID = bridge.getState(sessionID).acpSessionId
      bridge.setTabOpen(sessionID, "window-1", false)
      await Bun.sleep(1100)
      expect(processes[0].disposed).toBe(false)

      bridge.setTabOpen(sessionID, "window-2", false)
      bridge.setTabOpen(sessionID, "window-1", true)
      await Bun.sleep(1100)
      expect(processes[0].disposed).toBe(false)

      bridge.setTabOpen(sessionID, "window-1", false)
      await waitFor(() => processes[0].disposed)
      expect(await Effect.runPromise(ctx.storage.get(`antigravity-acp:session:${sessionID}`))).toBe(acpSessionID)
      bridge.setTabOpen(sessionID, "window-1", true)
      await bridge.warmSession(sessionID)
      await waitFor(() => bridge.getState(sessionID).connected)
      expect(resumed).toEqual([acpSessionID])
      expect(processes).toHaveLength(2)
    } finally {
      await bridge.disposeAll()
    }
  }, 10_000)

  test.skipIf(process.platform !== "linux")("does not queue a second stopped shell after the original card shows cancellation", async () => {
    const ctx = makeMockCtx()
    const notices: unknown[] = []
    ctx.session.synthetic = (notice: unknown) => Effect.sync(() => notices.push(notice))
    const brain = fs.mkdtempSync(path.join(os.tmpdir(), "acp-cancel-"))
    const acp = crypto.randomUUID()
    const root = path.join(brain, acp, ".system_generated")
    const taskID = `${acp}/task-29`
    const sessionID = "ses_cancel_test"
    for (const name of ["messages", "logs"]) fs.mkdirSync(path.join(root, name), { recursive: true })
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      subagentBrain: brain,
      createProc: ({ onUpdate }) => {
        const proc = makeIdleFakeProc(async () => {
          onUpdate?.(acp, { sessionUpdate: "tool_call", toolCallId: "call_29", name: "run_command", rawInput: { CommandLine: "find ." }, status: "in_progress" })
          onUpdate?.(acp, { sessionUpdate: "tool_call_update", toolCallId: "call_29", status: "failed", rawOutput: "Command was terminated by signal or canceled." })
          const content = `Tool is running as a background task with task id: ${taskID}\nTask Description: rtk find .`
          const rows = [29, 30].map((step_index) => JSON.stringify({ step_index, created_at: new Date().toISOString(), status: "RUNNING", content: content.replace("task-29", `task-${step_index}`) }))
          fs.writeFileSync(path.join(root, "logs", "transcript.jsonl"), rows.join("\n"))
          const tool = { stepIndex: 29, conversationId: acp, toolCall: { id: "call_29", name: "run_command" } }
          fs.writeFileSync(path.join(root, "messages", `${crypto.randomUUID()}.json`), JSON.stringify({
            sender: taskID, recipient: acp, content: `Task id "${taskID}" was canceled with result:\nTool execution was canceled`, sourceMetadata: { tool },
          }))
          const sender = `${acp}/task-30`
          fs.writeFileSync(path.join(root, "messages", `${crypto.randomUUID()}.json`), JSON.stringify({
            sender, recipient: acp, content: `Task id "${sender}" was canceled with result:\nTool execution was canceled`,
            sourceMetadata: { tool: { ...tool, stepIndex: 30, toolCall: { id: "call_30", name: "run_command" } } },
          }))
          return { stopReason: "end_turn" }
        })
        proc.newSession = async () => ({ sessionId: acp })
        return proc
      },
    })
    try {
      const result = await bridge.createLanguageModel("gemini-4-neon").doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Find" }] }],
        headers: { "x-opencode-session-id": sessionID },
      })
      const parts = await readAllParts(result.stream)
      expect(parts.filter((part) => part.toolName === "shell")).toMatchObject([{ type: "tool-call" }, { type: "tool-result", isError: true }])
      await waitFor(() => notices.length > 0)
      expect(notices).toMatchObject([{ description: "task-30 · rtk find .", metadata: { state: "cancelled" } }])
    } finally {
      await bridge.disposeAll()
      fs.rmSync(brain, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform !== "linux")("releases the timer listener only when AGY reports expiry for the matching task", async () => {
    const brain = fs.mkdtempSync(path.join(os.tmpdir(), "acp-timer-"))
    const acp = crypto.randomUUID()
    const root = path.join(brain, acp, ".system_generated")
    const taskID = `${acp}/task-89`
    const events: string[] = []
    let listener = ""
    const watcher = new BackgroundShells(makeMockCtx(), brain, async (command) => { listener = command })
    const writeTimer = (stepIndex: number, title: string) => {
      fs.writeFileSync(path.join(root, "messages", `${crypto.randomUUID()}.json`), JSON.stringify({
        sender: taskID, recipient: acp, content: "Check CI status", timestamp: new Date().toISOString(),
        renderDetails: { messageTitle: title }, sourceMetadata: { conversationId: acp, stepIndex },
      }))
    }
    try {
      for (const name of ["logs", "messages"]) fs.mkdirSync(path.join(root, name), { recursive: true })
      watcher.watch("ses_timer", acp, () => false, (_, end) => events.push(end?.state ?? "running"))
      const content = `Tool is running as a background task with task id: ${taskID}\nTask Description: Timer: 25s, Prompt: Check CI status`
      const row = { step_index: 89, created_at: new Date().toISOString(), status: "RUNNING", content }
      fs.writeFileSync(path.join(root, "logs", "transcript.jsonl"), JSON.stringify(row))
      writeTimer(90, "25s timer: Timer has expired")
      writeTimer(89, "Timer pending")
      await watcher.refresh("ses_timer")
      await waitFor(() => !!listener)
      expect(events).toEqual(["running"])
      const dir = /-d '([^']+)'/.exec(listener)?.[1]
      if (!dir) throw new Error("Missing listener directory")
      expect(fs.existsSync(dir)).toBe(true)
      writeTimer(89, "25s timer: Timer has expired")
      await watcher.refresh("ses_timer")
      await waitFor(() => !fs.existsSync(dir))
      expect(events).toEqual(["running", "completed"])
      expect((await readBackgroundTaskUpdates(brain, acp, 0)).get(taskID)).toBe(false)
    } finally {
      watcher.dispose()
      fs.rmSync(brain, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform !== "linux")("tracks AGY tasks without copying stdout, deduplicates events and releases listeners on reset", async () => {
    const ctx = makeMockCtx()
    const brain = fs.mkdtempSync(path.join(os.tmpdir(), "acp-shell-"))
    const acp = crypto.randomUUID()
    const root = path.join(brain, acp, ".system_generated")
    const notices: { metadata: { state: string } }[] = []
    ctx.session.synthetic = (notice: typeof notices[number]) => Effect.sync(() => notices.push(notice))
    const commands: string[] = []
    const watcher = new BackgroundShells(ctx, brain, async (command) => { commands.push(command) })
    const running = new Set<string>()
    const endTask = (stepIndex: number, status: string, exit = 1) => {
      const sender = `${acp}/task-${stepIndex}`
      const tool = { conversationId: acp, stepIndex, toolCall: { name: "run_command", id: `call_${stepIndex}` } }
      const content = `Task id "${sender}" ${status} with result:\nCommand exited with code ${exit}.`
      fs.writeFileSync(path.join(root, "messages", `${crypto.randomUUID()}.json`), JSON.stringify({ sender, recipient: acp, sourceMetadata: { tool }, content }))
    }
    try {
      for (const name of ["logs", "messages", "tasks"]) fs.mkdirSync(path.join(root, name), { recursive: true })
      watcher.watch("ses_test", acp, () => true, (task, end) => end ? running.delete(task.taskID) : running.add(task.taskID))
      for (const n of [1, 2, 3, 4, 5]) {
        const content = `Tool is running as a background task with task id: ${acp}/task-${n}\nTask Description: echo ORIGINAL_COMMAND`
        const row = { step_index: n, created_at: new Date().toISOString(), status: "RUNNING", content }
        fs.appendFileSync(path.join(root, "logs", "transcript.jsonl"), JSON.stringify(row) + "\n")
        fs.writeFileSync(path.join(root, "tasks", `task-${n}.log`), "Z".repeat(1024 * 1024))
      }
      await waitFor(() => commands.length === 5)
      expect(running.size).toBe(5)
      const listeners = commands.map((command) => Bun.spawn(["sh", "-c", command], { stdout: "pipe" }))
      endTask(1, "finished")
      endTask(1, "finished")
      endTask(2, "was canceled")
      watcher.markDisplayed("ses_test", "call_4")
      watcher.markDisplayed("ses_test", "call_5")
      endTask(4, "finished", 0)
      endTask(4, "finished", 0)
      endTask(5, "finished", 1)
      await waitFor(() => notices.length >= 3)
      expect(notices.map((n) => n.metadata.state).sort()).toEqual(["cancelled", "completed", "error"])
      expect(notices.find((n) => n.metadata.state === "completed")).toMatchObject({ description: "task-4 · echo ORIGINAL_COMMAND", metadata: { exit: 0 } })
      for (const notice of notices) {
        expect(notice).toMatchObject({ delivery: "steer", resume: false, metadata: { source: "shell", acpBackground: true } })
      }
      expect([...running]).toEqual([`${acp}/task-3`])
      watcher.stop("ses_test")
      for (const listener of listeners) {
        const output = await new Response(listener.stdout).text()
        expect(output).toContain(".log")
        expect(output.length).toBeLessThan(512)
        expect(await listener.exited).toBe(0)
      }
      expect(commands.join("")).not.toContain("ORIGINAL_COMMAND")
      expect(commands).toHaveLength(5)
    } finally {
      watcher.dispose()
      fs.rmSync(brain, { recursive: true, force: true })
    }
  }, 10000)

  test("tab reclamation waits for both the ACP turn and a background command to finish", async () => {
    const sessionID = "ses_tab_background"
    const acpSessionID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    const taskID = `${acpSessionID}/task-42`
    const brain = fs.mkdtempSync(path.join(os.tmpdir(), "acp-tab-background-"))
    const mailbox = path.join(brain, acpSessionID, ".system_generated", "messages")
    fs.mkdirSync(mailbox, { recursive: true })
    const recordTask = (id: string, content: string) => fs.writeFileSync(path.join(mailbox, `${id}.json`), JSON.stringify({ sender: taskID, recipient: acpSessionID, content }))
    let finishTurn!: () => void
    const pendingTurn = new Promise<void>((resolve) => { finishTurn = resolve })
    const proc = makeIdleFakeProc(async () => {
      await pendingTurn
      return { stopReason: "end_turn" }
    })
    proc.newSession = async () => ({ sessionId: acpSessionID })
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => proc,
      subagentBrain: brain,
    })
    try {
      bridge.setTabOpen(sessionID, "window", true)
      const result = await bridge.createLanguageModel("gemini-4-neon").doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Run the task" }] }],
        headers: { "x-opencode-session-id": sessionID },
      })
      const parts = readAllParts(result.stream)
      bridge.setTabOpen(sessionID, "window", false)
      await Bun.sleep(1100)
      expect(proc.disposed).toBe(false)

      recordTask("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", "Background command is still running after 120s")
      finishTurn()
      await parts
      await Bun.sleep(1100)
      expect(proc.disposed).toBe(false)

      recordTask("cccccccc-cccc-cccc-cccc-cccccccccccc", `Task id "${taskID}" finished with result: Command exited with code 0.`)
      await waitFor(() => proc.disposed)
      expect(bridge.getState(sessionID).acpSessionId).toBe(acpSessionID)
    } finally {
      finishTurn()
      await bridge.disposeAll()
      fs.rmSync(brain, { recursive: true, force: true })
    }
  }, 10_000)

  test("finding 4: warm-installed fresh session triggers text handoff on first turn", async () => {
    const SESSION_ID = "ses-handoff-warm"
    const ctx = makeMockCtx({ [`antigravity-acp:session:${SESSION_ID}`]: "acp-stale" })
    let captured: any[] | undefined
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const fake = makeIdleFakeProc((prompt) => {
          captured = prompt
          return Promise.resolve({ stopReason: "end_turn" })
        })
        fake.resumeSession = async () => {
          throw new Error("session gone")
        }
        return fake as any
      },
    })
    await bridge.warmSession(SESSION_ID)
    await waitFor(() => bridge.getState(SESSION_ID).connected)
    // Resume failed during warm → fresh install armed the handoff flag.
    expect((bridge as any).getOrCreateSession(SESSION_ID).pendingFreshHandoff).toBe(true)

    const acpPrompt = [
      { role: "user", content: [{ type: "text", text: "First ACP question" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "ACP answer one" }],
        providerOptions: { "antigravity-acp": { acp: true } },
      },
      { role: "user", content: [{ type: "text", text: "Back to ACP now" }] },
    ] as any
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({ prompt: acpPrompt, headers: { "x-opencode-session-id": SESSION_ID } } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    const head = (captured ?? []).find((b) => b.type === "text")?.text ?? ""
    expect(head).toContain(TEXT_ONLY_HANDOFF_HEADER)
    expect(head).toContain("First ACP question")
    expect(head).toContain("ACP answer one")
    expect((captured ?? [])[(captured ?? []).length - 1].text).toBe("Back to ACP now")
    // The flag is consumed by the first real turn.
    expect((bridge as any).getOrCreateSession(SESSION_ID).pendingFreshHandoff).toBeFalsy()
    await bridge.disposeAll()

    // Control: resume succeeds → no flag, raw thin prompt.
    let captured2: any[] | undefined
    const ctx2 = makeMockCtx({ "antigravity-acp:session:ses-handoff-ok": "acp-live" })
    const bridge2 = new SessionBridgeManager(ctx2, "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const fake = makeIdleFakeProc((prompt) => {
          captured2 = prompt
          return Promise.resolve({ stopReason: "end_turn" })
        })
        return fake as any
      },
    })
    await bridge2.warmSession("ses-handoff-ok")
    await waitFor(() => bridge2.getState("ses-handoff-ok").connected)
    expect((bridge2 as any).getOrCreateSession("ses-handoff-ok").pendingFreshHandoff).toBeFalsy()
    const lm2 = bridge2.createLanguageModel("gemini-4-neon")
    const res2 = await lm2.doStream({
      prompt: acpPrompt,
      headers: { "x-opencode-session-id": "ses-handoff-ok" },
    } as any)
    await readAllParts(res2.stream)
    expect(captured2).toHaveLength(1)
    expect(JSON.stringify(captured2)).not.toContain(TEXT_ONLY_HANDOFF_HEADER)
    await bridge2.disposeAll()
  })

  test("finding 5: file parts accept data URIs and raw inline base64, reject URLs/paths/plain text", () => {
    const rawB64 = Buffer.from("x".repeat(48)).toString("base64")
    expect(rawB64.length % 4).toBe(0)
    const paddedB64 = Buffer.from("y".repeat(47)).toString("base64")
    expect(paddedB64).toContain("=")
    const blocks = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "file", data: `data:image/png;base64,${rawB64}`, mediaType: "image/png", filename: "a.png" },
            { type: "file", data: rawB64, mediaType: "image/png", filename: "b.png" },
            { type: "file", data: paddedB64, mediaType: "image/png", filename: "b2.png" },
            { type: "file", data: "https://example.com/i.png", mediaType: "image/png", filename: "c.png" },
            { type: "file", data: "http://example.com/i.png", mediaType: "image/png", filename: "c2.png" },
            { type: "file", data: "/tmp/i.png", mediaType: "image/png", filename: "d.png" },
            { type: "file", data: "hello", mediaType: "text/plain", filename: "e.txt" },
          ],
        },
      ] as any,
    )
    const images = blocks.filter((b) => b.type === "image")
    expect(images).toHaveLength(3)
    expect(images.map((b: any) => b.mimeType)).toEqual(["image/png", "image/png", "image/png"])
    const texts = blocks
      .filter((b) => b.type === "text")
      .map((b) => (b as any).text)
      .join("\n")
    expect(texts).toContain("[Attached file: c.png")
    expect(texts).toContain("[Attached file: c2.png")
    expect(texts).toContain("[Attached file: d.png")
    expect(texts).toContain("[Attached file: e.txt")
    expect(JSON.stringify(blocks)).not.toContain("https://example.com")
  })

  test("finding 6: follow-up turn waits for a cancelled prompt to settle before sending a new prompt", async () => {
    const order: string[] = []
    let resolveFirst!: (v: any) => void
    const factoryCalls: any[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const fake: any = {
          get isClosed() {
            return false
          },
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-settle-1" }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async () => {
            if (order.length === 0) {
              order.push("p1-sent")
              const v = await new Promise<any>((r) => {
                resolveFirst = r
              })
              order.push("p1-settled")
              return v
            }
            order.push("p2-sent")
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        }
        factoryCalls.push(fake)
        return fake
      },
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const sid = "ses-settle-order"
    const r1 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "one" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    await waitFor(() => order.length === 1)
    // Turn 2 starts while turn 1's prompt is still unsettled server-side.
    const p2 = lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "two" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    await new Promise((r) => setTimeout(r, 100))
    expect(order).toEqual(["p1-sent"])
    expect(factoryCalls.length).toBe(1)
    resolveFirst({ stopReason: "end_turn" })
    const r2 = await p2
    const parts2 = await readAllParts(r2.stream)
    expect(parts2.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(order).toEqual(["p1-sent", "p1-settled", "p2-sent"])
    expect(factoryCalls.length).toBe(1)
    // The superseded turn's stream terminates with an error part instead of
    // hanging forever (regression: interrupt used to orphan the controller).
    const r1parts = await readAllParts(r1.stream)
    expect(r1parts.some((p) => p.type === "error")).toBe(true)
    await bridge.disposeAll()
  })

  test("finding 6: wedged prompt is torn down after the settle timeout so the next turn starts fresh", async () => {
    const factoryCalls: any[] = []
    let promptCalls = 0
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const state = { disposed: false, closed: false }
        const fake: any = {
          get disposed() {
            return state.disposed
          },
          get isClosed() {
            return state.closed
          },
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: `acp-hang-${factoryCalls.length}` }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async () => {
            promptCalls++
            if (promptCalls === 1) {
              // Only the very first prompt wedges forever: the replacement
              // proc must answer normally so the follow-up turn can finish.
              await new Promise(() => {})
            }
            return { stopReason: "end_turn" }
          },
          dispose: async () => {
            state.disposed = true
            state.closed = true
          },
        }
        factoryCalls.push(fake)
        return fake
      },
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const sid = "ses-settle-hang"
    const r1 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "one" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    void readAllParts(r1.stream).catch(() => {})
    const t0 = Date.now()
    const r2 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "two" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    const parts2 = await readAllParts(r2.stream)
    // Bounded wait (not forever): the wedged proc is torn down and replaced.
    expect(Date.now() - t0).toBeLessThan(10000)
    expect(parts2.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(factoryCalls.length).toBe(2)
    expect(factoryCalls[0].disposed).toBe(true)
    expect((bridge as any).getOrCreateSession(sid).proc).toBe(factoryCalls[1])
    expect(bridge.getState(sid).connected).toBe(true)
    await bridge.disposeAll()
  }, 15000)

  test("finding 7: local status streams carry localStatus marker and never suppress handoff", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
    ;(bridge as any).tripCircuitBreaker("RESOURCE_EXHAUSTED (code 429)", "gemini")
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "ses-local-marker" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("circuit_open")
    for (const p of parts) {
      if (p.type === "text-start" || p.type === "text-end" || p.type === "finish") {
        expect((p as any).providerMetadata?.["antigravity-acp"]?.localStatus).toBe(true)
      }
    }
    await bridge.disposeAll()
    // A history containing only a localStatus-marked cooldown notice is skipped:
    // neither a foreign handoff nor an ACP checkpoint.
    expect(
      hasUnseenNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "hello" }] },
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "Antigravity ACP cooldown active (12s remaining)",
              providerMetadata: { "antigravity-acp": { localStatus: true } },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "now?" }] },
      ] as any),
    ).toBe(false)
  })

  test("finding 10: context snapshot rebuilds when descriptions or schemas change", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir")
    await bridge.setCodeMode("sess-sig", true)
    const inputA = {
      description: "does A",
      input: { type: "object", properties: { x: { type: "string" } } },
    }
    bridge.updateContextSnapshot("sess-sig", {
      systemText: "",
      agent: "build",
      tools: { mytool: inputA },
    } as any)
    const snapA = (bridge as any).sessions.get("sess-sig").contextSnapshot
    expect(snapA.mcpDescriptors).toHaveLength(1)
    expect(snapA.mcpDescriptors[0].description).toBe("does A")
    // Same keys, new description → must rebuild (old signature ignored it).
    bridge.updateContextSnapshot("sess-sig", {
      systemText: "",
      agent: "build",
      tools: { mytool: { description: "does B", input: inputA.input } },
    } as any)
    const snapB = (bridge as any).sessions.get("sess-sig").contextSnapshot
    expect(snapB).not.toBe(snapA)
    expect(snapB.mcpDescriptors[0].description).toBe("does B")
    // Same keys + description, new schema → must rebuild.
    const inputC = { type: "object", properties: { y: { type: "number" } } }
    bridge.updateContextSnapshot("sess-sig", {
      systemText: "",
      agent: "build",
      tools: { mytool: { description: "does B", input: inputC } },
    } as any)
    const snapC = (bridge as any).sessions.get("sess-sig").contextSnapshot
    expect(snapC).not.toBe(snapB)
    expect(snapC.mcpDescriptors[0].inputSchema).toEqual(inputC)
    // Identical input → no rebuild (same snapshot object).
    bridge.updateContextSnapshot("sess-sig", {
      systemText: "",
      agent: "build",
      tools: { mytool: { description: "does B", input: inputC } },
    } as any)
    expect((bridge as any).sessions.get("sess-sig").contextSnapshot).toBe(snapC)
    await bridge.disposeAll()
  })

  test("finding 11: buildAgySpawnEnv scrubs case-insensitively on win32 only", () => {
    const src = {
      ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal",
      gemini_api_key: "k",
      GOOGLE_api_KEY: "g",
      OTHER: "x",
    } as any
    const win = buildAgySpawnEnv(src, "win32")
    expect(win.gemini_api_key).toBeUndefined()
    expect(win["GOOGLE_api_KEY"]).toBeUndefined()
    expect(win.OTHER).toBe("x")
    const nix = buildAgySpawnEnv(src, "linux")
    // Exact match on Unix: mixed-case keys survive.
    expect(nix.gemini_api_key).toBe("k")
    expect(nix["GOOGLE_api_KEY"]).toBe("g")
    // Non-OAuth methods are untouched even on win32.
    const keyWin = buildAgySpawnEnv(
      { ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key", gemini_api_key: "k" } as any,
      "win32",
    )
    expect(keyWin.gemini_api_key).toBe("k")
  })

  test("finding 12: handoff block (excluding latest prompt) never exceeds maxChars", () => {
    const userText = "y".repeat(400)
    const longPrompt = "z".repeat(1000)
    const blocks = buildTextOnlyHandoffPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: userText }] },
        { role: "assistant", content: [{ type: "text", text: userText }] },
        { role: "user", content: [{ type: "text", text: longPrompt }] },
      ] as any,
      { maxChars: 500 },
    )
    const head = (blocks[0] as any).text as string
    expect(head.startsWith(TEXT_ONLY_HANDOFF_HEADER)).toBe(true)
    expect(head.length).toBeLessThanOrEqual(500)
    // Latest user prompt is exempt from the cap and intact.
    expect((blocks[blocks.length - 1] as any).text).toBe(longPrompt)
    // Single oversized line is truncated with the marker, still within budget.
    const huge = "q".repeat(2000)
    const capped = buildTextOnlyHandoffPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "q?" }] },
        { role: "assistant", content: [{ type: "text", text: huge }] },
        { role: "user", content: [{ type: "text", text: "go" }] },
      ] as any,
      { maxChars: 300 },
    )
    const chead = (capped[0] as any).text as string
    expect(chead).toContain("\n... [truncated]")
    expect(chead.length).toBeLessThanOrEqual(300)
    expect((capped[capped.length - 1] as any).text).toBe("go")
    // The reminder remains available even when no history fits.
    const tiny = buildTextOnlyHandoffPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "q?" }] },
        { role: "assistant", content: [{ type: "text", text: huge }] },
        { role: "user", content: [{ type: "text", text: "go" }] },
      ] as any,
      { maxChars: 10, openCodeSessionID: "ses_original" },
    )
    expect(tiny).toHaveLength(2)
    const reminder = tiny[0].type === "text" ? tiny[0].text : ""
    expect(reminder).toStartWith("<system-reminder>\n")
    expect(reminder).toContain("opencode session export ses_original")
    expect(reminder).not.toContain("mcp_oc_execute")
    expect(tiny[1]).toEqual({ type: "text", text: "go" })
  })
})

describe("Remaining fixes regression", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  test("/9j/ JPEG base64 accepted, filesystem paths rejected", () => {
    // Real JPEG base64 starts with /9j/ — must be accepted as inline image bytes.
    const jpegB64 = "/9j/" + "A".repeat(28)
    expect(jpegB64.length).toBe(32)
    expect(jpegB64.length % 4).toBe(0)
    const blocks = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "file", data: jpegB64, mediaType: "image/png", filename: "photo.jpg" },
            { type: "file", data: "/tmp/foo.png", mediaType: "image/png", filename: "a.png" },
            { type: "file", data: "/Users/a/b.png", mediaType: "image/png", filename: "b.png" },
            { type: "file", data: "./img.png", mediaType: "image/png", filename: "c.png" },
            { type: "file", data: "file:///tmp/x.png", mediaType: "image/png", filename: "d.png" },
            { type: "file", data: "https://example.com/i.png", mediaType: "image/png", filename: "e.png" },
          ],
        },
      ] as any,
    )
    const images = blocks.filter((b) => b.type === "image")
    expect(images).toHaveLength(1)
    expect((images[0] as any).data).toBe(jpegB64)
    const text = blocks
      .filter((b) => b.type === "text")
      .map((b) => (b as any).text)
      .join("\n")
    expect(text).toContain("[Attached file: a.png")
    expect(text).toContain("[Attached file: b.png")
    expect(text).toContain("[Attached file: c.png")
    expect(text).toContain("[Attached file: d.png")
    expect(text).toContain("[Attached file: e.png")
    expect(JSON.stringify(blocks)).not.toContain("/tmp/foo.png")
    expect(JSON.stringify(blocks)).not.toContain("https://example.com")
  })

  test("LRU eviction preserves persisted acpSessionId in storage", async () => {
    const factoryCalls: any[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const idx = factoryCalls.length
        const state = { disposed: false, closed: false }
        const fake: any = {
          get disposed() {
            return state.disposed
          },
          get isClosed() {
            return state.closed
          },
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: `acp-lru-${idx}` }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async () => ({ stopReason: "end_turn" }),
          dispose: async () => {
            state.disposed = true
            state.closed = true
          },
        }
        factoryCalls.push(fake)
        return fake
      },
    })
    for (const sid of ["lr1", "lr2", "lr3"]) {
      await bridge.warmSession(sid)
      await waitFor(() => bridge.getState(sid).connected)
    }
    await waitFor(() => factoryCalls[0].disposed)
    // Oldest proc disposed, session disconnected...
    expect(bridge.getState("lr1").connected).toBe(false)
    // ...but the persisted acpSessionId survives eviction (no resetSession wipe).
    const s1 = (bridge as any).getOrCreateSession("lr1")
    expect(s1.proc).toBeUndefined()
    expect(s1.acpSessionId).toBe("acp-lru-0")
    expect(await (bridge as any).runStorageGet("lr1")).toEqual({ acpSessionId: "acp-lru-0" })
    expect(bridge.getState("lr2").connected).toBe(true)
    expect(bridge.getState("lr3").connected).toBe(true)
    await bridge.disposeAll()
  })

  test("foreground reservation protects against LRU eviction during setModel", async () => {
    const factoryCalls: any[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const idx = factoryCalls.length
        const state = { disposed: false, closed: false }
        const fake: any = {
          get disposed() {
            return state.disposed
          },
          get isClosed() {
            return state.closed
          },
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: `acp-fg-${idx}` }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setMode: async () => {},
          setConfigOption: async () => {},
          setModel: async () => {
            await new Promise((r) => setTimeout(r, 50))
          },
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async () => ({ stopReason: "end_turn" }),
          dispose: async () => {
            state.disposed = true
            state.closed = true
          },
        }
        factoryCalls.push(fake)
        return fake
      },
    })
    await bridge.warmSession("fg1")
    await waitFor(() => bridge.getState("fg1").connected)
    await bridge.warmSession("fg2")
    await waitFor(() => bridge.getState("fg2").connected)
    // Simulate a doStream foreground reservation on the oldest session.
    const s1 = (bridge as any).getOrCreateSession("fg1")
    s1.foregroundCount = 1
    await bridge.warmSession("fg3")
    await waitFor(() => bridge.getState("fg3").connected)
    await new Promise((r) => setTimeout(r, 50))
    // fg1 reserved: eviction must skip it and take fg2 instead.
    expect(bridge.getState("fg1").connected).toBe(true)
    expect(factoryCalls[0].disposed).toBe(false)
    expect(bridge.getState("fg3").connected).toBe(true)
    await waitFor(() => factoryCalls[1].disposed)
    expect(bridge.getState("fg2").connected).toBe(false)
    // Storage for the evicted idle session is still preserved.
    expect(await (bridge as any).runStorageGet("fg2")).toEqual({ acpSessionId: "acp-fg-1" })
    s1.foregroundCount = 0
    await bridge.disposeAll()
  })

  test("local cooldown notices create neither foreign handoff nor ACP checkpoint", async () => {
    const local = (text: string) => ({
      role: "assistant",
      content: [
        { type: "text", text, providerMetadata: { "antigravity-acp": { localStatus: true } } },
      ],
    })
    const acpReply = (text: string) => ({
      role: "assistant",
      content: [{ type: "text", text }],
      providerOptions: { "antigravity-acp": { acp: true } },
    })
    const foreign = (text: string) => ({
      role: "assistant",
      content: [{ type: "text", text }],
    })
    const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] })

    // Local-only: skipped entirely → no handoff.
    expect(hasUnseenNonAcpAssistantHistory([user("hi"), local("cooldown 12s"), user("now?")] as any)).toBe(false)
    // ACP + local: local is not a foreign turn → no handoff.
    expect(
      hasUnseenNonAcpAssistantHistory([user("a"), acpReply("acp one"), local("cooldown"), user("b")] as any),
    ).toBe(false)
    // Foreign + local: real foreign turn still triggers handoff (local doesn't suppress it).
    expect(
      hasUnseenNonAcpAssistantHistory([user("a"), foreign("spark reply"), local("cooldown"), user("b")] as any),
    ).toBe(true)
    // Local must not count as an ACP checkpoint hiding an earlier foreign turn.
    expect(
      hasUnseenNonAcpAssistantHistory([user("a"), foreign("spark reply"), local("cooldown"), user("back")] as any),
    ).toBe(true)
  })
})

describe("CodeRabbit final 8 findings", () => {
  test("fileData rejects path-shaped and bad data-URI payloads, accepts /9j/ JPEG", () => {
    const blocks = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            {
              type: "file",
              data: "/workspace/assets/screenshots/abcdef",
              mediaType: "image/png",
              filename: "path.png",
            },
            {
              type: "file",
              data: "data:image/png;base64,not base64!",
              mediaType: "image/png",
              filename: "bad.png",
            },
            { type: "file", data: `/9j/${"A".repeat(28)}`, mediaType: "image/png", filename: "photo.jpg" },
          ],
        },
      ] as any,
    )
    const images = blocks.filter((b) => b.type === "image")
    expect(images).toHaveLength(1)
    expect((images[0] as any).data).toBe(`/9j/${"A".repeat(28)}`)
    const text = blocks
      .filter((b) => b.type === "text")
      .map((b) => (b as any).text)
      .join("\n")
    expect(text).toContain("[Attached file: path.png")
    expect(text).toContain("[Attached file: bad.png")
    expect(JSON.stringify(blocks)).not.toContain("/workspace/assets/screenshots/abcdef")
    expect(JSON.stringify(blocks)).not.toContain("not base64!")
  })

  test("buildTextOnlyHandoff skips localStatus assistant lines", () => {
    const blocks = buildTextOnlyHandoffPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "first q" }] },
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "Antigravity ACP cooldown active (60s remaining)",
              providerMetadata: { "antigravity-acp": { localStatus: true } },
            },
          ],
        } as any,
        { role: "assistant", content: [{ type: "text", text: "real foreign answer" }] } as any,
        { role: "user", content: [{ type: "text", text: "continue in ACP" }] },
      ] as any,
    )
    const head = (blocks[0] as any).text as string
    expect(head).toContain(TEXT_ONLY_HANDOFF_HEADER)
    expect(head).toContain("real foreign answer")
    expect(head).not.toContain("cooldown active")
    expect((blocks[blocks.length - 1] as any).text).toBe("continue in ACP")
  })

  test("cooldown recheck after settlingPrompt blocks tripped pool, other pools proceed", async () => {
    const promptCalls: string[] = []
    const makeProc = () => {
      const fake: any = {
        get isClosed() {
          return false
        },
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-recheck-1" }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setModel: async () => {},
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        prompt: async () => {
          promptCalls.push("prompt")
          return { stopReason: "end_turn" }
        },
        dispose: async () => {},
      }
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => makeProc() as any,
    })
    const sid = "ses-recheck-1"
    const s = (bridge as any).getOrCreateSession(sid)
    // Install a live proc so ensureAcpSession joins immediately.
    const proc = makeProc()
    s.proc = proc
    s.acpSessionId = "acp-recheck-1"
    ;(bridge as any).activeProcs.add(proc)
    // Controlled settling barrier: the follow-up must wait on it.
    let releaseSettling!: () => void
    const gate = new Promise<void>((r) => {
      releaseSettling = r
    })
    s.settlingPrompt = gate

    const lmGemini = bridge.createLanguageModel("gemini-4-neon")
    const p2 = lmGemini.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "follow-up gemini" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    await new Promise((r) => setTimeout(r, 50))
    // Still waiting on the barrier: no prompt yet.
    expect(promptCalls).toHaveLength(0)
    // The settling prompt trips the gemini pool breaker while we wait.
    ;(bridge as any).tripCircuitBreaker("RESOURCE_EXHAUSTED (code 429)", "gemini")
    releaseSettling()
    const r2 = await p2
    const parts2 = await readAllParts(r2.stream)
    expect(parts2.find((p) => p.type === "finish")?.finishReason?.raw).toBe("circuit_open")
    expect(promptCalls).toHaveLength(0)

    // Unrelated pool proceeds on the same live session.
    const lmClaude = bridge.createLanguageModel("claude-opus-5-5")
    const r3 = await lmClaude.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello claude" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    const parts3 = await readAllParts(r3.stream)
    expect(parts3.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(promptCalls).toHaveLength(1)
    await bridge.disposeAll()
  })

  test("setModel reset revalidation retries setup instead of prompting disposed proc", async () => {
    const promptCalls: string[] = []
    let bridgeRef: any
    const factoryCalls: any[] = []
    const makeProc = (idx: number) => {
      const fake: any = {
        get isClosed() {
          return false
        },
        _idx: idx,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: `acp-reval-${idx}` }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setModel: async () => {
          if (idx === 0) {
            // Simulate a user reset landing mid-setModel: disposes proc0.
            await bridgeRef.resetSession("ses-reval-1")
          }
        },
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        prompt: async () => {
          promptCalls.push(`prompt-${idx}`)
          return { stopReason: "end_turn" }
        },
        dispose: async () => {},
      }
      factoryCalls.push(fake)
      return fake
    }
    let n = 0
    const bridge = new SessionBridgeManager(makeMockCtx(), "/tmp/acp-test-dir", undefined, {
      createProc: () => makeProc(n++),
    })
    bridgeRef = bridge
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "ses-reval-1" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    // Retried setup: the disposed proc0 was never prompted; proc1 served the turn.
    expect(factoryCalls.length).toBe(2)
    expect(promptCalls).toEqual(["prompt-1"])
    await bridge.disposeAll()
  })

  test("warmup pendingFreshHandoff survives simulated restart before turn 1", async () => {
    const SESSION_ID = "ses-restart-handoff"
    const SESSION_KEY = `antigravity-acp:session:${SESSION_ID}`
    const store = new Map<string, unknown>([[SESSION_KEY, "acp-stale-restart"]])
    const ctx: any = {
      location: { directory: "/tmp/acp-test-dir" },
      storage: {
        get: (k: string) => Effect.succeed(store.get(k)),
        set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
        remove: (k: string) => Effect.sync(() => void store.delete(k)),
      },
      session: {
        get: () => Effect.succeed({ location: { directory: "/tmp/acp-test-dir" } }),
        update: () => Effect.void,
      },
      permission: { assert: () => Effect.void },
    }
    const failingResume = () => ({
      initialize: async () => ({}),
      authenticate: async () => ({}),
      newSession: async () => ({ sessionId: "acp-fresh-restart" }),
      resumeSession: async () => {
        throw new Error("session gone")
      },
      setModel: async () => {},
      setMode: async () => {},
      setConfigOption: async () => {},
      closeSession: async () => {},
      notifyCancel: () => {},
      cancel: async () => {},
      prompt: async () => ({ stopReason: "end_turn" }),
      dispose: async () => {},
      get isClosed() {
        return false
      },
    })
    const bridge1 = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: () => failingResume() as any,
    })
    await bridge1.warmSession(SESSION_ID)
    await waitFor(() => (bridge1 as any).getOrCreateSession(SESSION_ID).proc !== undefined)
    expect((bridge1 as any).getOrCreateSession(SESSION_ID).pendingFreshHandoff).toBe(true)
    // Deferred persist: storage still holds the prior id, not the fresh one.
    expect(store.get(SESSION_KEY)).toBe("acp-stale-restart")
    await bridge1.disposeAll()

    // Simulated restart: fresh manager, same storage. First real turn must
    // still deliver prior history via handoff (resume fails again → fresh).
    let captured: any[] | undefined
    const bridge2 = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: () => {
        const base: any = failingResume()
        const origPrompt = base.prompt
        base.prompt = async (_sid: string, prompt: any[]) => {
          captured = prompt
          return origPrompt()
        }
        return base
      },
    })
    const lm = bridge2.createLanguageModel("gemini-4-neon")
    const acpPrompt = [
      { role: "user", content: [{ type: "text", text: "First ACP question" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "ACP answer one" }],
        providerOptions: { "antigravity-acp": { acp: true } },
      },
      { role: "user", content: [{ type: "text", text: "Back to ACP now" }] },
    ] as any
    const res = await lm.doStream({ prompt: acpPrompt, headers: { "x-opencode-session-id": SESSION_ID } } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    const head = (captured ?? []).find((b) => b.type === "text")?.text ?? ""
    expect(head).toContain(TEXT_ONLY_HANDOFF_HEADER)
    expect(head).toContain("ACP answer one")
    await bridge2.disposeAll()
  })
})

describe("Token/context window usage reporting", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  function makeUsageBridge(promptImpl: (onUpdate: any) => (sid: string, prompt: any[]) => Promise<any>) {
    let onUpdateRef: any
    const ctx = makeMockCtx()
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: ({ onUpdate }) => {
        onUpdateRef = onUpdate
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-usage-1" }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: promptImpl(onUpdate),
          dispose: async () => {},
        } as any
      },
    })
    return { bridge, ctx, getOnUpdate: () => onUpdateRef }
  }

  test("a) session/prompt usage wins over usage_update (used:0 and used=input+output)", async () => {
    const fullUsage = {
      inputTokens: 1000,
      outputTokens: 200,
      cachedReadTokens: 300,
      cachedWriteTokens: 100,
      thoughtTokens: 50,
      totalTokens: 1200,
    }
    for (const used of [0, 1200]) {
      const { bridge } = makeUsageBridge((onUpdate) => async (sid: string) => {
        onUpdate?.(sid, { sessionUpdate: "usage_update", used })
        return { stopReason: "end_turn", usage: { ...fullUsage } }
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session-id": `ses-usage-a-${used}` },
      } as any)
      const parts = await readAllParts(res.stream)
      const finish = parts.find((p) => p.type === "finish")
      expect(finish).toBeDefined()
      expect(finish.usage.inputTokens.total).toBe(1000)
      expect(finish.usage.outputTokens.total).toBe(200)
      expect(finish.usage.outputTokens.text).toBe(150)
      expect(finish.usage.outputTokens.reasoning).toBe(50)
      expect(finish.usage.inputTokens.cacheRead).toBe(300)
      expect(finish.usage.inputTokens.cacheWrite).toBe(100)
      expect(finish.usage.inputTokens.noCache).toBe(600)
      await bridge.disposeAll()
    }

    // snake_case variant
    const { bridge } = makeUsageBridge((onUpdate) => async (sid: string) => {
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 0 })
      return {
        stopReason: "end_turn",
        usage: {
          input_tokens: 1000,
          output_tokens: 200,
          cached_read_tokens: 300,
          cached_write_tokens: 100,
          thought_tokens: 50,
          total_tokens: 1200,
        },
      }
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "ses-usage-a-snake" },
    } as any)
    const parts = await readAllParts(res.stream)
    const finish = parts.find((p) => p.type === "finish")
    expect(finish.usage.inputTokens.total).toBe(1000)
    expect(finish.usage.outputTokens.text).toBe(150)
    expect(finish.usage.inputTokens.noCache).toBe(600)
    await bridge.disposeAll()
  })

  test("b) usage_update used as fallback when prompt omits usage; used:0 ignored", async () => {
    // Fallback: used > 0
    {
      const { bridge } = makeUsageBridge((onUpdate) => async (sid: string) => {
        onUpdate?.(sid, { sessionUpdate: "usage_update", used: 4567 })
        return { stopReason: "end_turn" }
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session-id": "ses-usage-b-fallback" },
      } as any)
      const parts = await readAllParts(res.stream)
      const finish = parts.find((p) => p.type === "finish")
      expect(finish.usage.inputTokens.total).toBe(4567)
      await bridge.disposeAll()
    }
    // Ignored: used = 0
    {
      const { bridge } = makeUsageBridge((onUpdate) => async (sid: string) => {
        onUpdate?.(sid, { sessionUpdate: "usage_update", used: 0 })
        return { stopReason: "end_turn" }
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session-id": "ses-usage-b-zero" },
      } as any)
      const parts = await readAllParts(res.stream)
      const finish = parts.find((p) => p.type === "finish")
      expect(finish.usage.inputTokens.total).toBeUndefined()
      await bridge.disposeAll()
    }
  })

  test("records cumulative tool-loop usage while the assistant step carries the actual context size", async () => {
    let calls = 0
    const { bridge, ctx } = makeUsageBridge((onUpdate) => async (sid: string) => {
      calls++
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 14361 })
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 14965 })
      return { stopReason: "end_turn", usage: { inputTokens: 21038, outputTokens: 771, cachedReadTokens: 36942, cachedWriteTokens: 0, thoughtTokens: 597, totalTokens: 58751 } }
    })
    const recordings = captureAdditionalUsage(ctx, bridge)
    const lm = bridge.createLanguageModel("gemini-4-neon")
    try {
      const { stream } = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Update the steps" }] }],
        headers: { "x-opencode-session-id": "ses-usage-tool-loop" },
      })
      const parts = await readAllParts(stream)
      expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "end_turn" }, usage: {
        inputTokens: { total: 14194, noCache: 14194, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 771, text: 174, reasoning: 597 },
      } })
      expect(recordings).toEqual([{
        inputTokens: { total: 43786, noCache: 6844, cacheRead: 36942, cacheWrite: 0 },
        outputTokens: { total: 0, text: 0, reasoning: 0 },
      }])
      expect(calls).toBe(1)
    } finally {
      await bridge.disposeAll()
    }
  })

  test("preserves the reported totals when the host cannot record additional usage", async () => {
    const { bridge, ctx } = makeUsageBridge((onUpdate) => async (sid: string) => {
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 200 })
      return { stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 20, cachedReadTokens: 550, totalTokens: 620 } }
    })
    ctx.session.generate = () => Effect.fail(new Error("Session accounting unavailable"))
    const lm = bridge.createLanguageModel("gemini-4-neon")
    try {
      const { stream } = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Update the steps" }] }],
        headers: { "x-opencode-session-id": "ses-usage-accounting-fallback" },
      })
      expect((await readAllParts(stream)).at(-1)).toMatchObject({ type: "finish", usage: {
        inputTokens: { total: 600, noCache: 50, cacheRead: 550 },
        outputTokens: { total: 20 },
      } })
    } finally {
      await bridge.disposeAll()
    }
  })

  test("reload settles additional usage once, including when ACP only reports reasoning output", async () => {
    const localResult = Promise.withResolvers<void>()
    const receipt = Promise.withResolvers<void>()
    const { bridge, ctx } = makeUsageBridge((onUpdate) => async (sid: string) => {
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 200 })
      return { stopReason: "end_turn", usage: { inputTokens: 300, thoughtTokens: 20 } }
    })
    const recordings = captureAdditionalUsage(ctx, bridge, async () => {
      localResult.resolve()
      await receipt.promise
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    try {
      const { stream } = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Update the steps" }] }],
        headers: { "x-opencode-session-id": "ses-usage-reload" },
      })
      const parts = readAllParts(stream)
      await localResult.promise
      const disposing = bridge.disposeAll()
      receipt.resolve()
      await disposing
      expect(recordings).toMatchObject([{ inputTokens: { total: 120, noCache: 120 }, outputTokens: { total: 0, reasoning: 0 } }])
      expect((await parts).filter((p) => p.type === "finish")).toMatchObject([{ finishReason: { raw: "end_turn" }, usage: {
        inputTokens: { total: 180, noCache: 180 }, outputTokens: { total: 20, reasoning: 20 },
      } }])
    } finally {
      receipt.resolve()
      await bridge.disposeAll()
    }
  })

  test("c) lastContextUsed cleared at start of new turn (no bleed into turn 2)", async () => {
    let calls = 0
    const { bridge } = makeUsageBridge((onUpdate) => async (sid: string) => {
      calls++
      if (calls === 1) {
        onUpdate?.(sid, { sessionUpdate: "usage_update", used: 9999 })
        return { stopReason: "end_turn" }
      }
      return { stopReason: "end_turn" }
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const sid = "ses-usage-c"
    const res1 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "turn one" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    const parts1 = await readAllParts(res1.stream)
    expect(parts1.find((p) => p.type === "finish")?.usage.inputTokens.total).toBe(9999)

    const res2 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "turn two" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    const parts2 = await readAllParts(res2.stream)
    expect(parts2.find((p) => p.type === "finish")?.usage.inputTokens.total).toBeUndefined()
    await bridge.disposeAll()
  })

  test("d) finishTurnCleanStop preserves lastContextUsed after interrupt/error", async () => {
    const { bridge } = makeUsageBridge((onUpdate) => async (sid: string) => {
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 7777 })
      throw new Error("API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached")
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "ses-usage-d" },
    } as any)
    const parts = await readAllParts(res.stream)
    const finish = parts.find((p) => p.type === "finish")
    expect(finish?.finishReason?.raw).toBe("quota_cooldown")
    expect(finish?.usage.inputTokens.total).toBe(7777)
    await bridge.disposeAll()
  })
})

describe("Antigravity questions via OpenCode's question tool", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  // Captured from `agy acp` 1.5.13 (single + multi-select), plus a free-form
  // question and Go's lexicographic key order.
  const agyForm = {
    mode: "form",
    message: "The agent has 3 questions.",
    requestedSchema: {
      type: "object",
      properties: {
        q1: {
          type: "string",
          title: "What is your favorite color?",
          oneOf: [
            { const: "1", title: "(Recommended) Blue" },
            { const: "2", title: "Red" },
          ],
        },
        q1_other: { type: "string", title: "Other", description: "Optional free-form answer to: What is your favorite color?" },
        q10_other: { type: "string", title: "Anything else?" },
        q2: {
          type: "array",
          title: "Which pets?",
          items: {
            anyOf: [
              { const: "1", title: "Cat" },
              { const: "2", title: "Dog, small" },
            ],
          },
        },
        q2_other: { type: "string", title: "Other", description: "Optional free-form answer to: Which pets?" },
      },
    },
  }

  test("maps agy ask_question forms to OpenCode questions and answers back", () => {
    const bridged = elicitationToQuestions(agyForm)!
    expect(bridged.questions).toEqual([
      {
        header: "Question 1",
        question: "What is your favorite color?",
        options: [
          { label: "(Recommended) Blue", description: "" },
          { label: "Red", description: "" },
        ],
      },
      {
        header: "Question 2",
        question: "Which pets?",
        options: [
          { label: "Cat", description: "" },
          { label: "Dog, small", description: "" },
        ],
        multiple: true,
      },
      { header: "Question 3", question: "Anything else?", options: [] },
    ])
    expect(bridged.respond([["Red"], ["Cat", "Dog, small", "a fish"], ["no"]])).toEqual({
      q1: "2",
      q2: ["1", "2"],
      q2_other: "a fish",
      q10_other: "no",
    })
    // OpenCode semantics: typed text replaces a single choice.
    expect(bridged.respond([["Purple"], [], []])).toEqual({ q1_other: "Purple" })
  })

  test("declines forms it cannot ask", () => {
    expect(elicitationToQuestions({ mode: "url", url: "https://example.com" })).toBeUndefined()
    expect(
      elicitationToQuestions({ requestedSchema: { type: "object", properties: { x: { type: "object" } } } }),
    ).toBeUndefined()
  })

  test("parses OpenCode question tool output with labels that contain commas", () => {
    const questions = elicitationToQuestions(agyForm)!.questions
    const text =
      'User has answered your questions: "What is your favorite color?"="Unanswered", ' +
      '"Which pets?"="Dog, small, a fish, really", "Anything else?"="yes, \\"quoted\\"". ' +
      "You can now continue with the user's answers in mind."
    expect(parseQuestionToolAnswers(text, questions)).toEqual([[], ["Dog, small", "a fish, really"], ['yes, \\"quoted\\"']])
    expect(parseQuestionToolAnswers("something else", questions)).toBeUndefined()
  })

  function makeQuestionBridge(
    withQuestionTool = true,
    beforeAsk?: (onUpdate: (sid: string, update: AcpSessionUpdate) => void, sid: string) => void,
    afterAsk?: (onUpdate: (sid: string, update: AcpSessionUpdate) => void, sid: string) => void,
    ctx = makeMockCtx(),
  ) {
    const responses: any[] = []
    let releasePrompt!: () => void
    const promptDone = new Promise<void>((r) => (releasePrompt = r))
    const bridge = new SessionBridgeManager(ctx, "/tmp/acp-test-dir", undefined, {
      createProc: ({ onUpdate, onElicitation }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-question" }),
          setModel: async () => {},
          setMode: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          closeSession: async () => {},
          dispose: async () => {},
          prompt: async (sessionId: string) => {
            if (beforeAsk) beforeAsk(onUpdate!, sessionId)
            else
              onUpdate?.(sessionId, {
                sessionUpdate: "tool_call",
                toolCallId: "ask",
                kind: "other",
                status: "in_progress",
                rawInput: { questions: [{ question: "What is your favorite color?" }] },
              })
            responses.push(await onElicitation!(agyForm))
            afterAsk?.(onUpdate!, sessionId)
            onUpdate?.(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "ask", status: "completed" })
            onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Thanks" } })
            releasePrompt()
            return { stopReason: "end_turn" }
          },
        }) as any,
    })
    const SESSION = "ses-question"
    bridge.updateContextSnapshot(SESSION, {
      systemText: "",
      agent: "build",
      tools: withQuestionTool ? { question: { description: "Ask", input: {} } } : {},
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const headers = { "x-opencode-session-id": SESSION }
    const user = { role: "user", content: [{ type: "text", text: "Ask me" }] }
    return { bridge, lm, headers, user, responses, promptDone }
  }

  test.each([false, true])("answers an elicitation through OpenCode (notice reservation pending: %s)", async (withNotice) => {
    const boundary = Promise.withResolvers<void>()
    const ctx = makeMockCtx()
    const question = makeQuestionBridge(true, withNotice ? (onUpdate, sid) => {
      question.bridge.trackInboxInput(question.headers["x-opencode-session-id"], "notice", "steer")
      onUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "ask", name: "ask_question", status: "in_progress" })
    } : undefined, withNotice ? () => boundary.resolve() : undefined, ctx)
    const { bridge, lm, headers, user, responses } = question
    if (withNotice) ctx.session.synthetic = () => Effect.promise(() => boundary.promise)
    const first = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)

    // agy's own open ask_question call is hidden so only OpenCode's question tool is shown.
    expect(first.some((p) => p.toolCallId === ACP_NATIVE_TOOL_ID_PREFIX + "ask")).toBe(false)
    const call = first.find((p) => p.type === "tool-call" && p.toolName === "question")
    expect(JSON.parse(call.input).questions).toHaveLength(3)
    expect(first.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })

    const output =
      'User has answered your questions: "What is your favorite color?"="(Recommended) Blue", ' +
      '"Which pets?"="Cat", "Anything else?"="Unanswered". You can now continue with the user\'s answers in mind.'
    if (withNotice) bridge.observeDeliveredSubagentNotice(headers["x-opencode-session-id"], "notice", mirrorNotice)
    const second = await readAllParts(
      (
        await lm.doStream({
          prompt: [
            user,
            { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "question", input: {} }] },
            {
              role: "tool",
              content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "question", output: { type: "text", value: output } }],
            },
          ],
          headers,
        } as any)
      ).stream,
    )

    expect(responses).toEqual([{ action: "accept", content: { q1: "1", q2: ["1"] } }])
    // Updates for agy's settled ask_question call are ignored.
    expect(second.filter((p) => p.type === "tool-result")).toHaveLength(0)
    expect(second.find((p) => p.type === "text-delta")?.delta).toBe("Thanks")
    expect(second.at(-1)?.finishReason.raw).toBe("end_turn")
    await bridge.disposeAll()
  })

  test("closes only agy's ask_question call and waits for other running tools", async () => {
    const { bridge, lm, headers, user } = makeQuestionBridge(true, (onUpdate, sid) => {
      onUpdate(sid, {
        sessionUpdate: "tool_call",
        toolCallId: "ask",
        kind: "other",
        status: "in_progress",
        rawInput: { questions: [{ question: "What is your favorite color?" }] },
      })
      // Opened after ask_question, so "newest open call" alone would pick it.
      onUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", status: "in_progress" })
      setTimeout(() => {
        onUpdate(sid, { sessionUpdate: "tool_call_update", toolCallId: "run", status: "completed", rawOutput: "done" })
      }, 100)
    })
    const parts = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)
    expect(parts.some((p) => p.toolCallId === ACP_NATIVE_TOOL_ID_PREFIX + "ask")).toBe(false)
    const results = parts.filter((p) => p.type === "tool-result")
    expect(results.map((p) => [p.toolCallId, p.isError])).toEqual([
      [ACP_NATIVE_TOOL_ID_PREFIX + "session_new_acp-question", false],
      [ACP_NATIVE_TOOL_ID_PREFIX + "run", false],
    ])
    expect(results.find((part) => part.toolCallId === ACP_NATIVE_TOOL_ID_PREFIX + "run")?.result).toEqual({ type: "content", value: [{ type: "text", text: "done" }] })
    // The question is dispatched only after the other tool finished.
    const questionIndex = parts.findIndex((p) => p.type === "tool-call" && p.toolName === "question")
    expect(questionIndex).toBeGreaterThan(parts.indexOf(results[0]))
    await bridge.handleInterrupt("ses-question")
    await bridge.disposeAll()
  })

  test("cancels when the user dismisses the question", async () => {
    const { bridge, lm, headers, user, responses } = makeQuestionBridge()
    const first = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)
    const call = first.find((p) => p.type === "tool-call" && p.toolName === "question")
    await readAllParts(
      (
        await lm.doStream({
          prompt: [
            user,
            {
              role: "tool",
              content: [
                { type: "tool-result", toolCallId: call.toolCallId, toolName: "question", output: { type: "error-text", value: "dismissed" } },
              ],
            },
          ],
          headers,
        } as any)
      ).stream,
    )
    expect(responses).toEqual([{ action: "cancel" }])
    await bridge.disposeAll()
  })

  test("cancels without asking when the question tool is unavailable", async () => {
    const { bridge, lm, headers, user, responses, promptDone } = makeQuestionBridge(false)
    const parts = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)
    await promptDone
    expect(parts.find((p) => p.type === "tool-call" && p.toolName === "question")).toBeUndefined()
    expect(responses).toEqual([{ action: "cancel" }])
    await bridge.disposeAll()
  })

  test("keeps an unrelated shell's eventual result when the elicitation arrives first", async () => {
    const { bridge, lm, headers, user, responses } = makeQuestionBridge(
      true,
      (onUpdate, sid) => onUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", status: "in_progress", rawInput: { CommandLine: "printf done" } }),
      (onUpdate, sid) => onUpdate(sid, { sessionUpdate: "tool_call_update", toolCallId: "run", status: "completed", rawOutput: "done" }),
    )
    const parts = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)
    const question = parts.find((p) => p.type === "tool-call" && p.toolName === "question")
    expect(question).toBeDefined()
    expect(parts.filter((p) => p.toolCallId === ACP_NATIVE_TOOL_ID_PREFIX + "run")).toMatchObject([
      { type: "tool-call", toolName: "shell" },
      { type: "tool-result", isError: false },
    ])
    const output = 'User has answered your questions: "What is your favorite color?"="Red", "Which pets?"="Unanswered", "Anything else?"="Unanswered". You can now continue with the user\'s answers in mind.'
    const { stream } = await lm.doStream({
      prompt: [
        { role: "user", content: [{ type: "text", text: "Ask me" }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: question.toolCallId, toolName: "question", output: { type: "text", value: output } }] },
      ],
      headers,
    })
    const resumed = await readAllParts(stream)
    expect(resumed.filter((p) => p.toolCallId === ACP_NATIVE_TOOL_ID_PREFIX + "run_result")).toMatchObject([
      { type: "tool-call", toolName: "shell" },
      { type: "tool-result", result: { type: "content", value: [{ type: "text", text: "done" }] }, isError: false },
    ])
    expect(responses).toEqual([{ action: "accept", content: { q1: "2" } }])
    await bridge.disposeAll()
  })

  test("parses answers when a question title contains quotes", async () => {
    const { parseQuestionToolAnswers } = await import("../src/question-bridge.js")
    const questions = [
      { header: "Q", question: 'What does "foo" mean?', options: [{ label: "A", description: "" }] },
      { header: "Q", question: "Second?", options: [{ label: "B", description: "" }] },
    ]
    const text =
      'User has answered your questions: "What does "foo" mean?"="A", "Second?"="B". ' +
      "You can now continue with the user's answers in mind."
    expect(parseQuestionToolAnswers(text, questions)).toEqual([["A"], ["B"]])
  })

  test("respond refuses to accept an empty answer set", async () => {
    const { elicitationToQuestions } = await import("../src/question-bridge.js")
    const bridged = elicitationToQuestions(agyForm)!
    expect(bridged.respond([[], [], []])).toBeUndefined()
  })
})
