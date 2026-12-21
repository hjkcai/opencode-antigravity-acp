import { posix } from "node:path"
import type { AcpSessionUpdate } from "./acp-client.js"

export const ACP_MCP_CALL = "call_mcp_tool"
export const ACP_GENERIC_TOOL = "Tool"
const MCP_NAME = /^[a-zA-Z0-9_.-]+$/

const TOOL_ALIASES = {
  read: "read", read_file: "read", view_file: "read", view_file_outline: "read",
  write: "write", write_file: "write", write_to_file: "write", create_file: "write",
  edit: "edit", edit_file: "edit", replace_file_content: "edit", multi_replace_file_content: "edit", apply_patch: "edit",
  run_command: "shell", shell: "shell", bash: "shell", execute: "shell", execute_command: "shell",
  grep: "grep", grep_search: "grep", search: "grep", search_files: "grep",
  glob: "glob", find_by_name: "glob", find_files: "glob",
  list: "list", ls: "list", list_dir: "list", list_directory: "list",
  search_web: "websearch", web_search: "websearch", websearch: "websearch",
  web_fetch: "webfetch", webfetch: "webfetch", read_url_content: "webfetch", fetch_url: "webfetch", browse_url: "webfetch",
  task: "subagent", subagent: "subagent", spawn_subagent: "subagent", run_subagent: "subagent", invoke_subagent: "subagent",
  update_steps: "todowrite",
} as const

const KIND_TO_TOOLS = {
  read: ["read"],
  edit: ["write", "edit"],
  execute: ["shell"],
  search: ["grep"],
  fetch: ["webfetch"],
} as const

const ACP_STEP_STATUSES = {
  pending: "pending",
  in_progress: "in_progress",
  done: "completed",
  skipped: "cancelled",
  failed: "cancelled",
} as const

type NativeTool = (typeof TOOL_ALIASES)[keyof typeof TOOL_ALIASES]

interface AcpDiff {
  readonly path: string
  readonly oldText: string | null
  readonly newText: string | null
}

type DisplayContent = { type: "text"; text: string } | { type: "file"; uri: string; mime: string; name?: string }
type DisplayResult = string | { type: "content"; value: DisplayContent[] }
type ToolDisplay = { name: string; input: Record<string, unknown>; usesDiff?: boolean; mcp?: { name: string; args: unknown }; generic?: { name: string; args?: unknown } }

export function mergeToolUpdate(previous: AcpSessionUpdate | undefined, update: AcpSessionUpdate): AcpSessionUpdate {
  const rawInput = update.rawInput === undefined ? update.args : update.rawInput
  return {
    ...previous,
    ...update,
    name: previous?.name || update.name,
    kind: update.kind ?? previous?.kind,
    title: update.title ?? previous?.title,
    status: update.status ?? previous?.status,
    locations: update.locations ?? previous?.locations,
    rawInput: rawInput ?? previous?.rawInput,
    args: undefined,
    rawOutput: update.rawOutput ?? previous?.rawOutput,
    content: update.content ?? previous?.content,
  }
}

export function isOpenCodeRelay(snapshot: AcpSessionUpdate, latestName?: string): boolean {
  if (latestName?.startsWith("mcp_oc_")) return true
  if (snapshot.name !== ACP_MCP_CALL && latestName !== ACP_MCP_CALL) return false
  return text(record(snapshot.rawInput ?? snapshot.args), "ServerName")?.trim() === "oc"
}

export function nativeToolDisplay(update: AcpSessionUpdate, diff?: AcpDiff): ToolDisplay {
  const name = normalizedToolName(update.name)
  const raw = update.rawInput ?? update.args
  if (name === ACP_MCP_CALL) {
    const input = record(raw)
    const server = text(input, "ServerName")?.trim()
    const tool = text(input, "ToolName")?.trim()
    if (server && tool && MCP_NAME.test(server) && MCP_NAME.test(tool)) {
      const qualifiedName = `${server}.${tool}`
      const args = Object.entries(input).find(([key]) => normalizeField(key) === "arguments")?.[1]
      return { name: "MCP", input: { Name: qualifiedName }, mcp: { name: qualifiedName, args } }
    }
  }

  const kind = update.kind?.toLowerCase()
  const named = ownValue(TOOL_ALIASES, name)
  const candidates: readonly NativeTool[] = named === "websearch"
    ? [named, "webfetch"]
    : named ? [named] : ownValue(KIND_TO_TOOLS, kind) ?? []
  let emptyWrite: Record<string, unknown> | undefined
  let usesDiff = false
  for (const candidate of candidates) {
    const tool = candidate === "write" && diff?.oldText != null ? "edit" : candidate
    const fileDiff = tool === "edit" || tool === "write" ? diff : undefined
    const input = nativeToolInput(tool, update, fileDiff)
    if (!input) continue
    const skillId = tool === "read" && name !== "view_file_outline" ? loadedSkillId(update, input) : undefined
    if (skillId) return { name: "skill", input: { ...input, id: skillId } }
    usesDiff = fileDiff !== undefined
    // The write renderer omits empty files from its file list.
    if (tool === "write" && input.content === "") {
      emptyWrite = input
      break
    }
    return { name: tool, input, usesDiff }
  }

  const genericName = name || kind?.replace(/[^a-z0-9_]+/g, "_") || "tool"
  const displayName = update.name?.trim() || genericName
  return {
    name: ACP_GENERIC_TOOL,
    input: { Name: displayName },
    usesDiff,
    generic: { name: displayName, args: emptyWrite },
  }
}

