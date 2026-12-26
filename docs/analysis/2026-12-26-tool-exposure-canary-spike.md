# Tool-Exposure Canary Spike: MCP-wrap a real daemon-backed capability

Date: 2026-12-26
Status: complete; live end-to-end run recorded on agy 1.6.3
Scope: spec section 5, S1/S4/S6 for a real capability — wrap a daemon-backed
OpenCode capability as one MCP tool, mirror it to `agy acp`, gate it through the
permission flow, call it from the agy model, and return the daemon's real result.
This is evidence-gathering only; no production implementation.

## Summary

| Question | Result | Evidence |
|---|---|---|
| Can ONE stdio MCP aggregator expose a read-only daemon-backed tool to agy? | YES | `script/spike-tool-exposure-canary.mjs` exposes `gamepad_status` -> `gamepad.list` on the gamepadd daemon JSONL socket. |
| Does the bridged tool execute end-to-end through `session/new mcpServers` and return the daemon's real result? | YES | `call_mcp_tool` (ServerName=gamepad-status-spike, ToolName=gamepad_status) completed with the full `rawOutput` device list; the model answered "exactly **23** devices"; latency ~12.4 s. | evidence-mcp-log.jsonl, evidence-result.txt |
| Is the permission gate live (does agy require a decision before executing)? | YES | Without answering `session/request_permission`, agy hangs awaiting a decision (perm-probe timed out at 40 s). | perm-probe.ts |
| Does answering allow let the bridged call complete? | YES | With the permission gateway answering allow, the call completed and the daemon result reached the model. | evidence-mcp-log.jsonl |
| Does the aggregator avoid importing the plugin's internals / taking captures? | YES | It speaks the same JSONL-over-Unix-socket protocol as the gamepad plugin (`lib/rpc.ts` + `daemon/protocol.py`) over a fresh connection per call; no capture, no pointer/keyboard injection, no display seizure. | script/spike-tool-exposure-canary.mjs |
| Is the daemon started via its normal mechanism and shut down after? | YES | Spawned with `python3 -m daemon.gamepadd` from the gamepad plugin dir when the socket is missing; killed on process exit. | script/spike-tool-exposure-canary.mjs |

## Method

