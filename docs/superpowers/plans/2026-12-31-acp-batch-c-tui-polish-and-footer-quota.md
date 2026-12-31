# Batch C Implementation Plan: Footer Quota Display, Live Footer Toggles, and Dashboard UI Polish

- **Status:** draft (awaiting user review and execution approval)
- **Date:** 2026-12-31
- **Spec:** `docs/superpowers/specs/2026-12-31-acp-batch-c-tui-polish-and-footer-quota-design.md`
- **Target Repository & Branch (created only after approval):**
  - `opencode-antigravity-acp`: `feat/acp-batch-c-tui-polish-footer-quota` (from `main` `5e55c2e`)

---

## Execution Order and Dependencies

The work splits into **4 sequential TDD tasks** inside `opencode-antigravity-acp` (single repository, zero fork changes):

- **Task 1 (C1 registry & schema parity):** Add `acp_footer_show_profile`, `acp_footer_show_email`, and `acp_footer_show_quota` (`boolean`, default `true`, `channel: "dashboard"`, `applies: "dashboard"`, `scope: "both"`, `since: "1.6.4"`) to `src/plugin/config/registry.ts`, regenerate `assets/antigravity.schema.json`, update `docs/SETTINGS.md`, and update `registry.test.ts` + `schema.test.ts` (`35` -> `38` keys).
- **Task 2 (C2 dashboard panel polish):** Add blank separator line between quota groups in `quotaRows`, extract `formatSettingPromptDescription` (multiline `Default` / `Current` / format hint / conditional warnings, without `provenance`) for free-text Settings prompts, and remove raw `profile.home` paths from `formatProfileDescription`, `statusDescription`, `showStatus`, and `formatDoctorReport` in `src/tui/panels.ts` (preserving `home` in delete confirm, create toast, and manual login instructions).
- **Task 3 (C1 footer view & helpers):** Add `FooterDisplayPrefs`, `FooterQuotaBucket`, `FooterQuotaSnapshot`, `BADGE_QUOTA_MIN_WIDTH`, `QUOTA_WARN_PERCENT`, `QUOTA_ERROR_PERCENT`, `selectFooterQuotaGroup`, `formatFooterQuota`, and optional `prefs` toggle handling in `formatProfileBadge` inside `src/tui.ts`; extend `renderProfileBadge` in `src/tui/view.tsx` with optional clickable quota segment (`quotaText`, `quotaColor`, `onQuotaClick`) and profile-less quota-only rendering.
- **Task 4 (C1 live footer wiring & docs parity):** Wire `footerPrefs` loading via `rpc.settingsList({})`, event-driven cached `quotaByProfile` fetching via `rpc.quotaGet({ profileID, force: false })` (generation-guarded, deduplicated, zero `setInterval`), `onStateChanged()` refresh, independent click handlers (`showQuickProfilePicker` vs `showQuota`) in `src/tui.ts`, update `docs/architecture/profiles-and-rpc.md`, and run full verification (`verify_pipeline.py --no-cache`).

**Parallelism note:** Tasks 1 and 2 have disjoint write sets (`src/plugin/config/*` + `docs/SETTINGS.md` + `assets/` vs `src/tui/panels.ts` + `src/tui/panels.test.ts` + home/status tests in `src/tui.test.ts`). Tasks 3 and 4 touch `src/tui.ts` and `src/tui.test.ts`, so run Task 2 -> Task 3 -> Task 4 sequentially (Task 1 may run in parallel with Task 2).

---

## Task 1: Footer Visibility Toggle Registry Keys and Schema Parity

**Files:**
- Modify: `src/plugin/config/registry.ts`
- Modify: `src/plugin/config/registry.test.ts`
- Modify: `src/plugin/config/schema.test.ts`
- Modify: `docs/SETTINGS.md`
- Regenerate: `assets/antigravity.schema.json` (via `npm run build:schema`)

