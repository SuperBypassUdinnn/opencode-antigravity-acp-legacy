# ACP Batch A: Shared Conversations, Deterministic Session Continuity, and Profile Rename Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate unintended `replayFresh` context drops across profile switches, cold starts, and normal forward turns by introducing a plugin-managed shared `conversations/` directory with a shared primary session store, hardening cold-start `loadSession` and forward-turn planning, enabling cross-model in-place compaction, renaming the built-in profile from `"default"` to `"system"`, decoupling new managed profile directories with stable UUIDs, and adding full `profileRename` support across service, RPC, and TUI.

**Architecture:** Implemented entirely inside `opencode-antigravity-acp` on branch `feat/acp-batch-a-shared-conversations-and-profiles` (from `main`). Workstream A1 adds `sharedConversationsDir` + idempotent symlink migration (`src/plugin/profiles/shared-conversations.ts`), a shared primary session store namespace (`acp/session/shared/`) with transparent per-profile read-through migration, and cross-profile continuity in `ProfileRequestRouter`. Workstream A2 hardens `AcpSessionMap.planTurn` (user-spine forward preservation + untrimmed chunked replay) and `AcpRuntime` (cold-start `loadSession` 1x retry + fail-explicit on transient errors + cross-model in-place compaction). Workstream A3 adds `builtin_profile_name` (default `"system"`), legacy `"default"` read aliasing, UUID-based managed home creation, and `profileRename` across store/health/service/RPC/TUI.

**Tech Stack:** TypeScript (`strict`, `verbatimModuleSyntax`, extensionless relative imports, no semicolons, double quotes), Vitest 3, Zod v4, Node ESM.

**Spec:** `docs/superpowers/specs/2026-12-30-acp-batch-a-shared-conversations-and-profiles-design.md`

## Global Constraints

- Unset `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` (`env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE`) when running Vitest and `python3 scripts/verify_pipeline.py` so the host profile environment does not perturb tests asserting default-home child env behavior.
- Standalone `agy` CLI state (`~/.gemini/antigravity-cli/conversations/`) and explicit user overrides (`acp_mcp_scope: "inherit"`, explicit non-empty `acp_gemini_dir`) must NEVER be symlinked or mutated.
- Zero OAuth tokens, refresh tokens, or account emails in logs, diagnostics, config files, or persisted storage.
- Source hygiene rules: no `as any`, `@ts-ignore`, `@ts-expect-error`, empty `catch {}`, or `console.log(` in `src/`; `import type` for type-only imports; named exports only in `src/` (except `src/tui.ts` default export).
- Do not run `npm run build` automatically unless requested; run full `python3 scripts/verify_pipeline.py` and two-axis `code-review` before committing.

## Review Focus

1. **Legacy profile conversation migration safety:** Moving existing `.db` / `-wal` / `-shm` files from `pro-fadlonudin86` or `free-tier` into `shared/conversations/` must never overwrite an existing destination file (move conflicts to `conversations.conflict-backup`), must handle `EXDEV` cross-device fallback, and must leave foreign symlinks untouched fail-open (pinned in Task 1).
2. **Cold-start transient error vs permanent missing DB:** A transient `loadSession` failure (timeout, SQLite busy, disconnect) must retry once and then reject explicitly WITHOUT calling `store.remove(key)` or resetting the session; only a permanent missing session (`-32002` / absent `.db`) may discard the record and run chunked replay (pinned in Task 4).
3. **True user revert vs forward non-user drift:** `isForwardTurnWithIntactUserSpine` must return `false` whenever any historical `role === "user"` message changed, moved, or shrank, so genuine user edits/reverts never leak stale turns into an old `agy` session (pinned in Task 3).
4. **Legacy `"default"` config/binding/health compatibility:** Existing configs with `default_profile: "default"` and existing storage maps with `"default"` keys must continue resolving to the built-in profile (`"system"` or its renamed alias) without throwing or losing session bindings or benches (pinned in Tasks 5 and 6).
5. **Active-turn safety during `profileRename`:** Renaming a profile while `hasLiveTurn(fromID)` is true must fail closed; renaming an idle profile must dispose its idle stack, update the plugin owner marker without moving disk directories, migrate bindings/benches, invalidate auth/quota caches, and update TUI `pendingProfile` (pinned in Tasks 6 and 7).

