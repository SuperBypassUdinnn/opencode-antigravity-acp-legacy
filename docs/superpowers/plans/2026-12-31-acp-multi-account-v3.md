# Multi-Account Redesign (Config v3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace manual named profile creation with a login-driven multi-account workflow under `config_version: 3`, opaque UUID internal IDs, SHA-256 email deduplication, zero-account support, and the `accounts/*` RPC and UI surface.

**Architecture:** Keep per-account isolated roots, shared `conversations/` symlink, and `acp_home_mirror` unchanged. Upgrade config schema to v3 (`accounts`, `default_account`, 36 keys) with a one-way backed-up migration from v2, migrate `ctx.storage` keys `profile/session-bindings` and `profile/health` to `account/*` copy-then-delete while leaving `acp/session/*` untouched, add an isolated staging login flow with atomic `antigravity-oauth-token*` rename on duplicate email, rename the dashboard RPC to `accounts/*`, and update the TUI to **Accounts** with immediate zero-account model hiding.

**Tech Stack:** TypeScript (strict, `verbatimModuleSyntax`, extensionless relative imports), Zod v4, Node.js `node:crypto` / `node:fs` / `node:path`, Vitest 3, OpenCode V2 plugin SDK, Solid (`@opentui/solid`).

**Spec:** [2026-12-31-acp-multi-account-v3-design.md](../specs/2026-12-31-acp-multi-account-v3-design.md)

## Global Constraints

- `config_version: 3` with `accounts: Record<string, { home: string }>` (default `{}`) and `default_account: string` (default `""`).
- Retire `max_profiles`, `builtin_profile_name`, and `acp_footer_show_profile` into `OBSOLETE_CONFIG_KEYS` (39 -> 36 registry keys).
- Keep `acp_max_concurrent_children` (default `4`), `acp_footer_show_email`, and `acp_footer_show_quota`.
- Never write plaintext `accountEmail` to `antigravity.json`, `ctx.storage`, or logs; persist only `sha256(email.trim().toLowerCase())` under `account/email-hashes`.
- Never follow symlinks during staging cleanup, token swap, or account deletion.
- Never clear `account/health` benches on sign-in or duplicate refresh; clear only via explicit `retry after review`.
- Preserve `acp/session/<namespace>/<keyID>` keys untouched.
- Fresh install with zero accounts starts with `accounts: {}` and `default_account: ""` (unless `legacyMode` escape hatch is configured) and never auto-creates `system` or falls back to `<REAL_HOME>/.gemini`.
- Keep all tests/checks green with `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE`.
- Do not run `npm run build` automatically unless the user requests it; live E2E against real `agy` is owner-driven.

## Review Focus

- Duplicate login where `renameSync` throws `EXDEV` or staging contains no `antigravity-oauth-token*` regular file: staging is removed, existing account credentials and bench remain intact, and an explicit error points the user to Re-auth.
- Storage migration where writing the new `account/*` key fails: the legacy `profile/*` key must remain untouched so migration retries on the next read.
- Deleting the last account during an active TUI session before server restart: `filterModel` hides `antigravity-acp` models immediately and any in-flight/new request fails locally without creating a directory.
- `accountAddComplete` succeeds (`exitCode === 0`, `signedIn: true`) but `parseSignedInEmail` returns `undefined`: account is still registered with a UUID-prefix fallback label and no `emailHash` entry is written.
- `v2 -> v3` config migration when `antigravity.json` contains unknown third-party keys or invalid JSON: unknown keys are preserved in v3; invalid JSON refuses migration without overwriting the file or creating an empty config.

---

### Task 1: Config v3 Schema, Registry, Obsolete Keys, and One-Way v2->v3 Migration

