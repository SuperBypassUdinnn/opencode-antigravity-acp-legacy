// Purpose: Pure planning helper for the MCP bridge transport: decides whether
// the loopback bridge server starts, which tool allowlist and MCP surfaces it
// serves, and when bridge mode fails closed. No I/O.
// Data & Logic Flow: planBridge reads the transport, tool exposure, session
// tool API availability, and host MCP API detection, and returns a BridgePlan
// consumed by v2.ts (and tests). Native mode preserves stock-host behavior;
// bridge mode starts the server even without acp_tool_expose, degrades to
// tools-only when the host lacks resources/prompts APIs, and fails closed
// without a session tool API (native MCP is not used as fallback).
// Key Components: BridgeFailClosedReason, BridgePlanInput, BridgePlan, planBridge

import type { BridgeSurface } from "./mcp-host"

export type BridgeFailClosedReason = "missing_session_tool" | "missing_bridge_credentials" | "bridge_start_failed"

export interface BridgePlanInput {
  transport: "native" | "bridge"
  toolExposeEnabled: boolean
  allowlist: readonly string[]
  sessionToolAvailable: boolean
  mcpHost: { available: boolean; missing: ReadonlyArray<string> }
}

export interface BridgePlan {
  startServer: boolean
  toolAllowlist: string[]
  mcpSurfaces?: ReadonlyArray<BridgeSurface>
  degraded: boolean
  missingHostApis: string[]
  failClosedReason?: BridgeFailClosedReason
  diagnostics: Array<{ level: "warn" | "debug"; message: string; fields?: Record<string, unknown> }>
}

/**
 * Runtime bridge status captured by v2.ts for Doctor/TUI reporting.
 * `mirrorDiagnostics` carries content-free mirror handling messages only
 * (no secrets or raw home paths); `reloadFailures` is reserved for Task 8.
 */
export interface McpBridgeRuntimeStatus {
  transport: "native" | "bridge"
  active: boolean
  surfaces: ReadonlyArray<BridgeSurface>
  degraded: boolean
  missingHostApis: string[]
  failClosedReason?: BridgeFailClosedReason
  mirrorDiagnostics: string[]
  reloadFailures?: string[]
}

export function planBridge(input: BridgePlanInput): BridgePlan {
  const diagnostics: BridgePlan["diagnostics"] = []

  if (input.transport === "native") {
    return {
      startServer: input.toolExposeEnabled && input.allowlist.length > 0 && input.sessionToolAvailable,
      toolAllowlist: [...input.allowlist],
      degraded: false,
      missingHostApis: [],
      diagnostics: [],
    }
  }

  // Bridge mode: the session tool API is mandatory. Fail closed without it;
  // native MCP is not used as a fallback.
  if (!input.sessionToolAvailable) {
    return {
      startServer: false,
      toolAllowlist: [],
      degraded: false,
      missingHostApis: [...input.mcpHost.missing],
      failClosedReason: "missing_session_tool",
      diagnostics: [
        {
          level: "warn",
          message:
            "bridge MCP transport requires ctx.session.tool.execute and ctx.session.tool.definitions; failing closed without native MCP fallback",
          fields: { missing: [...input.mcpHost.missing] },
        },
      ],
    }
  }

  const toolAllowlist = input.toolExposeEnabled ? [...input.allowlist] : []

  if (input.mcpHost.available) {
    return {
      startServer: true,
      toolAllowlist,
      mcpSurfaces: ["tools", "resources", "prompts"],
      degraded: false,
      missingHostApis: [],
      diagnostics: [],
    }
  }

  return {
    startServer: true,
    toolAllowlist,
    mcpSurfaces: ["tools"],
    degraded: true,
    missingHostApis: [...input.mcpHost.missing],
    diagnostics: [
      {
        level: "warn",
        message: "host lacks ctx.mcp resources/prompts APIs; bridge degrades to tools-only without native fallback",
        fields: { missing: [...input.mcpHost.missing] },
      },
    ],
  }
}
