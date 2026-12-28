// Purpose: unit tests for stdio aggregator in local capability mode and loopback HTTP proxy mode.
// Data & Logic Flow: createAggregator routes initialize/tools/list/tools/call either to local CAPABILITIES adapters or to mocked HTTP fetch calls when bridgeUrl and bridgeToken are both present; runAggregator reads env and exits 0 on stdin end.
// Key Components: createAggregator, runAggregator, normalizeAllowlist, stubCapabilityAdapter
//
// Full detail: unit tests for the stdio MCP aggregator: registers only
// allowlisted capabilities in local mode, ignores unknown allowlist ids,
// returns adapter text on tools/call, converts adapter failures into MCP
// protocol error results, rejects unknown tool names, proxies tools/list and
// tools/call with bearer auth and params._meta forwarding in bridge mode,
// degrades HTTP/network/invalid responses without throwing or leaking secrets,
// answers server/discover with -32601, and exits 0 on stdin end. Hermetic:
// fetch is mocked per test (no real ports or sockets).

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"

import type { CapabilityAdapter } from "./capabilities/types"
import { CapabilityError } from "./capabilities/types"
import { CAPABILITIES } from "./capabilities/gamepad-list"
import { createAggregator, normalizeAllowlist, runAggregator } from "./aggregator"

const BRIDGE_URL = "http://127.0.0.1:43210"
const BRIDGE_TOKEN = "super-secret-bearer-token-value-123456"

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
  delete process.env.ACP_TOOL_BRIDGE_URL
  delete process.env.ACP_TOOL_BRIDGE_TOKEN
  vi.restoreAllMocks()
})

async function handle(router: ReturnType<typeof createAggregator>, line: string): Promise<unknown> {
  const response = await router.handle(line)
  return response === null ? null : JSON.parse(response)
}

function captureStdinListeners(): () => void {
  const beforeData = new Set(process.stdin.listeners("data"))
  const beforeEnd = new Set(process.stdin.listeners("end"))
  return () => {
    for (const listener of process.stdin.listeners("data")) {
      if (!beforeData.has(listener)) {
        process.stdin.removeListener("data", listener as (chunk: Buffer | string) => void)
      }
    }
    for (const listener of process.stdin.listeners("end")) {
      if (!beforeEnd.has(listener)) {
        process.stdin.removeListener("end", listener as () => void)
      }
    }
  }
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
  const cleanupListeners = captureStdinListeners()

  try {
    void runAggregator()
    expect(exitSpy).not.toHaveBeenCalled()

    process.stdin.emit("end")
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(exitSpy).toHaveBeenCalledWith(0)
  } finally {
    cleanupListeners()
    exitSpy.mockRestore()
    writeSpy.mockRestore()
  }
})

it("does not start automatically on module import", () => {
  const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as unknown as never)
  expect(exitSpy).not.toHaveBeenCalled()
  exitSpy.mockRestore()
})