**Files:**
- Modify: `src/plugin/config/registry.ts`
- Modify: `src/plugin/config/writer.ts`
- Modify: `src/plugin/config/loader.ts`
- Modify: `src/plugin/settings-service.ts`
- Modify: `script/build-settings-docs.ts`
- Modify: `assets/antigravity.schema.json` (generated via `npm run build:schema`)
- Modify: `docs/SETTINGS.md` (generated via `npm run build:settings-docs` or repo script)
- Test: `src/plugin/config/registry.test.ts`
- Test: `src/plugin/config/schema.test.ts`
- Test: `src/plugin/config/loader.test.ts`
- Test: `src/plugin/config/writer.test.ts`
- Test: `src/plugin/settings-service.test.ts`

**Interfaces:**
- Consumes: `backupPrivateFile`, `withPluginLock`, `fsyncDirectory` from `src/plugin/config/writer.ts`.
- Produces:
  - `AntigravityConfigSchema` / `AntigravityConfig` with `config_version: 3`, `accounts`, `default_account` (36 keys total).
  - `ACCOUNT_ID_REGEX` / `isValidAccountId(id: string): boolean` accepting legacy slugs (`/^[a-z0-9][a-z0-9_-]{0,31}$/`, excluding `"default"`) and lowercase UUIDv4 (`/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/`).
  - `OBSOLETE_CONFIG_KEYS` extended with `"max_profiles"`, `"builtin_profile_name"`, and `"acp_footer_show_profile"`.
  - `migrateV2ConfigObject(raw: Record<string, unknown>, options?: { builtinHome?: string; includeBuiltin?: boolean }): { config: Record<string, unknown>; removedKeys: string[]; migrated: boolean }`.
  - `migrateUserConfigV2ToV3(input: { directory: string; env?: NodeJS.ProcessEnv; now?: Date; resolveBuiltinHome?: (legacyBuiltinName: string) => { home: string; include: boolean } }): Promise<{ migrated: boolean; backup?: BackupInfo; removedKeys: string[]; path: string }>`.
  - `PROFILE_LIFECYCLE_KEYS` updated to `["config_version", "accounts", "default_account"]`.

- [ ] **Step 1: Write failing tests for v3 schema, obsolete keys, UUIDv4 IDs, and v2->v3 migration**
  - Update `registry.test.ts` / `schema.test.ts` to assert 36 keys, `config_version: 3`, `accounts: {}`, `default_account: ""`, UUIDv4 acceptance, legacy slug acceptance, rejection of `"default"` and email strings (`"a@b.com"`), and absence of `max_profiles`, `builtin_profile_name`, and `acp_footer_show_profile`.
  - Add `writer.test.ts` tests for `migrateUserConfigV2ToV3`: creates mode `0600` backup inside `0700` backup dir, renames `profiles` -> `accounts` and `default_profile` -> `default_account` (aliasing `"default"` to legacy `builtin_profile_name`), includes built-in entry when `include: true`, drops retired keys into `removedKeys`, preserves unknown third-party keys, skips already-v3 files idempotently, and refuses invalid JSON without overwriting.
  - Add `loader.test.ts` tests verifying read-only fail-open in-memory v2->v3 projection with warning diagnostic, allowing `default_account: ""` when `accounts` is empty, warning `invalid-profile-reference` when `default_account` is non-empty and missing from `accounts`, and removing `profile-limit-exceeded`.
  - Update `settings-service.test.ts` for v3 lifecycle keys and `explicit-migration` writing v3.
- [ ] **Step 2: Run targeted tests to confirm RED**
  - Run `test-gate -- npx vitest run src/plugin/config/registry.test.ts src/plugin/config/schema.test.ts src/plugin/config/loader.test.ts src/plugin/config/writer.test.ts src/plugin/settings-service.test.ts`.
