import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3Content, LanguageModelV3FinishReason, LanguageModelV3StreamPart, LanguageModelV3Usage, SharedV3ProviderMetadata } from "@ai-sdk/provider"
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { randomUUID } from "node:crypto"
import {
  AcpProcess,
  AgyNotFoundError,
  FALLBACK_MODELS,
  buildModelCatalog,
  discoverAcpModels,
  resolveAcpModelTarget,
  type AcpDiscoveredModel,
  type AcpContentBlock,
  type AcpElicitationRequestParams,
  type AcpElicitationResponse,
  type AcpPermissionOutcome,
  type AcpPermissionRequestParams,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
} from "./acp-client.js"
import {
  ACP_COMPACTION_ID_OPTION,
  ACP_NATIVE_TOOL_ID_PREFIX,
  ACP_PROVIDER_ID,
  API_ERROR_ABORT_PATTERN,
  buildTextOnlyHandoffPromptBlocks,
  buildThinAcpPromptBlocks,
  extractToolResultsFromPrompt,
  hasUnseenNonAcpAssistantHistory,
  isSyntheticRestartAfterError,
} from "./history-sanitizer.js"
import { McpRelayServer, type McpCallToolResult, type McpToolDescriptor } from "./mcp-relay.js"
import { ACP_MCP_CALL, isOpenCodeRelay, mergeToolUpdate, nativeEditInput, nativeToolDetails, nativeToolDiffs, nativeToolDisplay, nativeToolOutput, nativeToolResultText } from "./native-tool-display.js"
import { readAcpUserInputs, STEER_BOUNDARY_SOURCE, type AcpUserInput } from "./steering.js"
import { ACP_SUBAGENT_NOTICE_OPTION, ACP_SUBAGENT_RUN_OPTION, isAcpLocalNotice, isAcpSubagentSession, isTrackedNotice, SubagentSessions } from "./subagent-sessions.js"
import { BackgroundShells } from "./background-shells.js"
import { isNativeSubagentParent, subagentLaunches, subagentMessage } from "./subagent-transcript.js"
import {
  elicitationToQuestions,
  parseQuestionToolAnswers,
  type OpenCodeQuestion,
} from "./question-bridge.js"

/** OpenCode's built-in tool that asks the user questions. */
const OPENCODE_QUESTION_TOOL = "question"
const NEW_SESSION_TOOL = "New Session"
const ACP_TOOL_METADATA = { [ACP_PROVIDER_ID]: { acp: true } }
const NATIVE_TOOL_FINAL_STATUS = new Set(["completed", "failed", "error", "cancelled"])
const STEERING_INTERACTION_ERROR = /the running prompt is waiting for a permission or question answer/i

type InboxDelivery = "steer" | "queue"
type InboxInput = { delivery?: InboxDelivery; delivered: boolean; onSettled?: () => void }
type OpenCodeSessionID = Parameters<Plugin.Context["session"]["synthetic"]>[0]["sessionID"]

export type AcpMode = "auto" | "accept-edits" | "default" | "plan"

class PluginDisposedError extends Error {
  constructor() {
    super("Antigravity ACP plugin instance was disposed")
    this.name = "PluginDisposedError"
  }
}

/**
 * Thrown when an in-flight `ensureAcpSession` start is invalidated by a
 * concurrent `setCodeMode()` / `resetSession()` (mode flip or generation bump).
 * The stale proc is disposed without being installed; the caller retries once
 * with the current mode.
 */
class StaleAcpStartError extends Error {
  constructor() {
    super("ACP session start superseded by a mode change; retrying")
    this.name = "StaleAcpStartError"
  }
}

const NATIVE_SHADOWED_TOOLS = new Set([
  "read",
  "write",
  "edit",
  "multiedit",
  "apply_patch",
  "bash",
  "shell",
  "grep",
  "glob",
  "ls",
  "list",
  "todowrite",
  // agy's own ask_question is bridged to this tool, so don't offer it twice.
  OPENCODE_QUESTION_TOOL,
])
const ACP_USAGE_RECORDING_OPTION = "acpUsageRecording"
const ACP_USAGE_RECORDING_PREFIX = "antigravity-acp:usage:"

export interface SessionContextSnapshot {
  readonly systemText: string
  readonly agent: string
  readonly toolSignature: string
  readonly tools: Record<string, { readonly description: string; readonly input: any }>
  readonly mcpSafeToOriginal: Map<string, string>
  readonly mcpDescriptors: McpToolDescriptor[]
}

export interface SessionPublicState {
  readonly sessionID: string
  readonly mode: AcpMode
  readonly codeModeEnabled: boolean
  readonly starting: boolean
  readonly acpSessionId: string | null
  readonly connected: boolean
  readonly busy: boolean
  readonly modelCount: number
  readonly relayedToolCount: number
  readonly lastError: string | null
  readonly cooldownUntil: number | null
}

interface PendingMcpCall {
  readonly toolCallId: string
  readonly mcpName: string
  readonly openCodeToolName: string
  readonly args: unknown
  emittedToOpenCode: boolean
  resolved: boolean
  readonly resolve: (res: McpCallToolResult) => void
  abortCleanup?: () => void
  /** agy's own pending ask_question call, closed when the question is shown. */
  readonly nativeToolCallId?: string
}

interface UsageRecording {
  readonly key: string
  readonly sessionID: string
  readonly usage: LanguageModelV3Usage
  started: boolean
}

interface SteerBoundary {
  readonly controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>
  pending?: Promise<void>
}

interface ActiveTurn {
  controller?: ReadableStreamDefaultController<LanguageModelV3StreamPart>
  controllerCleanup?: () => void
  readonly bufferedParts: LanguageModelV3StreamPart[]
  openTextId?: string
  openReasoningId?: string
  partSeq: number
  readonly activeNativeTools: Map<string, AcpSessionUpdate>
  openShells?: Set<string>
  detachedShells?: Set<string>
  readonly ignoredNativeToolIds: Set<string>
  subagentCards?: Set<Promise<void>>
  subagentAbort?: AbortController
  readonly toolDisplay: "blocks" | "reasoning"
  readonly pendingMcpCalls: Map<string, PendingMcpCall>
  readonly dispatchedCallIds: Set<string>
  flushTimer?: ReturnType<typeof setTimeout>
  promptSettled: boolean
  abortedOnApiError?: boolean
  promptResult?: AcpPromptResult
  promptError?: Error
  promptRequest?: Promise<AcpPromptResult>
  supersededUsage?: LanguageModelV3Usage
  usageRecording?: { recording: UsageRecording; settled: Promise<void> }
  awaitingTakeover?: boolean
  steerBoundary?: SteerBoundary
  parkedForSteer?: boolean
  interrupted?: boolean
  readonly compactionID?: string
  readonly seenInputs?: Set<string>
}

interface BridgeSession {
  readonly sessionID: string
  readonly auxiliary?: true
  cwd: string
  mode: AcpMode
  codeModeEnabled: boolean
  acpSessionId?: string
  proc?: AcpProcess
  procStartedAt?: number
  lastModelId?: string
  hostModelID?: string
  lastModeApplied?: AcpMode
  lastError: string | null
  contextSnapshot?: SessionContextSnapshot
  activeTurn?: ActiveTurn
  startLock?: Promise<void>
  /** Bumped by resetSession to invalidate in-flight ensureAcpSession starts. */
  startGeneration: number
  /**
   * Settles when the latest resetSession cleanup (including runStorageRemove)
   * finishes. Joiners and stale-start retries await it before reading storage
   * or spawning, so a replacement session never resumes a half-torn-down id.
   */
  resetLock?: Promise<void>
  /**
   * Set when a fresh `agy acp` session is installed while the OpenCode thread
   * already has prior turns (e.g. resume failed during a background warm).
   * Consumed by the next real turn, which restores context via text handoff.
   */
  pendingFreshHandoff?: boolean
  pendingNewSessionID?: string
  compaction?: CompactionHandoff
  replaceStoredSession?: boolean
  startingCompactionRequest?: boolean
  /**
   * Settles when the latest `proc.prompt()` so a follow-up turn can wait for a
   * cancelled prompt to settle server-side before sending a new prompt on
   * the same live proc. Never rejects; cleared on settle.
   */
  settlingPrompt?: Promise<void>
  /** Foreground reservations held by live doStream turns (excluded from idle LRU). */
  foregroundCount?: number
  backgroundTasks?: Map<string, boolean>
  lastContextUsed?: number
  /**
   * Signature of the MCP tool set actually served to `acpSessionId` at
   * session/new time (`agy acp` fetches `tools/list` once and caches it).
   * Compared against the live snapshot in `ensureAcpSession` so a warmed
   * empty-list session (or a mid-session tool change) forces a fresh ACP
   * session instead of reusing a stale 0-tool id.
   */
  acpToolsSignature?: string
}

interface WarmSpare {
  proc: AcpProcess
  cwd: string
  holder: { owner?: BridgeSession }
}

const STORAGE_KEY_PREFIX = "antigravity-acp:session:"
type CompactionHandoff = { readonly id: string; readonly seeded: boolean }
type StoredAcpSession = { readonly acpSessionId: string; readonly compaction?: CompactionHandoff }
const COOLDOWN_STORAGE_KEY = "antigravity-acp:cooldown"
const MODEL_CATALOG_STORAGE_KEY = "antigravity-acp:model-catalog:v1"
const MODEL_CATALOG_TTL_MS = 6 * 60 * 60 * 1000

/**
 * Upper bound on idle pre-warmed sessions. Clicking across many sessions must
 * not accumulate unbounded `agy acp` children; the LRU victim is torn down via
 * resetSession (never a session with an active turn or an in-flight start).
 */
const MAX_IDLE_WARMED_SESSIONS = 2
const CLOSED_TAB_RECHECK_MS = 1000

export type QuotaBucket = "claude-gpt" | "gemini" | "other"

type CooldownBucket = QuotaBucket | "global"

const COOLDOWN_BUCKETS: readonly CooldownBucket[] = ["global", "claude-gpt", "gemini", "other"]

/**
 * Upper bound for waiting on a previously cancelled ACP prompt to settle
 * server-side before a follow-up turn sends a new prompt on the same live
 * proc. If it hangs, the proc is torn down so the replacement starts clean.
 */
const SETTLING_PROMPT_TIMEOUT_MS = 2000

/**
 * Maps a model ID to its upstream quota pool. Claude & GPT models share one
 * pool, Gemini & Orchestrator models share another, everything else is "other".
 */
export function quotaBucketForModel(modelID: string): QuotaBucket {
  const id = (modelID ?? "").toLowerCase()
  if (id.includes("claude") || id.includes("gpt")) return "claude-gpt"
  if (id.includes("gemini") || id.includes("orchestrator")) return "gemini"
  return "other"
}

/**
 * Fatal/auth-level errors trip the "global" cooldown (all models blocked).
 * Everything else reaching the breaker is pool quota exhaustion.
 */
function isGlobalBreakerError(message: string): boolean {
  return /\(code 403\)|PERMISSION_DENIED/i.test(message)
}

let sharedCatalog: readonly AcpDiscoveredModel[] | undefined
let sharedCatalogUpdatedAt = 0
let sharedDiscoveryPromise: Promise<readonly AcpDiscoveredModel[]> | undefined

export function resetSharedCatalogForTests(): void {
  sharedCatalog = undefined
  sharedCatalogUpdatedAt = 0
  sharedDiscoveryPromise = undefined
}

function isValidCatalog(raw: unknown): raw is readonly AcpDiscoveredModel[] {
  if (!Array.isArray(raw) || raw.length === 0) return false
  return raw.every(
    (item) =>
      item &&
      typeof item === "object" &&
      typeof (item as any).id === "string" &&
      typeof (item as any).name === "string" &&
      typeof (item as any).defaultAcpModelId === "string" &&
      Array.isArray((item as any).variants),
  )
}

function normalizeCatalog(models: readonly AcpDiscoveredModel[]): readonly AcpDiscoveredModel[] {
  return models.map((m) => ({
    ...m,
    family: m.family || m.id,
  }))
}

function catalogSignature(models: readonly AcpDiscoveredModel[]): string {
  return JSON.stringify(models.map((m) => [m.id, m.name, m.family, m.defaultAcpModelId, m.variants]))
}

function buildUsage(
  raw?: AcpPromptResult["usage"],
  activeContextUsed?: number,
): LanguageModelV3Usage {
  const r = raw as (NonNullable<AcpPromptResult["usage"]> & Record<string, unknown>) | undefined
  const asNum = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined
  const rawInput = asNum(r?.inputTokens) ?? asNum(r?.input_tokens)
  const rawOutput = asNum(r?.outputTokens) ?? asNum(r?.output_tokens)
  const rawTotal = asNum(r?.totalTokens) ?? asNum(r?.total_tokens)
  const rawCacheRead = asNum(r?.cachedReadTokens) ?? asNum(r?.cached_read_tokens)
  const rawCacheWrite = asNum(r?.cachedWriteTokens) ?? asNum(r?.cached_write_tokens)
  const reasoning = asNum(r?.thoughtTokens) ?? asNum(r?.thought_tokens)
  const derivedInputFromTotal =
    rawTotal !== undefined && rawOutput !== undefined
      ? Math.max(0, rawTotal - rawOutput)
      : undefined
  const fallbackContext =
    typeof activeContextUsed === "number" &&
    Number.isFinite(activeContextUsed) &&
    activeContextUsed > 0
      ? activeContextUsed
      : undefined
  const cache = (rawCacheRead ?? 0) + (rawCacheWrite ?? 0)
  // agy includes cache tokens in totalTokens, but reports inputTokens as
  // uncached input when the totals reconcile this way.
  const inputTotal = rawInput !== undefined && cache > 0 && derivedInputFromTotal === rawInput + cache
    ? derivedInputFromTotal
    : rawInput ?? derivedInputFromTotal ?? fallbackContext
  const cacheRead =
    rawCacheRead !== undefined && inputTotal !== undefined
      ? Math.min(rawCacheRead, inputTotal)
      : rawCacheRead
  const cacheWrite =
    rawCacheWrite !== undefined && inputTotal !== undefined
      ? Math.min(rawCacheWrite, Math.max(0, inputTotal - (cacheRead ?? 0)))
      : rawCacheWrite
  const outputTotal = rawOutput
  const noCache =
    inputTotal !== undefined
      ? Math.max(0, inputTotal - (cacheRead ?? 0) - (cacheWrite ?? 0))
      : undefined
  const text =
    outputTotal !== undefined ? Math.max(0, outputTotal - (reasoning ?? 0)) : undefined
  return {
    inputTokens: {
      total: inputTotal,
      noCache,
      cacheRead,
      cacheWrite,
    },
    outputTokens: {
      total: outputTotal,
      text,
      reasoning,
    },
  }
}

function addUsage(previous: LanguageModelV3Usage | undefined, usage: LanguageModelV3Usage): LanguageModelV3Usage {
  if (!previous) return usage
  const add = (a: number | undefined, b: number | undefined) =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0)
  return {
    inputTokens: {
      total: add(previous.inputTokens.total, usage.inputTokens.total),
      noCache: add(previous.inputTokens.noCache, usage.inputTokens.noCache),
      cacheRead: add(previous.inputTokens.cacheRead, usage.inputTokens.cacheRead),
      cacheWrite: add(previous.inputTokens.cacheWrite, usage.inputTokens.cacheWrite),
    },
    outputTokens: {
      total: add(previous.outputTokens.total, usage.outputTokens.total),
      text: add(previous.outputTokens.text, usage.outputTokens.text),
      reasoning: add(previous.outputTokens.reasoning, usage.outputTokens.reasoning),
    },
  }
}

function splitContextUsage(usage: LanguageModelV3Usage, contextUsed: number | undefined) {
  const total = usageTotal(usage)
  if (!contextUsed || contextUsed >= total) return

  // agy 只提供上下文总量。先将重复读取的缓存计入累计用量，保留各类 token 的合计。
  let remaining = total - contextUsed
  const take = (value: number | undefined) => {
    if (value === undefined) return [undefined, undefined] as const
    const earlier = Math.min(value, remaining)
    remaining -= earlier
    return [value - earlier, earlier] as const
  }
  const [cacheRead, earlierCacheRead] = take(usage.inputTokens.cacheRead)
  const [cacheWrite, earlierCacheWrite] = take(usage.inputTokens.cacheWrite)
  const [noCache, earlierNoCache] = take(usage.inputTokens.noCache)
  const [text, earlierText] = take(usage.outputTokens.text)
  const [reasoning, earlierReasoning] = take(usage.outputTokens.reasoning)

  return {
    context: {
      inputTokens: { total: (noCache ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0), noCache, cacheRead, cacheWrite },
      outputTokens: { total: (text ?? 0) + (reasoning ?? 0), text, reasoning },
    },
    earlier: {
      inputTokens: {
        total: (earlierNoCache ?? 0) + (earlierCacheRead ?? 0) + (earlierCacheWrite ?? 0),
        noCache: earlierNoCache, cacheRead: earlierCacheRead, cacheWrite: earlierCacheWrite,
      },
      outputTokens: { total: (earlierText ?? 0) + (earlierReasoning ?? 0), text: earlierText, reasoning: earlierReasoning },
    },
  }
}