---

## Tasks

### Task 1: Shared Conversations Path and Idempotent Symlink Migration

**Files:**
- Modify: `src/plugin/paths.ts`
- Create: `src/plugin/profiles/shared-conversations.ts`
- Test: `src/plugin/paths.test.ts` (if present, else add assertions in new test)
- Test: `src/plugin/profiles/shared-conversations.test.ts`

**Interfaces:**
- Consumes: `resolvePluginPaths` in `src/plugin/paths.ts`.
- Produces:
  - `PluginPaths.sharedConversationsDir = join(stateDir, "shared", "conversations")`.
  - `ensureSharedConversationsLink({ geminiRoot, sharedConversationsDir, onDiagnostic })` returning `{ linked, migratedFiles, conflictFiles, reason? }`.

- [ ] **Step 1: Write failing unit tests in `src/plugin/profiles/shared-conversations.test.ts`**
  Cover:
  - `resolvePluginPaths` exposes `sharedConversationsDir` under `<stateDir>/shared/conversations`.
  - Fresh `geminiRoot` creates `sharedConversationsDir` (`0700`) and symlinks `<geminiRoot>/antigravity-cli/conversations` to it.
  - Second invocation is idempotent (`linked: true`, `reason: "already-linked"`, `migratedFiles: 0`).
  - Existing real `conversations/` directory with `.db`, `-wal`, `-shm` moves files into `sharedConversationsDir`, replaces directory with symlink, and reports `migratedFiles`.
  - Existing destination collision moves conflicting source file to `<geminiRoot>/antigravity-cli/conversations.conflict-backup/<name>` without overwriting destination, increments `conflictFiles`, and completes symlink.
  - Pre-existing symlink pointing to an unrelated directory is left untouched (`linked: false`, `reason: "foreign-symlink"`) with a `"warn"` diagnostic.