- [ ] **Step 3: Implement minimal config v3 changes**
  - Update `registry.ts`: `config_version: z.literal(3).default(3)`, `accounts`, `default_account`, remove `max_profiles`, `builtin_profile_name`, and `acp_footer_show_profile`.
  - Update `writer.ts`: add retired keys to `OBSOLETE_CONFIG_KEYS`, update `isLegacyOrUnknownContent` to treat `version !== 3` as legacy, set `merged.config_version = 3`, export `migrateV2ConfigObject` and `migrateUserConfigV2ToV3`.
  - Update `loader.ts`: project v2 user input through `migrateV2ConfigObject` fail-open in memory with a warning diagnostic, enforce `user-only` on `accounts` / `default_account`, remove `profile-limit-exceeded`, and allow `default_account === ""` when `Object.keys(accounts).length === 0`.
  - Update `settings-service.ts` lifecycle keys to `["config_version", "accounts", "default_account"]`.
  - Update `script/build-settings-docs.ts` prose, regenerate `assets/antigravity.schema.json` and `docs/SETTINGS.md`.
- [ ] **Step 4: Run targeted tests and verify doc parity**
  - Run `test-gate -- npx vitest run src/plugin/config/ src/plugin/settings-service.test.ts` and `python3 scripts/verify_pipeline.py --fast` (confirm `doc drift check` passes; ignore temporarily failing downstream `src/plugin/profiles/*` type errors only if scoped separately, or keep note for Task 3/4).
- [ ] **Step 5: Commit Task 1**
  - `git commit -m "feat(config): upgrade schema to v3 accounts and retire profile limits"`

---

### Task 2: Storage Migration (`account/*`) and `account/email-hashes` Store

**Files:**
- Modify: `src/plugin/profiles/store.ts`
- Modify: `src/plugin/profiles/health.ts`
- Create: `src/plugin/profiles/email-hashes.ts`
- Modify: `src/plugin/profiles/auth.ts`
- Test: `src/plugin/profiles/store.test.ts`
- Test: `src/plugin/profiles/health.test.ts`
- Create: `src/plugin/profiles/email-hashes.test.ts`
- Test: `src/plugin/profiles/auth.test.ts`

**Interfaces:**
- Consumes: `OpencodeStorage` from `src/plugin/acp/host/opencode-session-store.ts`.
- Produces:
  - `BINDINGS_KEY = "account/session-bindings"` and legacy fallback `LEGACY_BINDINGS_KEY = "profile/session-bindings"` inside `createSessionProfileStore`.
  - `HEALTH_KEY = "account/health"` and legacy fallback `LEGACY_HEALTH_KEY = "profile/health"` inside `createProfileHealthStore`, plus `removeBench(accountID: string): Promise<void>` (alias of `clearBench` or reused directly).
  - `hashAccountEmail(email: string): string` (lowercase hex SHA-256 of `email.trim().toLowerCase()`).
  - `AccountEmailHashStore` with `get(accountID: string)`, `set(accountID: string, hash: string)`, `findAccountByHash(hash: string)`, `remove(accountID: string)`, `all()`, backed by `account/email-hashes` (`{ v: 1, hashes: Record<string, string> }`).
  - `createAccountEmailHashStore(storage: OpencodeStorage): AccountEmailHashStore`.
  - `auth.ts`: optional `onEmailObserved?: (accountID: string, email: string) => void | Promise<void>` hook on `AgyAuthServiceDeps` to support lazy hash backfill without persisting plaintext email.

- [ ] **Step 1: Write failing tests for copy-then-delete storage migration and email hash store**
  - `store.test.ts`: reads from `profile/session-bindings` when `account/session-bindings` is absent, writes new key first, deletes legacy key only after write resolves; keeps legacy key intact if `storage.set` throws; prefers new key when both exist; leaves `acp/session/*` untouched.
  - `health.test.ts`: same copy-then-delete tests for `profile/health` -> `account/health`, preserving `BenchRecord` fields and retry semantics.
  - `email-hashes.test.ts`: `hashAccountEmail` normalizes case and whitespace; `set`/`get`/`findAccountByHash`/`remove` serialize concurrent writes; malformed payload falls back to empty map; no plaintext email is stored.
  - `auth.test.ts`: `onEmailObserved` fires when `status()` parses an email and does not fire on signed-out or unreadable output.
