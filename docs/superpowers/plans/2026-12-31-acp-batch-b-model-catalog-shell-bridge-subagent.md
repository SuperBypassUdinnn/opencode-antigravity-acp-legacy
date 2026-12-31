# Batch B Implementation Plan: Per-Profile Model Catalog Filtering, Mode A Shell Bridge, and Shadow Subagent Lifecycle

- **Status:** approved (2026-12-31, user-approved for execution; stacked on Batch A PR #84)
- **Date:** 2026-12-31
- **Spec:** `docs/superpowers/specs/2026-12-31-acp-batch-b-model-catalog-shell-bridge-subagent-design.md`
- **Target Repositories & Branches (created only after approval):**
  1. `opencode` fork: `feat/acp-batch-b-provider-ui-model-filter` (from `dev`)
  2. `opencode-antigravity-acp`: `feat/acp-batch-b-catalog-shell-subagent` (from `main` after PR #84 merges, or stacked on Batch A if requested)
  3. `~/.config/opencode`: per-session worktree for `plugins/orchestrator/` (local-only repo, landed to `main`)

---

## Execution Order and Dependencies

The work splits into **9 TDD tasks across 3 repositories**:

- **Part 1 (`opencode` fork, provider-neutral TUI contract):**
  - **Task 1 (B1 fork):** Add `filterModel` to `ExperimentalProviderUiRegistration` / `provider-ui.ts` / `dialog-model.tsx`, and add `ui.model.set(...)` to `packages/plugin/src/tui/context.ts` and `packages/tui/src/plugin/api.tsx`.
- **Part 2 (`opencode-antigravity-acp`):**
  - **Task 2 (B1 core):** Add `ProfileModelCatalogService` (`src/plugin/profiles/model-catalog.ts`) with `parseAgyModelsOutput`, passive `observe()` from `AcpRuntime`, 5-minute TTL cache, and `pickCompatibleFallbackModel`.
  - **Task 3 (B1 RPC & TUI):** Add `profileModels` RPC (`dashboard-rpc.ts`), cache invalidation on profile mutations, `filterModel` registration in `src/tui.ts`, and automatic fallback model switch + toast in `src/tui/panels.ts`.
  - **Task 4 (B2 allowlist & settings):** Remove `"shell"` from `HARD_DENYLIST`, add `"shell"` to `CODING_PRESET`, add `acp_native_shell_guard` and `acp_native_shell_allowlist` to `registry.ts`/`schema.ts`, and update invariants + settings/bridge docs.
  - **Task 5 (B2 policy-enforcer, overlay & wiring):** Extend `policy-enforcer` (`contract.ts`, `state.ts`, `controller.ts`, `agy-policy-enforcer.ts`), `agy-overlay.ts`, `runtime-manager.ts`, and `v2.ts` for Mode A `run_command` guard and bridged `shell` overlay, plus `docs/ACP-AGENTS-OVERLAY.md`.
  - **Task 6 (B3 shadow subagent lifecycle):** Replace immediate `completed` + 90 s polling in `opencode-shadow-subagent.ts` with `running` retention + `fs.watch` + `onParentTurnEnd`/`dispose` wired from `ports.ts`, `transport.ts`, and `v2.ts`.
  - **Task 9 (B4 large-file minimal diff):** Replace the `MINIMAL_DIFF_MAX_LINES = 2000` $O(N \times M)$ DP table in `src/plugin/acp/tool-display.ts` with zero-dependency prefix/suffix trimming + Myers $O(ND)$ line diff (bounded by `MYERS_MAX_EDIT_DISTANCE`), updating `src/plugin/acp/tool-display.test.ts`.
- **Part 3 (`~/.config/opencode/plugins/orchestrator/`):**
  - **Task 7 (B1 orchestrator catalog):** Add fail-open `antigravity.dashboard` `profileModels` RPC client (`src/health/antigravity-models.ts`) and filter `antigravity-acp/*` routing and rescue candidates per session profile.
  - **Task 8 (B1 orchestrator cold-cache tiers):** Update `utility-scorer.ts` (`isColdVariantSwitch` and `applyPrimaryWorkhorsePolicy`) so `antigravity-acp/*` effort-tier switches count as cold-cache switches on Turn 1.

**Parallelism:** Part 1 (Task 1), Part 2 (Tasks 2-6 sequentially within `opencode-antigravity-acp`), and Task 8 (pure `utility-scorer.ts` in `orchestrator`) have disjoint write sets and can run in parallel waves once approved. Task 7 depends on the `profileModels` RPC schema finalized in Task 3.

---

## Part 1: `opencode` Fork (`feat/acp-batch-b-provider-ui-model-filter` from `dev`)

### Task 1: Provider-Neutral `filterModel` and `ui.model.set` in Fork TUI

**Files:**
- Modify: `packages/plugin/src/tui/context.ts`
- Modify: `packages/tui/src/plugin/provider-ui.ts`
- Modify: `packages/tui/src/plugin/api.tsx`
- Modify: `packages/tui/src/component/dialog-model.tsx`
- Modify: `packages/tui/test/provider-ui.test.ts` (or create if absent; verify existing test file path)
- Create/Modify: `packages/tui/test/dialog-model-provider-filter.test.ts`

**Step 1 (RED):** Write unit tests for:
1. `isProviderModelAllowed` returns `true` when no `filterModel` is registered, returns `false` when a matching provider's `filterModel` rejects `{ providerID, modelID, sessionID }`, ignores filters for other providers, and fails open (`true`) if `filterModel` throws.
2. `ui.model.set({ providerID, modelID, variant }, { recent })` validates model availability via `host.local.model.available`, sets model and valid variant, and returns `false` for unavailable models without calling `set`.

**Step 2 (GREEN):**
1. Add optional `filterModel` to `ExperimentalProviderUiRegistration` and optional `set` to `UI["model"]` in `packages/plugin/src/tui/context.ts`.
2. Export `isProviderModelAllowed` from `packages/tui/src/plugin/provider-ui.ts`.
3. Implement `ui.model.set` in `packages/tui/src/plugin/api.tsx`.
4. In `packages/tui/src/component/dialog-model.tsx`, read `sessionID` from `useRoute()` and filter `models()` through `isProviderModelAllowed` before constructing `modelOptions`, `Favorites`, and `Recent`.

**Step 3 (Verify):**
- `test-gate bun test test/provider-ui.test.ts test/dialog-model-provider-filter.test.ts` (in `packages/tui`)
- `"$HOME/.scripts/lowprio" -- bun --filter @opencode/plugin --filter @opencode/tui typecheck`
- Verify zero `antigravity-acp` strings in `git diff`.

**Commit message:** `feat(tui): add providerUi filterModel hook and ui.model.set API`

---

## Part 2: `opencode-antigravity-acp` (`feat/acp-batch-b-catalog-shell-subagent`)

### Task 2: `ProfileModelCatalogService`, Passive Runtime Observation, and Fallback Selector

**Files:**
- Create: `src/plugin/profiles/model-catalog.ts`
- Create: `src/plugin/profiles/model-catalog.test.ts`
- Modify: `src/plugin/acp/runtime.ts` (optional `onAvailableModels` callback invoked when `session/new`, `session/load`, or `session/fork` returns non-empty `availableModels`)
- Modify: `src/plugin/acp/runtime.test.ts`
- Modify: `src/plugin/profiles/runtime-manager.ts` (forward `onAvailableModels(profileID, models)` to each profile stack)
- Modify: `src/plugin/profiles/runtime-manager.test.ts`

**Step 1 (RED):** Write unit tests in `model-catalog.test.ts` covering:
1. `parseAgyModelsOutput` parses real `agy models` stdout (`Fetching available models...` + 8-model free-tier and 23-model pro outputs), strips blank/status lines, deduplicates by `modelId`.
2. `ProfileModelCatalogService.get` caches for 5 minutes (injected clock), deduplicates concurrent in-flight calls, runs `agy models` under `buildProfileEnvironment`, returns `{ ok: false }` cleanly on non-zero exit / unparseable stdout / profile lookup error, respects `force: true`, and clears on `invalidate(profileID)`.
3. `observe(profileID, models)` warms the cache without spawning a subprocess; ignores empty arrays.
4. `pickCompatibleFallbackModel`:
   - compatible model + variant returns `{ compatible: true }`;
   - unsupported paid model (`gemini-4-neon#high`, `claude-sonnet-5-5#medium`) on free-tier (`gemini-helium`, `gemini-4-hydrogen`) selects `gemini-helium` with closest variant (`high` / `medium`);
   - supported model with missing variant clamps to nearest available tier in `TIER_ORDER`;
   - tierless model (`gemini-pro-orchestrator`) on free-tier falls back to `gemini-helium#high` (or first available);
   - empty catalog returns `{ compatible: false, fallback: undefined }`.
5. `runtime.test.ts` + `runtime-manager.test.ts`: `onAvailableModels` fires with `(profileID, models)` when `session/new` or `session/load` returns `availableModels`.

**Step 2 (GREEN):** Implement `src/plugin/profiles/model-catalog.ts` and wire `onAvailableModels` in `runtime.ts` and `runtime-manager.ts`.

**Step 3 (Verify):**
- `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/profiles/model-catalog.test.ts src/plugin/profiles/runtime-manager.test.ts src/plugin/acp/runtime.test.ts`
- `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --fast`

**Commit message:** `feat(profiles): add cached per-profile ACP model catalog service and fallback selector`

---

### Task 3: `profileModels` RPC, TUI `filterModel`, and Auto-Fallback Switch on Incompatible Profile

**Files:**
- Modify: `src/plugin/dashboard-rpc.ts`
- Modify: `src/plugin/dashboard-rpc.test.ts`
- Modify: `src/v2.ts`
- Modify: `src/v2.test.ts`
- Modify: `src/tui.ts`
- Modify: `src/tui/panels.ts`
- Modify: `src/tui.test.ts`

**Step 1 (RED):** Add unit tests for:
1. `dashboard-rpc.test.ts`: `profileModels` resolves explicit `profileID`, `sessionID`, or default profile; returns `{ ok: true, available: true, models, wireModelIds }` when cached/fetched and `{ ok: false, available: false }` on failure; invalidates `modelCatalog` on `profileLoginComplete`, `profileDelete`, `profileRename`, and `profileRetryAfterReview`.
2. `tui.test.ts`:
   - `providerUi.register` supplies `filterModel` that hides `gemini-4-neon`/`claude-sonnet-5-5` when active/pending profile reports only `gemini-helium` and `gemini-4-hydrogen`, while failing open (`true`) when `available === false` or before catalog loads.
   - Switching to an incompatible profile (`free-tier` while on `antigravity-acp/gemini-4-neon#high`) calls `ui.model.set({ providerID: "antigravity-acp", modelID: "gemini-helium", variant: "high" }, { recent: true })` and emits the explanatory info toast; switching to a compatible profile does not touch the model; stock host lacking `ui.model.set` emits a warning toast without throwing.

**Step 2 (GREEN):**
1. Add `profileModels` RPC method, `modelCatalog` service dependency, and invalidation calls in `dashboard-rpc.ts`, and instantiate/wire `ProfileModelCatalogService` in `v2.ts` (including `onAvailableModels` on `ProfileRuntimeManager`).
2. Wire reactive per-profile allowed model sets and `filterModel` into `src/tui.ts`.
3. Wire automatic fallback check, `ui.model.set` (feature-detected), and toast feedback in `selectProfileForTarget` in `src/tui/panels.ts` (for both session switch and Home pending profile).

**Step 3 (Verify):**
- `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/dashboard-rpc.test.ts src/v2.test.ts src/tui.test.ts src/tui/panels.test.ts`
- `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --fast`

**Commit message:** `feat(tui): filter /models per profile and auto-fallback on incompatible profile switch`

---

### Task 4: Move `shell` from `HARD_DENYLIST` to `CODING_PRESET` and Add Shell Guard Config Keys

**Files:**
- Modify: `src/plugin/expose/allowlist.ts`
- Modify: `src/plugin/expose/allowlist.test.ts`
- Modify: `src/plugin/expose/bridge.test.ts`
- Modify: `src/plugin/expose/host-server.test.ts`
- Modify: `src/plugin/expose/invariants.test.ts`
- Modify: `src/plugin/config/schema.ts`
- Modify: `src/plugin/config/schema.test.ts`
- Modify: `src/plugin/config/registry.ts`
- Modify: `src/plugin/config/registry.test.ts`
- Modify: `docs/SETTINGS.md`
- Modify: `assets/antigravity.schema.json`
- Modify: `docs/architecture/tool-display-and-bridge.md`

**Step 1 (RED):** Update/add tests asserting:
1. `"shell"` is NOT in `HARD_DENYLIST` and IS included in `ALLOWLIST_PRESETS["preset:coding"]` and `ALLOWLIST_PRESETS["preset:v1"]`.
2. Remaining 11 core tools (`read`, `write`, `edit`, `patch`, `grep`, `glob`, `question`, `todowrite`, `execute`, `file_diff`, `cancel`) remain non-overridably blocked.
3. Auxiliary sessions still reject bridged `shell` calls with `403 auxiliary_session` and `AUX_PERMISSIONS_DENY` still blocks `mcp(*)` and `command(*)`.
4. `acp_native_shell_guard` (default `true`, boolean) and `acp_native_shell_allowlist` (default `[]`, `string[]`) parse and validate in `registry.ts` / `schema.ts`.

**Step 2 (GREEN):**
1. Update `HARD_DENYLIST` and `CODING_PRESET` in `src/plugin/expose/allowlist.ts`.
2. Add `acp_native_shell_guard` and `acp_native_shell_allowlist` to `schema.ts` and `registry.ts`, and update `acp_tool_expose_allowlist` description.
3. Update `docs/SETTINGS.md`, `assets/antigravity.schema.json`, and `docs/architecture/tool-display-and-bridge.md` for full doc-contract parity.

**Step 3 (Verify):**
- `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/expose/ src/plugin/config/`
- `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --fast` (verifies `settings-registry` and `tool-exposure` block gates)

**Commit message:** `feat(expose): move shell into preset:coding and add acp_native_shell_guard settings`

---

### Task 5: Extend `policy-enforcer`, Dynamic Overlay, and `v2.ts` / `runtime-manager.ts` for Mode A `shell` Guard

**Files:**
- Modify: `src/plugin/policy-enforcer/contract.ts`
- Modify: `src/plugin/policy-enforcer/contract.test.ts`
- Modify: `src/plugin/policy-enforcer/state.ts`
- Modify: `src/plugin/policy-enforcer/state.test.ts`
- Modify: `src/plugin/policy-enforcer/controller.ts`
- Modify: `src/plugin/policy-enforcer/controller.test.ts`
- Modify: `src/plugin/policy-enforcer/agy-policy-enforcer.test.ts`
- Modify: `src/plugin/acp/agy-overlay.ts`
- Modify: `src/plugin/acp/prompt-policy.test.ts` (or dedicated overlay test file if present)
- Modify: `src/plugin/profiles/runtime-manager.ts`
- Modify: `src/plugin/profiles/runtime-manager.test.ts`
- Modify: `src/v2.ts`
- Modify: `src/v2.test.ts`
- Modify: `docs/ACP-AGENTS-OVERLAY.md`
- Modify: `docs/architecture/profiles-and-rpc.md`

**Step 1 (RED):** Add unit tests covering:
1. `contract.test.ts`: `arePolicyEnforcerState` accepts both pre-Batch-B `v: 1` state (without `shellBridged`/`shellGuardEnabled`/`allowNativeRunCommand`) and extended state, and rejects non-boolean values; `evaluatePreToolUse` denies `run_command` when `shellGuardEnabled && shellBridged`, returns exact remediation naming `call_mcp_tool(ServerName="opencode-tools", ToolName="shell", ...)`, session id, `acp_native_shell_allowlist`, and `acp_native_shell_guard`; passes through when `shellGuardEnabled` is `false`, `shellBridged` is `false`, or `allowNativeRunCommand === true`.
2. `controller.test.ts`: `setShellBridged` rewrites registered roots; `recordConversationMapping` sets `allowNativeRunCommand` only for sessions in `shellAllowlist` (no inheritance).
3. `agy-policy-enforcer.test.ts`: executable `main()` denies `run_command` in Mode A shell bridge and allows it when allowlisted or when state is missing/corrupt (fail-open).
4. Overlay tests: `buildAgyOverlay({ bridgeActive: true, subagentBridged: true, shellBridged: true })` directs shell execution through `opencode-tools` `shell` while remaining well under 1,200 tokens; `AGY_OVERLAY_TEXT` (Mode B) stays unchanged.
5. `v2.test.ts` & `runtime-manager.test.ts`: `refreshExposedTools` tracks `nativeShellBridged = seen.has("shell")`, calls `manager.setNativeShellBridged(...)`, and passes `shellBridged` into `buildAgyOverlay`.

**Step 2 (GREEN):** Implement the `policy-enforcer`, `agy-overlay.ts`, `runtime-manager.ts`, and `v2.ts` changes and synchronize `docs/ACP-AGENTS-OVERLAY.md` and `docs/architecture/profiles-and-rpc.md`.

**Step 3 (Verify):**
- `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/policy-enforcer/ src/plugin/acp/prompt-policy.test.ts src/plugin/profiles/runtime-manager.test.ts src/v2.test.ts`
- `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --fast`

**Commit message:** `feat(acp): enforce Mode A bridged shell guard in policy-enforcer and overlay`

---

### Task 6: Shadow Subagent `fs.watch` Lifecycle and Parent Turn Finalization

**Files:**
- Modify: `src/plugin/acp/ports.ts`
- Modify: `src/plugin/acp/host/opencode-shadow-subagent.ts`
- Modify: `src/plugin/acp/host/opencode-shadow-subagent.test.ts`
- Modify: `src/plugin/acp/transport.ts`
- Modify: `src/plugin/acp/transport.test.ts`
- Modify: `src/v2.ts`
- Modify: `src/v2.test.ts`

**Step 1 (RED):** Add unit tests in `opencode-shadow-subagent.test.ts` and `transport.test.ts` covering:
1. When `invoke_subagent` completes (`status: "completed"`) and `eventsPathFor` resolves a path, shadow session remains in `state: "running"` (NOT `"completed"`).
2. When `post` event arrives in `events.jsonl` (created after watch starts), shadow metadata attaches `childID` while staying `state: "running"`.
3. When `send_message` report arrives via `fs.watch` (tested even beyond a short mock interval without a 90 s cap), report is posted to the shadow session only (never parent), metadata flips to `state: "completed"`, and the watcher is closed.
4. When `invoke_subagent` itself fails/cancels (`status: "failed"` / `"cancelled"`), shadow metadata immediately flips to `"failed"` / `"cancelled"` with no watcher created.
5. When `eventsPathFor` returns `undefined` (no reporter hook), shadow session degrades cleanly and immediately flips to `"completed"`.
6. When `onParentTurnEnd({ openCodeSessionID, outcome: "cancelled" })` fires while a child is still running without a report, shadow metadata flips to `"cancelled"` and the watcher closes.
7. When `onParentTurnEnd({ openCodeSessionID, outcome: "completed" })` fires without a child report after the final drain scan, shadow metadata flips to `"completed"` and the watcher closes (never stuck in `"running"`).
8. `dispose()` closes all watchers cleanly without throwing.
9. `transport.test.ts`: calls `subagentSessions.onParentTurnEnd` once with `"completed"`, `"cancelled"`, or `"failed"` when primary turns settle, and never calls it for compaction turns.

**Step 2 (GREEN):**
1. Add optional `onParentTurnEnd` and `dispose` to `SubagentSessionBridge` in `src/plugin/acp/ports.ts`.
2. Rewrite `opencode-shadow-subagent.ts` to keep `state: "running"` while watching `dirname(eventsPath)` via `node:fs` `watch` (with initial scan-after-watch, `unref()` fallback timer on watch error, `onParentTurnEnd` final drain + close, and `dispose()`).
3. Wire `onParentTurnEnd` in `transport.ts` (for primary non-compaction turns) and `dispose()` + `session.deleted`/`session.archived` cleanup in `v2.ts`.

**Step 3 (Verify):**
- `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/acp/host/opencode-shadow-subagent.test.ts src/plugin/acp/transport.test.ts src/v2.test.ts`
- `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --no-cache`
- `codegraph sync .`

**Commit message:** `fix(acp): keep shadow subagent sessions running via fs.watch until report or turn end`

---

### Task 9: Replace Large-File DP Diff Fallback with Prefix/Suffix Trimming + Myers $O(ND)$ Diff

**Files:**
- Modify: `src/plugin/acp/tool-display.ts`
- Modify: `src/plugin/acp/tool-display.test.ts`

**Step 1 (RED):** Update/add unit tests in `src/plugin/acp/tool-display.test.ts`:
1. Replace the old `"falls back to the whole-file single hunk above the line bound"` expectation with minimal `-U3` hunk assertions for a 1-line edit inside a 2,100-line file (`additions: 1`, `deletions: 1`, context-bounded hunk header).
2. Add a test for two distant edits (e.g., line 10 and line 4,990) in a 5,000-line file producing two separate minimal `-U3` hunks with accurate line numbers (`additions: 2`, `deletions: 2`).
3. Add a test for shifted identical lines (inserting a block near the top of a 2,500-line file) verifying unchanged shifted lines are emitted as context/omitted rather than rewritten.
4. Add a test for a massive rewrite exceeding `MYERS_MAX_EDIT_DISTANCE` verifying it still falls back safely to a bounded whole-file single hunk without crashing or excessive memory.
5. Keep existing tests for identical texts (including > 2,000 lines returning `undefined`), pure add, pure delete, and nearby `-U3` hunk merging.

**Step 2 (GREEN):**
1. Implement prefix/suffix trimming + bounded Myers $O(ND)$ forward search and backtrack inside `src/plugin/acp/tool-display.ts` (zero new dependencies).
2. Remove the unconditional `MINIMAL_DIFF_MAX_LINES = 2000` whole-file fallback; fall back only when Myers exceeds `MYERS_MAX_EDIT_DISTANCE`.
3. Update the `buildDiffMetadata` doc comment to match.

**Step 3 (Verify):**
- `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/acp/tool-display.test.ts`
- `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --fast`

**Commit message:** `fix(acp): use Myers O(ND) diff with prefix/suffix trimming for large files`

---

## Part 3: `~/.config/opencode` (`plugins/orchestrator/`, via per-session worktree)

### Task 7: Per-Profile ACP Model Catalog Filtering in `orchestrator`

**Files:**
- Create: `plugins/orchestrator/src/health/antigravity-models.ts`
- Create: `plugins/orchestrator/tests/antigravity-models.test.ts`
- Modify: `plugins/orchestrator/src/routing/router.ts`
- Modify: `plugins/orchestrator/index.ts`
- Modify: `plugins/orchestrator/tests/router.test.ts` (verify exact existing test file name before editing)

**Step 1 (RED):** Add unit tests covering:
1. `AntigravityModelCatalogClient` calls `antigravity.dashboard` `profileModels({ sessionID })`, converts family IDs (`["gemini-helium", "gemini-4-hydrogen"]`) into `ReadonlySet<string>` of `"antigravity-acp/<id>"`, caches for 30 s, invalidates on demand, and fails open (`undefined`) on RPC absence, timeout, error, or `available: false`.
2. `Router.route(...)` with `allowedAcpModels = new Set(["antigravity-acp/gemini-helium", "antigravity-acp/gemini-4-hydrogen"])` never selects `gemini-4-neon`, `gemini-4-carbon`, `claude-sonnet-5-5`, or `claude-opus-5-5`, and records `"not supported by active antigravity profile"` for dropped capable models.
3. Rescue helper skips disallowed ACP models when `allowedAcpModels` restricts the active profile to free-tier models.

**Step 2 (GREEN):** Implement `src/health/antigravity-models.ts`, wire optional `allowedAcpModels` into `Router` (`src/routing/router.ts`), and query/pass it in `plugins/orchestrator/index.ts` (both routing and `rescueVirtualAutoIfNeeded`).

**Step 3 (Verify):**
- `test-gate bun test` and `bun run typecheck` inside worktree `plugins/orchestrator/`

**Commit message:** `feat(orchestrator): filter antigravity-acp candidates by active profile model catalog`

---

### Task 8: Treat `antigravity-acp` Effort-Tier Switches as Cold Cache in `utility-scorer.ts`

**Files:**
- Modify: `plugins/orchestrator/src/routing/utility-scorer.ts`
- Modify: `plugins/orchestrator/tests/utility-scorer.test.ts` (verify exact existing test file name before editing)

**Step 1 (RED):** Add unit tests covering:
1. `isColdVariantSwitch("antigravity-acp/gemini-4-neon#medium", "antigravity-acp/gemini-4-neon#high")` returns `true`; identical model+variant returns `false`; non-ACP same-base variant switch returns `false`; different base models return `false`.
2. `scoreCandidatesByUtility` on large context (`>= MIN_COMPACTION_CONTEXT_TOKENS`, warm cache) switching `antigravity-acp/gemini-4-neon#medium` -> `antigravity-acp/gemini-4-neon#high` charges full uncached input cost, applies switch latency penalty, and evaluates compaction-before-switch savings (`recommendCompaction` eligible).
3. `applyPrimaryWorkhorsePolicy` with `currentModel = "antigravity-acp/gemini-4-neon#medium"` and `stickyWarmth = 1.0` keeps `"antigravity-acp/gemini-4-neon#medium"` in contention (warm stay) while withdrawing `"antigravity-acp/gemini-4-neon#high"` when `antigravity-acp/gemini-helium` is available.

**Step 2 (GREEN):** Implement `isColdVariantSwitch`, update compaction-before-switch condition, and tighten `applyPrimaryWorkhorsePolicy` in `plugins/orchestrator/src/routing/utility-scorer.ts`.

**Step 3 (Verify):**
- `test-gate bun test` and `bun run typecheck` inside worktree `plugins/orchestrator/`
- `codegraph sync ~/.config/opencode` (after landing worktree)

**Commit message:** `fix(orchestrator): treat antigravity-acp effort-tier switches as cold-cache turns`

---

## Part 4: Cross-Repo Final Verification and Review Gate

1. **Per-task & whole-branch two-axis `code-review` (Standards + Spec)** before committing/opening PRs in each repository.
2. **`opencode` fork:** `"$HOME/.scripts/lowprio" -- bun run check` passes across all workspace packages; zero `antigravity-acp` strings in diff.
3. **`opencode-antigravity-acp`:** `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --no-cache` passes all gates (`npm test`, `typecheck`, `typecheck:scripts`, `knip`, source hygiene, doc drift + `settings-registry`/`tool-exposure`/`agy-overlay` parity) and `codegraph sync .`.
4. **`~/.config/opencode`:** `test-gate bun test` + `bun run typecheck` in `plugins/orchestrator/`, land per-session worktree to `main`, and run `session_files_status`.
5. **Owner-driven live E2E (recorded `NOT PERFORMED` until user runs rebuild + restart):** rebuild fork binary, run `npm run build` in `opencode-antigravity-acp`, perform full `opencode serve` restart, and validate live scenarios B1, B2, and B3 from Spec Section 6.2.


