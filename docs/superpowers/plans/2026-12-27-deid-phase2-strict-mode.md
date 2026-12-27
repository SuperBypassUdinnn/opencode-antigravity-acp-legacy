# deid Phase 2 (strict mode) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver `acp_deid_mode=strict` as layered enforcement (static deny rules in the agy shim plus a host-side inbound scanner) replacing the phase-2 activation diagnostic.

**Architecture:** Two enforcement layers that do not trust fail-open agy hooks: engine-independent deny rules inside the shim (media path, force-deny; engine-dependent exfil deny) configured through env baked at provisioning, and a host-side scanner in the ACP middleware that composes restore-then-mask on the same display fields with restored-span exclusion and a fixed non-placeholder redaction marker. Strict activation is fail-closed through the existing provisioning path; doctor reports the strict posture; a live `deid-strict` engine check pins masking, media deny, and scan masking against real agy.

**Tech Stack:** TypeScript (repo strict tsc settings), Vitest 3 colocated tests, zod v4 registry schemas, `npm run build:schema` for `assets/antigravity.schema.json`, `script/test-acp-engine.ts` harness for the live check.

**Spec:** `docs/superpowers/specs/2026-12-27-deid-phase2-strict-mode-design.md`

## Global Constraints

- TypeScript strict; 2-space indent, double quotes, no semicolons, named exports, `import type` for type-only imports, extensionless relative imports; no `as any` / `@ts-ignore`.
- No new npm dependencies.
- Diagnostics never contain prompt bodies, tool arguments, results, or vault contents.
- Redaction marker literal: `[REDACTED:deid]`; it must never match `<<[A-Z][A-Z0-9_]*_\d+>>`, `§[0-9a-f]+§`, or the loose shape patterns.
- Settings keys exactly `acp_deid_strict_media_extensions` and `acp_deid_strict_deny_tools`; env names exactly `DEID_MEDIA_DENY` and `DEID_DENY_TOOLS` (comma-separated CSV, lowercase-normalized, empty string when none).
- `partial` mode behavior is unchanged and remains the default; the scanner and deny policy layer are strict-only.
- Each task stages its documentation touch (`docs/ARCHITECTURE.md` and/or `docs/SETTINGS.md`) with the code so the doc drift gate stays green per commit.
- Every task: `npx vitest run <files>` for its tests, `npm run typecheck`, and the pre-commit pipeline must pass before committing.

## Review Focus

- A secret split across two SSE chunks must still be masked (scanner buffers marker prefixes across chunks). Pinned in Task 6.
- A value legitimately restored from a placeholder must NOT be masked in display. Pinned in Task 6.
- A shim invoked with an unloadable vault must still deny a media-path tool call (static deny without engine). Pinned in Task 3.
- Masked output must never introduce a placeholder-shaped token a later outbound pass would classify as unrestorable. Pinned in Task 6.
- A settings change must not corrupt an already-provisioned bundle; hooks.json stays idempotent and rewrites only when the baked values change. Pinned in Task 4.

---

### Task 1: Strict settings resolution module

**Files:**
- Create: `src/plugin/deid/strict-settings.ts`
- Test: `src/plugin/deid/strict-settings.test.ts`
- Modify: `docs/ARCHITECTURE.md` (one sentence in the deid section listing the new module)

**Interfaces:**
- Consumes: nothing (pure module).
- Produces (used by Tasks 2, 3, 4, 7, 9):
  - `DEFAULT_STRICT_MEDIA_EXTENSIONS: readonly string[]` (exactly: `png, jpg, jpeg, gif, webp, bmp, svg, heic, so, dylib, dll, exe, bin, wasm, pdf, zip, 7z, gz, tar`)
  - `BUILTIN_EXFIL_TOOL_NAMES: readonly string[]` (initially `["web_search", "web_fetch", "browser_open"]`; comment: pinned live in Task 10)
  - `type StrictMediaSource = "default" | "setting" | "off"`
  - `resolveStrictMediaList(configured: readonly string[]): { list: readonly string[]; source: StrictMediaSource }` — empty array returns `{ list: [], source: "off" }`; deep-equal to `DEFAULT_STRICT_MEDIA_EXTENSIONS` returns `{ list: DEFAULT, source: "default" }`; anything else returns `{ list: configured, source: "setting" }`
  - `normalizeExtensionList(values: readonly string[]): string[]` — trim, drop empties, lowercase, dedupe preserving first occurrence