- [ ] **Step 2: Run targeted tests to confirm RED**
  - Run `test-gate -- npx vitest run src/plugin/profiles/store.test.ts src/plugin/profiles/health.test.ts src/plugin/profiles/email-hashes.test.ts src/plugin/profiles/auth.test.ts`.
- [ ] **Step 3: Implement minimal storage migration and email hash store**
  - Add a small shared read-time migration sequence in `store.ts` and `health.ts`: read new key; if undefined, read legacy key; if valid non-empty map, `await storage.set(newKey, payload)`, then `await storage.remove?.(legacyKey)` (best-effort if `remove` is absent on a storage mock, or check `typeof storage.remove === "function"`).
  - Add `src/plugin/profiles/email-hashes.ts` with top-of-file architecture header (`Purpose`, `Data & Logic Flow`, `Key Components`) and serialized RMW matching `store.ts`.
  - Add optional `onEmailObserved` callback in `src/plugin/profiles/auth.ts` (never logging or storing email).
- [ ] **Step 4: Run targeted tests to confirm GREEN**
  - Run `test-gate -- npx vitest run src/plugin/profiles/store.test.ts src/plugin/profiles/health.test.ts src/plugin/profiles/email-hashes.test.ts src/plugin/profiles/auth.test.ts`.
- [ ] **Step 5: Commit Task 2**
  - `git commit -m "feat(accounts): migrate storage keys and add email hash store"`

---

### Task 3: Staging Home Lifecycle, Duplicate Token Swap, Uniform Account Service, and Zero-Account Router

**Files:**
- Modify: `src/plugin/profiles/home.ts`
- Modify: `src/plugin/profiles/service.ts`
- Modify: `src/plugin/profiles/router.ts`
- Modify: `src/plugin/profiles/runtime-manager.ts`
- Test: `src/plugin/profiles/home.test.ts`
- Test: `src/plugin/profiles/service.test.ts`
- Test: `src/plugin/profiles/router.test.ts`
- Test: `src/plugin/profiles/runtime-manager.test.ts`

**Interfaces:**
- Consumes: Task 1 config v3 (`accounts`, `default_account`), Task 2 `AccountEmailHashStore`, `ProfileHealthStore`, `SessionProfileStore`.
- Produces:
  - `home.ts`:
    - `STAGING_PREFIX = ".staging-"`
    - `createStagingAccountHome(paths: PluginPaths): { stagingID: string; stagingDir: string; home: string }` (mode `0700`)
    - `promoteStagingAccountHome(input: { paths: PluginPaths; stagingID: string }): { accountID: string; home: string }` (atomic `renameSync` + v2 owner marker `0600`)
    - `swapStagingTokensIntoHome(input: { stagingHome: string; targetHome: string; rename?: typeof renameSync }): { ok: true; moved: string[] } | { ok: false; code: "no-token" | "rename-failed"; message: string }` (only regular non-symlink files matching `antigravity-oauth-token*` under `.gemini/antigravity-cli/`, never copies)
    - `removeStagingAccountHome(stagingDir: string): void` (`lstatSync`-guarded, never follows symlinks)
    - `pruneStaleStagingHomes(paths: PluginPaths, options?: { activeIDs?: ReadonlySet<string>; maxAgeMs?: number; nowMs?: number }): number`
  - `service.ts`:
    - Config v3 `list()` returns entries from `config.accounts` (empty `[]` when zero accounts and `!legacyMode`); `system` is a regular deletable account when derived root is active (`builtin` flag only true when `legacyMode` is active).
    - `registerPromotedAccount(accountID: string, home: string): Promise<{ profile: ProfileInfo; becameDefault: boolean }>` (sets `default_account` automatically when empty).
    - `deleteProfile(accountID: string, options: { deleteHome: boolean })`: allows deleting `system` (when `!legacyMode`) and deleting the last account; clears `account/email-hashes` and `account/health`; disposes stack best-effort; auto-promotes first remaining account when deleting default and returns `newDefaultAccountID?: string` (or sets `default_account: ""` when empty).
    - Removes `max_profiles` check, `create` ID-cap enforcement, and `renameProfile` dependency on `builtin_profile_name`.
  - `router.ts`:
    - `NO_ACCOUNT_ERROR_MESSAGE = "No Antigravity account configured. Open /antigravity -> Accounts -> Add account to sign in."`
    - Throws an error with `NO_ACCOUNT_ERROR_MESSAGE` immediately when `list()` is empty (never spawns `agy acp` or creates directories).

