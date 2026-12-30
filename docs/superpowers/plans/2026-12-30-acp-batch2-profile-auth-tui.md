# ACP Batch 2 Single-Login Profiles, Pre-Turn-1 Binding, and Native Fork TUI Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver single-login named profiles via `--cli_dir_name aux` (`R9`), pre-Turn-1 Home profile binding with subagent ancestor-profile inheritance (`R10`), native fork TUI `/auth` + `/models` + active-profile footer badges with in-memory signed-in email display (`R11`), and `/antigravity` (`/ag`) dashboard UX polish (cached auth status, single-step `ESC`, in-place Quota refresh, typed Settings controls).

**Architecture:** Delivered across two repositories in order: Part 1 adds a single provider-neutral `experimental.providerUi` registry module plus thin insertions in `opencode` fork (`packages/plugin`, `packages/tui`); Part 2 updates `opencode-antigravity-acp` to spawn auxiliary sessions with `--cli_dir_name aux`, add ancestor inheritance + single-stage overwrite login + auth TTL cache + typed setting metadata, and wire the TUI slots, pickers, and `experimental.providerUi` registration with full stock OpenCode fallback.

**Tech Stack:** TypeScript (`strict`, `verbatimModuleSyntax`, Bun/SolidJS in `opencode` fork; Vitest 3 / Zod v4 / Node ESM in `opencode-antigravity-acp`), ACP JSON-RPC over stdio (`agy acp`).

**Spec:** `docs/superpowers/specs/2026-12-30-acp-batch2-profile-auth-tui-design.md` (PRD: `~/.config/opencode/docs/product/acp-fork-native-integration/PRD.md`; Covers: `R9`, `R10`, `R11`).

## Global Constraints

- Zero `antigravity-acp`-specific logic or strings in the `opencode` fork; all fork additions sit under `experimental.*` as new-file services plus thin localized insertions (`bun run check` + `fork-check` green).
- Do not add a new global keybind to `packages/tui/src/config/keybind.ts` (avoids Rust `cli-rs` keymap fixture churn); use `DialogSelect`'s inline `bind` (`"ctrl+p"`) for the `/models` footer action.
- Zero OAuth tokens, refresh tokens, or authorization codes in OpenCode DB, config, or logs. `accountEmail` parsed from `agy login --status` stays strictly in memory for TUI display and is never written to logs, diagnostics, config files, SQLite KV, or proposals.
- Auxiliary sessions must preserve S7 tool-free enforcement (`AUX_PERMISSIONS_DENY` including `mcp(*)` written to `<profile.home>/.gemini/antigravity-cli/aux/settings.json` with mode `0600`, plus `mcpServers: []`).
- Legacy `<profile.home>/aux-home` directories are left untouched at runtime and removed only on explicit `profileDelete({ deleteHome: true })`.
- All TUI status colors use semantic theme tokens (`theme.text.feedback.*`, `theme.text.base`, `theme.text.muted`) with zero raw `theme.hue` references.
- In `opencode-antigravity-acp`: extensionless relative imports, no semicolons, double quotes, `import type`, no `as any`/`@ts-ignore`/`empty catch`/`console.log(` in `src/`. Unset `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` when running tests and `scripts/verify_pipeline.py`.
- Keep `npm run build` manual (operator-driven) unless explicitly requested.

## Review Focus