- [ ] **Step 2: Run test to verify failure**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/profiles/shared-conversations.test.ts`
  Expected: FAIL (`Cannot find module './shared-conversations'`).
- [ ] **Step 3: Implement `sharedConversationsDir` in `src/plugin/paths.ts` and `ensureSharedConversationsLink` in `src/plugin/profiles/shared-conversations.ts`**
  Handle `EXDEV` via `copyFileSync` + `unlinkSync`; keep all operations defensive and fail-open on unexpected FS errors.
- [ ] **Step 4: Run test to verify pass**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/profiles/shared-conversations.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit**
  Commit message: `feat(profiles): add shared conversations directory and idempotent symlink migration`

### Task 2: Shared Primary Session Store and Cross-Profile Continuity

**Files:**
- Modify: `src/plugin/acp/host/opencode-session-store.ts`
- Modify: `src/plugin/profiles/runtime-manager.ts`
- Modify: `src/plugin/profiles/router.ts`
- Modify: `src/plugin/profiles/health.ts`
- Test: `src/plugin/acp/host/opencode-session-store.test.ts`
- Test: `src/plugin/profiles/runtime-manager.test.ts`
- Test: `src/plugin/profiles/router.test.ts`
- Test: `src/plugin/profiles/health.test.ts`

**Interfaces:**
- Consumes: `ensureSharedConversationsLink` (Task 1), `OpencodeStorage`, `SessionStore`.
- Produces:
  - `SHARED_PRIMARY_NAMESPACE = "shared"` and `createSharedAwareSessionStore({ storage, profileNamespace, sharedPrimary })` in `opencode-session-store.ts` (primary keys stored under `acp/session/shared/` with read-through migration from `acp/session/<profileNamespace>/`; aux keys stay profile-namespaced).
  - `ProfileRuntimeManager.usesSharedConversations(profileA?, profileB?)` and `ProfileRuntimeManager.prepareProfileSwitch(previousProfileID, targetProfileID, sessionID)` (when shared: clears only aux keys on `previous` + forgets in-memory primary mapping on `previous` stack without removing the shared primary store record; when non-shared: clears all 4 keys).
  - `ProfileRequestRouter.selectSessionProfile` returning `{ ok: true, previous?, unchanged?, hadStoredSession?, continuedConversation? }`.

- [ ] **Step 1: Write failing tests across session store, runtime manager, router, and health**
  Cover:
  - `createSharedAwareSessionStore({ sharedPrimary: true })` saves `primary:<id>` under `acp/session/shared/`, saves `aux:<id>:title` under `acp/session/<profile>/`, and transparently migrates a pre-existing `acp/session/<profile>/primary:<id>` record into `acp/session/shared/` on first load.
  - `ProfileRuntimeManager.createStack` calls `ensureSharedConversationsLink` for eligible plugin-managed roots (`managed` built-in and derived named profiles) and skips `isolated`, `inherit`, and explicit `acp_gemini_dir`.
  - `ProfileRequestRouter.selectSessionProfile` under shared conversations: preserves the shared primary record (`continuedConversation: true`), clears aux keys on previous profile, forgets in-memory primary state on previous stack, and succeeds even when `replaySupported: false`.
  - `ProfileRequestRouter.selectSessionProfile` under non-shared scope (`acp_gemini_dir` explicit or `isolated`/`inherit`): retains existing clear-all-4-keys behavior (`continuedConversation: false`) and honors `replaySupported: false`.
  - `ProfileHealthService.retryAfterReview(profileID)` does not remove shared primary records belonging to sessions already rebound to a different healthy profile.
- [ ] **Step 2: Run tests to verify failure**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/acp/host/opencode-session-store.test.ts src/plugin/profiles/runtime-manager.test.ts src/plugin/profiles/router.test.ts src/plugin/profiles/health.test.ts`
  Expected: FAIL on new shared-store / `continuedConversation` assertions.
- [ ] **Step 3: Implement shared-aware store, runtime manager wiring, router continuity, and health scoping**
  Ensure `clearSession(sessionID)` (called on `session.deleted`/`session.archived`) still removes both the shared primary key and profile aux keys.
- [ ] **Step 4: Run tests to verify pass**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/acp/host/opencode-session-store.test.ts src/plugin/profiles/runtime-manager.test.ts src/plugin/profiles/router.test.ts src/plugin/profiles/health.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit**
  Commit message: `feat(profiles): preserve primary agy sessions across profile switches via shared conversations`

### Task 3: Forward-Turn User-Spine Preservation and Untrimmed Chunked Replay in `AcpSessionMap`

**Files:**
- Modify: `src/plugin/acp/session-map.ts`
- Test: `src/plugin/acp/session-map.test.ts`

**Interfaces:**
- Consumes: `MappedSession`, `GeminiContent`, `contentFingerprint`, `legacyContentFingerprint`.
- Produces:
  - Pure helper `isForwardTurnWithIntactUserSpine(storedFingerprints, contents)`.
  - Extended `TurnPlan` delta variant `{ kind: "delta"; promptBlocks: AcpContentBlock[]; sentCount: number; driftResync?: true }`.
  - `replayFresh` returning untrimmed `prefixBlocks: geminiPartsToAcpBlocks(partsOf(prefixContents))` (no 16 KB `boundedPrefixBlocks` cap in `planTurn`).
  - `commitDelta` accepting optional `{ replaceFingerprints?: GeminiContent[] }` so `driftResync` resynchronizes stored fingerprints on commit.

