# ACP Batch A: Shared Conversations, Deterministic Session Continuity, and Profile Rename Design

- **Date:** 2026-12-30
- **Status:** approved
- **Repository:** `opencode-antigravity-acp`
- **Branch (planned):** `feat/acp-batch-a-shared-conversations-and-profiles` (from `main`)
- **Follow-up Batches:** Batch B (per-profile model catalog filtering, orchestrator cache-tier update, bridged `shell` Mode A, shadow subagent lifecycle) and Batch C (footer quota + toggles, Quota spacing, Settings prompt layout, Status/Doctor home path removal)

## 1. Problem Statement and Empirical Basis

Live usage and empirical probes against `agy 1.6.4` on 2026-12-30 exposed three tightly coupled sources of context-usage fluctuation and profile-management friction:

1. **Profile switches force fresh `agy` sessions and discard `agy`-internal tool history.**
   - Previously, each profile maintained an isolated `<profile.home>/.gemini/antigravity-cli/conversations/` directory and a profile-namespaced session store (`acp/session/<profileID>/primary:<sessionID>`). Switching profiles wiped those records and forced a fresh `agy` session.
   - **Empirical probe (Uji 3, `agy 1.6.4`):** Inspecting a conversation SQLite file created by a Pro profile (`pro-fadlonudin86`) confirmed zero email addresses, OAuth tokens, or account identifiers inside the DB (`trajectory_meta`, `steps`, `gen_metadata`, `executor_metadata`, `trajectory_metadata_blob`). Loading that exact `.db` file via `session/load` under a separate Free-tier profile (`free-tier`) succeeded (`loadErr: null`), automatically adapted `currentModelId` to an eligible model (`gemini-helium-high`), preserved 100% recall of prior turns (`CANARY_ALPHA` / `CANARY_BETA`), and continued `usage_update.used` monotonically (`26,101 -> 26,140`) without `replayFresh`.
2. **Cold starts and minor history drift can silently drop active `agy` sessions into 16 KB `replayFresh`.**
   - `AcpRuntime.establishAndDispatch` currently treats any non-notice `conn.loadSession` error as a trigger to delete the persisted mapping (`store.remove(key)`), create a fresh `session/new`, and run bounded replay. Transient timeouts or SQLite lock hiccups therefore silently destroy hundreds of thousands of tokens of conversation context and cause erratic `context used` drops.
   - `AcpSessionMap.planTurn` requires exact byte-for-byte fingerprint equality from index `0` to `stored.length - 1`. Minor non-user prefix drift on a forward turn (`contents.length > stored.length`, same `compactionEpoch`) triggers `replayFresh` with `boundedPrefixBlocks()` (effective 16 KB cap), even though no revert or compaction occurred.
   - In-place compaction rejects `input.modelId !== mapped.modelId`, unnecessarily falling back to isolated `aux` compaction when the compaction model differs from the last primary turn's model.
3. **Built-in profile naming and lack of profile rename.**
   - The built-in profile is hardcoded to ID `"default"`, producing confusing labels (`default (builtin) - default`) whenever another profile is set as `default_profile` or when `"default"` itself is the default.
   - Named profiles derive their managed directory from `<paths.profilesDir>/<profileID>/home`, coupling display names to filesystem paths and leaving no rename capability.

## 2. Goals and Non-Goals

### Goals

1. **Shared `conversations/` with thin per-profile token roots:** All plugin-managed profile stacks share one canonical OpenCode-scoped conversations directory (`~/.local/state/opencode-antigravity-acp/shared/conversations/`), keeping standalone `agy` CLI sessions (`~/.gemini/antigravity-cli/conversations/`) completely separate while preserving per-profile OAuth token, `conversation_summaries.db`, and `aux/` isolation for safe parallel multi-profile turns.
2. **Seamless cross-profile session continuity:** Switching a session's profile preserves its `agySessionID` and fingerprints in a shared primary session store so the target profile resumes the exact same `agy` conversation via `session/load` with zero `replayFresh`.
3. **Deterministic session continuity (no silent `replayFresh`):**
   - Cold-start `loadSession` retries once on transient failure and fails explicitly without deleting the persisted mapping.
   - Permanent session-not-found recovery and revert-without-checkpoint use chunked prefix replay (`planChunkedPrefix`, up to `6 x 120 KB`), never 16 KB `boundedPrefixBlocks`.
   - Forward turns with intact user-message spines stay on `delta` for the same `agySessionID`.
   - In-place compaction supports model switching via `setModel` on the warm primary session behind its reverse-fork snapshot.
