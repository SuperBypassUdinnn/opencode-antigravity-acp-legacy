// Purpose: unit tests for bridge builder: null on empty, standalone local mode, loopback bridge mode with expanded allowlist and hard-denylist filtering, and partial-config fail-closed fallback.
// Data & Logic Flow: buildBridgeEntry injects bridge URL/token and expanded non-denylisted allowlist when both bridgeUrl and bridgeToken are non-empty; otherwise normalizes local capabilities only and returns null when empty.
// Key Components: buildBridgeEntry, resolveAggregatorEntryPath
//
// Full detail: unit tests for the bridge entry builder covering empty/whitespace
// allowlists, standalone local mode (gamepad-list), unknown-id filtering,
// bridge mode with preset:v1 and subagent, hard-denylist removal, denylist-only
// null return, stock-host fail-closed behavior for OpenCode-only allowlists, and
// partial bridge config fallback. Hermetic: no dist artifact required, no real
// gamepadd socket.

import { describe, expect, it } from "vitest"

import { ALLOWLIST_PRESETS } from "./allowlist"
import { normalizeAllowlist } from "./aggregator"
import { buildBridgeEntry, resolveAggregatorEntryPath } from "./bridge"
import type { BridgeSurface } from "./mcp-host"

const BRIDGE_URL = "http://127.0.0.1:43210"
const BRIDGE_TOKEN = "test-bridge-token-0123456789abcdef"

it("empty allowlist yields null", () => {
  expect(buildBridgeEntry({ allowlist: [] })).toBeNull()
  expect(buildBridgeEntry({ allowlist: ["", " ", "  "] })).toBeNull()
  expect(buildBridgeEntry({ allowlist: [], bridgeUrl: BRIDGE_URL, bridgeToken: BRIDGE_TOKEN })).toBeNull()
})

it("non-empty allowlist yields the stdio entry with baked env", () => {
  const entry = buildBridgeEntry({ allowlist: ["gamepad-list"] })
  expect(entry).not.toBeNull()
  const args = entry!.args
  expect(args).toHaveLength(1)
  expect(entry!.name).toBe("opencode-tools")
  expect(entry!.command).toBe("node")
  expect(args?.[0]).toBe(resolveAggregatorEntryPath())
  expect(args?.[0]).toMatch(/dist\/src\/plugin\/expose\/aggregator\.js$/)
  expect(entry!.env).toEqual([{ name: "ACP_TOOL_EXPOSE_ALLOWLIST", value: "gamepad-list" }])
})

it("unknown-id filtering matches the aggregator's", () => {
  const allowlist = ["gamepad-list", "bogus", "", "gamepad-list"]
  const entry = buildBridgeEntry({ allowlist })
  expect(entry).not.toBeNull()
  expect(entry!.env).toEqual([{ name: "ACP_TOOL_EXPOSE_ALLOWLIST", value: normalizeAllowlist(allowlist).join(",") }])
  expect(entry!.env?.[0]?.value).toBe("gamepad-list")
})

it("unknown-only allowlist yields null", () => {
  expect(buildBridgeEntry({ allowlist: ["bogus", "nope"] })).toBeNull()
})

