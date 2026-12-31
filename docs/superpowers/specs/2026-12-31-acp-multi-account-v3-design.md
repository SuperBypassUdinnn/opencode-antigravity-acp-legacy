# Multi-Account Redesign Design Spec (Config v3)

- **Status:** draft (2026-12-31, pending user approval)
- **Date:** 2026-12-31
- **Parent design:** Supersedes the user-facing profile-creation model from Batch A (`2026-12-30-acp-batch-a-shared-conversations-and-profiles-design.md`), Batch C (`2026-12-31-acp-batch-c-tui-polish-and-footer-quota-design.md`), and Batch D (`2026-12-31-acp-batch-d-shared-home-and-context-cleanup-design.md`) while keeping uniform isolated roots, shared conversations, and realtime user-asset mirroring.
- **Base branch:** `main` at `d976c0a` (after PR #91: dispose runtime stack on re-login)
- **Repository:** `opencode-antigravity-acp` (`src/plugin/config/`, `src/plugin/profiles/`, `src/plugin/dashboard-rpc.ts`, `src/v2.ts`, `src/tui.ts`, `src/tui/panels.ts`, `src/tui/view.tsx`, `docs/`)

---

## 1. Problem Statement and Goals

The current multi-profile workflow forces users to create a named profile slot, choose an identifier matching `PROFILE_ID_REGEX`, sign in, and optionally rename the slot later. It also enforces a hard `max_profiles` cap (default 5, range 1 to 10) even though resource consumption is already bounded by `acp_max_concurrent_children` (default 4). In practice, each slot corresponds to one Google account.

This spec replaces the manual profile model with a login-driven multi-account model under `config_version: 3`.

### Goals

- **M1:** Add accounts directly through sign-in with no user-supplied identifier and no saved-account cap.
- **M2:** Use email as the primary user-facing identity while keeping stable opaque IDs internally and preserving the no-plaintext-email-on-disk contract.
- **M3:** Deduplicate accounts on add-account sign-in by refreshing the existing account's credentials in place without losing its sessions, health bench, or local state.
- **M4:** Treat every isolated account uniformly, including migrated `system`, and permit deleting down to zero accounts with clear empty-state behavior.
- **M5:** Move cleanly to `config_version: 3` and the `accounts/*` RPC surface with a one-way backed-up migration from v2.

### Non-Goals

- Automatic silent account rotation on HTTP 429 or quota exhaustion. Account switching stays explicit.
- Clearing `account/health` benches (TOS, verification, license) on sign-in or duplicate refresh. Benches clear only through explicit `retry after review`.
- Storing plaintext email addresses in `antigravity.json`, `ctx.storage`, or log files.
- Changing the per-account root layout, shared `conversations/` symlink, or `acp_home_mirror` behavior introduced in Batch A and Batch D.
- Removing `acp_max_concurrent_children` (process cap remains mandatory).

---

## 2. Config v3 Schema and Obsolete Keys

### 2.1 Schema changes

Bump `config_version` from `2` to `3` in `src/plugin/config/registry.ts` (39 keys down to 36 keys):

| Change | Old (v2) | New (v3) | Notes |
|---|---|---|---|
| Version | `config_version: 2` | `config_version: 3` | Literal `3` default `3` |
| Renamed | `profiles` | `accounts` | `Record<string, { home: string }>`, default `{}`. Existing v2 keys (`system`, `free-tier`, etc.) remain accepted; new login-created accounts use UUID strings. |
| Renamed | `default_profile` | `default_account` | `string`, default `""` when zero accounts exist |
| Retired | `max_profiles` | `OBSOLETE_CONFIG_KEYS` | No cap on saved accounts; `acp_max_concurrent_children` (default `4`) still bounds live `agy acp` processes |
| Retired | `builtin_profile_name` | `OBSOLETE_CONFIG_KEYS` | `system` becomes a regular account when derived roots are active |
| Retired | `acp_footer_show_profile` | `OBSOLETE_CONFIG_KEYS` | Merged into `acp_footer_show_email` (see Section 7.2) |

Kept unchanged: `acp_max_concurrent_children`, `acp_footer_show_email`, `acp_footer_show_quota`, `acp_home_mirror`, `acp_mcp_scope`, `acp_gemini_dir`, and all remaining settings.

Regenerate `assets/antigravity.schema.json` (`npm run build:schema`) and update `docs/SETTINGS.md` to maintain settings-registry parity.

### 2.2 Identifier validation

- Existing v2 keys (such as `system`, `free-tier`, `pro-fadlonudin86`, `free-tier2`) keep working unchanged.
- New accounts created by the add-account flow allocate a UUIDv4 `storageId` and use that same UUID as both the `accounts` key and the directory name `<profilesDir>/<storageId>/home` (with owner marker v2).
- The `accounts` key schema accepts existing slug IDs matching `/^[a-z0-9][a-z0-9_-]{0,31}$/` (excluding reserved `"default"`) and lowercase UUIDv4 IDs (`/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/`). Because a UUIDv4 is 36 characters long, allowing it explicitly keeps validation strict while rejecting emails and arbitrary paths.

### 2.3 One-way v2 to v3 migration

When `loadConfigState` or startup migration encounters a user config file with `config_version: 2`:

1. Create a private backup of `antigravity.json` (mode `0600`) inside the plugin backup directory (mode `0700`) via the existing `backupPrivateFile` helper in `src/plugin/config/writer.ts`.
2. Build the v3 object atomically:
   - Set `config_version: 3`.
   - Copy `profiles` entries into `accounts` unchanged (keys and `home` paths preserved).
   - If derived roots are active (`acp_gemini_dir === ""` and `acp_mcp_scope === "managed"`), include the built-in account under `accounts.<builtin_profile_name>` (default `accounts.system`) pointing to `<profilesDir>/builtin/home` whenever that directory exists (or when migrating from a legacy root that can be moved via `migrateLegacyManagedRoot`). If `legacyMode` is active (explicit `acp_gemini_dir` or non-`managed` `acp_mcp_scope`), include it with its legacy home flag resolved at runtime.
   - Map `default_profile` to `default_account` (resolving legacy `"default"` alias to the former `builtin_profile_name`). If no accounts exist after migration, set `default_account: ""`.
   - Drop `max_profiles`, `builtin_profile_name`, and `acp_footer_show_profile` and record them as removed legacy keys in diagnostics.
   - Preserve any unrecognized third-party keys as `writeUserConfig` does today.
3. Write the v3 config atomically (temp file, `fsync`, rename, mode `0600`). Do not dual-write v2.
4. Keep the loader fail-open for read-only callers: if a v2 file is read before the atomic write completes (or if writing fails), parse the in-memory view as v3 and emit a warning diagnostic without discarding valid settings.

### 2.4 Storage key migration (`ctx.storage`)

- `profile/session-bindings` -> `account/session-bindings` (versioned map `sessionID -> accountID`).
- `profile/health` -> `account/health` (versioned map `accountID -> BenchRecord`).
- New key `account/email-hashes` (versioned map `accountID -> sha256Hex`).
- On first read of `account/session-bindings` or `account/health`, if the new key is absent and the legacy `profile/*` key exists, copy the parsed payload into the new key, confirm the write succeeded, and then delete the legacy key. If the write fails, leave the legacy key untouched so migration retries next time.
- `acp/session/<namespace>/<keyID>` is **not** migrated because it is keyed by OpenCode session ID, not by profile ID.

---

## 3. Identity, Privacy, and Email Hashing

1. **Opaque internal key:** All config entries, session bindings, health benches, and logs reference only the internal `accountID` (existing v2 slug or new UUIDv4).
2. **Ephemeral email display:** `accountEmail` continues to be parsed in memory from `agy login --status` (`parseSignedInEmail` in `src/plugin/profiles/auth.ts`), cached in memory with TTL, and returned only in transient RPC responses for TUI rendering. It is never written in plaintext to `antigravity.json`, `ctx.storage`, or log files.
3. **Normalized SHA-256 hash:** Add `hashAccountEmail(email: string): string` returning lowercase hex `sha256(email.trim().toLowerCase())`. Persist it in `ctx.storage` under `account/email-hashes` (`{ v: 1, hashes: Record<string, string> }`):
   - Written when `accountAddComplete` or `accountReauthComplete` succeeds with a parsed email.
   - Backfilled lazily when `auth.status` parses an email for an existing account that has no stored hash yet.
   - Removed for an account when that account is deleted via `accountDelete`.
4. **Fallback when email is unreadable:** If `agy login` exits `0` and `auth.status({ force: true })` confirms `signedIn: true`, but no email can be parsed from stdout/stderr, still register the account (do not discard a valid sign-in), skip writing an `emailHash` entry, and display a short fallback label (first 8 characters of the UUID, or the legacy slug).

---

## 4. Add-Account Staging, Login, and Duplicate Refresh

### 4.1 Staging directory lifecycle

`accountAddStart` runs without asking the user for an ID:

1. Allocate a new UUIDv4 `stagingID` and create `<profilesDir>/.staging-<stagingID>/home` (mode `0700`, parent `0700`).
2. Spawn `agy login --no-browser` with `cwd: stagingHome` and isolated env (`HOME: stagingHome`, `AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true"`, blocked vars stripped).
3. Capture the sign-in URL and hold the child in a `pendingAddLogins` map (keyed by `stagingID`) with the existing start and completion timeouts.
4. Return `{ ok: true, pendingID: stagingID, url, message }`.
5. If URL capture fails, the start call throws, or a prior pending login for the same flow is cancelled, terminate the child and delete `<profilesDir>/.staging-<stagingID>` recursively (never following symlinks).

### 4.2 Completion and duplicate detection

`accountAddComplete({ pendingID, code })`:

1. Feed `code` to the held child stdin, wait for exit within `LOGIN_COMPLETION_TIMEOUT_MS`, and remove it from `pendingAddLogins`.
2. If exit fails or times out, remove the staging directory and return failure.
3. Run `agy login --status` against `stagingHome` with `{ force: true }`. If not `signedIn`, remove the staging directory and return failure.
4. If an email is parsed, compute `candidateHash = hashAccountEmail(email)` and check for an existing account match:
   - First check `account/email-hashes` (instant, offline, covers signed-out/expired accounts that still have a recorded hash).
   - For any existing account without an entry in `account/email-hashes`, fall back to `auth.status(existingID)` in memory (and backfill its hash if an email is returned).
5. **Duplicate found (`existingID`):**
   - Preserve `existingID`, its `home`, all session bindings, and any `account/health` bench unchanged.
   - Move every file matching `antigravity-oauth-token*` from `<stagingHome>/.gemini/antigravity-cli/` into `<existingHome>/.gemini/antigravity-cli/` using atomic `renameSync` (creating the target directory `0700` if missing). If no matching token file exists or `renameSync` fails (for example `EXDEV`), remove staging and return an explicit error directing the user to use Re-auth on the existing account.
   - Dispose the live `agy acp` stack for `existingID` (best-effort, matching PR #91).
   - Invalidate `auth`, `quota`, and `modelCatalog` caches for `existingID`.
   - Upsert `account/email-hashes[existingID] = candidateHash`.
   - Delete `<profilesDir>/.staging-<stagingID>`.
   - Return `{ ok: true, accountID: existingID, action: "refreshed", accountEmail: email, message }`.
6. **New account (no duplicate):**
   - Move `<profilesDir>/.staging-<stagingID>` to `<profilesDir>/<stagingID>` with atomic `renameSync`.
   - Write the v2 owner marker (`{ version: 2, storageId: stagingID, profileId: stagingID }`, mode `0600`) inside the promoted home.
   - Under `withPluginLock`, write `accounts.<stagingID>.home = <promotedHome>` via `writeUserConfig`. If `default_account` is empty (first account), set `default_account = stagingID`.
   - If `candidateHash` exists, store `account/email-hashes[stagingID] = candidateHash`.
   - Return `{ ok: true, accountID: stagingID, action: "added", accountEmail?: email, message }`.

Startup housekeeping: when `AccountService` initializes, prune any stale `<profilesDir>/.staging-*` directories older than a safe threshold (for example 1 hour) that are not referenced in `pendingAddLogins`, never following symlinks.

### 4.3 Re-auth on an existing account

`accountReauthStart({ accountID, force? })` and `accountReauthComplete({ accountID, code })` keep the existing single-stage child-reuse flow inside the account's own home, including:
- `auth.invalidate`, `quota.invalidate`, `modelCatalog?.invalidate`.
- Best-effort `disposeProfileStack(accountID)` on verified success (PR #91 behavior).
- Updating `account/email-hashes[accountID]` if an email is parsed (note: if the user deliberately re-auths an existing slot with a different email that already belongs to another account, return a clear conflict warning or update hash; keeping single-account-per-email is enforced on `accountAddComplete`, and `accountReauthComplete` refreshes the hash when the email does not collide with another slot).

---

## 5. Uniform Accounts, Deletion, and Zero-Account Behavior

### 5.1 Uniform account treatment

- When derived roots are active (`acp_gemini_dir === ""` and `acp_mcp_scope === "managed"`), migrated `system` is a regular entry in `accounts` with no special undeletable guard and no `builtin` badge requirement in the UI.
- `legacyMode` remains solely as an internal escape hatch when `acp_gemini_dir` is non-empty or `acp_mcp_scope !== "managed"`, or when `migrateLegacyManagedRoot` falls back after a cross-device/permission error.

### 5.2 Deletion rules (including down to zero accounts)

`accountDelete({ accountID, deleteHome })`:

- Permit deleting any account, including `system` (derived root) and including the last remaining account (`0` accounts left).
- Dispose the account's live `agy acp` stack (best-effort) before removing its home.
- Clear session bindings referencing `accountID` from `account/session-bindings`.
- Remove `accountID` from `account/email-hashes` and clear any `account/health` bench for `accountID`.
- Keep `acp/session/*` records untouched (they are keyed by OpenCode session ID).
- Delete the home directory only when `deleteHome` is `true` and the directory is plugin-owned (verified via owner marker; symlinks never followed).
- Update `default_account`:
  - If `accountID` was the current `default_account` and at least one other account remains, auto-promote the first remaining account as `default_account` and return `newDefaultAccountID` (plus its cached `accountEmail` if available) so the TUI displays a toast naming the new default.
  - If zero accounts remain, set `default_account: ""`.

### 5.3 Fresh install and zero-account state

- A fresh install with no v2 config starts with `accounts: {}` and `default_account: ""` (unless `legacyMode` escape hatch is explicitly configured). The plugin never auto-creates a `system` home or falls back to the stock `<REAL_HOME>/.gemini` directory when zero accounts exist.
- **Model visibility at startup:** In `src/v2.ts`, when `accounts` is empty (and `legacyMode` is not active), skip adding `antigravity-acp` models in `ctx.provider.transform` (same pattern already used when `acpPresence.available` is false) and log an info diagnostic pointing to `/antigravity` -> Accounts -> Add account.
- **Immediate TUI hiding before restart:** In `src/tui.ts`, when the dashboard/status state reports zero accounts and `filterModel` is supported by the host, filter out all `antigravity-acp` models immediately in the picker.
- **Request-time refusal before restart:** If a request still reaches `ProfileRequestRouter.fetch` (or its renamed counterpart) with zero accounts configured, fail immediately with a clear local error directing the user to `/antigravity` -> Accounts -> Add account. Do not spawn `agy acp` and do not create any directory.

---

## 6. RPC Surface (`antigravity.dashboard`)

Rename the profile RPC methods to `accounts/*` semantics (keeping `status`, `quotaGet`, `settingsList`, `settingsSave`, `migrate`, and `doctor`):

| Old RPC (v2) | New RPC (v3) | Key changes |
|---|---|---|
| `status` | `status` | Returns `activeAccount?`, `defaultAccount?` (optional for 0 accounts), `accountCount`, `login?`, `bench?` |
| `profiles` | `accounts` | Returns `{ accounts: Account[] }` |
| `profileCreate` | removed | Replaced by `accountAddStart` / `accountAddComplete` |
| `profileRename` | removed | Rename feature dropped |
| (new) | `accountAddStart` | Input `{}` -> `{ ok, pendingID?, url?, message, manualCommand? }` |
| (new) | `accountAddComplete` | Input `{ pendingID, code }` -> `{ ok, accountID?, action?: "added" \| "refreshed", accountEmail?, message, manualCommand? }` |
| `profileLoginStart` | `accountReauthStart` | Input `{ accountID, force? }` -> same shape as old start |
| `profileLoginComplete` | `accountReauthComplete` | Input `{ accountID, code }` -> same shape as old complete |
| `profileLoginStatus` | `accountLoginStatus` | Input `{ accountID, force? }` -> `{ signedIn, message, accountEmail? }` |
| `profileSelect` | `accountSelect` | Input `{ sessionID, accountID }` |
| `profileSetDefault` | `accountSetDefault` | Input `{ accountID }` |
| `profileDelete` | `accountDelete` | Input `{ accountID, deleteHome }` -> `{ deleted, clearedSessions, homeStatus, newDefaultAccountID?, newDefaultEmail? }` |
| `profileRetryAfterReview` | `accountRetryAfterReview` | Input `{ accountID }` |
| `profileModels` | `accountModels` | Input `{ accountID?, sessionID?, force? }` |
| `quotaGet` | `quotaGet` | Input `{ accountID, force? }` |

Because the host and plugin deploy together in this repo, the TUI client (`src/tui.ts`, `src/tui/panels.ts`) updates to the v3 RPC names in the same change.

---

## 7. Dashboard UI and Footer Display

### 7.1 Dashboard ("Accounts")

- Rename menu label, titles, descriptions, and dialogs from **Profiles** to **Accounts** (keeping the `/antigravity` and `/ag` commands).
- Primary action: **Add account...**, which immediately calls `accountAddStart`, presents the sign-in URL, prompts for the authorization code, and calls `accountAddComplete`. Display a clear toast distinguishing a newly added account from a refreshed duplicate account.
- Per-account actions: **Use for this session**, **Set default**, **Re-auth**, **Retry after review** (when benched), and **Delete**.
- Remove **Create profile...** and **Rename** completely from the dashboard UI.
- When deleting the default account with another remaining, show a toast naming the auto-promoted default account's email (or fallback label).
- When zero accounts exist, Status and Accounts dialogs display an explicit empty state instructing the user to select **Add account...**.

### 7.2 Footer badge and toggles

- With `acp_footer_show_profile` retired, two footer toggles remain:
  - `acp_footer_show_email` (default `true`): controls whether the account identity is shown.
  - `acp_footer_show_quota` (default `true`): unchanged (10s TTL refresh on `session.execution.*`, `>= 72` cols).
- Identity formatting when `acp_footer_show_email` is `true`:
  - Terminal width `>= 96` columns (`BADGE_EMAIL_MIN_WIDTH`): show the full `accountEmail` (for example `alice.smith@gmail.com`).
  - Terminal width `< 96` columns: shorten to the local-part before `@` (for example `alice.smith`).
  - If `accountEmail` is unavailable (signed out or status check failed): fall back to a compact ID label (legacy slug such as `free-tier`, or the first 8 characters of a UUID).
- When zero accounts exist, the footer shows a compact `ag: no account` indicator (or nothing if `acp_footer_show_email` is `false` and no quota exists) and clicking it opens the Accounts panel.
- Independent click targets stay intact: clicking the account label opens the quick account picker; clicking the quota segment opens the Quota dialog.

---

## 8. Error Handling, Security, and Invariants

- **No credential leakage:** Never log tokens, authorization codes, raw `agy` stdout/stderr, or plaintext `accountEmail`. Only normalized SHA-256 `emailHash` values reach `ctx.storage`.
- **Symlink safety:** Staging cleanup and account deletion never follow symlinks. Duplicate token moves use `renameSync` only on regular files matching `antigravity-oauth-token*` inside the plugin-owned staging directory.
- **Fail-closed on failed add:** Any error, timeout, or unverified `auth.status` during `accountAddComplete` deletes the staging directory and leaves `accounts`, `default_account`, and `account/email-hashes` unchanged.
- **Process cap preserved:** Removing `max_profiles` never removes `acp_max_concurrent_children` (default `4`).
- **Bench preservation:** Duplicate email refresh in `accountAddComplete` never clears an `account/health` bench.
- **Active-stack consistency:** Both `accountAddComplete` (duplicate refresh path) and `accountReauthComplete` dispose the target account's live `agy acp` stack best-effort so cached in-memory credentials are never reused.

---

## 9. Verification Strategy

### Automated unit and integration tests

- **Config v3 and migration:** schema validation (36 keys, UUIDv4 and legacy slug IDs), `OBSOLETE_CONFIG_KEYS` retirement (`max_profiles`, `builtin_profile_name`, `acp_footer_show_profile`), backed-up atomic `v2 -> v3` migration preserving legacy keys and dropping retired keys, and fail-open read behavior.
- **Storage migration:** `profile/session-bindings` -> `account/session-bindings` and `profile/health` -> `account/health` copy-then-delete (keeping legacy key on write failure); `account/email-hashes` CRUD and cleanup on delete; `acp/session/*` untouched.
- **Staging add-account flow:** start creates `.staging-<uuid>/home`, failure/timeout cleans staging without config writes, first account auto-sets `default_account`, unreadable email still registers with UUID-prefix fallback, stale `.staging-*` pruned at init.
- **Duplicate detection and token swap:** hash hit matches offline without spawning `agy login --status`, legacy account without hash falls back to live `auth.status` and backfills hash, duplicate refreshes token file(s) via `renameSync`, preserves ID/sessions/health bench, disposes stack, invalidates caches, removes staging, and handles `EXDEV`/missing token gracefully.
- **Deletion down to zero:** delete `system` on derived root, auto-promote default when others remain, allow deleting last account leaving `accounts: {}` and `default_account: ""`, hide models at startup and via `filterModel`, refuse requests cleanly without auto-creating `system`.
- **UI and footer:** Accounts labels with no Create/Rename actions, Add account toast distinguishing added vs refreshed, default-promotion toast, full email at `>= 96` cols vs local-part `< 96` cols vs ID fallback, and `ag: no account` empty state.
- **Repo gates:** `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --no-cache` (including `npm test`, `typecheck`, `typecheck:scripts`, `knip`, source hygiene, and doc drift / settings-registry parity).

### Owner-driven live E2E checklist (NOT PERFORMED until executed)

1. Back up real config, build (`npm run build`), restart `opencode serve` and TUI client, and confirm automatic `v2 -> v3` migration keeps existing accounts, session bindings, and health benches intact.
2. Add a brand-new account via `/antigravity` -> Accounts -> Add account without typing an ID; verify email appears in picker and footer (`>= 96` cols full, `< 96` cols local-part).
3. Repeat Add account with an already-registered email; verify no duplicate entry is created, credentials refresh, existing sessions remain attached, and the live `agy acp` process respawns with the new token.
4. Cancel or fail an Add account flow midway; verify no ghost entry and no leftover `.staging-*` directory remain.
5. Delete an account (testing default auto-promotion in a disposable fixture) and verify zero-account empty state hides models and instructs sign-in without falling back to the stock `agy` home.

---

## 10. Open Items and Follow-Ups

- Confirm whether `docs/ARCHITECTURE.md`, `docs/architecture/profiles-and-rpc.md`, and `GLOSSARY.md` updates should land in the same PR (recommended so doc drift stays clean).
- Check `script/test-opencode-package.mjs` and any remaining integration scripts for v2 config/RPC references when executing the implementation plan.
- Track the `opencode` fork PR #13 separately (not part of this spec).