4. **Built-in `"system"` profile and full `profileRename` support:** Rename the built-in profile default from `"default"` to `"system"` with transparent backward compatibility for legacy `"default"` config/bindings/health, decouple new managed profile directories via stable UUIDs, and add `profileRename` across service, RPC, and TUI for both built-in and named profiles.

### Non-Goals

- Per-profile model catalog filtering, `orchestrator` updates, bridged `shell` Mode A, and shadow subagent lifecycle fixes (deferred to Batch B).
- Footer quota display, footer visibility toggles, Quota tab spacing, Settings prompt layout, and Status/Doctor home path removal (deferred to Batch C).
- Touching or migrating standalone `agy` CLI conversations in `~/.gemini/antigravity-cli/conversations/`.

## 3. Workstream A1: Shared `conversations/` and Cross-Profile Session Continuity

### 3.1 Canonical Shared Directory and Path Layout

Extend `PluginPaths` in `src/plugin/paths.ts` with:

```ts
export interface PluginPaths {
  // existing fields...
  sharedConversationsDir: string // join(stateDir, "shared", "conversations")
}
```

- Physical location: `$XDG_STATE_HOME/opencode-antigravity-acp/shared/conversations` (default `~/.local/state/opencode-antigravity-acp/shared/conversations`), mode `0700`.
- Standalone `agy` CLI state under `~/.gemini/antigravity-cli/conversations/` is never read, modified, or symlinked.

### 3.2 Participation Boundary and Symlink Migration

Create `src/plugin/profiles/shared-conversations.ts` exporting `ensureSharedConversationsLink`:

```ts
export interface SharedConversationsResult {
  linked: boolean
  migratedFiles: number
  conflictFiles: number
  reason?: "already-linked" | "foreign-symlink" | "error"
}

export function ensureSharedConversationsLink(input: {
  geminiRoot: string
  sharedConversationsDir: string
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
}): SharedConversationsResult
```

**Eligibility rule (`ProfileRuntimeManager.createStack`):**
- **Eligible (plugin-managed roots):**
  1. Built-in profile when `acp_mcp_scope === "managed"` (gemini root is `managedGeminiDir()`, i.e. `~/.local/share/opencode/antigravity-acp/gemini`).
  2. Named profiles when `acp_gemini_dir` is empty (gemini root is `<profile.home>/.gemini`).
- **Ineligible (never mutated):**
  - `acp_mcp_scope === "isolated"` (ephemeral temp dir).
  - `acp_mcp_scope === "inherit"` (touches `~/.gemini` directly).
  - Explicit user `acp_gemini_dir` (user-controlled directory).

**Idempotent migration algorithm for `<geminiRoot>/antigravity-cli/conversations`:**
1. Create `sharedConversationsDir` (`0700`) and `<geminiRoot>/antigravity-cli` (`0700`) recursively.
2. Check `lstatSync(target)`:
   - **Absent (`ENOENT`):** create directory symlink `symlinkSync(sharedConversationsDir, target, "dir")`. Return `{ linked: true, migratedFiles: 0, conflictFiles: 0 }`.
   - **Existing symlink:** resolve `realpathSync(target)` and `realpathSync(sharedConversationsDir)`.
     - If equal: no-op, return `{ linked: true, migratedFiles: 0, conflictFiles: 0, reason: "already-linked" }`.
     - If pointing elsewhere: never clobber user symlinks; emit `"warn"` diagnostic and return `{ linked: false, migratedFiles: 0, conflictFiles: 0, reason: "foreign-symlink" }`.
   - **Existing real directory (legacy profiles such as `pro-fadlonudin86`, `free-tier`, or existing `managedGeminiDir`):**
     - Iterate entries in `target`. For each regular file (such as `<uuid>.db`, `<uuid>.db-wal`, `<uuid>.db-shm`):
       - Compute `dst = join(sharedConversationsDir, entry)`.
       - If `!existsSync(dst)`: move with `renameSync(src, dst)` (falling back to `copyFileSync` + `unlinkSync` on `EXDEV`) and increment `migratedFiles`.
       - If `existsSync(dst)`: do not overwrite; move `src` into `<geminiRoot>/antigravity-cli/conversations.conflict-backup/<entry>` and increment `conflictFiles`.
     - Remove now-empty `target` (`rmdirSync`) and create `symlinkSync(sharedConversationsDir, target, "dir")`.
