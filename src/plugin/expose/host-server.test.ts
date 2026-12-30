// Purpose: Unit tests for LocalToolBridgeServer, detectSessionToolAPI, and createBridgedCallTracker.
// Data & Logic Flow: vi.mock replaces CAPABILITIES for deterministic gamepad-list testing without Unix sockets; tests exercise bearer-token auth, allowlist/denylist filtering, subagent description enrichment, fail-closed 401/403/400/413/404/405 guards, MCP result/error mapping, bounded FIFO tracker semantics, and idempotent shutdown.
// Key Components: detectSessionToolAPI, createBridgedCallTracker, startLocalToolBridgeServer

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { CapabilityError } from "./capabilities/types"
import type { CapabilityAdapter } from "./capabilities/types"
import type {
  BridgedCallTracker,
  LocalToolBridgeServerHandle,
  SessionToolAPI,
  SessionToolDefinition,
  SessionToolExecuteResult,
} from "./host-server"
import {
  createBridgedCallTracker,
  detectSessionToolAPI,
  startLocalToolBridgeServer,
} from "./host-server"

const mockGamepadExecute = vi.fn<(input: Record<string, unknown>) => Promise<{ text: string }>>()

vi.mock("./capabilities/gamepad-list", () => {
  const adapter: CapabilityAdapter = {
    id: "gamepad-list",
    toolName: "gamepad-list",
    description: "Read-only gamepad daemon status",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: (input) => mockGamepadExecute(input),
  }
  return {
    CAPABILITIES: {
      "gamepad-list": () => adapter,
    },
  }
})

const BASE_DEFS: readonly SessionToolDefinition[] = [
  {
    id: "subagent",
    name: "subagent",
    description: "Delegate work to a subagent.",
    inputSchema: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
  },
  {
    id: "worktree_list",
    name: "list",
    namespace: "worktree",
    description: "List git worktrees.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    id: "skill",
    name: "skill",
    description: "Load a skill.",
    inputSchema: { type: "object", properties: { name: { type: "string" } } },
  },
  {
    id: "read",
    name: "read",
    description: "Read a file (hard-denylisted).",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
  },
  {
    id: "shell",
    name: "shell",
    description: "Run shell command.",
    inputSchema: { type: "object", properties: { command: { type: "string" } } },
  },
  {
    id: "desktop_click",
    name: "click",
    namespace: "desktop",
    description: "Click on screen.",
    inputSchema: { type: "object", properties: {} },
  },
]

function makeSessionTool(overrides: {
  definitions?: () => Promise<ReadonlyArray<SessionToolDefinition>>
  execute?: (input: { sessionID: string; tool: string; input: unknown; callID?: string }) => Promise<SessionToolExecuteResult>
} = {}): {
  api: SessionToolAPI
  definitionsSpy: ReturnType<typeof vi.fn<SessionToolAPI["definitions"]>>
  executeSpy: ReturnType<typeof vi.fn<SessionToolAPI["execute"]>>
} {
  const definitionsSpy = vi.fn<SessionToolAPI["definitions"]>(
    overrides.definitions ?? (async () => BASE_DEFS),
  )
  const executeSpy = vi.fn<SessionToolAPI["execute"]>(
    overrides.execute ??
      (async (input) => ({
        status: "completed",
        callID: input.callID ?? "call_1",
        content: [{ type: "text", text: `ok:${input.tool}` }],
      })),
  )
  return {
    api: { definitions: definitionsSpy, execute: executeSpy },
    definitionsSpy,
    executeSpy,
  }
}

const activeHandles: LocalToolBridgeServerHandle[] = []

async function startServer(opts: Parameters<typeof startLocalToolBridgeServer>[0]): Promise<LocalToolBridgeServerHandle> {
  const handle = await startLocalToolBridgeServer(opts)
  activeHandles.push(handle)
  return handle
}

beforeEach(() => {
  mockGamepadExecute.mockReset()
  mockGamepadExecute.mockResolvedValue({ text: JSON.stringify([{ path: "/dev/input/js0", name: "TestPad" }]) })
})

afterEach(async () => {
  while (activeHandles.length > 0) {
    const handle = activeHandles.pop()
    await handle?.close()
  }
})

