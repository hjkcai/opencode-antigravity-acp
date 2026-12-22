import { Plugin } from "@opencode/plugin/effect"
import { Effect, Stream } from "effect"
import type { AcpDiscoveredModel } from "./acp-client.js"
import {
  ACP_COMPACTION_ID_OPTION,
  ACP_PROVIDER_ID,
  readAcpCompactionID,
  restoreAcpHistoryMarkers,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
} from "./history-sanitizer.js"
import { AcpRpc } from "./rpc.js"
import { SessionBridgeManager } from "./session-bridge.js"
import { createAcpUserIdTag, markAcpSteerBoundary, STEER_BOUNDARY_SOURCE } from "./steering.js"
import { ACP_SUBAGENT_NOTICE_OPTION, ACP_SUBAGENT_RUN_OPTION, isAcpLocalNotice, isAcpSubagentSession, isTrackedNotice, subagentRunID } from "./subagent-sessions.js"

function buildModelEntries(models: readonly AcpDiscoveredModel[], bridgeGeneration: string): any[] {
  return models.map((m) => ({
    id: m.id,
    modelID: m.id,
    providerID: ACP_PROVIDER_ID,
    type: "chat",
    family: m.family ?? m.id,
    name: m.name,
    package: "aisdk:antigravity-acp",
    // Per-bridge-generation marker. OpenCode caches LanguageModelV3 objects
    // keyed by {providerID, id, modelID, package, settings, headers, body,
    // limit} and never evicts on plugin reload, so a reloaded plugin would
    // otherwise keep resolving to the disposed bridge's stale LM. Bumping this
    // inert settings field forces a cache miss so turns resolve to the live
    // bridge. Ignored semantically (our sdk/language hooks override everything).
    settings: { antigravityBridgeGeneration: bridgeGeneration },
    capabilities: {
      tools: true,
      input: ["text", "image"],
      output: ["text"],
    },
    variants: m.variants.map((v) => ({ id: v.id })),
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: {
      context: 1048576,
      output: 65536,
    },
  }))
}

function summarizeTitleFromMessages(messages: readonly any[]): string | undefined {
  for (const msg of messages) {
    if (msg?.role !== "user" || !Array.isArray(msg.content)) continue
    const text = msg.content
      .filter((p: any) => p?.type === "text" && typeof p.text === "string")
      .map((p: any) => p.text)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim()
    if (!text) continue
    return text.length > 60 ? `${text.slice(0, 57)}...` : text
  }
  return undefined
}