- [ ] **Step 1: Write failing unit tests in `src/plugin/acp/session-map.test.ts`**
  Cover:
  - Forward turn (`contents.length > stored.length`, same `compactionEpoch`) where an earlier `role: "model"` message or serialized tool part changed slightly while all stored `role: "user"` messages at `< stored.length` still match -> returns `kind: "delta"` with `sentCount: stored.length`, `driftResync: true`, and only the new tail in `promptBlocks`.
  - `commitDelta` with `replaceFingerprints: contents` resyncs stored fingerprints so the subsequent turn hits the exact LCP fast path without `driftResync`.
  - True user-message edit at index `< stored.length` (even when `contents.length > stored.length`) -> returns `kind: "replayFresh"` (or `restoreCheckpoint` if a checkpoint matches), never `delta`.
  - Revert / regenerate (`contents.length <= stored.length`) without a matching checkpoint -> returns `kind: "replayFresh"` with full untrimmed `prefixBlocks` (> 16 KB preserved for `planChunkedPrefix`).
  - Revert past compaction (`compactionEpoch` from `msg_cmp_1` to `undefined`) -> returns `kind: "replayFresh"` with untrimmed `prefixBlocks`.
- [ ] **Step 2: Run test to verify failure**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/acp/session-map.test.ts`
  Expected: FAIL on forward-drift `delta` and untrimmed `replayFresh` assertions.
- [ ] **Step 3: Implement user-spine comparison, `driftResync`, and untrimmed `replayFresh` prefix in `src/plugin/acp/session-map.ts`**
  Keep `boundedPrefixBlocks` exported for backward API compatibility.
- [ ] **Step 4: Run test to verify pass**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/acp/session-map.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit**
  Commit message: `feat(acp): preserve forward turns across non-user prefix drift and remove 16 KB replayFresh cap`

### Task 4: Cold-Start `loadSession` Retry / Fail-Explicit and Cross-Model In-Place Compaction in `AcpRuntime`

**Files:**
- Modify: `src/plugin/acp/runtime.ts`
- Test: `src/plugin/acp/runtime.test.ts`

**Interfaces:**
- Consumes: `TurnPlan` (`driftResync`) from Task 3, `AcpConnection.loadSession`, `AcpConnection.setModel`, `AcpRuntimeOptions`.
- Produces:
  - Optional injectable `loadRetryDelayMs?: number` (default `500`) on `AcpRuntimeOptions` for deterministic tests.
  - Cold-start `loadSession` error classifier: notice -> `enrichTurnFailure`; permanent missing (`isSessionNotFoundError(err)` or absent `<geminiRoot>/antigravity-cli/conversations/<id>.db`) -> remove stale record + chunked replay; transient -> retry once then fail explicitly while preserving `store` record.
  - `commitTurn` resyncing fingerprints when `plan.kind === "delta" && plan.driftResync === true`.
  - Cross-model in-place compaction in `tryDispatchInPlaceCompaction` calling `conn.setModel(mapped.agySessionId, input.modelId)` after taking `preSnapshotID`.

- [ ] **Step 1: Write failing unit tests in `src/plugin/acp/runtime.test.ts`**
  Cover:
  - Cold-start `loadSession` fails once with a transient error (e.g. timeout / busy) and succeeds on retry -> reuses same `agySessionId`, never calls `store.remove`, never calls `newSession`.
  - Cold-start `loadSession` fails twice with a transient error -> rejects with explicit preservation error, does NOT call `store.remove`, and next turn still attempts `loadSession` on the preserved `agySessionId`.
  - Cold-start `loadSession` fails with permanent session-not-found (`-32002` / `"session not found"`) -> removes stale record, emits `"warn"` diagnostic, establishes fresh session, and runs chunked replay preserving > 16 KB prefix.
  - Forward turn with `driftResync: true` keeps same `agySessionId` and commits resynced fingerprints to `store`.
  - In-place compaction with `input.modelId !== mapped.modelId` takes `preSnapshotID`, calls `conn.setModel(mapped.agySessionId, input.modelId)`, runs compaction on the warm primary session without falling back to `aux`, and rolls back cleanly to `preSnapshotID` / `mapped.modelId` on failure.
- [ ] **Step 2: Run test to verify failure**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/acp/runtime.test.ts`
  Expected: FAIL on new cold-start retry/fail-explicit and cross-model in-place compaction tests.