- [ ] **Step 1: Write the failing tests** (name them exactly): `resolves the built-in default list`, `an empty configured list disables media deny`, `a configured list replaces the default with source setting`, `normalizeExtensionList trims lowercases and dedupes`.
- [ ] **Step 2: Run to verify failure** — `npx vitest run src/plugin/deid/strict-settings.test.ts` (FAIL: module not found).
- [ ] **Step 3: Implement** the module with the exact constants and functions above (no I/O, no imports beyond types).
- [ ] **Step 4: Verify** — `npx vitest run src/plugin/deid/strict-settings.test.ts` PASS; `npm run typecheck` PASS.
- [ ] **Step 5: Commit** — `feat(deid): add strict settings resolution module`.

### Task 2: Registry keys and schema parity

**Files:**
- Modify: `src/plugin/config/registry.ts` (schemas near `acpDeidModeSchema` at line 87; SETTINGS entries after `acp_deid_mode` at line 372)
- Modify: `src/plugin/config/registry.test.ts` (extend the `acp_deid settings` describe)
- Modify: `assets/antigravity.schema.json` (regenerated)
- Modify: `docs/SETTINGS.md` (two new entries)
- Test: `src/plugin/config/registry.test.ts`

**Interfaces:**
- Consumes: `DEFAULT_STRICT_MEDIA_EXTENSIONS` from `src/plugin/deid/strict-settings.ts`.
- Produces (used by Task 7): registry keys
  - `acp_deid_strict_media_extensions`: schema `z.array(z.string())`, `defaultValue: [...DEFAULT_STRICT_MEDIA_EXTENSIONS]`, description: "Strict-mode media deny list (deid): file extensions (case-insensitive) whose path-argument tool calls are denied inside agy. Defaults to the built-in list; a set value replaces it; an empty list disables media deny. Only read in acp_deid_mode=strict; baked into the shim env at provisioning."
  - `acp_deid_strict_deny_tools`: schema `z.array(z.string())`, `defaultValue: []`, description: "Strict-mode force-deny list (deid): agy built-in or MCP tool names always denied in strict mode, added on top of the built-in exfil rules. Built-in rules cannot be disabled. Baked into the shim env at provisioning."
- Both keys use `channel: "acp-config"`, `applies: "turn"`, `status: "verified"`, `since: "1.6.3"`, `scope: "both"` (same as the existing deid keys).

- [ ] **Step 1: Write the failing tests**: both keys present in `SETTINGS` keys list; `DEFAULT_CONFIG.acp_deid_strict_media_extensions` deep-equals `DEFAULT_STRICT_MEDIA_EXTENSIONS`; `DEFAULT_CONFIG.acp_deid_strict_deny_tools` equals `[]`; non-array values rejected for both; explicit empty arrays accepted.
- [ ] **Step 2: Run to verify failure** — `npx vitest run src/plugin/config/registry.test.ts` (FAIL).
- [ ] **Step 3: Register both keys** adjacent to the deid keys; run `npm run build:schema`; commit the regenerated `assets/antigravity.schema.json` with the code.
- [ ] **Step 4: Verify** — `npx vitest run src/plugin/config/registry.test.ts` PASS; `python3 scripts/verify_pipeline.py --fast --no-cache` PASS.
- [ ] **Step 5: Commit** — `feat(config): add acp_deid_strict media and deny-tool keys`.

### Task 3: Shim static deny rules and engine-failure tolerance

**Files:**
- Modify: `src/plugin/deid/shim-core.ts` (deny layer above `handlePreToolUse`; reuse `deepRestore`, `findUnrestorableShape`, `scanString`)
- Modify: `src/plugin/deid/shim.ts` (env wiring; engine-build failure continues with `engine = null` for `pre`)
- Modify: `src/plugin/deid/shim-core.test.ts`
- Modify: `docs/ARCHITECTURE.md` (deny-rules paragraph in the deid hooks section)
- Test: `src/plugin/deid/shim-core.test.ts`

