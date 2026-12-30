# Profiles, Isolated Homes, Settings Service, and Dashboard RPC

Detailed design reference extracted from [ARCHITECTURE.md](../ARCHITECTURE.md). Covers `$HOME` validation, dotfile linking, profile environment construction, `SettingsService`, `AntigravityDashboardRpc`, and the `/antigravity` TUI dashboard contract.

## Profile home validation, ownership, and rename

`prepareNamedProfileHome` rejects `/`, the real `HOME`, ancestors of real `HOME`, system directories, symlinked final paths, duplicate paths, and nested profile paths. Newly created plugin-owned managed directories use a stable UUID directory under `profilesDir/<storageId>/home` (mode `0700`) with an `.opencode-antigravity-acp-owner.json` marker (`{ version: 2, storageId, profileId }`), decoupling display names from filesystem paths. Existing directories with v1 markers (`{ version: 1, profileId }`) remain recognized as `"plugin"` owned without moving directories on disk. A pre-existing custom absolute directory is accepted as `ownership: "user"` without writing a marker. `updateOwnerMarkerProfileId` updates the marker's `profileId` atomically on rename (for both v1 and v2 markers), and `removeProfileHome` removes only a non-symlink plugin-marked directory with a matching id and never deletes symlink targets outside the directory.

The built-in profile ID comes from `builtin_profile_name` (user-only config key, default `"system"`, matching `PROFILE_ID_REGEX` and never `"default"`). `default_profile` defaults to `"system"`. The legacy id `"default"` is reserved (`RESERVED_LEGACY_PROFILE_ID`) and transparently aliased to the current built-in profile at read time across config, session bindings, and health benches.

`ProfileService.renameProfile({ fromID, toID })` supports both built-in and named profiles under `withPluginLock`: it validates `toID`, rejects collisions and active live turns (`hasLiveTurn`), disposes any idle runtime stack (`disposeProfileStack`), updates `builtin_profile_name` (built-in) or `profiles` key (named, same physical `home`) plus `default_profile` when matched, updates the plugin owner marker, and migrates `sessionBindings` (`renameProfileBindings`) and `healthStore` (`renameBench`).

## Shared conversations directory

`resolvePluginPaths` exposes `sharedConversationsDir` at `$XDG_STATE_HOME/opencode-antigravity-acp/shared/conversations` (default `~/.local/state/opencode-antigravity-acp/shared/conversations`, mode `0700`). `ensureSharedConversationsLink` (`src/plugin/profiles/shared-conversations.ts`) idempotently symlinks `<geminiRoot>/antigravity-cli/conversations` to `sharedConversationsDir` for plugin-managed roots:

- Eligible: built-in profile when `acp_mcp_scope === "managed"`, and named profiles when `acp_gemini_dir` is empty.
- Ineligible (never modified): `acp_mcp_scope === "isolated"`, `acp_mcp_scope === "inherit"`, and explicit non-empty `acp_gemini_dir`. Standalone `agy` CLI sessions under `~/.gemini/antigravity-cli/conversations/` are never touched.

Existing real `conversations/` directories migrate regular files (`.db`, `-wal`, `-shm`) via atomic `linkSync` + `unlinkSync` (with `copyFileSync` using `COPYFILE_EXCL` + `unlinkSync` fallback on `EXDEV`, `EPERM`, `ENOTSUP`, or `ENOSYS`); destination collisions fail with `EEXIST` without overwriting and move to `<geminiRoot>/antigravity-cli/conversations.conflict-backup/<entry>`. Foreign symlinks are preserved fail-open with a `"warn"` diagnostic. Per-profile OAuth tokens (`antigravity-oauth-token-unified`), `conversation_summaries.db`, `aux/settings.json`, and plugin hook bundles remain isolated under each profile's `<geminiRoot>/antigravity-cli/`.

## Dotfile linking

`linkProfileDotfiles` links only exact regular files from the S1-approved allowlist (empty when S1 approved none), skips missing sources, rejects excluded credential paths and symlink-escaping paths, and creates real intermediate directories. Writes through a link reach the real user file.

## Environment construction

Two environment builders separate command classes:

- `buildProfileEnvironment` (auth, login, logout, status, and quota commands) sets `HOME` to the profile home, removes every variable in `S1_BLOCKED_ENV_VARIABLES` (always including `HOME` redirects and credential state variables), retains unrelated host variables, exports `REAL_HOME` naming the real user home, and never falls back to the real `HOME`. `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` is pinned when `isDefaultHome` is false, so non-default profile commands resolve file-based tokens under the profile home only (S8 result). Built-in profile commands keep the real `HOME` and OS keyring login.
- `buildProfileRuntimeEnvironment` (ACP runtime children) keeps the real user `HOME` so shell commands and child CLIs resolve `~`, `$HOME`, and shared caches normally, removes the same S1-blocked variables before setting `HOME` and `REAL_HOME` to the real home, and defaults `XDG_CACHE_HOME` to `<real home>/.cache`, `UV_CACHE_DIR` to `<XDG_CACHE_HOME>/uv`, and `NPM_CONFIG_CACHE` to `<real home>/.npm` unless the host environment explicitly overrides them. Named profiles (`isDefaultHome: false`) pin `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` so file-based token lookup stays active.

`ProfileRuntimeManager.createStack` passes `isDefaultHome: profile.builtin`. With no explicit `acp_gemini_dir`, a named profile derives `mcpScope: "custom"`, `geminiDir: <profile.home>/.gemini`, and `ensureGeminiDir: true`; on agy 1.6.4 with file-token storage pinned, `--gemini-dir` redirects credential lookup as well as conversations, brain, logs, and plugin state (P-20261230-02 spike; `--app-data-dir` is a subpath under `--gemini-dir`, not an independent root). Existing profile data stays at the same `<profile.home>/.gemini` path, so no migration is needed; an explicit `acp_gemini_dir` still wins and keeps the strict missing-directory error, while `ensureGeminiDir` creates only derived/plugin-managed roots. The built-in profile keeps its configured scope (managed default) and OS keyring login under real `HOME`. Named-profile persistent hook bundles (deid, subagent-reporter, policy-enforcer) resolve to the same derived gemini root, and policy-enforcer provisioning never creates a missing explicit `acp_gemini_dir`.

## Settings service

`SettingsService.list` exposes all keys with effective value, default, provenance (`default`/`user`/`project`), channel, applies, editable, risk, and validation state. `save` validates against the registry and compaction parser, rejects unknown/non-editable keys, requires `confirmRisky: true` for `acp_auto_approve: true` or `acp_permission_fallback: "allow"`, writes user config only through `writeUserConfig` at the resolved user config directory (never the project directory), preserves unknown keys, drops obsolete keys, and calls `markRestartPending` for changed spawn-time keys. `migrate` rewrites with `reason: "explicit-migration"`, refuses invalid JSON, and never writes the project file.

## Dashboard RPC (`AntigravityDashboardRpc`)

Exposes `status`, `profiles`, `profileCreate`, `profileSelect`, `profileSetDefault`, `profileDelete`, `profileRename`, `profileRetryAfterReview`, `profileLoginStart`, `profileLoginComplete`, `profileLoginStatus`, `quotaGet`, `settingsList`, `settingsSave`, `migrate`, and `doctor`.

`profileRename` accepts `{ fromID, toID }`, invokes `profiles.renameProfile`, invalidates both `auth` and `quota` caches for `fromID`, `result.previousID`, and `result.profile.id` when `unchanged` is `false`, and returns `{ ok: true, profile, previousID, unchanged, updatedSessions }`. `profileSelect` includes optional `continuedConversation: true` when switching between stacks that participate in `sharedConversationsDir`.

Outputs never include tokens, raw login identity, or backup contents. Every handler output passes through a JSON round-trip at registration so no explicitly-`undefined` key can break the RPC JSON encoder. Missing or unreadable profile homes fail explicitly without creating directories, login completion failures return fixed messages rather than raw stderr, and `accountEmail` (parsed from `agy login --status` when signed in) lives strictly in memory and is returned only on ephemeral TUI RPC payloads, never logged or persisted. Auth status checks are cached in memory per profile for 30s (bypassed with `{ force: true }` and invalidated on login completion, overwrite, retry-after-review, and delete).