export function nativeToolDiffs(update: AcpSessionUpdate): AcpDiff[] {
  return Array.isArray(update.content) ? update.content.flatMap((item) => {
    const block = record(item)
    if (block.type !== "diff" || typeof block.path !== "string" || !block.path) return []
    const oldText = typeof block.oldText === "string" ? block.oldText : null
    const newText = typeof block.newText === "string" ? block.newText : null
    if (newText === null && oldText === null) return []
    return [{ path: block.path, oldText, newText }]
  }) : []
}

export function nativeToolOutput(update: AcpSessionUpdate, name: string, isError: boolean): DisplayResult {
  const blocks = Array.isArray(update.content) ? update.content : update.content ? [update.content] : []
  const content = blocks.flatMap(displayContent)
  const raw = update.rawOutput
  const output = record(raw)
  const rawText = typeof raw === "string" ? raw : text(output, "output", "content", "text", "message", "error", "result")
  const stdout = text(output, "stdout") ?? ""
  const stderr = text(output, "stderr") ?? ""
  const exitCode = output.exit_code ?? output.exitCode
  const rawItems = Array.isArray(raw) ? raw : output.files ?? output.matches ?? output.results
  const list = Array.isArray(rawItems) && rawItems.every((item) => typeof item === "string") ? rawItems.join("\n") : undefined
  const args = record(update.rawInput)
  const rawName = normalizedToolName(update.name)
  const generic = name === ACP_GENERIC_TOOL || name.startsWith("acp_")
  const plan = generic && /^(create|write)_plan$/.test(rawName ?? "") ? text(args, "plan", "Plan", "content", "Content") : undefined
  const todos = generic && ["todowrite", "todo_write", "update_todos"].includes(rawName ?? "") ? formatTodos(args.todos ?? args.Todos) : undefined
  const steps = name === "todowrite" ? rawJson(args.steps) : undefined
  if (generic || rawName === ACP_MCP_CALL) {
    const onlyText = rawText !== undefined && Object.keys(output).length === 1
    appendText(content, typeof raw === "string" || onlyText ? rawText : rawJson(raw))
  } else {
    appendText(content, rawText)
    appendText(content, stdout)
    appendText(content, stderr)
    appendText(content, list)
    if (!content.some((item) => item.type === "text") && exitCode === undefined) appendText(content, rawJson(raw))
  }
  appendText(content, plan ?? todos ?? steps)
  if (name === "shell" && typeof exitCode === "number" && exitCode !== 0) {
    const reported = content.some((item) => item.type === "text" && /(?:exit(?:ed)?(?: with)?(?: code)?\s+)-?\d+/i.test(item.text))
    if (!reported) appendText(content, `Exit code ${exitCode}`)
  }
  if (name === "shell") {
    const output = content.filter((item) => item.type === "text").map((item) => item.text)
    const joined = output.reduce((left, right) => left ? left + (left.endsWith("\n") ? "" : "\n") + right : right, "")
    if (joined) content.splice(0, content.length, { type: "text", text: joined }, ...content.filter((item) => item.type === "file"))
  }
  if (isError) {
    const lines = content.map((item) => item.type === "text" ? item.text : `[${item.name ?? item.mime}]`)
    const error = text(output, "error", "message")
    if (error && !lines.some((line) => line.includes(error))) lines.push(error)
    return lines.join("\n") || update.title || "ACP tool failed."
  }
  return { type: "content", value: content.length ? content : [{ type: "text", text: update.title ?? "Completed" }] }
}

export function nativeToolResultText(result: DisplayResult): string {
  return typeof result === "string" ? result : result.value.map((item) => item.type === "text" ? item.text : `[${item.name ?? item.mime}]`).join("\n")
}

