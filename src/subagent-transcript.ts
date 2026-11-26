import type { LanguageModelV3StreamPart, LanguageModelV3Usage } from "@ai-sdk/provider"
import { constants } from "node:fs"
import { open, readdir, realpath, type FileHandle } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { nativeToolDisplay, nativeToolOutput } from "./native-tool-display.js"
import { ACP_NATIVE_TOOL_ID_PREFIX } from "./history-sanitizer.js"

const NATIVE_SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const RECORD_LIMIT = 256 * 1024
const TRANSCRIPT_LIMIT = 8 * 1024 * 1024
const POLL_MS = 500
const DISCOVERY_MS = 15_000
const IDLE_MS = 5 * 60_000
const FINISH_GRACE_MS = 2_000
const REPORT_GRACE_MS = 8_000
const NOTIFICATION_GRACE_MS = 30_000
const EMPTY_USAGE: LanguageModelV3Usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
}

export interface SubagentLaunch {
  readonly role: string
  readonly prompt: string
  readonly agent?: string
  readonly model?: string
}

export interface SubagentSource {
  readonly parentID: string
  readonly callID: string
  readonly launches: readonly SubagentLaunch[]
  readonly index: number
}

interface TranscriptTool {
  readonly name: string
  readonly args: Record<string, unknown>
}

interface Step {
  readonly index: number
  readonly type: string
  readonly status: string
  readonly text?: string
  readonly thinking?: string
  readonly error?: string
  readonly tools: readonly TranscriptTool[]
}

interface TaskResult {
  readonly name: string
  readonly text: string
  readonly failed: boolean
}

export function subagentLaunches(input: unknown): SubagentLaunch[] {
  const args = object(input)
  const items = Array.isArray(args.Subagents) ? args.Subagents : [args]
  return items.flatMap((item: unknown) => {
    const entry = object(item)
    const role = nonempty(entry.Role)
    const prompt = nonempty(entry.Prompt)
    return role && prompt ? [{ role, prompt, agent: nonempty(entry.TypeName), model: nonempty(entry.Model) }] : []
  })
}

export function isNativeSubagentParent(id: string): boolean {
  return NATIVE_SESSION_ID.test(id)
}

export function subagentTranscriptStream(brain: string, source: SubagentSource, signal: AbortSignal, onClose: () => void = () => {}): ReadableStream<LanguageModelV3StreamPart> {
  const controller = new AbortController()
  const parts = followTranscript(brain, source, AbortSignal.any([controller.signal, signal]))
  return new ReadableStream({
    async pull(stream) {
      const next = await parts.next()
      if (controller.signal.aborted) return
      if (next.done) {
        onClose()
        stream.close()
      } else stream.enqueue(next.value)
    },
    async cancel() {
      controller.abort()
      onClose()
      await parts.return(undefined)
    },
  })
}

