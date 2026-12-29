// Purpose: Loopback HTTP tool-bridge server, host SessionToolAPI feature detection, and per-session bridged-call tracker.
// Data & Logic Flow: startLocalToolBridgeServer binds 127.0.0.1:0 with a timingSafeEqual bearer token; GET /tools/list filters sessionTool definitions via allowlist, enriches subagent descriptions, and appends explicitly allowlisted local capabilities; POST /tools/call enforces body cap, session lookup, non-aux isolation, and allowlist re-check before invoking local capabilities or sessionTool.execute and mapping results to MCP shapes.
// Key Components: SessionToolDefinition, SessionToolExecuteResult, SessionToolAPI, detectSessionToolAPI, BridgedCallTracker, createBridgedCallTracker, startLocalToolBridgeServer

import { randomBytes, timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"

import { filterExposedTools, isHardDenylisted, isToolAllowlisted } from "./allowlist"
import { CAPABILITIES } from "./capabilities/gamepad-list"
import { CapabilityError, type CapabilityAdapter } from "./capabilities/types"
import { isRecord, nonEmptyString } from "./guards"

const CONVERSATION_ID_META_KEY = "antigravity.google/conversation_id"
const MAX_BODY_BYTES = 2 * 1024 * 1024
const MAX_BRIDGED_CALLS_PER_SESSION = 64

export interface SessionToolDefinition {
  readonly id: string
  readonly name: string
  readonly namespace?: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

export type SessionToolExecuteResult =
  | {
      status: "completed"
      callID: string
      content: ReadonlyArray<Record<string, unknown>>
      output?: unknown
      metadata?: Record<string, unknown>
    }
  | {
      status: "error"
      callID: string
      error: { message: string; type?: string }
      metadata?: Record<string, unknown>
    }

export interface SessionToolAPI {
  execute: (input: {
    sessionID: string
    tool: string
    input: unknown
    callID?: string
  }) => Promise<SessionToolExecuteResult>
  definitions: () => Promise<ReadonlyArray<SessionToolDefinition>>
}

interface SessionContext {
  openCodeSessionID: string
  isAux: boolean
}

interface BridgeAgentSummary {
  id: string
  mode?: string
  hidden?: boolean
  description?: string
}

export interface BridgedCallTracker {
  markActive(sessionID: string, toolName: string): void
  consumeHandled(sessionID: string, toolName: string): boolean
}

export interface LocalToolBridgeServerOptions {
  sessionTool: SessionToolAPI
  allowlist: readonly string[]
  resolveSessionContext: (conversationId: string) => SessionContext | undefined
  listAgents?: () => Promise<ReadonlyArray<BridgeAgentSummary>>
  bridgedCalls?: BridgedCallTracker
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
}

export interface LocalToolBridgeServerHandle {
  url: string
  token: string
  close: () => Promise<void>
}

interface McpToolEntry {
  name: string
  description: string
  inputSchema: Readonly<Record<string, unknown>>
}

function errorType(err: unknown): string {
  return err instanceof Error ? err.name : typeof err
}

export function detectSessionToolAPI(session: unknown): SessionToolAPI | undefined {
  if (!isRecord(session)) return undefined
  const tool = session.tool
  if (!isRecord(tool)) return undefined
  const execute = tool.execute
  const definitions = tool.definitions
  if (typeof execute !== "function" || typeof definitions !== "function") return undefined
  return {
    execute: (input) => execute.call(tool, input) as Promise<SessionToolExecuteResult>,
    definitions: () => definitions.call(tool) as Promise<ReadonlyArray<SessionToolDefinition>>,
  }
}

export function createBridgedCallTracker(): BridgedCallTracker {
  const activeBySession = new Map<string, string[]>()
  return {
    markActive(sessionID: string, toolName: string): void {
      let queue = activeBySession.get(sessionID)
      if (queue === undefined) {
        queue = []
        activeBySession.set(sessionID, queue)
      }
      queue.push(toolName)
      if (queue.length > MAX_BRIDGED_CALLS_PER_SESSION) {
        queue.splice(0, queue.length - MAX_BRIDGED_CALLS_PER_SESSION)
      }
    },
    consumeHandled(sessionID: string, toolName: string): boolean {
      const queue = activeBySession.get(sessionID)
      if (queue === undefined) return false
      const idx = queue.indexOf(toolName)
      if (idx === -1) return false
      queue.splice(idx, 1)
      if (queue.length === 0) activeBySession.delete(sessionID)
      return true
    },
  }
}

function isAuthorized(header: string | string[] | undefined, expected: Buffer): boolean {
  if (typeof header !== "string") return false
  const actual = Buffer.from(header, "utf8")
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
  closeConnection = false,
): void {
  const payload = JSON.stringify(body)
  const headers: Record<string, string | number> = {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload, "utf8"),
  }
  if (closeConnection) headers.connection = "close"
  res.writeHead(statusCode, headers)
  res.end(payload)
}

type BodyParseResult =
  | { ok: true; value: unknown }
  | { ok: false; status: 400 | 413; error: string }

function readJsonBody(req: IncomingMessage): Promise<BodyParseResult> {
  const contentLengthHeader = req.headers["content-length"]
  if (typeof contentLengthHeader === "string") {
    const declared = Number(contentLengthHeader)
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      req.resume()
      return Promise.resolve({ ok: false, status: 413, error: "payload_too_large" })
    }
  }
  return new Promise<BodyParseResult>((resolve) => {
    const chunks: Buffer[] = []
    let received = 0
    let exceeded = false
    let settled = false
    const finish = (result: BodyParseResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    req.on("data", (chunk: Buffer | string) => {
      if (exceeded) return
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk
      received += buf.length
      if (received > MAX_BODY_BYTES) {
        exceeded = true
        chunks.length = 0
        finish({ ok: false, status: 413, error: "payload_too_large" })
        return
      }
      chunks.push(buf)
    })
    req.on("end", () => {
      if (exceeded) return
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
        finish({ ok: true, value: parsed })
      } catch {
        finish({ ok: false, status: 400, error: "invalid_json" })
      }
    })
    req.on("error", () => {
      finish({ ok: false, status: 400, error: "invalid_body" })
    })
  })
}

