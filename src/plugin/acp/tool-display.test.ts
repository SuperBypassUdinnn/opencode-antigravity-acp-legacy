// Purpose: Tests selectToolDisplay, mapToolForDisplay, redactInput, normalizeTodoStatus, extractDiffs, toolEventMetadata for the ACP tool display layer.
// Data & Logic Flow: host tool-part capability selects native mode, otherwise narration applies; agy names map to native specs with allowlisted input fields; redacted input and diffs feed host transcript metadata.
// Key Components: selectToolDisplay, mapToolForDisplay, redactInput, normalizeTodoStatus, extractDiffs, toolEventMetadata, NativeToolSpec.

import { describe, expect, it } from "vitest"
import {
  buildDiffMetadata,
  extractDiffs,
  mapToolForDisplay,
  normalizeTodoStatus,
  redactInput,
  selectToolDisplay,
  toolEventMetadata,
  type NativeToolSpec,
  type ToolDisplayMode,
  type ToolPartCapability,
} from "./tool-display"

function gateway(): ToolPartCapability {
  return { start: async () => true, complete: async () => true, fail: async () => true }
}

describe("selectToolDisplay", () => {
  it("returns native mode and forces narration off when the capability exists, even when config says full", () => {
    const mode = selectToolDisplay({
      capability: gateway(),
      gateway: { reflect: async () => true },
      narration: "full",
    })
    expect(mode.kind).toBe("native")
    if (mode.kind === "native") expect(mode.gateway).toBeDefined()
  })

  it("returns narration mode for summary when the capability is absent", () => {
    const mode = selectToolDisplay({ capability: undefined, gateway: { reflect: async () => true }, narration: "summary" })
    expect(mode).toEqual({ kind: "narration", narration: "summary" })
  })

  it("returns narration mode for full and off when the capability is absent", () => {
    for (const narration of ["summary", "full", "off"] as const) {
      const mode = selectToolDisplay({ capability: undefined, gateway: { reflect: async () => true }, narration })
      expect(mode.kind).toBe("narration")
      if (mode.kind === "narration") {
        expect(mode.narration).toBe(narration)
      }
    }
  })
})

describe("mapToolForDisplay", () => {
  it("maps the shell command family to run_command with its input field", () => {
    expect(mapToolForDisplay("run_command")).toEqual<NativeToolSpec>({ name: "run_command", inputFields: ["CommandLine"] })
    expect(mapToolForDisplay("shell")).toEqual<NativeToolSpec>({ name: "run_command", inputFields: ["CommandLine"] })
  })

  it("maps the read family to read_file", () => {
    expect(mapToolForDisplay("read_file")).toEqual({ name: "read_file", inputFields: ["path"] })
    expect(mapToolForDisplay("read")).toEqual({ name: "read_file", inputFields: ["path"] })
  })

  it("maps the write family to write_file", () => {
    expect(mapToolForDisplay("write_file")).toEqual({ name: "write_file", inputFields: ["path", "content"] })
    expect(mapToolForDisplay("write")).toEqual({ name: "write_file", inputFields: ["path", "content"] })
  })

  it("maps the edit family to edit_file and marks diff extraction", () => {
    expect(mapToolForDisplay("edit_file")).toEqual({ name: "edit_file", inputFields: ["path", "old_str", "new_str"], diff: true })
    expect(mapToolForDisplay("str_replace_editor")).toEqual({ name: "edit_file", inputFields: ["path", "old_str", "new_str"], diff: true })
    expect(mapToolForDisplay("edit")).toEqual({ name: "edit_file", inputFields: ["path", "old_str", "new_str"], diff: true })
  })

  it("maps the grep and glob families", () => {
    expect(mapToolForDisplay("grep")).toEqual({ name: "grep", inputFields: ["pattern", "path"] })
    expect(mapToolForDisplay("glob")).toEqual({ name: "glob", inputFields: ["pattern"] })
  })

  it("maps the web family to web_search and fetch_page", () => {
    expect(mapToolForDisplay("web_search")).toEqual({ name: "web_search", inputFields: ["query"] })
    expect(mapToolForDisplay("websearch")).toEqual({ name: "web_search", inputFields: ["query"] })
    expect(mapToolForDisplay("webfetch")).toEqual({ name: "fetch_page", inputFields: ["url"] })
    expect(mapToolForDisplay("fetch")).toEqual({ name: "fetch_page", inputFields: ["url"] })
    expect(mapToolForDisplay("fetch_page")).toEqual({ name: "fetch_page", inputFields: ["url"] })
  })

  it("passes the invoke_subagent and manage_subagents family through by name", () => {
    expect(mapToolForDisplay("invoke_subagent")).toEqual({ name: "invoke_subagent", inputFields: ["description", "prompt"] })
    expect(mapToolForDisplay("manage_subagents")).toEqual({ name: "manage_subagents", inputFields: ["action", "agent_name", "prompt"] })
  })

  it("maps the todo family and flags status normalization", () => {
    expect(mapToolForDisplay("todo")).toEqual({ name: "todo", inputFields: ["todos"], todo: true })
    expect(mapToolForDisplay("todowrite")).toEqual({ name: "todo", inputFields: ["todos"], todo: true })
  })

  it("keeps an unmapped name with all input redacted so it cannot collide with a native tool", () => {
    const spec = mapToolForDisplay("fiddle_sticks")
    expect(spec.name).toBe("fiddle_sticks")
    expect(spec.inputFields).toEqual([])
    expect(spec.diff).toBeUndefined()
    expect(spec.todo).toBeUndefined()
  })

  it("never remaps an unmapped name onto a native name it does not implement", () => {
    const nativeNames = new Set(["run_command", "read_file", "write_file", "edit_file", "grep", "glob", "web_search", "fetch_page", "invoke_subagent", "manage_subagents", "todo"])
    for (const name of ["fiddle_sticks", "run_command_v2", "my_custom_tool"]) {
      expect(nativeNames.has(mapToolForDisplay(name).name)).toBe(false)
    }
  })

  it("uses the ACP kind as a disambiguating fallback for unrecorded names", () => {
    expect(mapToolForDisplay("run", "shell")).toEqual({ name: "run_command", inputFields: [] })
    expect(mapToolForDisplay("search", "web_search")).toEqual({ name: "web_search", inputFields: [] })
  })
})