1. **Pending Home profile becomes benched or deleted before Turn 1 submits:** `onSessionCreated` must reject inside `newSession.gate` so `newSession.recover` surfaces the bench/missing error and preserves the draft instead of silently dispatching Turn 1 on `default` (pinned in Tasks 2 and 9).
2. **Non-ACP Turn 1 from Home while an Antigravity pending profile is queued:** Submitting a prompt on `nvidia/...` or `openai/...` must neither bind nor clear `pendingProfileID`; the queued profile stays ready for the next `antigravity-acp` session (pinned in Task 9).
3. **Subagent ancestor cycle or deleted ancestor profile in `ProfileService.resolveForSession`:** Ancestor walk must bound depth (max 8) and track visited IDs so a cycle cannot hang, and a deleted ancestor profile falls back cleanly to `default_profile` (pinned in Task 5).
4. **User cancels mid-way during overwrite re-login (`force: true`):** Cancelling the code prompt must kill the pending `agy login --no-browser` child and leave the previously signed-in credentials intact (pinned in Task 7).
5. **Narrow terminal footer badge + duplicate badge on Home:** On Home, only `home.footer.status` renders (never both `home.footer.status` and `prompt.footer.status`); on narrow widths (`< 96` cols), `accountEmail` is omitted so `ag: <profile>` never truncates surrounding controls (pinned in Task 9).

---

## Part 1: `opencode` Fork (`branch: tui-provider-ui` from `origin/dev`)

### Task 1: Fork `experimental.providerUi` Types and Reactive Registry

**Files:**
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/plugin/src/tui/context.ts`
- Create: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/tui/src/plugin/provider-ui.ts`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/tui/src/plugin/api.tsx`
- Test: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/tui/test/plugin-provider-ui.test.ts`

**Interfaces:**
- Consumes: `Context` in `packages/plugin/src/tui/context.ts`, `createPluginContext` and `owned` disposal array in `packages/tui/src/plugin/api.tsx`.
- Produces:
  - Exported types `ExperimentalProviderAuthStatus`, `ExperimentalProviderUiRegistration`, `ExperimentalProviderUi` on `@opencode/plugin/tui/context` and optional `Context.experimental?.providerUi`.
  - Module `packages/tui/src/plugin/provider-ui.ts` exporting `createProviderUiRegistry()` and singleton `providerUiRegistry` with `register(ownerID, registration): () => void`, `release(ownerID): void`, `authEntries()`, `modelActionFor(providerID)`, `runOnSessionCreated(input)`.

- [ ] **Step 1: Write failing unit tests in `packages/tui/test/plugin-provider-ui.test.ts`**
  Cover: registering auth/modelPickerAction/onSessionCreated entries; idempotent disposer removal; `release(ownerID)` removing only that owner's entries (hot-reload cleanup); `modelActionFor(providerID)` returning latest entry; `runOnSessionCreated` awaiting callbacks sequentially and propagating thrown errors.
- [ ] **Step 2: Run test to verify failure**
  Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/tui && test-gate bun test test/plugin-provider-ui.test.ts`
  Expected: FAIL (`Cannot find module '../src/plugin/provider-ui'`).
- [ ] **Step 3: Add `ExperimentalProviderUi` types to `packages/plugin/src/tui/context.ts`, create `packages/tui/src/plugin/provider-ui.ts`, and wire `experimental.providerUi` + `owned` cleanup in `packages/tui/src/plugin/api.tsx`**
  Back the registry with a Solid signal (`createSignal<readonly Entry[]>([])`) so `DialogIntegration` and `DialogModel` react automatically to register/dispose.
- [ ] **Step 4: Run test to verify pass**
  Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/tui && test-gate bun test test/plugin-provider-ui.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit in `opencode` fork (`tui-provider-ui`)**
  Commit message: `feat(tui): add experimental providerUi plugin registry`

### Task 2: Fork `/auth`, `/models`, and `newSession.gate` Thin Insertions

**Files:**
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/tui/src/component/dialog-integration.tsx`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/tui/src/component/dialog-model.tsx`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/tui/src/component/prompt/index.tsx`
- Test: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/tui/test/plugin-provider-ui.test.ts`

**Interfaces:**
- Consumes: `providerUiRegistry` (`authEntries`, `modelActionFor`, `runOnSessionCreated`) from Task 1.
- Produces:
  - `DialogIntegration` merges `providerUiRegistry.authEntries()` (skipping IDs already present in standard integrations), displays semantic `theme.text.feedback.*` status/gutter, and invokes `entry.run()` on select.
  - `DialogModel` adds an inline-bound footer action (`bind: action.bind ?? "ctrl+p"`, `title: action.title`, shown only when `modelActionFor(option.providerID)` exists) that invokes `action.run({ providerID, modelID })`.
  - `prompt/index.tsx` awaits `providerUiRegistry.runOnSessionCreated({ sessionID: created.id, model: { providerID: selection.providerID, modelID: selection.modelID } })` inside `newSession.gate` before Turn 1 prompt/command dispatch; rejections flow into `newSession.recover`.

- [ ] **Step 1: Write failing tests covering helper/integration behavior**
  Add pure helper tests (exported `mergeProviderAuthOptions` / `providerModelAction` and a `newSession.gate` sequencing test verifying `runOnSessionCreated` settles before Turn-1 send and rejects into `recover` on error).
- [ ] **Step 2: Run test to verify failure**
  Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/tui && test-gate bun test test/plugin-provider-ui.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Apply thin localized insertions in `dialog-integration.tsx`, `dialog-model.tsx`, and `prompt/index.tsx`**
  Use semantic theme tokens only (`theme.text.feedback.success.base`, `theme.text.feedback.warning.base`, `theme.text.feedback.error.base`). Keep each insertion <= 25 lines.
- [ ] **Step 4: Run TUI tests and monorepo check**
  Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/tui && test-gate bun test test/plugin-provider-ui.test.ts && cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode && "$HOME/.scripts/lowprio" -- bun run check`
  Expected: PASS.
