import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { execFile } from "node:child_process"
import { mkdtemp, rmdir } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { isNativeSubagentParent, readBackgroundCommands, type AgyBackgroundCommand, type AgyTaskEnd } from "./subagent-transcript.js"

const POLL_MS = 750
const DISCOVERY_GRACE_MS = 10_000
const run = promisify(execFile)
type SessionID = Parameters<Plugin.Context["session"]["synthetic"]>[0]["sessionID"]
type Launch = (command: string, sessionID: string) => Promise<void>

interface Watch {
  readonly sessionID: string
  readonly acpID: string
  readonly since: number
  readonly active: () => boolean
  readonly onTask: (task: AgyBackgroundCommand, end?: AgyTaskEnd) => void
  readonly seen: Set<string>
  readonly ended: Map<string, AgyTaskEnd>
  readonly discovered: Set<string>
  readonly displayed: Set<string>
  readonly tasks: Map<string, AgyBackgroundCommand>
  readonly leases: Map<string, string>
  stamp?: string
  idleSince?: number
  timer?: NodeJS.Timeout
  scanning?: Promise<void>
}

export class BackgroundShells {
  private readonly watches = new Map<string, Watch>()

  constructor(private readonly ctx: Plugin.Context, private readonly brain = join(homedir(), ".gemini", "antigravity-cli", "brain"), private readonly launch: Launch = launchShell) {}

  watch(sessionID: string, acpID: string, active: Watch["active"], onTask: Watch["onTask"]): void {
    if (process.platform !== "linux" || !isNativeSubagentParent(acpID)) return
    const previous = this.watches.get(sessionID)
    if (previous?.acpID === acpID) {
      previous.idleSince = undefined
      return
    }
    this.stop(sessionID)
    // AGY 的 created_at 只精确到秒。
    const watch: Watch = {
      sessionID, acpID, since: Math.floor(Date.now() / 1000) * 1000, active, onTask,
      seen: new Set(), ended: new Map(), discovered: new Set(), displayed: new Set(), tasks: new Map(), leases: new Map(),
    }
    this.watches.set(sessionID, watch)
    this.schedule(watch)
  }

  stop(sessionID: string): void {
    const watch = this.watches.get(sessionID)
    if (!watch) return
    this.watches.delete(sessionID)
    clearTimeout(watch.timer)
    for (const dir of watch.leases.values()) void release(dir)
    watch.leases.clear()
  }

  dispose(): void {
    for (const id of this.watches.keys()) this.stop(id)
  }

  async refresh(sessionID: string): Promise<void> {
    const watch = this.watches.get(sessionID)
    if (!watch) return
    watch.scanning ??= this.scan(watch).catch(() => {}).finally(() => { watch.scanning = undefined })
    await watch.scanning
  }

  hasCommand(sessionID: string, command: unknown): boolean {
    const watch = this.watches.get(sessionID)
    return !!watch && [...watch.tasks.values()].some((task) => task.command === command)
  }

  markDisplayed(sessionID: string, callID: string): void {
    this.watches.get(sessionID)?.displayed.add(callID)
  }

  private schedule(watch: Watch): void {
    watch.timer = setTimeout(async () => {
      await this.refresh(watch.sessionID)
      if (this.watches.get(watch.sessionID) !== watch) return
      if (watch.active() || watch.tasks.size) watch.idleSince = undefined
      else watch.idleSince ??= Date.now()
      if (watch.idleSince && Date.now() - watch.idleSince >= DISCOVERY_GRACE_MS) this.stop(watch.sessionID)
      else this.schedule(watch)
    }, POLL_MS)
    watch.timer.unref()
  }

  private async scan(watch: Watch): Promise<void> {
    const batch = await readBackgroundCommands(this.brain, watch.acpID, watch.since, watch.stamp, watch.seen)
    if (!batch || this.watches.get(watch.sessionID) !== watch) return
    watch.stamp = batch.stamp
    for (const task of batch.commands) {
      if (watch.discovered.has(task.taskID)) continue
      watch.discovered.add(task.taskID)
      watch.tasks.set(task.taskID, task)
      watch.onTask(task)
    }
    // 两个文件的写入顺序不固定，先收到终态时也要等到启动记录才能投递通知。
    for (const end of batch.ends) watch.ended.set(end.taskID, end)
    for (const task of watch.tasks.values()) {
      const end = watch.ended.get(task.taskID)
      if (!end) {
        if (!watch.leases.has(task.taskID)) void this.start(watch, task).catch(() => {})
        continue
      }
      watch.tasks.delete(end.taskID)
      watch.onTask(task, end)
      const dir = watch.leases.get(end.taskID)
      if (dir) void release(dir)
      watch.leases.delete(end.taskID)
      // 后台任务成功时保留 Finished 时间线提示。卡片已显示的失败和取消无需重复提醒。
      const displayed = end.callID && watch.displayed.delete(end.callID)
      if (end.state === "completed" || !displayed) void this.notify(watch, task, end).catch(() => {})
    }
  }

  private async start(watch: Watch, task: AgyBackgroundCommand): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "agy-watch-"))
    if (this.watches.get(watch.sessionID) !== watch || !watch.tasks.has(task.taskID) || watch.leases.has(task.taskID)) return release(dir)
    watch.leases.set(task.taskID, dir)
    // Desktop 显示 command。只把经过校验的任务编号和路径交给 Shell，原命令始终留在 AGY。
    const label = `AGY ${task.taskID.split("/")[1]}`
    const command = `printf '%s\\n' '${label}' ${quote(this.logPath(task))}; while [ -d ${quote(dir)} ] && kill -0 ${process.pid} 2>/dev/null; do sleep 1; done`
    try {
      await this.launch(command, watch.sessionID)
    } catch {
      // 创建请求超时也可能已经启动进程。删除目录后它会自行退出，避免重复创建。
      await release(dir)
    }
  }

  private logPath(task: AgyBackgroundCommand): string {
    const [session, id] = task.taskID.split("/")
    return join(this.brain, session, ".system_generated", "tasks", `${id}.log`)
  }

  private async notify(watch: Watch, task: AgyBackgroundCommand, end: AgyTaskEnd): Promise<void> {
    const description = `${task.taskID.split("/")[1]} · ${task.command.replace(/\s+/g, " ").slice(0, 160)}`
    await Effect.runPromise(this.ctx.session.synthetic({
      sessionID: watch.sessionID as SessionID,
      description,
      text: `AGY ${task.taskID} ${end.state}. ${this.logPath(task)}`,
      metadata: { source: "shell", state: end.state, acpBackground: true, ...(end.exit === undefined ? {} : { exit: end.exit }) },
      // 让 OpenCode 在下一次 Step 切换时接收通知，避免新消息持续越过排队的提示。
      delivery: "steer",
      resume: false,
    }))
  }
}

async function launchShell(command: string, sessionID: string): Promise<void> {
  const metadata = { sessionID, background: true }
  await run("opencode", ["api", "post", "/api/shell", "--data", JSON.stringify({ command, metadata })], { timeout: 10_000 })
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

async function release(dir: string): Promise<void> {
  await rmdir(dir).catch(() => {})
}
