// Purpose: unit tests for bridge builder: null on empty, stdio descriptor with baked env, unknown-id filtering.
// Data & Logic Flow: buildBridgeEntry filters the allowlist; null when empty, else opencode-tools descriptor with env.
// Key Components: buildBridgeEntry, resolveAggregatorEntryPath
//
// Full detail: unit tests for the bridge entry builder: empty allowlist yields
// null, non-empty yields the opencode-tools stdio descriptor with the
// allowlist baked into env, and unknown-id filtering matches the aggregator's.
// Hermetic: no dist artifact required, no real gamepadd socket.
// Data & Logic Flow: buildBridgeEntry filters the allowlist through the same
// normalizeAllowlist as the aggregator, returns null when nothing remains,
// otherwise returns { name: "opencode-tools", command: "node",
// args: [<resolved aggregator.js>], env: [{ name: "ACP_TOOL_EXPOSE_ALLOWLIST",
// value: <joined ids> }] }.

import { describe, expect, it } from "vitest"

import { buildBridgeEntry, resolveAggregatorEntryPath } from "./bridge"
import { normalizeAllowlist } from "./aggregator"

it("empty allowlist yields null", () => {
  expect(buildBridgeEntry({ allowlist: [] })).toBeNull()
  expect(buildBridgeEntry({ allowlist: ["", " ", "  "] })).toBeNull()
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
