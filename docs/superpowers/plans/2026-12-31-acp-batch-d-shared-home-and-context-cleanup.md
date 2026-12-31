# Batch D Implementation Plan: Uniform Profile Roots, User-Asset Mirroring, and Initial-Context Deduplication

- **Status:** draft (2026-12-31, pending user approval for execution)
- **Date:** 2026-12-31
- **Spec:** `docs/superpowers/specs/2026-12-31-acp-batch-d-shared-home-and-context-cleanup-design.md`
- **Base branch:** `main` (`9d00315`, after PR #86 hotfix)
- **Repository:** `opencode-antigravity-acp` only
- **Target branch (created only on execution approval):** `feat/acp-batch-d-shared-home-and-context-cleanup` (from `main`)

---

## Codebase Findings Incorporated Into This Plan

Reading the current `main` tree surfaced five concrete details beyond the spec outline:

1. `src/plugin/profiles/model-catalog.ts:225` also calls `buildProfileEnvironment({ ..., isDefaultHome: profile.builtin })` and must switch to the shared default-home helper alongside `auth.ts`, `quota.ts`, and `dashboard-rpc.ts`.
2. `src/plugin/doctor.ts:287-297` resolves the built-in profile's deid `geminiRoot` with `profileHome: undefined` and `mcpScope: loaded.config.acp_mcp_scope`, which would continue probing `managedGeminiDir()` instead of `<builtinHome>/.gemini` unless updated.
3. `src/plugin/profiles/service.ts` `renameProfile()` skips `updateOwnerMarkerProfileId` in its `isBuiltin` branch; updating the v2 marker on built-in rename keeps ownership markers consistent across renames.
4. `src/plugin/profiles/runtime-manager.ts:520` computes `const auxGeminiDir = join(profile.home, ".gemini")`. Moving the built-in `ProfileInfo.home` to `<paths.profilesDir>/builtin/home` automatically isolates auxiliary settings under `<builtinHome>/.gemini/antigravity-cli/aux/settings.json`.
5. `src/plugin/config/registry.ts` currently defines **35** keys (`src/plugin/config/registry.test.ts:109`). Adding `acp_home_mirror` moves the count to **36** on this branch (if Batch C merges first or afterward, reconcile to **39**). `npm run build:schema` (`npx tsx script/build-schema.ts`) regenerates `assets/antigravity.schema.json`.

---

## Execution Order and Dependencies

The work splits into **5 TDD tasks**:

- **Task 1 (D1a):** `builtinProfileHome`, `ensureBuiltinProfileHome`, `ProfileInfo.legacyMode` + `isDefaultHomeProfile`, derived scope resolution in `ProfileRuntimeManager`, and file-token pin across all five environment callers.
- **Task 2 (D1b):** One-time legacy migration from `managedGeminiDir()` to `<builtinHome>/.gemini`, `.migrated-from-managed` marker, fail-open legacy fallback, `doctor.ts` root parity, and signed-out / migration diagnostics.
- **Task 3 (D2):** `acp_home_mirror` setting (registry 35 -> 36, schema, `docs/SETTINGS.md`), `src/plugin/profiles/home-mirror.ts`, and `createStack` wiring immediately before `ensureSharedConversationsLink`.
- **Task 4 (D3):** `analyzeWorkspaceRuleDedupe` with structured miss reasons, `debug` logging in `src/plugin/acp/runtime.ts`, table-driven unit tests per reason, live-payload proof gate, and targeted fix only for proven causes.
- **Task 5 (Docs and Verification):** Update `docs/ARCHITECTURE.md`, `GLOSSARY.md`, `CHANGELOG.md`, verify `docs/SETTINGS.md` parity, run `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --no-cache`, run two-axis `code-review`, and document owner-driven live E2E status.

**Parallelism:** Task 1 precedes Task 2 and Task 3 (shared `ProfileInfo.legacyMode`, `builtinProfileHome`, and `runtime-manager.ts` scope logic). Task 4 touches only `prompt-policy.ts`, `prompt-policy.test.ts`, and `runtime.ts`, so it may run in parallel with Tasks 1-3. Task 5 runs last.

---

## Task 1 (D1a): Built-in Profile Home, Derived Scope Resolution, and Environment Pinning

**Files:**
- Modify: `src/plugin/profiles/home.ts`
- Modify: `src/plugin/profiles/home.test.ts`
- Modify: `src/plugin/profiles/service.ts`
- Modify: `src/plugin/profiles/service.test.ts`
- Modify: `src/plugin/profiles/runtime-manager.ts`
- Modify: `src/plugin/profiles/runtime-manager.test.ts`
- Modify: `src/plugin/profiles/auth.ts`
- Modify: `src/plugin/profiles/quota.ts`
- Modify: `src/plugin/profiles/model-catalog.ts`
- Modify: `src/plugin/dashboard-rpc.ts`
- Modify: `src/plugin/profiles/dotfiles.test.ts` (verify pin assertions stay accurate; add clarifying note if needed)

**Design Contract:**
- Export `BUILTIN_STORAGE_ID = "builtin"` and `builtinProfileHome(paths: PluginPaths): string` returning `join(paths.profilesDir, BUILTIN_STORAGE_ID, "home")` from `src/plugin/profiles/home.ts`.
- Export `ensureBuiltinProfileHome(input: { paths: PluginPaths; profileID: string }): PreparedProfileHome` from `src/plugin/profiles/home.ts`. It creates `<paths.profilesDir>/builtin` and `<paths.profilesDir>/builtin/home` with mode `0700`, writes the v2 owner marker `{ version: 2, storageId: "builtin", profileId: input.profileID }` (mode `0600`) when absent, and leaves existing valid markers untouched.
- Add optional `legacyMode?: boolean` to `ProfileInfo` in `src/plugin/profiles/service.ts` and export `isDefaultHomeProfile(profile: Pick<ProfileInfo, "builtin" | "legacyMode">): boolean` returning `profile.builtin && profile.legacyMode === true`.
- Escape-hatch predicate `usesBuiltinDerivedRoot(config: AntigravityConfig): boolean`: returns `config.acp_gemini_dir === "" && config.acp_mcp_scope === "managed"`.
  - When `true` (and migration has not failed in Task 2): `ProfileService` returns `{ id: builtin, home: builtinProfileHome(paths), builtin: true, ownership: "builtin", currentDefault }` (`legacyMode` omitted) after calling `ensureBuiltinProfileHome`.
  - When `false` (`inherit`, `isolated`, explicit `custom`, or non-empty `acp_gemini_dir`): `ProfileService` returns `{ id: builtin, home: this.deps.realHome, builtin: true, ownership: "builtin", legacyMode: true, currentDefault }`.
- In `ProfileService.renameProfile`, inside the `isBuiltin` branch, if `inspectProfileOwnership(builtinProfileHome(this.deps.paths), resolvedFromID)` returns `"plugin"`, call `updateOwnerMarker(home, resolvedFromID, toID)` before `writeUserConfig` and roll back if the write throws (same contract as named profiles).
- Replace `isDefaultHome: profile.builtin` with `isDefaultHome: isDefaultHomeProfile(profile)` at all five call sites:
  1. `src/plugin/profiles/runtime-manager.ts:412`
  2. `src/plugin/profiles/auth.ts:195`
  3. `src/plugin/profiles/quota.ts:190`
  4. `src/plugin/profiles/model-catalog.ts:229`
  5. `src/plugin/dashboard-rpc.ts:420`
- In `ProfileRuntimeManager.createStack`:
  - Derive the custom root for both named profiles and non-legacy built-in profiles under `managed` scope when `acp_gemini_dir` is empty:
    ```ts
    const explicitGeminiDir = this.transportConfig.geminiDir.length > 0
    const deriveRoot =
      !explicitGeminiDir &&
      (!profile.builtin ||
        (this.transportConfig.mcpScope === "managed" && profile.legacyMode !== true))
    if (deriveRoot) {
      mcpScope = "custom"
      geminiDir = join(profile.home, ".gemini")
      ensureGeminiDir = true
    }
    ```
  - Pass `sharedRoot = deriveRoot ? geminiDir : undefined` to `ensureSharedConversationsLink`, and simplify `isEligibleForSharedConversations` so it no longer special-cases `profile.builtin && mcpScope === "managed"` when `legacyMode` is not active (note: preserve `this.profileLegacyModes` map recorded in `createStack` so `usesSharedConversations` stays accurate even for legacy fallback stacks).

**Step 1 (RED):** Write or update unit tests covering:
1. `home.test.ts`: `builtinProfileHome` returns `<profilesDir>/builtin/home`; `ensureBuiltinProfileHome` creates `0700` dirs and `0600` v2 marker `{ version: 2, storageId: "builtin", profileId }`; idempotent on repeated calls; marker survives renaming via `updateOwnerMarkerProfileId`.
2. `service.test.ts`:
   - Under default config (`acp_mcp_scope: "managed"`, `acp_gemini_dir: ""`), `list()` and `resolveForSession()` return `home: builtinProfileHome(f.paths)` and `legacyMode: undefined` for the built-in profile.
   - Under `inherit`, `isolated`, `custom`, or non-empty `acp_gemini_dir`, `list()` returns `home: f.realHome` and `legacyMode: true`.
   - `renameProfile` updates the built-in v2 owner marker `profileId` and rolls it back on `writeUserConfig` failure.
   - `deleteProfile` still refuses to delete the built-in profile.
   - `isDefaultHomeProfile` returns `false` for derived built-in and named profiles, `true` only for `builtin: true, legacyMode: true`.
3. `runtime-manager.test.ts`:
   - Built-in profile under `mcpScope: "managed"`, `geminiDir: ""` spawns with `--gemini-dir <builtinHome>/.gemini`, real `HOME`, `REAL_HOME`, and `AGY_CLI_FORCE_FILE_TOKEN_STORAGE="true"`.
   - Built-in profile with `legacyMode: true` (or `mcpScope: "inherit"` / `"isolated"` / explicit `geminiDir`) keeps legacy behavior with no pin and no derived root.
   - `sharedConversations` links `<builtinHome>/.gemini/antigravity-cli/conversations` for derived built-in roots.
4. `auth.test.ts`, `quota.test.ts`, `model-catalog.test.ts` (or targeted test cases): verify `buildProfileEnvironment` receives `HOME=<builtinHome>` and `AGY_CLI_FORCE_FILE_TOKEN_STORAGE="true"` for a derived built-in profile, and unpinned `HOME=<realHome>` for `legacyMode: true`.

**Step 2 (GREEN):** Implement the changes above across `home.ts`, `service.ts`, `runtime-manager.ts`, `auth.ts`, `quota.ts`, `model-catalog.ts`, and `dashboard-rpc.ts`.

**Step 3 (Verify):**
- `test-gate npx vitest run src/plugin/profiles/home.test.ts src/plugin/profiles/service.test.ts src/plugin/profiles/runtime-manager.test.ts src/plugin/profiles/dotfiles.test.ts src/plugin/profiles/auth.test.ts src/plugin/profiles/quota.test.ts src/plugin/profiles/model-catalog.test.ts src/plugin/dashboard-rpc.test.ts`
- `npm run typecheck`

**Commit message:** `feat(profiles): unify built-in profile root and pin file-token storage`

---

## Task 2 (D1b): Legacy Managed-Root Migration, Doctor Parity, and Signed-Out Notice

**Files:**
- Modify: `src/plugin/profiles/home.ts`
- Modify: `src/plugin/profiles/home.test.ts`
- Modify: `src/plugin/profiles/service.ts`
- Modify: `src/plugin/profiles/service.test.ts`
- Modify: `src/plugin/doctor.ts`
- Modify: `src/plugin/doctor.test.ts`
- Modify: `src/v2.ts` (surface one-time migration diagnostic/toast when migration occurred or fell back)

**Design Contract:**
- Export `MANAGED_MIGRATION_MARKER = ".migrated-from-managed"` and `migrateLegacyManagedRoot(input: { builtinHome: string; legacyRoot: string; rename?: typeof renameSync; onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void }): ManagedMigrationResult` from `src/plugin/profiles/home.ts`.
  - Result union:
    - `{ status: "migrated"; from: string; to: string }`
    - `{ status: "already-present" }` (`<builtinHome>/.gemini` already exists)
    - `{ status: "no-legacy-root" }` (`legacyRoot` does not exist)
    - `{ status: "fallback-legacy"; from: string; errorCode?: string; message: string }` (`renameSync` threw `EXDEV`, `EACCES`, `EPERM`, or another error)
  - Never copies credentials and never deletes data it did not move.
  - When moving, calls `mkdirSync(input.builtinHome, { recursive: true, mode: 0o700 })`, `rename(legacyRoot, targetGeminiDir)`, and writes `MANAGED_MIGRATION_MARKER` inside `targetGeminiDir` (mode `0600`) with `{ from: legacyRoot, migratedAt: new Date().toISOString() }`.
- In `ProfileService`:
  - Accept optional `managedGeminiRoot?: () => string` (defaults to `managedGeminiDir`) in `ProfileServiceDeps`.
  - Cache the one-time migration outcome per `ProfileService` instance so `list()` / `resolveForSession()` never retry a failed cross-device rename on every call.
  - If migration returns `"fallback-legacy"`, resolve the built-in profile with `home: this.deps.realHome` and `legacyMode: true` for this process, and emit a `warn` diagnostic via `onDiagnostic`.
  - If migration returns `"migrated"`, resolve the built-in profile with `home: builtinHome` (`legacyMode` omitted) and emit a diagnostic stating that the built-in profile root moved and requires one-time sign-in (`Profiles -> Login`).
- In `src/plugin/doctor.ts`:
  - Resolve the built-in profile's deid `geminiRoot` with the same rule as `ProfileService`: when `acp_gemini_dir === ""` and `acp_mcp_scope === "managed"` and `<builtinHome>/.gemini` exists (or legacy `managedGeminiDir()` does not exist), probe `join(builtinProfileHome(paths), ".gemini")` using `mcpScope: "custom"`; otherwise fall back to `managedGeminiDir()` / configured scope so doctor never creates files or misreports a legacy-fallback install.
  - Note: keep doctor strictly read-only (never call `ensureBuiltinProfileHome` or `migrateLegacyManagedRoot`).
- In `src/v2.ts`:
  - Pass `managedGeminiRoot: managedGeminiDir` (or rely on default) and emit a one-time diagnostic log (and optional host toast if the host UI toast hook is available at init) when migration ran or fell back. The dashboard Status and Profiles views already render `signedIn: false` with the login action when no token exists in `<builtinHome>`.

**Step 1 (RED):** Write or update unit tests covering:
1. `home.test.ts`:
   - `migrateLegacyManagedRoot` moves `legacyRoot` to `<builtinHome>/.gemini`, preserves an existing shared conversations symlink inside it, and writes `.migrated-from-managed` (`0600`).
   - Returns `"already-present"` without touching `legacyRoot` when `<builtinHome>/.gemini` exists.
   - Returns `"no-legacy-root"` when `legacyRoot` is absent.
   - On injected `rename` throwing `EXDEV` or `EPERM`, leaves `legacyRoot` intact, writes no marker, and returns `"fallback-legacy"`.
2. `service.test.ts`:
   - First resolution triggers migration once; `"migrated"` yields `home: builtinProfileHome(f.paths)` and emits the re-login diagnostic.
   - `"fallback-legacy"` yields `home: f.realHome`, `legacyMode: true`, and caches the fallback outcome for the instance.
3. `doctor.test.ts`:
   - Update the two `managedGeminiDir()` expectations at lines 481 and 821 to assert `join(builtinProfileHome(paths), ".gemini")` when derived root applies, plus add a test verifying legacy fallback when `<builtinHome>/.gemini` is absent and legacy `managedGeminiDir()` exists.

**Step 2 (GREEN):** Implement `migrateLegacyManagedRoot`, wire it into `ProfileService` and `v2.ts`, and update `doctor.ts` root resolution.

**Step 3 (Verify):**
- `test-gate npx vitest run src/plugin/profiles/home.test.ts src/plugin/profiles/service.test.ts src/plugin/doctor.test.ts`
- `npm run typecheck`

**Commit message:** `feat(profiles): migrate legacy managed gemini root to built-in home`

---

## Task 3 (D2): `acp_home_mirror` Setting and Realtime Symlink Mirroring

**Files:**
- Modify: `src/plugin/config/registry.ts`
- Modify: `src/plugin/config/registry.test.ts`
- Modify: `src/plugin/config/schema.test.ts`
- Modify: `assets/antigravity.schema.json` (regenerated via `npm run build:schema`)
- Modify: `docs/SETTINGS.md`
- Create: `src/plugin/profiles/home-mirror.ts`
- Create: `src/plugin/profiles/home-mirror.test.ts`
- Modify: `src/plugin/acp/transport.ts` (add optional `homeMirror?: string[]` to `AcpTransportConfig`)
- Modify: `src/plugin/profiles/runtime-manager.ts`
- Modify: `src/plugin/profiles/runtime-manager.test.ts`
- Modify: `src/v2.ts` (pass `homeMirror: acpConfig.acp_home_mirror` into `acpTransportConfig`)

**Design Contract:**
- Registry key in `src/plugin/config/registry.ts`:
  - `key: "acp_home_mirror"`
  - `schema: z.array(z.string()).default(["config/skills.json", "config/mcp_config.json"])`
  - `defaultValue: ["config/skills.json", "config/mcp_config.json"]`
  - `channel: "spawn-flag"`, `applies: "spawn"`, `status: "verified"`, `since: "1.6.4"`, `scope: "user"`
  - `description`: concise explanation of relative paths mirrored via symlink from `<REAL_HOME>/.gemini/<entry>` into each derived profile root, noting empty array disables mirroring and deny-listed credential/state paths are always rejected.
  - Update `REGISTRY_KEYS` and length assertion (`35 -> 36`) in `src/plugin/config/registry.test.ts`. Regenerate `assets/antigravity.schema.json` with `npm run build:schema` and add the matching row to `docs/SETTINGS.md`.
- New `src/plugin/profiles/home-mirror.ts` mirroring the style and diagnostic contract of `src/plugin/profiles/shared-conversations.ts`:
  - Export `DEFAULT_HOME_MIRROR_ENTRIES = ["config/skills.json", "config/mcp_config.json"] as const`.
  - Export `HOME_MIRROR_DENY_LIST` covering exact and prefix matches for:
    - `antigravity-cli/` (and exact `antigravity-cli`)
    - `antigravity-oauth-token*` (prefix check on path segment)
    - `google_accounts.json`
    - `state.json`
    - `installation_id`
    - `trustedFolders.json`
    - `config/config.json`
    - `config/projects` (exact and prefix `config/projects/`)
  - Export `validateMirrorEntry(entry: string): { ok: true; normalized: string } | { ok: false; reason: string }`: rejects absolute paths, `..` segments, empty segments (including leading/trailing `/` or `//`), `.` segments, backslash traversal (normalize `\` to `/` before checking or reject `\`), and any entry matching the deny list.
  - Export `ensureHomeMirror(input: { geminiRoot: string; userGeminiRoot: string; entries: readonly string[]; onDiagnostic?: DiagnosticFn }): HomeMirrorResult`:
    - Fail-open and idempotent; inspects every target with `lstatSync` (never follows links).
    - Implements every row from spec section 4.3:
      1. Target absent (`ENOENT`): create parent dirs (`0700`), call `symlinkSync(source, target, type)` where `type` is `"dir"` if `source` exists and is a directory, else `"file"` (missing source creates a dangling symlink so a later-created file appears immediately).
      2. Target is a symlink whose raw/resolved link target equals `source`: no-op (`"already-linked"`).
      3. Target is a symlink pointing elsewhere: leave untouched, warn (`"foreign-symlink"`).
      4. Target is an empty regular file (`size === 0`): `unlinkSync(target)` then symlink (`"replaced-empty"`).
      5. Target is a non-empty regular file or directory: rename to `<name>.pre-mirror-backup` (appending `-1`, `-2`, ... on collision, bounded loop), symlink, warn with both paths (`"backed-up-and-linked"`).
    - Note on symlink comparison: compare `readlinkSync(target) === source` first so dangling links pointing to the exact expected `source` are recognized as `"already-linked"` (no-op) without crashing on `realpathSync`.
- Wire in `ProfileRuntimeManager.createStack`:
  - Call `ensureHomeMirror` for every derived root (`deriveRoot === true`) immediately **before** `ensureSharedConversationsLink`.
  - Compute `userGeminiRoot` as `join(realHome, ".gemini")` where `realHome` comes from `spawnEnv.REAL_HOME ?? this.baseEnv.HOME ?? homedir()`.
  - Pass `entries: this.transportConfig.homeMirror ?? DEFAULT_HOME_MIRROR_ENTRIES`.
  - Escape-hatch and explicit `acp_gemini_dir` stacks do not call `ensureHomeMirror`.

**Step 1 (RED):** Write or update unit tests covering:
1. `home-mirror.test.ts`:
   - Every table row in spec 4.3: absent file, absent dir, missing source (dangling link, idempotent on second run), already-linked no-op, foreign symlink untouched with warning, empty regular file replaced (agy's empty `mcp_config.json`), non-empty regular file backed up and linked, non-empty directory backed up and linked, backup collision numeric suffix.
   - Atomic-rewrite repair: replacing the symlink with a new non-empty file and re-running backs it up and restores the symlink.
   - Deny-list and invalid-entry rejection: absolute path, `..`, empty segment, `antigravity-cli`, `antigravity-cli/auth.json`, `antigravity-oauth-token`, `antigravity-oauth-token.json`, `google_accounts.json`, `state.json`, `installation_id`, `trustedFolders.json`, `config/config.json`, `config/projects`, `config/projects/foo`.
   - Symlink-never-followed: target parent or source checks do not mutate the pointed-to file.
   - Live edit visibility: editing the source file (in place and via temp-file rename) is immediately readable through the profile link.
2. `registry.test.ts`: `SETTINGS` has 36 keys, `acp_home_mirror` default matches `["config/skills.json", "config/mcp_config.json"]`, `scope` is `"user"`, `applies` is `"spawn"`.
3. `runtime-manager.test.ts`:
   - Derived named and built-in stacks run `ensureHomeMirror` before `ensureSharedConversationsLink` and link `config/skills.json` and `config/mcp_config.json`.
   - Empty `homeMirror: []` creates no mirror links.
   - Explicit `geminiDir` or `legacyMode: true` skips mirroring.

**Step 2 (GREEN):** Add `acp_home_mirror` to `registry.ts`, regenerate schema, update `docs/SETTINGS.md`, create `home-mirror.ts`, and wire `transport.ts`, `runtime-manager.ts`, and `v2.ts`.

**Step 3 (Verify):**
- `test-gate npx vitest run src/plugin/profiles/home-mirror.test.ts src/plugin/config/registry.test.ts src/plugin/config/schema.test.ts src/plugin/profiles/runtime-manager.test.ts`
- `npm run typecheck`
- `python3 scripts/verify_pipeline.py --fast` (confirms `settings-registry` parity)

**Commit message:** `feat(profiles): mirror user gemini assets into derived roots via symlinks`

---

## Task 4 (D3): `AGENTS.md` Dedupe Instrumentation, Proof, and Targeted Fix

**Files:**
- Modify: `src/plugin/acp/prompt-policy.ts`
- Modify: `src/plugin/acp/prompt-policy.test.ts`
- Modify: `src/plugin/acp/runtime.ts`

**Design Contract:**
- Export `WorkspaceRuleDedupeReason` and `WorkspaceRuleDedupeEntry` and `analyzeWorkspaceRuleDedupe` from `src/plugin/acp/prompt-policy.ts`:
  ```ts
  export type WorkspaceRuleDedupeReason =
    | "stripped"
    | "no-header-prefix"
    | "no-workspace-dir"
    | "header-not-found"
    | "unreadable-or-empty"
    | "content-mismatch"
    | "boundary-rejected"

  export interface WorkspaceRuleDedupeEntry {
    dir: string
    candidate: string
    reason: WorkspaceRuleDedupeReason
    firstDiffOffset?: number
    diskLength?: number
    blockLength?: number
  }

  export function analyzeWorkspaceRuleDedupe(
    systemPrompt: string,
    workspaceDirs: readonly string[],
    readRuleFile?: (filePath: string) => string | undefined,
  ): { result: string; entries: WorkspaceRuleDedupeEntry[] }
  ```
- Reason rules:
  - `!systemPrompt.includes("Instructions from: ")`: return single summary entry or empty entries with `reason: "no-header-prefix"`.
  - `workspaceDirs.length === 0` (or all empty): `reason: "no-workspace-dir"`.
  - Missing exact `${INSTRUCTIONS_HEADER_PREFIX}${candidate}\n`: `reason: "header-not-found"`.
  - `diskContent === undefined || diskContent.trimEnd().length === 0`: `reason: "unreadable-or-empty"`.
  - Header found, disk readable, exact `trimmed` needle absent after header: compute `firstDiffOffset` between `result.slice(headerEnd)` and `trimmed` (plus `diskLength` and `blockLength` bounded to the next `\n\n` or EOF), record `reason: "content-mismatch"`.
  - Needle matched, but trailing boundary is neither EOF nor `\n\n`: `reason: "boundary-rejected"`.
  - Match removed: `reason: "stripped"`.
- Keep `deduplicateWorkspaceRules` delegating directly to `analyzeWorkspaceRuleDedupe(...).result` so its public signature and behavior stay unchanged.
- In `src/plugin/acp/runtime.ts:1165-1174`:
  - Track `const cwdSource = input.cwd !== undefined && input.cwd.length > 0 ? "input.cwd" : "host-fallback"`.
  - Call `analyzeWorkspaceRuleDedupe(input.systemPrompt, [sessionCwd])` and emit `log.debug` (via `createLogger` or `this.onDiagnostic("debug", ...)`) with `{ sessionCwd, cwdSource, entries }`. Prompt text is **never** logged.
- **Proof gate before any dedupe behavior change:**
  - Do not change matching semantics until a real session debug log identifies the exact miss reason (candidates listed in spec section 5.3: `sessionCwd` vs header path, symlink normalization, CRLF/BOM/trailing whitespace, single-newline boundary, or a bypass call path).
  - Once a cause is proven, add a focused regression test for that exact shape and apply the minimal fix (still exact-content match, never fuzzy matching, global instruction blocks always preserved).

**Step 1 (RED):** Add table-driven tests in `src/plugin/acp/prompt-policy.test.ts` covering all seven `WorkspaceRuleDedupeReason` values:
- `"stripped"`
- `"no-header-prefix"`
- `"no-workspace-dir"`
- `"header-not-found"`
- `"unreadable-or-empty"` (both `undefined` and whitespace-only file)
- `"content-mismatch"` (asserts `firstDiffOffset`, `diskLength`, `blockLength` without logging/embedding full prompt text)
- `"boundary-rejected"` (exact `trimmed` followed by single `\n` and non-blank text)
Plus confirm existing `deduplicateWorkspaceRules` tests remain green.

**Step 2 (GREEN):** Implement `analyzeWorkspaceRuleDedupe`, delegate `deduplicateWorkspaceRules` to it, and wire `debug` logging in `src/plugin/acp/runtime.ts`.

**Step 3 (Verify):**
- `test-gate npx vitest run src/plugin/acp/prompt-policy.test.ts src/plugin/acp/runtime.test.ts`
- `npm run typecheck`

**Commit message:** `feat(acp): log AGENTS.md dedupe miss reasons for diagnosis`

*(Any follow-up fix for a proven cause ships as a separate targeted commit after live capture confirms the reason.)*

---

## Task 5: Documentation, Glossary, and Full Verification

**Files:**
- Modify: `docs/ARCHITECTURE.md` (document uniform profile roots, built-in migration, `acp_home_mirror`, and `analyzeWorkspaceRuleDedupe` debug diagnostics)
- Modify: `GLOSSARY.md` (update "Built-in profile (`system`)" entry to reflect the plugin-owned home and pinned file-token storage; add "Profile root" and "Home mirror")
- Modify: `CHANGELOG.md` (add entry highlighting the one-time built-in profile re-login after upgrade, `acp_home_mirror`, and `AGENTS.md` dedupe diagnostics)
- Verify: `docs/SETTINGS.md` and `assets/antigravity.schema.json` (already updated in Task 3)

**Verification Commands:**
1. `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --no-cache`
   - Covers typecheck (`src/` and `script/`), source hygiene, knip, doc drift + `settings-registry` parity, and full `npm test`.
2. `codegraph sync .` (keep local index current; do not mention CodeGraph in commits or PRs).
3. Two-axis `code-review` (Standards + Spec) against `CODING_STANDARDS.md`, `.agents/rules/`, and the Batch D spec. Resolve every blocking finding before committing.
4. Confirm zero em dashes, zero decorative emojis, zero external local paths in changed docs/code.

---

## Owner-Driven Live E2E Checklist (Report `NOT PERFORMED` Until Executed)

All items below require `npm run build`, a full `opencode serve` restart, and the real signed-in `agy` binary:

1. **Upgrade and isolation:** Built-in profile appears signed out after legacy managed-root migration; logging in under `<builtinHome>` succeeds and does not change the stock `agy` login identity.
2. **Realtime skills mirror:** Named and built-in sessions list mirrored skills from `<REAL_HOME>/.gemini/config/skills.json`; adding a skill appears in a new session without plugin action.
3. **Mid-session reload observation:** Record whether edits to `skills.json` or `mcp_config.json` during an active session are seen immediately or only on the next session.
4. **Duplicate MCP names observation:** Record agy's behavior when an MCP server exists in both mirrored `mcp_config.json` and OpenCode-mirrored ACP `mcpServers`.
5. **`AGENTS.md` dedupe proof:** Capture the `debug` reason log from a real session carrying duplicate `AGENTS.md`, prove the exact miss reason, apply the minimal fix if needed, and verify the duplicate is gone.

---

## Rollback / Escape Hatch

- Setting `acp_mcp_scope: "inherit"` (or `"isolated"`, or explicit `acp_gemini_dir`) reverts the built-in profile to legacy real-`HOME` unpinned behavior with no mirror.
- Setting `acp_home_mirror: []` disables user-asset mirroring without affecting uniform profile roots.
- No credentials are ever copied or deleted by any task in this plan.