- [ ] **Step 1: Write failing tests for staging helpers, token swap, uniform deletion to 0, and empty-account router refusal**
  - `home.test.ts`: create/promote/remove staging; `swapStagingTokensIntoHome` moves `antigravity-oauth-token*` regular files atomically, ignores symlinks, returns `no-token` when absent, returns `rename-failed` on `EXDEV` without touching target; `pruneStaleStagingHomes` deletes only old non-active `.staging-*` directories.
  - `service.test.ts`: reads v3 `accounts`/`default_account`; lists `[]` on fresh config; registers promoted account and sets default on first account; allows deleting `system` on derived root; deletes down to 0 accounts leaving `accounts: {}` and `default_account: ""`; auto-promotes first remaining account when deleting default; clears email hash and health bench on delete; supports > 10 accounts with no cap.
  - `router.test.ts`: refuses `fetch` and `ensureDefaultConnection` with `NO_ACCOUNT_ERROR_MESSAGE` when zero accounts exist; does not invoke `manager.getStack`.
  - `runtime-manager.test.ts`: align any test fixture referencing v2 `profiles`/`default_profile`/`builtin_profile_name`.
- [ ] **Step 2: Run targeted tests to confirm RED**
  - Run `test-gate -- npx vitest run src/plugin/profiles/home.test.ts src/plugin/profiles/service.test.ts src/plugin/profiles/router.test.ts src/plugin/profiles/runtime-manager.test.ts`.
- [ ] **Step 3: Implement minimal staging, service, and router changes**
  - Implement staging helpers and `swapStagingTokensIntoHome` in `src/plugin/profiles/home.ts`.
  - Update `src/plugin/profiles/service.ts` for v3 `accounts`/`default_account`, uniform `system` treatment outside `legacyMode`, `registerPromotedAccount`, `deleteProfile` auto-promotion + zero-account + hash/bench cleanup + stack dispose, and stale staging pruning at construction.
  - Update `src/plugin/profiles/router.ts` to throw `NO_ACCOUNT_ERROR_MESSAGE` when zero accounts exist (and return `profile-not-found` if `selectSessionProfile` targets a missing account).
  - Update `src/plugin/profiles/runtime-manager.ts` to drop `builtin_profile_name` references and read `config.accounts` / `config.default_account`.
- [ ] **Step 4: Run targeted tests to confirm GREEN**
  - Run `test-gate -- npx vitest run src/plugin/profiles/`.
- [ ] **Step 5: Commit Task 3**
  - `git commit -m "feat(accounts): add staging login homes, token swap, and zero-account handling"`

---

### Task 4: Dashboard RPC v3 (`accounts/*`) and Startup Wiring (`v2.ts`)

**Files:**
- Modify: `src/plugin/dashboard-rpc.ts`
- Modify: `src/v2.ts`
- Modify: `src/plugin/doctor.ts`
- Test: `src/plugin/dashboard-rpc.test.ts`
- Test: `src/plugin/doctor.test.ts`
- Test: `src/v2.test.ts` (if present; check existing tests before editing)

