// Purpose: stdio MCP server operating either as a thin loopback HTTP proxy (when bridge URL and token are both configured) or as a standalone local capability server.
// Data & Logic Flow: env -> createAggregator (proxy mode forwards tools/list and tools/call with bearer auth and params._meta to LocalToolBridgeServer; local mode serves normalized CAPABILITIES adapters); JSON-RPC line loop answers initialize/tools/list/tools/call, returns -32601 for unknown methods including server/discover, and exits 0 on stdin end.
// Key Components: runAggregator, createAggregator, normalizeAllowlist, handle
//
// Full detail: reads ACP_TOOL_EXPOSE_ALLOWLIST, ACP_TOOL_BRIDGE_URL, and
// ACP_TOOL_BRIDGE_TOKEN from env. When both bridge URL and token are non-empty,
// tools/list sends GET <bridgeUrl>/tools/list (failing closed to { tools: [] }
// on HTTP/network/parse errors) and tools/call forwards { name, arguments, meta }
// to POST <bridgeUrl>/tools/call (failing closed to { content: [...], isError: true }
// without crashing the stdio loop). When bridge credentials are absent or
// partial, it falls back to local CAPABILITIES adapters only. Diagnostics
// never log bearer tokens, bridge URLs, tool arguments, or payloads.

import { pathToFileURL } from "node:url"

import type { CapabilityAdapter } from "./capabilities/types"
import { CapabilityError } from "./capabilities/types"
import { CAPABILITIES } from "./capabilities/gamepad-list"

const ENV_ALLOWLIST = "ACP_TOOL_EXPOSE_ALLOWLIST"
const ENV_BRIDGE_URL = "ACP_TOOL_BRIDGE_URL"
const ENV_BRIDGE_TOKEN = "ACP_TOOL_BRIDGE_TOKEN"
const SERVER_NAME = "opencode-tools"

const INITIALIZE_RESULT = {
  protocolVersion: "2025-11-25",
  capabilities: { tools: {} },
  serverInfo: { name: SERVER_NAME, version: "0.1.0" },
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : undefined
}

function normalizeBridgeUrl(value: string | undefined): string | undefined {
  const trimmed = nonEmpty(value)
  if (trimmed === undefined) return undefined
  const stripped = trimmed.replace(/\/+$/, "")
  return stripped.length > 0 ? stripped : undefined
}

function parseEnvAllowlist(value: string | undefined): string[] {
  if (!value) return []
  return value.split(",").map((part) => part.trim()).filter((part) => part.length > 0)
}

function mcpErrorResult(text: string): { content: Array<{ type: "text"; text: string }>; isError: true } {
  return { content: [{ type: "text", text }], isError: true }
}

export function normalizeAllowlist(ids: string[]): string[] {
  const known = new Set<string>()
  const out: string[] = []
  for (const id of ids) {
    if (id.length === 0) continue
    if (!(id in CAPABILITIES)) continue
    if (known.has(id)) continue
    known.add(id)
    out.push(id)
  }
  return out
}