- [ ] **Step 3: Implement `loadSession` retry + permanent-missing classification, `driftResync` commit, and cross-model in-place compaction in `src/plugin/acp/runtime.ts`**
  Update any legacy tests in `runtime.test.ts` that previously expected generic `loadSession` errors to wipe the store (distinguish transient error vs `-32002` permanent missing session).
- [ ] **Step 4: Run test to verify pass**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/acp/runtime.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit**
  Commit message: `feat(acp): retry cold-start loadSession fail-explicitly and allow cross-model in-place compaction`

### Task 5: Config Registry `builtin_profile_name` (`"system"`), Legacy `"default"` Aliasing, and Stable UUID Profile Homes

**Files:**
- Modify: `src/plugin/config/registry.ts`
- Modify: `src/plugin/profiles/home.ts`
- Modify: `src/plugin/profiles/store.ts`
- Modify: `src/plugin/profiles/health.ts`
- Test: `src/plugin/config/registry.test.ts` (or `loader.test.ts` / `schema.test.ts`)
- Test: `src/plugin/profiles/home.test.ts`
- Test: `src/plugin/profiles/store.test.ts`
- Test: `src/plugin/profiles/health.test.ts`

**Interfaces:**
- Consumes: `AntigravityConfigSchema`, `SETTINGS`, `prepareNamedProfileHome`, `SessionProfileStore`, `ProfileHealthStore`.
- Produces:
  - Registry key `builtin_profile_name` (user-only, channel `"dashboard"`, applies `"dashboard"`, default `"system"`, validated against `PROFILE_ID_REGEX` and `!== "default"`).
  - `default_profile` default updated from `"default"` to `"system"`.
  - `prepareNamedProfileHome` creating new plugin-owned managed homes under `<paths.profilesDir>/<uuid>/home` with owner marker `{ version: 2, storageId, profileId }` (still accepting existing v1 `{ version: 1, profileId }` markers).
  - `updateOwnerMarkerProfileId(home, oldProfileID, newProfileID)` in `home.ts`.
  - `SessionProfileStore.renameProfileBindings(fromID, toID, extraFromAliases?)` in `store.ts`.
  - `ProfileHealthStore.renameBench(fromID, toID, extraFromAliases?)` in `health.ts`.

- [ ] **Step 1: Write failing unit tests for registry, UUID homes/markers, and store/health rename helpers**
  Cover:
  - `DEFAULT_CONFIG.builtin_profile_name === "system"` and `DEFAULT_CONFIG.default_profile === "system"`; `builtin_profile_name: "default"` rejected by schema.
  - `prepareNamedProfileHome` without `configuredHome` creates `<profilesDir>/<uuid>/home` (directory name is a UUID, not `profileID`), writes v2 owner marker matching `profileID`, passes `inspectProfileOwnership` as `"plugin"`, and `updateOwnerMarkerProfileId` updates `profileId` cleanly for both v1 and v2 markers so `removeProfileHome` still recognizes plugin ownership after rename.
  - `SessionProfileStore.renameProfileBindings("pro-old", "pro-new")` rewrites all bound sessions atomically and returns their IDs; `renameProfileBindings("system", "local-main", ["default"])` also migrates legacy `"default"` bindings.
  - `ProfileHealthStore.renameBench("pro-old", "pro-new")` moves bench record cleanly and deletes the old key; leaves other profiles' benches intact.