**Interfaces:**
- Consumes: Task 1 `migrateUserConfigV2ToV3`, Task 2 `AccountEmailHashStore`, Task 3 staging helpers, `registerPromotedAccount`, `deleteProfile` (`newDefaultAccountID`), `NO_ACCOUNT_ERROR_MESSAGE`.
- Produces:
  - `AntigravityDashboardRpc` v3 methods:
    - `status`: `{ activeAccount?, defaultAccount?, accountCount, login?, bench? }`
    - `accounts`: `{ accounts: Account[] }`
    - `accountAddStart`: input `{}` -> `{ ok, pendingID?, url?, message, manualCommand? }`
    - `accountAddComplete`: input `{ pendingID, code }` -> `{ ok, accountID?, action?: "added" | "refreshed", accountEmail?, message, manualCommand? }`
    - `accountReauthStart`: input `{ accountID, force? }`
    - `accountReauthComplete`: input `{ accountID, code }` (updates email hash, disposes stack best-effort)
    - `accountLoginStatus`: input `{ accountID, force? }`
    - `accountSelect`: input `{ sessionID, accountID }`
    - `accountSetDefault`: input `{ accountID }`
    - `accountDelete`: input `{ accountID, deleteHome }` -> `{ deleted, clearedSessions, homeStatus, newDefaultAccountID?, newDefaultEmail? }`
    - `accountRetryAfterReview`: input `{ accountID }`
    - `accountModels`: input `{ accountID?, sessionID?, force? }`
    - `quotaGet`: input `{ accountID, force? }`
    - `settingsList`, `settingsSave`, `migrate`, `doctor` (unchanged names)
  - Removes `profileCreate` and `profileRename`.
  - `v2.ts`: runs `migrateUserConfigV2ToV3` once during initialization, creates `emailHashStore`, wires `onEmailObserved` lazy backfill and `disposeProfileStack`, and hides all `antigravity-acp` models in `ctx.provider.transform` when `accounts` is empty and `!legacyMode`.

- [ ] **Step 1: Write failing tests for v3 RPC surface, duplicate refresh, unreadable email fallback, and startup model hiding**
  - `dashboard-rpc.test.ts`:
    - `accountAddStart` creates staging home and returns `pendingID` + URL; failure/no-URL deletes staging.
    - `accountAddComplete` on new email promotes staging, registers account, sets default if first, stores SHA-256 `emailHash`, returns `action: "added"`.
    - `accountAddComplete` on duplicate email via `emailHash` (offline, no `auth.status` call for existing account) swaps tokens, preserves ID/sessions/bench, disposes stack, invalidates `auth`/`quota`/`modelCatalog`, removes staging, returns `action: "refreshed"`.
    - `accountAddComplete` on duplicate email for legacy account without hash falls back to live `auth.status`, backfills hash, refreshes tokens.
    - `accountAddComplete` on `EXDEV` or missing token deletes staging, keeps existing credentials, returns `ok: false` pointing to Re-auth.
    - `accountAddComplete` with unreadable email still registers account with UUID fallback and skips hash write.
    - `accountAddComplete` on timeout or non-zero exit deletes staging without registering.
    - `accountReauthComplete` updates hash and disposes stack best-effort.
    - `accountDelete` returns `newDefaultAccountID` / `newDefaultEmail` when auto-promoting, and succeeds down to 0 accounts.
    - `status` returns `accountCount: 0` with `defaultAccount: undefined` when empty.
    - Confirm `profileCreate` and `profileRename` are absent from RPC definition.
  - `doctor.test.ts`: align with v3 `accounts` / `default_account` and 0-account state.
- [ ] **Step 2: Run targeted tests to confirm RED**
  - Run `test-gate -- npx vitest run src/plugin/dashboard-rpc.test.ts src/plugin/doctor.test.ts`.
