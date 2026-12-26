// Purpose: bridge entry builder: allowlist -> aggregator stdio descriptor; null when empty.
// Data & Logic Flow: buildBridgeEntry filters the allowlist; null when empty, else {name, command, args, env}.
// Key Components: buildBridgeEntry, resolveAggregatorEntryPath
//
// Full detail: converts an allowlist into the AcpMcpServer stdio descriptor that
// launches the aggregator with ACP_TOOL_EXPOSE_ALLOWLIST baked into the server
// environment; null when the allowlist is empty. buildBridgeEntry filters the
// allowlist through the same normalizeAllowlist as the aggregator (unknown ids
// dropped, duplicates removed), returns null when nothing remains, otherwise
// returns { name: "opencode-tools", command: "node", args: [<resolved
// aggregator.js>], env: [{ name: "ACP_TOOL_EXPOSE_ALLOWLIST", value:
// <joined ids>} ]} where the aggregator path is resolved like the deid shim:
// walking import.meta.url ancestors to the nearest package.json and joining
// dist/src/plugin/expose/aggregator.js.

import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import type { AcpMcpServer } from "../acp/ports"

import { normalizeAllowlist } from "./aggregator"

const BRIDGE_NAME = "opencode-tools"
const AGGREGATOR_REL = join("dist", "src", "plugin", "expose", "aggregator.js")

export function resolveAggregatorEntryPath(fromUrl: string = import.meta.url): string {
  let dir = dirname(fileURLToPath(fromUrl))
  let pkgRoot: string | null = null
  for (;;) {
    if (existsSync(join(dir, "package.json"))) {
      pkgRoot = dir
      break
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const base = pkgRoot ?? dirname(fileURLToPath(import.meta.url))
  return join(base, AGGREGATOR_REL)
}

export function buildBridgeEntry(opts: { allowlist: string[] }): AcpMcpServer | null {
  const ids = normalizeAllowlist(opts.allowlist)
  if (ids.length === 0) return null
  return {
    name: BRIDGE_NAME,
    command: "node",
    args: [resolveAggregatorEntryPath()],
    env: [{ name: "ACP_TOOL_EXPOSE_ALLOWLIST", value: ids.join(",") }],
  }
}