**Interfaces:**
- Consumes: `BUILTIN_EXFIL_TOOL_NAMES` (Task 1); `DeidEngine` (`pseudonymize`, `restoreShape`, `hasUnknownTokens`).
- Produces (used by Task 4's shim env and Task 10's live expectations):
  - `interface ShimDenyPolicy { mediaExtensions: readonly string[]; forceDenyTools: readonly string[] }`
  - `readShimDenyPolicy(env: NodeJS.ProcessEnv): ShimDenyPolicy | undefined` — parses `DEID_MEDIA_DENY` / `DEID_DENY_TOOLS` CSV (trim, drop empties, lowercase); returns `undefined` when both are unset or empty (policy layer off; partial-mode shim unchanged)
  - `PATH_ARG_KEYS: readonly string[]` (exactly `["path", "Path", "file_path", "filePath", "filepath", "filename", "file", "target", "uri", "url"]`)
  - `staticDenyDecision(policy: ShimDenyPolicy, call: { name: string; args: Record<string, unknown> }): { decision: "deny"; reason: string } | null` — force-deny first (name equality, case-insensitive), then media path deny: any string (or string-array element) under a `PATH_ARG_KEYS` key ending (case-insensitive) with `.<ext>` for `ext` in `mediaExtensions`
  - `exfilDenyDecision(engine: DeidEngine, call: { name: string; args: Record<string, unknown> }): { decision: "deny"; reason: string } | null` — only for names in `BUILTIN_EXFIL_TOOL_NAMES`; deep-restores args, then denies when any string argument changes under `engine.pseudonymize` (vault value) or contains an unrestorable shape (`findUnrestorableShape`)
  - `handlePreToolCall(policy: ShimDenyPolicy | undefined, engine: DeidEngine | null, call: { name: string; args: Record<string, unknown> }): Record<string, unknown>` — static deny wins; else with engine: existing restore/overwrite/deny logic (`handlePreToolUse`) plus exfil deny; else (`engine === null`, no deny) returns `{}` (fail-open restore, heartbeat error already recorded)
- `shim.ts` behavior change: on `buildShimEngine` failure in `pre` mode, record a heartbeat `error` and continue with `engine = null` instead of failing open immediately; `post` mode with a null engine still fails open (masking is impossible without the engine).

- [ ] **Step 1: Write the failing tests**: `readShimDenyPolicy parses csv and normalizes`, `readShimDenyPolicy returns undefined when env unset`, `staticDenyDecision denies a forced tool name`, `staticDenyDecision denies a media extension on a path argument case-insensitively`, `staticDenyDecision ignores extensions in non-path arguments`, `staticDenyDecision passes clean calls`, `exfilDenyDecision denies a vault value in restored args`, `exfilDenyDecision ignores non-exfil tools`, `handlePreToolCall denies media paths without an engine`, `handlePreToolCall restores args with an engine and no deny`.
- [ ] **Step 2: Run to verify failure** — `npx vitest run src/plugin/deid/shim-core.test.ts` (FAIL).
- [ ] **Step 3: Implement** the deny layer and rewire `shim.ts` per the behavior change above.
- [ ] **Step 4: Verify** — `npx vitest run src/plugin/deid/shim-core.test.ts` PASS; `npx vitest run src/plugin/deid` PASS (no regression); `npm run typecheck` PASS.
- [ ] **Step 5: Commit** — `feat(deid): add static deny rules to the agy shim`.

### Task 4: Provision bakes the strict deny env

**Files:**
- Modify: `src/plugin/deid/provision.ts` (`hooksJson`, `provisionHooksBundle`)
- Modify: `src/plugin/deid/provision.test.ts`
- Modify: `docs/ARCHITECTURE.md` (one sentence: env baked at provisioning)
- Test: `src/plugin/deid/provision.test.ts`