- [ ] **Step 2: Run tests to verify failure**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/profiles/home.test.ts src/plugin/profiles/store.test.ts src/plugin/profiles/health.test.ts src/plugin/config/`
  Expected: FAIL on new `builtin_profile_name`, UUID home, and rename helper assertions.
- [ ] **Step 3: Implement registry additions, v2 UUID home/marker support, and store/health rename methods**
  Keep legacy `"default"` accepted by `defaultProfileSchema` so pre-Batch-A `antigravity.json` files load with zero validation errors.
- [ ] **Step 4: Run tests to verify pass**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/profiles/home.test.ts src/plugin/profiles/store.test.ts src/plugin/profiles/health.test.ts src/plugin/config/`
  Expected: PASS.
- [ ] **Step 5: Commit**
  Commit message: `feat(profiles): add builtin_profile_name default system, UUID profile homes, and rename store primitives`

### Task 6: `ProfileService.renameProfile`, Built-In Alias Resolution, and Router Alignment

**Files:**
- Modify: `src/plugin/profiles/service.ts`
- Modify: `src/plugin/profiles/router.ts`
- Modify: `src/plugin/profiles/runtime-manager.ts`
- Modify: `src/v2.ts`
- Test: `src/plugin/profiles/service.test.ts`
- Test: `src/plugin/profiles/router.test.ts`

**Interfaces:**
- Consumes: `builtin_profile_name`, `updateOwnerMarkerProfileId`, `renameProfileBindings`, `renameBench` (Task 5), `ProfileRuntimeManager.disposeProfileStack(profileID)`.
- Produces:
  - `ProfileService.renameProfile({ fromID, toID })` returning `{ profile: ProfileInfo, previousID: string, unchanged: boolean, updatedSessions: string[] }`.
  - Transparent aliasing of legacy `"default"` in `ProfileService` (`list`, `setDefault`, `resolveForSession`, `bindSession`, `renameProfile`, `deleteProfile`) and `ProfileRequestRouter.resolveProfile(undefined)` resolving by `p.builtin === true` instead of hardcoded `"default"`.
  - `ProfileRuntimeManager.disposeProfileStack(profileID)` disposing an idle profile stack without clearing session bindings.

- [ ] **Step 1: Write failing unit tests in `src/plugin/profiles/service.test.ts` and `src/plugin/profiles/router.test.ts`**
  Cover:
  - `ProfileService.list()` returns built-in profile with `id: "system"` by default (or configured `builtin_profile_name`).
  - Legacy config with `default_profile: "default"` marks `"system"` as `currentDefault: true`, and legacy binding `"default"` resolves to `"system"`.
  - `renameProfile({ fromID: "pro-old", toID: "pro" })`: updates config `profiles` key without moving `home`, updates `default_profile` if it matched, updates plugin owner marker, migrates `sessionBindings` + `healthStore`, disposes idle stack, and returns `updatedSessions`.
  - `renameProfile({ fromID: "system", toID: "work-local" })`: updates `builtin_profile_name` (and `default_profile` if it was `"system"` or `"default"`), migrates bindings/benches (including legacy `"default"`), and keeps `builtin: true`.
  - `renameProfile` rejects `"default"` as `toID`, rejects duplicate target IDs, rejects invalid regex IDs, returns `unchanged: true` for same ID, and rejects while `hasLiveTurn(fromID)` is true.
  - `ProfileRequestRouter.resolveProfile(undefined)` resolves the built-in profile even after renaming `"system"` to `"work-local"`.