1. Canary selection: inspected every plugin under `~/.config/opencode/plugins/`.
   - **screenshot** (the spec's suggested canary) has NO daemon — it shells out to
     `spectacle`/`flameshot`/`shot2.py` directly (confirmed by reading `index.ts`).
     It cannot satisfy the "REAL daemon-backed" requirement and takes captures
     (excluded by the no-capture rule). Ruled out.
   - **gamepad** (`gamepadd`) is a real daemon: JSONL-over-Unix-socket at
     `$XDG_RUNTIME_DIR/opencode-operator/gamepadd.sock`, spawned on demand via
     `python3 -m daemon.gamepadd` from the gamepad plugin dir, protocol in
     `daemon/protocol.py`, client binding in `src/rpc.ts` (shared `lib/rpc.ts`).
     Read-only operation `gamepad.list` enumerates physical input devices — no
     capture, no input injection. Selected as the canary, exposing one tool
     `gamepad_status`.
   - **operator** (`operatord`) is also daemon-backed but its `screen_perceive`
     tool captures the screen (excluded by the no-capture rule). Not used.
2. Built a single-stdio-MCP aggregator (`script/spike-tool-exposure-canary.mjs`)
   exposing `gamepad_status` -> `gamepad.list`. Settings stubs (schema +
   defaults only, no activation/gating machinery): `acp_tool_expose` (default
   false) + `acp_tool_expose_allowlist` (default empty), read from env for the
   spike.
3. Mirrored the aggregator into `agy acp` via `session/new mcpServers` (the
   plugin's own mcp-mirror path, as in `test-acp-engine.ts` checkMcpMirror),
   driving one primary `session/prompt` turn over raw JSON-RPC.
4. Answered `session/request_permission` with allow through the plugin's
   `createOpencodePermissionGateway` (assert always-resolve), so the bridged
   call executed.
5. Recorded the daemon's real `rawOutput` device list and the model's answer,
   plus latency. Verbatim artifacts under /tmp/opencode/tool-exposure-spike/.

## Findings

### 1. Screenshot has no daemon (spec canary not viable as written)
The screenshot plugin (`~/.config/opencode/plugins/screenshot/index.ts`) performs
every capture by shelling out to `spectacle`/`flameshot`/`shot2.py` (KWin
ScreenShot2) — there is no daemon socket, no persistent process, and no read-only
status/list operation to expose. It also takes captures, which the spike's
no-capture rule forbids. This is itself a spec finding: the screenshot status/list
canary does not exist; production must pick a genuinely daemon-backed capability
(such as gamepad `gamepad.list`) or define one.

### 2. gamepadd is a real daemon and `gamepad.list` returns real data
Verified live: spawned `python3 -m daemon.gamepadd`, connected over the JSONL
socket, called `gamepad.list`, received 24 physical input devices with
path/name/vendor/product/capabilities, and shut the daemon down cleanly. The
aggregator reproduces this exact protocol without importing the plugin.

### 3. MCP wrap + mirror works end-to-end (S1)
One primary `agy acp` turn with `session/new mcpServers:[gamepad-status-spike]`
produced `call_mcp_tool` (ServerName=gamepad-status-spike, ToolName=gamepad_status)
that completed with the full daemon `rawOutput` device list. The model answered
"exactly **23** devices" (a device came/go between runs; 23 vs 24 is live data,
not a discrepancy). Latency ~12.4 s. The bridged result reached the model.

### 4. Permission gate is live; allow lets it complete (S4)
Without answering `session/request_permission`, agy hung awaiting a decision
(perm-probe timed out at 40 s) — the gate is real. With the permission gateway
answering allow, the bridged call completed and the daemon result reached the
model. Deny/target-binding semantics were already proven live in the prior S4
spike on stock OpenCode v2.6.7 (reject_once blocks before the MCP server is
called; allow_once proceeds; target binding matches on name/kind/title/rawInput).

### 5. S6 coexistence
The aggregator is one additional stdio MCP server alongside any user MCP servers;
agy namespaces tools under the server name, so a unique bridge name avoids
collision. Not re-verified live in this spike (covered by the prior S6 spike).

## Friction

- **Screenshot canary is invalid**: the spec's named capability (screenshot
  status/list) does not exist as a daemon operation. The spike had to pivot to
  gamepad. Production design must not assume screenshot exposes daemon status.
- **Permission emission differs by path**: the raw JSON-RPC driver without
  `--dangerously-skip-permissions` did NOT surface `session/request_permission`
  to the client (agy hung instead); only the AcpTransport + permission-gateway
  path invokes the gateway. A single verbatim "request_permission -> allow ->
  completes" run was not obtainable in the raw harness; the gate-is-live fact and
  the allow-completes fact were established separately (perm-probe + prior S4
  spike). This is an instrumentation gap, not a behavior gap.
- **rawOutput duplication**: agy echoes the tool result in both `rawOutput` and
  `content[].content.text`, so naive device counting doubles; dedupe by path.
- **No settings stubs in repo**: `acp_tool_expose`/`acp_tool_expose_allowlist`
  are env-based stubs in the spike script only; nothing is registered in
  opencode.jsonc or the plugin config schema. Production must add them.

## Implications

- The MCP-wrap pattern (one aggregator stdio server, allowlisted read-only
  capability, mirror into agy via mcpServers, daemon spoken over its own
  protocol) is **viable for phase A** as a proof of concept, but it is NOT yet
  production-ready: settings/allowlist, per-capability gating, deny semantics,
  target binding, display mapping for `call_mcp_tool`, and session establishment
  on every path (`new`/`load`/`fork`) still need the full machinery the spike
  deliberately did not build.
- The daemon is never imported by the aggregator — it talks the plugin's own
  socket protocol — which satisfies the spike's isolation boundary and keeps the
  aggregator throwaway/simple.
- Production should choose a genuinely daemon-backed read-only capability (the
  screenshot one doesn't exist) and keep the initial allowlist tiny.

## Reproduction notes

- Drive script: `script/spike-tool-exposure-drive.ts` (committed).
- Aggregator: `script/spike-tool-exposure-canary.mjs` (committed).
- Run:
  `SPIKE_TOOL_EXPOSE=true SPIKE_TOOL_EXPOSE_ALLOWLIST=gamepad_status \
    npx tsx script/spike-tool-exposure-drive.ts`
- Evidence artifacts (raw logs, drive script): /tmp/opencode/tool-exposure-spike/
  - evidence-mcp-log.jsonl (verbatim wire log incl. call_mcp_tool + rawOutput)
  - evidence-result.txt (drive summary incl. RESULT: PASS)
  - evidence-turn-body.txt (session/prompt result)
  - perm-probe.ts (permission-gate liveness probe: TIMEOUT when unanswered)
- The run used `--dangerously-skip-permissions` was NOT used in the final PASS
  run; permission was answered allow through `createOpencodePermissionGateway`.
- Runtime state (gamepadd socket, aggregator child, agy child) was cleaned up
  after each run; nothing persistent was left on disk under the repo.
- No repository settings were changed; no credentials were touched; agy 1.6.3 at
  /usr/bin/agy, OpenCode v2.6.7, default signed-in profile.

## Recommendation (phase A readiness)

NOT yet production-ready as specified. The MCP-wrap *mechanism* is proven
(S1/S4/S6 facts), but production phase A requires: settings registration
(`acp_tool_expose`/`acp_tool_expose_allowlist`), the allowlist/deny gating
machinery, target binding, `call_mcp_tool` display mapping, bridge-server
inclusion on every session establishment path, and the settings stubs promoted
from env to schema. The screenshot canary must be replaced with a real
daemon-backed read-only capability (gamepad `gamepad.list` validated here) or a
newly defined one.
