# ACP Batch 2 Single-Login Profiles, Pre-Turn-1 Binding, and Native Fork TUI Integration Design

- **Date:** 2026-12-30
- **Status:** approved
- **Repositories:** `opencode` fork (Part 1: provider-neutral TUI extension API for `R10`, `R11`) and `opencode-antigravity-acp` (Part 2: `R9`, `R10`, `R11`)
- **PRD:** `~/.config/opencode/docs/product/acp-fork-native-integration/PRD.md`
- **Covers:** R9, R10, R11

## 1. Scope and Sequencing

This specification defines Batch 2 (Workstream B) of the approved
`acp-fork-native-integration` PRD. Product motivation, target users, success
metrics, and non-goals are governed by the PRD and are not repeated here.

Batch 2 spans two repositories delivered in order:

1. **Part 1 (`opencode` fork, branch `tui-provider-ui` based on `origin/dev`):**
   Adds a minimal, provider-neutral experimental TUI extension surface
   (`ctx.experimental.providerUi`) backed by a single new registry module
   (`packages/tui/src/plugin/provider-ui.ts`) plus thin insertions in
   `packages/plugin/src/tui/context.ts`, `packages/tui/src/plugin/api.tsx`,
   `packages/tui/src/component/dialog-integration.tsx`,
   `packages/tui/src/component/dialog-model.tsx`, and
   `packages/tui/src/component/prompt/index.tsx`. Contains zero
   `antigravity-acp`-specific logic or strings.
2. **Part 2 (`opencode-antigravity-acp`, branch `feat/acp-batch2-profile-auth-tui` based on `main`):**
   Switches auxiliary `agy acp` connections to `--cli_dir_name aux` so a single
   primary login authorizes both primary and auxiliary turns (`R9`), supports
   re-login / credential overwrite without deleting credentials first (`R9`),
   adds subagent ancestor-profile inheritance plus pre-Turn-1 pending profile
   selection on Home with deterministic fork binding and best-effort stock
   fallback (`R10`), wires active-profile footer badges (with optional
   in-memory signed-in email display), quick profile picker commands, `/auth`
   delegation, and `/models` profile-switch actions (`R11`), and polishes the
   `/antigravity` (`/ag`) dashboard UX (cached auth status for instant dialog
   open, single-step `ESC` back navigation, in-place Quota refresh button, and
   typed `select` editors for boolean/enum settings).

## 2. Selected Architecture (Approach A)

- **Single login via `--cli_dir_name aux` (`R9`):** Live probes against
  `/usr/bin/agy` verified on both the built-in keyring default profile and a
  file-token-storage named profile (`pro-fadlonudin86`,
  `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`) that spawning:
  ```text
  agy acp --gemini-dir <profile.home>/.gemini --cli_dir_name aux --disable-telemetry
  ```
  authenticates using the profile's single primary OAuth token while loading
  CLI settings and logs from `<profile.home>/.gemini/antigravity-cli/aux/`.
  Deny-all `settings.json` (`AUX_PERMISSIONS_DENY`) written under that `aux/`
  subdirectory blocked `read_file` natively without leaking file content or
  sending a permission prompt, and a canary MCP entry in
  `<gemini-dir>/config/mcp_config.json` did not spawn at initialize. This
  eliminates `aux-home`, the second interactive sign-in stage, and any need to
  copy or link credentials.
- **Provider-neutral fork TUI extension (`R10`, `R11`):** Rather than forcing
  `antigravity-acp` into OpenCode's `credential` table (which would drift
  against `agy`-owned per-HOME tokens and risk mixing auth state) or hardcoding
  `antigravity-acp` inside `packages/tui`, the fork exposes one generic
  `experimental.providerUi` registry on TUI `Plugin.Context`. `DialogIntegration`
  (`/auth`), `DialogModel` (`/models`), and `prompt/index.tsx` (`newSession.gate`)
  consult that registry through thin, rebase-friendly insertions.