function usageTotal({ inputTokens, outputTokens }: LanguageModelV3Usage): number {
  return (inputTokens.noCache ?? 0) + (inputTokens.cacheRead ?? 0) + (inputTokens.cacheWrite ?? 0) + (outputTokens.text ?? 0) + (outputTokens.reasoning ?? 0)
}

function sanitizeMcpToolName(name: string, used: Set<string>): string {
  let base = name.replace(/[^a-zA-Z0-9_-]/g, "_")
  if (!base) base = "tool"
  let candidate = base
  let n = 2
  while (used.has(candidate)) {
    candidate = `${base}_${n++}`
  }
  used.add(candidate)
  return candidate
}

function enrichMcpToolDescription(toolName: string, rawDescription: string): string {
  const base = rawDescription.trim() || `OpenCode tool: ${toolName}`
  if (toolName === "subagent") {
    return `${base}\n\nOpenCode agents include "explore" (read-only search/review), "general", "build", and "plan". Optional \`model\` uses "<provider>/<modelID>" (run \`opencode models\` only if you need to look up an exact model ID).`
  }
  if (toolName === "execute") {
    return `${base}\n\nOpenCode Code Mode JavaScript runtime: call \`await tools.<namespace>.<tool>(...)\` or \`await search({ query })\` to inspect hidden MCP and workspace tool namespaces.`
  }
  return base
}

function buildDescriptors(
  tools: Record<string, { readonly description: string; readonly input: any }>,
  includeNativeShadowed: boolean,
): { mcpDescriptors: McpToolDescriptor[]; mcpSafeToOriginal: Map<string, string> } {
  const used = new Set<string>()
  const mcpSafeToOriginal = new Map<string, string>()
  const mcpDescriptors: McpToolDescriptor[] = []

  for (const [toolName, info] of Object.entries(tools)) {
    if (toolName === ACP_PROVIDER_ID) continue
    if (!includeNativeShadowed && NATIVE_SHADOWED_TOOLS.has(toolName)) continue
    const safeName = sanitizeMcpToolName(toolName, used)
    mcpSafeToOriginal.set(safeName, toolName)
    mcpDescriptors.push({
      name: safeName,
      description: enrichMcpToolDescription(toolName, info.description || ""),
      inputSchema: info.input,
    })
  }
  return { mcpDescriptors, mcpSafeToOriginal }
}

/**
 * Signature of the MCP tool set that `agy acp` actually sees for a session
 * (`tools/list` is fetched when a worker loads a session and then cached).
 * Pure ACP is a constant; Code Mode fingerprints the live snapshot so a
 * warmed empty-list session or a mid-session tool change is detectable.
 */
function acpToolsSignatureFor(s: BridgeSession): string {
  if (!s.codeModeEnabled) return "pure"
  const snap = s.contextSnapshot
  if (!snap) return "code:__missing__"
  return `code:${snap.toolSignature}`
}

export class SessionBridgeManager {
  private readonly usageRecordings = new Map<string, UsageRecording>()
  private readonly subagents: SubagentSessions
  readonly mcpRelay: McpRelayServer
  private sessions = new Map<string, BridgeSession>()
  private readonly inboxInputs = new Map<string, Map<string, InboxInput>>()
  private readonly tabWindows = new Map<string, Set<string>>()
  private readonly closedTabTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private catalog: readonly AcpDiscoveredModel[] = FALLBACK_MODELS
  private onStateChanged?: (sessionID: string) => void
  private onCatalogChanged?: () => void
  private discoverModelsFn: (cwd: string) => Promise<readonly AcpDiscoveredModel[]>
  private createProcFn: (options: AcpProcessOptions) => AcpProcess
  private cooldownsByBucket = new Map<CooldownBucket, { until: number; reason: string }>()
  private cooldownLoadPromise?: Promise<void> | null
  private disposed = false
  private readonly backgroundShells: BackgroundShells
  private activeProcs = new Set<AcpProcess>()
  private intentionallyDisposed = new WeakSet<AcpProcess>()
  private warmSpare?: WarmSpare
  private warmSpareLock?: Promise<void>
  /**
   * OpenCode session IDs whose proc was installed by a background warm and
   * which have not run a real turn yet (LRU order, oldest first). Bounded by
   * MAX_IDLE_WARMED_SESSIONS so clicking across sessions can't accumulate
   * unbounded idle `agy acp` children.
   */
  private warmedIdleSessions: string[] = []

  constructor(
    private readonly ctx: Plugin.Context,
    private readonly defaultCwd: string,
    onStateChanged?: (sessionID: string) => void,
    options?: {
      readonly onCatalogChanged?: () => void
      readonly discoverModels?: (cwd: string) => Promise<readonly AcpDiscoveredModel[]>
      /** Injectable proc factory for tests; defaults to real `AcpProcess`. */
      readonly createProc?: (options: AcpProcessOptions) => AcpProcess
      readonly subagentBrain?: string
    },
  ) {
    this.onStateChanged = onStateChanged
    this.subagents = new SubagentSessions(ctx, options?.subagentBrain)
    this.backgroundShells = new BackgroundShells(ctx, options?.subagentBrain)
    this.onCatalogChanged = options?.onCatalogChanged
    this.discoverModelsFn = options?.discoverModels ?? ((cwd) => discoverAcpModels(cwd))
    this.createProcFn = options?.createProc ?? ((opts) => new AcpProcess(opts))
    if (sharedCatalog && sharedCatalog.length > 0) {
      this.catalog = sharedCatalog
    }
    this.mcpRelay = new McpRelayServer({
      getTools: (sessionID) => {
        const s = this.sessions.get(sessionID)
        return s?.contextSnapshot?.mcpDescriptors ?? []
      },
      callTool: (sessionID, toolName, args, signal) =>
        this.handleIncomingMcpCall(sessionID, toolName, args, signal),
    })
  }

  async start(): Promise<void> {
    // Lazy: only start the loopback relay when at least one session has
    // Code Mode enabled. Pure ACP opt-out sessions never need it.
    for (const s of this.sessions.values()) {
      if (s.codeModeEnabled) {
        await this.mcpRelay.start()
        return
      }
    }
  }

  getModels(): readonly AcpDiscoveredModel[] {
    return this.catalog
  }

  async loadCachedModels(): Promise<{ readonly stale: boolean; readonly changed: boolean }> {
    if (sharedCatalog && sharedCatalog.length > 0) {
      const prevSig = catalogSignature(this.catalog)
      this.catalog = sharedCatalog
      return {
        stale: Date.now() - sharedCatalogUpdatedAt > MODEL_CATALOG_TTL_MS,
        changed: prevSig !== catalogSignature(sharedCatalog),
      }
    }

    try {
      const raw = (await Effect.runPromise(
        this.ctx.storage.get(MODEL_CATALOG_STORAGE_KEY),
      )) as { readonly updatedAt?: unknown; readonly models?: unknown } | undefined
      if (raw && typeof raw === "object" && isValidCatalog(raw.models)) {
        const normalized = normalizeCatalog(raw.models)
        const updatedAt = typeof raw.updatedAt === "number" ? raw.updatedAt : 0
        const prevSig = catalogSignature(this.catalog)
        sharedCatalog = normalized
        sharedCatalogUpdatedAt = updatedAt
        this.catalog = normalized
        return {
          stale: Date.now() - updatedAt > MODEL_CATALOG_TTL_MS,
          changed: prevSig !== catalogSignature(normalized),
        }
      }
    } catch {}

    return { stale: true, changed: false }
  }

  private async persistCatalog(
    models: readonly AcpDiscoveredModel[],
    updatedAt: number,
  ): Promise<void> {
    try {
      await Effect.runPromise(
        this.ctx.storage.set(MODEL_CATALOG_STORAGE_KEY, {
          version: 1,
          updatedAt,
          models: models as unknown as any,
        }),
      )
    } catch {}
  }

  async refreshModels(options?: {
    readonly force?: boolean
  }): Promise<{ readonly models: readonly AcpDiscoveredModel[]; readonly changed: boolean }> {
    if (
      !options?.force &&
      sharedCatalog &&
      sharedCatalog.length > 0 &&
      Date.now() - sharedCatalogUpdatedAt <= MODEL_CATALOG_TTL_MS
    ) {
      const changed = catalogSignature(this.catalog) !== catalogSignature(sharedCatalog)
      this.catalog = sharedCatalog
      return { models: this.catalog, changed }
    }

    if (!sharedDiscoveryPromise) {
      sharedDiscoveryPromise = (async () => {
        const discovered = await this.discoverModelsFn(this.defaultCwd)
        const normalized = normalizeCatalog(discovered)
        if (normalized.length > 0) {
          const updatedAt = Date.now()
          sharedCatalog = normalized
          sharedCatalogUpdatedAt = updatedAt
          await this.persistCatalog(normalized, updatedAt)
        }
        return normalized
      })().finally(() => {
        sharedDiscoveryPromise = undefined
      })
    }

    const normalized = await sharedDiscoveryPromise
    if (normalized.length === 0) {
      return { models: this.catalog, changed: false }
    }

    const prevSig = catalogSignature(this.catalog)
    this.catalog = normalized
    const changed = prevSig !== catalogSignature(normalized)
    return { models: normalized, changed }
  }

  async refreshModelsInBackground(): Promise<boolean> {
    try {
      const { changed } = await this.refreshModels({ force: false })
      if (!this.disposed && changed) {
        this.onCatalogChanged?.()
      }
      return changed
    } catch {
      return false
    }
  }

  hasSession(sessionID: string): boolean {
    return this.sessions.has(sessionID)
  }

  /**
   * Loads persisted per-bucket cooldowns once and shares the in-flight read:
   * concurrent callers await the same promise, so nobody proceeds on a
   * half-hydrated map and the storage read happens exactly once.
   */
  private loadPersistedCooldown(): Promise<void> {
    if (!this.cooldownLoadPromise) {
      this.cooldownLoadPromise = (async () => {
        const read = async (key: string): Promise<unknown> => {
          try {
            return await Effect.runPromise(this.ctx.storage.get(key))
          } catch {
            return undefined
          }
        }
        const applyRecord = (bucket: CooldownBucket, val: unknown) => {
          if (val && typeof val === "object") {
            const { until, reason } = val as { readonly until?: unknown; readonly reason?: unknown }
            if (typeof until === "number" && until > Date.now()) {
              const cur = this.cooldownsByBucket.get(bucket)
              if (!cur || until > cur.until) {
                this.cooldownsByBucket.set(bucket, {
                  until,
                  reason: typeof reason === "string" ? reason : "upstream error",
                })
              }
            }
          }
        }
        // Legacy single-key shape (pre-bucket) migrates into the global bucket.
        applyRecord("global", await read(COOLDOWN_STORAGE_KEY))
        for (const bucket of COOLDOWN_BUCKETS) {
          applyRecord(bucket, await read(`${COOLDOWN_STORAGE_KEY}:${bucket}`))
        }
      })()
    }
    return this.cooldownLoadPromise
  }

  private persistCooldownForBucket(bucket: CooldownBucket, until: number, reason: string): void {
    try {
      Effect.runFork(
        this.ctx.storage
          .set(`${COOLDOWN_STORAGE_KEY}:${bucket}`, { until, reason })
          .pipe(Effect.catch(() => Effect.void)),
      )
    } catch {}
  }

  private tripCircuitBreaker(
    reason: string,
    bucket: CooldownBucket = "global",
  ): { until: number; reason: string } {
    const until = Date.now() + 60_000
    const trimmed = reason.trim().slice(0, 180)
    this.cooldownsByBucket.set(bucket, { until, reason: trimmed })
    this.persistCooldownForBucket(bucket, until, trimmed)
    return { until, reason: trimmed }
  }

  /** Effective cooldown for a model: the global breaker wins, else its quota pool. */
  private cooldownForModel(modelID: string): { until: number; reason: string } | undefined {
    const now = Date.now()
    const g = this.cooldownsByBucket.get("global")
    if (g && g.until > now) return g
    const b = this.cooldownsByBucket.get(quotaBucketForModel(modelID))
    if (b && b.until > now) return b
    return undefined
  }

  private activeCooldownForSession(s: BridgeSession | undefined): { until: number; reason: string } | undefined {
    const now = Date.now()
    const g = this.cooldownsByBucket.get("global")
    if (g && g.until > now) return g
    const bucket = s?.lastModelId ? quotaBucketForModel(s.lastModelId) : undefined
    if (bucket) {
      const b = this.cooldownsByBucket.get(bucket)
      if (b && b.until > now) return b
    }
    return undefined
  }

  private getOrCreateSession(sessionID: string): BridgeSession {
    let s = this.sessions.get(sessionID)
    if (!s) {
      s = {
        sessionID,
        cwd: this.defaultCwd,
        mode: "auto",
        codeModeEnabled: true,
        lastError: null,
        startGeneration: 0,
      }
      this.sessions.set(sessionID, s)
    }
    return s
  }

  prepareUsageRecording(sessionID: string, providerID: string, prompt: string, options: Record<string, unknown>): boolean {
    if (!prompt.startsWith(ACP_USAGE_RECORDING_PREFIX)) return false
    if (providerID !== ACP_PROVIDER_ID || this.usageRecordings.get(prompt)?.sessionID !== sessionID) {
      throw new Error("ACP usage recording is no longer active.")
    }
    options[ACP_USAGE_RECORDING_OPTION] = prompt
    return true
  }

  updateContextSnapshot(
    sessionID: string,
    input: {
      readonly systemText: string
      readonly agent: string
      readonly tools: Record<string, { readonly description: string; readonly input: any }>
    },
  ): void {
    const s = this.getOrCreateSession(sessionID)
    // Fingerprint keys AND descriptions AND schemas: a same-keyed tool whose
    // description or input schema changed must rebuild the descriptors.
    const toolSignature = Object.entries(input.tools)
      .map(([name, info]) => {
        let schema: string
        try {
          const stringified = JSON.stringify(info.input ?? null)
          schema = typeof stringified === "string" ? stringified : String(typeof info.input)
        } catch {
          schema = String(typeof info.input)
        }
        return `${name}\0${info.description ?? ""}\0${schema}`
      })
      .sort()
      .join("\0")
    const prev = s.contextSnapshot
    if (
      prev &&
      prev.systemText === input.systemText &&
      prev.agent === input.agent &&
      prev.toolSignature === toolSignature
    ) {
      return
    }
    const { mcpDescriptors, mcpSafeToOriginal } = s.codeModeEnabled
      ? buildDescriptors(input.tools, false)
      : { mcpDescriptors: [], mcpSafeToOriginal: new Map<string, string>() }
    s.contextSnapshot = {
      systemText: input.systemText,
      agent: input.agent,
      toolSignature,
      tools: input.tools,
      mcpDescriptors,
      mcpSafeToOriginal,
    }
  }

  isCircuitOpen(): boolean {
    const now = Date.now()
    for (const rec of this.cooldownsByBucket.values()) {
      if (rec.until > now) return true
    }
    return false
  }

  /**
   * Pre-warm `agy acp` in the background so the first real turn doesn't pay
   * a cold spawn. With a real session ID the session's own `ensureAcpSession`
   * runs (deduplicated via `s.startLock`); with an empty ID (unsaved new tab)
   * a spare initialized + authenticated proc is parked for the first real
   * `ses_...` session to claim. Never throws — the foreground turn surfaces
   * and retries any failure itself.
   *
   * Note: a warm may create the ACP session before `contextSnapshot` exists,
   * so `agy acp` caches an empty `tools/list`. The first real turn detects
   * the signature mismatch in `ensureAcpSession` and refreshes the session
   * by resuming the same conversation with the correct tools.
   */
  async warmSession(sessionID?: string): Promise<SessionPublicState> {
    if (sessionID && isAcpSubagentSession(sessionID)) return this.getState(sessionID)
    if (this.disposed) return this.getState(sessionID ?? "")
    try {
      await this.loadPersistedCooldown()
    } catch {}
    if (this.isCircuitOpen()) return this.getState(sessionID ?? "")
    if (sessionID && sessionID.length > 0) {
      const s = this.getOrCreateSession(sessionID)
      if (!s.proc && !s.startLock) {
        // Pre-warm in the background; a real turn joins via startLock or reuses the install.
        // No retry on stale: if a reset invalidates this warm, it stays torn
        // down (the foreground turn re-warms on demand) instead of eagerly
        // reinstalling behind the reset. markFreshHandoff arms the text-handoff
        // restore in case resume fails and the fresh session owns no history.
        void this.ensureAcpSession(s, { retryOnStale: false, markFreshHandoff: true })
          .then(() => this.trackWarmedIdle(sessionID))
          .catch(() => {})
      }
      return this.getState(sessionID)
    }
    void this.ensureWarmSpare().catch(() => {})
    return this.getState("")
  }