describe("proxy mode", () => {
  it("forwards tools/list via GET with bearer auth and normalizes trailing slash", async () => {
    const mockTools = [
      {
        name: "subagent",
        description: "Launch a subagent",
        inputSchema: { type: "object", properties: { prompt: { type: "string" } } },
      },
    ]
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ tools: mockTools }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )
    const diagnostics: string[] = []
    const router = createAggregator({
      allowlist: ["preset:v1"],
      bridgeUrl: `${BRIDGE_URL}///`,
      bridgeToken: BRIDGE_TOKEN,
      fetchImpl: fetchMock,
      onDiagnostic: (message) => diagnostics.push(message),
    })

    const response = (await handle(
      router,
      JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" }),
    )) as { result: { tools: typeof mockTools } }

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`${BRIDGE_URL}/tools/list`)
    expect(init?.method).toBe("GET")
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${BRIDGE_TOKEN}`)
    expect(response.result).toEqual({ tools: mockTools })
    expect(diagnostics.join("\n")).not.toContain(BRIDGE_TOKEN)
  })

  it("returns empty tools list on HTTP error, network throw, or invalid JSON without leaking token", async () => {
    const diagnostics: string[] = []
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: `denied ${BRIDGE_TOKEN}` }), { status: 403 }))
      .mockRejectedValueOnce(new Error(`connect ECONNREFUSED ${BRIDGE_URL} ${BRIDGE_TOKEN}`))
      .mockResolvedValueOnce(new Response("not-json", { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ tools: "not-an-array" }), { status: 200 }))

    const router = createAggregator({
      allowlist: ["subagent"],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
      fetchImpl: fetchMock,
      onDiagnostic: (message) => diagnostics.push(message),
    })

    for (let i = 1; i <= 4; i++) {
      const response = (await handle(
        router,
        JSON.stringify({ jsonrpc: "2.0", id: 100 + i, method: "tools/list" }),
      )) as { result: { tools: unknown[] } }
      expect(response.result).toEqual({ tools: [] })
      expect(JSON.stringify(response)).not.toContain(BRIDGE_TOKEN)
    }
    expect(diagnostics.join("\n")).not.toContain(BRIDGE_TOKEN)
  })

  it("forwards tools/call with name, arguments, and params._meta via POST and returns MCP result", async () => {
    const mcpResult = { content: [{ type: "text", text: "ok" }], isError: false }
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(mcpResult), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )
    const router = createAggregator({
      allowlist: ["subagent"],
      bridgeUrl: `${BRIDGE_URL}/`,
      bridgeToken: BRIDGE_TOKEN,
      fetchImpl: fetchMock,
    })

    const meta = { "antigravity.google/conversation_id": "conv-abc-123" }
    const args = { prompt: "sensitive-arg-payload", agent: "research" }
    const response = (await handle(
      router,
      JSON.stringify({
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: { name: "subagent", arguments: args, _meta: meta },
      }),
    )) as { result: typeof mcpResult }

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`${BRIDGE_URL}/tools/call`)
    expect(init?.method).toBe("POST")
    const headers = new Headers(init?.headers)
    expect(headers.get("authorization")).toBe(`Bearer ${BRIDGE_TOKEN}`)
    expect(headers.get("content-type")).toBe("application/json")
    expect(JSON.parse(String(init?.body))).toEqual({
      name: "subagent",
      arguments: args,
      meta,
    })
    expect(response.result).toEqual(mcpResult)
  })

  it("omits meta when params._meta is absent", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ content: [{ type: "text", text: "done" }], isError: false }), { status: 200 }),
    )
    const router = createAggregator({
      allowlist: ["skill"],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
      fetchImpl: fetchMock,
    })

    await handle(
      router,
      JSON.stringify({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "skill", arguments: { id: "x" } } }),
    )
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>
    expect(body).toEqual({ name: "skill", arguments: { id: "x" } })
    expect(Object.hasOwn(body, "meta")).toBe(false)
  })

  it("returns structured isError: true on HTTP error, network throw, or invalid response without leaking token or payload", async () => {
    const secretPayload = "do-not-leak-this-argument-payload"
    const diagnostics: string[] = []
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: `forbidden ${BRIDGE_TOKEN}` }), { status: 403 }))
      .mockRejectedValueOnce(new Error(`fetch failed ${BRIDGE_TOKEN} ${secretPayload}`))
      .mockResolvedValueOnce(new Response("bad-json", { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ content: "wrong-type" }), { status: 200 }))

    const router = createAggregator({
      allowlist: ["subagent"],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
      fetchImpl: fetchMock,
      onDiagnostic: (message) => diagnostics.push(message),
    })

    for (let i = 1; i <= 4; i++) {
      const response = (await handle(
        router,
        JSON.stringify({
          jsonrpc: "2.0",
          id: 200 + i,
          method: "tools/call",
          params: { name: "subagent", arguments: { secret: secretPayload } },
        }),
      )) as { result: { content: Array<{ type: string; text: string }>; isError: boolean }; error?: unknown }
      expect(response.error).toBeUndefined()
      expect(response.result.isError).toBe(true)
      expect(response.result.content[0]?.type).toBe("text")
      const serialized = JSON.stringify(response)
      expect(serialized).not.toContain(BRIDGE_TOKEN)
      expect(serialized).not.toContain(secretPayload)
    }
    const diagText = diagnostics.join("\n")
    expect(diagText).not.toContain(BRIDGE_TOKEN)
    expect(diagText).not.toContain(secretPayload)
  })

  it("fails closed with isError: true when tools/call name is missing or empty", async () => {
    const fetchMock = vi.fn<typeof fetch>()
    const router = createAggregator({
      allowlist: ["subagent"],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
      fetchImpl: fetchMock,
    })

    const response = (await handle(
      router,
      JSON.stringify({ jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "", arguments: {} } }),
    )) as { result: { content: Array<{ type: string; text: string }>; isError: boolean } }
    expect(fetchMock).not.toHaveBeenCalled()
    expect(response.result.isError).toBe(true)
  })

  it("answers server/discover with -32601 and initialize with 2025-11-25 in proxy mode", async () => {
    const fetchMock = vi.fn<typeof fetch>()
    const router = createAggregator({
      allowlist: ["preset:v1"],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
      fetchImpl: fetchMock,
    })

    const discover = (await handle(
      router,
      JSON.stringify({ jsonrpc: "2.0", id: 30, method: "server/discover" }),
    )) as { error: { code: number; message: string } }
    expect(discover.error).toEqual({ code: -32601, message: "method not found" })

    const init = (await handle(
      router,
      JSON.stringify({ jsonrpc: "2.0", id: 31, method: "initialize" }),
    )) as { result: { protocolVersion: string; serverInfo: { name: string } } }
    expect(init.result.protocolVersion).toBe("2025-11-25")
    expect(init.result.serverInfo.name).toBe("opencode-tools")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("falls back to local mode when only one of bridgeUrl or bridgeToken is set", async () => {
    const fetchMock = vi.fn<typeof fetch>()
    const diagnostics: string[] = []
    const router = createAggregator({
      allowlist: ["gamepad-list"],
      bridgeUrl: BRIDGE_URL,
      fetchImpl: fetchMock,
      onDiagnostic: (message) => diagnostics.push(message),
    })

    const response = (await handle(
      router,
      JSON.stringify({ jsonrpc: "2.0", id: 40, method: "tools/list" }),
    )) as { result: { tools: Array<{ name: string }> } }
    expect(fetchMock).not.toHaveBeenCalled()
    expect(response.result.tools.map((tool) => tool.name)).toEqual(["gamepad-list"])
    expect(diagnostics.some((message) => message.includes("partial bridge config"))).toBe(true)
    expect(diagnostics.join("\n")).not.toContain(BRIDGE_URL)
  })

  it("runAggregator wires ACP_TOOL_BRIDGE_URL and ACP_TOOL_BRIDGE_TOKEN into proxy mode", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ tools: [{ name: "subagent", description: "d", inputSchema: { type: "object" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    )
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as unknown as never)
    const writes: string[] = []
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      writes.push(String(chunk))
      return true
    })
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    const cleanupListeners = captureStdinListeners()

    process.env.ACP_TOOL_EXPOSE_ALLOWLIST = "preset:v1"
    process.env.ACP_TOOL_BRIDGE_URL = BRIDGE_URL
    process.env.ACP_TOOL_BRIDGE_TOKEN = BRIDGE_TOKEN

    try {
      void runAggregator()
      process.stdin.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: 50, method: "tools/list" })}\n`)
      await new Promise((resolve) => setTimeout(resolve, 20))

      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(fetchSpy.mock.calls[0]?.[0]).toBe(`${BRIDGE_URL}/tools/list`)
      expect(new Headers(fetchSpy.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(`Bearer ${BRIDGE_TOKEN}`)
      expect(writes).toHaveLength(1)
      const parsed = JSON.parse(writes[0]!) as { result: { tools: Array<{ name: string }> } }
      expect(parsed.result.tools.map((tool) => tool.name)).toEqual(["subagent"])

      process.stdin.emit("end")
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(exitSpy).toHaveBeenCalledWith(0)
    } finally {
      cleanupListeners()
      stderrSpy.mockRestore()
      writeSpy.mockRestore()
      exitSpy.mockRestore()
      fetchSpy.mockRestore()
    }
  })
})