**Step 1 (RED):** Update tests before modifying `registry.ts`:
1. In `src/plugin/config/registry.test.ts`:
   - Add `"acp_footer_show_profile"`, `"acp_footer_show_email"`, and `"acp_footer_show_quota"` to `REGISTRY_KEYS`.
   - Update key count assertions from `35` to `38`.
   - Add a `describe("footer display settings", ...)` block asserting:
     - All three default to `true`.
     - Metadata matches `{ defaultValue: true, scope: "both", channel: "dashboard", applies: "dashboard", status: "verified", since: "1.6.4" }`.
     - Non-boolean values (for example `"yes"`) are rejected by `AntigravityConfigSchema.parse`.
     - Explicit `false` values are accepted individually.
2. In `src/plugin/config/schema.test.ts`:
   - Assert `DEFAULT_CONFIG.acp_footer_show_profile`, `DEFAULT_CONFIG.acp_footer_show_email`, and `DEFAULT_CONFIG.acp_footer_show_quota` are all `true`.

**Step 2 (GREEN):**
1. Add the three Zod schemas (`z.boolean().default(true)`), `AntigravityConfigSchema` fields, and `SETTINGS` entries to `src/plugin/config/registry.ts` (placed right before `debug`).
2. Add the three matching rows to `docs/SETTINGS.md` (same order, exact descriptions matching `registry.ts`).
3. Run `npm run build:schema` to regenerate `assets/antigravity.schema.json`.

**Step 3 (Verify):**
- `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/config/registry.test.ts src/plugin/config/schema.test.ts`
- `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --fast`
- Confirm `settings-registry` parity check passes with zero drift.

**Commit message:** `feat(config): add live boolean settings for footer profile, email, and quota visibility`

---

## Task 2: Dashboard Panel Visual Polish (Quota Spacer, Multiline Settings Prompt, Home Path Removal)

**Files:**
- Modify: `src/tui/panels.ts`
- Modify: `src/tui/panels.test.ts`
- Modify: `src/tui.test.ts` (update `showStatus` expectation that asserted `/tmp/work-home` and `/real/home`)

**Step 1 (RED):** Update and add tests in `src/tui/panels.test.ts` and `src/tui.test.ts`:
1. `quotaRows`:
   - Multi-group test asserts a blank `""` line separates `Gemini Models` and `Claude and GPT models`.
   - Single-group and ungrouped tests confirm zero leading/trailing blank lines.
2. `formatSettingPromptDescription`:
   - `number` setting produces exactly 2 lines: `Default: ...` then `Current: ...` (no `provenance`).
   - `string-array` setting produces 3 lines: `Default: ...`, `Current: ...`, and `Enter a JSON array (e.g. ["a","b"]) or comma-separated values.` (no `provenance`).
   - `invalid-fallback` and `restartPending: true` append `Validation: ...` and `Restart pending: ...` lines only when active.
3. `showSettings`:
   - Free-text `ui.dialog.prompt` description contains `Default:` on line 1, `Current:` on line 2, omits `provenance` and config file paths.
4. `statusDescription`, `dashboardMenuOptions`, `showStatus`, `formatDoctorReport`, and `formatProfileDescription`:
   - Assert raw paths (`/tmp/work-home`, `/real/home`) are absent from rendered strings while profile ID, ownership (`plugin`/`builtin`), `accountEmail`, and bench details remain intact.
   - Verify `deleteProfileAction`, `createProfileAction`, and `buildManualLoginInstructions` still display `home`.

**Step 2 (GREEN):** In `src/tui/panels.ts`:
1. In `quotaRows`, add `if (lastGroup !== undefined) rows.push("")` before pushing a new non-empty `bucket.group`.
2. Export `formatSettingPromptDescription(view)` and call it in the `number`, `string-array`, and `string` branches of `promptSettingValue`. Keep `formatSettingProvenance` unchanged for the Settings list view.
3. Remove `profile.home` from `formatProfileDescription`, `statusDescription`, `showStatus`, and `formatDoctorReport`. Keep `profile.home` in `createProfileAction`, `deleteProfileAction`, and `buildManualLoginInstructions`.