  private ensureWarmSpare(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    const existing = this.warmSpare
    if (existing && !existing.proc.isClosed) return Promise.resolve()
    if (existing) this.warmSpare = undefined
    if (this.warmSpareLock) return this.warmSpareLock
    const p = (async () => {
      const holder: { owner?: BridgeSession } = {}
      const proc = this.createProcFn({
        cwd: this.defaultCwd,
        dangerouslySkipPermissions: false,
        onUpdate: (_sid, update) => {
          if (holder.owner) this.handleAcpUpdate(holder.owner, update)
        },
        onPermissionRequest: (params) =>
          holder.owner
            ? this.handlePermissionRequest(holder.owner, params)
            : Promise.resolve({ outcome: "cancelled" as const }),
        onElicitation: (params) =>
          holder.owner
            ? this.handleElicitation(holder.owner, params)
            : Promise.resolve({ action: "decline" as const }),
        onInteractionSettled: () => {
          const owner = holder.owner
          if (owner?.proc === proc) this.parkForSteering(owner)
        },
        onExit: (code, signal, tail) => {
          this.activeProcs.delete(proc)
          const owner = holder.owner
          if (owner && owner.proc === proc) {
            // Claimed and installed: standard session cleanup. Otherwise the
            // spare was superseded before install — just drop the slot.
            this.handleProcExit(owner, proc, code, signal, tail)
          } else if (this.warmSpare?.proc === proc) {
            this.warmSpare = undefined
          }
        },
      })
      this.activeProcs.add(proc)
      try {
        await proc.initialize()
        if (this.disposed) throw new PluginDisposedError()
        try {
          await proc.authenticate()
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (!/already (authenticated|logged in|signed in)/i.test(msg)) throw err
        }
        if (this.disposed) throw new PluginDisposedError()
        if (proc.isClosed) throw new Error("warmed agy acp closed before use")
        this.warmSpare = { proc, cwd: this.defaultCwd, holder }
      } catch {
        this.activeProcs.delete(proc)
        try {
          await proc.dispose()
        } catch {}
        if (this.warmSpare?.proc === proc) this.warmSpare = undefined
      }
    })()
    this.warmSpareLock = p.finally(() => {
      this.warmSpareLock = undefined
    })
    return this.warmSpareLock
  }

  private async trackWarmedIdle(sessionID: string): Promise<void> {
    if (this.disposed) return
    const s = this.sessions.get(sessionID)
    // Only genuinely idle warmed sessions count: an in-flight start, a live
    // turn, a foreground reservation, a dead proc, or a torn-down session
    // means there's nothing to bound.
    if (!s || (s.foregroundCount ?? 0) > 0 || !s.proc || s.proc.isClosed || s.activeTurn || s.startLock || !s.acpSessionId) return
    this.untrackWarmedIdle(sessionID)
    this.warmedIdleSessions.push(sessionID)
    while (this.warmedIdleSessions.length > MAX_IDLE_WARMED_SESSIONS) {
      const victimID = this.warmedIdleSessions.find((id) => {
        const v = this.sessions.get(id)
        return (
          !!v &&
          !v.activeTurn &&
          !v.startLock &&
          !v.resetLock &&
          !(v.foregroundCount && v.foregroundCount > 0) &&
          v.proc &&
          !v.proc.isClosed
        )
      })
      if (!victimID) break
      // Re-verify immediately before teardown so a turn that just started is
      // never interrupted by eviction.
      const victim = this.sessions.get(victimID)
      if (!victim || victim.activeTurn || victim.startLock || victim.resetLock || (victim.foregroundCount && victim.foregroundCount > 0)) break
      await this.disposeSessionProcess(victim)
    }
  }

  private untrackWarmedIdle(sessionID: string): void {
    const idx = this.warmedIdleSessions.indexOf(sessionID)
    if (idx !== -1) this.warmedIdleSessions.splice(idx, 1)
  }

  setTabOpen(sessionID: string, windowID: string, open: boolean): void {
    if (this.disposed || isAcpSubagentSession(sessionID)) return
    const windows = this.tabWindows.get(sessionID) ?? new Set<string>()
    if (open) {
      windows.add(windowID)
      this.tabWindows.set(sessionID, windows)
      this.cancelClosedTabReclaim(sessionID)
      return
    }
    if (!windows.delete(windowID) || windows.size > 0) return
    this.tabWindows.delete(sessionID)
    this.scheduleClosedTabReclaim(sessionID)
  }

  private cancelClosedTabReclaim(sessionID: string): void {
    clearTimeout(this.closedTabTimers.get(sessionID))
    this.closedTabTimers.delete(sessionID)
  }

  private scheduleClosedTabReclaim(sessionID: string): void {
    const timer = setTimeout(() => void this.reclaimClosedTab(sessionID, timer), CLOSED_TAB_RECHECK_MS)
    timer.unref?.()
    this.closedTabTimers.set(sessionID, timer)
  }

  private async reclaimClosedTab(sessionID: string, timer: ReturnType<typeof setTimeout>): Promise<void> {
    const session = this.sessions.get(sessionID)
    const stillClosed = () => !this.disposed && !this.tabWindows.has(sessionID) && this.closedTabTimers.get(sessionID) === timer
    if (!stillClosed()) return
    const busy = () => session && (
      session.activeTurn || session.startLock || session.resetLock || session.settlingPrompt ||
      session.foregroundCount || session.proc?.awaitingInteraction || this.subagents.hasActiveChildren(sessionID)
    )
    const proc = session?.proc
    const acpSessionID = session?.acpSessionId
    if (session && proc && acpSessionID && !busy()) {
      const updates = await this.subagents.backgroundTaskUpdates(acpSessionID, session.procStartedAt ?? 0).catch(() => undefined)
      if (!stillClosed()) return
      if (session.proc === proc && session.acpSessionId === acpSessionID) {
        for (const [taskID, running] of updates ?? []) {
          const tasks = session.backgroundTasks ??= new Map()
          if (!running || !tasks.has(taskID)) tasks.set(taskID, running)
        }
      }
    }
    this.closedTabTimers.delete(sessionID)
    if (!session) return
    const hasBackgroundTasks = session.backgroundTasks && Array.from(session.backgroundTasks.values()).includes(true)
    if (busy() || (session.proc && (session.proc !== proc || session.acpSessionId !== acpSessionID || hasBackgroundTasks))) {
      this.scheduleClosedTabReclaim(sessionID)
      return
    }
    await this.disposeSessionProcess(session)
  }

  private async disposeSessionProcess(session: BridgeSession): Promise<void> {
    this.backgroundShells.stop(session.sessionID)
    this.untrackWarmedIdle(session.sessionID)
    const proc = session.proc
    if (!proc) return
    // Keep the conversation ID and serialize a later resume behind process exit.
    this.intentionallyDisposed.add(proc)
    session.proc = undefined
    session.procStartedAt = undefined
    session.lastModeApplied = undefined
    session.lastModelId = undefined
    session.backgroundTasks = undefined
    if (session.pendingFreshHandoff) {
      // The replacement has no history yet. Let the next start retry the persisted ID.
      session.acpSessionId = undefined
      session.pendingFreshHandoff = undefined
    }
    const disposed = proc.dispose().catch(() => {})
    session.resetLock = disposed
    await disposed
    this.activeProcs.delete(proc)
    if (session.resetLock === disposed) session.resetLock = undefined
    this.notifyChanged(session.sessionID)
  }

  getState(sessionID: string): SessionPublicState {
    const s = this.sessions.get(sessionID)
    return {
      sessionID,
      mode: s?.mode ?? "auto",
      codeModeEnabled: s?.codeModeEnabled ?? true,
      starting: Boolean(s?.startLock),
      acpSessionId: s?.acpSessionId ?? null,
      connected: Boolean(s?.proc && !s.proc.isClosed && s.acpSessionId),
      busy: Boolean(s?.activeTurn),
      modelCount: this.catalog.length,
      relayedToolCount: s?.contextSnapshot?.mcpDescriptors.length ?? 0,
      lastError: s?.lastError ?? null,
      cooldownUntil: this.activeCooldownForSession(s)?.until ?? null,
    }
  }

  async setMode(sessionID: string, mode: AcpMode): Promise<SessionPublicState> {
    const s = this.getOrCreateSession(sessionID)
    s.mode = mode
    if (s.proc && !s.proc.isClosed && s.acpSessionId) {
      try {
        await s.proc.setMode(s.acpSessionId, mode)
        s.lastModeApplied = mode
      } catch (err) {
        s.lastError = err instanceof Error ? err.message : String(err)
      }
    }
    this.notifyChanged(sessionID)
    return this.getState(sessionID)
  }

  async setCodeMode(sessionID: string, codeModeEnabled: boolean): Promise<SessionPublicState> {
    const s = this.getOrCreateSession(sessionID)
    s.codeModeEnabled = codeModeEnabled
    if (s.contextSnapshot) {
      const { mcpDescriptors, mcpSafeToOriginal } = codeModeEnabled
        ? buildDescriptors(s.contextSnapshot.tools, false)
        : { mcpDescriptors: [], mcpSafeToOriginal: new Map<string, string>() }
      s.contextSnapshot = {
        ...s.contextSnapshot,
        mcpDescriptors,
        mcpSafeToOriginal,
      }
    }
    // Reset ACP session so agy re-fetches MCP tools/list cleanly on next turn
    await this.resetSession(sessionID)
    return this.getState(sessionID)
  }

  async resetSession(sessionID: string): Promise<SessionPublicState> {
    this.backgroundShells.stop(sessionID)
    this.cancelClosedTabReclaim(sessionID)
    const stoppingSubagents = this.subagents.stop(sessionID, true)
    const s = this.sessions.get(sessionID)
    if (s) {
      // Publish a completion barrier BEFORE doing anything async: joiners in
      // ensureAcpSession (and its stale-start retry) await this lock, so a
      // replacement session never reads storage or spawns until our cleanup —
      // including runStorageRemove below — has fully finished.
      let releaseReset!: () => void
      const resetGate = new Promise<void>((r) => {
        releaseReset = r
      })
      const prevReset = s.resetLock
      s.resetLock = resetGate
      // A torn-down session is idle-warmed no longer; drop it so stale
      // entries can't inflate the cap or get evicted later.
      this.untrackWarmedIdle(sessionID)
      try {
        if (prevReset) {
          try {
            await prevReset
          } catch {}
        }
        // Invalidate any in-flight ensureAcpSession start, then wait for it to
        // settle so it cannot install a stale proc after we clean up.
        // Note: a foreground turn already awaiting ensureAcpSession transparently
        // retries after this reset and installs with the current mode (seamless
        // setCodeMode handoff) — that post-reset install is by design. Background
        // warms never retry, so a user reset during a pure warm stays torn down.
        s.startGeneration++
        const inFlight = s.startLock
        if (inFlight) {
          try {
            await inFlight
          } catch {}
        }
        await this.handleInterrupt(sessionID, "Session reset by user")
        if (s.proc) {
          const proc = s.proc
          const acpSid = s.acpSessionId
          this.intentionallyDisposed.add(proc)
          s.proc = undefined
          s.acpSessionId = undefined
          if (acpSid) await proc.closeSession(acpSid)
          await proc.dispose()
          this.activeProcs.delete(proc)
        }
        s.acpSessionId = undefined
        s.pendingNewSessionID = undefined
        s.compaction = undefined
        s.replaceStoredSession = undefined
        s.acpToolsSignature = undefined
        s.lastModelId = undefined
        s.lastModeApplied = undefined
        s.lastError = null
        s.pendingFreshHandoff = undefined
        s.settlingPrompt = undefined
        s.lastContextUsed = undefined
        s.backgroundTasks = undefined
        this.untrackWarmedIdle(sessionID)
        await this.runStorageRemove(sessionID)
        await stoppingSubagents
      } finally {
        if (s.resetLock === resetGate) s.resetLock = undefined
        releaseReset()
      }
    }
    await stoppingSubagents
    this.notifyChanged(sessionID)
    return this.getState(sessionID)
  }

  async deleteSession(sessionID: string): Promise<void> {
    this.backgroundShells.stop(sessionID)
    this.tabWindows.delete(sessionID)
    this.cancelClosedTabReclaim(sessionID)
    await this.subagents.stop(sessionID, true)
    this.inboxInputs.delete(sessionID)
    if (!this.sessions.has(sessionID)) return
    await this.resetSession(sessionID)
    const s = this.sessions.get(sessionID)
    if (s && !s.activeTurn && !s.startLock) {
      this.sessions.delete(sessionID)
    }
    this.notifyChanged(sessionID)
  }

  /**
   * Soft reset for model-switch handoffs: closes the old ACP session
   * server-side but KEEPS the live `agy` proc (no respawn, no re-auth).
   * The next turn creates a fresh ACP session on the same proc with the
   * current tools and restores history via the plain-text handoff.
   * Full `resetSession` (proc dispose) remains for user resets, mode flips,
   * and error recovery.
   */
  async softResetForHandoff(sessionID: string, compactionID?: string): Promise<SessionPublicState> {
    const s = this.sessions.get(sessionID)
    if (s) {
      let releaseReset!: () => void
      const resetGate = new Promise<void>((r) => {
        releaseReset = r
      })
      const prevReset = s.resetLock
      s.resetLock = resetGate
      this.untrackWarmedIdle(sessionID)
      try {
        if (prevReset) {
          try {
            await prevReset
          } catch {}
        }
        s.startGeneration++
        const inFlight = s.startLock
        if (inFlight) {
          try {
            await inFlight
          } catch {}
        }
        await this.handleInterrupt(sessionID, "Session reset for handoff")
        this.backgroundShells.stop(sessionID)
        s.backgroundTasks = undefined
        const settling = s.settlingPrompt
        if (settling) {
          let settleTimer: ReturnType<typeof setTimeout> | undefined
          const hung = await Promise.race([
            settling.then(
              () => false,
              () => false,
            ),
            new Promise<true>((resolve) => {
              settleTimer = setTimeout(() => resolve(true), SETTLING_PROMPT_TIMEOUT_MS)
            }),
          ])
          if (settleTimer) clearTimeout(settleTimer)
          if (hung) {
            const wedged = s.proc
            if (wedged && !wedged.isClosed) {
              this.intentionallyDisposed.add(wedged)
              this.activeProcs.delete(wedged)
              try {
                await wedged.dispose()
              } catch {}
            } else if (wedged) {
              this.activeProcs.delete(wedged)
            }
            s.proc = undefined
            s.acpSessionId = undefined
            if (s.settlingPrompt === settling) s.settlingPrompt = undefined
          }
        }
        if (s.proc && !s.proc.isClosed && s.acpSessionId) {
          try {
            await s.proc.closeSession(s.acpSessionId)
          } catch {}
        }
        s.acpSessionId = undefined
        s.pendingNewSessionID = undefined
        s.compaction = compactionID ? { id: compactionID, seeded: false } : undefined
        // A failed storage deletion must not send the compacted context to the old conversation.
        s.replaceStoredSession = compactionID !== undefined
        s.acpToolsSignature = undefined
        s.lastModelId = undefined
        s.lastModeApplied = undefined
        s.lastError = null
        s.pendingFreshHandoff = undefined
        s.settlingPrompt = undefined
        s.lastContextUsed = undefined
        this.untrackWarmedIdle(sessionID)
        await this.runStorageRemove(sessionID)
      } finally {
        if (s.resetLock === resetGate) s.resetLock = undefined
        releaseReset!()
      }
    }
    this.notifyChanged(sessionID)
    return this.getState(sessionID)
  }

  async handleInterrupt(sessionID: string, reason = "Cancelled"): Promise<void> {
    await this.subagents.stop(sessionID, true)
    const s = this.sessions.get(sessionID)
    if (s) await this.interruptTurn(s, reason)
  }

  trackInboxInput(sessionID: string, inboxID: string, delivery: InboxDelivery): void {
    const s = this.sessions.get(sessionID)
    if (s?.activeTurn?.seenInputs?.has(inboxID)) return
    const inbox = this.getOrCreateInbox(sessionID)
    if (inbox.get(inboxID)?.delivered) return
    inbox.set(inboxID, { delivery, delivered: false })
    if (s && delivery === "steer") this.parkForSteering(s)
  }

  observeDeliveredSubagentNotice(sessionID: string, inboxID: string, metadata: Record<string, unknown> | undefined): void {
    if (!isTrackedNotice(metadata)) return
    if (this.sessions.get(sessionID)?.activeTurn?.seenInputs?.has(inboxID)) return
    // 会话上下文来自已写入的历史，可能先于订阅收到 InboxDelivered。
    const inbox = this.getOrCreateInbox(sessionID)
    const previous = inbox.get(inboxID)
    inbox.set(inboxID, { delivered: true, delivery: isAcpLocalNotice(metadata) ? undefined : "steer" })
    previous?.onSettled?.()
  }

