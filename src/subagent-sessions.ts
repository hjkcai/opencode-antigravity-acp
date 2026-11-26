import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Model, Provider, type Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"
import { ACP_PROVIDER_ID } from "./history-sanitizer.js"
import { subagentTranscriptStream, type SubagentSource } from "./subagent-transcript.js"

const MIRROR_ID_PREFIX = "ses_acp_child_"
const MAX_ROLE_CHARACTERS = 40
export const ACP_SUBAGENT_NOTICE_OPTION = "acpSubagentNotice"
type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]

interface Mirror {
  readonly parentID: string
  readonly source: SubagentSource
  readonly controller: AbortController
  readonly signal: AbortSignal
  started: boolean
}

export function isAcpSubagentSession(id: string): boolean {
  return id.startsWith(MIRROR_ID_PREFIX)
}

export function isAcpSubagentNotice(metadata: Record<string, unknown> | undefined): boolean {
  return metadata?.source === "subagent" && typeof metadata.childID === "string" && isAcpSubagentSession(metadata.childID)
}

export class SubagentSessions {
  private readonly mirrors = new Map<string, Mirror>()
  private disposed = false

  constructor(private readonly ctx: Plugin.Context, private readonly brain = join(homedir(), ".gemini", "antigravity-cli", "brain")) {}

  async create(parentID: string, source: SubagentSource, modelID: string, signal: AbortSignal): Promise<{ sessionID: string; description: string } | undefined> {
    if (this.disposed || signal.aborted) return
    const launch = source.launches[source.index]
    if (!launch) return
    const mirrorID = randomUUID()
    const sessionID = (MIRROR_ID_PREFIX + mirrorID) as SessionID
    // 旧版时间线按标题前缀找子会话。让同名角色也有唯一的导航目标。
    const role = Array.from(launch.role).slice(0, MAX_ROLE_CHARACTERS).join("")
    const description = `${role} · ${mirrorID.slice(0, 8)}`
    const controller = new AbortController()
    const mirror = { parentID, source, controller, signal: AbortSignal.any([controller.signal, signal]), started: false }
    this.mirrors.set(sessionID, mirror)
    try {
      await Effect.runPromise(this.ctx.session.create({
        id: sessionID,
        parentID: parentID as SessionID,
        title: description,
        model: { providerID: Provider.ID.make(ACP_PROVIDER_ID), id: Model.ID.make(modelID) },
      }))
      mirror.signal.throwIfAborted()
      // 走宿主正常的消息流，prompt 只用来写入镜像会话的首条消息。
      await Effect.runPromise(this.ctx.session.prompt({ sessionID, text: launch.prompt }))
      mirror.signal.throwIfAborted()
      return { sessionID, description }
    } catch {
      await this.discard(sessionID)
      return undefined
    }
  }

  stream(sessionID: string, signal?: AbortSignal): ReadableStream<LanguageModelV3StreamPart> | undefined {
    const mirror = this.mirrors.get(sessionID)
    if (!mirror || mirror.started) return
    mirror.started = true
    const signals = signal ? AbortSignal.any([mirror.signal, signal]) : mirror.signal
    return subagentTranscriptStream(this.brain, mirror.source, signals, () => this.mirrors.delete(sessionID))
  }

  async discard(sessionID: string): Promise<void> {
    this.stop(sessionID)
    await Effect.runPromise(this.ctx.session.remove({ sessionID: sessionID as SessionID })).catch(() => {})
  }

  stop(sessionID: string, descendants = false): void {
    for (const [id, mirror] of this.mirrors) {
      if (id !== sessionID && !(descendants && mirror.parentID === sessionID)) continue
      mirror.controller.abort()
      this.mirrors.delete(id)
    }
  }

  dispose(): void {
    this.disposed = true
    for (const mirror of this.mirrors.values()) mirror.controller.abort()
    this.mirrors.clear()
  }
}