**Interfaces:**
- Consumes: resolved lists from Task 1 (`resolveStrictMediaList`).
- Produces (used by Task 7): `provisionHooksBundle(input: { geminiRoot; shimJsPath; vaultPath; dataDir; mediaExtensions: readonly string[]; denyTools: readonly string[] })` — composes `DEID_MEDIA_DENY='<csv>'` and `DEID_DENY_TOOLS='<csv>'` (joined with `,`; empty string when none) into both the `pre` and `post` hook commands; hooks.json remains byte-idempotent when inputs are unchanged and is rewritten when any baked value changes.

- [ ] **Step 1: Write the failing tests**: `hooks json bakes the strict deny env into pre and post commands`, `hooks json is unchanged when provisioned twice with the same inputs`, `changing the media list rewrites hooks json`, `empty lists bake empty csv values`.
- [ ] **Step 2: Run to verify failure** — `npx vitest run src/plugin/deid/provision.test.ts` (FAIL).
- [ ] **Step 3: Implement** the input extension and CSV composition.
- [ ] **Step 4: Verify** — `npx vitest run src/plugin/deid/provision.test.ts` PASS.
- [ ] **Step 5: Commit** — `feat(deid): bake strict deny configuration into the hooks bundle`.

### Task 5: DeidEngine value spans

**Files:**
- Modify: `src/plugin/deid/transform.ts` (`DeidEngine` interface; `buildEngine` return)
- Modify: `src/plugin/deid/transform.test.ts`
- Modify: `docs/ARCHITECTURE.md` (one sentence in the deid engine paragraph)
- Test: `src/plugin/deid/transform.test.ts`

**Interfaces:**
- Produces (used by Task 6): `findValueSpans(text: string): Array<{ index: number; length: number }>` on `DeidEngine` — non-overlapping, sorted spans of every vault value occurrence in `text`, matched case-insensitively against the lowercased `byValue` keys, longest value first at equal start indexes. Returns `[]` when nothing matches.

- [ ] **Step 1: Write the failing tests**: `findValueSpans locates a single occurrence`, `findValueSpans locates case-insensitive occurrences`, `findValueSpans returns empty when absent`, `findValueSpans prefers the longest value at overlapping positions`, `findValueSpans finds multiple non-overlapping occurrences sorted by index`.
- [ ] **Step 2: Run to verify failure** — `npx vitest run src/plugin/deid/transform.test.ts` (FAIL).
- [ ] **Step 3: Implement** the method on the engine built by `buildEngine`.
- [ ] **Step 4: Verify** — `npx vitest run src/plugin/deid/transform.test.ts` PASS.
- [ ] **Step 5: Commit** — `feat(deid): expose vault value spans on the engine`.

### Task 6: Inbound scanner with restore-span exclusion

**Files:**
- Create: `src/plugin/deid/scan.ts`
- Test: `src/plugin/deid/scan.test.ts`
- Modify: `src/plugin/deid/engine-host.ts` (expose `customPrefixes: CompiledSecretPrefix[]` on the host engine, compiled from `vault.secret_prefixes`)
- Modify: `src/plugin/deid/engine-host.test.ts` (one assertion for the exposed field)
- Modify: `docs/ARCHITECTURE.md` (scanner paragraph in the deid section)
- Test: `src/plugin/deid/scan.test.ts`

**Interfaces:**
- Consumes: `DeidEngine` (`findValueSpans` from Task 5, `restoreShape`, `pseudonymize`), `findSecretSpans` + `CompiledSecretPrefix` from `secrets.ts`, `createChunkRestorer` semantics from `inbound.ts`.
- Produces (used by Task 7):
  - `DEID_REDACTION_MARKER = "[REDACTED:deid]"`
  - `createDeidScanner(engine: DeidEngine, customPrefixes: CompiledSecretPrefix[], onScanFailure?: () => void): { restoreAndScan(text: string): string }`
