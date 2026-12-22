import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Model, Provider, type Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { createHash, randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"
import { ACP_NATIVE_TOOL_ID_PREFIX, ACP_PROVIDER_ID } from "./history-sanitizer.js"
import { isNativeSubagentParent, readBackgroundTaskUpdates, readSubagentDelivery, subagentLaunches, subagentMessage, subagentTranscriptStream, type SubagentReplay, type SubagentSource } from "./subagent-transcript.js"

const MIRROR_ID_PREFIX = "ses_acp_child_"
const MAX_ROLE_CHARACTERS = 40
export const ACP_SUBAGENT_NOTICE_OPTION = "acpSubagentNotice"
export const ACP_SUBAGENT_RUN_OPTION = "acpSubagentRun"
const SOURCE_METADATA = "antigravitySubagent"
const CANCELLATION_METADATA = "acpSubagentGeneration"
const CANCELLATION_STORAGE_PREFIX = "acp-subagent-cancel:"
type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]
type PromptInput = Parameters<Plugin.Context["session"]["prompt"]>[0]
type SessionListInput = NonNullable<Parameters<Plugin.Context["session"]["list"]>[0]>
type SessionHistory = Effect.Success<ReturnType<Plugin.Context["session"]["context"]>>
type UserMessage = Extract<SessionHistory[number], { type: "user" }>

interface Mirror {
  readonly parentID: string
  source: SubagentSource
  readonly runs: Map<string, TranscriptRun>
  ready?: Promise<void>
}

interface TranscriptRun {
  readonly source: SubagentSource
  readonly controller: AbortController
  readonly signal: AbortSignal
  started: boolean
  readonly replay: SubagentReplay
}

export interface SubagentCard {
  readonly sessionID: string
  readonly description: string
  readonly created: boolean
  readonly agent?: string
  readonly model?: string
  readonly prompt: string
}

export function isAcpSubagentSession(id: string): boolean {
  return id.startsWith(MIRROR_ID_PREFIX)
}

export function isAcpLocalNotice(metadata: Record<string, unknown> | undefined): boolean {
  if (metadata?.source === "shell") return metadata.acpBackground === true
  return metadata?.source === "subagent" && typeof metadata.childID === "string" && isAcpSubagentSession(metadata.childID)
}

export function isTrackedNotice(metadata: Record<string, unknown> | undefined): boolean {
  return isAcpLocalNotice(metadata) || (metadata?.source === "subagent" && typeof metadata.childID === "string" && metadata.childID.length > 0)
}

export function subagentRunID(metadata: Record<string, unknown> | undefined): string | undefined {
  return typeof metadata?.[ACP_SUBAGENT_RUN_OPTION] === "string" ? metadata[ACP_SUBAGENT_RUN_OPTION] : undefined
}

export class SubagentSessions {
  private readonly mirrors = new Map<string, Mirror>()
  private readonly resolving = new Map<string, Promise<SubagentCard | undefined>>()
  private readonly instanceID = randomUUID()
  private readonly cancellations = new Map<string, { version: number; at: number }>()
  private readonly cancellationWrites = new Map<string, Promise<void>>()
  private cancellationVersion = 0
  private disposed = false

  constructor(private readonly ctx: Plugin.Context, private readonly brain = join(homedir(), ".gemini", "antigravity-cli", "brain")) {}

