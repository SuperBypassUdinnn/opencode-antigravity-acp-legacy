# Dashboard UI Polish, Combined Login, and Verification URL Plan

**Branch:** `feat/acp-dashboard-ui-polish` (base: `main` `1d530f6`)
**Scope:** `opencode-antigravity-acp` only (no changes required in the `opencode` fork)

## Goals

1. **Uniform dialog card design:** Match the host `DialogLayout` (`paddingLeft={3}`, `paddingRight={3}`, `paddingTop={1}`, `paddingBottom={1}`, `gap={1}`, title `text.base`, body and `esc` `text.muted`, edge-to-edge raised footer band `background.raised.high`, right-aligned action items with `text.base` title and `text.muted` keybind). Use `ui.dialog.show` custom cards for all plugin dashboard dialogs (Status, Quota, Doctor, Alerts, Confirms, Prompts, Migrate, Combined Login, Verification) without negative margins so both TS and Rust hosts render them identically.
2. **Remove redundant Close controls:** Drop `{ bind: "escape", title: "Close" }` from `showDashboard`, `showAccounts`, and `showSettings`, and remove `esc close` text from `showStatus`, `showQuota`, and `showDoctor`. The top-right `esc` header label remains.
3. **Automatic vertical centering:** Set `centered: true` on `showKeyedInfoDialog` and on all `dialog.select` / `dialog.alert` / `dialog.confirm` calls through a central helper (`openSelectDialog`). For prompts and confirms, custom `ui.dialog.show` cards bypass the Rust host restriction against `ui.dialog.set({ centered: true })` on native `prompt`.
4. **Status email identity and clean copywriting:**
   - Pass `accountEmail` into `pickAccount(defaultAccount, ...)` and `pickAccount(activeAccount, ...)` in the `status` RPC so Status shows the account email instead of the 8-character UUID prefix.
   - Remove duplicate `- signed in` suffix on Status and `recheckLoginStatus`.
   - Fix `showReauth` overwrite confirmation (`Account <label> is already signed in. Sign in again to overwrite existing credentials?`).
   - Tighten `deleteAccountAction` copy so the email is not repeated unnecessarily.
5. **Settings clarity and Advanced submenu:**
   - Keep key `agy_path` (no breaking rename); clarify its description in `registry.ts` (and regenerate `assets/antigravity.schema.json` and `docs/SETTINGS.md`) plus add a prompt hint in `formatSettingPromptDescription`.
   - Move 7 rarely edited keys (`acp_min_version`, `acp_tool_narration`, `acp_mcp_scope`, `acp_gemini_dir`, `acp_native_subagent_allowlist`, `acp_native_shell_allowlist`, `acp_revert_max_forks_per_process`) into an `Advanced settings...` submenu inside `showSettings` without changing the v3 JSON schema.
6. **Combined login card with auto-open browser and URL copy:**
   - Combine the sign-in URL view and authorization code input into a single centered custom card (`renderLoginCodeView`).
   - Auto-open the sign-in URL in the default browser (fail-open via `xdg-open` / `open` / `cmd /c start`) when the card opens.
   - Bind BOTH `alt+c` (`(meta || option) && name.toLowerCase() === "c"`) and `ctrl+shift+c` (`ctrl && shift && name.toLowerCase() === "c"`) in both input `onKeyDown` and dialog `useKeyboard` to copy the URL to the clipboard (fail-open via `wl-copy` / `xclip` / `xsel` / `pbcopy` / `clip.exe`), showing inline copy feedback.
   - Press `enter` to submit, `esc` to cancel (calling `accountAddCancel` for staging logins).
7. **Account verification URL on login failure:**
   - Retain captured `stdout`/`stderr` inside `PendingLogin` and `checkStagingAuthStatus` without ever logging or returning raw output, tokens, or auth codes.
   - Extract server-supplied verification / appeal URLs via a strict sanitized helper `extractLoginVerification(output, excludeUrl?)` (using `classifyNoticeText`, rejecting the initial OAuth URL and secret query parameters such as `access_token=`, `refresh_token=`, `id_token=`, `client_secret=`, `code_verifier=`, `ya29.`).
   - Return optional `verificationUrl` and `errorKind` (`"verification_required" | "tos_disabled" | "license_required"`) on `accountAddStart`, `accountAddComplete`, `accountReauthStart`, and `accountReauthComplete`.
   - Display a centered verification card when `!result.ok && result.verificationUrl !== undefined`, auto-opening the verification link (fail-open) with `alt+c` / `ctrl+shift+c` copy URL and `o` open in browser actions.