async function* followTranscript(brain: string, source: SubagentSource, signal: AbortSignal): AsyncGenerator<LanguageModelV3StreamPart> {
  yield { type: "stream-start", warnings: [] }
  const openedTools = new Map<string, string>()
  let root: FileHandle | undefined
  let finishReason = "acp_subagent_transcript"
  try {
    root = await openBrain(brain)
    const child = root && await waitForChild(root, source, signal)
    if (!root || !child) {
      finishReason = "acp_subagent_unavailable"
      yield* textParts("unavailable", "Antigravity did not expose a matching local transcript for this subagent.")
    } else {
      let lastChange = Date.now()
      let stamp: string | undefined
      let terminal: { at: number; id?: string; text?: string } | undefined
      let steps: readonly Step[] = []
      const publishedResponses = new Set<number>()
      const finishedTasks = new Map<number, TaskResult>()
      while (Date.now() - lastChange < (steps.length ? IDLE_MS : DISCOVERY_MS)) {
        signal.throwIfAborted()
        const file = await managedFile(root, [child, ".system_generated", "logs", "transcript.jsonl"], TRANSCRIPT_LIMIT, stamp)
        if (file) {
          stamp = file.stamp
          steps = parseTranscript(file.text)
          if (steps.length) lastChange = Date.now()
          terminal = undefined
        }
        if (file || openedTools.size) {
          if (steps.some((step) => step.type === "GENERIC" && step.status === "RUNNING" && !finishedTasks.has(step.index))) {
            await readFinishedTasks(root, child, finishedTasks)
          }
          yield* projectSteps(steps, publishedResponses, openedTools, finishedTasks)
          terminal ??= transcriptEnding(steps, openedTools.size > 0, source.parentID, child)
        }
        if (terminal && Date.now() >= terminal.at) {
          if (terminal.id === "transcript_error") finishReason = "acp_subagent_error"
          if (terminal.id && terminal.text) yield* textParts(terminal.id, terminal.text)
          break
        }
        await delay(POLL_MS, undefined, { signal, ref: false })
      }
      if (!terminal) {
        finishReason = "acp_subagent_idle"
        yield* textParts("idle", steps.length ? "Antigravity stopped writing updates to the local transcript." : "Antigravity did not write a readable local transcript for this subagent.")
      }
    }
  } catch (error) {
    finishReason = signal.aborted ? "acp_subagent_stopped" : "acp_subagent_unavailable"
    const message = signal.aborted
      ? "Stopped following the local Antigravity transcript."
      : error instanceof TranscriptTooLargeError ? error.message : "The local Antigravity transcript could not be read."
    yield* textParts("unavailable", message)
  } finally {
    await root?.close().catch(() => {})
  }
  for (const [toolCallId, toolName] of openedTools) {
    yield { type: "tool-result", toolCallId, toolName, result: "Antigravity did not record a final result for this tool call.", isError: true }
  }
  yield { type: "finish", finishReason: { unified: "stop", raw: finishReason }, usage: EMPTY_USAGE }
}

async function waitForChild(root: FileHandle, source: SubagentSource, signal: AbortSignal): Promise<string | undefined> {
  if (!NATIVE_SESSION_ID.test(source.parentID)) return
  const launch = source.launches[source.index]
  if (!launch) return
  const sameLaunch = (entry: SubagentLaunch) => entry.role === launch.role && entry.prompt === launch.prompt && (!entry.agent || !launch.agent || entry.agent === launch.agent)
  // 没有可验证的顺序时，重复的角色和指令不足以区分同批启动的子代理。
  if (source.launches.filter(sameLaunch).length !== 1) return
  const deadline = Date.now() + DISCOVERY_MS
  do {
    signal.throwIfAborted()
    const directory = [source.parentID, ".system_generated", "subagents"]
    const files = await managedEntries(root, directory)
    const matches: string[] = []
    for (const file of files) {
      signal.throwIfAborted()
      const child = file.slice(0, -5)
      if (!file.endsWith(".json") || !NATIVE_SESSION_ID.test(child)) continue
      const descriptor = object(await managedJson(root, [...directory, file]))
      const agent = object(descriptor.subagentDescriptor)
      if (descriptor.conversationId !== child || agent.role !== launch.role || (launch.agent && agent.typeName !== launch.agent)) continue
      const mailbox = [child, ".system_generated", "messages"]
      for (const name of await managedEntries(root, mailbox)) {
        if (!name.endsWith(".json") || !NATIVE_SESSION_ID.test(name.slice(0, -5))) continue
        const message = object(await managedJson(root, [...mailbox, name]))
        const tool = object(object(message.sourceMetadata).tool)
        const call = object(tool.toolCall)
        if (message.sender !== source.parentID || message.recipient !== child || message.content !== launch.prompt) continue
        if (tool.conversationId !== source.parentID || call.name !== "invoke_subagent" || call.id !== source.callID) continue
        matches.push(child)
        break
      }
    }
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) return
    await delay(POLL_MS, undefined, { signal, ref: false })
  } while (Date.now() < deadline)
}