describe("detectSessionToolAPI", () => {
  it("returns undefined on stock or malformed session objects", () => {
    expect(detectSessionToolAPI(undefined)).toBeUndefined()
    expect(detectSessionToolAPI(null)).toBeUndefined()
    expect(detectSessionToolAPI("not-an-object")).toBeUndefined()
    expect(detectSessionToolAPI({})).toBeUndefined()
    expect(detectSessionToolAPI({ tool: null })).toBeUndefined()
    expect(detectSessionToolAPI({ tool: {} })).toBeUndefined()
    expect(detectSessionToolAPI({ tool: { execute: async () => ({ status: "completed", callID: "1", content: [] }) } })).toBeUndefined()
    expect(detectSessionToolAPI({ tool: { definitions: async () => [] } })).toBeUndefined()
    expect(detectSessionToolAPI({ tool: { execute: "fn", definitions: async () => [] } })).toBeUndefined()
  })

  it("returns an adapter preserving this binding when both functions exist", async () => {
    const toolObj = {
      tag: "fork-host",
      async definitions() {
        if (this.tag !== "fork-host") throw new Error("lost this")
        return BASE_DEFS
      },
      async execute(input: { sessionID: string; tool: string; input: unknown }) {
        if (this.tag !== "fork-host") throw new Error("lost this")
        return {
          status: "completed" as const,
          callID: "c1",
          content: [{ type: "text", text: `${this.tag}:${input.tool}` }],
        }
      },
    }
    const api = detectSessionToolAPI({ tool: toolObj })
    expect(api).toBeDefined()
    const defs = await api!.definitions()
    expect(defs.length).toBe(BASE_DEFS.length)
    const result = await api!.execute({ sessionID: "ses_1", tool: "skill", input: {} })
    expect(result).toEqual({
      status: "completed",
      callID: "c1",
      content: [{ type: "text", text: "fork-host:skill" }],
    })
  })
})

describe("createBridgedCallTracker", () => {
  it("returns false when nothing is marked", () => {
    const tracker = createBridgedCallTracker()
    expect(tracker.consumeHandled("ses_1", "skill")).toBe(false)
  })

  it("consumes matching entries FIFO and isolates sessions", () => {
    const tracker = createBridgedCallTracker()
    tracker.markActive("ses_1", "skill")
    tracker.markActive("ses_1", "subagent")
    tracker.markActive("ses_1", "skill")
    tracker.markActive("ses_2", "skill")

    expect(tracker.consumeHandled("ses_1", "skill")).toBe(true)
    expect(tracker.consumeHandled("ses_1", "skill")).toBe(true)
    expect(tracker.consumeHandled("ses_1", "skill")).toBe(false)
    expect(tracker.consumeHandled("ses_1", "subagent")).toBe(true)
    expect(tracker.consumeHandled("ses_1", "subagent")).toBe(false)
    expect(tracker.consumeHandled("ses_2", "skill")).toBe(true)
    expect(tracker.consumeHandled("ses_2", "skill")).toBe(false)
  })

  it("caps entries at 64 per session and drops oldest beyond cap", () => {
    const tracker = createBridgedCallTracker()
    for (let i = 0; i < 70; i += 1) {
      tracker.markActive("ses_cap", `tool_${i}`)
    }
    // First 6 entries (0..5) must have been evicted; 6..69 remain.
    for (let i = 0; i < 6; i += 1) {
      expect(tracker.consumeHandled("ses_cap", `tool_${i}`)).toBe(false)
    }
    for (let i = 6; i < 70; i += 1) {
      expect(tracker.consumeHandled("ses_cap", `tool_${i}`)).toBe(true)
    }
    expect(tracker.consumeHandled("ses_cap", "tool_69")).toBe(false)
  })
})