**Step 3 (Verify):**
- `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/tui/panels.test.ts src/tui.test.ts`
- `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --fast`

**Commit message:** `feat(tui): add quota group spacer, multiline settings prompts, and drop redundant home paths`

---

## Task 3: Pure Footer Quota Formatters, Toggle-Aware Badge Formatting, and View Rendering

**Files:**
- Modify: `src/tui.ts` (exported types, constants, and pure helpers only in this task)
- Modify: `src/tui/view.tsx` (extend `renderProfileBadge` with optional clickable quota props)
- Modify: `src/tui.test.ts` (unit tests for pure helpers and view rendering)

**Step 1 (RED):** Add unit tests in `src/tui.test.ts`:
1. `selectFooterQuotaGroup`:
   - Gemini model ID (`gemini-4-neon`, `gemini-helium`, `undefined`) selects `Gemini Models`.
   - Claude/GPT model ID (`claude-sonnet-5-5`, `claude-opus-5-5`, `gpt-oss`) selects `Claude and GPT models`.
   - Ungrouped text-fallback buckets are returned when no group names exist.
   - Structured buckets with only the non-matching group return `[]`.
2. `formatFooterQuota`:
   - Formats `5h 82% · 1w 94%` (rounded integers) and handles single-tier buckets (`5h 82%` or `1w 94%`).
   - Returns `undefined` when `prefs.showQuota === false`, when `width < BADGE_QUOTA_MIN_WIDTH` (`72`), or when no numeric `remainingPercent` exists.
   - Maps semantic tones: `minPercent <= 10` -> `"error"`, `minPercent <= 25` -> `"warning"`, `> 25` -> `"muted"`.
3. `formatProfileBadge`:
   - Preserves existing 2-arg call behavior (`prefs` defaults to all `true`).
   - Tests all toggle combinations:
     - `showProfile: true, showEmail: false` -> hides email even at width 120.
     - `showProfile: false, showEmail: true` -> `ag: dev@example.com` (and `(next)` when pending, `(benched)`/`(signed out)` when degraded).
     - `showProfile: false, showEmail: false` -> returns `undefined`.
4. `renderProfileBadge`:
   - Backward-compatible profile-only rendering.
   - Profile + quota rendering exposes two distinct `onMouseUp` handlers (`onClick` vs `onQuotaClick`) with a muted ` · ` separator.
   - Quota-only rendering shows `ag: <quotaText>` and calls `onQuotaClick`.

**Step 2 (GREEN):**
1. In `src/tui.ts`, export `FooterDisplayPrefs`, `DEFAULT_FOOTER_DISPLAY_PREFS`, `FooterQuotaBucket`, `FooterQuotaSnapshot`, `BADGE_QUOTA_MIN_WIDTH`, `QUOTA_WARN_PERCENT`, `QUOTA_ERROR_PERCENT`, `selectFooterQuotaGroup`, `formatFooterQuota`, and add optional `prefs = DEFAULT_FOOTER_DISPLAY_PREFS` parameter to `formatProfileBadge` (returning `FormattedProfileBadge | undefined`).
2. In `src/tui/view.tsx`, extend `renderProfileBadge` props with optional `quotaText`, `quotaColor`, `separatorColor`, and `onQuotaClick` (all optional so existing call sites compile unchanged).

**Step 3 (Verify):**
- `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/tui.test.ts`
- `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --fast`

**Commit message:** `feat(tui): add footer quota formatting, visibility toggle support, and clickable quota view`

---

## Task 4: Live Event-Driven Footer Quota Wiring, Toggle Refresh, and Docs Parity

**Files:**
- Modify: `src/tui.ts`
- Modify: `src/tui.test.ts`
- Modify: `docs/architecture/profiles-and-rpc.md`