  async create(parentID: string, source: SubagentSource, modelID: string, signal: AbortSignal): Promise<SubagentCard | undefined> {
    if (this.disposed || signal.aborted) return
    const launch = source.launches[source.index]
    if (!launch) return
    const mirrorID = randomUUID()
    const sessionID = (MIRROR_ID_PREFIX + mirrorID) as SessionID
    // 旧版时间线按标题前缀找子会话。让同名角色也有唯一的导航目标。
    const role = Array.from(launch.role).slice(0, MAX_ROLE_CHARACTERS).join("")
    const description = `${role} · ${mirrorID.slice(0, 8)}`
    let finishCreation!: () => void
    const ready = new Promise<void>((resolve) => { finishCreation = resolve })
    const mirror: Mirror = { parentID, source, runs: new Map(), ready }
    this.mirrors.set(sessionID, mirror)
    try {
      await Effect.runPromise(this.ctx.session.create({
        id: sessionID,
        parentID: parentID as SessionID,
        title: description,
        model: { providerID: Provider.ID.make(ACP_PROVIDER_ID), id: Model.ID.make(modelID) },
      }))
      signal.throwIfAborted()
      await this.persistSource(sessionID as SessionID, source)
      await this.startRun(sessionID, mirror, source, launch.prompt, signal)
      return { sessionID, description, created: true, agent: launch.agent, model: launch.model, prompt: launch.prompt }
    } catch {
      await this.discard(sessionID)
      return undefined
    } finally {
      finishCreation()
      mirror.ready = undefined
    }
  }

  async send(parentID: string, acpParentID: string, callID: string, input: unknown, modelID: string, signal: AbortSignal): Promise<SubagentCard | undefined> {
    const version = this.cancellationVersion
    const message = subagentMessage(input)
    if (this.disposed || signal.aborted || !message) return
    try {
      const delivery = await readSubagentDelivery(this.brain, acpParentID, callID, message.recipient, message.message, signal)
      if (!delivery || this.stoppedSince(parentID, parentID, version)) return
      const source: SubagentSource = { parentID: acpParentID, callID: delivery.launchCallID, launches: [delivery.launch], index: 0, childID: delivery.childID }
      const key = `${parentID}:${acpParentID}:${delivery.childID}`
      let resolving = this.resolving.get(key)
      if (!resolving) {
        resolving = this.findOrCreate(parentID, source, modelID, signal, version)
        this.resolving.set(key, resolving)
        void resolving.finally(() => { if (this.resolving.get(key) === resolving) this.resolving.delete(key) }).catch(() => {})
      }
      const card = await resolving
      const sessionID = card?.sessionID
      if (!sessionID) return
      await this.mirrors.get(sessionID)?.ready
      signal.throwIfAborted()
      const session = await Effect.runPromise(this.ctx.session.get({ sessionID: sessionID as SessionID }))
      if (session.parentID !== parentID || this.stoppedSince(sessionID, parentID, version)) return
      const mirror = this.mirrors.get(sessionID) ?? { parentID, source, runs: new Map<string, TranscriptRun>() }
      mirror.source = source
      this.mirrors.set(sessionID, mirror)
      await this.persistSource(sessionID as SessionID, source)
      await this.startRun(sessionID as SessionID, mirror, { ...source, callID, delivery }, message.message, signal)
      return { sessionID, description: session.title ?? card?.description ?? delivery.launch.role, created: false, agent: delivery.launch.agent, model: delivery.launch.model, prompt: message.message }
    } catch {
      return
    }
  }

  stream(sessionID: string, runID?: string, signal?: AbortSignal): ReadableStream<LanguageModelV3StreamPart> | undefined {
    const mirror = this.mirrors.get(sessionID)
    const run = runID ? mirror?.runs.get(runID) : mirror?.runs.values().next().value
    if (!run || run.started) return
    run.started = true
    const signals = signal ? AbortSignal.any([run.signal, signal]) : run.signal
    return subagentTranscriptStream(this.brain, run.source, signals, () => mirror?.runs.delete(sourceRunID(run.source)), run.replay)
  }