## Execution Waves

### Wave 1 (Parallel, disjoint file sets)

- **Task 1: Backend RPC, verification URL extraction, Status email fix, and `agy_path` metadata**
  - Files: `src/plugin/config/registry.ts`, `assets/antigravity.schema.json`, `docs/SETTINGS.md`, `src/plugin/dashboard-rpc.ts`, `src/plugin/dashboard-rpc.test.ts`
  - Details:
    - Update `agy_path` description in `registry.ts`; regenerate schema (`npm run build:schema`) and settings docs (`npx tsx script/build-settings-docs.ts`).
    - In `status` RPC, fetch `auth.status` for `defaultAccount` when `activeAccount.id !== defaultAccount.id` (best-effort cached read via `readCachedAuthStatus`) and pass `accountEmail` into `pickAccount` for both `defaultAccount` and `activeAccount`.
    - Add `readOutput: () => string` on `PendingLogin` backed by `stdoutChunks` / `stderrChunks`.
    - Add `extractLoginVerification(output, excludeUrl?)` returning `{ errorKind?, verificationUrl?, message? }` with strict secret redaction and exclusion of the initial OAuth sign-in URL.
    - Add optional `verificationUrl` and `errorKind` fields to `accountAddStart`, `accountAddComplete`, `accountReauthStart`, and `accountReauthComplete` output schemas.
    - Populate them on non-zero exit and failed `checkStagingAuthStatus` (passing `result.stdout + "\n" + result.stderr` into `extractLoginVerification` when `!signedIn`).
    - Tests: Status returns `accountEmail` on both `defaultAccount` and `activeAccount`; verification URL extracted from `agy login` stderr/stdout on failure and from `agy login --status`; initial OAuth URL never echoed as `verificationUrl`; TOS appeal URL surfaced; tokens/secrets never appear in returned messages or URLs.

- **Task 2: Desktop helpers and uniform custom dialog views**
  - Files: `src/tui/desktop-helpers.ts`, `src/tui/desktop-helpers.test.ts`, `src/tui/view.tsx`, `src/tui/view.test.ts`
  - Details:
    - Create `src/tui/desktop-helpers.ts`: `openUrlInBrowser(url)` and `copyTextToClipboard(text)` (validate `https?://` before launching browser; spawn detached with `stdio: "ignore"` and `unref()`; fail-open returning `boolean`).
    - Create `DialogCardTheme` interface and `DialogFooterActionItem` interface in `src/tui/view.tsx`.
    - Update `renderInfoView` to match `DialogLayout` (`inset = 3`, `paddingTop = 1`, `paddingBottom = 1`, `gap = 1`, `fg={theme?.text.base}` title, `fg={theme?.text.muted}` body and `esc`, raised edge-to-edge footer strip `backgroundColor={theme?.background.raised.high}`, right-aligned action items with `text.base` title and `text.muted` keybind). Keep `footerHint` optional fallback if needed, prefer `footerActions`.
    - Add `renderAlertView`, `renderConfirmView`, `renderPromptView`, and `renderLoginCodeView`.
    - Add pure helpers `resolveLoginCodeKeyAction` (handles `alt+c`, `ctrl+shift+c`, `return`, `escape`) and `resolveConfirmKeyAction` (handles `left`, `right`, `tab`, `return`, `escape`, `y`, `n`).
    - In `renderLoginCodeView`, bind `alt+c` / `ctrl+shift+c` in both `<input>` `onKeyDown` and dialog `useKeyboard`, show wrapped muted URL, inline status feedback (`Copied URL` / `Copy unavailable` / `Opened in browser`), and right-aligned footer actions (`copy url alt+c`, `submit enter`).
    - Tests: `desktop-helpers.test.ts` (URL scheme guard, platform command selection, fail-open spawn errors); `view.test.ts` (key dispatchers for `alt+c` via `meta`/`option`, `ctrl+shift+c`, `enter`, `esc`, confirm nav, footer right alignment, theme color tokens, zero negative margins).