- [ ] **Step 3: Implement minimal RPC v3 and `v2.ts` wiring**
  - Update `src/plugin/dashboard-rpc.ts` to the v3 method table and `pendingAddLogins` staging lifecycle. Keep `accountEmail` strictly in memory.
  - Update `src/v2.ts` to run `migrateUserConfigV2ToV3` once at init (resolving legacy built-in home via `builtinProfileHome`), instantiate `createAccountEmailHashStore`, pass `emailHashes` + `disposeProfileStack` into `registerDashboardRpc` and `ProfileService`, and skip registering `antigravity-acp` models in `ctx.provider.transform` when `accounts.length === 0`.
  - Update `src/plugin/doctor.ts` to read v3 config/account fields.
- [ ] **Step 4: Run targeted tests to confirm GREEN**
  - Run `test-gate -- npx vitest run src/plugin/dashboard-rpc.test.ts src/plugin/doctor.test.ts src/plugin/profiles/`.
- [ ] **Step 5: Commit Task 4**
  - `git commit -m "feat(rpc): switch dashboard RPC to v3 accounts and staging login"`

---

### Task 5: Dashboard UI ("Accounts"), Footer Display, and Zero-Account `filterModel`

**Files:**
- Modify: `src/tui/panels.ts`
- Modify: `src/tui.ts`
- Modify: `src/tui/view.tsx`
- Test: `src/tui/panels.test.ts`
- Test: `src/tui.test.ts`

**Interfaces:**
- Consumes: Task 4 v3 RPC methods (`status`, `accounts`, `accountAddStart`, `accountAddComplete`, `accountReauthStart`, `accountReauthComplete`, `accountLoginStatus`, `accountSelect`, `accountSetDefault`, `accountDelete`, `accountRetryAfterReview`, `accountModels`, `quotaGet`).
- Produces:
  - UI menu/dialogs renamed to **Accounts**; primary action **Add account...**; per-account actions **Use for this session**, **Set default**, **Re-auth**, **Retry after review**, **Delete**; no **Create profile...** and no **Rename**.
  - `formatAccountFooterLabel(input: { accountID: string; accountEmail?: string; width: number }): string`: full email at `width >= 96`, local-part before `@` at `width < 96`, compact fallback (legacy slug or first 8 chars of UUID) when email is unavailable.
  - Footer reads only `acp_footer_show_email` and `acp_footer_show_quota` (`acp_footer_show_profile` retired).
  - Zero-account footer renders `ag: no account` (when `acp_footer_show_email` is `true`), clicking opens **Accounts**.
  - `filterModel` returns `false` for all `antigravity-acp` models immediately when `accountCount === 0`.

- [ ] **Step 1: Write failing tests for Accounts UI, footer formatting, and zero-account `filterModel`**
  - `panels.test.ts`:
    - Menu lists **Accounts** (no **Create profile...**, no **Rename**).
    - **Add account...** calls `accountAddStart` -> prompts code -> calls `accountAddComplete`, shows distinct toast for `action: "added"` vs `action: "refreshed"`.
    - Deleting default account displays toast naming `newDefaultEmail` (or fallback ID).
    - Zero-account Status and Accounts views display empty-state message pointing to **Add account...**.
  - `tui.test.ts`:
    - Footer displays full email at `width >= 96`, local-part before `@` at `width < 96`, legacy slug when email missing, first 8 chars of UUID when email missing on UUID account.
    - `acp_footer_show_email: false` hides identity (quota still shown if enabled and `width >= 72`); `acp_footer_show_profile` is ignored.
    - Zero-account status displays `ag: no account` and `filterModel` returns `false` for `antigravity-acp` models while leaving other providers `true`.
    - Quota live refresh (`session.execution.*`, 10s TTL, `onQuotaUpdated`) continues working against `accountID`.
- [ ] **Step 2: Run targeted tests to confirm RED**
  - Run `test-gate -- npx vitest run src/tui/panels.test.ts src/tui.test.ts`.