- `restoreAndScan(text)` algorithm (all steps in one pass, pure):
  1. Locate placeholder shapes with the same two pattern families the shim uses (well-formed `<<LABEL_N>>` / `§hex§`; loose `<<[A-Z0-9_]+>>` / `§[^§\r\n]{1,80}§`), left-to-right, non-overlapping.
  2. Replace each shape with `engine.restoreShape(shape, true)`, recording each replacement's output interval as a protected span (offset-tracked through the replacements).
  3. Collect secret matches on the restored working text: `engine.findValueSpans`, `findSecretSpans(working, customPrefixes)`, and spans of remaining (unrestorable) shapes.
  4. Drop matches overlapping a protected span; merge remaining overlaps; replace them right-to-left with `DEID_REDACTION_MARKER`.
  5. Return the text.
- Failure semantics: any throw inside `restoreAndScan` is caught by the wrapper, invokes `onScanFailure` at most once, and degrades to `engine.restore(text, true)` (restore-only).
- The marker must never match the shape patterns (assert on the literal).

- [ ] **Step 1: Write the failing tests**: `restoreAndScan placeholder text equals engine restore output`, `restored values are not masked`, `raw vault values are masked with the marker`, `pattern family matches are masked with the marker`, `a secret split across two chunks is masked when fed through the chunk restorer`, `marker never matches placeholder shapes`, `unrestorable loose shapes are masked`, `a scanner failure degrades to restore-only and fires onScanFailure once`, `protected overlap wins over pattern match`.
- [ ] **Step 2: Run to verify failure** — `npx vitest run src/plugin/deid/scan.test.ts` (FAIL).
- [ ] **Step 3: Implement** `scan.ts` and the `customPrefixes` exposure on the host engine.
- [ ] **Step 4: Verify** — `npx vitest run src/plugin/deid/scan.test.ts src/plugin/deid/engine-host.test.ts` PASS.
- [ ] **Step 5: Commit** — `feat(deid): add the strict inbound scanner`.

### Task 7: Strict activation and inbound composition

**Files:**
- Modify: `src/plugin/deid/contract.ts` (extend `DeidCapabilities`)
- Modify: `src/plugin/deid/activation.ts` (remove the strict throw; compose the scanner)
- Modify: `src/plugin/deid/activation.test.ts`
- Modify: `src/plugin/acp/transport.ts` (`AcpTransportConfig` gains `acpDeidStrictMediaExtensions?: string[]`, `acpDeidStrictDenyTools?: string[]` next to `acpDeidMode` at line 264)
- Modify: `src/v2.ts` (map the two new keys next to `acpDeidMode: acpConfig.acp_deid_mode` at line 270)
- Modify: `src/plugin/profiles/runtime-manager.ts` (pass the resolved strict settings into `createDeidActivation`)
- Modify: `docs/ARCHITECTURE.md` (strict activation paragraph)
- Test: `src/plugin/deid/activation.test.ts`, `src/plugin/acp/runtime.test.ts` (wiring)

**Interfaces:**
- Consumes: `resolveStrictMediaList` (Task 1), `createDeidScanner` (Task 6), existing `createDeidActivation` opts.
- Produces (used by Tasks 8, 9):
  - `DeidCapabilities` gains `mode?: "partial" | "strict"`, `denyRulesArmed?: boolean`, `inboundScanActive?: boolean`
  - `createDeidActivation(opts)` gains `strict?: { mediaExtensions?: readonly string[]; denyTools?: readonly string[] }`
  - `DeidActivation` gains `postTurn(): void` (Task 8 uses it; returns immediately in this task)
- Behavior: `mode === "strict"` activates through the existing provisioning path (no throw). In strict, `transformInbound` composes, per update kind, the existing restore pipeline followed by the scanner (`restoreAndScan` per emitted chunk through the existing `createChunkRestorer` hold-back); a scanner failure routes through the once-per-session diagnostic via `onDiagnostic`. `capabilities()` reports `mode: "strict"`, `denyRulesArmed: true`, `inboundScanActive: true` in strict; partial returns today's values plus `mode: "partial"` and the two strict flags `false`. Partial code paths are otherwise untouched.