  changeInboxDelivery(sessionID: string, inboxID: string, delivery: InboxDelivery): void {
    const item = this.inboxInputs.get(sessionID)?.get(inboxID)
    if (!item || item.delivered) return
    item.delivery = delivery
    const s = this.sessions.get(sessionID)
    if (s && delivery === "steer") this.parkForSteering(s)
  }

  settleInboxInput(sessionID: string, inboxID: string, delivered: boolean): void {
    const inbox = this.inboxInputs.get(sessionID)
    const item = inbox?.get(inboxID)
    if (item && delivered) item.delivered = true
    else this.removeInboxInput(sessionID, inboxID)
    item?.onSettled?.()
  }

  async finishSteeringInbox(sessionID: string): Promise<void> {
    for (const [id, item] of this.inboxInputs.get(sessionID) ?? []) {
      if (item.delivered) this.removeInboxInput(sessionID, id)
    }
    const s = this.sessions.get(sessionID)
    if (s?.activeTurn?.parkedForSteer) await this.interruptTurn(s, "OpenCode ended the Antigravity step")
  }

  private getOrCreateInbox(sessionID: string): Map<string, InboxInput> {
    let inbox = this.inboxInputs.get(sessionID)
    if (!inbox) this.inboxInputs.set(sessionID, inbox = new Map())
    return inbox
  }

  private removeInboxInput(sessionID: string, inboxID: string): void {
    const inbox = this.inboxInputs.get(sessionID)
    inbox?.delete(inboxID)
    if (inbox?.size === 0) this.inboxInputs.delete(sessionID)
  }