- **Graceful stock OpenCode degradation:** All calls to
  `ctx.experimental?.providerUi` are feature-detected. On stock OpenCode hosts,
  single-login (`R9`), footer badges (via existing `prompt.footer.status` and
  `home.footer.status` slots), `/antigravity`, `/ag profile`, and best-effort
  Home pre-selection (`ctx.data.on("session.created")`) all continue to work.

## 3. Part 1 Design: `opencode` Fork (`experimental.providerUi`)

### 3.1 Plugin TUI Contract (`packages/plugin/src/tui/context.ts`)

Add an optional `experimental` surface on `Context` (following the fork rule
that new plugin surfaces start under `experimental`):

```ts
export interface ExperimentalProviderAuthStatus {
  readonly connected: boolean
  readonly summary?: string
  readonly attention?: "warning" | "error"
}

export interface ExperimentalProviderUiRegistration {
  readonly providerID: string
  readonly auth?: {
    readonly id: string
    readonly name: string
    readonly category?: string
    readonly searchText?: string
    readonly status: () => ExperimentalProviderAuthStatus
    readonly run: () => void | Promise<void>
  }
  readonly modelPickerAction?: {
    readonly title: string
    readonly bind?: string
    readonly run: (input: {
      readonly providerID: string
      readonly modelID: string
    }) => void | Promise<void>
  }
  readonly onSessionCreated?: (input: {
    readonly sessionID: string
    readonly model: { readonly providerID: string; readonly modelID: string }
  }) => void | Promise<void>
}

export interface ExperimentalProviderUi {
  register(registration: ExperimentalProviderUiRegistration): () => void
}
```

Expose on `Context`:

```ts
export interface Context {
  // ... existing fields ...
  readonly experimental?: {
    readonly providerUi?: ExperimentalProviderUi
  }
}
```

### 3.2 New Registry Module (`packages/tui/src/plugin/provider-ui.ts`)

Create a self-contained reactive registry module storing active registrations
(backed by a Solid signal/store so `DialogIntegration` and `DialogModel` update
reactively when plugins load, hot-reload, or dispose):

- `register(ownerID, registration)`: stores entry keyed by a unique token and
  returns an idempotent disposer.
- `release(ownerID)`: removes all entries registered by a disposed plugin
  activation (called from `createPluginContext`'s `owned` cleanup list in
  `packages/tui/src/plugin/api.tsx`).
- `authEntries()`: reactive accessor returning registered `auth` descriptors.
- `modelActionFor(providerID)`: reactive lookup returning the latest
  `modelPickerAction` registered for `providerID`, if any.
- `runOnSessionCreated(input)`: sequentially awaits every registered
  `onSessionCreated` callback. Errors propagate to the caller (`newSession.gate`)
  so a failed binding aborts Turn 1 via `newSession.recover` instead of silently
  dispatching on the wrong profile.

### 3.3 Thin Insertions in `packages/tui`

1. **`packages/tui/src/plugin/api.tsx`:** Wire `experimental.providerUi.register`
   to the shared registry and push `release(input.id)` onto `input.owned`.
2. **`packages/tui/src/component/dialog-integration.tsx` (`/auth`):**
   - When `props.integrationID === undefined`, merge `providerUi.authEntries()`
     into `options()` alongside standard integrations, skipping any entry whose
     `id` already exists in the standard integration list; custom entries sort
     under `entry.category ?? "Services"`.
   - Render status using semantic theme tokens only:
     - `gutter`: `✓` in `theme.text.feedback.success.base` when
       `status.connected && !status.attention`.
     - `footer`: `status.summary` (e.g. `work · signed in`, `work · benched`,
       `default · signed out`).
     - `footerColor`: `theme.text.feedback.error.base` when
       `attention === "error"`, `theme.text.feedback.warning.base` when
       `attention === "warning"`, otherwise default muted text.
   - `onSelect`: invokes `entry.run()` (which opens the plugin's Profiles &
     Login menu directly through `ctx.ui.dialog`).
3. **`packages/tui/src/component/dialog-model.tsx` (`/models`):**
   - Add one footer action backed by keymap command
     `model.dialog.provider_action` (default binding `ctrl+p`, configurable via
     keymap, hidden/disabled when the highlighted option's `providerID` has no
     registered `modelPickerAction`).
   - `title`: reads `action.title` dynamically for the highlighted model's
     provider (e.g. `"switch profile"`).
   - `onTrigger(option)`: calls `action.run({ providerID, modelID })`.