- [ ] **Step 2: Run tests to verify failure**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/profiles/service.test.ts src/plugin/profiles/router.test.ts`
  Expected: FAIL on `"system"` default and `renameProfile` assertions.
- [ ] **Step 3: Implement `ProfileService` built-in alias + `renameProfile`, `ProfileRuntimeManager.disposeProfileStack`, `ProfileRequestRouter` built-in lookup, and wire `healthStore` + `disposeProfileStack` into `ProfileServiceDeps` in `src/v2.ts`**
  Check and update any existing tests that asserted the literal `"default"` built-in profile ID where they now receive `"system"`, while adding explicit legacy-`"default"` migration tests.
- [ ] **Step 4: Run tests to verify pass**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/profiles/service.test.ts src/plugin/profiles/router.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit**
  Commit message: `feat(profiles): rename built-in profile to system and implement ProfileService.renameProfile`

### Task 7: Dashboard RPC `profileRename`, TUI Rename Flow, Shared-Continuity Toast, and Docs Parity

**Files:**
- Modify: `src/plugin/dashboard-rpc.ts`
- Modify: `src/tui/panels.ts`
- Modify: `docs/SETTINGS.md`
- Modify: `docs/ARCHITECTURE.md`
- Modify: `assets/antigravity.schema.json` (if tracked — verify via `git ls-files`)
- Test: `src/plugin/dashboard-rpc.test.ts`
- Test: `src/tui.test.ts`
- Test: `src/release-invariants.test.ts` (update only if any assertion hardcodes built-in `"default"`)

**Interfaces:**
- Consumes: `ProfileService.renameProfile` (Task 6), `ProfileSelectResult.continuedConversation` (Task 2).
- Produces:
  - `AntigravityDashboardRpc.methods.profileRename` (invalidates `auth` and `quota` caches for `fromID`).
  - `AntigravityDashboardRpc.methods.profileSelect` output schema including `continuedConversation?: boolean`.
  - TUI `showProfiles` action `"Rename"` (for both built-in and named profiles), clean `(built-in)` label formatting, `pendingProfile` update on rename, and `continuedConversation` toast in `selectProfileForTarget`.
  - Synchronized `docs/SETTINGS.md` and `docs/ARCHITECTURE.md` passing documentation drift + settings-registry parity checks.

- [ ] **Step 1: Write failing tests in `src/plugin/dashboard-rpc.test.ts` and `src/tui.test.ts`**
  Cover:
  - `rpc.profileRename` invokes `profiles.renameProfile`, invalidates `auth` and `quota` caches for `fromID`, and returns `{ ok: true, profile, previousID, unchanged, updatedSessions }`.
  - `rpc.profileSelect` passes through `continuedConversation: true`.
  - TUI `showProfiles` exposes `"Rename"` for both built-in (`system`) and named profiles, updates `pendingProfile` when renaming the queued pending profile, triggers `onStateChanged`, and shows success/unchanged/error feedback.
  - TUI `selectProfileForTarget` displays the shared-session continuity toast when `continuedConversation === true` and retains the fresh-session replay toast when `continuedConversation !== true`.
  - Built-in profile displays `system (built-in) - default` (never `default (builtin) - default`).
- [ ] **Step 2: Run tests to verify failure**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/dashboard-rpc.test.ts src/tui.test.ts`
  Expected: FAIL on `profileRename` and `continuedConversation` assertions.
- [ ] **Step 3: Implement RPC `profileRename`, TUI Rename action + toast + labels, and update `docs/SETTINGS.md` & `docs/ARCHITECTURE.md`**
  Verify whether `assets/antigravity.schema.json` is tracked and regenerate/update it if present.
- [ ] **Step 4: Run targeted tests and full verification pipeline**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/dashboard-rpc.test.ts src/tui.test.ts`
  Then run full pipeline: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE lowprio -- python3 scripts/verify_pipeline.py`
  Expected: ALL checks PASS (typecheck `src/` + `script/`, source hygiene, knip, doc drift + settings-registry parity, full Vitest suite).
- [ ] **Step 5: Run two-axis `code-review` (Standards + Spec) on the whole branch, resolve any blocking findings, then commit**
  Commit message: `feat(tui): add profileRename RPC and UI flow with shared-continuity feedback`