  private async waitForInboxDeliveries(sessionID: string, users: readonly AcpUserInput[]): Promise<void> {
    const inbox = this.inboxInputs.get(sessionID)
    if (!inbox) return
    const items = users.flatMap(({ id }) => {
      const item = inbox.get(id)
      return item && !item.delivered ? [item] : []
    })
    if (items.length === 0) return
    const deliveries = Promise.all(items.map((item) => new Promise<void>((resolve) => { item.onSettled = resolve })))
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      // The request only contains durable messages. Wait for the ordered Inbox
      // events when a delivery or delivery-mode change is still in transit.
      await Promise.race([deliveries, new Promise<void>((resolve) => { timer = setTimeout(resolve, SETTLING_PROMPT_TIMEOUT_MS) })])
    } finally {
      clearTimeout(timer)
      for (const item of items) item.onSettled = undefined
    }
  }

  private async interruptTurn(s: BridgeSession, reason: string): Promise<void> {
    if (!s.activeTurn) return
    const turn = s.activeTurn
    if (turn.interrupted) return
    turn.interrupted = true
    turn.subagentAbort?.abort()
    if (turn.flushTimer) {
      clearTimeout(turn.flushTimer)
      turn.flushTimer = undefined
    }
    // NOTE: do NOT detach the controller here — finishControllerWithError
    // detaches it itself after enqueueing the error + close. Detaching first
    // would orphan the stream: the error would sit in bufferedParts and any
    // reader would hang forever on a never-closing stream.
    for (const call of turn.pendingMcpCalls.values()) {
      if (!call.resolved) {
        call.resolved = true
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
        call.resolve({
          content: [{ type: "text", text: reason }],
          isError: true,
        })
      } else {
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
      }
    }
    turn.pendingMcpCalls.clear()
    turn.dispatchedCallIds.clear()

    if (s.proc && !s.proc.isClosed && s.acpSessionId) {
      try {
        await s.proc.cancel(s.acpSessionId)
      } catch {}
    }
    this.finishControllerWithError(turn, new Error(reason))
    if (s.activeTurn === turn) s.activeTurn = undefined
    if (!s.auxiliary) this.notifyChanged(s.sessionID)
  }

  private finishTurnCleanStop(
    s: BridgeSession,
    turn: ActiveTurn,
    text: string,
    rawFinish: string,
    local = false,
  ): void {
    turn.subagentAbort?.abort()
    if (turn.flushTimer) {
      clearTimeout(turn.flushTimer)
      turn.flushTimer = undefined
    }
    for (const call of turn.pendingMcpCalls.values()) {
      if (!call.resolved) {
        call.resolved = true
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
        call.resolve({
          content: [{ type: "text", text }],
          isError: true,
        })
      } else {
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
      }
    }
    turn.pendingMcpCalls.clear()
    turn.dispatchedCallIds.clear()

    this.finishPendingNativeTools(turn)
    this.closeOpenBlocks(turn)
    const textId = `t_${++turn.partSeq}`
    const meta = local
      ? { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } }
      : { providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } } }
    this.emitPart(turn, {
      type: "text-start",
      id: textId,
      ...meta,
    })
    this.emitPart(turn, {
      type: "text-delta",
      id: textId,
      delta: text,
    })
    this.emitPart(turn, {
      type: "text-end",
      id: textId,
      ...meta,
    })
    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified: "stop", raw: rawFinish },
      usage: addUsage(turn.supersededUsage, buildUsage(turn.promptResult?.usage, s.lastContextUsed)),
      ...meta,
    })
    const ctrl = this.detachController(turn)
    try {
      ctrl?.close()
    } catch {}
    if (s.activeTurn === turn) {
      s.activeTurn = undefined
    }
  }

  async disposeAll(): Promise<void> {
    this.disposed = true
    this.backgroundShells.dispose()
    for (const timer of this.closedTabTimers.values()) clearTimeout(timer)
    this.closedTabTimers.clear()
    this.tabWindows.clear()
    await this.subagents.dispose()
    // Let an in-flight spare warm settle, then dispose it so zero orphan procs leak.
    const warmLock = this.warmSpareLock
    if (warmLock) {
      try {
        await warmLock
      } catch {}
    }
    const spare = this.warmSpare
    if (spare) {
      this.warmSpare = undefined
      this.intentionallyDisposed.add(spare.proc)
      this.activeProcs.delete(spare.proc)
      try {
        await spare.proc.dispose()
      } catch {}
    }
    const snapshot = [...this.sessions.values()]
    for (const s of snapshot) {
      const pending = s.activeTurn?.usageRecording
      // 已返回本地用量的调用即将入账，收尾需要等到回执，避免再次计入差额。
      if (pending?.recording.started) await pending.settled
      else if (pending) this.usageRecordings.delete(pending.recording.key)
      if (s.activeTurn) {
        this.finishTurnCleanStop(
          s,
          s.activeTurn,
          "Plugin reloaded (e.g. file saved during development) — agy sessions were torn down. Send a new message to continue; history restores via text handoff.",
          "plugin_unloaded",
          true,
        )
      }
    }
    const disposeJobs: Promise<void>[] = []
    for (const s of snapshot) {
      if (s.proc) {
        const proc = s.proc
        const acpSid = s.acpSessionId
        this.intentionallyDisposed.add(proc)
        s.proc = undefined
        s.acpSessionId = undefined
        if (!proc.isClosed && acpSid) {
          try {
            proc.notifyCancel(acpSid)
          } catch {}
        }
        this.activeProcs.delete(proc)
        disposeJobs.push(
          (async () => {
            try {
              await proc.dispose()
            } catch {}
          })(),
        )
      }
    }
    await Promise.allSettled(disposeJobs)
    const remaining = [...this.activeProcs]
    await Promise.allSettled(
      remaining.map(async (proc) => {
        this.intentionallyDisposed.add(proc)
        try {
          await proc.dispose()
        } catch {}
      }),
    )
    this.activeProcs.clear()
    this.sessions.clear()
    this.inboxInputs.clear()
    this.warmedIdleSessions.length = 0
    try {
      await this.mcpRelay.stop()
    } catch {}
  }

  private notifyChanged(sessionID: string): void {
    try {
      this.onStateChanged?.(sessionID)
    } catch {}
  }

  private async runStorageGet(sessionID: string): Promise<StoredAcpSession | undefined> {
    try {
      const val = await Effect.runPromise(this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${sessionID}`))
      if (typeof val === "string" && val.length > 0) return { acpSessionId: val }
      if (!val || typeof val !== "object" || !("acpSessionId" in val) || typeof val.acpSessionId !== "string" || !val.acpSessionId) return
      const compaction = "compaction" in val ? val.compaction : undefined
      if (compaction && typeof compaction === "object" && "id" in compaction && typeof compaction.id === "string" && "seeded" in compaction && typeof compaction.seeded === "boolean") {
        return { acpSessionId: val.acpSessionId, compaction: { id: compaction.id, seeded: compaction.seeded } }
      }
      return { acpSessionId: val.acpSessionId }
    } catch {
      return undefined
    }
  }

  private runStorageSet(sessionID: string, acpSessionId: string, compaction?: CompactionHandoff): Promise<void> {
    const value = compaction ? { acpSessionId, compaction } : acpSessionId
    return Effect.runPromise(this.ctx.storage.set(`${STORAGE_KEY_PREFIX}${sessionID}`, value))
  }

  private async runStorageRemove(sessionID: string): Promise<void> {
    try {
      await Effect.runPromise(this.ctx.storage.remove(`${STORAGE_KEY_PREFIX}${sessionID}`))
    } catch {}
  }

  private async prepareCompactionHandoff(s: BridgeSession, id: string): Promise<boolean> {
    if (s.startLock) await s.startLock.catch(() => {})
    const stored = !s.acpSessionId && !s.replaceStoredSession ? await this.runStorageGet(s.sessionID) : undefined
    const compaction = s.acpSessionId || s.replaceStoredSession ? s.compaction : stored?.compaction
    if (compaction?.id === id) return !compaction.seeded
    await this.softResetForHandoff(s.sessionID, id)
    return true
  }

  private async ensureAcpSession(
    s: BridgeSession,
    opts?: { readonly retryOnStale?: boolean; readonly markFreshHandoff?: boolean },
  ): Promise<{ proc: AcpProcess; acpSessionId: string; freshSession: boolean }> {
    if (this.disposed) throw new PluginDisposedError()
    // Join in-flight work instead of fanning out: every waiter that survives a
    // superseded lock re-reads state, so only one spawner ever exists and no
    // orphan procs are left behind. Each continue follows a settled await, so
    // the loop always terminates (return or single-spawner break).
    for (;;) {
      if (this.disposed) throw new PluginDisposedError()
      // A reset in progress tears down proc + storage; wait for its completion
      // barrier before reading storage or spawning a replacement.
      const reset = s.resetLock
      if (reset) {
        try {
          await reset
        } catch {}
        continue
      }
      const lock = s.startLock
      if (lock) {
        try {
          await lock
        } catch (err) {
          if (!(err instanceof StaleAcpStartError)) throw err
        }
        continue
      }
      if (s.proc && !s.proc.isClosed && s.acpSessionId) {
        // AGY caches tools/list. Reconnect with the existing conversation ID
        // so the new worker loads the updated tools and the original history.
        if (s.acpToolsSignature !== undefined && s.acpToolsSignature !== acpToolsSignatureFor(s)) {
          const hasBackgroundTasks = s.backgroundTasks && Array.from(s.backgroundTasks.values()).includes(true)
          if (!hasBackgroundTasks && !this.subagents.hasActiveChildren(s.sessionID)) {
            await this.disposeSessionProcess(s)
            continue
          }
        }
        return { proc: s.proc, acpSessionId: s.acpSessionId, freshSession: false }
      }
      break
    }
    if (this.disposed) throw new PluginDisposedError()

    // Capture the mode/generation up front: a concurrent setCodeMode() /
    // resetSession() invalidates this start before it installs s.proc.
    const startCodeMode = s.codeModeEnabled
    const startGeneration = s.startGeneration
    const startedAt = Date.now()
    // Re-checked after every await below: an invalidation landing mid-start
    // must abort before any further side effects (spawn, storage read, resume,
    // session/new), not just before install.
    const throwIfStale = () => {
      if (s.startGeneration !== startGeneration || s.codeModeEnabled !== startCodeMode) {
        throw new StaleAcpStartError()
      }
    }
    let freshSession = false
    // Boxed so the adoption below survives analysis: assignments made inside
    // the start closure are invisible to outer control-flow narrowing, which
    // would otherwise shrink a plain `let` to its `undefined` initializer.
    const adoption: { winner?: { proc: AcpProcess; acpSessionId: string } } = {}
    const startPromise = (async () => {
      try {
        const info = await Effect.runPromise(
          this.ctx.session.get({ sessionID: s.sessionID as any }),
        )
        const dir = (info as any)?.location?.directory ?? (info as any)?.directory
        if (typeof dir === "string" && dir.length > 0) {
          s.cwd = dir
        }
      } catch {}

      if (this.disposed) throw new PluginDisposedError()
      const codeModeEnabled = s.codeModeEnabled
      let relayUrl = ""
      if (codeModeEnabled) {
        await this.mcpRelay.start()
        if (this.disposed) throw new PluginDisposedError()
        relayUrl = this.mcpRelay.urlForSession(s.sessionID)
      }
      if (this.disposed) throw new PluginDisposedError()
      throwIfStale()

      let disposedByBridge = false
      // Reuse the session's live proc when it survived a soft handoff reset
      // (no respawn/re-auth: MCP servers attach per session/new). Otherwise
      // claim a pre-warmed spare when it matches this session's cwd (already
      // initialize()d + authenticate()d, mode-agnostic). Otherwise spawn fresh.
      let proc: AcpProcess
      let claimedSpare = false
      let reusedLiveProc = false
      const spare = this.warmSpare
      if (s.proc && !s.proc.isClosed) {
        proc = s.proc
        reusedLiveProc = true
      } else if (!s.auxiliary && spare && !spare.proc.isClosed && spare.cwd === s.cwd && !spare.holder.owner) {
        this.warmSpare = undefined
        spare.holder.owner = s
        proc = spare.proc
        claimedSpare = true
      } else {
        proc = this.createProcFn({
          cwd: s.cwd,
          dangerouslySkipPermissions: false,
          onUpdate: (_sid, update) => this.handleAcpUpdate(s, update),
          onPermissionRequest: (params) => this.handlePermissionRequest(s, params),
          onElicitation: (params) => this.handleElicitation(s, params),
          onInteractionSettled: () => {
            if (s.proc === proc) this.parkForSteering(s)
          },
          onExit: (code, signal, tail) => {
            this.handleProcExit(s, proc, code, signal, tail, disposedByBridge)
          },
        })
      }
      this.activeProcs.add(proc)

      try {
        if (!claimedSpare && !reusedLiveProc) {
          await proc.initialize()
          if (this.disposed) throw new PluginDisposedError()
          // Explicit ACP auth: gemini-api-key when GEMINI_API_KEY is set,
          // else ANTIGRAVITY_ACP_AUTH_METHOD override, else oauth-personal.
          // Benign already-authenticated errors are ignored so cached/env auth works.
          try {
            await proc.authenticate()
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            if (!/already (authenticated|logged in|signed in)/i.test(msg)) throw err
          }
        }
        if (this.disposed) throw new PluginDisposedError()
        // Unbounded waits above (initialize/authenticate, possibly gated for a
        // long time): re-check before touching storage or the ACP session.
        throwIfStale()
        // Code Mode by default: attaches only the single 'oc' Code Mode MCP server.
        // Pure ACP opt-out uses zero bridged MCPs, 100% native agy acp.
        const mcpServers = codeModeEnabled
          ? [
              {
                type: "http" as const,
                name: "oc",
                url: relayUrl,
                headers: this.mcpRelay.authHeaders(),
              },
            ]
          : []

        const stored = !s.auxiliary && !s.acpSessionId && !s.replaceStoredSession ? await this.runStorageGet(s.sessionID) : undefined
        const storedId = s.acpSessionId ?? stored?.acpSessionId
        if (s.startGeneration !== startGeneration) throw new StaleAcpStartError()
        if (this.disposed) throw new PluginDisposedError()
        let toolsSignature = acpToolsSignatureFor(s)
        let res: any
        if (storedId) {
          try {
            res = await proc.resumeSession({
              sessionId: storedId,
              cwd: s.cwd,
              mcpServers,
            })
          } catch {
            res = undefined
          }
          if (s.startGeneration !== startGeneration) throw new StaleAcpStartError()
        }

        if (this.disposed) throw new PluginDisposedError()
        if (!res?.sessionId) {
          freshSession = true
          toolsSignature = acpToolsSignatureFor(s)
          res = await proc.newSession({
            cwd: s.cwd,
            mcpServers,
          })
        }

        if (this.disposed) throw new PluginDisposedError()
        // Mode flipped (or session reset) while this start was in flight:
        // let the catch block dispose the stale proc without installing it.
        throwIfStale()
        if (s.proc && !s.proc.isClosed && s.acpSessionId) {
          // Lost a concurrent-start race after the entry check (defense in
          // depth — the join loop above normally prevents this): dispose our
          // just-created proc and adopt the winner instead of orphaning it.
          disposedByBridge = true
          this.activeProcs.delete(proc)
          await proc.dispose()
          adoption.winner = { proc: s.proc, acpSessionId: s.acpSessionId }
          return
        }
        s.proc = proc
        s.procStartedAt = startedAt
        s.acpSessionId = String(res.sessionId)
        if (freshSession && !s.auxiliary) s.pendingNewSessionID = s.acpSessionId
        const compaction = s.compaction ?? stored?.compaction
        s.compaction = compaction && freshSession ? { id: compaction.id, seeded: false } : compaction
        s.replaceStoredSession = undefined
        s.backgroundTasks = undefined
        s.acpToolsSignature = toolsSignature
        s.lastError = null
        // A warm-driven fresh *replacement* (a stored id existed but resume
        // failed) owns no server-side history: arm the text-handoff restore
        // consumed by the first real turn. Persisting is deferred until that
        // first turn consumes `pendingFreshHandoff` (see doStream): a bridge
        // restart before turn 1 then still resumes the prior id, fails resume,
        // and re-arms the handoff instead of silently adopting an empty fresh
        // session with the flag lost. Brand-new warms (no prior stored id)
        // persist immediately so LRU eviction keeps a resumable id.
        if (freshSession && opts?.markFreshHandoff && storedId) {
          s.pendingFreshHandoff = true
        } else if (!s.auxiliary) {
          await this.runStorageSet(s.sessionID, s.acpSessionId, s.compaction).catch(() => {})
        }

        if (res?.models?.availableModels?.length || res?.configOptions?.length) {
          const live = normalizeCatalog(buildModelCatalog(res))
          if (live.length > 0 && catalogSignature(live) !== catalogSignature(this.catalog)) {
            const updatedAt = Date.now()
            this.catalog = live
            sharedCatalog = live
            sharedCatalogUpdatedAt = updatedAt
            void this.persistCatalog(live, updatedAt)
            if (!this.disposed) {
              this.onCatalogChanged?.()
            }
          }
        }

        if (s.mode !== "default") {
          await proc.setMode(s.acpSessionId, s.mode).catch(() => {})
          s.lastModeApplied = s.mode
        }
        if (this.disposed) throw new PluginDisposedError()
        throwIfStale()
      } catch (err) {
        disposedByBridge = true
        this.activeProcs.delete(proc)
        this.intentionallyDisposed.add(proc)
        if (s.proc === proc) {
          s.proc = undefined
          s.acpSessionId = undefined
          s.acpToolsSignature = undefined
        }
        await proc.dispose()
        throw err
      }
    })()

    s.startLock = startPromise.finally(() => {
      s.startLock = undefined
    })
    try {
      await s.startLock
      throwIfStale()
    } catch (err) {
      // Our own start was superseded mid-flight (mode flip / reset): the stale
      // proc was already disposed without being installed. Foreground turns
      // retry once with the current mode (each retry needs a fresh
      // invalidation, so no loop); background warms stay quiet so a reset
      // really tears down instead of eagerly reinstalling behind it.
      if (err instanceof StaleAcpStartError && !this.disposed) {
        if (opts?.retryOnStale === false) throw err
        return this.ensureAcpSession(s, opts)
      }
      throw err
    }
    // Adopted a concurrent winner that installed while we were in flight
    // (defense-in-depth; the join loop above normally prevents this).
    const winner = adoption.winner
    if (winner) {
      if (this.disposed) throw new PluginDisposedError()
      this.notifyChanged(s.sessionID)
      return { proc: winner.proc, acpSessionId: winner.acpSessionId, freshSession: false }
    }
    if (this.disposed || !s.proc || !s.acpSessionId) {
      throw new PluginDisposedError()
    }
    if (!s.auxiliary) this.notifyChanged(s.sessionID)
    return { proc: s.proc, acpSessionId: s.acpSessionId, freshSession }
  }

  private handleProcExit(
    s: BridgeSession,
    proc: AcpProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
    tail: string,
    disposedByBridge = false,
  ): void {
    this.activeProcs.delete(proc)
    if (!s.auxiliary) this.untrackWarmedIdle(s.sessionID)
    if (
      disposedByBridge ||
      this.disposed ||
      this.intentionallyDisposed.has(proc) ||
      (s.proc && s.proc !== proc)
    ) {
      return
    }
    s.lastError = `agy acp exited (code=${code}, signal=${signal})${tail ? `: ${tail.split("\n").at(-1)}` : ""}`
    s.procStartedAt = undefined
    s.backgroundTasks = undefined
    this.backgroundShells.stop(s.sessionID)
    s.acpSessionId = undefined
    s.acpToolsSignature = undefined
    s.lastModelId = undefined
    s.lastModeApplied = undefined
    s.settlingPrompt = undefined
    s.pendingFreshHandoff = undefined
    if (s.activeTurn) {
      const turn = s.activeTurn
      if (turn.flushTimer) {
        clearTimeout(turn.flushTimer)
        turn.flushTimer = undefined
      }
      this.finishControllerWithError(
        turn,
        new Error(s.lastError),
      )
      for (const c of turn.pendingMcpCalls.values()) {
        if (!c.resolved) {
          c.resolved = true
          try {
            c.abortCleanup?.()
          } catch {}
          c.abortCleanup = undefined
          c.resolve({ content: [{ type: "text", text: "ACP process exited" }], isError: true })
        } else {
          try {
            c.abortCleanup?.()
          } catch {}
          c.abortCleanup = undefined
        }
      }
      turn.pendingMcpCalls.clear()
      turn.dispatchedCallIds.clear()
      turn.bufferedParts.length = 0
      s.activeTurn = undefined
    }
    if (s.proc === proc) s.proc = undefined
    if (!s.auxiliary) this.notifyChanged(s.sessionID)
  }

  private async handlePermissionRequest(
    s: BridgeSession,
    params: AcpPermissionRequestParams,
  ): Promise<AcpPermissionOutcome> {
    const opts = params.options ?? []
    const allowOpt =
      opts.find(
        (o) =>
          o.kind === "allow_once" ||
          o.kind === "allow_always" ||
          o.optionId.includes("allow"),
      ) ?? opts[0]
    const denyOpt = opts.find(
      (o) => o.kind === "reject_once" || o.kind === "reject_always" || o.optionId.includes("deny"),
    )

    const toolName = String(params.toolCall?.name ?? params.toolCall?.kind ?? "unknown")
    // Always allow the internal MCP relay inside ACP: OpenCode itself enforces real permissions when running the tool!
    if (toolName.startsWith("mcp_oc_")) {
      return allowOpt
        ? { outcome: "selected", optionId: allowOpt.optionId }
        : { outcome: "cancelled" }
    }

    if (s.mode === "auto") {
      return allowOpt
        ? { outcome: "selected", optionId: allowOpt.optionId }
        : { outcome: "cancelled" }
    }

    const title = String(params.toolCall?.title ?? toolName)
    const resources: string[] = []
    if (Array.isArray(params.toolCall?.locations)) {
      for (const loc of params.toolCall.locations) {
        if (loc?.path) resources.push(loc.path)
      }
    }
    if (resources.length === 0) resources.push(title)

    try {
      await Effect.runPromise(
        this.ctx.permission.assert({
          sessionID: s.sessionID as any,
          agent: (s.contextSnapshot?.agent ?? "build") as any,
          action: `antigravity.${params.toolCall?.kind ?? toolName}`,
          resources,
          metadata: {
            tool: toolName,
            title,
            rawInput: params.toolCall?.rawInput,
          },
        }),
      )
      return allowOpt
        ? { outcome: "selected", optionId: allowOpt.optionId }
        : { outcome: "cancelled" }
    } catch {
      return denyOpt
        ? { outcome: "selected", optionId: denyOpt.optionId }
        : { outcome: "cancelled" }
    }
  }

  private async handleElicitation(
    s: BridgeSession,
    params: AcpElicitationRequestParams,
  ): Promise<AcpElicitationResponse> {
    let bridged
    try {
      bridged = elicitationToQuestions(params)
    } catch (err) {
      this.diag(s, "question bridge: failed to translate elicitation", err)
      return { action: "cancel" }
    }
    if (!bridged) {
      this.diag(s, "question bridge: declined unsupported elicitation form", undefined, {
        mode: params.mode,
      })
      return { action: "decline" }
    }
    const answers = await this.askOpenCodeQuestions(s, bridged.questions, params.toolCallId)
    if (!answers) {
      this.diag(s, "question bridge: question cancelled or unavailable")
      return { action: "cancel" }
    }
    const content = bridged.respond(answers)
    if (!content) {
      this.diag(s, "question bridge: no answers, cancelling elicitation")
      return { action: "cancel" }
    }
    return { action: "accept", content }
  }

  /** Non-fatal diagnostic for the question bridge; never surfaces as an error. */
  private diag(
    s: BridgeSession,
    message: string,
    err?: unknown,
    meta?: Record<string, unknown>,
  ): void {
    const detail = err instanceof Error ? err.message : err === undefined ? undefined : String(err)
    try {
      console.warn(
        `[antigravity-acp:${s.sessionID}] ${message}${detail ? ` (${detail})` : ""}`,
        meta ?? "",
      )
    } catch {}
  }

  /**
   * Asks through OpenCode's native `question` tool by emitting a tool call in
   * the active turn, like a relayed MCP call. Resolves with one answer list per
   * question, or `undefined` when the question is unavailable or dismissed.
   */
  private async askOpenCodeQuestions(
    s: BridgeSession,
    questions: readonly OpenCodeQuestion[],
    toolCallIdHint?: string,
  ): Promise<Array<string[] | undefined> | undefined> {
    const turn = s.activeTurn
    if (!turn || turn.toolDisplay === "reasoning" || !s.contextSnapshot?.tools[OPENCODE_QUESTION_TOOL]) {
      this.diag(s, "question bridge: OpenCode question tool unavailable")
      return undefined
    }
    const nativeToolCallId = this.findNativeQuestionCall(turn, questions, toolCallIdHint)
    if (!nativeToolCallId) {
      this.diag(s, "question bridge: could not identify agy's ask_question call", undefined, {
        openNativeTools: [...turn.activeNativeTools.keys()].length,
      })
    }

    const toolCallId = `oc_question_${++turn.partSeq}_${Math.random().toString(36).slice(2, 8)}`
    const result = await new Promise<McpCallToolResult>((resolve) => {
      turn.pendingMcpCalls.set(toolCallId, {
        toolCallId,
        mcpName: OPENCODE_QUESTION_TOOL,
        openCodeToolName: OPENCODE_QUESTION_TOOL,
        args: { questions },
        emittedToOpenCode: false,
        resolved: false,
        resolve,
        nativeToolCallId,
      })
      this.scheduleFlushToolCalls(s, turn)
    })
    if (result.isError) return undefined
    const parsed = parseQuestionToolAnswers(result.content.map((c) => c.text).join("\n"), questions)
    if (!parsed) this.diag(s, "question bridge: could not parse OpenCode answers")
    return parsed
  }

  /**
   * Identifies agy's open ask_question call: the ACP-provided tool call ID,
   * else the open call whose title/name/input names the question or the
   * ask_question tool. Never guesses an unrelated tool: settling the wrong
   * call would fabricate its result and drop its real output.
   */
  private findNativeQuestionCall(
    turn: ActiveTurn,
    questions: readonly OpenCodeQuestion[],
    hint?: string,
  ): string | undefined {
    if (hint && turn.activeNativeTools.has(hint)) return hint
    const open = [...turn.activeNativeTools.entries()]
    const firstQuestion = questions[0]?.question
    if (firstQuestion) {
      const byText = open.find(([, update]) => JSON.stringify(update.rawInput ?? {}).includes(firstQuestion) || update.title?.includes(firstQuestion))
      if (byText) return byText[0]
    }
    return open.find(([, update]) => /ask_question/i.test(`${update.name ?? ""}\n${update.title ?? ""}`))?.[0]
  }

  private async handleIncomingMcpCall(
    sessionID: string,
    mcpToolName: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<McpCallToolResult> {
    const s = this.sessions.get(sessionID)
    const turn = s?.activeTurn
    if (!s || !turn || turn.toolDisplay === "reasoning") {
      return {
        content: [{ type: "text", text: "No active Antigravity turn to execute OpenCode tool." }],
        isError: true,
      }
    }

    const openCodeToolName = s.contextSnapshot?.mcpSafeToOriginal.get(mcpToolName) ?? mcpToolName
    if (openCodeToolName === "todowrite") {
      return { content: [{ type: "text", text: "Use Antigravity's native update_steps tool to update the checklist." }], isError: true }
    }
    const toolCallId = `oc_relay_${++turn.partSeq}_${Math.random().toString(36).slice(2, 8)}`

    return new Promise<McpCallToolResult>((resolve) => {
      const entry: PendingMcpCall = {
        toolCallId,
        mcpName: mcpToolName,
        openCodeToolName,
        args,
        emittedToOpenCode: false,
        resolved: false,
        resolve,
      }
      turn.pendingMcpCalls.set(toolCallId, entry)

      const onAbort = () => {
        if (!entry.resolved) {
          entry.resolved = true
          entry.abortCleanup = undefined
          turn.pendingMcpCalls.delete(toolCallId)
          resolve({
            content: [{ type: "text", text: "MCP tool call aborted by ACP host." }],
            isError: true,
          })
          this.parkForSteering(s)
        }
      }
      signal.addEventListener("abort", onAbort, { once: true })
      entry.abortCleanup = () => signal.removeEventListener("abort", onAbort)

      this.scheduleFlushToolCalls(s, turn)
    })
  }

  private scheduleFlushToolCalls(s: BridgeSession, turn: ActiveTurn): void {
    if (turn.flushTimer) clearTimeout(turn.flushTimer)
    turn.flushTimer = setTimeout(() => {
      turn.flushTimer = undefined
      this.tryFlushToolCalls(s, turn)
    }, 60)
  }

  private parkForSteering(s: BridgeSession): void {
    const turn = s.activeTurn
    const controller = turn?.controller
    if (!turn || !controller || !turn.promptRequest || turn.interrupted || turn.promptError || turn.awaitingTakeover || turn.steerBoundary?.pending) return
    // 用量补记由当前流完成，切换会让原流失去结算资格。
    if (turn.usageRecording) return
    if (turn.pendingMcpCalls.size || s.proc?.awaitingInteraction) return

    // 交互可能在预约期间开始。回复后复用同一条流已有的预约。
    const reserved = turn.steerBoundary
    turn.steerBoundary = undefined
    if (reserved?.controller === controller) {
      this.finishSteerStep(turn)
      return
    }
    if (turn.promptSettled) return

    const pending = [...(this.inboxInputs.get(s.sessionID)?.values() ?? [])].some((item) => item.delivery === "steer" && !item.delivered)
    if (!pending) return

    // 即使用户撤回 Steer，宿主也需要一步来接回原 ACP 请求。
    const boundary: SteerBoundary = { controller }
    turn.steerBoundary = boundary
    boundary.pending = this.reserveSteerStep(s).then((admitted) => {
      boundary.pending = undefined
      // MCP 工具可以在预约完成前结束这步，下一条流需要独立判断。
      if (!admitted || turn.controller !== controller) turn.steerBoundary = undefined
      if (admitted && s.activeTurn === turn) this.parkForSteering(s)
    })
  }

  private async reserveSteerStep(s: BridgeSession): Promise<boolean> {
    try {
      await Effect.runPromise(this.ctx.session.synthetic({
        sessionID: s.sessionID as OpenCodeSessionID,
        text: "",
        metadata: { source: STEER_BOUNDARY_SOURCE },
        delivery: "steer",
        resume: false,
      }))
      return true
    } catch {
      return false
    }
  }

  private finishSteerStep(turn: ActiveTurn): void {
    turn.parkedForSteer = true
    this.detachShellCards(turn)
    this.closeOpenBlocks(turn)
    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified: "stop", raw: "steer" },
      usage: buildUsage(),
      providerMetadata: ACP_TOOL_METADATA,
    })
    this.detachController(turn)?.close()
  }

  private markInputsSent(s: BridgeSession, turn: ActiveTurn, inputs: readonly AcpUserInput[]): void {
    for (const { id } of inputs) {
      turn.seenInputs?.add(id)
      this.removeInboxInput(s.sessionID, id)
    }
  }

  private tryFlushToolCalls(s: BridgeSession, turn: ActiveTurn): void {
    if (!turn.controller) return
    const unsent = [...turn.pendingMcpCalls.values()].filter((c) => !c.emittedToOpenCode)
    if (unsent.length === 0) return

    // agy's own ask_question call stays open until it is answered, so drop
    // just that call here (only when it was positively identified) and ignore
    // its later updates so only OpenCode's native question tool is shown.
    const settleIds = new Set<string>()
    for (const call of unsent) {
      if (call.nativeToolCallId) settleIds.add(call.nativeToolCallId)
    }
    for (const id of settleIds) this.settleNativeToolForUserInput(turn, id)
    // oc 的 HTTP 请求可能早于 ACP 工具参数到达。等待原生工具结束会让请求等到自己的结果。
    // 只有已匹配的 ask_question 需要等其他原生工具完成。
    const waiting = settleIds.size > 0 && [...turn.activeNativeTools.values()].some((tool) => !NATIVE_TOOL_FINAL_STATUS.has(tool.status ?? ""))
    const ready = waiting ? unsent.filter((call) => !call.nativeToolCallId) : unsent
    if (!ready.length) return
    this.detachShellCards(turn)
    this.closeOpenBlocks(turn)

    for (const call of ready) {
      call.emittedToOpenCode = true
      turn.dispatchedCallIds.add(call.toolCallId)
      const jsonInput = JSON.stringify(call.args ?? {})
      this.emitPart(turn, {
        type: "tool-input-start",
        id: call.toolCallId,
        toolName: call.openCodeToolName,
        providerExecuted: false,
      })
      this.emitPart(turn, {
        type: "tool-input-delta",
        id: call.toolCallId,
        delta: jsonInput,
      })
      this.emitPart(turn, {
        type: "tool-input-end",
        id: call.toolCallId,
      })
      this.emitPart(turn, {
        type: "tool-call",
        toolCallId: call.toolCallId,
        toolName: call.openCodeToolName,
        input: jsonInput,
        providerExecuted: false,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }

    const finishReason: LanguageModelV3FinishReason = {
      unified: "tool-calls",
      raw: "tool_calls",
    }
    this.emitPart(turn, {
      type: "finish",
      finishReason,
      usage: buildUsage(),
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })
    const ctrl = this.detachController(turn)
    try {
      ctrl?.close()
    } catch {}
  }

  private detachController(turn: ActiveTurn): ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined {
    const ctrl = turn.controller
    turn.controller = undefined
    const cleanup = turn.controllerCleanup
    turn.controllerCleanup = undefined
    cleanup?.()
    return ctrl
  }

  private createBoundStream(
    s: BridgeSession,
    turn: ActiveTurn,
    abortSignal: AbortSignal | undefined,
    onStart: (controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>) => void,
    onCancel = (reason: string) => this.interruptTurn(s, reason),
  ): ReadableStream<LanguageModelV3StreamPart> {
    let stepController: ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        stepController = controller
        turn.controller = controller
        if (abortSignal) {
          const onAbort = () => {
            if (turn.controller === stepController) {
              void onCancel("Aborted")
            }
          }
          if (abortSignal.aborted) {
            onAbort()
            return
          }
          abortSignal.addEventListener("abort", onAbort, { once: true })
          turn.controllerCleanup = () => abortSignal.removeEventListener("abort", onAbort)
        }
        controller.enqueue({ type: "stream-start", warnings: [] })
        onStart(controller)
      },
      cancel: () => {
        if (turn.controller === stepController) {
          void onCancel("Stream cancelled")
        }
      },
    })
  }

  private emitPart(turn: ActiveTurn, part: LanguageModelV3StreamPart): void {
    if (turn.controller) {
      try {
        turn.controller.enqueue(part)
        return
      } catch {}
    }
    turn.bufferedParts.push(part)
  }

  private closeOpenBlocks(turn: ActiveTurn): void {
    if (turn.openReasoningId) {
      const id = turn.openReasoningId
      turn.openReasoningId = undefined
      this.emitPart(turn, {
        type: "reasoning-end",
        id,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
    if (turn.openTextId) {
      const id = turn.openTextId
      turn.openTextId = undefined
      this.emitPart(turn, {
        type: "text-end",
        id,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
  }

  private finishControllerWithError(turn: ActiveTurn, error: Error): void {
    turn.subagentAbort?.abort()
    this.finishPendingNativeTools(turn)
    this.closeOpenBlocks(turn)
    const ctrl = this.detachController(turn)
    if (!ctrl) {
      turn.bufferedParts.push({ type: "error", error })
      return
    }
    try {
      ctrl.enqueue({ type: "error", error })
      ctrl.close()
    } catch {}
  }

  private handleAcpUpdate(s: BridgeSession, update: AcpSessionUpdate): void {
    const kind = update.sessionUpdate
    // 恢复 ACP 会话时，AGY 会重发原有标题。OpenCode 自行管理标题和手动改名。
    if (kind === "session_info_update") return

    if (kind === "usage_update") {
      if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) {
        s.lastContextUsed = update.used
      }
      return
    }

    const turn = s.activeTurn
    if (!turn || turn.abortedOnApiError || turn.interrupted) return

    if (kind === "agent_thought_chunk") {
      const content = update.content
      if (content && "text" in content && content.text) this.emitReasoning(turn, content.text)
      return
    }

    if (kind === "agent_message_chunk") {
      const text = (update.content as any)?.text
      if (typeof text !== "string" || text.length === 0) return

      if (API_ERROR_ABORT_PATTERN.test(text)) {
        turn.abortedOnApiError = true
        if (isGlobalBreakerError(text)) {
          // Fatal/auth-level: trip the global breaker and tear the session down.
          const rec = this.tripCircuitBreaker(text, "global")
          s.lastError = rec.reason
          if (!s.auxiliary) void this.runStorageRemove(s.sessionID)

          const proc = s.proc
          const sid = s.acpSessionId
          s.proc = undefined
          s.acpSessionId = undefined
          s.lastModelId = undefined
          s.lastModeApplied = undefined
          s.settlingPrompt = undefined
          if (proc) {
            this.intentionallyDisposed.add(proc)
            this.activeProcs.delete(proc)
            if (!proc.isClosed) {
              if (sid) proc.notifyCancel(sid)
              proc.killImmediate()
            }
          }

          this.finishTurnCleanStop(
            s,
            turn,
            `Antigravity ACP halted immediately after 1st upstream error to prevent retry loops:\n${text.trim()}`,
            "api_error_halted",
          )
        } else {
          // Model-pool quota: trip only this model's bucket and keep the live
          // session intact (proc, acpSessionId, and storage all preserved) so
          // switching to a healthy model in another pool resumes seamlessly.
          const bucket = quotaBucketForModel(s.lastModelId ?? "")
          const rec = this.tripCircuitBreaker(text, bucket)
          s.lastError = rec.reason
          if (s.proc && !s.proc.isClosed && s.acpSessionId) {
            s.proc.notifyCancel(s.acpSessionId)
          }

          this.finishTurnCleanStop(
            s,
            turn,
            `Antigravity ACP halted this turn on a ${bucket} quota error (60s cooldown for ${bucket} models — other model pools are unaffected, switch models to continue immediately):\n${text.trim()}`,
            "quota_cooldown",
          )
        }
        if (!s.auxiliary) this.notifyChanged(s.sessionID)
        return
      }

      if (turn.openReasoningId) {
        const rid = turn.openReasoningId
        turn.openReasoningId = undefined
        this.emitPart(turn, {
          type: "reasoning-end",
          id: rid,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      if (!turn.openTextId) {
        turn.openTextId = `t_${++turn.partSeq}`
        this.emitPart(turn, {
          type: "text-start",
          id: turn.openTextId,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      this.emitPart(turn, {
        type: "text-delta",
        id: turn.openTextId,
        delta: text,
      })
      return
    }

    if (kind === "tool_call" || kind === "tool_call_update") this.handleNativeToolUpdate(s, turn, update)
  }

  private emitReasoning(turn: ActiveTurn, text: string): void {
    if (turn.openTextId) this.closeOpenBlocks(turn)
    if (!turn.openReasoningId) {
      turn.openReasoningId = `r_${++turn.partSeq}`
      this.emitPart(turn, { type: "reasoning-start", id: turn.openReasoningId, providerMetadata: ACP_TOOL_METADATA })
    }
    this.emitPart(turn, { type: "reasoning-delta", id: turn.openReasoningId, delta: text })
  }

  private handleNativeToolUpdate(s: BridgeSession, turn: ActiveTurn, update: AcpSessionUpdate): void {
    const id = update.toolCallId
    if (!id || turn.ignoredNativeToolIds.has(id)) return
    const previous = turn.activeNativeTools.get(id)
    if (!previous && update.sessionUpdate !== "tool_call") return
    const snapshot = mergeToolUpdate(previous, update)
    // OpenCode 会展示实际调用。AGY 可能分两次发送 call_mcp_tool 和 ServerName。
    if (isOpenCodeRelay(snapshot, update.name)) {
      turn.activeNativeTools.delete(id)
      turn.ignoredNativeToolIds.add(id)
      if (previous && turn.pendingMcpCalls.size > 0) this.tryFlushToolCalls(s, turn)
      return
    }
    turn.activeNativeTools.set(id, snapshot)
    if (snapshot.name === "run_command" && turn.toolDisplay === "blocks" && !turn.openShells?.has(id) && !turn.detachedShells?.has(id)) {
      const { name, input } = nativeToolDisplay(snapshot)
      if (name === "shell" && typeof input.command === "string") {
        this.closeOpenBlocks(turn)
        this.callNativeTool(turn, id, name, input)
        const open = turn.openShells ??= new Set()
        open.add(id)
      }
    }
    if (!NATIVE_TOOL_FINAL_STATUS.has(snapshot.status ?? "")) return
    if (snapshot.name === "run_command" && turn.toolDisplay === "blocks" && !turn.detachedShells?.has(id)) {
      const output = nativeToolResultText(nativeToolOutput(snapshot, "shell", false))
      if (!/(?:^|\n)Task:\s*\S+\/task-\d+\s+Status:\s*RUNNING\b/i.test(output)) {
        this.backgroundShells.markDisplayed(s.sessionID, id)
      }
    }
    if (s.acpSessionId && snapshot.status === "completed" && (snapshot.name === "run_command" || snapshot.name === "manage_task")) {
      const output = nativeToolResultText(nativeToolOutput(snapshot, "shell", false))
      for (const match of output.matchAll(/(?:^|\n)Task:\s*(\S+\/task-\d+)\s+Status:\s*(RUNNING|DONE|COMPLETED|FAILED|CANCELLED|KILLED|EXITED)\b/gi)) {
        const [, taskID, status] = match
        if (!taskID.startsWith(`${s.acpSessionId}/`)) continue
        (s.backgroundTasks ??= new Map()).set(taskID, status.toUpperCase() === "RUNNING")
      }
    }
    // ACP 有时先发完成状态，再发送展示所需的参数。
    const awaitingInput = snapshot.status === "completed" && (
      (snapshot.name === "update_steps" && nativeToolDisplay(snapshot).name !== "todowrite") ||
      (["invoke_subagent", "send_message", ACP_MCP_CALL].includes(snapshot.name ?? "") && snapshot.rawInput == null)
    )
    if (!awaitingInput && !this.linkSubagentCards(s, turn, id, snapshot)) this.finishNativeTool(turn, id, snapshot, snapshot.status !== "completed")
    if (turn.pendingMcpCalls.size > 0) this.tryFlushToolCalls(s, turn)
  }

  private linkSubagentCards(s: BridgeSession, turn: ActiveTurn, id: string, update: AcpSessionUpdate): boolean {
    const parentID = s.acpSessionId
    const modelID = s.hostModelID
    if (process.platform !== "linux" || s.auxiliary || turn.toolDisplay !== "blocks" || !modelID || !parentID || !isNativeSubagentParent(parentID)) return false
    if (update.status !== "completed") return false
    if (update.name !== "invoke_subagent" && (update.name !== "send_message" || !subagentMessage(update.rawInput))) return false
    const launches = subagentLaunches(update.rawInput)
    if (update.name === "invoke_subagent" && !launches.length) return false

    turn.activeNativeTools.delete(id)
    turn.ignoredNativeToolIds.add(id)
    const cards = turn.subagentCards ??= new Set()
    const signal = (turn.subagentAbort ??= new AbortController()).signal
    const sessions = update.name === "send_message"
      ? this.subagents.send(s.sessionID, parentID, id, update.rawInput, modelID, signal).then((card) => card ? [card] : [])
      : Promise.all(launches.map((_, index) => this.subagents.create(s.sessionID, { parentID, callID: id, launches, index }, modelID, signal)))
    const task = sessions.then(async (cards) => {
      if (s.activeTurn !== turn || turn.interrupted || turn.abortedOnApiError || this.disposed || signal.aborted) {
        await Promise.all(cards.map((card) => card?.created && this.subagents.discard(card.sessionID)))
        return
      }
      if (update.name === "send_message" && !cards.length) {
        this.finishNativeTool(turn, id, update, false)
        return
      }
      this.closeOpenBlocks(turn)
      const result = nativeToolOutput(update, "subagent", false)
      for (const [index, card] of cards.entries()) {
        const launch = launches[index]
        const input = { agent: card?.agent ?? launch?.agent, description: card?.description ?? launch?.role, model: card?.model ?? launch?.model, prompt: card?.prompt ?? launch?.prompt, sessionID: card?.sessionID }
        const callID = index ? `${id}_subagent_${index}` : id
        const metadata = input.sessionID ? { [ACP_PROVIDER_ID]: { acp: true, sessionID: input.sessionID } } : ACP_TOOL_METADATA
        this.callNativeTool(turn, callID, "subagent", input, metadata)
        this.emitPart(turn, { type: "tool-result", toolCallId: ACP_NATIVE_TOOL_ID_PREFIX + callID, toolName: "subagent", result, dynamic: true, providerMetadata: metadata })
      }
    }).finally(() => cards.delete(task))
    cards.add(task)
    return true
  }

  private callNativeTool(turn: ActiveTurn, id: string, name: string, input: Record<string, unknown>, metadata: SharedV3ProviderMetadata = ACP_TOOL_METADATA): void {
    const toolCallId = ACP_NATIVE_TOOL_ID_PREFIX + id
    this.emitPart(turn, {
      type: "tool-call",
      toolCallId,
      toolName: name,
      input: JSON.stringify(input),
      providerExecuted: true,
      dynamic: true,
      providerMetadata: metadata,
    })
  }

  private finishNativeTool(turn: ActiveTurn, id: string, update: AcpSessionUpdate, isError: boolean, message?: string): void {
    turn.activeNativeTools.delete(id)
    turn.ignoredNativeToolIds.add(id)
    const diffs = nativeToolDiffs(update)
    const display = nativeToolDisplay(update, diffs[0])
    const { name, input, usesDiff } = display
    const result = nativeToolOutput(message ? { ...update, content: undefined, rawOutput: message } : update, name, isError)
    if (turn.toolDisplay === "reasoning") {
      this.emitReasoning(turn, nativeToolDetails(update, display, result, isError))
      return
    }

    this.closeOpenBlocks(turn)
    const resultID = turn.detachedShells?.delete(id) ? `${id}_result` : id
    if (!turn.openShells?.delete(id)) this.callNativeTool(turn, resultID, name, input)
    this.emitPart(turn, { type: "tool-result", toolCallId: ACP_NATIVE_TOOL_ID_PREFIX + resultID, toolName: name, result, isError, dynamic: true, providerMetadata: ACP_TOOL_METADATA })
    // Each edit renderer accepts a single file.
    const extraDiffs = usesDiff ? diffs.slice(1) : diffs
    for (const diff of extraDiffs) {
      const diffId = `acp_diff_${++turn.partSeq}_${id}`
      this.callNativeTool(turn, diffId, "edit", nativeEditInput(diff))
      this.emitPart(turn, {
        type: "tool-result",
        toolCallId: ACP_NATIVE_TOOL_ID_PREFIX + diffId,
        toolName: "edit",
        result: diff.path,
        isError: false,
        dynamic: true,
        providerMetadata: ACP_TOOL_METADATA,
      })
    }

    // OpenCode 的通用工具行只显示部分参数，完整详情放在思考块里。
    if (display.mcp || (display.generic && (!message || isError))) {
      this.emitReasoning(turn, nativeToolDetails(update, display, result, isError))
    }
  }

  /** Hides agy's ask_question call; OpenCode's native question tool replaces it. */
  private settleNativeToolForUserInput(turn: ActiveTurn, id: string): void {
    turn.activeNativeTools.delete(id)
    turn.ignoredNativeToolIds.add(id)
  }

  private detachShellCards(turn: ActiveTurn): void {
    for (const id of turn.openShells ?? []) {
      this.closeOpenBlocks(turn)
      const detached = turn.detachedShells ??= new Set()
      detached.add(id)
      const result = { type: "content", value: [{ type: "text", text: "Command still running in AGY at the end of this step." }] }
      this.emitPart(turn, { type: "tool-result", toolCallId: ACP_NATIVE_TOOL_ID_PREFIX + id, toolName: "shell", result, isError: false, dynamic: true, providerMetadata: ACP_TOOL_METADATA })
    }
    turn.openShells?.clear()
  }

  private watchBackgroundShells(s: BridgeSession, acpID: string): void {
    this.backgroundShells.watch(s.sessionID, acpID, () => !!s.activeTurn, (task, end) => {
      if (s.acpSessionId !== acpID) return
      const tasks = s.backgroundTasks ??= new Map()
      tasks.set(task.taskID, !end)
      const turn = s.activeTurn
      // 启动记录只有命令文本，同名命令可能并发执行。等消息提供调用 ID 后才能关联卡片。
      const id = end?.callID
      if (!turn || !id) return
      const tool = turn.activeNativeTools.get(id)
      if (tool?.name !== "run_command") return
      if (turn.detachedShells?.delete(id)) {
        turn.activeNativeTools.delete(id)
        turn.ignoredNativeToolIds.add(id)
      } else {
        this.finishNativeTool(turn, id, tool, end.state !== "completed", `AGY ${task.taskID} ${end.state}.`)
        this.backgroundShells.markDisplayed(s.sessionID, id)
      }
      if (turn.pendingMcpCalls.size) this.tryFlushToolCalls(s, turn)
    })
  }

  private finishPendingNativeTools(turn: ActiveTurn, sessionID?: string): void {
    for (const [id, tool] of turn.activeNativeTools) {
      // 此处当前回复已结束。只提示后台存在相同命令，不推断它的任务编号。
      if (sessionID && tool.name === "run_command" && this.backgroundShells.hasCommand(sessionID, nativeToolDisplay(tool).input.command)) {
        if (!turn.detachedShells?.has(id)) this.finishNativeTool(turn, id, tool, false, "Running in background (AGY).")
        continue
      }
      if (turn.detachedShells?.has(id)) {
        this.finishNativeTool(turn, id, tool, false, "AGY has not reported a final status for this command.")
        continue
      }
      if (tool.status === "completed") {
        this.finishNativeTool(turn, id, tool, false)
        continue
      }
      this.finishNativeTool(turn, id, tool, true, "ACP did not report a final status for this tool call.")
    }
  }

  private finalizeTurnStop(s: BridgeSession, turn: ActiveTurn, usage = buildUsage(turn.promptResult?.usage, s.lastContextUsed)): void {
    if (turn.flushTimer) {
      clearTimeout(turn.flushTimer)
      turn.flushTimer = undefined
    }
    for (const call of turn.pendingMcpCalls.values()) {
      if (!call.resolved) {
        call.resolved = true
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
        call.resolve({
          content: [{ type: "text", text: "Turn ended before OpenCode tool dispatch." }],
          isError: true,
        })
      } else {
        try {
          call.abortCleanup?.()
        } catch {}
        call.abortCleanup = undefined
      }
    }
    turn.pendingMcpCalls.clear()
    turn.dispatchedCallIds.clear()

    this.finishPendingNativeTools(turn, s.sessionID)
    this.closeOpenBlocks(turn)

    const stopReason = turn.promptResult?.stopReason
    const unified: LanguageModelV3FinishReason["unified"] =
      stopReason === "max_tokens" ? "length" : "stop"

    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified, raw: stopReason ?? "end_turn" },
      usage,
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })

    const ctrl = this.detachController(turn)
    try {
      ctrl?.close()
    } catch {}
    if (s.activeTurn === turn) {
      s.activeTurn = undefined
    }
    if (!s.auxiliary) this.notifyChanged(s.sessionID)
  }

  private async finishTurnWithUsage(s: BridgeSession, turn: ActiveTurn): Promise<void> {
    const prompt = turn.promptRequest
    const controller = turn.controller
    const ownsStream = () => s.activeTurn === turn && turn.promptRequest === prompt && turn.controller === controller && !turn.interrupted
    if (turn.steerBoundary?.pending) await turn.steerBoundary.pending
    if (turn.subagentCards?.size) await Promise.all(turn.subagentCards)
    if (turn.openShells?.size || turn.detachedShells?.size) await this.backgroundShells.refresh(s.sessionID)
    if (!controller || !ownsStream() || turn.usageRecording) return
    const usage = buildUsage(turn.promptResult?.usage, s.lastContextUsed)
    const split = splitContextUsage(usage, s.lastContextUsed)
    const prior = turn.supersededUsage
    const earlier = split ? addUsage(prior, split.earlier) : prior
    if (!earlier || usageTotal(earlier) <= 0) {
      this.finalizeTurnStop(s, turn, usage)
      return
    }

    const recording = { key: ACP_USAGE_RECORDING_PREFIX + randomUUID(), sessionID: s.sessionID, usage: earlier, started: false }
    const settled = this.recordAdditionalUsage(recording).then((recorded) => {
      if (!ownsStream()) return
      this.finalizeTurnStop(s, turn, recorded ? split?.context ?? usage : addUsage(prior, usage))
    })
    turn.usageRecording = { recording, settled }
    await settled
  }

  private async recordAdditionalUsage(recording: UsageRecording): Promise<boolean> {
    // OpenCode 的会话 generate 会累计用量但不写对话历史，本地适配器直接返回用量。
    const { key, sessionID } = recording
    this.usageRecordings.set(key, recording)
    try {
      const result = await Effect.runPromise(this.ctx.session.generate({ sessionID: sessionID as OpenCodeSessionID, prompt: key }))
      return result.text === key
    } catch {
      return false
    } finally {
      this.usageRecordings.delete(key)
    }
  }

  private createImmediateTextStream(
    text: string,
    rawFinish: string,
    usage = buildUsage(),
  ): ReadableStream<LanguageModelV3StreamPart> {
    // Local harness statuses (cooldown blocks, restarts, missing CLI), not
    // turns that ran through `agy acp`. Tagged with a localStatus marker so
    // hasUnseenNonAcpAssistantHistory skips them: they are neither a completed
    // ACP handoff checkpoint nor a foreign model turn.
    const id = "t_1"
    const localMeta = { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } } as const
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        controller.enqueue({
          type: "text-start",
          id,
          ...localMeta,
        })
        controller.enqueue({ type: "text-delta", id, delta: text })
        controller.enqueue({
          type: "text-end",
          id,
          ...localMeta,
        })
        controller.enqueue({
          type: "finish",
          finishReason: { unified: "stop", raw: rawFinish },
          usage,
          ...localMeta,
        })
        controller.close()
      },
    })
  }

  private async applyModelTarget(s: BridgeSession, proc: AcpProcess, acpSessionId: string, modelID: string, variant?: string): Promise<void> {
    const target = resolveAcpModelTarget(this.catalog, modelID, variant)
    if (s.lastModelId === target.acpModelId) return
    try {
      await proc.setModel(acpSessionId, target.acpModelId)
    } catch {
      await proc.setConfigOption(acpSessionId, "model", target.baseModelId).catch(() => {})
      if (target.thoughtLevel) await proc.setConfigOption(acpSessionId, "thought_level", target.thoughtLevel).catch(() => {})
    }
    if (s.proc === proc && s.acpSessionId === acpSessionId && !s.resetLock) {
      s.lastModelId = target.acpModelId
    }
  }

  private startTurnPrompt(s: BridgeSession, turn: ActiveTurn, proc: AcpProcess, acpSessionId: string, blocks: readonly AcpContentBlock[], steer?: { inputs: readonly AcpUserInput[]; afterQuestion: boolean }): void {
    const previous = steer ? turn.promptRequest : undefined
    const request = steer
      ? this.sendSteeringPrompt(s, turn, proc, acpSessionId, blocks, steer, previous)
      : proc.prompt(acpSessionId, blocks)

    let priorUsage: Promise<void> | undefined
    if (previous && !turn.promptSettled) {
      // agy ends the old RPC as soon as the new one takes over, even if the
      // running native tool is still active. Only the new RPC may close the stream.
      turn.awaitingTakeover = true
      priorUsage = previous.then((result) => {
        turn.supersededUsage = addUsage(turn.supersededUsage, buildUsage(result.usage))
      }, () => {}).then(() => {
        if (turn.promptRequest === request) {
          turn.awaitingTakeover = false
          this.parkForSteering(s)
        }
      })
    } else if (steer && turn.promptResult) {
      turn.supersededUsage = addUsage(turn.supersededUsage, buildUsage(turn.promptResult.usage))
    }
    turn.promptRequest = request
    turn.promptSettled = false
    turn.promptResult = undefined

    const previousSettlement = s.settlingPrompt
    const tracked = Promise.all([previousSettlement, request.then(() => {}, () => {})]).then(() => {
      if (s.settlingPrompt === tracked) s.settlingPrompt = undefined
    })
    s.settlingPrompt = tracked

    const ownsTurn = () => s.activeTurn === turn && turn.promptRequest === request && !turn.interrupted && !turn.abortedOnApiError && !this.disposed
    void request.then(async (result) => {
      if (priorUsage) await priorUsage
      if (!ownsTurn()) return
      if (turn.compactionID && result.stopReason !== "cancelled" && s.compaction?.id === turn.compactionID && !s.compaction.seeded) {
        s.compaction = { id: turn.compactionID, seeded: true }
        await this.runStorageSet(s.sessionID, acpSessionId, s.compaction).catch(() => {})
        if (!ownsTurn()) return
      }
      turn.promptSettled = true
      turn.promptResult = result
      s.lastError = null
      if (turn.flushTimer) clearTimeout(turn.flushTimer)
      turn.flushTimer = undefined
      if (turn.dispatchedCallIds.size === 0 && turn.controller) await this.finishTurnWithUsage(s, turn)
    }, (reason: unknown) => {
      if (!ownsTurn()) return
      turn.promptSettled = true
      const error = reason instanceof Error ? reason : new Error(String(reason))
      turn.promptError = error
      turn.subagentAbort?.abort()
      if (API_ERROR_ABORT_PATTERN.test(error.message)) {
        turn.abortedOnApiError = true
        if (isGlobalBreakerError(error.message)) {
          const rec = this.tripCircuitBreaker(error.message, "global")
          s.lastError = rec.reason
          void this.runStorageRemove(s.sessionID)
          this.intentionallyDisposed.add(proc)
          this.activeProcs.delete(proc)
          if (s.proc === proc) {
            s.proc = undefined
            s.acpSessionId = undefined
          }
          s.lastModelId = undefined
          s.lastModeApplied = undefined
          s.settlingPrompt = undefined
          proc.killImmediate()
          this.finishTurnCleanStop(s, turn, `Antigravity ACP halted immediately after upstream API error to prevent retry loops:\n${error.message}`, "api_error_halted")
        } else {
          const pool = quotaBucketForModel(s.lastModelId ?? "")
          const rec = this.tripCircuitBreaker(error.message, pool)
          s.lastError = rec.reason
          if (!proc.isClosed) proc.notifyCancel(acpSessionId)
          this.finishTurnCleanStop(s, turn, `Antigravity ACP halted this turn on a quota error (60s cooldown for this model pool — other model pools are unaffected, switch models to continue immediately):\n${error.message}`, "quota_cooldown")
        }
        this.notifyChanged(s.sessionID)
        return
      }

      if (turn.awaitingTakeover && !proc.isClosed) proc.notifyCancel(acpSessionId)
      if (turn.flushTimer) clearTimeout(turn.flushTimer)
      turn.flushTimer = undefined
      for (const call of turn.pendingMcpCalls.values()) {
        call.abortCleanup?.()
        call.abortCleanup = undefined
        if (call.resolved) continue
        call.resolved = true
        call.resolve({ content: [{ type: "text", text: error.message }], isError: true })
      }
      turn.pendingMcpCalls.clear()
      turn.dispatchedCallIds.clear()
      s.lastError = error.message
      if (turn.controller) {
        this.finishControllerWithError(turn, error)
        s.activeTurn = undefined
      }
      this.notifyChanged(s.sessionID)
    })
  }

  private async sendSteeringPrompt(s: BridgeSession, turn: ActiveTurn, proc: AcpProcess, acpSessionId: string, blocks: readonly AcpContentBlock[], steer: { inputs: readonly AcpUserInput[]; afterQuestion: boolean }, previous?: Promise<AcpPromptResult>): Promise<AcpPromptResult> {
    const send = () => {
      if (s.activeTurn !== turn || turn.interrupted) throw new Error("Antigravity turn was interrupted")
      s.lastContextUsed = undefined
      const request = proc.prompt(acpSessionId, blocks)
      this.markInputsSent(s, turn, steer.inputs)
      return request
    }
    // agy can accept a prompt just after a question update without settling
    // that request. Send question continuations once the original RPC ends.
    if (steer.afterQuestion || proc.awaitingInteraction) {
      await previous
      return send()
    }
    try {
      return await send()
    } catch (error) {
      if (!previous || !(error instanceof Error) || !STEERING_INTERACTION_ERROR.test(error.message)) throw error
      // The interaction reply can cross the prompt on the server. This error
      // confirms the input was refused, so it is safe to send once after the old turn.
      await previous
      return send()
    }
  }

  private async streamAuxiliaryRequest(sessionID: string, modelID: string, variant: string | undefined, options: LanguageModelV3CallOptions): Promise<ReadableStream<LanguageModelV3StreamPart>> {
    // Background summaries can run alongside a primary turn with the same OpenCode session ID.
    const s: BridgeSession = { sessionID, auxiliary: true, cwd: this.defaultCwd, mode: "default", codeModeEnabled: false, lastError: null, startGeneration: 0 }
    options.abortSignal?.throwIfAborted()
    const { proc, acpSessionId } = await this.ensureAcpSession(s)
    const dispose = async () => {
      if (!this.activeProcs.delete(proc)) return
      this.intentionallyDisposed.add(proc)
      await proc.dispose().catch(() => {})
    }
    try {
      options.abortSignal?.throwIfAborted()
      await this.applyModelTarget(s, proc, acpSessionId, modelID, variant)
      if (this.disposed) throw new PluginDisposedError()
      const prompt = buildTextOnlyHandoffPromptBlocks(options.prompt, { openCodeSessionID: options.headers?.["x-opencode-session-id"] })
      const turn: ActiveTurn = {
        bufferedParts: [],
        partSeq: 0,
        activeNativeTools: new Map(),
        ignoredNativeToolIds: new Set(),
        toolDisplay: "reasoning",
        pendingMcpCalls: new Map(),
        dispatchedCallIds: new Set(),
        promptSettled: false,
      }
      s.activeTurn = turn
      return this.createBoundStream(s, turn, options.abortSignal, () => {
        void proc.prompt(acpSessionId, prompt).then((result) => {
          if (s.activeTurn !== turn) return
          if (options.headers?.["x-opencode-request-kind"] === "compaction" && result.stopReason === "cancelled") {
            throw new Error("Antigravity compaction was cancelled.")
          }
          turn.promptResult = result
          this.finalizeTurnStop(s, turn)
        }).catch((error) => {
          if (s.activeTurn !== turn) return
          s.activeTurn = undefined
          this.finishControllerWithError(turn, error instanceof Error ? error : new Error(String(error)))
        }).finally(dispose)
      }, async (reason) => {
        await this.interruptTurn(s, reason)
        await dispose()
      })
    } catch (error) {
      await dispose()
      throw error
    }
  }

  createLanguageModel(modelID: string): LanguageModelV3 {
    const bridge = this
    return {
      specificationVersion: "v3",
      provider: ACP_PROVIDER_ID,
      modelId: modelID,
      supportedUrls: {},
      async doGenerate(options: LanguageModelV3CallOptions) {
        const { stream } = await this.doStream({ ...options, headers: { "x-opencode-request-kind": "generate", ...options.headers } })
        const reader = stream.getReader()
        const texts: string[] = []
        const reasonings: string[] = []
        let finishReason: LanguageModelV3FinishReason = { unified: "stop", raw: "stop" }
        let usage: LanguageModelV3Usage = buildUsage()

        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value.type === "text-delta") texts.push(value.delta)
          else if (value.type === "reasoning-delta") reasonings.push(value.delta)
          else if (value.type === "finish") {
            finishReason = value.finishReason
            usage = value.usage
          } else if (value.type === "error") {
            throw value.error
          }
        }
        const content: LanguageModelV3Content[] = []
        if (reasonings.length > 0) content.push({ type: "reasoning", text: reasonings.join("") })
        if (texts.length > 0) content.push({ type: "text", text: texts.join("") })
        return {
          content,
          finishReason,
          usage,
          warnings: [],
        }
      },
      async doStream(options: LanguageModelV3CallOptions) {
        const hdrs = options.headers ?? {}
        const sessionID = String(hdrs["x-opencode-session-id"] ?? "__default__")
        const requestKind = hdrs["x-opencode-request-kind"] ?? "primary"
        if (isAcpSubagentSession(sessionID)) {
          const runID = options.providerOptions?.[ACP_PROVIDER_ID]?.[ACP_SUBAGENT_RUN_OPTION]
          const stream = requestKind === "primary" ? await bridge.subagents.restoreStream(sessionID, typeof runID === "string" ? runID : undefined, options.abortSignal) : undefined
          return { stream: stream ?? bridge.createImmediateTextStream("This session displays the Antigravity subagent transcript. Send follow-up instructions from the parent session.", "acp_subagent_readonly") }
        }
        const usageKey = options.providerOptions?.[ACP_PROVIDER_ID]?.[ACP_USAGE_RECORDING_OPTION]
        if (typeof usageKey === "string") {
          const record = bridge.usageRecordings.get(usageKey)
          if (requestKind !== "generate" || !record || record.sessionID !== sessionID) throw new Error("ACP usage recording is no longer active.")
          record.started = true
          return { stream: bridge.createImmediateTextStream(record.key, "acp_usage", record.usage) }
        }
        if (bridge.disposed) {
          return {
            stream: bridge.createImmediateTextStream(
              "Antigravity ACP plugin was disabled or reloaded. Send a new message to continue.",
              "plugin_disposed",
            ),
          }
        }
        const variant = String(hdrs["x-opencode-variant"] ?? "") || undefined
        const { prompt, users: promptUsers, boundary } = readAcpUserInputs(options, ACP_PROVIDER_ID)
        const subagentNotice = options.providerOptions?.[ACP_PROVIDER_ID]?.[ACP_SUBAGENT_NOTICE_OPTION] === true
        options = { ...options, prompt }
        if (requestKind !== "primary") {
          await bridge.loadPersistedCooldown()
          const cooldown = bridge.cooldownForModel(modelID)
          if (cooldown) throw new Error(`Antigravity ACP cooldown active: ${cooldown.reason}`)
          return { stream: await bridge.streamAuxiliaryRequest(sessionID, modelID, variant, options) }
        }
        const compactionID = options.providerOptions?.[ACP_PROVIDER_ID]?.[ACP_COMPACTION_ID_OPTION]
        const checkpoint = promptUsers.find(({ id }) => id === compactionID)
        const checkpointIndex = checkpoint ? prompt.indexOf(checkpoint.message) : -1
        const users = checkpoint ? promptUsers.slice(promptUsers.indexOf(checkpoint) + 1) : promptUsers
        if (checkpoint) options = { ...options, prompt: prompt.slice(checkpointIndex + 1) }
        const s = bridge.getOrCreateSession(sessionID)
        s.hostModelID = modelID
        await bridge.waitForInboxDeliveries(sessionID, users)
        const existingTurn = s.activeTurn
        const inbox = bridge.inboxInputs.get(sessionID)
        const steers = users.filter(({ id }) => {
          const item = inbox?.get(id)
          return item?.delivered && item.delivery === "steer" && !existingTurn?.seenInputs?.has(id)
        })
        const current = users.at(-1)
        const inputs = steers.length ? users.filter((input) => input === current || steers.includes(input)) : []

        if (existingTurn && !existingTurn.interrupted && (!checkpoint || existingTurn.compactionID === checkpoint.id)) {
          const matchedResults = extractToolResultsFromPrompt(
            options.prompt,
            existingTurn.dispatchedCallIds,
          )
          const sameModel = s.lastModelId === resolveAcpModelTarget(bridge.catalog, modelID, variant).acpModelId
          const steerProc = sameModel && !s.proc?.isClosed ? s.proc : undefined
          const steerSession = s.acpSessionId
          const canSteer = steerProc && steerSession && steers.length > 0 && !existingTurn.promptError
          if (matchedResults.size > 0 || (existingTurn.parkedForSteer && (canSteer || ((boundary || subagentNotice) && sameModel)))) {
            const stream = bridge.createBoundStream(s, existingTurn, options.abortSignal, (controller) => {
              existingTurn.parkedForSteer = false
              while (existingTurn.bufferedParts.length > 0) {
                controller.enqueue(existingTurn.bufferedParts.shift()!)
              }

              const afterQuestion = [...matchedResults.keys()].some((id) => existingTurn.pendingMcpCalls.get(id)?.mcpName === OPENCODE_QUESTION_TOOL)

              // Deliver results before Steer so agy can resume a tool or question it is waiting on.
              for (const callId of [...existingTurn.dispatchedCallIds]) {
                existingTurn.dispatchedCallIds.delete(callId)
                const pending = existingTurn.pendingMcpCalls.get(callId)
                if (!pending) continue
                existingTurn.pendingMcpCalls.delete(callId)
                if (!pending.resolved) {
                  pending.resolved = true
                  try {
                    pending.abortCleanup?.()
                  } catch {}
                  pending.abortCleanup = undefined
                  const res = matchedResults.get(callId) ?? {
                    text: "Tool result missing for " + callId,
                    isError: true,
                  }
                  pending.resolve({
                    content: [{ type: "text", text: res.text }],
                    isError: res.isError,
                  })
                } else {
                  try {
                    pending.abortCleanup?.()
                  } catch {}
                  pending.abortCleanup = undefined
                }
              }

              if (canSteer) {
                const blocks = steers.flatMap(({ message }) => buildThinAcpPromptBlocks([message]))
                if (existingTurn.promptSettled) bridge.finishPendingNativeTools(existingTurn, sessionID)
                bridge.startTurnPrompt(s, existingTurn, steerProc, steerSession, blocks, { inputs: steers, afterQuestion })
              }

              if (existingTurn.promptSettled) {
                if (existingTurn.promptError) {
                  bridge.finishControllerWithError(existingTurn, existingTurn.promptError)
                  s.activeTurn = undefined
                } else {
                  void bridge.finishTurnWithUsage(s, existingTurn)
                }
              } else if (!existingTurn.flushTimer && existingTurn.pendingMcpCalls.size > 0) {
                bridge.scheduleFlushToolCalls(s, existingTurn)
              }
              bridge.parkForSteering(s)
            })
            return { stream }
          }

          if (subagentNotice) return { stream: bridge.createImmediateTextStream("", "acp_subagent_notice") }
          // Mismatched turn (user interrupted & sent new prompt): tear down stale activeTurn
          await bridge.handleInterrupt(sessionID, "Superseded by new prompt")
        } else if (existingTurn) {
          await bridge.handleInterrupt(sessionID, "Superseded by new prompt")
        }

        if (boundary && !users.some(({ id }) => inbox?.has(id))) {
          return { stream: bridge.createImmediateTextStream("", "steer_boundary") }
        }
        if (subagentNotice) return { stream: bridge.createImmediateTextStream("", "acp_subagent_notice") }

        if (isSyntheticRestartAfterError(options.prompt)) {
          return {
            stream: bridge.createImmediateTextStream(
              "Skipped auto-resume after server restart because the previous Antigravity turn halted on an API error. Send a new message when ready.",
              "restart_skipped",
            ),
          }
        }

        await bridge.loadPersistedCooldown()

        // Per-pool breaker: the global cooldown blocks everything, otherwise
        // only the current turn's quota pool is gated — switching pools works
        // with zero lockout.
        const activeCooldown = bridge.cooldownForModel(modelID)
        if (activeCooldown) {
          const secs = Math.ceil((activeCooldown.until - Date.now()) / 1000)
          return {
            stream: bridge.createImmediateTextStream(
              `Antigravity ACP cooldown active (${secs}s remaining) after upstream API error (${activeCooldown.reason}) to protect your account from retry loops.`,
              "circuit_open",
            ),
          }
        }

        // A real turn is starting on this session: it is no longer an idle
        // warmed session, so drop it from the LRU pool (eviction only bounds
        // sessions that never ran a turn).
        bridge.untrackWarmedIdle(sessionID)

        // Foreground reservation: protects `s.proc` from idle-LRU eviction
        // while ensureAcpSession / setModel await. Released once s.activeTurn
        // is installed (which then protects the session) or on early exit.
        if (s.startingCompactionRequest || (checkpoint && s.foregroundCount)) {
          return { stream: bridge.createImmediateTextStream("Another Antigravity request is starting in this session.", "acp_compaction_starting") }
        }
        if (checkpoint) s.startingCompactionRequest = true
        s.foregroundCount = (s.foregroundCount ?? 0) + 1
        try {
          // A quota-cancelled prompt resolves asynchronously server-side; don't
        // fire a new prompt on the same live proc until the previous one has
        // settled. `s.settlingPrompt` stays installed as the shared recovery
        // barrier until the cancelled prompt settles OR the wedged proc is
        // replaced (including storage cleanup) — it is never cleared before
        // awaiting, so concurrent follow-ups all join the same barrier instead
        // of racing past it. Bounded wait — a wedged proc is torn down instead.
        // The wait is tied to the exact proc + startGeneration that owned the
        // prompt: only that owner is disposed, and only if still current.
        const settling = s.settlingPrompt
        const settlingProc = s.proc
        const settlingGeneration = s.startGeneration
        if (settling) {
          let settleTimer: ReturnType<typeof setTimeout> | undefined
          const hung = await Promise.race([
            settling.then(
              () => false,
              () => false,
            ),
            new Promise<true>((resolve) => {
              settleTimer = setTimeout(() => resolve(true), SETTLING_PROMPT_TIMEOUT_MS)
            }),
          ])
          if (settleTimer) clearTimeout(settleTimer)
          if (hung) {
            if (
              settlingProc &&
              !settlingProc.isClosed &&
              s.proc === settlingProc &&
              s.startGeneration === settlingGeneration &&
              s.settlingPrompt === settling
            ) {
              bridge.intentionallyDisposed.add(settlingProc)
              bridge.activeProcs.delete(settlingProc)
              s.proc = undefined
              s.acpSessionId = undefined
              // Drop cached model/mode targets so the replacement proc below
              // is (re)configured instead of inheriting the wedged state.
              s.lastModelId = undefined
              s.lastModeApplied = undefined
              s.lastError =
                "Previous Antigravity prompt did not settle in time; started a fresh session."
              // Await the removal so the replacement session below never
              // resumes the wedged id, even if storage is slow.
              await bridge.runStorageRemove(sessionID)
              try {
                await settlingProc.dispose()
              } catch {}
              // Replaced (including storage cleanup): release the barrier.
              if (s.settlingPrompt === settling) s.settlingPrompt = undefined
            }
          }
          // Settled path: the tracked prompt clears `s.settlingPrompt` itself
          // on settle; the barrier stays until it does, so a concurrent
          // follow-up still joins it rather than racing past.
        }

        // The settling prompt may have tripped a pool breaker while we waited:
        // recheck AFTER the barrier (and before ensureAcpSession) so the
        // follow-up is blocked for that pool while unrelated pools proceed.
        {
          const postSettleCooldown = bridge.cooldownForModel(modelID)
          if (postSettleCooldown) {
            const secs = Math.ceil((postSettleCooldown.until - Date.now()) / 1000)
            return {
              stream: bridge.createImmediateTextStream(
                `Antigravity ACP cooldown active (${secs}s remaining) after upstream API error (${postSettleCooldown.reason}) to protect your account from retry loops.`,
                "circuit_open",
              ),
            }
          }
        }

        // T3-Code-style create_with_handoff (v0.2.0): never hit a thread lock.
        // Normal ACP-to-ACP flow (no unseen non-ACP turns) uses the raw thin
        // prompt; switching back after normal-model turns starts a fresh agy
        // session on the SAME live proc (no respawn/re-auth) and sends a
        // plain-text-only handoff (no tool/reasoning replay).
        const needsCompaction = checkpoint ? await bridge.prepareCompactionHandoff(s, checkpoint.id) : false
        const needsHandoff = hasUnseenNonAcpAssistantHistory(options.prompt)
        if (needsHandoff && !needsCompaction) {
          await bridge.softResetForHandoff(sessionID, checkpoint?.id)
        }

        let ensured: { proc: AcpProcess; acpSessionId: string; freshSession: boolean }
        try {
          ensured = await bridge.ensureAcpSession(s)
        } catch (err) {
          if (err instanceof PluginDisposedError || bridge.disposed) {
            return {
              stream: bridge.createImmediateTextStream(
                "Antigravity ACP plugin was disabled or reloaded. Send a new message to continue.",
                "plugin_disposed",
              ),
            }
          }
          if (err instanceof AgyNotFoundError || (err as NodeJS.ErrnoException)?.code === "ENOENT") {
            const msg = err instanceof Error ? err.message : String(err)
            s.lastError = msg
            bridge.notifyChanged(sessionID)
            return {
              stream: bridge.createImmediateTextStream(msg, "agy_unavailable"),
            }
          }
          throw err
        }
        let { proc, acpSessionId, freshSession } = ensured
        let ensuredGeneration = s.startGeneration

        await bridge.applyModelTarget(s, proc, acpSessionId, modelID, variant)

        // A resetSession landing during setModel disposes `proc` and clears the
        // session: revalidate BEFORE installing s.activeTurn or calling
        // proc.prompt. If the session moved on, retry setup with the current
        // session rather than prompting a disposed process.
        const isStaleInstall = (): boolean =>
          proc.isClosed ||
          s.resetLock !== undefined ||
          s.startGeneration !== ensuredGeneration ||
          (s.proc !== undefined && s.proc !== proc) ||
          (s.acpSessionId !== undefined && s.acpSessionId !== acpSessionId)
        if (isStaleInstall()) {
          const retry = await bridge.ensureAcpSession(s)
          proc = retry.proc
          acpSessionId = retry.acpSessionId
          freshSession = freshSession || retry.freshSession
          ensuredGeneration = s.startGeneration
          await bridge.applyModelTarget(s, proc, acpSessionId, modelID, variant)
          if (isStaleInstall()) {
            throw new StaleAcpStartError()
          }
        }

        // T3-Code-style create_with_handoff: plain-text-only history when
        // switching back after normal-model turns, else raw thin prompt.
        // Zero outer system prompt, zero tool schemas, zero tool/reasoning replay.
        // Fallback: if session/resume failed on an existing ACP thread, the fresh
        // session/new owns no history — hand off prior turns as plain text so the
        // earlier conversation isn't silently lost. Brand-new conversations (a
        // single user turn, nothing prior) stay on the raw thin prompt.
        // pendingFreshHandoff covers the warm path: the fresh install happened
        // in an earlier call, so this turn consumes the flag to restore history.
        const nonSystemTurnCount = options.prompt.filter((m) => m.role !== "system").length
        const hadPendingFresh = s.pendingFreshHandoff === true
        const hadFreshStart = freshSession || hadPendingFresh
        s.pendingFreshHandoff = undefined
        if (hadPendingFresh && !freshSession) {
          // Warm-installed fresh session deferred its storage write: persist
          // now that the first real turn consumed the handoff flag.
          await bridge.runStorageSet(sessionID, acpSessionId, s.compaction).catch(() => {})
          if (isStaleInstall()) throw new StaleAcpStartError()
        }
        const promptBlocks =
          needsHandoff || ((needsCompaction || hadFreshStart) && nonSystemTurnCount > 1)
            ? buildTextOnlyHandoffPromptBlocks(options.prompt, {
              currentUsers: inputs.length > 0 ? inputs.map(({ message }) => message) : undefined,
              openCodeSessionID: hdrs["x-opencode-session-id"],
            })
            : inputs.length > 0 ? inputs.flatMap(({ message }) => buildThinAcpPromptBlocks([message])) : buildThinAcpPromptBlocks(options.prompt)
        const seedCheckpoint = checkpoint && (needsCompaction || needsHandoff || hadFreshStart) ? checkpoint : undefined
        if (seedCheckpoint) {
          s.compaction = { id: seedCheckpoint.id, seeded: false }
          // Keep the replacement ID resumable even if the plugin reloads before AGY finishes the first prompt.
          await bridge.runStorageSet(sessionID, acpSessionId, s.compaction)
          if (isStaleInstall()) throw new StaleAcpStartError()
          promptBlocks.unshift(...buildThinAcpPromptBlocks([seedCheckpoint.message]))
        }

        const turn: ActiveTurn = {
          bufferedParts: [],
          partSeq: 0,
          activeNativeTools: new Map(),
          ignoredNativeToolIds: new Set(),
          toolDisplay: "blocks",
          pendingMcpCalls: new Map(),
          dispatchedCallIds: new Set(),
          promptSettled: false,
          compactionID: checkpoint?.id,
          seenInputs: new Set(),
        }
        s.lastContextUsed = undefined
        s.activeTurn = turn
        bridge.watchBackgroundShells(s, acpSessionId)
        bridge.notifyChanged(sessionID)

        const stream = bridge.createBoundStream(s, turn, options.abortSignal, () => {
          if (s.pendingNewSessionID === acpSessionId) {
            const id = `session_new_${acpSessionId}`
            bridge.callNativeTool(turn, id, NEW_SESSION_TOOL, { id: acpSessionId })
            bridge.emitPart(turn, {
              type: "tool-result",
              toolCallId: ACP_NATIVE_TOOL_ID_PREFIX + id,
              toolName: NEW_SESSION_TOOL,
              result: { type: "content", value: [{ type: "text", text: acpSessionId }] },
              isError: false,
              dynamic: true,
              providerMetadata: ACP_TOOL_METADATA,
            })
            s.pendingNewSessionID = undefined
          }
          bridge.markInputsSent(s, turn, users)
          bridge.startTurnPrompt(s, turn, proc, acpSessionId, promptBlocks)
          bridge.parkForSteering(s)
        })

        return { stream }
        } finally {
          if (checkpoint) s.startingCompactionRequest = undefined
          s.foregroundCount = Math.max(0, (s.foregroundCount ?? 1) - 1)
        }
      },
    }
  }
}