  async restoreStream(sessionID: string, runID: string | undefined, signal?: AbortSignal): Promise<ReadableStream<LanguageModelV3StreamPart> | undefined> {
    const version = this.cancellationVersion
    const registered = this.stream(sessionID, runID, signal)
    if (registered || !runID || this.disposed) return registered
    const session = await Effect.runPromise(this.ctx.session.get({ sessionID: sessionID as SessionID }))
    const history = await Effect.runPromise(this.ctx.session.context({ sessionID: sessionID as SessionID }))
    if (completedRun(history, runID)) return
    const user = history.find((message) => message.type === "user" && subagentRunID(message.metadata) === runID)
    if (user?.type !== "user" || !session.parentID) return
    if (this.stoppedSince(sessionID, session.parentID, version) || await this.cancelledRequest(sessionID, session.parentID, user)) return
    let source = readSource(user.metadata?.[SOURCE_METADATA])
    if (!source || sourceRunID(source) !== runID) return
    const abortSignal = signal ?? new AbortController().signal
    if (source.childID && source.callID !== readSource(session.metadata?.[SOURCE_METADATA])?.callID) {
      const delivery = await readSubagentDelivery(this.brain, source.parentID, source.callID, source.childID, user.text, abortSignal)
      if (!delivery) return
      source = { ...source, delivery }
    }
    const mirror = this.mirrors.get(sessionID) ?? { parentID: session.parentID, source, runs: new Map<string, TranscriptRun>() }
    if (this.disposed || abortSignal.aborted || this.stoppedSince(sessionID, session.parentID, version)) return
    this.mirrors.set(sessionID, mirror)
    await this.startRun(sessionID as SessionID, mirror, source, user.text, abortSignal)
    return this.stream(sessionID, runID, signal)
  }

  async discard(sessionID: string): Promise<void> {
    await this.stop(sessionID)
    await Effect.runPromise(this.ctx.session.remove({ sessionID: sessionID as SessionID })).catch(() => {})
  }

  hasActiveChildren(parentID: string): boolean {
    for (const mirror of this.mirrors.values()) {
      if (mirror.parentID === parentID && mirror.runs.size > 0) return true
    }
    return false
  }

  backgroundTaskUpdates(acpSessionID: string, startedAt: number): Promise<ReadonlyMap<string, boolean>> {
    return readBackgroundTaskUpdates(this.brain, acpSessionID, startedAt)
  }

  async stop(sessionID: string, descendants = false): Promise<void> {
    const cancellation = { version: ++this.cancellationVersion, at: Date.now(), instanceID: this.instanceID }
    this.cancellations.set(sessionID, cancellation)
    for (const [id, mirror] of this.mirrors) {
      if (id !== sessionID && !(descendants && mirror.parentID === sessionID)) continue
      for (const run of mirror.runs.values()) run.controller.abort()
      this.mirrors.delete(id)
    }
    // 中断记录先持久化，再让宿主完成中断；reload 可以据此拒绝旧队列。
    const previous = this.cancellationWrites.get(sessionID) ?? Promise.resolve()
    const write = previous.then(() => Effect.runPromise(this.ctx.storage.set(CANCELLATION_STORAGE_PREFIX + sessionID, cancellation)))
    this.cancellationWrites.set(sessionID, write)
    try {
      await write
    } finally {
      if (this.cancellationWrites.get(sessionID) === write) this.cancellationWrites.delete(sessionID)
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const mirror of this.mirrors.values()) {
      for (const run of mirror.runs.values()) run.controller.abort()
    }
    this.mirrors.clear()
    this.resolving.clear()
    this.cancellations.clear()
    await Promise.all(this.cancellationWrites.values())
  }

  private async startRun(sessionID: SessionID, mirror: Mirror, source: SubagentSource, text: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const runID = sourceRunID(source)
    if (mirror.runs.has(runID)) return
    const history = await Effect.runPromise(this.ctx.session.context({ sessionID }))
    if (this.disposed || this.mirrors.get(sessionID) !== mirror) throw new Error("Antigravity transcript session was stopped")
    if (mirror.runs.has(runID) || completedRun(history, runID)) return
    const user = history.find((message) => message.type === "user" && subagentRunID(message.metadata) === runID)
    if (user?.type === "user" && await this.cancelledRequest(sessionID, mirror.parentID, user)) return
    if (this.disposed || this.mirrors.get(sessionID) !== mirror) throw new Error("Antigravity transcript session was stopped")
    if (mirror.runs.has(runID)) return
    signal.throwIfAborted()
    const controller = new AbortController()
    // 父请求正常结算会释放自己的 signal，子代理仍可能继续写入报告。
    const run = { source, controller, signal: controller.signal, started: false, replay: replayHistory(history, runID) }
    mirror.runs.set(runID, run)
    if (user) return
    try {
      // Queue 让已有镜像请求先结算；消息仍由 agy 的 send_message 实际投递。
      const id = `msg_acp_child_${createHash("sha256").update(sessionID + runID).digest("hex")}` as PromptInput["id"]
      await Effect.runPromise(this.ctx.session.prompt({ sessionID, id, text, delivery: "queue", metadata: { [ACP_SUBAGENT_RUN_OPTION]: runID, [SOURCE_METADATA]: sourceIdentity(source), [CANCELLATION_METADATA]: `${this.instanceID}:${this.cancellationVersion}` } }))
      signal.throwIfAborted()
      run.signal.throwIfAborted()
    } catch (error) {
      controller.abort()
      mirror.runs.delete(runID)
      throw error
    }
  }