3. Any filesystem error degrades fail-open (logs `"warn"` diagnostic and returns `{ linked: false, ..., reason: "error" }`) so stack creation never crashes.

Per-profile isolation that remains intact under `<geminiRoot>/antigravity-cli/`:
- `antigravity-oauth-token-unified` (per-profile OAuth token)
- `conversation_summaries.db` (avoids SQLite WAL contention across parallel `agy` children)
- `aux/settings.json` (per-profile deny-all aux settings)
- `../config/hooks.json`, `../config/plugins/` (policy-enforcer and subagent-reporter bundles)

### 3.3 Shared Primary Session Store and Profile-Switch Continuity

Update `src/plugin/acp/host/opencode-session-store.ts` and `ProfileRuntimeManager`:

- Introduce `SHARED_PRIMARY_NAMESPACE = "shared"` (`acp/session/shared/`).
- Add a composite store helper `createSharedAwareSessionStore({ storage, profileNamespace, sharedPrimary })`:
  - When `sharedPrimary === true`:
    - Primary keys (`keyID.startsWith("primary:")`) save to `acp/session/shared/<keyID>`.
    - Primary `load(keyID)` checks `acp/session/shared/<keyID>` first; on miss, reads through from `acp/session/<profileNamespace>/<keyID>` (plus legacy unkeyed `acp/session/<profileNamespace>/<openCodeSessionID>`), migrates the record into `acp/session/shared/<keyID>`, and removes the old profile-scoped primary key best-effort.
    - Auxiliary keys (`aux:*`) remain under `acp/session/<profileNamespace>/<keyID>`.
  - When `sharedPrimary === false` (e.g. `isolated`, `inherit`, explicit `acp_gemini_dir`): behavior is unchanged (all keys remain under `acp/session/<profileNamespace>/`).

**Updated `ProfileRequestRouter.selectSessionProfile(sessionID, profileID)`:**
1. Validate target profile exists and is not benched (unchanged).
2. Short-circuit `unchanged: true` if `previous === profileID` (unchanged).
3. Determine `sharedContinuity = this.manager.usesSharedConversations(previous, profileID)` (true when both profiles participate in `sharedConversationsDir`, or when `previous === undefined` and target participates).
4. If `hasStored`:
   - **When `sharedContinuity === true`:**
     - Do **not** require `replaySupported` to be true (no replay is needed).
     - Clear auxiliary keys (`title`, `compaction`, `generate`) on `previous` profile and drop `sessionID` from `previous` stack's in-memory `sessionMap` / `loadedSessions` (`forgetSession(sessionID, "primary", { skipStoreRemove: true })` + clear aux keys), **leaving the shared primary record in `acp/session/shared/primary:<sessionID>` intact**.
     - Rebind `sessionID -> profileID` directly via `profileService.bindSession(sessionID, profileID)`.
     - Return `{ ok: true, previous, unchanged: false, hadStoredSession: true, continuedConversation: true }`.
     - Next turn on `profileID` loads the shared primary record, finds `!alreadyLoaded` on the target connection, calls `conn.loadSession(agySessionId, ...)`, and continues the conversation seamlessly.
   - **When `sharedContinuity === false`:**
     - Preserve the existing clear-all-4-keys + replay flow (`continuedConversation: false`).
