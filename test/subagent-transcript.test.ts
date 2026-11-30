import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { subagentLaunches, subagentTranscriptStream } from "../src/subagent-transcript.js"

const PARENT = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
const CHILD = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
const SIBLING = "cccccccc-cccc-cccc-cccc-cccccccccccc"
const MAIL = "dddddddd-dddd-dddd-dddd-dddddddddddd.json"
const FINISHED_MAIL = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee.json"
const LAUNCH = { Role: "Read the fixture", Prompt: "Check the answer", TypeName: "research", Model: "flash" }

test.skipIf(process.platform !== "linux")("follows only the matching child and streams tools before their results", async () => {
  const brain = await mkdtemp(join(tmpdir(), "agy-subagent-transcript-"))
  const controller = new AbortController()
  const launches = subagentLaunches({ Subagents: [LAUNCH, { ...LAUNCH, Role: "Another task" }] })
  const source = { parentID: PARENT, callID: "call_matching", launches, index: 0 }
  const log = (sessionID: string) => join(brain, sessionID, ".system_generated", "logs", "transcript.jsonl")
  const childStep = { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", thinking: "I can use the fixture.", tool_calls: [{ name: "run_command", args: { CommandLine: '"sleep 1"' } }] }
  const runningStep = { step_index: 2, type: "GENERIC", status: "RUNNING", content: "Task is running." }
  try {
    for (const [id, callID] of [[SIBLING, "call_other"], [CHILD, source.callID]]) {
      await writeJson(join(brain, PARENT, ".system_generated", "subagents", `${id}.json`), {
        conversationId: id,
        subagentDescriptor: { role: LAUNCH.Role, typeName: LAUNCH.TypeName },
      })
      await writeJson(join(brain, id, ".system_generated", "messages", MAIL), {
        sender: PARENT, recipient: id, content: LAUNCH.Prompt,
        sourceMetadata: { tool: { conversationId: PARENT, toolCall: { name: "invoke_subagent", id: callID } } },
      })
    }
    await writeSteps(log(SIBLING), [{ step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Wrong child" }])
    const reader = subagentTranscriptStream(brain, source, controller.signal).getReader()
    expect((await reader.read()).value?.type).toBe("stream-start")
    const firstPart = reader.read()
    await mkdir(dirname(log(CHILD)), { recursive: true })
    await writeFile(log(CHILD), `invalid row\n${JSON.stringify(childStep)}\n${JSON.stringify(runningStep)}\n{"step_index":3`)
    const observed = []
    let part = await firstPart
    while (true) {
      if (part.done) throw new Error("Transcript stopped before the tool call")
      observed.push(part.value)
      if (part.value.type === "tool-call") {
        expect(part.value).toMatchObject({ toolName: "shell", providerExecuted: true, input: '{"command":"sleep 1"}' })
        break
      }
      part = await reader.read()
    }

    await writeJson(join(brain, CHILD, ".system_generated", "messages", FINISHED_MAIL), {
      sender: `${CHILD}/task-2`, recipient: CHILD,
      content: `Task id "${CHILD}/task-2" finished with result:\nCommand exited with code 0.`,
      sourceMetadata: { tool: { conversationId: CHILD, stepIndex: 2, toolCall: { name: "run_command" } } },
    })
    await writeSteps(log(CHILD), [childStep, runningStep,
      { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "Correct result" },
      { step_index: 4, type: "SYSTEM_MESSAGE", status: "DONE", content: `[Message] sender=${CHILD}/task-2 finished` },
      { step_index: 5, type: "SYSTEM_MESSAGE", status: "DONE", content: `[Message] sender=${PARENT} priority=MESSAGE_PRIORITY_HIGH content=A later task` },
      { step_index: 6, type: "PLANNER_RESPONSE", status: "DONE", content: "A later reply" },
    ])
    while (true) {
      const part = await reader.read()
      if (part.done) break
      observed.push(part.value)
    }
    expect(observed.filter((part) => part.type === "tool-call")).toHaveLength(1)
    expect(observed.filter((part) => part.type === "tool-result")).toEqual([
      expect.objectContaining({ toolName: "shell", isError: false, result: { type: "content", value: [{ type: "text", text: expect.stringContaining("Command exited with code 0.") }] } }),
    ])
    expect(observed.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["Correct result"])
    expect(observed.at(-1)).toMatchObject({ type: "finish", usage: { inputTokens: { total: 0 }, outputTokens: { total: 0 } } })
  } finally {
    controller.abort()
    await rm(brain, { recursive: true })
  }
}, 8_000)

test("ambiguous launches leave a diagnostic instead of reading another child's transcript", async () => {
  const brain = await mkdtemp(join(tmpdir(), "agy-subagent-ambiguous-"))
  try {
    const launches = subagentLaunches({ Subagents: [LAUNCH, { ...LAUNCH, TypeName: undefined }] })
    const source = { parentID: PARENT, callID: "call_ambiguous", launches, index: 0 }
    const parts = await Array.fromAsync(subagentTranscriptStream(brain, source, new AbortController().signal))
    expect(parts.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual([
      "Antigravity did not expose a matching local transcript for this subagent.",
    ])
  } finally {
    await rm(brain, { recursive: true })
  }
})

test.skipIf(process.platform !== "linux")("does not follow a symlink in a transcript path", async () => {
  const brain = await mkdtemp(join(tmpdir(), "agy-subagent-symlink-"))
  const controller = new AbortController()
  const callID = "call_matching"
  try {
    await writeJson(join(brain, PARENT, ".system_generated", "subagents", `${CHILD}.json`), {
      conversationId: CHILD,
      subagentDescriptor: { role: LAUNCH.Role, typeName: LAUNCH.TypeName },
    })
    const childData = join(brain, CHILD, ".system_generated")
    await writeJson(join(childData, "messages", MAIL), {
      sender: PARENT, recipient: CHILD, content: LAUNCH.Prompt,
      sourceMetadata: { tool: { conversationId: PARENT, toolCall: { name: "invoke_subagent", id: callID } } },
    })
    const unrelated = join(brain, SIBLING, "logs")
    await writeSteps(join(unrelated, "transcript.jsonl"), [{ step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Unrelated transcript" }])
    await symlink(unrelated, join(childData, "logs"))

    const parts = Array.fromAsync(subagentTranscriptStream(brain, { parentID: PARENT, callID, launches: subagentLaunches(LAUNCH), index: 0 }, controller.signal))
    const stop = setTimeout(() => controller.abort(), 700)
    try {
      expect((await parts).filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["Stopped following the local Antigravity transcript."])
    } finally {
      clearTimeout(stop)
    }
  } finally {
    controller.abort()
    await rm(brain, { recursive: true })
  }
})

test.skipIf(process.platform !== "linux")("closes pending tools and retains an ACP error diagnostic", async () => {
  const brain = await mkdtemp(join(tmpdir(), "agy-subagent-error-"))
  const callID = "call_error"
  try {
    await writeJson(join(brain, PARENT, ".system_generated", "subagents", `${CHILD}.json`), {
      conversationId: CHILD,
      subagentDescriptor: { role: LAUNCH.Role, typeName: LAUNCH.TypeName },
    })
    const childData = join(brain, CHILD, ".system_generated")
    await writeJson(join(childData, "messages", MAIL), {
      sender: PARENT, recipient: CHILD, content: LAUNCH.Prompt,
      sourceMetadata: { tool: { conversationId: PARENT, toolCall: { name: "invoke_subagent", id: callID } } },
    })
    await writeSteps(join(childData, "logs", "transcript.jsonl"), [
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command", args: { CommandLine: '"sleep 1"' } }] },
      { step_index: 2, type: "GENERIC", status: "RUNNING" },
      { step_index: 3, type: "ERROR_MESSAGE", status: "ERROR", error: "Fixture upstream error" },
    ])
    const parts = await Array.fromAsync(subagentTranscriptStream(brain, { parentID: PARENT, callID, launches: subagentLaunches(LAUNCH), index: 0 }, new AbortController().signal))
    expect(parts.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual(["Fixture upstream error"])
    expect(parts.filter((part) => part.type === "tool-result")).toEqual([
      expect.objectContaining({ toolName: "shell", isError: true, result: "Antigravity did not record a final result for this tool call." }),
    ])
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "acp_subagent_error" } })
  } finally {
    await rm(brain, { recursive: true })
  }
})

test.skipIf(process.platform !== "linux")("replays MCP and generic ACP tool details in the subagent's reasoning", async () => {
  const brain = await mkdtemp(join(tmpdir(), "agy-subagent-mcp-"))
  const callID = "call_mcp"
  const args = { ServerName: "gongfeng", ToolName: "get_commit_combined_status", Arguments: { ref: "main" } }
  try {
    const childData = join(brain, CHILD, ".system_generated")
    await writeJson(join(brain, PARENT, ".system_generated", "subagents", `${CHILD}.json`), {
      conversationId: CHILD,
      subagentDescriptor: { role: LAUNCH.Role, typeName: LAUNCH.TypeName },
    })
    await writeJson(join(childData, "messages", MAIL), {
      sender: PARENT, recipient: CHILD, content: LAUNCH.Prompt,
      sourceMetadata: { tool: { conversationId: PARENT, toolCall: { name: "invoke_subagent", id: callID } } },
    })
    await writeSteps(join(childData, "logs", "transcript.jsonl"), [
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [
        { name: "call_mcp_tool", args },
        { name: "manage_task", args: { Action: "list" } },
      ] },
      { step_index: 2, type: "GENERIC", status: "DONE", content: "Status is green" },
      { step_index: 3, type: "GENERIC", status: "DONE", content: "No active tasks" },
      { step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", content: "Checked" },
    ])
    const parts = await Array.fromAsync(subagentTranscriptStream(brain, { parentID: PARENT, callID, launches: subagentLaunches(LAUNCH), index: 0 }, new AbortController().signal))
    const qualifiedName = "gongfeng.get_commit_combined_status"
    const calls = parts.filter((part) => part.type === "tool-call")
    expect(calls).toMatchObject([
      { toolName: "MCP", input: JSON.stringify({ Name: qualifiedName }), providerExecuted: true },
      { toolName: "Tool", input: JSON.stringify({ Name: "manage_task" }), providerExecuted: true },
    ])
    expect(parts.filter((part) => part.type === "tool-result")).toMatchObject([
      { toolName: "MCP", isError: false },
      { toolName: "Tool", isError: false },
    ])
    const details = parts.filter((part) => part.type === "reasoning-delta").map((part) => part.delta)
    expect(details).toHaveLength(2)
    expect(details[0]).toContain(`<summary>${qualifiedName} (completed)</summary>`)
    expect(details[0]).toContain('"ref": "main"')
    expect(details[0]).toContain("Status is green")
    expect(details[1]).toContain("<summary>manage_task (completed)</summary>")
    expect(details[1]).toContain('"Action": "list"')
    expect(details[1]).toContain("No active tasks")
  } finally {
    await rm(brain, { recursive: true })
  }
})

test.skipIf(process.platform !== "linux")("defers update_steps until completion so subagents render native todowrite", async () => {
  const brain = await mkdtemp(join(tmpdir(), "agy-subagent-steps-"))
  const controller = new AbortController()
  const callID = "call_steps"
  const log = join(brain, CHILD, ".system_generated", "logs", "transcript.jsonl")
  const stepsArg = [
    { status: "done", title: "Inspect layout" },
    { status: "in_progress", title: "Write report" },
  ]
  const plannerStep = {
    step_index: 1,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    thinking: "Updating checklist.",
    tool_calls: [{ name: "update_steps", args: { steps: stepsArg } }],
  }
  try {
    const childData = join(brain, CHILD, ".system_generated")
    await writeJson(join(brain, PARENT, ".system_generated", "subagents", `${CHILD}.json`), {
      conversationId: CHILD,
      subagentDescriptor: { role: LAUNCH.Role, typeName: LAUNCH.TypeName },
    })
    await writeJson(join(childData, "messages", MAIL), {
      sender: PARENT, recipient: CHILD, content: LAUNCH.Prompt,
      sourceMetadata: { tool: { conversationId: PARENT, toolCall: { name: "invoke_subagent", id: callID } } },
    })
    await writeSteps(log, [
      plannerStep,
      { step_index: 2, type: "GENERIC", status: "RUNNING" },
    ])
    const reader = subagentTranscriptStream(brain, { parentID: PARENT, callID, launches: subagentLaunches(LAUNCH), index: 0 }, controller.signal).getReader()
    const observed = []
    while (true) {
      const { value, done } = await reader.read()
      if (done) throw new Error("Transcript stopped before thinking finished")
      observed.push(value)
      if (value.type === "reasoning-end") break
    }
    // 运行中的 update_steps 不提前作为 acp_update_steps 发出。
    expect(observed.filter((part) => part.type === "tool-call")).toHaveLength(0)

    await writeSteps(log, [
      plannerStep,
      { step_index: 2, type: "GENERIC", status: "DONE", content: "OK" },
      { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "Updated" },
    ])
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      observed.push(value)
    }
    expect(observed.filter((part) => part.type === "tool-call")).toMatchObject([
      {
        toolName: "todowrite",
        providerExecuted: true,
        input: JSON.stringify({
          todos: [
            { content: "Inspect layout", status: "completed" },
            { content: "Write report", status: "in_progress" },
          ],
        }),
      },
    ])
    expect(observed.filter((part) => part.type === "tool-result")).toMatchObject([
      { toolName: "todowrite", isError: false },
    ])
    expect(observed.filter((part) => part.type === "reasoning-delta").map((part) => part.delta)).toEqual(["Updating checklist."])
  } finally {
    controller.abort()
    await rm(brain, { recursive: true })
  }
}, 8_000)

test.skipIf(process.platform !== "linux")("recovers full parent report from mailbox and decodes truncated send_message args", async () => {
  const brain = await mkdtemp(join(tmpdir(), "agy-subagent-report-"))
  const callID = "call_report"
  const fullReport = "### Report\n\n- Line 1\n- Line 2\n- Complete ending"
  const truncatedArg = '"### Report\\n\\n- Line 1\\n- Line 2\n<truncated 424 bytes>'
  try {
    const childData = join(brain, CHILD, ".system_generated")
    await writeJson(join(brain, PARENT, ".system_generated", "subagents", `${CHILD}.json`), {
      conversationId: CHILD,
      subagentDescriptor: { role: LAUNCH.Role, typeName: LAUNCH.TypeName },
    })
    await writeJson(join(childData, "messages", MAIL), {
      sender: PARENT, recipient: CHILD, content: LAUNCH.Prompt,
      sourceMetadata: { tool: { conversationId: PARENT, toolCall: { name: "invoke_subagent", id: callID } } },
    })
    await writeJson(join(brain, PARENT, ".system_generated", "messages", FINISHED_MAIL), {
      sender: CHILD, recipient: PARENT, content: fullReport,
      sourceMetadata: { tool: { conversationId: CHILD, stepIndex: 2, toolCall: { name: "send_message" } } },
    })
    await writeSteps(join(childData, "logs", "transcript.jsonl"), [
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [
        { name: "send_message", args: { Recipient: JSON.stringify(PARENT), Message: truncatedArg } },
      ] },
      { step_index: 2, type: "GENERIC", status: "DONE", content: "Sent" },
    ])
    const parts = await Array.fromAsync(subagentTranscriptStream(brain, { parentID: PARENT, callID, launches: subagentLaunches(LAUNCH), index: 0 }, new AbortController().signal))
    expect(parts.filter((part) => part.type === "text-delta").map((part) => part.delta)).toEqual([fullReport])
    const details = parts.filter((part) => part.type === "reasoning-delta").map((part) => part.delta).join("")
    // 即使在思考块详情里，被截断的参数也不应保留开头孤引号与未解码的字面 \n。
    expect(details).toContain("### Report\\n\\n- Line 1\\n- Line 2\\n<truncated 424 bytes>")
    expect(details).not.toContain('\\"### Report')
  } finally {
    await rm(brain, { recursive: true })
  }
}, 15_000)

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(value))
}

async function writeSteps(path: string, steps: readonly unknown[]): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, steps.map((step) => JSON.stringify(step) + "\n").join(""))
}
