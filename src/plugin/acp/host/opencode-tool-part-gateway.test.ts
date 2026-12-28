// Purpose: Tests createOpencodeToolPartGateway: agy tool_call notifications reflected to OpenCode tool-part start, complete, fail, with narration fallback.
// Data & Logic Flow: reflect dispatches by status: failures call fail, completed calls start then complete with output, other statuses call start with raw input; host failure resolves false and the caller narrates.
// Key Components: createOpencodeToolPartGateway, AcpToolPartAPI, reflect, FAILURE_STATUSES, outputText, displayName helpers.

import { describe, expect, it } from "vitest"
import { createOpencodeToolPartGateway, type AcpToolPartAPI } from "./opencode-tool-part-gateway"
import type { AcpToolCallObservation } from "../ports"

function recordingAPI(): { api: AcpToolPartAPI; calls: Array<{ method: string; input: unknown }> } {
  const calls: Array<{ method: string; input: unknown }> = []
  return {
    calls,
    api: {
      start: async (input) => {
        calls.push({ method: "start", input })
        return true
      },
      complete: async (input) => {
        calls.push({ method: "complete", input })
        return true
      },
      fail: async (input) => {
        calls.push({ method: "fail", input })
        return true
      },
    },
  }
}

const reflect = (
  observation: AcpToolCallObservation,
  api = recordingAPI(),
  options?: { workspaceRoot?: string },
) => {
  const diagnostics: Array<{ level: string; message: string }> = []
  const gateway = createOpencodeToolPartGateway({
    toolPart: api.api,
    onDiagnostic: (level, message) => {
      diagnostics.push({ level, message })
    },
    ...(options?.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
  })
  return { result: gateway.reflect(observation, { openCodeSessionID: "ses_1" }), api, diagnostics }
}

describe("createOpencodeToolPartGateway", () => {
  it("starts a running part for an in-progress call with canonical name and redacted input", async () => {
    const api = recordingAPI()
    const { result } = reflect(
      { toolCallId: "call_1", name: "run_command", title: "echo hi", status: "in_progress", rawInput: { CommandLine: "echo hi" } },
      api,
    )
    expect(await result).toBe(true)
    expect(api.calls).toEqual([
      {
        method: "start",
        input: { sessionID: "ses_1", id: "call_1", name: "shell", input: { command: "echo hi" } },
      },
    ])
  })

  it("starts then completes a call whose first observation is already terminal", async () => {
    const api = recordingAPI()
    const { result } = reflect({
      toolCallId: "call_1",
      name: "run_command",
      status: "completed",
      content: [{ type: "text", text: "line 1" }, { type: "text", text: "line 2" }],
    }, api)
    expect(await result).toBe(true)
    expect(api.calls.map((call) => call.method)).toEqual(["start", "complete"])
    expect(api.calls[1]?.input).toEqual({
      sessionID: "ses_1",
      id: "call_1",
      output: "line 1\nline 2",
    })
  })

  it("joins text from nested agy content blocks into the completed output", async () => {
    const api = recordingAPI()
    const { result } = reflect({
      toolCallId: "call_1",
      name: "read_file",
      status: "completed",
      rawInput: { Path: "/tmp/x" },
      content: [
        { type: "content", content: { type: "text", text: "line 1" } },
        { type: "content", content: { type: "text", text: "line 2" } },
      ],
    }, api)
    expect(await result).toBe(true)
    expect(api.calls).toEqual([
      {
        method: "start",
        input: { sessionID: "ses_1", id: "call_1", name: "read", input: { path: "/tmp/x" } },
      },
      {
        method: "complete",
        input: { sessionID: "ses_1", id: "call_1", output: "line 1\nline 2" },
      },
    ])
  })

  it("fails a failed call with the content text or a derived message", async () => {
    const api = recordingAPI()
    const { result } = reflect({
      toolCallId: "call_1",
      title: "echo hi",
      status: "failed",
      content: [{ type: "text", text: "Command not found" }],
    }, api)
    expect(await result).toBe(true)
    expect(api.calls).toEqual([
      { method: "fail", input: { sessionID: "ses_1", id: "call_1", message: "Command not found" } },
    ])

    const derived = recordingAPI()
    const { result: derivedResult } = reflect({ toolCallId: "call_2", title: "echo hi", status: "cancelled" }, derived)
    expect(await derivedResult).toBe(true)
    expect(derived.calls[0]?.input).toEqual({
      sessionID: "ses_1",
      id: "call_2",
      message: "Tool call echo hi cancelled",
    })
  })

  it("refuses observations without an id and never calls the host", async () => {
    const api = recordingAPI()
    const { result, diagnostics } = reflect({ toolCallId: "", status: "completed" }, api)
    expect(await result).toBe(false)
    expect(api.calls).toEqual([])
    expect(diagnostics.some((d) => d.level === "debug")).toBe(true)
  })

  it("resolves false and logs when the host call rejects", async () => {
    const diagnostics: Array<{ level: string; message: string }> = []
    const gateway = createOpencodeToolPartGateway({
      toolPart: {
        start: async () => {
          throw new Error("No active model step in session: ses_1")
        },
        complete: async () => false,
        fail: async () => false,
      },
      onDiagnostic: (level, message) => {
        diagnostics.push({ level, message })
      },
    })
    const applied = await gateway.reflect(
      { toolCallId: "call_1", name: "run_command", status: "in_progress" },
      { openCodeSessionID: "ses_1" },
    )
    expect(applied).toBe(false)
    expect(diagnostics.some((d) => d.message.includes("falling back to narration"))).toBe(true)
  })

  it("normalizes an unknown status to a running part and a missing name to the generic tool", async () => {
    const api = recordingAPI()
    const { result } = reflect({ toolCallId: "call_1", status: "pending" }, api)
    expect(await result).toBe(true)
    expect(api.calls[0]?.input).toEqual({
      sessionID: "ses_1",
      id: "call_1",
      name: "tool",
      input: undefined,
    })
  })

  it("maps an edit-family agy tool to the native edit name and redacts its input", async () => {
    const api = recordingAPI()
    const { result } = reflect(
      {
        toolCallId: "call_1",
        name: "str_replace_editor",
        status: "in_progress",
        rawInput: { Path: "/tmp/x", OldStr: "a", NewStr: "b", Token: "shh" },
      },
      api,
    )
    expect(await result).toBe(true)
    expect(api.calls).toEqual([
      {
        method: "start",
        input: {
          sessionID: "ses_1",
          id: "call_1",
          name: "edit",
          input: { path: "/tmp/x", old_str: "a", new_str: "b" },
        },
      },
    ])
  })

  it("keeps an unmapped agy tool under its own name with no input (collision avoidance)", async () => {
    const api = recordingAPI()
    const { result } = reflect({
      toolCallId: "call_1",
      name: "fiddle_sticks",
      status: "completed",
      rawInput: { path: "/tmp/x", secret: "shh" },
    }, api)
    expect(await result).toBe(true)
    expect(api.calls).toEqual([
      {
        method: "start",
        input: { sessionID: "ses_1", id: "call_1", name: "fiddle_sticks", input: undefined },
      },
      { method: "complete", input: { sessionID: "ses_1", id: "call_1", output: undefined } },
    ])
  })

  it("runs the shell command family through the native shell card", async () => {
    const api = recordingAPI()
    const { result } = reflect(
      { toolCallId: "call_1", name: "shell", status: "completed", content: [{ type: "text", text: "ok" }] },
      api,
    )
    expect(await result).toBe(true)
    expect(api.calls.map((call) => call.method)).toEqual(["start", "complete"])
    expect(api.calls[0]?.input).toEqual({
      sessionID: "ses_1",
      id: "call_1",
      name: "shell",
      input: undefined,
    })
  })

  it("attaches diff metadata when a completed edit-family call includes diff blocks", async () => {
    const api = recordingAPI()
    const { result } = reflect(
      {
        toolCallId: "call_diff",
        name: "edit_file",
        status: "completed",
        content: [{ type: "diff", path: "src/a.ts", oldText: "old\n", newText: "new\n" }],
      },
      api,
    )
    expect(await result).toBe(true)
    const completeInput = api.calls.find((call) => call.method === "complete")?.input as Record<string, unknown>
    const files = (completeInput.metadata as { files: Array<Record<string, unknown>> }).files
    expect(files[0]).toMatchObject({
      type: "update",
      relativePath: "src/a.ts",
      filePath: "src/a.ts",
      additions: 1,
      deletions: 1,
    })
    expect(String(files[0]?.patch)).toContain("@@")
    expect(String(files[0]?.patch)).toContain("+new")
  })

  it("relativizes absolute diff paths against the gateway workspace root", async () => {
    const api = recordingAPI()
    const { result } = reflect(
      {
        toolCallId: "call_diff_abs",
        name: "edit_file",
        status: "completed",
        content: [{ type: "diff", path: "/repo/src/a.ts", oldText: "old\n", newText: "new\n" }],
      },
      api,
      { workspaceRoot: "/repo" },
    )
    expect(await result).toBe(true)
    const completeInput = api.calls.find((call) => call.method === "complete")?.input as Record<string, unknown>
    const files = (completeInput.metadata as { files: Array<Record<string, unknown>> }).files
    expect(files[0]).toMatchObject({
      type: "update",
      relativePath: "src/a.ts",
      filePath: "src/a.ts",
    })
    expect(String(files[0]?.patch)).toContain("--- a/src/a.ts")
    expect(String(files[0]?.patch)).not.toContain("/repo")
  })

  it("omits metadata when a completed edit-family call has no diff blocks", async () => {
    const api = recordingAPI()
    const { result } = reflect(
      { toolCallId: "call_nodiff", name: "edit_file", status: "completed", content: [{ type: "text", text: "ok" }] },
      api,
    )
    expect(await result).toBe(true)
    const completeInput = api.calls.find((call) => call.method === "complete")?.input as Record<string, unknown>
    expect("metadata" in completeInput).toBe(false)
  })

  it("attaches settled question input, metadata.answers, and output when ask_question completes with empty content", async () => {
    const api = recordingAPI()
    const questionState = {
      peekQuestions: () => [{ question: "Pick one" }],
      consumeAnswer: () => ({
        questions: [{ question: "Pick one" }],
        answers: [["Option A"]],
        output: "Q: Pick one\nA: Option A",
      }),
    }
    const gateway = createOpencodeToolPartGateway({
      toolPart: api.api,
      onDiagnostic: () => undefined,
      questionState,
    })
    const applied = await gateway.reflect(
      { toolCallId: "call_q1", name: "ask_question", status: "completed", content: [] },
      { openCodeSessionID: "ses_1" },
    )
    expect(applied).toBe(true)
    expect(api.calls).toEqual([
      {
        method: "start",
        input: {
          sessionID: "ses_1",
          id: "call_q1",
          name: "question",
          input: { questions: [{ question: "Pick one" }] },
        },
      },
      {
        method: "complete",
        input: {
          sessionID: "ses_1",
          id: "call_q1",
          output: "Q: Pick one\nA: Option A",
          metadata: { answers: [["Option A"]] },
        },
      },
    ])
  })

  it("omits metadata.answers and output when ask_question completes without a settled answer", async () => {
    const api = recordingAPI()
    const questionState = {
      peekQuestions: () => undefined,
      consumeAnswer: () => undefined,
    }
    const gateway = createOpencodeToolPartGateway({
      toolPart: api.api,
      onDiagnostic: () => undefined,
      questionState,
    })
    const applied = await gateway.reflect(
      { toolCallId: "call_q2", name: "ask_question", status: "completed", content: [] },
      { openCodeSessionID: "ses_1" },
    )
    expect(applied).toBe(true)
    const completeInput = api.calls.find((call) => call.method === "complete")?.input as Record<string, unknown>
    expect("metadata" in completeInput).toBe(false)
    expect(completeInput.output).toBeUndefined()
  })

  it("maps update_steps array and JSON-string steps to native todowrite todos with formatted fallback output", async () => {
    const api = recordingAPI()
    const { result } = reflect(
      {
        toolCallId: "call_steps_1",
        name: "update_steps",
        status: "completed",
        rawInput: {
          steps: JSON.stringify([
            { title: "Fix R1", status: "done" },
            { title: "Fix R2", status: "in_progress" },
            { title: "Skip optional", status: "skipped" },
            { title: "Verify suite", status: "pending" },
          ]),
        },
        content: [],
      },
      api,
    )
    expect(await result).toBe(true)
    expect(api.calls).toEqual([
      {
        method: "start",
        input: {
          sessionID: "ses_1",
          id: "call_steps_1",
          name: "todowrite",
          input: {
            todos: [
              { content: "Fix R1", status: "completed" },
              { content: "Fix R2", status: "in_progress" },
              { content: "Skip optional", status: "cancelled" },
              { content: "Verify suite", status: "pending" },
            ],
          },
        },
      },
      {
        method: "complete",
        input: {
          sessionID: "ses_1",
          id: "call_steps_1",
          output: "[x] Fix R1\n[>] Fix R2\n[-] Skip optional\n[ ] Verify suite",
        },
      },
    ])
  })

  it("omits metadata for non-edit tools even if a diff block is present", async () => {
    const api = recordingAPI()
    const { result } = reflect(
      {
        toolCallId: "call_cmd",
        name: "run_command",
        status: "completed",
        content: [{ type: "diff", path: "src/a.ts", oldText: "old\n", newText: "new\n" }],
      },
      api,
    )
    expect(await result).toBe(true)
    const completeInput = api.calls.find((call) => call.method === "complete")?.input as Record<string, unknown>
    expect("metadata" in completeInput).toBe(false)
  })
})