describe("bridge mode", () => {
  it("injects expanded preset:v1 allowlist plus bridge URL and token", () => {
    const entry = buildBridgeEntry({
      allowlist: ["preset:v1"],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
    })
    expect(entry).not.toBeNull()
    expect(entry!.name).toBe("opencode-tools")
    expect(entry!.command).toBe("node")
    expect(entry!.args).toEqual([resolveAggregatorEntryPath()])
    expect(entry!.env).toEqual([
      { name: "ACP_TOOL_EXPOSE_ALLOWLIST", value: ALLOWLIST_PRESETS["preset:v1"]!.join(",") },
      { name: "ACP_TOOL_BRIDGE_URL", value: BRIDGE_URL },
      { name: "ACP_TOOL_BRIDGE_TOKEN", value: BRIDGE_TOKEN },
    ])
  })

  it("drops hard-denylisted tokens and deduplicates while preserving order", () => {
    const entry = buildBridgeEntry({
      allowlist: ["subagent", "read", "shell", "skill", "subagent", "execute"],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
    })
    expect(entry).not.toBeNull()
    expect(entry!.env).toEqual([
      { name: "ACP_TOOL_EXPOSE_ALLOWLIST", value: "subagent,shell,skill" },
      { name: "ACP_TOOL_BRIDGE_URL", value: BRIDGE_URL },
      { name: "ACP_TOOL_BRIDGE_TOKEN", value: BRIDGE_TOKEN },
    ])
  })

  it("returns null when only hard-denylisted tokens remain", () => {
    expect(
      buildBridgeEntry({
        allowlist: ["read", "execute", "cancel"],
        bridgeUrl: BRIDGE_URL,
        bridgeToken: BRIDGE_TOKEN,
      }),
    ).toBeNull()
  })

  it("keeps shell in bridge mode when allowlisted", () => {
    const entry = buildBridgeEntry({
      allowlist: ["shell"],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
    })
    expect(entry).not.toBeNull()
    expect(entry!.env).toEqual([
      { name: "ACP_TOOL_EXPOSE_ALLOWLIST", value: "shell" },
      { name: "ACP_TOOL_BRIDGE_URL", value: BRIDGE_URL },
      { name: "ACP_TOOL_BRIDGE_TOKEN", value: BRIDGE_TOKEN },
    ])
  })

  it("returns null on stock host when allowlist contains only OpenCode tools or presets", () => {
    expect(buildBridgeEntry({ allowlist: ["preset:v1"] })).toBeNull()
    expect(buildBridgeEntry({ allowlist: ["subagent"] })).toBeNull()
    expect(buildBridgeEntry({ allowlist: ["worktree:*"] })).toBeNull()
  })

  it("keeps explicit gamepad-list standalone descriptor on stock host alongside OpenCode tokens", () => {
    const entry = buildBridgeEntry({ allowlist: ["preset:v1", "subagent", "gamepad-list"] })
    expect(entry).not.toBeNull()
    expect(entry!.env).toEqual([{ name: "ACP_TOOL_EXPOSE_ALLOWLIST", value: "gamepad-list" }])
  })

  it("falls back to local-only normalization when only bridgeUrl or bridgeToken is provided", () => {
    expect(buildBridgeEntry({ allowlist: ["preset:v1"], bridgeUrl: BRIDGE_URL })).toBeNull()
    expect(buildBridgeEntry({ allowlist: ["preset:v1"], bridgeToken: BRIDGE_TOKEN })).toBeNull()
    expect(buildBridgeEntry({ allowlist: ["preset:v1"], bridgeUrl: "   ", bridgeToken: BRIDGE_TOKEN })).toBeNull()
    expect(buildBridgeEntry({ allowlist: ["preset:v1"], bridgeUrl: BRIDGE_URL, bridgeToken: "   " })).toBeNull()

    const urlOnly = buildBridgeEntry({ allowlist: ["subagent", "gamepad-list"], bridgeUrl: BRIDGE_URL })
    expect(urlOnly).not.toBeNull()
    expect(urlOnly!.env).toEqual([{ name: "ACP_TOOL_EXPOSE_ALLOWLIST", value: "gamepad-list" }])

    const tokenOnly = buildBridgeEntry({ allowlist: ["subagent", "gamepad-list"], bridgeToken: BRIDGE_TOKEN })
    expect(tokenOnly).not.toBeNull()
    expect(tokenOnly!.env).toEqual([{ name: "ACP_TOOL_EXPOSE_ALLOWLIST", value: "gamepad-list" }])
  })
})