async function formatSubagentSuffix(
  listAgents: (() => Promise<ReadonlyArray<BridgeAgentSummary>>) | undefined,
  onDiagnostic: LocalToolBridgeServerOptions["onDiagnostic"],
): Promise<string> {
  if (listAgents === undefined) return ""
  let agents: ReadonlyArray<BridgeAgentSummary>
  try {
    agents = await listAgents()
  } catch (err) {
    onDiagnostic?.("warn", "expose: failed to list agents for subagent description", {
      errorType: errorType(err),
    })
    return ""
  }
  const available = agents.filter((agent) => agent.mode !== "primary" && agent.hidden !== true)
  if (available.length === 0) return ""
  const lines = available.map((agent) => {
    const desc = typeof agent.description === "string" ? agent.description.trim() : ""
    return desc.length > 0 ? `- ${agent.id}: ${desc}` : `- ${agent.id}`
  })
  return `\n\nAvailable subagents:\n${lines.join("\n")}`
}

async function handleToolsList(
  res: ServerResponse,
  opts: LocalToolBridgeServerOptions,
): Promise<void> {
  let definitions: ReadonlyArray<SessionToolDefinition>
  try {
    definitions = await opts.sessionTool.definitions()
  } catch (err) {
    opts.onDiagnostic?.("warn", "expose: failed to resolve tool definitions", {
      errorType: errorType(err),
    })
    writeJson(res, 500, { error: "definitions_failed" })
    return
  }
  const exposed = filterExposedTools(definitions, opts.allowlist)
  const hasSubagent = exposed.some((tool) => tool.id === "subagent")
  const subagentSuffix = hasSubagent
    ? await formatSubagentSuffix(opts.listAgents, opts.onDiagnostic)
    : ""
  const tools: McpToolEntry[] = exposed.map((tool) => ({
    name: tool.id,
    description: tool.id === "subagent" ? `${tool.description}${subagentSuffix}` : tool.description,
    inputSchema: tool.inputSchema,
  }))
  const existingNames = new Set(tools.map((tool) => tool.name))
  for (const factory of Object.values(CAPABILITIES)) {
    const adapter = factory()
    if (existingNames.has(adapter.toolName)) continue
    if (!isToolAllowlisted({ id: adapter.id, name: adapter.toolName }, opts.allowlist)) continue
    tools.push({
      name: adapter.toolName,
      description: adapter.description,
      inputSchema: adapter.inputSchema,
    })
    existingNames.add(adapter.toolName)
  }
  writeJson(res, 200, { tools })
}