describe("LocalToolBridgeServer GET /tools/list", () => {
  it("rejects missing, wrong, wrong-length, and non-Bearer authorization headers with 401", async () => {
    const { api } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["preset:coding"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
    })

    const resMissing = await fetch(`${handle.url}/tools/list`)
    expect(resMissing.status).toBe(401)

    const wrongSameLen = handle.token.startsWith("a")
      ? `b${handle.token.slice(1)}`
      : `a${handle.token.slice(1)}`
    const resWrong = await fetch(`${handle.url}/tools/list`, {
      headers: { Authorization: `Bearer ${wrongSameLen}` },
    })
    expect(resWrong.status).toBe(401)

    const resShort = await fetch(`${handle.url}/tools/list`, {
      headers: { Authorization: "Bearer short" },
    })
    expect(resShort.status).toBe(401)

    const resScheme = await fetch(`${handle.url}/tools/list`, {
      headers: { Authorization: `Basic ${handle.token}` },
    })
    expect(resScheme.status).toBe(401)
  })

  it("filters definitions via allowlist, exposes id as name, omits denylisted tools, and includes gamepad-list only when explicitly allowed", async () => {
    const { api } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["preset:coding", "read", "shell", "gamepad-list"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
      listAgents: async () => [
        { id: "build", mode: "primary", description: "Primary builder" },
        { id: "hidden-helper", mode: "subagent", hidden: true, description: "Hidden agent" },
        { id: "research", mode: "subagent", description: "Read-only codebase research" },
        { id: "review", mode: "all" },
      ],
    })

    const res = await fetch(`${handle.url}/tools/list`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
    }
    const names = body.tools.map((t) => t.name)
    expect(names).toEqual(["subagent", "worktree_list", "skill", "shell", "gamepad-list"])
    expect(names).not.toContain("read")
    expect(names).not.toContain("desktop_click")

    const subagent = body.tools.find((t) => t.name === "subagent")
    expect(subagent?.description).toBe(
      "Delegate work to a subagent.\n\nAvailable subagents:\n- research: Read-only codebase research\n- review",
    )
  })

  it("omits gamepad-list when only preset:v1 is allowlisted", async () => {
    const { api } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["preset:v1"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
    })

    const res = await fetch(`${handle.url}/tools/list`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { tools: Array<{ name: string }> }
    expect(body.tools.map((t) => t.name)).toEqual(["subagent", "worktree_list", "skill", "shell", "desktop_click"])
  })

  it("returns { tools: [] } for an empty or unmatched allowlist", async () => {
    const { api } = makeSessionTool()
    const emptyHandle = await startServer({
      sessionTool: api,
      allowlist: [],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
    })
    const resEmpty = await fetch(`${emptyHandle.url}/tools/list`, {
      headers: { Authorization: `Bearer ${emptyHandle.token}` },
    })
    expect(resEmpty.status).toBe(200)
    expect(await resEmpty.json()).toEqual({ tools: [] })

    const unmatchedHandle = await startServer({
      sessionTool: api,
      allowlist: ["does-not-exist"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
    })
    const resUnmatched = await fetch(`${unmatchedHandle.url}/tools/list`, {
      headers: { Authorization: `Bearer ${unmatchedHandle.token}` },
    })
    expect(resUnmatched.status).toBe(200)
    expect(await resUnmatched.json()).toEqual({ tools: [] })
  })

  it("keeps the tools list and emits a warn diagnostic when listAgents throws", async () => {
    const { api } = makeSessionTool()
    const diagnostics: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = []
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["subagent"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
      listAgents: async () => {
        throw new Error("secret-agent-failure-payload")
      },
      onDiagnostic: (level, message, fields) => diagnostics.push({ level, message, fields }),
    })

    const res = await fetch(`${handle.url}/tools/list`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { tools: Array<{ name: string; description: string }> }
    expect(body.tools).toEqual([
      {
        name: "subagent",
        description: "Delegate work to a subagent.",
        inputSchema: BASE_DEFS[0]!.inputSchema,
      },
    ])
    expect(diagnostics.some((d) => d.level === "warn")).toBe(true)
    expect(JSON.stringify(diagnostics)).not.toContain(handle.token)
    expect(JSON.stringify(diagnostics)).not.toContain("secret-agent-failure-payload")
  })
})