- [ ] **Step 1: Write the failing tests**: `strict activates without throwing when provisioning succeeds`, `strict activation failure throws DeidActivationError`, `strict capabilities report the armed set with mode strict`, `partial capabilities are unchanged except mode partial and false strict flags`, `strict transformInbound masks a pattern leak in an agent_message_chunk`, `strict transformInbound keeps a restored value readable`, `partial transformInbound never masks raw values`, `a scanner failure degrades to restore-only once per session`.
- [ ] **Step 2: Run to verify failure** — `npx vitest run src/plugin/deid/activation.test.ts` (FAIL).
- [ ] **Step 3: Implement** the activation, contract, transport config, v2 mapping, and runtime-manager pass-through changes.
- [ ] **Step 4: Verify** — `npx vitest run src/plugin/deid src/plugin/acp/runtime.test.ts` PASS; `npm test` PASS; `npm run typecheck` PASS.
- [ ] **Step 5: Commit** — `feat(deid): activate strict mode with scanner-composed inbound transform`.

### Task 8: Mid-session heartbeat watcher

**Files:**
- Create: `src/plugin/deid/strict-watch.ts`
- Test: `src/plugin/deid/strict-watch.test.ts`
- Modify: `src/plugin/deid/activation.ts` (create the watcher in strict; `transformInbound` calls `toolCallSeen()` on `tool_call`/`tool_call_update` kinds; expose `postTurn`)
- Modify: `src/plugin/deid/activation.test.ts` (watcher wiring)
- Modify: `src/plugin/acp/runtime.ts` (optional `postTurn?: () => void` runtime opt, invoked once per `establishAndDispatch` completion in a `finally`)
- Modify: `src/plugin/profiles/runtime-manager.ts` (pass `postTurn: activation?.postTurn`)
- Modify: `docs/ARCHITECTURE.md` (one sentence: post-turn heartbeat watch)
- Test: `src/plugin/deid/strict-watch.test.ts`