4. **`packages/tui/src/component/prompt/index.tsx` (`newSession.gate`):**
   - Inside `newSession.gate = created.request.then(async (info) => { ... })`,
     after `session.environment` completes and before `gate` resolves to allow
     `client.api.session.prompt` / `session.command`:
     ```ts
     await providerUi.runOnSessionCreated({
       sessionID: created.id,
       model: { providerID: selection.providerID, modelID: selection.modelID },
     })
     ```
   - Because `newSession.gate` is already awaited before Turn 1 submits (and
     errors already route to `newSession.recover`), Turn 1 is guaranteed to see
     the bound profile in `ProfileRequestRouter`, and a refused binding (such
     as a newly benched profile) surfaces an explicit toast and restores the
     draft without sending Turn 1 to `default`.

## 4. Part 2 Design: `opencode-antigravity-acp`

### 4.1 R9 — Single-Login Named Profiles via `--cli_dir_name aux`

1. **ACP Connection flag (`src/plugin/acp/connection.ts`):**
   - Extend `AcpConnectionOptions` with optional `cliDirName?: string`.
   - When `cliDirName` is non-empty, pass `--cli_dir_name <cliDirName>` to
     `agy acp` in `buildSpawnArgs`.
2. **Auxiliary Tool Guard (`src/plugin/acp/aux-guard.ts`):**
   - Keep `AUX_PERMISSIONS_DENY` unchanged (`command(*)`, `read_file(*)`,
     `write_file(*)`, `read_url(*)`, `execute_url(*)`, `mcp(*)`).
   - Default `auxGeminiDir(profile)` changes from
     `join(profile.home, "aux-home", ".gemini")` to
     `join(profile.home, ".gemini")` (preserving the test override option).
   - Add `auxCliDirName` (default `"aux"`), writing and re-verifying
     `settings.json` (mode `0600`) at:
     ```text
     <auxGeminiDir>/antigravity-cli/<auxCliDirName>/settings.json
     ```
     (default: `<profile.home>/.gemini/antigravity-cli/aux/settings.json`).
   - Primary settings at `<profile.home>/.gemini/antigravity-cli/settings.json`
     are never modified.