describe("LocalToolBridgeServer POST /tools/call", () => {
  it("rejects unauthorized calls with 401 without invoking execute", async () => {
    const { api, executeSpy } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["skill"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
    })

    const res = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer invalid" },
      body: JSON.stringify({
        name: "skill",
        arguments: { name: "x" },
        meta: { "antigravity.google/conversation_id": "conv_1" },
      }),
    })
    expect(res.status).toBe(401)
    expect(executeSpy).not.toHaveBeenCalled()
  })

  it("rejects missing, unknown, and auxiliary conversation ids with 403 without invoking execute", async () => {
    const { api, executeSpy } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["skill", "shell", "gamepad-list"],
      resolveSessionContext: (conv) => {
        if (conv === "conv_aux") return { openCodeSessionID: "ses_aux", isAux: true }
        if (conv === "conv_ok") return { openCodeSessionID: "ses_ok", isAux: false }
        return undefined
      },
    })

    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${handle.token}`,
    }

    const resMissing = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "skill", arguments: {} }),
    })
    expect(resMissing.status).toBe(403)

    const resNonString = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "skill", arguments: {}, meta: { "antigravity.google/conversation_id": 123 } }),
    })
    expect(resNonString.status).toBe(403)

    const resUnknown = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "skill", arguments: {}, meta: { "antigravity.google/conversation_id": "conv_unknown" } }),
    })
    expect(resUnknown.status).toBe(403)

    const resAux = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "skill", arguments: {}, meta: { "antigravity.google/conversation_id": "conv_aux" } }),
    })
    expect(resAux.status).toBe(403)

    const resAuxShell = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "shell", arguments: { command: "echo hi" }, meta: { "antigravity.google/conversation_id": "conv_aux" } }),
    })
    expect(resAuxShell.status).toBe(403)
    expect(await resAuxShell.json()).toEqual({ error: "forbidden", reason: "auxiliary_session" })

    const resAuxLocal = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "gamepad-list", arguments: {}, meta: { "antigravity.google/conversation_id": "conv_aux" } }),
    })
    expect(resAuxLocal.status).toBe(403)

    expect(executeSpy).not.toHaveBeenCalled()
    expect(mockGamepadExecute).not.toHaveBeenCalled()
  })

  it("rejects non-allowlisted and hard-denylisted tools with 403 without invoking execute", async () => {
    const { api, executeSpy } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["skill", "read"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
    })
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${handle.token}`,
    }

    for (const toolName of ["desktop_click", "read", "shell", "gamepad-list"]) {
      const res = await fetch(`${handle.url}/tools/call`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: toolName,
          arguments: {},
          meta: { "antigravity.google/conversation_id": "conv_1" },
        }),
      })
      expect(res.status).toBe(403)
    }

    expect(executeSpy).not.toHaveBeenCalled()
    expect(mockGamepadExecute).not.toHaveBeenCalled()
  })

  it("allows bridged shell calls for primary sessions when allowlisted", async () => {
    const { api, executeSpy } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["preset:coding"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
    })
    const res = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${handle.token}`,
      },
      body: JSON.stringify({
        name: "shell",
        arguments: { command: "echo ok" },
        meta: { "antigravity.google/conversation_id": "conv_1" },
      }),
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      content: [{ type: "text", text: "ok:shell" }],
      isError: false,
    })
    expect(executeSpy).toHaveBeenCalledWith({
      sessionID: "ses_1",
      tool: "shell",
      input: { command: "echo ok" },
    })
  })

  it("rejects malformed JSON with 400 and bodies over 2 MiB with 413", async () => {
    const { api, executeSpy } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["skill"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
    })
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${handle.token}`,
    }

    const resMalformed = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: "{not json",
    })
    expect(resMalformed.status).toBe(400)

    const oversized = JSON.stringify({
      name: "skill",
      arguments: { blob: "x".repeat(2 * 1024 * 1024 + 1024) },
      meta: { "antigravity.google/conversation_id": "conv_1" },
    })
    const resTooLarge = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: oversized,
    })
    expect(resTooLarge.status).toBe(413)
    expect(executeSpy).not.toHaveBeenCalled()
  })

  it("marks bridged call active, invokes execute with resolved sessionID, and maps completed and error results", async () => {
    const tracker: BridgedCallTracker = createBridgedCallTracker()
    const markSpy = vi.spyOn(tracker, "markActive")
    const diagnostics: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = []
    const { api, executeSpy } = makeSessionTool({
      execute: async (input) => {
        if (input.tool === "skill") {
          return {
            status: "completed",
            callID: "call_ok",
            content: [{ type: "text", text: "skill-body" }],
          }
        }
        return {
          status: "error",
          callID: "call_err",
          error: { message: "permission denied by host", type: "PermissionDenied" },
        }
      },
    })
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["skill", "worktree:*"],
      resolveSessionContext: (conv) => (conv === "conv_1" ? { openCodeSessionID: "ses_1", isAux: false } : undefined),
      bridgedCalls: tracker,
      onDiagnostic: (level, message, fields) => diagnostics.push({ level, message, fields }),
    })
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${handle.token}`,
    }

    const resOk = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "skill",
        arguments: { name: "my-secret-arg" },
        meta: { "antigravity.google/conversation_id": "conv_1" },
      }),
    })
    expect(resOk.status).toBe(200)
    expect(await resOk.json()).toEqual({
      content: [{ type: "text", text: "skill-body" }],
      isError: false,
    })
    expect(markSpy).toHaveBeenCalledWith("ses_1", "skill")
    expect(executeSpy).toHaveBeenCalledWith({
      sessionID: "ses_1",
      tool: "skill",
      input: { name: "my-secret-arg" },
    })

    const resErr = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "worktree_list",
        arguments: {},
        meta: { "antigravity.google/conversation_id": "conv_1" },
      }),
    })
    expect(resErr.status).toBe(200)
    expect(await resErr.json()).toEqual({
      content: [{ type: "text", text: "permission denied by host" }],
      isError: true,
    })
    expect(markSpy).toHaveBeenCalledWith("ses_1", "worktree_list")

    const diagText = JSON.stringify(diagnostics)
    expect(diagText).not.toContain(handle.token)
    expect(diagText).not.toContain("my-secret-arg")
    expect(diagText).not.toContain("skill-body")
  })

  it("maps thrown execute errors to a safe MCP error result without crashing or leaking payloads", async () => {
    const diagnostics: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = []
    const { api } = makeSessionTool({
      execute: async () => {
        throw new Error("boom with secret-arg-value")
      },
    })
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["skill"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
      onDiagnostic: (level, message, fields) => diagnostics.push({ level, message, fields }),
    })

    const res = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${handle.token}`,
      },
      body: JSON.stringify({
        name: "skill",
        arguments: { token: "secret-arg-value" },
        meta: { "antigravity.google/conversation_id": "conv_1" },
      }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { content: Array<{ type: string; text: string }>; isError: boolean }
    expect(body.isError).toBe(true)
    expect(body.content[0]?.type).toBe("text")
    expect(body.content[0]?.text).not.toContain("secret-arg-value")
    expect(JSON.stringify(diagnostics)).not.toContain("secret-arg-value")
    expect(JSON.stringify(diagnostics)).not.toContain(handle.token)
  })

  it("executes explicit gamepad-list directly and maps CapabilityError payload-free", async () => {
    const { api, executeSpy } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: ["gamepad-list"],
      resolveSessionContext: () => ({ openCodeSessionID: "ses_1", isAux: false }),
    })
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${handle.token}`,
    }

    const resOk = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "gamepad-list",
        arguments: {},
        meta: { "antigravity.google/conversation_id": "conv_1" },
      }),
    })
    expect(resOk.status).toBe(200)
    expect(await resOk.json()).toEqual({
      content: [{ type: "text", text: JSON.stringify([{ path: "/dev/input/js0", name: "TestPad" }]) }],
      isError: false,
    })
    expect(mockGamepadExecute).toHaveBeenCalledTimes(1)
    expect(executeSpy).not.toHaveBeenCalled()

    mockGamepadExecute.mockRejectedValueOnce(new CapabilityError("gamepad.list", "connect"))
    const resErr = await fetch(`${handle.url}/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "gamepad-list",
        arguments: {},
        meta: { "antigravity.google/conversation_id": "conv_1" },
      }),
    })
    expect(resErr.status).toBe(200)
    expect(await resErr.json()).toEqual({
      content: [{ type: "text", text: "gamepad.list failed in phase connect" }],
      isError: true,
    })
  })
})

