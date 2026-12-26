// Purpose: stdio MCP server exposing allowlisted capability adapters as MCP tools.
// Data & Logic Flow: allowlist env -> one tool per capability; JSON-RPC loop; errors become -32603 results.
// Key Components: runAggregator, createAggregator, normalizeAllowlist, handle
//
// Full detail: reads ACP_TOOL_EXPOSE_ALLOWLIST from env, answers
// initialize/tools/list/tools/call over newline-delimited JSON-RPC, converts
// adapter failures into MCP protocol error results, and exits 0 on stdin end
// so the process never hangs. runAggregator parses the allowlist, builds one
// tool per known capability via createAggregator, wires stdin/stdout/stderr to
// a JSON-RPC line loop, and calls process.exit(0) when stdin closes;
// createAggregator is the pure, directly testable router; adapter errors
// surface as -32603 results carrying only the capability id, tool name, and
// phase.

import { pathToFileURL } from "node:url"

import type { CapabilityAdapter } from "./capabilities/types"
import { CapabilityError } from "./capabilities/types"
import { CAPABILITIES } from "./capabilities/gamepad-list"

const ENV_ALLOWLIST = "ACP_TOOL_EXPOSE_ALLOWLIST"
const SERVER_NAME = "opencode-tools"

const INITIALIZE_RESULT = {
  protocolVersion: "2025-11-25",
  capabilities: { tools: {} },
  serverInfo: { name: SERVER_NAME, version: "0.1.0" },
}

function parseEnvAllowlist(value: string | undefined): string[] {
  if (!value) return []
  return value.split(",").map((part) => part.trim()).filter((part) => part.length > 0)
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
  onDiagnostic?: (message: string) => void
}): { handle: (line: string) => Promise<string | null>; toolNames: () => string[] } {
  const raw = opts.allowlist
  const ids = normalizeAllowlist(raw)
  const knownIds = new Set(Object.keys(CAPABILITIES))
  const unknown = [...new Set(raw.filter((id) => id.length > 0 && !knownIds.has(id)))]
  const adapters = new Map<string, CapabilityAdapter>()
  for (const id of ids) {
    const factory = CAPABILITIES[id]
    if (factory === undefined) continue
    const adapter = factory()
    if (adapters.has(adapter.toolName)) continue
    adapters.set(adapter.toolName, adapter)
  }
  const unknownList = unknown.join(",")
  opts.onDiagnostic?.(
    `expose: allowlist=${raw.length} registered=${adapters.size} unknown=${unknown.length}`,
  )
  for (const id of unknown) {
    opts.onDiagnostic?.(`expose: unknown allowlist id ignored: ${id}`)
  }

  async function handle(line: string): Promise<string | null> {
    let msg: unknown
    try {
      msg = JSON.parse(line)
    } catch {
      return null
    }
    if (msg === null || typeof msg !== "object") return null
    const record = msg as Record<string, unknown>
    const id = record.id
    const method = record.method
    const params =
      typeof record.params === "object" && record.params !== null ? (record.params as Record<string, unknown>) : {}

    if (method === "initialize") {
      return JSON.stringify({ jsonrpc: "2.0", id, result: INITIALIZE_RESULT })
    }
    if (method === "initialized") return null
    if (method === "tools/list") {
      const tools = [...adapters.values()].map((adapter) => ({
        name: adapter.toolName,
        description: adapter.description,
        inputSchema: adapter.inputSchema,
      }))
      return JSON.stringify({ jsonrpc: "2.0", id, result: { tools } })
    }
    if (method === "tools/call") {
      const name = typeof params.name === "string" ? params.name : undefined
      const args =
        typeof params.arguments === "object" && params.arguments !== null ? params.arguments : {}
      const adapter = name === undefined ? undefined : adapters.get(name)
      if (adapter === undefined) {
        opts.onDiagnostic?.(`expose: unknown tool: ${name ?? "<missing>"}`)
        return JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } })
      }
      try {
        const result = await adapter.execute(args as Record<string, unknown>)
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
  const allowlist = normalizeAllowlist(parseEnvAllowlist(process.env[ENV_ALLOWLIST]))
  const server = createAggregator({
    allowlist,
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