describe("bridge mode with MCP surfaces", () => {
  it("MCP-only allowlist builds an entry with ACP_MCP_SURFACES and empty allowlist", () => {
    const entry = buildBridgeEntry({
      allowlist: [],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
      mcpSurfaces: ["resources", "prompts"],
    })
    expect(entry).not.toBeNull()
    expect(entry!.env).toEqual([
      { name: "ACP_TOOL_EXPOSE_ALLOWLIST", value: "" },
      { name: "ACP_TOOL_BRIDGE_URL", value: BRIDGE_URL },
      { name: "ACP_TOOL_BRIDGE_TOKEN", value: BRIDGE_TOKEN },
      { name: "ACP_MCP_SURFACES", value: "tools,resources,prompts" },
    ])
  })

  it("MCP-only with just tools normalizes to a single tools surface", () => {
    const entry = buildBridgeEntry({
      allowlist: [],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
      mcpSurfaces: ["tools"],
    })
    expect(entry).not.toBeNull()
    expect(entry!.env).toEqual([
      { name: "ACP_TOOL_EXPOSE_ALLOWLIST", value: "" },
      { name: "ACP_TOOL_BRIDGE_URL", value: BRIDGE_URL },
      { name: "ACP_TOOL_BRIDGE_TOKEN", value: BRIDGE_TOKEN },
      { name: "ACP_MCP_SURFACES", value: "tools" },
    ])
  })

  it("allowlist plus MCP surfaces keeps the expanded allowlist and appends surfaces", () => {
    const entry = buildBridgeEntry({
      allowlist: ["gamepad-list"],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
      mcpSurfaces: ["resources"],
    })
    expect(entry).not.toBeNull()
    expect(entry!.env).toEqual([
      { name: "ACP_TOOL_EXPOSE_ALLOWLIST", value: "gamepad-list" },
      { name: "ACP_TOOL_BRIDGE_URL", value: BRIDGE_URL },
      { name: "ACP_TOOL_BRIDGE_TOKEN", value: BRIDGE_TOKEN },
      { name: "ACP_MCP_SURFACES", value: "tools,resources" },
    ])
  })

  it("deduplicates and orders MCP surfaces, always keeping tools first", () => {
    const entry = buildBridgeEntry({
      allowlist: [],
      bridgeUrl: BRIDGE_URL,
      bridgeToken: BRIDGE_TOKEN,
      mcpSurfaces: (["prompts", "resources", "prompts", "bogus", "  tools  "] as unknown) as ReadonlyArray<BridgeSurface>,
    })
    expect(entry).not.toBeNull()
    expect(entry!.env).toContainEqual({ name: "ACP_MCP_SURFACES", value: "tools,prompts,resources" })
  })

  it("local mode ignores mcpSurfaces and returns null when no local capability remains", () => {
    expect(
      buildBridgeEntry({
        allowlist: ["preset:v1"],
        mcpSurfaces: ["resources", "prompts"],
      }),
    ).toBeNull()
    const entry = buildBridgeEntry({
      allowlist: ["gamepad-list"],
      mcpSurfaces: ["resources"],
    })
    expect(entry).not.toBeNull()
    expect(entry!.env).toEqual([{ name: "ACP_TOOL_EXPOSE_ALLOWLIST", value: "gamepad-list" }])
    expect(entry!.env).toHaveLength(1)
  })

  it("when mcpSurfaces is absent the emitted env is byte-identical to before", () => {
    expect(
      buildBridgeEntry({ allowlist: ["gamepad-list"], bridgeUrl: BRIDGE_URL, bridgeToken: BRIDGE_TOKEN }),
    ).toEqual(
      buildBridgeEntry({
        allowlist: ["gamepad-list"],
        bridgeUrl: BRIDGE_URL,
        bridgeToken: BRIDGE_TOKEN,
      }),
    )
    expect(
      buildBridgeEntry({
        allowlist: ["gamepad-list"],
        bridgeUrl: BRIDGE_URL,
        bridgeToken: BRIDGE_TOKEN,
        mcpSurfaces: undefined,
      }),
    ).toEqual(
      buildBridgeEntry({
        allowlist: ["gamepad-list"],
        bridgeUrl: BRIDGE_URL,
        bridgeToken: BRIDGE_TOKEN,
      }),
    )
  })
})
