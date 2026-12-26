# Tool-Exposure Phase A (MCP Bridge Canary) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver the tool-exposure boundary's phase A on the proven MCP route: an allowlisted, default-off MCP bridge ("opencode-tools" aggregator) that exposes one daemon-backed capability (`gamepad.list` as `gamepad_status`) to `agy acp` sessions, permission-gated through the existing gateway, with the I1-I6 invariants guarded by tests.

**Architecture:** The plugin injects one stdio MCP server entry into `AcpRuntime.resolvedMcpServers()` when exposure is enabled and the allowlist is non-empty (no user config editing; the plugin owns the bridge). agy spawns the aggregator as it spawns any MCP server; the aggregator is compiled by the existing tsc build (same pattern as the deid shim), reads its allowlist from baked env, and speaks to the gamepadd daemon over its JSONL Unix socket without importing the gamepad plugin. agy's `session/request_permission` flow (via the plugin's permission gateway) gates every bridged call; aux sessions are covered structurally by the existing `mcp(*)` deny in `aux-guard.ts`.

**Tech Stack:** TypeScript (repo's strict tsc; `rewriteRelativeImportExtensions` makes the aggregator entry runnable under `node`), the MCP stdio protocol as exercised by the canary spike (`script/spike-tool-exposure-canary.mjs` on `spike/tool-exposure-canary` — the protocol reference), Vitest 3, agy 1.6.3 live.

**Spec:** `docs/superpowers/specs/2026-12-25-acp-tool-exposure-boundary-design.md` (sections 2-6); spike evidence `docs/analysis/2026-12-26-tool-exposure-canary-spike.md`; grill decisions 2026-12-26 (partial-now route, single aggregator, two settings keys, canary = read-only daemon status, spike-first — all ratified).

## Global Constraints

- I1: agy owns the primary agent loop; this plan adds tools, never a loop. No `ctx.tool.transform` tool forwarding, no provider-stream bridge (those stay parked on `#47541`/`#71839`).
- I3: exposure is opt-in and allowlisted: `acp_tool_expose` (boolean, default **false**) + `acp_tool_expose_allowlist` (string list, default **empty**). An empty or missing configuration exposes NOTHING — no aggregator entry is injected unless both are satisfied.
- I4: every bridged call is gated by the existing permission flow (`session/request_permission` via `AcpTransport` + `createOpencodePermissionGateway`). Spike finding (binding): the raw JSON-RPC path does NOT surface permission requests — production must rely on the plugin's transport path only; the plan adds no second permission mechanism.
- I5: auxiliary turns stay tool-free — already structural: `aux-guard.ts` seeds `mcp(*)` into the aux deny list; the plan adds a guardrail test asserting this remains true (no aux exemption for bridged tools).
- I6: fail closed: if the daemon socket is unavailable or the capability adapter errors, the aggregator returns an MCP protocol error for that call (agy sees a failed tool call) — it must never hang the turn or fabricate a result. Aggregator start failures surface as agy-side MCP absence (tool not offered), never as a turn failure.
- Spike findings (binding): screenshot has no daemon (gamepad `gamepad.list` is the first capability); permission emission only exists on the AcpTransport+gateway path; `call_mcp_tool` display follows the existing narration/tool-part mapping (no new display work in phase A).
- No new npm dependencies; the aggregator entry is plain TS compiled by `npm run build` and runs under `node` (deid-shim pattern). No raw model proxy; no bypass of OpenCode permissions; nothing depends on fork branches or undocumented host internals.
- Repo code style: strict TS, no `as any`/`@ts-ignore`/`@ts-expect-error`/type-loophole casts, double quotes, no semicolons, named exports, extensionless relative imports, `import type` for type-only; architecture header trio within the FIRST 300 CHARACTERS of every new file.
- knip is blocking in CI; tests must be hermetic (no dependence on dist/ artifacts, ambient vaults, or the real user environment — the deid CI lessons are binding precedent: inject paths, pin fixture vaults/sockets).
- Doc co-evolution: every task staging `src/**` co-stages the matching `docs/ARCHITECTURE.md`/`docs/SETTINGS.md` hunks; never bypass the pre-commit gate.
- Diagnostics and evidence are content-free (paths, counters, capability ids — never daemon payloads beyond the caller's own result).

## Review Focus

The five failure modes most likely to bite, each pinned by a test in its owning task:

1. Exposure leaking while "off": a config regression (default flipped, allowlist parsed loosely, cache stale after config change) exposes tools without opt-in. Test in Task 3: with defaults, `resolvedMcpServers()` contains no bridge entry; with an empty allowlist, none; with exposure on, exactly one entry with the allowlist baked.
2. Bridged call executing without a permission decision: the aggregator must never execute outside the agy permission flow. Test in Task 2: the aggregator refuses (protocol error) any invocation context that did not come through agy's MCP call (structural: the aggregator only ever answers MCP `tools/call`; the live check in Task 5 proves the gate is agy's request_permission).
3. Daemon down or slow: a hung daemon socket must not hang the turn. Test in Task 2: connect timeout + call timeout produce MCP errors within bounded time; the live check in Task 5 exercises a clean daemon start/stop.
4. Aux leakage: a regression removing `mcp(*)` from the aux deny list would expose bridged tools to title/compaction sessions. Test in Task 4: the seeded aux deny list still contains `mcp(*)` (and the plan changes nothing in aux-guard).
5. Allowlist/scope drift between settings and the aggregator: the aggregator must expose exactly the allowlisted capability set baked into its env — no more (a capability removed from the allowlist must not remain callable). Test in Task 2: allowlist env filtering at tool-registration time; unknown ids in the allowlist are ignored with a diagnostic.

---

## File Structure

```
src/plugin/expose/
  settings.ts         (new)  Read/validate the two exposure keys (reuse registry patterns)
  capabilities/
    gamepad-list.ts   (new)  Capability adapter: gamepadd socket client, read-only gamepad.list
    types.ts          (new)  CapabilityAdapter interface (id, mcpToolSchema, execute) — registry seam
  aggregator.ts       (new)  Stdio MCP server entry: registers allowlisted tools, dispatches calls,
                             bounded-timeout errors, content-free diagnostics
  bridge.ts           (new)  Builds the AcpMcpServer entry (name/command/args/env with baked allowlist)
src/plugin/config/registry.ts        (modify) Two new keys
script/test-acp-engine.ts            (modify) Live `expose` acceptance check
src/plugin/acp/runtime.ts            (modify) Inject the bridge entry in resolvedMcpServers
src/plugin/doctor.ts                 (modify) expose section (enabled, allowlist size, bridge injected)
docs/ARCHITECTURE.md / docs/SETTINGS.md / docs/COMPATIBILITY.md (per task)
docs/superpowers/specs/2026-12-25-acp-tool-exposure-boundary-design.md (Status update, Task 5)
```

Branch: `feat/tool-exposure-phase-a`, created in Task 1's first edit batch. Protocol reference for the gamepadd client: `script/spike-tool-exposure-canary.mjs` on `spike/tool-exposure-canary` (socket `$XDG_RUNTIME_DIR/opencode-operator/gamepadd.sock`, JSONL, `gamepad.list`, spawn `python3 -m daemon.gamepadd` from the gamepad plugin dir when the socket is missing — the spike is the authority; merge or cherry-pick its script if the implementer needs it locally).

### Task 1: Exposure settings keys

**Files:**
- Modify: `src/plugin/config/registry.ts` (schemas + entries; mirror `acp_deid_mode`'s declaration exactly: same channel/applies/scope/status, `since: "1.6.3"`)
- Test: `src/plugin/config/registry.test.ts` (follow existing patterns)
- Modify: `docs/SETTINGS.md` (two rows), `docs/ARCHITECTURE.md` (key list if present)

**Interfaces:**
- Consumes: nothing.
- Produces: `acp_tool_expose: boolean` (default `false`), `acp_tool_expose_allowlist: string[]` (default `[]`). Descriptions state: opt-in bridge of allowlisted OpenCode-owned capabilities as MCP tools for agy; default off; empty allowlist exposes nothing; calls are permission-gated through the existing gateway; auxiliary sessions never see bridged tools.

- [ ] **Step 1: Write the failing tests** — defaults (`false` / `[]`), rejection of non-boolean / non-string-list values, explicit on + non-empty list accepted.

- [ ] **Step 2: Run to verify failure** — `npx vitest run src/plugin/config/registry.test.ts` (FAIL).

- [ ] **Step 3: Register both keys** adjacent to the deid keys; regenerate `assets/antigravity.schema.json` and commit it with the code (schema parity).

- [ ] **Step 4: Verify** — registry tests + `python3 scripts/verify_pipeline.py --fast --no-cache` PASS.

- [ ] **Step 5: Commit** — `feat(expose): add acp_tool_expose and acp_tool_expose_allowlist settings`.

### Task 2: Capability adapter, aggregator, and bridge builder

**Files:**
- Create: `src/plugin/expose/capabilities/types.ts`, `src/plugin/expose/capabilities/gamepad-list.ts`, `src/plugin/expose/aggregator.ts`, `src/plugin/expose/bridge.ts`
- Test: `src/plugin/expose/aggregator.test.ts`, `src/plugin/expose/bridge.test.ts`, `src/plugin/expose/capabilities/gamepad-list.test.ts`
- Modify: `docs/ARCHITECTURE.md` (expose module row)

**Interfaces:**
- Consumes: Task 1 keys (read as plain values by callers; the aggregator receives its allowlist via env).
- Produces:
  - `interface CapabilityAdapter { id: string; toolName: string; description: string; inputSchema: Record<string, unknown>; execute(input: Record<string, unknown>): Promise<{ text: string }> }` — registry seam for future capabilities.
  - `createGamepadListAdapter(opts: { socketPath?: string; spawnCommand?: string }): CapabilityAdapter` — JSONL client over `$XDG_RUNTIME_DIR/opencode-operator/gamepadd.sock` (override for tests), calls `gamepad.list`, spawns `python3 -m daemon.gamepadd` from the gamepad plugin dir when the socket is missing (discovery: the spike's constants; plugin dir resolved from `~/.config/opencode/plugins/gamepad` with an override), bounded connect (2 s) and call (10 s) timeouts, returns the device list as text; socket/spawn/call failures throw a typed `CapabilityError` (content-free message: operation + phase).
  - `CAPABILITIES: Record<string, () => CapabilityAdapter>` — registry; phase A contains exactly `gamepad-list`.
  - `runAggregator(): Promise<void>` — stdio MCP server: reads `ACP_TOOL_EXPOSE_ALLOWLIST` (comma-separated ids; unknown ids are ignored with a stderr diagnostic), registers one MCP tool per allowlisted capability (name/description/schema from the adapter), answers `tools/call` by executing the adapter with bounded timeouts and returning `{ content: [{ type: "text", text }] }`; any adapter failure becomes an MCP protocol error result (never a hang, never a fabricated result); entry guard `if (import.meta.url === pathToFileURL(process.argv[1]).href) runAggregator()`.
  - `buildBridgeEntry(opts: { allowlist: string[] }): AcpMcpServer | null` — null when the allowlist is empty; otherwise the stdio server descriptor (`opencode-tools`, `node <dist>/src/plugin/expose/aggregator.js` resolved like the deid shim, env baking `ACP_TOOL_EXPOSE_ALLOWLIST`).

- [ ] **Step 1: Write the failing tests** (name them exactly):
  - aggregator: registers only allowlisted capabilities; unknown allowlist ids ignored; `tools/call` returns the adapter's text; adapter failure yields an MCP error result within the bounded timeout; an unknown tool name yields a protocol error.
  - gamepad-list: fixture socket server (tmp Unix socket speaking the spike's JSONL) returns the device list; connect timeout throws `CapabilityError`; daemon-absent spawn path is attempted once then errors content-free.
  - bridge: empty allowlist -> null; non-empty -> entry with baked env; unknown-id filtering matches the aggregator's.

- [ ] **Step 2: Run to verify failure** — `npx vitest run src/plugin/expose/` (FAIL).

- [ ] **Step 3: Implement** — protocol details copied from the spike script (cite it in a comment); NO imports from `~/.config/opencode/plugins/*` (the adapter speaks the wire protocol directly).

- [ ] **Step 4: Verify** — `npx vitest run src/plugin/expose/`, `npm test`, `npm run typecheck`, fast pipeline PASS; `npm run build && test -f dist/src/plugin/expose/aggregator.js`.

- [ ] **Step 5: Commit** — `feat(expose): capability adapter, stdio aggregator, and bridge entry builder`.

### Task 3: Injection into resolvedMcpServers + I3 guardrails

**Files:**
- Modify: `src/plugin/acp/runtime.ts` (`resolvedMcpServers`), `src/plugin/profiles/runtime-manager.ts` + `transport.ts` + `v2.ts` (plumb the two keys exactly like `acp_deid_integration`)
- Test: `src/plugin/acp/runtime.test.ts` (extend; follow the deid wiring test patterns), `src/plugin/config/registry.test.ts` (no change expected)
- Modify: `docs/ARCHITECTURE.md` (request-flow paragraph gains one sentence)

**Interfaces:**
- Consumes: Task 1 keys, Task 2 `buildBridgeEntry`.
- Produces: runtime options gain `toolExposure?: { enabled: boolean; allowlist: string[] }`; `resolvedMcpServers()` appends `buildBridgeEntry({ allowlist })` when `enabled && allowlist.length > 0`, before caching. Aux sessions flow through the same list (I5 is enforced downstream by the aux `mcp(*)` deny — pinned by Task 4's test).

- [ ] **Step 1: Write the failing wiring tests** (name them exactly):
  - "exposes no bridge entry with default settings (I3)" — defaults resolved list contains no `opencode-tools`.
  - "exposes no bridge entry when the allowlist is empty (I3)".
  - "injects exactly one opencode-tools entry with the allowlist baked when exposure is on".
  - "keeps the catalog servers unchanged when the bridge is injected" (mirrored user MCP servers coexist — S6).

- [ ] **Step 2: Run to verify failure** — expect FAIL, then implement the injection (surgical: the append happens once inside `resolvedMcpServers` after the catalog read; config plumbing mirrors the deid keys' path).

- [ ] **Step 3: Verify** — the four wiring tests, then FULL `npm test`, typecheck, fast pipeline.

- [ ] **Step 4: Commit** — `feat(expose): inject the opencode-tools bridge into agy MCP resolution`.

### Task 4: Invariant guardrails (I1-I6)

**Files:**
- Create: `src/plugin/expose/invariants.test.ts`
- Modify: `docs/ARCHITECTURE.md` (one guardrail line)

**Interfaces:**
- Consumes: Tasks 2-3 exports; `src/plugin/acp/aux-guard.ts` (read-only).

- [ ] **Step 1: Write the invariant tests** (all must pass against existing code except where Task 3 added behavior):
  - I3: registry defaults are `false`/`[]` (re-assert at the invariant level).
  - I4: the permission gateway remains the only permission mechanism wired for agy server requests — source-level assert (release-invariants style): read `src/plugin/acp/runtime.ts` and assert it contains the `session/request_permission` handling routed through the gateway call, and that `src/plugin/expose/**` contains no permission handling of its own (the aggregator never decides permissions).
  - I5: `AUX_PERMISSIONS_DENY` contains `mcp(*)` (import the constant; fail if someone removes it).
  - I6: the aggregator's error path returns a protocol error, never hangs (re-assert with a fixture socket that never responds; bounded-timeout assertion).
  - I1/I2 (structural): `release-invariants`-style scan — the diff of `src/plugin/expose/` contains no `ctx.tool.transform` registration and no provider-stream hooks; assert by reading the module's exports (no such symbols exist).

- [ ] **Step 2: Run** — `npx vitest run src/plugin/expose/invariants.test.ts` PASS; `npm test` PASS.

- [ ] **Step 3: Commit** — `test(expose): guard the I1-I6 tool-exposure invariants`.

### Task 5: Doctor section, live acceptance, docs finalization

**Files:**
- Modify: `src/plugin/doctor.ts` (expose section), `src/plugin/doctor.test.ts`
- Modify: `script/test-acp-engine.ts` (new `expose` check)
- Modify: `docs/ARCHITECTURE.md`, `docs/SETTINGS.md` (verify), `docs/COMPATIBILITY.md` (boundary wording), spec Status line

**Interfaces:**
- Consumes: Tasks 1-4.
- Produces: `DoctorReport.expose = { enabled: boolean; allowlist: string[]; bridgeInjected: boolean; capabilities: string[] }` (content-free); the live `expose` check follows the engine-suite contract exactly (PASS with evidence or NOT PERFORMED with the blocker; exit 1 only on a failed requested check; `KEEP_ACP_ENGINE_FIXTURE=1` preserved).

- [ ] **Step 1: Doctor section + tests** (three cases: off, on-with-empty-allowlist, on-with-allowlist-and-injected-bridge; hermetic per the deid lessons — no real environment reads).

- [ ] **Step 2: The live `expose` check** — setup: fixture gamepadd socket server (the spike's fixture pattern), runtime wired with exposure on + `gamepad-list` allowlisted; one primary turn prompting agy to call the bridged tool; assert: the bridged call is permission-gated (the harness answers via the gateway), `call_mcp_tool` completes, the daemon's real fixture payload reaches the model, and a second turn continues cleanly. Deterministic structural observables only (no LLM-prose assertions — deid Task 9 precedent).

- [ ] **Step 3: Attempt the live run** — `npx tsx script/test-acp-engine.ts expose`; record the outcome verbatim (PASS or NOT PERFORMED + blocker).

- [ ] **Step 4: Full pipeline** — `python3 scripts/verify_pipeline.py` (blocking knip) PASS.

- [ ] **Step 5: Docs + commit** — spec Status line (phase A delivered: MCP bridge route, canary capability, generic in-session execution still parked on #47541), ARCHITECTURE/SETTINGS/COMPATIBILITY truthful; `feat(expose): doctor section, live acceptance check, and phase-A docs`.

### Task 6: Whole-branch review + landing readiness

- [ ] Two-axis `code-review` (Standards vs `CODING_STANDARDS.md`, Spec vs the boundary spec sections 2-6 + the canary spike findings); resolve blocking findings.
- [ ] Full pipeline + audit; PR per the owner's instruction (deid precedent: push, PR, merge on green).

## Execution Notes

- Per-task reviews and fix loops follow the SDD process used for deid phase 1; the ledger lives at `.superpowers/sdd/2026-12-27-tool-exposure-phase-a/`.
- The spike branch `spike/tool-exposure-canary` stays available for protocol reference; its evidence doc is already on `main`-adjacent review — if the implementer needs the spike script locally, cherry-pick `4af582d` onto the feature branch rather than reimplementing the protocol from memory.
- Live-run discipline: agy 1.6.3 is signed-in on this machine; the live check may legitimately report NOT PERFORMED on CI (no agy) — CI must not depend on it.