function* projectSteps(steps: readonly Step[], published: Set<number>, opened: Map<string, string>, finishedTasks: ReadonlyMap<number, TaskResult>): Generator<LanguageModelV3StreamPart> {
  for (let position = 0; position < steps.length; position++) {
    const step = steps[position]
    if (step.type !== "PLANNER_RESPONSE" || step.status !== "DONE") continue
    const first = !published.has(step.index)
    if (first) {
      published.add(step.index)
      if (step.thinking) {
        const id = `thinking_${step.index}`
        yield { type: "reasoning-start", id }
        yield { type: "reasoning-delta", id, delta: step.thinking }
        yield { type: "reasoning-end", id }
      }
      if (step.text) yield* textParts(`text_${step.index}`, step.text)
    }
    // agy 将当前响应的工具结果按调用顺序写入后续 GENERIC 步骤。
    for (const [index, tool] of step.tools.entries()) {
      const candidate = steps[position + index + 1]
      const result = candidate?.type === "GENERIC" && candidate.index === step.index + index + 1 ? candidate : undefined
      const id = `${ACP_NATIVE_TOOL_ID_PREFIX}child_${step.index}_${index}`
      const task = result?.status === "RUNNING" ? finishedTasks.get(result.index) : undefined
      const finished = task?.name === tool.name ? task : undefined
      const failed = result?.status === "ERROR" || result?.status === "CANCELLED" || Boolean(result?.error) || finished?.failed === true
      const done = result?.status === "DONE" || Boolean(finished)
      const update = { sessionUpdate: "tool_call", name: tool.name, rawInput: tool.args, status: failed ? "failed" : done ? "completed" : "in_progress" }
      if (first) {
        const display = nativeToolDisplay(update)
        opened.set(id, display.name)
        yield { type: "tool-call", toolCallId: id, toolName: display.name, input: JSON.stringify(display.input), providerExecuted: true, dynamic: true }
      }
      const name = opened.get(id)
      if (name && (failed || done)) {
        opened.delete(id)
        const output = nativeToolOutput({ ...update, rawOutput: finished?.text ?? result?.error ?? result?.text }, name, failed)
        // 工具只回放记录，OpenCode 不会再次执行。
        yield { type: "tool-result", toolCallId: id, toolName: name, result: output, isError: failed }
      }
    }
  }
}

function transcriptEnding(steps: readonly Step[], toolsRunning: boolean, parent: string, child: string): { at: number; id?: string; text?: string } | undefined {
  const last = steps.at(-1)
  if (last?.type === "ERROR_MESSAGE" && last.status !== "RUNNING") {
    return { at: Date.now() + FINISH_GRACE_MS, id: "transcript_error", text: last.error ?? last.text ?? "Antigravity reported a subagent error." }
  }
  if (toolsRunning || !last) return
  const notification = last.type === "SYSTEM_MESSAGE" && last.text?.includes(`sender=${child}/task-`)
  const response = notification ? steps.at(-2) : last
  if (response?.type === "PLANNER_RESPONSE" && response.status === "DONE" && response.text && !response.tools.length) {
    return { at: Date.now() + FINISH_GRACE_MS }
  }
  if (last.type === "GENERIC" && last.status === "DONE" && !last.error) {
    const planner = steps.findLast((step) => step.type === "PLANNER_RESPONSE")
    const report = planner?.tools[last.index - planner.index - 1]
    const text = report?.name === "send_message" && report.args.Recipient === parent && nonempty(report.args.Message)
    if (text) {
      // 有些子代理只向父会话发送报告。先等可能出现的独立文本回复。
      return { at: Date.now() + REPORT_GRACE_MS, id: "parent_report", text }
    }
  }
  if (notification) {
    return { at: Date.now() + NOTIFICATION_GRACE_MS, id: "transcript_status", text: "Antigravity recorded the tool result without a later subagent reply." }
  }
}

async function readFinishedTasks(root: FileHandle, child: string, results: Map<number, TaskResult>): Promise<void> {
  const mailbox = [child, ".system_generated", "messages"]
  for (const file of await managedEntries(root, mailbox)) {
    if (!file.endsWith(".json") || !NATIVE_SESSION_ID.test(file.slice(0, -5))) continue
    const message = object(await managedJson(root, [...mailbox, file]))
    const tool = object(object(message.sourceMetadata).tool)
    const name = nonempty(object(tool.toolCall).name)
    const index = tool.stepIndex
    const text = nonempty(message.content)
    if (typeof index !== "number" || !name || !text || results.has(index)) continue
    const taskID = `${child}/task-${index}`
    if (message.sender !== taskID || message.recipient !== child || tool.conversationId !== child) continue
    if (!text.startsWith(`Task id "${taskID}" finished with result:`)) continue
    const exit = /(?:^|\n)Command exited with code (-?\d+)\./.exec(text)?.[1]
    results.set(index, { name, text, failed: exit !== undefined && exit !== "0" })
  }
}