type AuthorizedCall = {
  ok: true
  name: string
  args: unknown
  context: SessionContext
}

async function authorizeBridgeCall(
  req: IncomingMessage,
  res: ServerResponse,
  opts: LocalToolBridgeServerOptions,
): Promise<AuthorizedCall | undefined> {
  const parsedBody = await readJsonBody(req)
  if (!parsedBody.ok) {
    writeJson(res, parsedBody.status, { error: parsedBody.error }, parsedBody.status === 413)
    return undefined
  }
  if (!isRecord(parsedBody.value)) {
    writeJson(res, 400, { error: "invalid_json" })
    return undefined
  }
  const name = typeof parsedBody.value.name === "string" ? parsedBody.value.name : ""
  if (name.length === 0) {
    writeJson(res, 400, { error: "invalid_tool_name" })
    return undefined
  }
  const meta = isRecord(parsedBody.value.meta) ? parsedBody.value.meta : undefined
  const conversationId = nonEmptyString(meta?.[CONVERSATION_ID_META_KEY])
  if (conversationId === undefined) {
    opts.onDiagnostic?.("warn", "expose: tool call rejected", { reason: "missing_conversation_id", tool: name })
    writeJson(res, 403, { error: "forbidden", reason: "missing_conversation_id" })
    return undefined
  }
  const context = opts.resolveSessionContext(conversationId)
  if (context === undefined) {
    opts.onDiagnostic?.("warn", "expose: tool call rejected", { reason: "unknown_session", tool: name })
    writeJson(res, 403, { error: "forbidden", reason: "unknown_session" })
    return undefined
  }
  if (context.isAux) {
    opts.onDiagnostic?.("warn", "expose: tool call rejected", { reason: "auxiliary_session", tool: name })
    writeJson(res, 403, { error: "forbidden", reason: "auxiliary_session" })
    return undefined
  }
  return { ok: true, name, args: parsedBody.value.arguments ?? {}, context }
}

async function handleLocalCapabilityCall(
  res: ServerResponse,
  adapter: CapabilityAdapter,
  args: unknown,
  opts: LocalToolBridgeServerOptions,
): Promise<void> {
  const allowed =
    !isHardDenylisted({ id: adapter.id, name: adapter.toolName }) &&
    isToolAllowlisted({ id: adapter.id, name: adapter.toolName }, opts.allowlist)
  if (!allowed) {
    opts.onDiagnostic?.("warn", "expose: tool call rejected", { reason: "tool_not_allowed", tool: adapter.toolName })
    writeJson(res, 403, { error: "forbidden", reason: "tool_not_allowed" })
    return
  }
  try {
    const output = await adapter.execute(isRecord(args) ? args : {})
    writeJson(res, 200, { content: [{ type: "text", text: output.text }], isError: false })
  } catch (err) {
    const phase = err instanceof CapabilityError ? err.phase : "call"
    const text = err instanceof CapabilityError ? err.message : `${adapter.id} failed in phase ${phase}`
    opts.onDiagnostic?.("warn", "expose: capability execution failed", { tool: adapter.toolName, phase })
    writeJson(res, 200, { content: [{ type: "text", text }], isError: true })
  }
}

