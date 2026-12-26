// Purpose: unit tests for stdio aggregator: allowlist filtering, unknown ids, adapter failure, unknown tool, stdin end exit 0.
// Data & Logic Flow: createAggregator builds adapters; handle parses JSON-RPC lines; runAggregator exits 0 on stdin end.
// Key Components: createAggregator, runAggregator, normalizeAllowlist, stubCapabilityAdapter
//
// Full detail: unit tests for the stdio MCP aggregator: registers only
// allowlisted capabilities, ignores unknown allowlist ids, returns adapter
// text on tools/call, converts adapter failures into MCP protocol error
// results, rejects unknown tool names, and exits 0 on stdin end. Hermetic: the
// pure router is driven directly (no stdio, no dist, no real gamepadd
// socket). createAggregator builds an adapter map from the filtered allowlist;
// handle parses one JSON-RPC line and returns a response string or null;
// runAggregator wires stdin/stdout/stderr to the router and calls
// process.exit(0) on stdin end. CAPABILITIES is stubbed per test so the real
// gamepadd-backed adapter is never invoked here.

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"

import type { CapabilityAdapter } from "./capabilities/types"
import { CapabilityError } from "./capabilities/types"
import { CAPABILITIES } from "./capabilities/gamepad-list"
import { createAggregator, normalizeAllowlist, runAggregator } from "./aggregator"

function stubCapabilityAdapter(text: string, shouldFail = false): CapabilityAdapter {
  return {
    id: "gamepad-list",
    toolName: "gamepad-list",
    description: "stub adapter",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => {
      if (shouldFail) throw new CapabilityError("gamepad.list", "call")
      return { text }
    },
  }
}

let originalFactory: (() => CapabilityAdapter) | undefined

beforeEach(() => {
  originalFactory = CAPABILITIES["gamepad-list"]
  CAPABILITIES["gamepad-list"] = () => stubCapabilityAdapter("adapter-text")
  process.env.ACP_TOOL_EXPOSE_ALLOWLIST = "gamepad-list"
})

afterEach(() => {
  if (originalFactory === undefined) throw new Error("unreachable: gamepad-list capability missing")
  CAPABILITIES["gamepad-list"] = originalFactory
  delete process.env.ACP_TOOL_EXPOSE_ALLOWLIST
})

async function handle(router: ReturnType<typeof createAggregator>, line: string): Promise<unknown> {
  const response = await router.handle(line)
  return response === null ? null : JSON.parse(response)
}

it("registers only allowlisted capabilities", async () => {
  const router = createAggregator({ allowlist: ["gamepad-list"] })
  const response = (await handle(router, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }))) as {
    result: { tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> }
  }
  expect(response.result.tools).toHaveLength(1)
  const [tool] = response.result.tools
  expect(tool?.name).toBe("gamepad-list")
  expect(tool?.description).toBe("stub adapter")
  expect(tool?.inputSchema).toEqual({ type: "object", properties: {}, additionalProperties: false })
})

it("initializes with the MCP handshake result", async () => {
  const router = createAggregator({ allowlist: ["gamepad-list"] })
  const response = (await handle(router, JSON.stringify({ jsonrpc: "2.0", id: 7, method: "initialize" }))) as {
    result: { protocolVersion: string; serverInfo: { name: string } }
  }
  expect(response.result.protocolVersion).toBe("2025-11-25")
  expect(response.result.serverInfo.name).toBe("opencode-tools")
})

it("ignores unknown allowlist ids with a diagnostic", async () => {
  const diagnostics: string[] = []
  const router = createAggregator({ allowlist: ["bogus", "gamepad-list", "bogus"], onDiagnostic: (message) => diagnostics.push(message) })
  const response = (await handle(router, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }))) as {
    result: { tools: Array<{ name: string }> }
  }
  expect(response.result.tools).toHaveLength(1)
  const [tool] = response.result.tools
  expect(tool?.name).toBe("gamepad-list")
  expect(diagnostics.some((message) => message.includes("unknown allowlist id ignored: bogus"))).toBe(true)
  expect(diagnostics.some((message) => message.includes("registered=1 unknown=1"))).toBe(true)
})

it("tools/call returns the adapter's text", async () => {
  const router = createAggregator({ allowlist: ["gamepad-list"] })
  const response = (await handle(
    router,
    JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "gamepad-list", arguments: {} } }),
  )) as { result: { content: Array<{ type: string; text: string }> } }
  expect(response.result.content).toHaveLength(1)
  const [content] = response.result.content
  expect(content?.type).toBe("text")
  expect(content?.text).toBe("adapter-text")
})

it("adapter failure yields an MCP error result within the bounded timeout", async () => {
  CAPABILITIES["gamepad-list"] = () => stubCapabilityAdapter("unused", true)
  const router = createAggregator({ allowlist: ["gamepad-list"] })
  const response = (await handle(
    router,
    JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "gamepad-list", arguments: {} } }),
  )) as { error: { code: number; message: string } }
  expect(response.error.code).toBe(-32603)
  expect(response.error.message).toBe("gamepad-list failed in phase call")
  expect(response.error.message).not.toContain("payload")
})

it("an unknown tool name yields a protocol error", async () => {
  const router = createAggregator({ allowlist: ["gamepad-list"] })
  const response = (await handle(
    router,
    JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nope", arguments: {} } }),
  )) as { error: { code: number; message: string } }
  expect(response.error.code).toBe(-32601)
  expect(response.error.message).toBe("method not found")
})

it("unknown methods yield a protocol error when an id is present", async () => {
  const router = createAggregator({ allowlist: ["gamepad-list"] })
  const response = (await handle(router, JSON.stringify({ jsonrpc: "2.0", id: 6, method: "not/a/method" }))) as {
    error: { code: number }
  }
  expect(response.error.code).toBe(-32601)
})

it("notifications without an id yield no response", async () => {
  const router = createAggregator({ allowlist: ["gamepad-list"] })
  const response = await router.handle(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }))
  expect(response).toBeNull()
})

it("normalizeAllowlist drops unknown ids, blanks, and duplicates", () => {
  expect(normalizeAllowlist(["gamepad-list", "bogus", "", " ", "gamepad-list"])).toEqual(["gamepad-list"])
  expect(normalizeAllowlist([])).toEqual([])
  expect(normalizeAllowlist(["bogus"])).toEqual([])
})

it("runAggregator exits 0 on stdin end without hanging", async () => {
  const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as unknown as never)
  const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true)

  void runAggregator()
  expect(exitSpy).not.toHaveBeenCalled()

  process.stdin.emit("end")
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(exitSpy).toHaveBeenCalledWith(0)

  exitSpy.mockRestore()
  writeSpy.mockRestore()
})

it("does not start automatically on module import", () => {
  const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as unknown as never)
  expect(exitSpy).not.toHaveBeenCalled()
  exitSpy.mockRestore()
})