export default Plugin.define({
  id: ACP_PROVIDER_ID,
  effect: (ctx) =>
    Effect.gen(function* () {
      const bridgeGeneration = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
      const bridge = new SessionBridgeManager(ctx, ctx.location.directory, undefined, {
        onCatalogChanged: () => {
          Effect.runFork(ctx.provider.reload().pipe(Effect.catch(() => Effect.void)))
        },
      })

      yield* Effect.addFinalizer(() => Effect.promise(() => bridge.disposeAll()))

      const cacheStatus = yield* Effect.promise(() => bridge.loadCachedModels())

      yield* ctx.provider.transform((editor) => {
        if (editor.get(ACP_PROVIDER_ID as any)) {
          editor.remove(ACP_PROVIDER_ID as any)
        }
        editor.add({
          info: {
            id: ACP_PROVIDER_ID as any,
            name: "Antigravity",
            activation: "enabled",
            package: "aisdk:antigravity-acp",
          } as any,
          models: buildModelEntries(bridge.getModels(), bridgeGeneration) as any,
        })
      })

      // Both sdk and language AISDK hooks are required when using "aisdk:antigravity-acp"
      yield* ctx.aisdk.hook(
        "sdk",
        (input) =>
          Effect.sync(() => {
            input.sdk = {
              languageModel: (id: string) => bridge.createLanguageModel(id),
            }
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      yield* ctx.aisdk.hook(
        "language",
        (input) =>
          Effect.sync(() => {
            const id = String(input.model.modelID ?? input.model.id)
            input.language = bridge.createLanguageModel(id)
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      // Thin ACP: zero outer-harness prompt injection. Snapshot the live tool
      // catalog for the Code Mode MCP relay (default), then always clear outer
      // system instructions. `input.tools` is preserved in Code Mode so
      // `mcp_oc_*` round-trips are permitted, cleared (`{}`) in Pure ACP
      // opt-out (schemas are never injected either way).
      yield* ctx.session.hook("context", (input) =>
        Effect.gen(function* () {
          if (isAcpSubagentSession(input.sessionID)) {
            input.system = []
            input.tools = {}
            const runID = subagentRunID(input.messages.findLast((message) => message.role === "user")?.metadata)
            if (runID) input.options[ACP_SUBAGENT_RUN_OPTION] = runID
            return
          }
          const lastAssistant = input.messages.findLastIndex((message) => message.role === "assistant")
          const pending = input.messages.slice(lastAssistant + 1).filter((message) => message.role === "user" && message.metadata?.source !== STEER_BOUNDARY_SOURCE)
          // AGY 已收到镜像子代理和后台命令的结果。OpenCode 原生子代理的报告仍需转发。
          if (input.model.providerID === ACP_PROVIDER_ID && pending.length && pending.every((message) => isAcpLocalNotice(message.metadata))) {
            input.options[ACP_SUBAGENT_NOTICE_OPTION] = true
          }
          input.messages = input.messages.filter((message, index) => {
            if (index > lastAssistant && message.role === "user" && message.id && input.model.providerID === ACP_PROVIDER_ID) {
              bridge.observeDeliveredSubagentNotice(input.sessionID, message.id, message.metadata)
            }
            if (isAcpLocalNotice(message.metadata)) return false
            if (message.metadata?.source !== STEER_BOUNDARY_SOURCE) return true
            if (index > lastAssistant && input.model.providerID === ACP_PROVIDER_ID) markAcpSteerBoundary(input.options)
            return false
          })
          if (input.model.providerID === ACP_PROVIDER_ID) {
            sanitizeForAcpModel(input.messages as any[])
            yield* restoreAcpHistoryMarkers(input, ctx.session.context)
            const compactionID = yield* readAcpCompactionID(input, ctx.session.context)
            if (compactionID) input.options[ACP_COMPACTION_ID_OPTION] = compactionID
            // The AI SDK adapter drops OpenCode message IDs. The bridge
            // reads these tags and strips them before sending anything to agy.
            const tag = createAcpUserIdTag(input.options)
            input.messages = input.messages.map((message) => {
              if (message.role !== "user" || !message.id) return message
              return { ...message, content: [...message.content, { type: "text", text: tag + message.id }] }
            })
            bridge.updateContextSnapshot(input.sessionID, {
              systemText: "",
              agent: input.agent,
              tools: input.tools,
            })
            input.system = []
            // Only clear OpenCode's request tool allowlist in Pure ACP mode;
            // when + Code Mode is enabled, OpenCode needs `input.tools` intact
            // so `mcp_oc_*` tool-call round-trips (e.g. `execute`) are permitted
            // (our `doStream` ignores `options.tools` and never injects schemas).
            // Pure ACP still keeps `question` so agy's ask_question can be answered.
            if (!bridge.getState(input.sessionID).codeModeEnabled) {
              const question = input.tools.question
              input.tools = question ? { question } : {}
            }
          } else {
            sanitizeForNonAcpModel(input.messages as any[])
          }
        }),
      )

      for (const kind of ["compaction", "generate"] as const) {
        yield* ctx.session.hook(kind, (input) => Effect.sync(() => {
          const last = input.messages.at(-1)
          const part = last?.content[0]
          if (kind === "generate" && last?.role === "user" && part?.type === "text" && bridge.prepareUsageRecording(input.sessionID, input.model.providerID, part.text, input.options)) {
            input.system = []
            input.messages = []
            return
          }
          input.messages = input.messages.filter((message) => message.metadata?.source !== STEER_BOUNDARY_SOURCE && !isAcpLocalNotice(message.metadata))
          if (input.model.providerID === ACP_PROVIDER_ID) sanitizeForAcpModel(input.messages)
          else sanitizeForNonAcpModel(input.messages)
        }))
      }

      // Pass exact sessionID, request kind, and selected variant into LanguageModelV3.doStream via headers
      yield* ctx.session.hook(
        "model.request",
        (input) =>
          Effect.sync(() => {
            input.headers["x-opencode-session-id"] = input.sessionID
            input.headers["x-opencode-request-kind"] = input.kind
            input.headers["x-opencode-agent"] = input.agent
            input.headers["x-opencode-variant"] = input.model.variant ?? ""
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      // Avoid burning an ACP session/turn just to auto-title new threads
      yield* ctx.session.hook(
        "title",
        (input) =>
          Effect.gen(function* () {
            if (isAcpSubagentSession(input.sessionID)) {
              const session = yield* ctx.session.get({ sessionID: input.sessionID }).pipe(Effect.catch(() => Effect.succeed(undefined)))
              input.result = session?.title
              return
            }
            input.messages = input.messages.filter((message) => message.metadata?.source !== STEER_BOUNDARY_SOURCE && !isAcpLocalNotice(message.metadata))
            if (input.model.providerID !== ACP_PROVIDER_ID) {
              sanitizeForNonAcpModel(input.messages)
              return
            }
            if (input.result) return
            const derived = summarizeTitleFromMessages(input.messages as any[])
            if (derived) input.result = derived
          }),
      )

      yield* ctx.rpc.register(AcpRpc, {
        getState: (input) => {
          const { sessionID } = input as { sessionID: string }
          return Effect.sync(() => bridge.getState(sessionID))
        },
        setMode: (input) => {
          const { sessionID, mode } = input as {
            sessionID: string
            mode: "auto" | "accept-edits" | "default" | "plan"
          }
          return Effect.promise(() => bridge.setMode(sessionID, mode))
        },
        setCodeMode: (input) => {
          const { sessionID, codeModeEnabled } = input as {
            sessionID: string
            codeModeEnabled: boolean
          }
          return Effect.promise(() => bridge.setCodeMode(sessionID, codeModeEnabled))
        },
        resetSession: (input) => {
          const { sessionID } = input as { sessionID: string }
          return Effect.promise(() => bridge.resetSession(sessionID))
        },
        setTabOpen: (input) => {
          const { sessionID, windowID, open } = input as { sessionID: string; windowID: string; open: boolean }
          return Effect.sync(() => {
            bridge.setTabOpen(sessionID, windowID, open)
            return {}
          })
        },
        warmSession: (input) => {
          const { sessionID } = input as { sessionID?: string }
          return Effect.promise(() => bridge.warmSession(sessionID))
        },
        reloadModels: () =>
          Effect.gen(function* () {
            const { models } = yield* Effect.promise(() => bridge.refreshModels({ force: true }))
            yield* ctx.provider.reload()
            return { modelCount: models.length }
          }).pipe(Effect.orDie),
      })

      if (cacheStatus.stale) {
        yield* Effect.forkScoped(
          Effect.promise(() => bridge.refreshModelsInBackground()).pipe(
            Effect.catch(() => Effect.void),
          ),
        )
      }

      // Ensure Stop / Esc / failures / session deletion interrupt or dispose `agy acp` cleanly
      yield* Effect.forkScoped(
        ctx.event
          .subscribe({
            types: [
              "session.execution.interrupted", "session.execution.failed", "session.execution.succeeded", "session.deleted",
              "session.inbox.enqueued", "session.inbox.delivery.changed", "session.inbox.cancelled", "session.inbox.delivered",
            ],
          })
          .pipe(
            Stream.runForEach((evt) => {
              const sid = evt?.data?.sessionID
              if (typeof sid !== "string" || sid.length === 0) {
                return Effect.void
              }
              return Effect.promise(async () => {
                if (evt.type === "session.deleted") {
                  await bridge.deleteSession(sid)
                  return
                }
                if (evt.type === "session.inbox.enqueued") {
                  const { item, inboxID } = evt.data
                  if (item.type === "user" || (item.type === "synthetic" && isTrackedNotice(item.payload.metadata))) {
                    bridge.trackInboxInput(sid, inboxID, item.delivery)
                  }
                  return
                }
                if (evt.type === "session.inbox.delivery.changed") {
                  bridge.changeInboxDelivery(sid, evt.data.inboxID, evt.data.delivery)
                  return
                }
                if (evt.type === "session.inbox.delivered" || evt.type === "session.inbox.cancelled") {
                  bridge.settleInboxInput(sid, evt.data.inboxID, evt.type === "session.inbox.delivered")
                  return
                }
                await bridge.finishSteeringInbox(sid)
                if (evt.type === "session.execution.succeeded") return
                await bridge.handleInterrupt(
                  sid,
                  evt.type === "session.execution.interrupted"
                    ? "Interrupted by user"
                    : "Session execution failed",
                )
              })
            }),
            Effect.catch(() => Effect.void),
          ),
      )

      yield* Effect.logInfo("Antigravity ACP plugin loaded", {
        directory: ctx.location.directory,
        models: bridge.getModels().length,
      })
    }).pipe(Effect.orDie),
})