  private async persistSource(sessionID: SessionID, source: SubagentSource): Promise<void> {
    const session = await Effect.runPromise(this.ctx.session.get({ sessionID }))
    if (sameSource(session.metadata?.[SOURCE_METADATA], source) && readSource(session.metadata?.[SOURCE_METADATA])?.childID === source.childID) return
    await Effect.runPromise(this.ctx.session.update({ sessionID, metadata: { ...session.metadata, [SOURCE_METADATA]: sourceIdentity(source) } }))
  }

  private stoppedSince(sessionID: string, parentID: string, version: number): boolean {
    return (this.cancellations.get(sessionID)?.version ?? 0) > version || (this.cancellations.get(parentID)?.version ?? 0) > version
  }

  private async cancelledRequest(sessionID: string, parentID: string, user: UserMessage): Promise<boolean> {
    const version = this.generationVersion(user.metadata, -1)
    if (version >= 0 && this.stoppedSince(sessionID, parentID, version)) return true
    const values = await Promise.all([sessionID, parentID].map((id) => Effect.runPromise(this.ctx.storage.get(CANCELLATION_STORAGE_PREFIX + id))))
    return values.some((value) => {
      if (!value || typeof value !== "object" || !("at" in value) || typeof value.at !== "number") return false
      if (version >= 0 && "instanceID" in value && value.instanceID === this.instanceID && "version" in value && typeof value.version === "number") return value.version > version
      return user.time?.created?.epochMilliseconds <= value.at
    })
  }

  private generationVersion(metadata: Record<string, unknown> | undefined, fallback: number): number {
    const generation = metadata?.[CANCELLATION_METADATA]
    if (typeof generation !== "string" || !generation.startsWith(this.instanceID + ":")) return fallback
    const version = Number(generation.slice(this.instanceID.length + 1))
    return Number.isInteger(version) && version >= 0 ? version : fallback
  }

  private async findOrCreate(parentID: string, source: SubagentSource, modelID: string, signal: AbortSignal, version: number): Promise<SubagentCard | undefined> {
    const sessionID = await this.findSession(parentID, source)
    if (sessionID === null || this.stoppedSince(sessionID ?? parentID, parentID, version)) return
    if (!sessionID) return this.create(parentID, source, modelID, signal)
    return { sessionID, description: source.launches[source.index].role, prompt: source.launches[source.index].prompt, created: false }
  }

  private async findSession(parentID: string, source: SubagentSource): Promise<string | null | undefined> {
    const known = [...this.mirrors].filter(([, mirror]) => mirror.parentID === parentID && sameSource(mirror.source, source))
    const matches = new Set(known.map(([sessionID]) => sessionID))
    let cursor: SessionListInput["cursor"]
    do {
      const page = await Effect.runPromise(this.ctx.session.list({ parentID: parentID as SessionID, cursor }))
      for (const session of page.data) {
        if (isAcpSubagentSession(session.id) && sameSource(session.metadata?.[SOURCE_METADATA], source)) matches.add(session.id)
      }
      cursor = page.cursor.next
    } while (cursor)
    // 兼容旧版只在父卡片里保存 sessionID 的记录。
    const messages = await Effect.runPromise(this.ctx.session.context({ sessionID: parentID as SessionID }))
    const launch = source.launches[source.index]
    const callID = ACP_NATIVE_TOOL_ID_PREFIX + source.callID
    for (const message of messages) {
      if (message.type !== "assistant") continue
      for (const part of message.content) {
        if (part.type !== "tool" || part.name !== "subagent" || !(part.id === callID || part.id.startsWith(callID + "_subagent_"))) continue
        const input = part.state.input
        if (typeof input === "string") continue
        if (input.prompt !== launch.prompt || input.agent !== launch.agent || typeof input.sessionID !== "string" || !isAcpSubagentSession(input.sessionID)) continue
        const child = await Effect.runPromise(this.ctx.session.get({ sessionID: input.sessionID as SessionID })).catch(() => undefined)
        const identity = readSource(child?.metadata?.[SOURCE_METADATA])
        if (child?.parentID === parentID && (!identity?.childID || identity.childID === source.childID)) matches.add(input.sessionID)
      }
    }
    return matches.size > 1 ? null : [...matches][0]
  }
}