export function nativeToolDetails(update: AcpSessionUpdate, display: ToolDisplay, result: DisplayResult, isError: boolean): string {
  const title = escapeSummary(display.mcp?.name ?? update.title ?? update.name ?? display.generic?.name ?? display.name)
  const args = display.mcp
    ? display.mcp.args
    : display.generic
      ? update.rawInput ?? update.args ?? display.generic.args
      : display.input
  const rawOutput = nativeToolResultText(result)
  // 非 MCP 工具沿用旧行为，过滤 nativeToolOutput 填入的 "Completed" 占位；MCP 详情保持与旧版逐字节一致。
  const output = display.mcp ? rawOutput : (isError || rawOutput !== (update.title ?? "Completed") ? rawOutput : "")
  const summary = detailSummary(title, isError, Boolean(display.mcp))
  const sections = [`<details>\n<summary>${summary}</summary>`]
  if (args !== undefined) sections.push(`**Arguments**\n\n${fencedCode(JSON.stringify(args, null, 2), "json")}`)
  if (output) sections.push(`**${isError ? "Error" : "Result"}**\n\n${fencedCode(output, "text")}`)
  sections.push("</details>")
  return `\n\n${sections.join("\n\n")}\n\n`
}

export function nativeEditInput(diff: AcpDiff): Record<string, unknown> {
  return { path: diff.path, oldString: diff.oldText ?? "", newString: diff.newText ?? "" }
}

function normalizedToolName(name: string | undefined): string | undefined {
  return name?.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().replace(/[^a-z0-9_]+/g, "_")
}

function detailSummary(title: string, isError: boolean, mcp: boolean): string {
  if (!mcp && !isError && /^run\s/i.test(title)) return title.replace(/^(r)un(?=\s)/i, (_, r) => `${r}an`)
  return `${title} (${isError ? "failed" : "completed"})`
}