- [ ] **Step 3: Implement minimal UI and footer updates**
  - Update `src/tui/panels.ts` to v3 RPC calls, rename copy to **Accounts**, add `addAccountAction`, remove `createProfileAction` and `renameProfileAction`, add zero-account empty state and default-promotion toast.
  - Update `src/tui.ts` to v3 RPC calls, drop `showProfile`, implement `formatAccountFooterLabel`, `ag: no account` state, and immediate `filterModel` hiding when `accountCount === 0`.
  - Update `src/tui/view.tsx` only where labels or click handlers reference profile vs account.
- [ ] **Step 4: Run targeted tests to confirm GREEN**
  - Run `test-gate -- npx vitest run src/tui/panels.test.ts src/tui.test.ts`.
- [ ] **Step 5: Commit Task 5**
  - `git commit -m "feat(tui): switch dashboard to Accounts and email-first footer"`

---

### Task 6: Integration Scripts, Documentation, CodeGraph, and Full Verification

**Files:**
- Modify: `script/test-acp-tool-parts.mjs`
- Modify: `script/test-acp-integration.mjs`
- Modify: `script/test-agy-only-e2e.ts`
- Modify: `docs/ARCHITECTURE.md`
- Modify: `docs/architecture/profiles-and-rpc.md`
- Modify: `GLOSSARY.md`
- Modify: `CHANGELOG.md`

**Interfaces:**
- Consumes: Tasks 1-5 completed on branch.
- Produces: updated scripts and docs passing all repo verification gates, plus 2-axis `code-review` summary.

- [ ] **Step 1: Update integration scripts from v2 keys to v3 keys**
  - Replace `default_profile` / `profiles` fixtures in `script/test-acp-tool-parts.mjs`, `script/test-acp-integration.mjs`, and `script/test-agy-only-e2e.ts` with `config_version: 3`, `default_account`, and `accounts`.
- [ ] **Step 2: Update repository documentation**
  - Update `docs/ARCHITECTURE.md`, `docs/architecture/profiles-and-rpc.md`, `GLOSSARY.md` (add/update `Account`, `Email hash`, `Staging home`), and `CHANGELOG.md` (document breaking `config_version: 3` migration, retired keys, `accounts/*` RPC, and removal of Rename / Create profile).
- [ ] **Step 3: Run full verification pipeline and CodeGraph sync**
  - Run `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --no-cache` (must pass `npm test`, `typecheck`, `typecheck:scripts`, `knip`, source hygiene, and doc drift).
  - Run `codegraph sync .`.
- [ ] **Step 4: Run two-axis `code-review` (Standards + Spec)**
  - Dispatch Standards and Spec review subagents over the branch diff against `main` (`d976c0a`). Fix any blocking findings and re-run verification.
- [ ] **Step 5: Commit Task 6**
  - `git commit -m "docs(accounts): update scripts, architecture docs, and changelog for v3"`

---

## Owner-Driven Live E2E Checklist (NOT PERFORMED Until Executed)

1. Back up real `antigravity.json`, run `npm run build`, restart `opencode serve` and TUI client, and confirm automatic `v2 -> v3` migration preserves existing accounts, session bindings, and `account/health` benches.
2. Add a new account via `/antigravity` -> **Accounts** -> **Add account...** without entering an ID; confirm email appears in picker and footer (`>= 96` cols full email, `< 96` cols local-part).
3. Repeat **Add account...** using an already-registered email; confirm no duplicate entry appears, credentials refresh, existing sessions remain bound, and a new `agy acp` process spawns with the new token.
4. Cancel or fail **Add account...** midway; confirm no ghost account and no leftover `.staging-*` directory exist.
5. Delete an account (testing default auto-promotion in a disposable fixture) and verify the zero-account empty state hides models and directs sign-in without falling back to the stock `<REAL_HOME>/.gemini` directory.