describe("redactInput", () => {
  it("keeps only the allowlisted input fields", () => {
    expect(redactInput({ CommandLine: "echo hi", Secret: "shh", Extra: 1 }, ["CommandLine"])).toEqual({ CommandLine: "echo hi" })
  })

  it("returns undefined when no allowlisted field is present", () => {
    expect(redactInput({ Secret: "shh" }, ["CommandLine"])).toBeUndefined()
  })

  it("returns undefined for undefined input", () => {
    expect(redactInput(undefined, ["CommandLine"])).toBeUndefined()
  })
})

describe("normalizeTodoStatus", () => {
  it.each([
    ["completed", "completed"],
    ["done", "completed"],
    ["finished", "completed"],
    ["in_progress", "in_progress"],
    ["in-progress", "in_progress"],
    ["started", "in_progress"],
    ["running", "in_progress"],
    ["queued", "pending"],
    ["unknown", "pending"],
  ])("normalizes %s to %s", (input, expected) => {
    expect(normalizeTodoStatus(input)).toBe(expected)
  })

  it("returns undefined for undefined status", () => {
    expect(normalizeTodoStatus(undefined)).toBeUndefined()
  })
})

describe("extractDiffs", () => {
  it("extracts text diff blocks from content", () => {
    expect(extractDiffs([{ type: "text", text: "- old\n+ new" }])).toEqual(["- old\n+ new"])
  })

  it("returns undefined when there is no content", () => {
    expect(extractDiffs(undefined)).toBeUndefined()
    expect(extractDiffs([])).toBeUndefined()
  })
})

describe("toolEventMetadata", () => {
  it("carries only the mapped name, status, and redacted input", () => {
    const spec = toolEventMetadata({
      toolCallId: "call_1",
      name: "write_file",
      title: "write config",
      status: "completed",
      rawInput: { path: "/tmp/x", content: "hello", token: "secret" },
    })
    expect(spec).toEqual({ name: "write_file", status: "completed", input: { path: "/tmp/x", content: "hello" } })
  })

  it("omits raw input for unmapped tools (collision avoidance)", () => {
    const spec = toolEventMetadata({
      toolCallId: "call_1",
      name: "fiddle_sticks",
      status: "completed",
      rawInput: { path: "/tmp/x", secret: "shh" },
    })
    expect(spec).toEqual({ name: "fiddle_sticks", status: "completed" })
  })

  it("includes extracted diffs for edit-family tools", () => {
    const spec = toolEventMetadata({
      toolCallId: "call_1",
      name: "edit_file",
      status: "in_progress",
      rawInput: { path: "/tmp/x" },
      content: [{ type: "text", text: "- old\n+ new" }],
    })
    expect(spec.diffs).toEqual(["- old\n+ new"])
  })

  it("defaults the status to in_progress and the name to tool", () => {
    expect(toolEventMetadata({ toolCallId: "call_1" })).toEqual({ name: "tool", status: "in_progress" })
  })
})