function escapeSummary(value: string): string {
  return value.replace(/\s+/g, " ").trim().replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

function fencedCode(value: string, language: string): string {
  let length = 3
  for (const [run] of value.matchAll(/`{3,}/g)) length = Math.max(length, run.length + 1)
  const fence = "`".repeat(length)
  return `${fence}${language}\n${value}\n${fence}`
}

function loadedSkillId(update: AcpSessionUpdate, input: Record<string, unknown>): string | undefined {
  const args = record(update.rawInput ?? update.args)
  // 只有成功的整文件读取才表示加载；名称来自 Antigravity 路径，避免查询宿主的同名 Skill。
  if (update.status !== "completed" || input.offset !== undefined || input.limit !== undefined || number(args, "EndLine", "EndLineNumber") !== undefined) return
  const path = text(input, "path")
  if (!path) return
  const normalized = posix.normalize(path.replace(/\\/g, "/"))
  return normalized.match(/(?:^|\/)skills\/(?:[^/]+\/)*([^/]+)\/SKILL\.md$/)?.[1]
}

function nativeToolInput(name: NativeTool, update: AcpSessionUpdate, diff?: AcpDiff): Record<string, unknown> | undefined {
  const raw = update.rawInput ?? update.args
  const args = record(raw)
  const location = Array.isArray(update.locations) ? record(update.locations[0]) : {}
  const path = diff?.path ?? text(args, "path", "filePath", "AbsolutePath", "TargetFile", "file", "DirectoryPath", "SearchDirectory", "SearchPath", "TargetDirectory", "cwd") ?? text(location, "path")
  switch (name) {
    case "edit": {
      if (diff) return nativeEditInput(diff)
      const chunks = field(args, Array.isArray, ["ReplacementChunks", "chunks"])
      const replacement = chunks?.length ? record(chunks[0]) : args
      const oldString = text(replacement, "oldString", "oldText", "Target", "TargetContent")
      const newString = text(replacement, "newString", "newText", "Replacement", "ReplacementContent")
      if (path && oldString !== undefined && newString !== undefined) return { path, oldString, newString }
      break
    }
    case "write": {
      const content = diff?.newText ?? text(args, "content", "CodeContent", "FileContent", "fileText", "text")
      if (path && content !== undefined) return { path, content }
      break
    }
    case "read": {
      if (!path) break
      const offset = number(args, "offset", "StartLine", "StartLineNumber", "LineOffset") ?? number(location, "line")
      const end = number(args, "EndLine", "EndLineNumber")
      const limit = number(args, "limit", "LineLimit") ?? (offset !== undefined && end !== undefined && end > offset ? end - offset : undefined)
      return { path, offset, limit }
    }
    case "list":
      if (path) return { path }
      break
    case "shell": {
      const command = text(args, "command", "CommandLine", "cmd") ?? (typeof raw === "string" ? raw : undefined)
      if (command) return { command, description: text(args, "description", "title", "toolSummary", "summary"), workdir: text(args, "workdir", "cwd", "WorkingDirectory") }
      break
    }
    case "grep": {
      const pattern = text(args, "pattern", "query", "SearchTerm", "Regex")
      if (pattern === undefined) break
      const includes = field(args, Array.isArray, ["Includes", "include"])?.filter((value) => typeof value === "string").join(", ")
      return { path, pattern, include: text(args, "include", "Includes", "glob") ?? (includes || undefined) }
    }
    case "glob": {
      const pattern = text(args, "pattern", "GlobPattern", "query")
      if (pattern !== undefined) return { path, pattern }
      break
    }
    case "websearch": {
      const query = text(args, "query", "SearchQuery")
      if (query) return { query }
      break
    }
    case "webfetch": {
      const url = text(args, "url", "UrlToRead")
      if (url) return { url }
      break
    }
    case "subagent": {
      const agent = text(args, "agent", "name", "subagent_type", "TypeName")
      const description = text(args, "description", "task", "prompt", "Role") ?? update.title
      const hasAcpSession = Array.isArray(update.content) && update.content.some((item) => record(item).type === "session")
      if ((agent || description) && !hasAcpSession) return { agent, description, model: text(args, "Model"), prompt: text(args, "Prompt") }
      break
    }
    case "todowrite":
      if (update.status === "completed") return todoInput(args.steps)
      break
  }
}

function todoInput(steps: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(steps)) return
  const todos = []
  for (const item of steps) {
    const step = record(item)
    const content = text(step, "title")
    const status = ownValue(ACP_STEP_STATUSES, text(step, "status"))
    // 部分清单会替换上一次成功的完整清单，因此遇到未知步骤时保留原始回显。
    if (!content?.trim() || !status) return
    todos.push({ content, status })
  }
  return { todos }
}

function appendText(content: DisplayContent[], text: string | undefined): void {
  if (!text?.trim()) return
  const value = text.trim()
  if (content.some((item) => item.type === "text" && item.text.includes(value))) return
  const contained = content.findIndex((item) => item.type === "text" && item.text.trim() && value.includes(item.text.trim()))
  const part = { type: "text" as const, text }
  if (contained === -1) content.push(part)
  else content[contained] = part
}

function formatTodos(value: unknown): string | undefined {
  if (!Array.isArray(value)) return
  return value.flatMap((item) => {
    const todo = record(item)
    const content = text(todo, "content", "Content", "title", "Title")
    if (!content) return []
    const status = text(todo, "status", "Status")
    return [`- [${status === "completed" ? "x" : " "}] ${content}`]
  }).join("\n") || undefined
}

function displayContent(item: unknown): DisplayContent[] {
  const block = record(item)
  if (block.type === "diff") return []
  if (block.type === "terminal" && typeof block.terminalId === "string") return [{ type: "text", text: `Terminal: ${block.terminalId}` }]
  if (block.type === "session" && typeof block.sessionId === "string") return [{ type: "text", text: `ACP session: ${block.sessionId}` }]
  const content = block.type === "content" ? record(block.content) : block
  if (content.type === "text" && typeof content.text === "string") return content.text.trim() ? [{ type: "text", text: content.text }] : []
  if ((content.type === "image" || content.type === "audio") && typeof content.data === "string" && typeof content.mimeType === "string") {
    return [{ type: "file", uri: `data:${content.mimeType};base64,${content.data}`, mime: content.mimeType }]
  }
  const resource = content.type === "resource" ? record(content.resource) : content
  if (typeof resource.uri === "string") {
    const label = text(resource, "title", "name")
    const description = text(resource, "text", "description")
    return [{ type: "text", text: [label ? `${label} (${resource.uri})` : resource.uri, description].filter(Boolean).join("\n") }]
  }
  return Object.keys(content).length ? [{ type: "text", text: JSON.stringify(content, null, 2) }] : []
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function text(source: Record<string, unknown>, ...keys: string[]): string | undefined {
  return field(source, (value): value is string => typeof value === "string", keys)
}

function number(source: Record<string, unknown>, ...keys: string[]): number | undefined {
  return field(source, (value): value is number => typeof value === "number" && Number.isFinite(value), keys)
}

function field<T>(source: Record<string, unknown>, accepts: (value: unknown) => value is T, keys: readonly string[]): T | undefined {
  for (const key of keys) {
    const exact = ownValue(source, key)
    if (accepts(exact)) return exact
    const normalized = normalizeField(key)
    for (const [name, value] of Object.entries(source)) {
      if (normalizeField(name) === normalized && accepts(value)) return value
    }
  }
}

function normalizeField(key: string): string {
  return key.replace(/_/g, "").toLowerCase()
}

function ownValue<T extends object>(source: T, key: string | undefined): T[keyof T] | undefined {
  return key && Object.hasOwn(source, key) ? source[key as keyof T] : undefined
}

function rawJson(value: unknown): string | undefined {
  if (value === null || value === undefined) return
  if (typeof value === "object" && Object.keys(value).length === 0) return
  return JSON.stringify(value, null, 2)
}