function parseTranscript(text: string): Step[] {
  const rows = new Map<number, Step>()
  // 写入端可能刚写完半行，下次读取时再处理。
  for (const line of text.slice(0, text.lastIndexOf("\n") + 1).split("\n")) {
    if (!line) continue
    const row = object(parseJson(line))
    if (typeof row.step_index !== "number" || typeof row.type !== "string" || typeof row.status !== "string") continue
    const tools = Array.isArray(row.tool_calls) ? row.tool_calls.flatMap((value: unknown) => {
      const tool = object(value)
      if (typeof tool.name !== "string") return []
      const args = Object.fromEntries(Object.entries(object(tool.args)).map(([key, value]) => [key, typeof value === "string" ? parseJson(value) ?? value : value]))
      return [{ name: tool.name, args }]
    }) : []
    rows.set(row.step_index, { index: row.step_index, type: row.type, status: row.status, text: nonempty(row.content), thinking: nonempty(row.thinking), error: nonempty(row.error), tools })
  }
  return [...rows.values()].sort((a, b) => a.index - b.index)
}

function* textParts(id: string, delta: string): Generator<LanguageModelV3StreamPart> {
  yield { type: "text-start", id }
  yield { type: "text-delta", id, delta }
  yield { type: "text-end", id }
}

class TranscriptTooLargeError extends Error {}

async function managedEntries(root: FileHandle, segments: readonly string[]): Promise<string[]> {
  const directory = await openManaged(root, segments, constants.O_DIRECTORY)
  if (!directory) return []
  try {
    return await readdir(fileDescriptorPath(directory)).catch(() => [])
  } finally {
    await directory.close()
  }
}

async function managedJson(root: FileHandle, segments: readonly string[]): Promise<unknown> {
  const file = await managedFile(root, segments, RECORD_LIMIT).catch(() => undefined)
  return file && parseJson(file.text)
}

async function managedFile(root: FileHandle, segments: readonly string[], limit: number, previousStamp?: string): Promise<{ stamp: string; text: string } | undefined> {
  const file = await openManaged(root, segments, 0)
  if (!file) return
  try {
    const info = await file.stat()
    if (!info.isFile()) return
    if (info.size > limit) throw new TranscriptTooLargeError("The local Antigravity transcript exceeded the display size limit.")
    const stamp = `${info.ino}:${info.mtimeMs}:${info.size}`
    if (stamp === previousStamp) return
    const buffer = Buffer.alloc(info.size)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
    if (bytesRead !== info.size) return
    return { stamp, text: buffer.toString("utf8") }
  } finally {
    await file.close()
  }
}

async function openBrain(path: string): Promise<FileHandle | undefined> {
  if (process.platform !== "linux") return
  const real = await realpath(path).catch(() => undefined)
  if (!real) return
  const root = await open(real, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(() => undefined)
  if (!root) return
  if (await realpath(fileDescriptorPath(root)).catch(() => undefined) === real) return root
  await root.close()
}

async function openManaged(root: FileHandle, segments: readonly string[], lastFlags: number): Promise<FileHandle | undefined> {
  let current = root
  // 每一级都相对于已经打开的目录读取，路径被替换时不会跟到目录外的符号链接。
  for (const [index, segment] of segments.entries()) {
    const flags = index === segments.length - 1 ? lastFlags : constants.O_DIRECTORY
    const next = await open(`${fileDescriptorPath(current)}/${segment}`, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW | flags).catch(() => undefined)
    if (current !== root) await current.close()
    if (!next) return
    current = next
  }
  return current === root ? undefined : current
}

function fileDescriptorPath(file: FileHandle): string {
  return `/proc/self/fd/${file.fd}`
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function nonempty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}