export function createAggregator(opts: {
  allowlist: string[]
  bridgeUrl?: string
  bridgeToken?: string
  fetchImpl?: typeof fetch
  onDiagnostic?: (message: string) => void
}): { handle: (line: string) => Promise<string | null>; toolNames: () => string[] } {
  const raw = opts.allowlist
  const bridgeUrl = normalizeBridgeUrl(opts.bridgeUrl)
  const bridgeToken = nonEmpty(opts.bridgeToken)
  const proxyMode = bridgeUrl !== undefined && bridgeToken !== undefined
  const hasPartialBridge = !proxyMode && (bridgeUrl !== undefined || bridgeToken !== undefined)
  const fetchFn = opts.fetchImpl ?? fetch

  const adapters = new Map<string, CapabilityAdapter>()
  if (proxyMode) {
    opts.onDiagnostic?.(`expose: mode=proxy allowlist=${raw.length}`)
  } else {
    if (hasPartialBridge) {
      opts.onDiagnostic?.("expose: partial bridge config ignored; using local mode")
    }
    const ids = normalizeAllowlist(raw)
    const knownIds = new Set(Object.keys(CAPABILITIES))
    const unknown = [...new Set(raw.filter((id) => id.length > 0 && !knownIds.has(id)))]
    for (const id of ids) {
      const factory = CAPABILITIES[id]
      if (factory === undefined) continue
      const adapter = factory()
      if (adapters.has(adapter.toolName)) continue
      adapters.set(adapter.toolName, adapter)
    }
    opts.onDiagnostic?.(
      `expose: allowlist=${raw.length} registered=${adapters.size} unknown=${unknown.length}`,
    )
    for (const id of unknown) {
      opts.onDiagnostic?.(`expose: unknown allowlist id ignored: ${id}`)
    }
  }

  async function proxyToolsList(id: unknown): Promise<string> {
    try {
      const response = await fetchFn(`${bridgeUrl}/tools/list`, {
        method: "GET",
        headers: {
          "Authorization": `Bearer ${bridgeToken}`,
        },
      })
      if (!response.ok) {
        opts.onDiagnostic?.(`expose: proxy tools/list failed: status=${response.status}`)
        return JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [] } })
      }
      const parsed: unknown = await response.json()
      if (!isRecord(parsed) || !Array.isArray(parsed.tools)) {
        opts.onDiagnostic?.("expose: proxy tools/list invalid response")
        return JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [] } })
      }
      return JSON.stringify({ jsonrpc: "2.0", id, result: { tools: parsed.tools } })
    } catch (err) {
      opts.onDiagnostic?.(`expose: proxy tools/list failed: error=${errorName(err)}`)
      return JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [] } })
    }
  }

  async function proxyToolsCall(id: unknown, params: Record<string, unknown>): Promise<string> {
    const name = typeof params.name === "string" && params.name.length > 0 ? params.name : undefined
    if (name === undefined) {
      opts.onDiagnostic?.("expose: proxy tools/call rejected: missing tool name")
      return JSON.stringify({ jsonrpc: "2.0", id, result: mcpErrorResult("invalid tool name") })
    }
    const args = isRecord(params.arguments) ? params.arguments : {}
    const meta = isRecord(params._meta) ? params._meta : undefined
    const body: Record<string, unknown> = { name, arguments: args }
    if (meta !== undefined) body.meta = meta
    try {
      const response = await fetchFn(`${bridgeUrl}/tools/call`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${bridgeToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      })
      if (!response.ok) {
        opts.onDiagnostic?.(`expose: proxy tools/call failed: tool=${name} status=${response.status}`)
        return JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: mcpErrorResult(`tool bridge returned HTTP ${response.status}`),
        })
      }
      const parsed: unknown = await response.json()
      if (!isRecord(parsed) || !Array.isArray(parsed.content)) {
        opts.onDiagnostic?.(`expose: proxy tools/call invalid response: tool=${name}`)
        return JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: mcpErrorResult("tool bridge returned invalid response"),
        })
      }
      return JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: { content: parsed.content, isError: parsed.isError === true },
      })
    } catch (err) {
      opts.onDiagnostic?.(`expose: proxy tools/call failed: tool=${name} error=${errorName(err)}`)
      return JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: mcpErrorResult("tool bridge request failed"),
      })
    }
  }

  async function handle(line: string): Promise<string | null> {
    let msg: unknown
    try {
      msg = JSON.parse(line)
    } catch {
      return null
    }
    if (!isRecord(msg)) return null
    const id = msg.id
    const method = msg.method
    const params = isRecord(msg.params) ? msg.params : {}

    if (method === "initialize") {
      return JSON.stringify({ jsonrpc: "2.0", id, result: INITIALIZE_RESULT })
    }
    if (method === "initialized") return null
    if (method === "tools/list") {
      if (proxyMode) return proxyToolsList(id)
      const tools = [...adapters.values()].map((adapter) => ({
        name: adapter.toolName,
        description: adapter.description,
        inputSchema: adapter.inputSchema,
      }))
      return JSON.stringify({ jsonrpc: "2.0", id, result: { tools } })
    }
    if (method === "tools/call") {
      if (proxyMode) return proxyToolsCall(id, params)
      const name = typeof params.name === "string" ? params.name : undefined
      const args = isRecord(params.arguments) ? params.arguments : {}
      const adapter = name === undefined ? undefined : adapters.get(name)
      if (adapter === undefined) {
        opts.onDiagnostic?.(`expose: unknown tool: ${name ?? "<missing>"}`)
        return JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } })
      }
      try {
        const result = await adapter.execute(args)
        return JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: result.text }] } })
      } catch (err) {
        const phase = err instanceof CapabilityError ? err.phase : "call"
        opts.onDiagnostic?.(`expose: adapter failure: capability=${adapter.id} tool=${adapter.toolName} phase=${phase}`)
        return JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: `${adapter.id} failed in phase ${phase}` },
        })
      }
    }
    if (id !== undefined) {
      return JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } })
    }
    return null
  }

  return { handle, toolNames: () => [...adapters.keys()] }
}

export async function runAggregator(): Promise<void> {
  const rawAllowlist = parseEnvAllowlist(process.env[ENV_ALLOWLIST])
  const bridgeUrl = normalizeBridgeUrl(process.env[ENV_BRIDGE_URL])
  const bridgeToken = nonEmpty(process.env[ENV_BRIDGE_TOKEN])
  const proxyActive = bridgeUrl !== undefined && bridgeToken !== undefined
  const server = createAggregator({
    allowlist: proxyActive ? rawAllowlist : normalizeAllowlist(rawAllowlist),
    bridgeUrl: proxyActive ? bridgeUrl : undefined,
    bridgeToken: proxyActive ? bridgeToken : undefined,
    onDiagnostic: (message) => process.stderr.write(`${message}\n`),
  })

  let buf = ""
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (chunk) => {
    buf += typeof chunk === "string" ? chunk : String(chunk)
    let idx
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx)
      buf = buf.slice(idx + 1)
      void server
        .handle(line)
        .then((response) => {
          if (response !== null && response.length > 0) process.stdout.write(`${response}\n`)
        })
        .catch(() => {
          // Best-effort delivery: a response failure must never hang the stdio loop.
        })
    }
  })
  process.stdin.on("end", () => process.exit(0))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runAggregator()
}