**Step 1 (RED):** Add integration tests in `src/tui.test.ts` covering `AntigravityTuiPlugin.setup`:
1. Reads footer visibility prefs from `rpc.settingsList({})`; defaults to all `true` when `settingsList` is missing or rejects.
2. Fetches quota via `rpc.quotaGet({ profileID, force: false })` asynchronously (separate from `rpc.status`) on ACP mount, `session.idle`, `session.model.selected` (to `antigravity-acp`), and `onStateChanged()`, without registering any `setInterval`.
3. Deduplicates concurrent `quotaGet` calls for the same `profileID` and discards stale responses completed after `onStateChanged()` bumped `quotaGeneration`.
4. Re-reads `footerPrefs` when `onStateChanged()` fires (simulating live Settings save), immediately hiding/showing profile, email, and quota segments without restart.
5. Clicking the profile segment opens `showQuickProfilePicker`; clicking the quota segment opens `showQuota`.
6. When all three toggles are `false`, the footer slot renders nothing (`undefined`).
7. When `rpc.quotaGet` fails or returns `{ ok: false }`, the profile badge still renders without the quota segment.

**Step 2 (GREEN):**
1. In `src/tui.ts`:
   - Add `footerPrefs` and `quotaByProfile` signals plus `refreshFooterPrefs()` and `fetchFooterQuota(profileID)` (guarded by `quotaFetchInFlight` and `quotaGeneration`).
   - Trigger `refreshFooterPrefs()` on setup (when ACP is active or `providerUi` is present) and in `onStateChanged()`.
   - Trigger `fetchFooterQuota(profileID)` (when `footerPrefs().showQuota` is `true`) after `refreshBadge` resolves `profileID`, on `session.idle`, on `session.model.selected` to `antigravity-acp`, on `onStateChanged()`, and when `resolveBadgeView` sees a resolved `profileID` not yet in `quotaByProfile`.
   - Update `resolveBadgeView` and `renderBadgeSlot` to combine `formatProfileBadge` and `formatFooterQuota`, using `resolveBadgeColor` for semantic tones and wiring separate `onClick` (`showQuickProfilePicker`) and `onQuotaClick` (`showQuota`) callbacks.
   - Ensure no `setInterval` is introduced and neither `accountEmail` nor quota payloads are logged.
2. Update `docs/architecture/profiles-and-rpc.md` to document:
   - The three live footer toggle keys (`acp_footer_show_profile`, `acp_footer_show_email`, `acp_footer_show_quota`).
   - Event-driven footer quota display matching the active model group, width thresholds (`96` email, `72` quota), semantic tones, and independent click targets.
   - Blank separator line between quota groups, multiline Settings prompt without `provenance`, and home-path removal from Status, Doctor, and profile descriptions.

**Step 3 (Verify):**
- `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/tui.test.ts src/tui/panels.test.ts src/plugin/config/registry.test.ts src/plugin/config/schema.test.ts`
- `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --no-cache`
- `codegraph sync .`

**Commit message:** `feat(tui): wire live event-driven footer quota and visibility toggles`

---

## Final Verification and Owner-Driven Live Acceptance

After all 4 tasks pass two-axis code review (Standards + Spec) and are committed on `feat/acp-batch-c-tui-polish-footer-quota`:

1. Run full pipeline: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --no-cache` (must pass `npm test`, `typecheck`, `typecheck:scripts`, `knip`, source hygiene, and doc drift including `settings-registry` parity).
2. Confirm no `setInterval` exists in `src/tui.ts` or `src/tui/panels.ts`.
3. Owner runs manual `npm run build` and full `opencode serve` restart, then verifies live:
   - Footer displays `ag: <profile> (<email>) · 5h XX% · 1w XX%` matching Gemini or Claude model group; switching model group updates the displayed quota segment.
   - Clicking profile opens quick profile picker; clicking quota opens Quota dialog.
   - Toggling `acp_footer_show_profile`, `acp_footer_show_email`, and `acp_footer_show_quota` in Settings updates the footer immediately without restart.
   - Quota dialog renders 1 blank line between Gemini and Claude groups.
   - Settings free-text input renders `Default`, `Current`, and guidance on separate lines with no `provenance`.
   - Status, Doctor, and Profiles list omit raw home directory paths.