async function handleSessionToolCall(
  res: ServerResponse,
  name: string,
  args: unknown,
  openCodeSessionID: string,
  opts: LocalToolBridgeServerOptions,
): Promise<void> {
  let definitions: ReadonlyArray<SessionToolDefinition>
  try {
    definitions = await opts.sessionTool.definitions()
  } catch (err) {
    opts.onDiagnostic?.("warn", "expose: failed to resolve tool definitions during call", {
      tool: name,
      errorType: errorType(err),
    })
    writeJson(res, 200, { content: [{ type: "text", text: "failed to resolve tool definitions" }], isError: true })
    return
  }
  const exposed = filterExposedTools(definitions, opts.allowlist)
  if (!exposed.some((tool) => tool.id === name)) {
    opts.onDiagnostic?.("warn", "expose: tool call rejected", { reason: "tool_not_allowed", tool: name })
    writeJson(res, 403, { error: "forbidden", reason: "tool_not_allowed" })
    return
  }

  opts.bridgedCalls?.markActive(openCodeSessionID, name)
  try {
    const result = await opts.sessionTool.execute({
      sessionID: openCodeSessionID,
      tool: name,
      input: args,
    })
    if (result.status === "completed") {
      writeJson(res, 200, { content: result.content, isError: false })
      return
    }
    writeJson(res, 200, {
      content: [{ type: "text", text: result.error.message }],
      isError: true,
    })
  } catch (err) {
    opts.onDiagnostic?.("warn", "expose: session tool execution failed", {
      tool: name,
      errorType: errorType(err),
    })
    writeJson(res, 200, { content: [{ type: "text", text: "tool execution failed" }], isError: true })
  }
}

async function handleToolsCall(
  req: IncomingMessage,
  res: ServerResponse,
  opts: LocalToolBridgeServerOptions,
): Promise<void> {
  const call = await authorizeBridgeCall(req, res, opts)
  if (call === undefined) return
  const capabilityFactory = Object.hasOwn(CAPABILITIES, call.name) ? CAPABILITIES[call.name] : undefined
  if (capabilityFactory !== undefined) {
    await handleLocalCapabilityCall(res, capabilityFactory(), call.args, opts)
    return
  }
  await handleSessionToolCall(res, call.name, call.args, call.context.openCodeSessionID, opts)
}

export async function startLocalToolBridgeServer(
  opts: LocalToolBridgeServerOptions,
): Promise<LocalToolBridgeServerHandle> {
  const token = randomBytes(32).toString("hex")
  const expectedAuth = Buffer.from(`Bearer ${token}`, "utf8")

  const server = createServer((req, res) => {
    const pathname = (req.url ?? "").split("?")[0]
    if (pathname !== "/tools/list" && pathname !== "/tools/call") {
      writeJson(res, 404, { error: "not_found" })
      return
    }
    if (pathname === "/tools/list" && req.method !== "GET") {
      writeJson(res, 405, { error: "method_not_allowed" })
      return
    }
    if (pathname === "/tools/call" && req.method !== "POST") {
      writeJson(res, 405, { error: "method_not_allowed" })
      return
    }
    if (!isAuthorized(req.headers.authorization, expectedAuth)) {
      opts.onDiagnostic?.("warn", "expose: unauthorized bridge request", { path: pathname })
      writeJson(res, 401, { error: "unauthorized" })
      return
    }
    const task = pathname === "/tools/list"
      ? handleToolsList(res, opts)
      : handleToolsCall(req, res, opts)
    void task.catch((err) => {
      opts.onDiagnostic?.("warn", "expose: bridge handler error", {
        path: pathname,
        errorType: errorType(err),
      })
      if (!res.headersSent) {
        writeJson(res, 500, { error: "internal_error" })
      } else {
        res.end()
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => reject(err)
    server.once("error", onError)
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", onError)
      resolve()
    })
  })

  const address = server.address()
  if (address === null || typeof address !== "object") {
    server.close()
    throw new Error("LocalToolBridgeServer failed to resolve loopback port")
  }
  const url = `http://127.0.0.1:${address.port}`

  let closePromise: Promise<void> | null = null
  const close = (): Promise<void> => {
    if (closePromise !== null) return closePromise
    closePromise = new Promise<void>((resolve, reject) => {
      server.closeAllConnections?.()
      server.close((err) => {
        if (err) reject(err)
        else resolve()
      })
    })
    return closePromise
  }

  return { url, token, close }
}