describe("buildDiffMetadata", () => {
  it("builds an update unified patch with exact counts for a modified file", () => {
    const meta = buildDiffMetadata({
      toolCallId: "call_1",
      name: "edit_file",
      status: "completed",
      content: [{ type: "diff", path: "src/a.ts", oldText: "alpha\nbeta\n", newText: "alpha\ngamma\ndelta\n" }],
    })
    expect(meta).toEqual({
      files: [
        {
          type: "update",
          relativePath: "src/a.ts",
          filePath: "src/a.ts",
          patch: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,3 @@\n-alpha\n-beta\n+alpha\n+gamma\n+delta",
          additions: 3,
          deletions: 2,
        },
      ],
    })
  })

  it("builds an add unified patch when oldText is absent", () => {
    const meta = buildDiffMetadata({
      toolCallId: "call_2",
      name: "edit_file",
      status: "completed",
      content: [{ type: "diff", path: "src/b.ts", newText: "one\n" }],
    })
    expect(meta).toEqual({
      files: [
        {
          type: "add",
          relativePath: "src/b.ts",
          filePath: "src/b.ts",
          patch: "--- /dev/null\n+++ b/src/b.ts\n@@ -0,0 +1,1 @@\n+one",
          additions: 1,
          deletions: 0,
        },
      ],
    })
  })

  it("returns undefined when there are no diff blocks or no path", () => {
    expect(buildDiffMetadata({ toolCallId: "call_3", name: "edit_file", status: "completed" })).toBeUndefined()
    expect(
      buildDiffMetadata({
        toolCallId: "call_4",
        name: "edit_file",
        status: "completed",
        content: [{ type: "diff", oldText: "a\n", newText: "b\n" }],
      }),
    ).toBeUndefined()
    expect(
      buildDiffMetadata({
        toolCallId: "call_5",
        name: "edit_file",
        status: "completed",
        content: [{ type: "diff", path: "src/c.ts" }],
      }),
    ).toBeUndefined()
  })

  it("falls back to the raw input path when the diff block has none", () => {
    const meta = buildDiffMetadata({
      toolCallId: "call_7",
      name: "edit_file",
      status: "completed",
      rawInput: { path: "src/from-input.ts", old_str: "a", new_str: "b" },
      content: [{ type: "diff", oldText: "a\n", newText: "b\n" }],
    })
    expect(meta?.files[0]).toMatchObject({
      type: "update",
      relativePath: "src/from-input.ts",
      additions: 1,
      deletions: 1,
    })
  })

  it("uses zero-start hunk ranges when a diff side is empty", () => {
    const emptied = buildDiffMetadata({
      toolCallId: "call_8",
      name: "edit_file",
      status: "completed",
      content: [{ type: "diff", path: "src/c.ts", oldText: "a\n" }],
    })
    expect(emptied?.files[0]?.patch).toContain("@@ -1,1 +0,0 @@")
    expect(emptied?.files[0]).toMatchObject({ type: "update", additions: 0, deletions: 1 })
    const emptyAdd = buildDiffMetadata({
      toolCallId: "call_9",
      name: "edit_file",
      status: "completed",
      content: [{ type: "diff", path: "src/d.ts", newText: "" }],
    })
    expect(emptyAdd?.files[0]?.patch).toContain("@@ -0,0 +0,0 @@")
    expect(emptyAdd?.files[0]).toMatchObject({ type: "add", additions: 0, deletions: 0 })
  })

  it("preserves content order for multiple diff blocks", () => {
    const meta = buildDiffMetadata({
      toolCallId: "call_6",
      name: "edit_file",
      status: "completed",
      content: [
        { type: "diff", path: "src/first.ts", oldText: "a", newText: "b" },
        { type: "diff", path: "src/second.ts", newText: "c" },
      ],
    })
    expect(meta?.files.map((f) => [f.relativePath, f.type])).toEqual([
      ["src/first.ts", "update"],
      ["src/second.ts", "add"],
    ])
  })
})