function sourceRunID(source: SubagentSource): string {
  return `${source.parentID}:${source.callID}:${source.index}`
}

function sameSource(value: unknown, source: SubagentSource): boolean {
  if (!value || typeof value !== "object" || !("parentID" in value) || !("callID" in value) || !("launches" in value) || !("index" in value)) return false
  if (value.parentID !== source.parentID || value.callID !== source.callID || typeof value.index !== "number" || !Array.isArray(value.launches)) return false
  if ("childID" in value && value.childID && source.childID && value.childID !== source.childID) return false
  const launch: unknown = value.launches[value.index]
  const expected = source.launches[source.index]
  return Boolean(launch && typeof launch === "object" && "role" in launch && "prompt" in launch && launch.role === expected.role && launch.prompt === expected.prompt && (("agent" in launch ? launch.agent : undefined) ?? null) === (expected.agent ?? null))
}

function sourceIdentity(source: SubagentSource) {
  return { parentID: source.parentID, callID: source.callID, index: source.index, childID: source.childID ?? source.delivery?.childID ?? null, launches: source.launches.map((launch) => ({ role: launch.role, prompt: launch.prompt, agent: launch.agent ?? null, model: launch.model ?? null })) }
}

function readSource(value: unknown): SubagentSource | undefined {
  if (!value || typeof value !== "object" || !("parentID" in value) || !("callID" in value) || !("launches" in value) || !("index" in value)) return
  if (typeof value.parentID !== "string" || !isNativeSubagentParent(value.parentID) || typeof value.callID !== "string" || typeof value.index !== "number" || !Array.isArray(value.launches)) return
  const launches = subagentLaunches({ Subagents: value.launches.map((launch: unknown) => {
    if (!launch || typeof launch !== "object") return {}
    return { Role: "role" in launch ? launch.role : null, Prompt: "prompt" in launch ? launch.prompt : null, TypeName: "agent" in launch ? launch.agent : null, Model: "model" in launch ? launch.model : null }
  }) })
  if (!launches[value.index] || launches.length !== value.launches.length) return
  const childID = "childID" in value && typeof value.childID === "string" && isNativeSubagentParent(value.childID) ? value.childID : undefined
  return { parentID: value.parentID, callID: value.callID, index: value.index, launches, childID }
}

function completedRun(history: SessionHistory, runID: string): boolean {
  return history.some((message) => message.type === "assistant" && message.native?.acpTranscriptComplete === runID)
}

function replayHistory(history: SessionHistory, runID: string): SubagentReplay {
  const text = new Map<string, string>()
  const tools = new Set<string>()
  for (const message of history) {
    if (message.type !== "assistant") continue
    for (const part of message.content) {
      if (part.native?.acpTranscriptRun !== runID || typeof part.native.acpTranscriptPart !== "string") continue
      const id = part.native.acpTranscriptPart
      if (part.type === "text" || part.type === "reasoning") text.set(id, (text.get(id) ?? "") + part.text)
      if (part.type === "tool" && (part.state.status === "completed" || part.native.acpTranscriptToolFinal === true)) tools.add(part.id)
    }
  }
  return { text, tools }
}