**Interfaces:**
- Consumes: `readHeartbeat(path): ShimHeartbeat | null` from `shim-core.ts`; the heartbeat file written by the shim (`heartbeat.jsonl`).
- Produces (used by Task 9's diagnostics vocabulary):
  - `createStrictWatch(opts: { heartbeatPath: string; onDiagnostic: (message: string) => void }): { toolCallSeen(): void; postTurn(): void }`
- `postTurn()` reads the heartbeat, compares counters with the last-seen snapshot, and emits at most one diagnostic per occurrence, never throwing:
  - error count increased: `deid strict: agy shim hook errors increased by <n> this turn`
  - host saw tool calls (`toolCallSeen` since last turn) but the heartbeat `pre` counter did not advance: `deid strict: agy shim hooks did not run for tool calls this turn (silent hook)`
  - deny count changes are never diagnosed (expected strict behavior)
- The watcher never contains payload contents; counters only.

- [ ] **Step 1: Write the failing tests**: `postTurn diagnoses an error count increase once`, `postTurn diagnoses a silent hook when tool calls were seen but pre did not advance`, `postTurn is quiet when counters only show denies`, `postTurn never throws on a missing heartbeat file`, `each occurrence is diagnosed exactly once`.
- [ ] **Step 2: Run to verify failure** — `npx vitest run src/plugin/deid/strict-watch.test.ts` (FAIL).
- [ ] **Step 3: Implement** the watcher, the activation wiring, and the runtime `postTurn` hook.
- [ ] **Step 4: Verify** — `npx vitest run src/plugin/deid/strict-watch.test.ts src/plugin/deid/activation.test.ts src/plugin/acp/runtime.test.ts` PASS.
- [ ] **Step 5: Commit** — `feat(deid): watch the shim heartbeat for strict mid-session failures`.

### Task 9: Doctor strict section

**Files:**
- Modify: `src/plugin/doctor.ts` (`DoctorReport["deid"]` type at line 72; `collectDeid`)
- Modify: `src/plugin/doctor.test.ts`
- Modify: `docs/ARCHITECTURE.md` (doctor deid fields list)
- Test: `src/plugin/doctor.test.ts`

**Interfaces:**
- Consumes: `resolveStrictMediaList` (Task 1); existing `collectDeid` probes.
- Produces (dashboard renders it; Task 10 asserts it live): `DoctorReport["deid"]` gains
  - `strict: { denyRulesArmed: boolean; mediaListSource: "default" | "setting" | "off"; mediaExtensionCount: number; inboundScan: "active" | "off" }`
- Semantics: `denyRulesArmed` is true when `integration && vaultDetected && mode === "strict"`; `mediaListSource`/`mediaExtensionCount` come from `resolveStrictMediaList(loaded.config.acp_deid_strict_media_extensions)`; `inboundScan` is `"active"` under the same condition as `denyRulesArmed`, else `"off"`. The phase-2 diagnostic string (`requires phase-2 delivery`) is removed; a new diagnostic `deid: acp_deid_mode=strict requires a detected vault` replaces it when strict is set without a vault. `active` stays `integration && vaultDetected && mode === "partial"` (strict sessions report active via the runtime, not this field).

- [ ] **Step 1: Write the failing tests**: `strict with vault reports armed rules and active scan`, `strict without vault reports the requires-vault diagnostic and off scan`, `media list source follows the setting`, `partial mode leaves the strict flags off`, `the phase-2 delivery diagnostic is gone`.
- [ ] **Step 2: Run to verify failure** — `npx vitest run src/plugin/doctor.test.ts` (FAIL).
- [ ] **Step 3: Implement** the type extension and `collectDeid` changes.
- [ ] **Step 4: Verify** — `npx vitest run src/plugin/doctor.test.ts` PASS; `npm test` PASS.
- [ ] **Step 5: Commit** — `feat(doctor): report the deid strict posture`.

### Task 10: Live acceptance check `deid-strict` and docs polish

**Files:**
- Modify: `script/test-acp-engine.ts` (new check `deid-strict` following the existing check structure)
- Modify: `README.md` (deid section: strict mode delivered, deny rules, scanner, marker)
- Modify: `docs/ARCHITECTURE.md` (acceptance check list mentions `deid-strict`)
- Run: `npx tsx script/test-acp-engine.ts deid-strict`

**Interfaces:**
- Consumes: the engine harness fixtures (`ACP_INTEGRATION_PROFILE_HOME`, `OPENCODE_BIN`); `detectVault(override?)` and vault format `values: Array<{ type, token, value, placeholder? }>` plus optional `secret_prefixes: string[]`; `vaultPath()` default `<home>/.local/state/opencode-deid/vault.json`.
- Produces: check `deid-strict` with three scenarios against real agy, using a canary-only vault written into the fixture home (values use obviously fake material, e.g. token `DEID_CANARY_TOKEN_1`, value `FAKE-CANARY-SECRET-VALUE-123`, plus a `secret_prefixes` entry `FAKECANARY-`):
  1. read a text file containing the canary value: the tool result reaches the transcript masked (no canary value present);
  2. a tool call whose path argument ends in `.png`: the call is denied with a reason (assert via the tool-call display/narration, not the file system);
  3. a prompt that makes the model echo the canary value: the assistant text in the transcript contains no raw canary value.
- Discipline: NOT PERFORMED with the blocker when `agy`, a signed-in profile, or a writable fixture vault is unavailable; exit 1 only on a real failure.

- [ ] **Step 1: Implement the check** with the three scenarios and the NOT PERFORMED guards (no test-first cycle: this is the live harness itself; hermetic coverage of every asserted behavior already exists in Tasks 3, 6, 7).
- [ ] **Step 2: Run** `npx tsx script/test-acp-engine.ts deid-strict` — Expected: PASS with evidence paths (or NOT PERFORMED with the exact blocker; record which in the task report).
- [ ] **Step 3: Run the full governance pipeline** — `python3 scripts/verify_pipeline.py` (full, not fast) PASS.
- [ ] **Step 4: Update README and ARCHITECTURE** for the delivered strict mode.
- [ ] **Step 5: Commit** — `test(deid): add the live deid-strict acceptance check`.

---

## Execution notes

- Branch: one feature branch off `origin/main` for all tasks; each task lands one commit; the pre-commit pipeline gates every commit.
- The dist rebuild (`npm run build`) is required before any live run (Task 10) so the shim and middleware reflect the merged sources.
- Whole-branch two-axis review (Standards + Spec) before PR, per repo governance.