- [ ] **Step 5: Commit in `opencode` fork (`tui-provider-ui`)**
  Commit message: `feat(tui): integrate experimental providerUi in auth, model picker, and session gate`

---

## Part 2: `opencode-antigravity-acp` (`branch: feat/acp-batch2-profile-auth-tui` from `main`)

### Task 3: Single-Login Auxiliary Transport (`--cli_dir_name aux`, R9)

**Files:**
- Modify: `src/plugin/acp/connection.ts`
- Modify: `src/plugin/acp/aux-guard.ts`
- Modify: `src/plugin/acp/runtime.ts`
- Modify: `src/plugin/profiles/runtime-manager.ts`
- Test: `src/plugin/acp/connection.test.ts`, `src/plugin/acp/aux-guard.test.ts`, `src/plugin/acp/runtime.test.ts`, `src/plugin/profiles/runtime-manager.test.ts`

**Interfaces:**
- Consumes: `AUX_PERMISSIONS_DENY`, `AcpConnectionOptions`, `AcpRuntimeOptions`, `ProfileRuntimeManager`.
- Produces:
  - `AcpConnectionOptions.cliDirName?: string` -> emits `--cli_dir_name <name>` when non-empty.
  - `CreateAuxiliaryToolGuardOptions.auxCliDirName?: string` (default `"aux"`); writes mode-`0600` deny-all `settings.json` at `<auxGeminiDir>/antigravity-cli/<auxCliDirName>/settings.json` where default `auxGeminiDir(profile)` is `join(profile.home, ".gemini")`.
  - `AcpRuntimeOptions.auxCliDirName?: string` forwarded to `AcpConnection.spawn` in `ensureAuxiliaryConnection()`.
  - `ProfileRuntimeManager` wires `auxGeminiDir = join(profile.home, ".gemini")` and `auxCliDirName = "aux"`.

- [ ] **Step 1: Write/update failing unit tests across `connection.test.ts`, `aux-guard.test.ts`, `runtime.test.ts`, and `runtime-manager.test.ts`**
  Assert: `--cli_dir_name aux` appears in spawned args; `aux-guard` writes `<profile.home>/.gemini/antigravity-cli/aux/settings.json` (leaving `<profile.home>/.gemini/antigravity-cli/settings.json` untouched); `runtime-manager` points aux at `<profile.home>/.gemini` + `auxCliDirName: "aux"`; `AUX_PERMISSIONS_DENY` still includes `mcp(*)`.