### Wave 2 (Sequential)

- **Task 3: Wire panels, centering, copywriting, Advanced settings, combined login, and verification card**
  - Files: `src/tui/panels.ts`, `src/tui.ts`
  - Details:
    - Extend `DashboardContext` with optional `dialogTheme`, `openUrl`, and `copyText`.
    - Wire `dialogTheme` from `ctx.theme.surface("dialog")` (guarded) and default `openUrl`/`copyText` in `src/tui.ts`.
    - Centralize `openSelectDialog(ui.dialog, options, size = "medium")` calling `ui.dialog.set({ size, centered: true })` right after `ui.dialog.select(...)` invocation (before awaiting).
    - Default `showKeyedInfoDialog` to `centered: true`.
    - Add custom-card dialog helpers (`showCardAlert`, `showCardConfirm`, `showCardPrompt`, `showLoginCodeDialog`, `showVerificationDialog`) built on `ui.dialog.show` + `dialog.set({ size, centered: true })`, falling back gracefully to native `ui.dialog.alert/confirm/prompt` only if `ui.dialog.show` is absent.
    - Remove redundant `Close` action from `showDashboard`, `showAccounts`, `showSettings`, and `esc close` from `showStatus`, `showQuota`, `showDoctor`.
    - Fix copywriting in `showStatus`, `showReauth`, `recheckLoginStatus`, `deleteAccountAction`, and `formatSettingPromptDescription` (`agy_path` hint).
    - Move the 7 candidate keys to `ADVANCED_SETTING_KEYS` and an `Advanced settings...` submenu inside `showSettings` reusing the exact same editor loop.
    - Upgrade `showAddAccount` and `showReauth` to use `showLoginCodeDialog` (auto-open browser on URL display fail-open, `alt+c` / `ctrl+shift+c` copy URL) and `showVerificationDialog` when `!result.ok && result.verificationUrl !== undefined` (auto-open browser fail-open, copy URL, reopen `o`).

### Wave 3 (Sequential)

- **Task 4: Tests, docs, full verification, and CodeGraph sync**
  - Files: `src/tui/panels.test.ts`, `src/tui.test.ts`, `docs/architecture/profiles-and-rpc.md`, `CHANGELOG.md`
  - Details:
    - Update existing mocks/assertions for custom card dialogs, `centered: true`, removed `Close` actions, new copywriting, `Advanced settings...` submenu, `agy_path` hint, combined login flow (auto-open, `alt+c`/`ctrl+shift+c` copy, submit, cancel calling `accountAddCancel`), and verification URL card.
    - Sync `docs/architecture/profiles-and-rpc.md` and `CHANGELOG.md`.
    - Run `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --no-cache` and `codegraph sync .`.

### Wave 4 (Review)

- **Task 5: Two-axis code review (Standards + Spec) and fix pass**
  - Review full diff against `main` (`1d530f6`) across both axes in parallel.
  - Fix any blocking or important findings and re-run verification.

## Owner-Driven Live E2E Checklist (NOT PERFORMED until run by owner)

1. Run `npm run build` and restart both `opencode serve` and the TUI client.
2. Verify all dashboard dialogs (Main, Status, Accounts, Quota, Settings, Advanced, Doctor, Migrate, Confirm, Prompt, Login) are vertically centered, share `inset = 3`, muted body, raised gray footer band with right-aligned white labels + muted keys, and no redundant `Close` action.
3. Verify Status shows account email (not UUID) and clean `Login: signed in as <email>` without `- signed in`.
4. Verify Re-auth overwrite confirmation does not repeat the email awkwardly.
5. Verify **Add account...** shows URL + code input in one card, auto-opens the browser, copies URL with `alt+c` or `ctrl+shift+c`, submits on `enter`, and cancels cleanly on `esc`.
6. Verify an account requiring verification displays the server verification link (and auto-opens it) instead of a generic failure message.
7. Verify `Settings` shows `agy_path` with clear PATH/path guidance and groups the 7 rarely edited keys under `Advanced settings...`.