5. Update `ProfileHealthService.retryAfterReview(profileID)`:
   - Still clears the bench, disposes the profile stack, removes bindings for `profileID`, and clears aux keys for those sessions.
   - Clears primary records only for sessions still bound to `profileID` at retry time (if a user already switched a session away from a benched profile to a healthy profile, that session's shared primary record stays intact).

## 4. Workstream A2: Deterministic Session Continuity (Eliminating Unintended `replayFresh`)

### 4.1 Cold-Start `loadSession` Error Classification and Retry (`src/plugin/acp/runtime.ts`)

When `plan.kind === "delta"` and `mapped !== undefined` but `!alreadyLoaded` (or `mcpDrifted`):

1. Attempt `conn.loadSession(mapped.agySessionId, sessionCwd, onNoticeUpdate, mcpServers)`.
2. On error `err`:
   - **Account/identity notice** (`classifyNoticeText(String(err)).kind !== "none"`): throw `this.enrichTurnFailure(err)` immediately (unchanged).
   - **Permanent missing session** (`isPermanentSessionMissing(err, mapped.agySessionId, geminiRoot)`):
     - True when `isSessionNotFoundError(err)` matches (e.g. JSON-RPC `-32002` / `"session not found"` / `"conversation not found"`) **or** when a resolved persistent `geminiRoot` is known and `<geminiRoot>/antigravity-cli/conversations/<agySessionId>.db` does not exist on disk.
     - Action: unmark loaded, queue prune of orphaned checkpoints, `await this.store.remove(key)`, log `"warn"` (`"ACP: persisted agy session missing; recovering with chunked replay"`), create a fresh session, and replay the full prefix (`deidTurn.contents.slice(0, -1)`) via `runBoundedReplay` (which uses `planChunkedPrefix`, up to `6 x 120 KB`).
   - **Transient load error** (timeout, SQLite lock/busy, child disconnect, or unknown error while the session DB still exists on disk):
     - Retry **once**: wait `LOAD_RETRY_DELAY_MS` (default `500` ms, injectable for tests), re-ensure connection if dead, and call `loadSession` a second time.
     - If the retry succeeds: continue normally on the same `agySessionId`.
     - If the retry also fails (with a non-notice, non-permanent-missing error): **do NOT call `this.store.remove(key)` and do NOT fall back to `establishFreshSession` / `replayFresh`**. Unmark in-memory loaded state only, log `"warn"` (`"ACP: loadSession failed after retry; preserving session mapping to prevent context loss"`), and throw a clear error:
       `ACP: failed to load existing agy session ${mapped.agySessionId} after retry (${reason}); session mapping preserved so context is not lost. Retry the turn.`

### 4.2 Forward-Turn Preservation and Chunked Replay (`src/plugin/acp/session-map.ts`)

Update `AcpSessionMap.planTurn` and `MappedSession`:

1. **Store user-message spine fingerprints alongside full fingerprints (or derive from stored/incoming contents):**
   - Add helper `isForwardTurnWithIntactUserSpine(storedFingerprints: readonly string[], contents: readonly GeminiContent[], fp: (c: GeminiContent) => string): boolean`:
     - Prerequisite: `contents.length > storedFingerprints.length`.
     - For every index `i` in `[0, storedFingerprints.length)` where `contents[i].role === "user"`: compare the user text+image signature of `contents[i]` against the corresponding stored fingerprint at `i` (parsed from the JSON fingerprint `{ role, textParts, images }` — already stored in every v1 and v2 fingerprint!).
     - Returns `true` when every stored `"user"` entry matches its corresponding `"user"` message in `contents` at the same index (meaning only non-user/model/tool-part serialization drifted, and the conversation strictly grew forward with new turns at `>= storedFingerprints.length`).
     - Returns `false` if any historical `"user"` message changed, moved, or disappeared (a true user edit/branch/revert).
2. **Updated `planTurn` decision order (same `compactionEpoch`):**
   1. Unmapped (`!mapped`) -> `delta` (`sentCount: 0`).
   2. Exact LCP (`lcp === stored.length && contents.length > stored.length`) -> `delta` (`sentCount: stored.length`).
   3. Exact checkpoint revert match (`checkpointsMatchPrefix`) -> `restoreCheckpoint`.
   4. Forward turn with intact user spine (`contents.length > stored.length && isForwardTurnWithIntactUserSpine(...)`) -> `delta` with `promptBlocks = geminiPartsToAcpBlocks(partsOf(contents.slice(stored.length)))`, `sentCount: stored.length`, and `driftResync: true` flag.
      - In `AcpRuntime.commitTurn`, when `plan.kind === "delta" && plan.driftResync === true`, `sessionMap.commitDelta` replaces `mapped.fingerprints` with the full `contents.map(fp)` on success so subsequent turns hit the exact LCP fast path again.
   5. True revert / regenerate / user-edit branch without a matching checkpoint -> `replayFresh` with **untrimmed** `prefixBlocks: geminiPartsToAcpBlocks(partsOf(prefixContents))` (removing the 16 KB `boundedPrefixBlocks` truncation from `planTurn` so `AcpRuntime.runBoundedReplay` packs up to `6 x 120 KB` via `planChunkedPrefix`).
      - Keep `boundedPrefixBlocks` exported as a pure utility to avoid breaking external imports/tests that test it directly, with a comment noting `planTurn` now delegates prefix chunking to `planChunkedPrefix`.

### 4.3 In-Place Compaction Across `agy` Model Switches (`src/plugin/acp/runtime.ts`)

In `AcpRuntime.tryDispatchInPlaceCompaction`:
- Remove the `input.modelId !== mapped.modelId` ineligibility gate.
- After capturing the reverse-fork `preSnapshotID`, if `input.modelId !== mapped.modelId`, call `await conn.setModel(mapped.agySessionId, input.modelId)` before dispatching the tool-free compaction prompt.
- On rollback (`rollbackInPlaceCompaction`), restoring `preSnapshotID` already resets `restoredModelId = pending.modelID` and calls `conn.setModel` on the next turn.
- This ensures warm in-place compaction preserves full `agy`-internal tool context even when the user or `orchestrator` runs compaction on a different `agy` model (for example `gemini-helium` summarizing a `gemini-4-neon` session).

## 5. Workstream A3: Built-In `"system"` Profile and Full `profileRename`

### 5.1 Built-In Profile Identity and Legacy `"default"` Compatibility

- Replace hardcoded user-facing built-in ID `"default"` with configurable `builtin_profile_name` (registry key, scope `"user"`, channel `"dashboard"`, applies `"dashboard"`, default `"system"`):
  - Validation: matches `PROFILE_ID_REGEX` (`^[a-z0-9][a-z0-9_-]{0,31}$`) and cannot be `"default"`.
- Update `default_profile` schema default in `src/plugin/config/registry.ts` from `"default"` to `"system"`.
- Keep `"default"` reserved (`RESERVED_LEGACY_PROFILE_ID = "default"`): users cannot create or rename a profile to `"default"`, avoiding ambiguity with the `- default` indicator and preserving clean legacy migration.
- **Transparent legacy aliasing (read-time, zero breaking upgrades):**
  - When `config.default_profile === "default"` (from pre-Batch-A `antigravity.json`), `ProfileService` resolves it transparently to the current `builtinName = config.builtin_profile_name` (`"system"` unless renamed).
  - When `sessionBindings` or `healthStore` contains an entry keyed under `"default"`, resolve it transparently to `builtinName`.
  - Headerless requests in `ProfileRequestRouter.resolveProfile(undefined)` resolve the built-in profile (`profiles.find((p) => p.builtin)`), never hardcoding `"default"`.

### 5.2 Stable Storage Directories for Named Profiles (`src/plugin/profiles/home.ts`)

- When `prepareNamedProfileHome` creates a new plugin-owned managed profile (no `configuredHome`):
  - Use a stable UUID directory under `<paths.profilesDir>/<storageId>/home` (where `storageId = crypto.randomUUID()`), decoupled from the mutable display `profileID`.
  - Write owner marker `.opencode-antigravity-acp-owner.json` with `{ version: 2, storageId, profileId: profileID }` (mode `0600`).
- Existing plugin-owned directories (e.g. `<paths.profilesDir>/pro-fadlonudin86/home`) with `{ version: 1, profileId }` continue to be recognized as `"plugin"` owned without moving directories on disk.
- Add `updateOwnerMarkerProfileId(home: string, oldProfileID: string, newProfileID: string): void` so renaming a plugin-owned profile updates its marker atomically while leaving the physical directory path untouched.

### 5.3 `ProfileService.renameProfile`, Store/Health Migration, RPC, and TUI

**Store & Health helpers:**
- `SessionProfileStore.renameProfileBindings(fromID: string, toID: string): Promise<string[]>` in `src/plugin/profiles/store.ts`: atomically rewrites every binding pointing to `fromID` (and legacy `"default"` when renaming the built-in profile) to `toID`.
- `ProfileHealthStore.renameBench(fromID: string, toID: string): Promise<boolean>` in `src/plugin/profiles/health.ts`: atomically moves any persisted bench record from `fromID` to `toID`.

**`ProfileService.renameProfile({ fromID, toID })` (`src/plugin/profiles/service.ts`):**
1. Resolve `fromID` (accepting legacy `"default"` as alias for built-in) and validate `toID` (`PROFILE_ID_REGEX`, `toID !== "default"`).
2. Under `withPluginLock(this.lockTarget)`:
   - Re-read config. Verify `fromID` exists (either built-in or key in `config.profiles`).
   - If `fromID === toID`, return current `ProfileInfo` as no-op (`unchanged: true`).
   - Reject if `toID` collides with the current `builtin_profile_name` or any key in `config.profiles`.
   - Reject if `this.deps.activity.hasLiveTurn(fromID)` is true (`profile "<fromID>" has an active turn; wait for the turn to finish before renaming`).
   - If an idle runtime stack exists (`hasLiveRuntime(fromID)`), dispose it cleanly via a `disposeProfileStack(fromID)` hook before mutating config.
   - **Built-in profile rename:**
     - Write `builtin_profile_name: toID` (and `default_profile: toID` if `default_profile` was `fromID` or `"default"`).
   - **Named profile rename:**
     - Build `nextProfiles` copying `profiles[fromID]` under key `toID` and deleting `fromID` (exact same `home` path).
     - Update owner marker if `ownership === "plugin"`.
     - Write `profiles: nextProfiles` (and `default_profile: toID` if `default_profile === fromID`).
   - Migrate `sessionBindings.renameProfileBindings(fromID, toID)` and `healthStore.renameBench(fromID, toID)`.
   - Return `{ profile: ProfileInfo, previousID: fromID, unchanged: false, updatedSessions: string[] }`.

**Dashboard RPC (`src/plugin/dashboard-rpc.ts`):**
- Add `profileRename` method:
  - Input: `{ fromID: z.string().min(1), toID: z.string().min(1) }`
  - Output: `{ ok: z.literal(true), profile: Profile, previousID: z.string(), unchanged: z.boolean(), updatedSessions: z.array(z.string()) }` (errors thrown/surfaced consistently with `profileCreate`/`profileDelete`).
- Invalidate `auth` and `quota` caches for `fromID` on rename.
- Update `profileSelect` output schema to include optional `continuedConversation: z.boolean().optional()`.

**TUI (`src/tui/panels.ts` and `src/tui.ts`):**
- Add `"Rename"` action to the Profile actions menu in `showProfiles()` (for both built-in and named profiles).
  - Prompts for new profile ID, calls `rpc.profileRename`, updates `ctx.pendingProfile` if `pendingProfile.get() === profile.id`, invokes `ctx.onStateChanged?.()`, and shows a success toast.
- Update built-in tag formatting in `showProfiles` and `showQuickProfilePicker`:
  - Render `(built-in)` cleanly alongside `system` (e.g. `system (built-in) - default` when it is the global default, or `my-account (built-in)` if renamed).
- Update `selectProfileForTarget` toast when `result.continuedConversation === true`:
  - `"Session now uses profile <id>. Conversation continues on the shared agy session (prompt cache starts fresh on the new account)."`

## 6. Documentation and Config Contracts

Updating `src/plugin/config/registry.ts` (`builtin_profile_name` key + `default_profile` default `"system"`) requires synchronized updates to:
- `docs/SETTINGS.md` (exact registry parity checked by `scripts/verify_pipeline.py`)
- `assets/antigravity.schema.json` (if tracked/generated from registry)
- `docs/ARCHITECTURE.md` (shared conversations layout, cross-profile continuity, cold-start load retry/fail-explicit contract, built-in `"system"` profile and rename)

## 7. Verification Plan

1. **Unit tests (Vitest, hermetic):**
   - `src/plugin/profiles/shared-conversations.test.ts`: fresh symlink creation, idempotent already-linked, legacy directory file migration (`.db` + `-wal`/`-shm`), filename collision moved to `conversations.conflict-backup` without overwrite, foreign symlink preserved fail-open, ineligible scopes untouched.
   - `src/plugin/acp/host/opencode-session-store.test.ts`: shared primary store read/write, transparent migration from legacy `acp/session/<profile>/primary:<id>`, aux keys stay profile-namespaced, `sharedPrimary: false` keeps legacy behavior.
   - `src/plugin/profiles/router.test.ts` & `src/plugin/profiles/runtime-manager.test.ts`: cross-profile switch preserves shared primary record (`continuedConversation: true`) and clears only old aux keys + in-memory stack state; non-shared scope preserves clear-and-replay behavior; `retryAfterReview` preserves primary record of sessions already moved to another profile.
   - `src/plugin/acp/session-map.test.ts` & `src/plugin/acp/runtime.test.ts`:
     - Cold-start `loadSession` transient failure retries once and succeeds; double transient failure throws explicitly without removing persisted mapping.
     - Permanent missing session (`-32002` / absent `.db`) recovers with chunked replay (`planChunkedPrefix`, > 16 KB preserved).
     - Forward turn with minor non-user prefix drift stays `delta` on the same `agySessionId` and resyncs stored fingerprints on commit.
     - True user-message edit / revert without checkpoint triggers `replayFresh` with untrimmed chunked prefix (not 16 KB).
     - In-place compaction succeeds across `agy` model switch by calling `setModel` behind `preSnapshotID`.
   - `src/plugin/profiles/service.test.ts`, `home.test.ts`, `store.test.ts`, `health.test.ts`, `dashboard-rpc.test.ts`, `tui.test.ts`:
     - Default built-in profile ID is `"system"`; legacy `"default"` config/bindings/health alias transparently.
     - New managed profile creates UUID storage directory with v2 marker; existing v1 directory retains `"plugin"` ownership.
     - `renameProfile` works for both named and built-in profiles, migrates `default_profile` + `sessionBindings` + `healthStore` + owner marker, rejects `"default"` / collisions / active live turn, disposes idle stack, and updates TUI `pendingProfile`.
2. **Pipeline gates:** `UNSET AGY_CLI_FORCE_FILE_TOKEN_STORAGE` + `python3 scripts/verify_pipeline.py` (typecheck `src/` + `script/`, source hygiene, knip, doc drift + settings-registry parity, full Vitest suite).
3. **Live E2E (owner-driven after build & restart):**
   - Switch active session from `pro-fadlonudin86` to `free-tier` -> verify `continuedConversation: true` toast, same `agySessionID` loaded via `session/load`, monotonic `context used`, and full recall.
   - Restart `opencode serve` (cold start) -> verify next turn resumes via `loadSession` with zero `replayFresh`.
   - Rename a profile via `/antigravity` -> Profiles -> Rename -> verify active session, default profile, and footer badge update cleanly without moving disk directories.