3. **Runtime and Profile Runtime Manager (`src/plugin/acp/runtime.ts`, `src/plugin/profiles/runtime-manager.ts`):**
   - `AcpRuntimeOptions` adds optional `auxCliDirName?: string` (default `"aux"`
     when auxiliary connection spawns).
   - `ProfileRuntimeManager` passes `auxGeminiDir: join(profile.home, ".gemini")`
     and `auxCliDirName: "aux"` to `createAuxiliaryToolGuard` and `AcpRuntime`.
   - `ensureAuxiliaryConnection()` spawns `agy acp` with
     `geminiDir: this.auxGeminiDir` and `cliDirName: this.auxCliDirName`
     (plus `mcpServers: []` on `session/new` and deny-all permission fallback).
   - Works identically across built-in default (OS keyring) and named profiles
     (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`), and across `mcpScope` values
     (`inherit`, `managed`, `isolated`).
4. **Single-Stage Login with Re-Login / Credential Overwrite (`src/plugin/dashboard-rpc.ts`, `src/tui/panels.ts`, `src/plugin/profiles/home.ts`, `src/plugin/profiles/auth.ts`):**
   - Simplify the internal dashboard login RPC from four stage methods
     (`profileLoginPrimaryStart/Complete` + `profileLoginAuxiliaryStart/Complete`)
     to two single-stage methods:
     - `profileLoginStart({ profileID, force?: boolean })` ->
       `{ ok, message, alreadySignedIn?, accountEmail?, url?, manualCommand? }`
     - `profileLoginComplete({ profileID, code })` ->
       `{ ok, message, alreadySignedIn?, accountEmail?, manualCommand? }`
   - **Credential overwrite (`force: true`):** When `profileLoginStart` is
     called with `force !== true` and the profile is already signed in, it
     returns `alreadySignedIn: true` (plus `accountEmail` if available). In
     `showLogin`, instead of stopping immediately, the TUI prompts:
     `"Profile <id> is already signed in [as <email>]. Sign in with a different account to overwrite existing credentials?"`
     On confirmation, the TUI calls `profileLoginStart({ profileID, force: true })`,
     which skips the `alreadySignedIn` short-circuit and spawns
     `agy login --no-browser` directly so the new authorization code overwrites
     the profile's token on completion without needing to delete credentials
     first (and leaving the existing login intact if the user cancels before
     submitting a code). If live verification shows `agy login --no-browser`
     refuses while signed in, `profileLoginStart({ force: true })` may run
     `agy logout` only after that explicit user confirmation.
   - **In-memory auth status cache and email parsing (`src/plugin/profiles/auth.ts`):**
     - `AgyAuthService.status(profileID, opts?: { force?: boolean })` parses the
       signed-in email from `agy login --status` stdout
       (`Signed in as <email> (...)`) into an optional in-memory field
       `accountEmail?: string`.
     - Cache `status` results per `profileID` in memory for a short TTL
       (30 seconds) so opening or looping inside `/antigravity` does not spawn
       `agy login --status` on every menu redraw. Invalidate the profile's
       cache entry immediately on `profileLoginComplete`, `profileLogout`/overwrite,
       `profileRetryAfterReview`, `profileDelete`, and explicit refresh.
     - `accountEmail` is returned only on ephemeral TUI RPC payloads
       (`status`, `profiles`, `profileLoginStatus`, `profileLoginStart/Complete`)
       and is **never** written to logs, diagnostics, config files, or SQLite KV.
   - Remove `aux-home` login helpers (`auxProfileEnv`, `auxLoginStatus`,
     `auxManualLoginCommand`, `ensureAuxHome` usage in login). Existing legacy
     `aux-home/` directories under user profile homes are left untouched on
     disk at runtime and continue to be removed automatically when
     `profileDelete({ deleteHome: true })` deletes `profile.home`.
   - Update `script/test-acp-integration.mjs` and `AGENTS.md` to reflect
     single-stage login.

### 4.2 R10 — Pre-Turn-1 Pending Profile Selection and Subagent Profile Inheritance

1. **Subagent Ancestor-Profile Inheritance (`src/plugin/profiles/service.ts`, `src/v2.ts`):**
   - Extend `ProfileServiceDeps` with an optional resolver:
     `parentSessionID?: (sessionID: string) => Promise<string | undefined>`
     wired in `src/v2.ts` via `ctx.session.get({ sessionID })?.parentID`
     (fail-open to `undefined` when unavailable).
   - In `ProfileService.resolveForSession(sessionID)`: when `sessionID` has no
     direct entry in `sessionBindings`, walk its ancestor chain through
     `parentSessionID` (bounded to max depth 8 and cycle-guarded).
   - The first ancestor with a valid, non-deleted binding in `sessionBindings`
     supplies the inherited profile, which is persisted for `sessionID` and
     returned. If no ancestor is bound, fall back to `default_profile` as
     before.
   - Because inheritance resolves through `ProfileRequestRouter.fetch` ->
     `throwIfBenched`, child subagents running on `antigravity-acp` run under
     the exact same profile (and bench state) as their parent session instead
     of silently leaking onto `default_profile`.

2. **Pending State (`src/tui.ts` + `src/tui/panels.ts`):**
   - Store `{ pendingProfileID?: string }` in `ctx.storage.memory("antigravity.pendingProfile", { initial: {} })`
     so it survives TUI plugin hot reloads while remaining scoped to the local
     TUI window (never leaking across restarts or unrelated windows).
   - Add a `pendingProfile` accessor/mutator to `DashboardContext`:
     - `getPendingProfileID(): string | undefined`
     - `setPendingProfileID(profileID: string | undefined): void`
   - Extend `AntigravityDashboardRpc.profiles` output items with optional
     `bench: Bench.optional()` (or read via `status`) so the TUI can refuse
     queuing a benched profile on Home immediately with the stored bench
     message and appeal URL instead of failing later at Turn 1.
   - When the user triggers `"Select for this session"` (from `/antigravity` ->
     Profiles, `/ag profile`, `/models` switch-profile action, or clicking the
     footer badge) while `currentSessionID === undefined` (Home route):
     - If the target profile is benched, show the refusal alert (`profile-benched`).
     - Otherwise set `pendingProfileID = profile.id` and show a toast:
       `Profile <id> selected for the next Antigravity session.`
     - Do not call `session.create`; abandoning Home leaves zero empty sessions.
   - When `pendingProfileID` is set on Home, the Profiles menu and quick picker
     include a `"Clear pending profile (use default)"` option.
3. **Fork Deterministic Binding (`experimental.providerUi.onSessionCreated`):**
   - Register `onSessionCreated` via `ctx.experimental?.providerUi?.register(...)`:
     - Read `pending = getPendingProfileID()`. If absent, return immediately.
     - If `input.model.providerID !== "antigravity-acp"`, leave `pending`
       untouched and return (so non-ACP sessions never consume or clear a
       queued Antigravity profile).
     - Call `const res = await rpc.profileSelect({ sessionID: input.sessionID, profileID: pending })`.
     - If `res.ok`, clear `pendingProfileID` and refresh badge state.
     - If `!res.ok`, clear or keep `pending` (keep if transient, clear if
       `profile-not-found`; if `profile-benched`, surface bench message) and
       throw `new Error(res.message)` so `newSession.gate` triggers
       `newSession.recover` and never silently falls back to `default`.
4. **Stock OpenCode Fallback:**
   - When `ctx.experimental?.providerUi` is undefined, subscribe to
     `ctx.data.on("session.created", async (event) => { ... })`.
   - When a newly created session is observed while `pendingProfileID` is set
     and the active model is `antigravity-acp`, call `rpc.profileSelect` and
     clear `pendingProfileID`. If `res.ok && res.hadStoredSession`, show an
     informational toast noting that Turn 1 started before binding completed
     and the next turn will run on the selected profile.

### 4.3 R11 — Active-Profile Footer Badge, Quick Picker, `/auth`, and `/models`

1. **Reactive Profile Status Store (`src/tui.ts`):**
   - Maintain a lightweight reactive Solid signal holding the current badge
     snapshot:
     ```ts
     interface BadgeSnapshot {
       profileID: string
       accountEmail?: string
       pending: boolean
       signedIn: boolean
       benched: boolean
     }
     ```
   - Refresh via `rpc.status({ sessionID })` (or resolve `pendingProfileID`
     against `rpc.profiles()` + `rpc.profileLoginStatus` when on Home with a
     pending profile) on:
     - initial setup (when model is `antigravity-acp`),
     - route or active `sessionID` change,
     - active model switching to `antigravity-acp`,
     - any dashboard/picker mutation (`profileSelect`, `profileSetDefault`,
       `profileLoginComplete`, `profileRetryAfterReview`, `profileDelete`,
       `setPendingProfileID`), and
     - `ctx.data.on("session.updated", ...)` for the active session (debounced/deduped;
       no background polling timer).
2. **Footer Badge Slots (`prompt.footer.status` and `home.footer.status`):**
   - Claim both `append: "prompt.footer.status"` and `append: "home.footer.status"`
     via `ctx.ui.slot(...)` (works on both fork and stock OpenCode).
   - Render nothing (`null`) when `ctx.ui.model.current()?.providerID !== "antigravity-acp"`.
   - Render a clickable `<box onMouseUp={openQuickProfilePicker}>` with semantic
     theme tokens only:
     - Normal active session or default on Home: `ag: <profile> (<email>)`
       when `accountEmail` is present and terminal width allows (falling back
       to `ag: <profile>` on narrow widths or when `accountEmail` is absent)
       (`theme.text.muted`).
     - Home with pending profile: `ag: <profile> (next)` or
       `ag: <profile> (<email>, next)` (`theme.text.base`).
     - Benched profile: `ag: <profile> (benched)` (`theme.text.feedback.error.base`).
     - Signed-out profile: `ag: <profile> (signed out)` (`theme.text.feedback.warning.base`).
   - Guard rendering by active route (`home.footer.status` renders only when
     `route.type === "home"`; `prompt.footer.status` renders only when
     `route.type === "session"`) so the badge appears once in each view without
     duplication on Home.
3. **Quick Profile Picker & Slash Commands (`src/tui.ts`, `src/tui/panels.ts`):**
   - Add exported `showQuickProfilePicker(ctx)` in `src/tui/panels.ts`: opens a
     single-step `ui.dialog.select` listing all profiles (showing current,
     default, pending, benched, and `accountEmail` when known) plus
     `"Create profile..."` and (when pending on Home) `"Clear pending profile"`.
     Selecting a profile directly binds the current session or sets
     `pendingProfileID` on Home.
   - Register command `antigravity.profile.switch` in `ctx.keymap.layer`:
     - `title: "Switch Antigravity profile"`
     - `group: "Antigravity"`
     - `palette: true`
     - `slash: { name: "ag-profile", aliases: ["antigravity-profile"] }`
   - Also keep `/antigravity` (alias `/ag`) dashboard command intact; if invoked
     with argument `profile` (`/ag profile`), jump straight into
     `showQuickProfilePicker(ctx)`.
4. **Fork `/auth` and `/models` Registration (`src/tui.ts`):**
   - When `ctx.experimental?.providerUi` is present, register once for
     `providerID: "antigravity-acp"`:
     - `auth`:
       - `id: "antigravity-acp"`, `name: "Antigravity (ACP)"`,
         `category: "Popular"`, `searchText: "antigravity agy gemini google acp profile"`
       - `status()`: reflects live `BadgeSnapshot` (`connected: signedIn && !benched`,
         `summary`: `<profile> · <email>` (or `<profile> · signed in`) /
         `<profile> · benched` / `<profile> · signed out`, `attention`:
         `"error"` if benched, `"warning"` if signed out).
       - `run()`: opens `showProfiles(ctx)` directly (single click to login,
         create profile, select profile, or retry after review).
     - `modelPickerAction`:
       - `title: "switch profile"`
       - `run()`: opens `showQuickProfilePicker(ctx)`.
     - `onSessionCreated`: executes deterministic R10 binding as specified in
       Section 4.2.

### 4.4 `/antigravity` (`/ag`) Dashboard UX & Typed Settings Polish

1. **Fast Dialog Open (No Per-Loop Subprocess Stall):**
   - `showDashboard` uses the in-memory TTL-cached auth status from
     `AgyAuthService` (Section 4.1) so opening `/ag` and returning between
     sub-panels no longer blocks on spawning `/usr/bin/agy login --status` on
     every loop iteration.
   - `showStatus` displays `accountEmail` (when available), offers an explicit
     refresh action (which passes `force: true` to bypass the auth TTL cache),
     and keeps `Retry after review` when benched.
2. **Single-Step `ESC` Back Navigation (`src/tui/panels.ts`):**
   - Wrap `showProfiles` in an outer `while (true)` loop (Profiles list) and
     an inner `while (true)` loop (Actions for selected profile). Pressing
     `ESC` or selecting `Back` inside a profile's action menu returns one level
     to the Profiles list; pressing `ESC` on the Profiles list returns one
     level to the Dashboard main menu.
   - Wrap `showSettings` in a `while (true)` loop so pressing `ESC` (or
     completing an edit) on a single setting key returns one level to the
     Settings list instead of jumping back to the Dashboard main menu.
3. **In-Place Quota Refresh Inside Quota Dialog (`src/tui/panels.ts`):**
   - Replace `showQuota`'s sequential `ui.dialog.alert` followed by a separate
     `ui.dialog.confirm("Refresh quota")` with a single looping
     `ui.dialog.select` dialog that displays:
     - Quota cache freshness header and formatted bucket rows (or error row),
     - In-place actions inside the same dialog: `Refresh quota (bypass 60s cache)`
       (also bound as footer action `r` where supported), `Switch profile`, and
       `Back`.
   - Triggering Refresh re-fetches `rpc.quotaGet({ profileID, force: true })`
     and re-renders the Quota dialog in place without dismissing to a separate
     confirmation popup; `ESC` or `Back` returns cleanly to the Dashboard menu.
4. **Typed Settings Editor Derived from Registry Schema (`src/plugin/config/registry.ts`, `src/plugin/settings-service.ts`, `src/tui/panels.ts`):**
   - Derive editor metadata directly from each key's Zod schema in
     `settings-service.ts` and expose it on `SettingView`:
     ```ts
     valueType: "boolean" | "enum" | "number" | "string" | "string-array"
     enumValues?: readonly string[]
     optional?: boolean
     ```
   - Update `showSettings` to dispatch the input control by `view.valueType`:
     - `boolean` -> `ui.dialog.select` with `true` and `false` (marking current
       value as current).
     - `enum` -> `ui.dialog.select` listing each value from `view.enumValues`
       (plus `(unset)` mapped to `undefined` when `view.optional === true`,
       such as `acp_thought_level`), marking the current value.
     - `number` -> `ui.dialog.prompt` with numeric validation before save.
     - `string-array` -> `ui.dialog.prompt` accepting either a JSON array
       (`["a","b"]`) or comma-separated tokens (`a, b`), converted into
       `string[]` before calling `rpc.settingsSave` (instead of passing a raw
       string that fails Zod validation).
     - `string` -> `ui.dialog.prompt` as before.

## 5. Error Handling, Security, and Invariants

- **Zero credentials in OpenCode DB or logs:** OpenCode never stores `agy`
  OAuth tokens, refresh tokens, or authorization codes. Credentials remain
  owned by `agy` inside each profile's `HOME` (or OS keyring for built-in
  default). The signed-in `accountEmail` parsed from `agy login --status` is
  held strictly in memory for TUI display and is never written to logs,
  diagnostics, config files, SQLite KV, or proposals.
- **No cross-profile credential sharing or copying:** `--cli_dir_name aux`
  shares only a single profile's own `<profile.home>/.gemini` between its own
  primary and auxiliary processes. Distinct profiles remain strictly isolated
  under separate `HOME` directories.
- **No silent profile fallback on error:** If a queued pre-Turn-1 profile
  becomes benched or deleted before Turn 1 submits, `onSessionCreated` fails
  the gate explicitly rather than silently falling back to `default`.
- **Auxiliary tool-free enforcement preserved (S7):** Every auxiliary prompt
  still re-verifies `<profile.home>/.gemini/antigravity-cli/aux/settings.json`
  with `AUX_PERMISSIONS_DENY` (including `mcp(*)`), passes `mcpServers: []`,
  and denies any permission callback.
- **Theme token compliance (`opencode` fork rule):** All TUI status colors use
  semantic tokens (`theme.text.feedback.success.base`,
  `theme.text.feedback.warning.base`, `theme.text.feedback.error.base`,
  `theme.text.base`, `theme.text.muted`) with zero raw `theme.hue` references.

## 6. Affected Files Summary

### Repository 1: `opencode` fork (branch `tui-provider-ui`)
- New: `packages/tui/src/plugin/provider-ui.ts` (reactive registry + tests)
- Edit (thin insertions):
  - `packages/plugin/src/tui/context.ts` (`ExperimentalProviderUi` types on `Context`)
  - `packages/tui/src/plugin/api.tsx` (wire `experimental.providerUi` + cleanup in `owned`)
  - `packages/tui/src/component/dialog-integration.tsx` (merge `providerUi.authEntries()`)
  - `packages/tui/src/component/dialog-model.tsx` (add `model.dialog.provider_action` footer action)
  - `packages/tui/src/component/prompt/index.tsx` (await `providerUi.runOnSessionCreated` in `newSession.gate`)
  - Keymap definition for `model.dialog.provider_action` (where `model.dialog.provider` is defined)

### Repository 2: `opencode-antigravity-acp` (branch `feat/acp-batch2-profile-auth-tui`)
- `src/plugin/acp/connection.ts` (+ `connection.test.ts`): `--cli_dir_name` support
- `src/plugin/acp/aux-guard.ts` (+ `aux-guard.test.ts`): `<profile.home>/.gemini/antigravity-cli/aux/settings.json`
- `src/plugin/acp/runtime.ts` (+ `runtime.test.ts`): `auxCliDirName` wiring on auxiliary connection
- `src/plugin/profiles/runtime-manager.ts` (+ `runtime-manager.test.ts`): pass `auxGeminiDir` + `auxCliDirName: "aux"`
- `src/plugin/profiles/auth.ts` (+ `auth.test.ts`): parse `accountEmail` in memory from `agy login --status`, add short-TTL in-memory status cache with explicit invalidation
- `src/plugin/profiles/service.ts` (+ `service.test.ts`) + `src/v2.ts`: subagent ancestor-profile inheritance via `parentSessionID` resolver
- `src/plugin/settings-service.ts` (+ `settings-service.test.ts`): derive `valueType`, `enumValues`, and `optional` metadata from Zod registry schemas
- `src/plugin/dashboard-rpc.ts` (+ `dashboard-rpc.test.ts`): single-stage `profileLoginStart({ profileID, force? })`/`Complete`, `accountEmail` ephemeral field, cache invalidation on mutations, and per-profile bench status
- `src/tui/panels.ts` (+ `panels.test.ts`): single-stage `showLogin` with overwrite confirmation, nested `while (true)` single-step `ESC` navigation, in-place Quota refresh/switch dialog, typed `boolean`/`enum`/`string-array` Settings editor, Home pending profile handling, and `showQuickProfilePicker`
- `src/tui.ts` (+ `tui.test.ts`): pending profile memory state, reactive `BadgeSnapshot` (with narrow-width `accountEmail` formatting), footer slot badges, `/ag profile` + `/ag-profile`, `experimental.providerUi` registration, and stock `session.created` fallback
- `script/test-acp-engine.ts`, `script/test-acp-integration.mjs`, `AGENTS.md`, `docs/ARCHITECTURE.md`

## 7. Verification and E2E Strategy

1. **Fork `opencode` (`Part 1`):**
   - Unit/TUI tests covering `provider-ui.ts` registration/release lifecycle,
     `DialogIntegration` merging/rendering/delegation, `DialogModel` footer
     action visibility/triggering, and `newSession.gate` awaiting
     `onSessionCreated` (both success and error recovery paths).
   - `bun run check` from monorepo root and `fork-check` CI green.
2. **Plugin `opencode-antigravity-acp` (`Part 2`):**
   - Unit tests for `--cli_dir_name`, `aux-guard` path and idempotency,
     `runtime-manager`, `auth.ts` email parsing and TTL cache invalidation,
     `ProfileService` ancestor-profile inheritance (direct parent, nested
     ancestor, cycle guard, deleted ancestor fallback), single-stage login RPCs
     including `force: true` credential overwrite, pending Home profile
     selection and clearing, fork gate binding vs stock `session.created`
     fallback, nested `ESC` navigation loops, in-place Quota refresh dialog,
     typed `boolean`/`enum`/`string-array` Settings controls, and footer badge
     state/email formatting.
   - `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py`
     green.
3. **Live E2E Verification:**
   - Extend `script/test-acp-engine.ts` with an `aux-single-login` check
     verifying that an auxiliary turn using `--cli_dir_name aux` succeeds using
     the single primary login while `read_file` and `mcp(*)` remain blocked.
   - Interactive live TUI check (via `bun run dev:live` or rebuilt fork +
     rebuilt plugin): verify single-stage login on a named profile, Home
     pending profile binding on Turn 1, footer badge updates, `/auth`
     delegation, and `/models` switch-profile action.

## 8. Open Items / Revision Notes

- Approved 2026-12-30 with subagent ancestor-profile inheritance (`R10`),
  re-login credential overwrite (`R9`), in-memory `accountEmail` display,
  auth-status TTL cache, nested single-step `ESC` navigation, in-place Quota
  refresh dialog, and Zod-derived typed Settings controls.