- [ ] **Step 2: Run targeted tests to confirm failure**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/acp/connection.test.ts src/plugin/acp/aux-guard.test.ts src/plugin/acp/runtime.test.ts src/plugin/profiles/runtime-manager.test.ts`
  Expected: FAIL on new assertions.
- [ ] **Step 3: Implement `--cli_dir_name` and `<profile.home>/.gemini/antigravity-cli/aux/settings.json` across the 4 source files**
- [ ] **Step 4: Run targeted tests to confirm pass**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/acp/connection.test.ts src/plugin/acp/aux-guard.test.ts src/plugin/acp/runtime.test.ts src/plugin/profiles/runtime-manager.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit**
  Commit message: `feat(acp): use --cli_dir_name aux so auxiliary sessions share primary login`

### Task 4: In-Memory Auth Status TTL Cache and Email Parsing (`auth.ts`)

**Files:**
- Modify: `src/plugin/profiles/auth.ts`
- Test: `src/plugin/profiles/auth.test.ts`

**Interfaces:**
- Consumes: `runCommand`, `ProfileInfo`, `buildProfileEnvironment`.
- Produces:
  - `AgyAuthStatus = { signedIn: boolean; message: string; accountEmail?: string }`
  - `AgyAuthService.status(profileID: string, opts?: { force?: boolean }): Promise<AgyAuthStatus>` (30s default in-memory TTL cache, injectable `now?: () => number` and `statusCacheTtlMs?: number` on `AgyAuthServiceDeps`).
  - `AgyAuthService.invalidate(profileID?: string): void` to clear one or all cached statuses on mutation.
  - Pure helper `parseSignedInEmail(output: string): string | undefined` matching `Signed in as <email>` (never logged or persisted).

- [ ] **Step 1: Write failing tests in `src/plugin/profiles/auth.test.ts`**
  Cover: parsing `Signed in as user@example.com (Google OAuth).` into `accountEmail`; omitting `accountEmail` when signed out or unrecognized; returning cached result within 30s without re-spawning `agy login --status`; bypassing cache when `force: true` or after TTL expires or after `invalidate(profileID)`; confirming `accountEmail` is never written to logs.
- [ ] **Step 2: Run test to verify failure**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/profiles/auth.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement `parseSignedInEmail`, TTL cache, `force` option, and `invalidate` in `src/plugin/profiles/auth.ts`**
- [ ] **Step 4: Run test to verify pass**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/profiles/auth.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit**
  Commit message: `feat(profiles): cache auth status in memory and parse account email`

### Task 5: Subagent Ancestor-Profile Inheritance (`R10`)

**Files:**
- Modify: `src/plugin/profiles/service.ts`
- Modify: `src/v2.ts`
- Test: `src/plugin/profiles/service.test.ts`

**Interfaces:**
- Consumes: `ProfileServiceDeps`, `SessionProfileStore`, `ctx.session.get` in `src/v2.ts`.
- Produces:
  - `ProfileServiceDeps.parentSessionID?: (sessionID: string) => Promise<string | undefined>` (wired in `src/v2.ts` via `ctx.session.get({ sessionID })?.parentID`, fail-open on error).
  - Updated `ProfileService.resolveForSession(sessionID)`: when unbound, walks ancestors via `parentSessionID` (max depth 8, cycle-guarded with `visited` set), inherits and persists the first valid bound ancestor profile, and falls back to `default_profile` if none exists or the ancestor's profile was deleted.

- [ ] **Step 1: Write failing tests in `src/plugin/profiles/service.test.ts`**
  Cover: direct child inherits parent's named profile and persists binding; grandchild inherits grandparent's profile when intermediate parent is unbound; cycle (`A -> B -> A`) terminates safely and falls back to `default_profile`; depth > 8 terminates cleanly; deleted ancestor profile falls back to `default_profile`; resolver error fails open to `default_profile`.
- [ ] **Step 2: Run test to verify failure**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/profiles/service.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement bounded ancestor inheritance in `src/plugin/profiles/service.ts` and wire `parentSessionID` in `src/v2.ts`**
- [ ] **Step 4: Run test to verify pass**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/profiles/service.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit**
  Commit message: `feat(profiles): inherit parent session profile for child subagents`

### Task 6: Zod-Derived Typed Settings Metadata (`settings-service.ts`)

**Files:**
- Modify: `src/plugin/settings-service.ts`
- Test: `src/plugin/settings-service.test.ts`

**Interfaces:**
- Consumes: `SETTINGS` Zod schemas in `src/plugin/config/registry.ts`.
- Produces:
  - Extended `SettingView` fields:
    - `valueType: "boolean" | "enum" | "number" | "string" | "string-array"`
    - `enumValues?: readonly string[]`
    - `optional?: boolean`
  - Helper `describeSettingType(schema: z.ZodType)` unwrapping `ZodDefault`/`ZodOptional` cleanly in Zod v4.

- [ ] **Step 1: Write failing tests in `src/plugin/settings-service.test.ts`**
  Assert exact `valueType`, `enumValues`, and `optional` across representative keys: `acp_sandbox` (`boolean`), `acp_compaction_strategy` (`enum`, `["in-place", "aux"]`), `acp_thought_level` (`enum`, `["low", "medium", "high", "xhigh"]`, `optional: true`), `acp_idle_ms` (`number`), `agy_path` (`string`), `acp_mcp_include` (`string-array`).
- [ ] **Step 2: Run test to verify failure**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/settings-service.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement `describeSettingType` and populate fields in `SettingsService.list()`**
- [ ] **Step 4: Run test to verify pass**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/settings-service.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit**
  Commit message: `feat(settings): expose schema-derived valueType and enumValues on SettingView`

### Task 7: Single-Stage Login RPC with Overwrite, Bench Info, and Cache Invalidation (`dashboard-rpc.ts`)

**Files:**
- Modify: `src/plugin/dashboard-rpc.ts`
- Modify: `src/plugin/profiles/home.ts` (remove unused `ensureAuxHome` if knip flags it)
- Test: `src/plugin/dashboard-rpc.test.ts`, `src/plugin/profiles/home.test.ts`

**Interfaces:**
- Consumes: `AgyAuthService` (`status(id, { force? })`, `invalidate(id?)`), `ProfileService`, `ProfileHealthService`, `ProfileRequestRouter`.
- Produces:
  - `AntigravityDashboardRpc` updates:
    - `status`: accepts `{ sessionID?: string; force?: boolean }`; `login` includes optional `accountEmail?: string`.
    - `profiles`: each profile entry includes optional `bench?: Bench` and optional `accountEmail?: string` (from cached auth status, without blocking on uncached spawn unless requested, or cached status lookup).
    - `profileLoginStart`: `{ profileID: string; force?: boolean }` -> `{ ok, message, alreadySignedIn?, accountEmail?, url?, manualCommand? }` (`force: true` bypasses `alreadySignedIn` short-circuit so a new sign-in overwrites existing credentials; cancelling/killing cleans up `pendingLogins` without losing prior credentials).
    - `profileLoginComplete`: `{ profileID: string; code: string }` -> `{ ok, message, alreadySignedIn?, accountEmail?, manualCommand? }` (invalidates auth cache on completion).
    - `profileLoginStatus`: accepts `{ profileID: string; force?: boolean }` -> `{ signedIn, message, accountEmail? }`.
    - Remove `profileLoginAuxiliaryStart` and `profileLoginAuxiliaryComplete` (and `profileLoginPrimary*` renamed to `profileLoginStart`/`Complete`).
    - Invalidate auth cache on `profileRetryAfterReview` and `profileDelete`.

- [ ] **Step 1: Update and add failing tests in `src/plugin/dashboard-rpc.test.ts`**
  Cover: `profileLoginStart` returning `alreadySignedIn: true` + `accountEmail` when `force` is false/omitted; `profileLoginStart({ profileID, force: true })` spawning `agy login --no-browser` and returning URL even when already signed in; `profileLoginComplete` exchanging code and invalidating auth cache; `status({ force: true })` bypassing cache; `profiles` returning per-profile `bench`; removing obsolete auxiliary login tests.
- [ ] **Step 2: Run test to verify failure**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/dashboard-rpc.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Refactor `src/plugin/dashboard-rpc.ts` (and clean unused `ensureAuxHome` export if flagged by knip)**
- [ ] **Step 4: Run test to verify pass**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/dashboard-rpc.test.ts src/plugin/profiles/home.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit**
  Commit message: `feat(rpc): simplify profile login to single-stage with overwrite and cached status`

### Task 8: Dashboard Panels Polish — Single-Step `ESC`, Overwrite Login, In-Place Quota Refresh, Typed Settings, and Quick Picker (`panels.ts`)

**Files:**
- Modify: `src/tui/panels.ts`
- Test: `src/tui/panels.test.ts`

**Interfaces:**
- Consumes: Updated `AntigravityDashboardRpc` (Task 7), `SettingView` metadata (Task 6).
- Produces:
  - Extended `DashboardContext` with optional `pendingProfile?: { get(): string | undefined; set(id: string | undefined): void }` and `onStateChanged?: () => void`.
  - `showLogin`: single-stage flow; on `alreadySignedIn`, asks confirmation to overwrite credentials (`force: true`).
  - `showProfiles`: nested `while (true)` loops (Profiles list <-> Profile actions) so `ESC` steps back one level; displays `accountEmail` and `bench` state; handles Home pending profile selection (refusing benched targets immediately) and `"Clear pending profile"`.
  - `showQuota`: single looping `ui.dialog.select` showing bucket rows plus in-place `Refresh quota` (with footer action `bind: "r"`), `Switch profile`, and `Back` — zero post-close confirm popup.
  - `showSettings`: `while (true)` loop (Settings list <-> Edit key) with `ui.dialog.select` for `boolean`/`enum` (including `(unset)` for optional enums) and JSON/comma-separated parsing for `string-array`.
  - `showStatus`: displays `accountEmail` and offers `Refresh status` (`force: true`).
  - Exported `showQuickProfilePicker(ctx)` for single-step profile switching from footer badge, `/ag profile`, `/ag-profile`, and `/models`.

- [ ] **Step 1: Write/update failing tests in `src/tui/panels.test.ts`**
  Cover: single-stage login + overwrite confirmation flow; `ESC` from Profile Actions returning to Profiles list (and second `ESC` returning to Dashboard); `ESC` from Settings edit returning to Settings list; Quota in-place refresh loop without separate confirm dialog; `boolean`, `enum`, optional `enum` `(unset)`, and `string-array` setting editors; Home pending profile set/clear and benched refusal; `showQuickProfilePicker`.
- [ ] **Step 2: Run test to verify failure**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/tui/panels.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement panel updates in `src/tui/panels.ts`**
- [ ] **Step 4: Run test to verify pass**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/tui/panels.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit**
  Commit message: `feat(tui): polish dashboard navigation, in-place quota refresh, overwrite login, and typed settings`

### Task 9: TUI Entrypoint — Footer Badges, Pending Profile Gate, Fork `/auth` & `/models` Registration, and Stock Fallback (`tui.ts`)

**Files:**
- Modify: `src/tui.ts`
- Test: `src/tui.test.ts`

**Interfaces:**
- Consumes: `showDashboard`, `showProfiles`, `showQuickProfilePicker`, `DashboardContext` (Task 8), `ctx.storage.memory`, `ctx.ui.slot`, `ctx.ui.model.current`, `ctx.data.on`, and optional `ctx.experimental?.providerUi` (Task 1).
- Produces:
  - Reactive `BadgeSnapshot` helper + formatting (`formatProfileBadge(snapshot, width)` handling normal, `(next)`, `(benched)`, `(signed out)`, and narrow-width email omission at `< 96` cols).
  - Route-guarded `prompt.footer.status` (Session only) and `home.footer.status` (Home only) slot claims visible only when `ctx.ui.model.current()?.providerID === "antigravity-acp"`, clickable to open `showQuickProfilePicker`.
  - Commands `/ag` / `/antigravity` (supporting `/ag profile` shorthand) and `/ag-profile` / `/antigravity-profile`.
  - Fork `ctx.experimental?.providerUi?.register(...)` wiring `/auth` -> `showProfiles`, `/models` -> `showQuickProfilePicker`, and `onSessionCreated` -> deterministic `rpc.profileSelect` (leaving pending untouched on non-ACP models; throwing on refusal so `newSession.recover` catches it).
  - Stock OpenCode fallback via `ctx.data.on("session.created", ...)` with race toast when `hadStoredSession: true`.

- [ ] **Step 1: Write failing tests in `src/tui.test.ts`**
  Cover: `formatProfileBadge` across normal/pending/benched/signed-out and narrow vs wide terminals; route-guard preventing duplicate Home badge; badge hidden for non-ACP models; `experimental.providerUi.register` wiring for `/auth`, `/models`, and `onSessionCreated` (ACP binds + clears, non-ACP keeps pending, benched error throws); stock fallback `session.created` binding + race toast.
- [ ] **Step 2: Run test to verify failure**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/tui.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement updates in `src/tui.ts`**
- [ ] **Step 4: Run test to verify pass**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/tui.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit**
  Commit message: `feat(tui): add active-profile footer badge, pre-Turn-1 binding, and fork auth/model picker hooks`

### Task 10: Live Engine E2E Check, Docs Parity, and Full Verification

**Files:**
- Modify: `script/test-acp-engine.ts`
- Modify: `script/test-acp-integration.mjs`
- Modify: `AGENTS.md`
- Modify: `docs/ARCHITECTURE.md`
- Modify: `~/.config/opencode/docs/superpowers/INDEX.md` (in scoped repo worktree, recording Batch 1.5 + Batch 2 specs/status)

**Interfaces:**
- Consumes: All Part 1 & Part 2 deliverables.
- Produces:
  - New `aux-single-login` check in `script/test-acp-engine.ts` driving `AcpTransport` with `--cli_dir_name aux` on the signed-in `agy` binary and asserting: (1) aux turn succeeds with single primary login, (2) `read_file` is blocked, (3) `mcp(*)` is blocked.
  - Updated `script/test-acp-integration.mjs`, `AGENTS.md`, and `docs/ARCHITECTURE.md` removing the obsolete two-stage `aux-home` login instructions and documenting single-stage login + `--cli_dir_name aux`.

- [ ] **Step 1: Add `aux-single-login` check to `script/test-acp-engine.ts` and update `script/test-acp-integration.mjs`, `AGENTS.md`, and `docs/ARCHITECTURE.md`**
- [ ] **Step 2: Run full verification pipeline**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE "$HOME/.scripts/lowprio" -- python3 scripts/verify_pipeline.py --no-cache`
  Expected: PASS (`npm test`, `typecheck`, `typecheck:scripts`, `knip`, `source hygiene check`, `doc drift check`).
- [ ] **Step 3: Run live engine smoke check `aux-single-login`**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE "$HOME/.npm/_npx/fd45a72a545557e9/node_modules/.bin/tsx" script/test-acp-engine.ts aux-single-login`
  Expected: `PASS` (or explicit `NOT PERFORMED` with blocker if no signed-in `agy`).
- [ ] **Step 4: Sync CodeGraph and commit**
  Run: `codegraph sync .`
  Commit message: `test(acp): add aux-single-login engine check and update Batch 2 docs`