describe("LocalToolBridgeServer routing and shutdown", () => {
  it("returns 404 for unknown paths and 405 for wrong methods", async () => {
    const { api } = makeSessionTool()
    const handle = await startServer({
      sessionTool: api,
      allowlist: [],
      resolveSessionContext: () => undefined,
    })
    const headers = { Authorization: `Bearer ${handle.token}` }

    const resNotFound = await fetch(`${handle.url}/unknown`, { headers })
    expect(resNotFound.status).toBe(404)

    const resListPost = await fetch(`${handle.url}/tools/list`, { method: "POST", headers })
    expect(resListPost.status).toBe(405)

    const resCallGet = await fetch(`${handle.url}/tools/call`, { method: "GET", headers })
    expect(resCallGet.status).toBe(405)
  })

  it("closes idempotently and refuses connections after close()", async () => {
    const { api } = makeSessionTool()
    const handle = await startLocalToolBridgeServer({
      sessionTool: api,
      allowlist: [],
      resolveSessionContext: () => undefined,
    })
    expect(handle.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(handle.token).toMatch(/^[0-9a-f]{64}$/)

    await Promise.all([handle.close(), handle.close()])
    await expect(
      fetch(`${handle.url}/tools/list`, { headers: { Authorization: `Bearer ${handle.token}` } }),
    ).rejects.toThrow()
  })
})