Login runs in a single stage under the profile login environment (`HOME=<profile home>`, `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` for named profiles): auxiliary `agy acp` connections pass `--cli_dir_name aux` so they share the primary login while isolating deny-all settings under `<profile.home>/.gemini/antigravity-cli/aux/settings.json` (no `aux-home` second login). Calling `profileLoginStart` on an already-signed-in profile returns `alreadySignedIn: true` (with `accountEmail` when available); passing `force: true` after explicit user confirmation skips that short-circuit and starts a new login to overwrite credentials.

A start RPC keeps its spawned `agy login --no-browser` child alive (one per `profileID`) and the matching complete pastes the authorization code into that same child; a complete with no live pending child fails with "login session expired; start again". Pending-entry cleanup checks entry identity so a superseded complete cannot kill a newer start's replacement child. The start timeout is armed immediately after spawning, and URL capture settles immediately on child `error`, `exit`, or timeout.

## `/antigravity` TUI dashboard contract

The `/antigravity` command resolves the active session id from the host router: on a session route panels act on that session's profile, elsewhere on the default profile. `status` and `profileSelect` reject an empty session id, and the profiles panel refuses session selection when no session is bound. Login RPC rejections surface operation-named alerts with an optional status recheck.

The dashboard menu loops: before each render it refetches `rpc.status` inside a per-action boundary, renders the six areas in contracted order plus `Close`, and returns to the menu after an area completes or cancels. Esc at the main menu exits; `Close` exits. A failed status fetch alerts `Fetch dashboard state failed`, keeps the menu open, and renders `state unavailable` via the `DashboardStatus` discriminated union (`{ available: false }`).

No dashboard dialog ends in a dead end:
- Quota failures offer a direct "Switch profile" select that re-runs `quotaGet` without calling `profileSelect`. Quota and Status panels support in-place refresh, and nested sub-dialogs return cleanly one level on `ESC`.
- Settings editors are Zod-typed (`valueType`, `enumValues`, `optional` on `SettingView`) with a `null` unset sentinel for optional keys; spawn-time settings saves report factually that the saved key stays pending until the profile runtime is recreated.
- Quick switching and footer badges: `showQuickProfilePicker` powers `/ag profile` and footer click actions; `prompt.footer.status` and `home.footer.status` show active/pending profile badges (with optional in-memory `accountEmail`). When `ctx.experimental?.providerUi` is available on the host, the plugin registers `/auth` delegation, `/models` profile-switch actions, and deterministic `onSessionCreated` binding for pending Home profiles; on stock OpenCode hosts, pending selection degrades to the `session.created` event fallback.
- Subagent profile inheritance: `ProfileService.resolveForSession` walks `parentSessionID` (max depth 8, cycle-guarded) so child subagents inherit their ancestor's bound profile and bench state instead of falling back to `default_profile`.
- Profile list, rename, and continuity feedback: built-in profiles render with `(built-in)` (for example `system (built-in) - default`). `showProfiles` offers a `Rename` action for both built-in and named profiles, updates `pendingProfile` when renaming the queued pending profile, notifies `onStateChanged`, and reports success, unchanged no-op, or error feedback. `selectProfileForTarget` displays the shared-session continuity toast when `result.continuedConversation === true` and retains the fresh-session replay toast otherwise.
- Doctor renders through a custom `dialog.show` surface backed by `showWideContent` and an OpenTUI JSX element (`src/tui/view.tsx`, loaded lazily; `@opentui/solid` optional peer dependency, `solid-js` runtime dependency). Doctor states its snapshot timestamp and staleness, offers "Open Settings", "Open Migrate", and "Close", and binds `ctrl+r` to refresh (leaving letter keys free for select search). The tool-exposure section reports loaded config and host capability state content-free.
- Toasts use explicit variants (`success` for verified RPC outcomes, `info` for progress and cancel notices).

E2E note: `script/test-opencode-package.mjs` covers concurrent permission requests and 429 degrade-retry against the synthetic agent. Interactive dashboard settings-save is `NOT PERFORMED` headlessly and covered by `SettingsService` regression tests.
