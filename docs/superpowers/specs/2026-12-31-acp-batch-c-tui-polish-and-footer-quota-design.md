# Batch C Design Spec: Footer Quota Display, Live Footer Toggles, and Dashboard UI Polish

- **Status:** draft (awaiting user review and execution approval)
- **Date:** 2026-12-31
- **Parent design:** Follows Batch A (`2026-12-30-acp-batch-a-shared-conversations-and-profiles-design.md`, PR #84) and Batch B (`2026-12-31-acp-batch-b-model-catalog-shell-bridge-subagent-design.md`, PR #85)
- **Repository:** `opencode-antigravity-acp` (`src/plugin/config/`, `src/tui.ts`, `src/tui/view.tsx`, `src/tui/panels.ts`, docs, schema asset, and tests)

---

## 1. Problem Statement and Goals

Batch A introduced shared conversations (`sharedConversationsDir`) with real-`HOME` runtime isolation and built-in/named profile renaming. Batch B added per-profile model filtering, bridged `shell` Mode A guarding, shadow subagent lifecycle tracking, and Myers minimal diffs. Several TUI usability and presentation gaps remain:

1. **No live quota visibility in the footer (Workstream C1):**
   - Users must open `/antigravity` -> Quota to check remaining 5-hour (`5h`) and weekly (`1w`) quota for the active account.
   - There are no toggles to independently show or hide the profile ID, account email, and quota segments in the footer.

2. **Dashboard panel visual clutter and redundant home paths (Workstream C2):**
   - `quotaRows` prints consecutive model groups (`Gemini Models`, `Claude and GPT models`) with no blank separator line between groups.
   - Free-text Settings prompts (`promptSettingValue` for `number`, `string-array`, and `string`) concatenate `Current`, `Default`, format instructions, and `provenance` into one wrapped paragraph. The Settings list already displays `provenance`, so repeating long file paths inside the input dialog degrades readability.
   - `statusDescription`, `showStatus`, `formatDoctorReport`, and `formatProfileDescription` still display raw `profile.home` directory paths even though ACP runtime children share the real user `HOME` and plugin-managed profiles share `sharedConversationsDir`.

### Goals

- **C1:** Add three live boolean registry settings (`acp_footer_show_profile`, `acp_footer_show_email`, `acp_footer_show_quota`, all defaulting to `true`), fetch cached quota asynchronously and event-driven (no background polling), display active-model-group quota beside the profile badge with semantic theme tones and independent click targets (profile -> quick picker, quota -> Quota dialog), and degrade gracefully on narrow terminals.
- **C2:** Insert one blank line between consecutive quota groups in `quotaRows`, format free-text Settings prompt descriptions across clean separate lines without repeating `provenance` (showing only special warnings when `validation === "invalid-fallback"` or `restartPending === true`), and remove raw `profile.home` paths from Status, Doctor, menu Status description, and profile list descriptions while keeping `home` in destructive delete confirmations, profile creation feedback, and manual login commands.

### Non-Goals

- Changes to the `opencode` fork or any other repository.
- Adding background `setInterval` polling for quota.
- Changing `AntigravityDashboardRpc` method signatures or removing `home` from `ProfileInfo` / `DoctorReport` data payloads (display strings only).
- Changing `formatSettingProvenance` in the Settings list view.
- Logging or persisting `accountEmail` or quota payloads.

---

## 2. Workstream C1: Footer Quota Display and Visibility Toggles

### 2.1 Settings Registry Keys (`src/plugin/config/registry.ts`)

Add three boolean configuration keys to `SETTINGS` and `AntigravityConfigSchema`:

| Key | Schema | Default | Channel | Applies | Status | Since | Scope | Risk |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `acp_footer_show_profile` | `z.boolean().default(true)` | `true` | `dashboard` | `dashboard` | `verified` | `1.6.4` | `both` | normal |
| `acp_footer_show_email` | `z.boolean().default(true)` | `true` | `dashboard` | `dashboard` | `verified` | `1.6.4` | `both` | normal |
| `acp_footer_show_quota` | `z.boolean().default(true)` | `true` | `dashboard` | `dashboard` | `verified` | `1.6.4` | `both` | normal |

Notes:
- `applies: "dashboard"` reuses the existing live-applied value in `SettingApplies` (`"spawn" | "turn" | "dashboard"`). Because `SettingsService.save` marks `restartPending` only for `applies === "spawn"`, changes take effect immediately in the running TUI without requiring a child respawn.
- `SETTINGS` grows from `35` to `38` keys. Regenerate `assets/antigravity.schema.json` via `npm run build:schema`, update `docs/SETTINGS.md` (enforced by `settings-registry` parity in `docs/contracts/doc-contracts.json`), and update `src/plugin/config/registry.test.ts` and `src/plugin/config/schema.test.ts`.
- All three keys are `scope: "both"` so users can toggle them globally or per project; `SettingsService.save` continues writing only to the user config.

### 2.2 Footer Preference Reading and Live Refresh (`src/tui.ts`)

Define an internal type and fail-open reader in `src/tui.ts`:

```ts
export interface FooterDisplayPrefs {
  readonly showProfile: boolean
  readonly showEmail: boolean
  readonly showQuota: boolean
}

export const DEFAULT_FOOTER_DISPLAY_PREFS: FooterDisplayPrefs = {
  showProfile: true,
  showEmail: true,
  showQuota: true,
}
```

- Read preferences through the existing `rpc.settingsList({})` RPC (no new RPC method required): extract effective boolean values for `acp_footer_show_profile`, `acp_footer_show_email`, and `acp_footer_show_quota`; default any missing or non-boolean entry to `true`.
- If `rpc.settingsList` is missing or throws, fail open to `DEFAULT_FOOTER_DISPLAY_PREFS` without blocking the footer badge or throwing.
- Store preferences in a reactive signal `footerPrefs`, loaded asynchronously on setup (when ACP is active or `providerUi` is present) and refreshed whenever `onStateChanged()` fires (which `showSettings` already invokes immediately after `settingsSave`).
- Keep `footerPrefs` loading decoupled from `refreshBadge` (`rpc.status`) so profile badge latency is never affected.

### 2.3 Quota Fetching and Event-Driven Triggers (`src/tui.ts`)

- Maintain an in-memory reactive signal `quotaByProfile: Readonly<Record<string, FooterQuotaSnapshot>>` where:
  ```ts
  export interface FooterQuotaBucket {
    readonly window?: string
    readonly group?: string
    readonly remainingPercent?: number
    readonly resetsAt?: string
  }

  export interface FooterQuotaSnapshot {
    readonly profileID: string
    readonly buckets: readonly FooterQuotaBucket[]
    readonly fetchedAt: number
  }
  ```
- **Zero background polling:** never use `setInterval` or recurring timers.
- Fetch via `rpc.quotaGet({ profileID, force: false })`, reusing the existing 60-second TTL cache inside `QuotaService` (`src/plugin/profiles/quota.ts`).
- Deduplicate concurrent calls per `profileID` via `quotaFetchInFlight = new Set<string>()`.
- Guard writes with a monotonically incrementing generation counter (`quotaGeneration`) bumped on `onStateChanged()` (profile rename, delete, retry-after-review, login completion) so stale in-flight responses never overwrite fresher state.
- **Event-driven triggers:**
  1. Initial mount when `activeProviderID() === ACP_PROVIDER_ID` and `footerPrefs().showQuota` is `true` (after `badge()` resolves `profileID`).
  2. `session.idle` for the active session (when `footerPrefs().showQuota` is `true`).
  3. `session.model.selected` for the active session when switching to `antigravity-acp` (when `footerPrefs().showQuota` is `true`).
  4. `onStateChanged()` after profile switch, login completion, retry-after-review, rename, or settings save (clears cached quota for changed profiles or re-fetches if `showQuota` is enabled).
  5. Route/profile change when `resolveBadgeView` observes a resolved `profileID` that has no entry in `quotaByProfile` and `footerPrefs().showQuota` is `true`.
- On `!res?.ok` or thrown RPC error, keep any previous valid snapshot or omit the quota segment gracefully; never block badge rendering and never log quota errors or `accountEmail`.

### 2.4 Active-Model-Group Selection and Formatting (`src/tui.ts`)

Define constants and pure helpers (exported for unit tests):

- `export const BADGE_EMAIL_MIN_WIDTH = 96` (existing).
- `export const BADGE_QUOTA_MIN_WIDTH = 72`.
- `export const QUOTA_WARN_PERCENT = 25`.
- `export const QUOTA_ERROR_PERCENT = 10`.

`selectFooterQuotaGroup(buckets, modelID)`:
1. Determine target group keyword from `(modelID ?? "").toLowerCase()`:
   - If it includes `"claude"` or `"gpt"`, target is `"claude"` (match `group.toLowerCase()` containing `"claude"` or `"gpt"`).
   - Otherwise, target is `"gemini"` (match `group.toLowerCase()` containing `"gemini"`).
2. If any buckets match that group, return them.
3. Otherwise, if buckets have no `group` (such as text-fallback output from `parseAgyUsageJson`), return those ungrouped buckets.
4. Otherwise, return `[]` (never mix Claude quota onto a Gemini model or vice versa when structured groups are present).

`formatFooterQuota(buckets, modelID, width, prefs)`:
1. If `!prefs.showQuota` or `width < BADGE_QUOTA_MIN_WIDTH`, return `undefined`.
2. Select group buckets via `selectFooterQuotaGroup(buckets, modelID)`.
3. Extract `fiveHour` (`window === "5h"`) and `weekly` (`window === "weekly" || window === "7d"`), requiring `typeof remainingPercent === "number"`.
4. Build parts in compact order:
   - `5h ${Math.round(fiveHour.remainingPercent)}%` (when present)
   - `1w ${Math.round(weekly.remainingPercent)}%` (when present)
5. If no parts exist, return `undefined`.
6. Compute `minPercent = Math.min(...presentPercents)` and semantic tone:
   - `minPercent <= QUOTA_ERROR_PERCENT` (`10`) -> `"error"`
   - `minPercent <= QUOTA_WARN_PERCENT` (`25`) -> `"warning"`
   - otherwise -> `"muted"`
7. Return `{ text: parts.join(" · "), tone }`.

`formatProfileBadge(snapshot, width, prefs = DEFAULT_FOOTER_DISPLAY_PREFS)`:
- Preserve the existing 2-argument call signature (`prefs` defaults to `DEFAULT_FOOTER_DISPLAY_PREFS`).
- Determine email visibility:
  `const showEmail = prefs.showEmail && width >= BADGE_EMAIL_MIN_WIDTH && snapshot.accountEmail !== undefined && snapshot.accountEmail !== ""`
- When `snapshot.benched`:
  - If `!prefs.showProfile && !showEmail`, return `undefined`.
  - If `!prefs.showProfile && showEmail`, return `{ text: \`ag: ${snapshot.accountEmail} (benched)\`, tone: "error" }`.
  - Otherwise, return `{ text: \`ag: ${snapshot.profileID} (benched)\`, tone: "error" }`.
- When `!snapshot.signedIn`:
  - If `!prefs.showProfile && !showEmail`, return `undefined`.
  - If `!prefs.showProfile && showEmail`, return `{ text: \`ag: ${snapshot.accountEmail} (signed out)\`, tone: "warning" }`.
  - Otherwise, return `{ text: \`ag: ${snapshot.profileID} (signed out)\`, tone: "warning" }`.
- When signed in and healthy:
  - If `!prefs.showProfile && !showEmail`, return `undefined`.
  - Build `label`:
    - `showProfile && showEmail`: `${snapshot.profileID} (${snapshot.accountEmail}${snapshot.pending ? ", next" : ""})`
    - `showProfile && !showEmail`: `${snapshot.profileID}${snapshot.pending ? " (next)" : ""}`
    - `!showProfile && showEmail`: `${snapshot.accountEmail}${snapshot.pending ? " (next)" : ""}`
  - Return `{ text: \`ag: ${label}\`, tone: snapshot.pending ? "base" : "muted" }`.

Combined footer rendering (`src/tui/view.tsx`):
- Keep `renderProfileBadge` backward-compatible for any callers passing `{ text, color, onClick }`, and extend it (or add `renderFooterStatus`) with optional `quotaText`, `quotaColor`, and `onQuotaClick`:
  - When both profile and quota segments exist: render `<box flexDirection="row" flexShrink={0}>` containing clickable profile `<text fg={color}>`, muted separator `<text fg={separatorColor}> · </text>`, and clickable quota `<text fg={quotaColor}>` (invoking `showQuota(makeDashboardContext())`).
  - When only profile exists: render clickable profile segment only (`showQuickProfilePicker`).
  - When only quota exists (both `showProfile` and `showEmail` are `false`, `showQuota` is `true`, and quota is loaded): render clickable quota segment prefixed with `ag: ` (`ag: 5h 82% · 1w 94%`), invoking `showQuota`.
  - When neither segment exists (all toggles `false` or data unavailable): render nothing (`undefined`).
- Example full output on a wide terminal (`>= 96` cols) with all toggles enabled:
  `ag: pro (user@example.com) · 5h 82% · 1w 94%`
- Example on a medium terminal (`72..95` cols):
  `ag: pro · 5h 82% · 1w 94%`
- Example on a narrow terminal (`< 72` cols):
  `ag: pro`
- Colors use `resolveBadgeColor(ctx.theme, tone)` strictly (semantic theme tokens only; zero raw `theme.hue`).

---

## 3. Workstream C2: Dashboard Panel Visual Polish

### 3.1 Blank Separator Line Between Quota Groups (`src/tui/panels.ts`)

In `quotaRows` (currently lines 123-146):

```ts
if (bucket.group !== lastGroup) {
  if (bucket.group !== undefined && bucket.group !== "") {
    if (lastGroup !== undefined) rows.push("")
    rows.push(bucket.group)
  }
  lastGroup = bucket.group
}
```

Result with two groups (`Gemini Models` and `Claude and GPT models`):

```text
Gemini Models
  1w: 95.00% remaining, resets 28 Dec 06:29 (2d 13h 35m)
  5h: 100.00% remaining, resets 24 Dec 09:44 (ready)

Claude and GPT models
  1w: 50.00% remaining, resets 27 Dec 01:36 (1d 8h 42m)
  5h: 100.00% remaining, timer not started
```

Single-group and ungrouped payloads emit no leading or trailing blank lines.

### 3.2 Multi-Line Free-Text Settings Prompt Without Provenance (`src/tui/panels.ts`)

Extract a pure exported helper `formatSettingPromptDescription(view: SettingView): string`:

```ts
export function formatSettingPromptDescription(view: SettingView): string {
  const lines: string[] = [
    `Default: ${formatSettingValue(view.defaultValue)}`,
    `Current: ${formatSettingValue(view.effective)}`,
  ]
  if (view.valueType === "string-array") {
    lines.push('Enter a JSON array (e.g. ["a","b"]) or comma-separated values.')
  }
  if (view.validation === "invalid-fallback") {
    lines.push(`Validation: invalid-fallback (${view.validationMessage ?? "invalid value"})`)
  }
  if (view.restartPending) {
    lines.push("Restart pending: applies on the next agy spawn.")
  }
  return lines.join("\n")
}
```

- Use `formatSettingPromptDescription(view)` in all three free-text branches of `promptSettingValue` (`number`, `string-array`, and `string`).
- **Provenance removal rationale:** `provenance` (including long user/project config file paths) is already shown for every row in the Settings list via `formatSettingProvenance(view)`. Every editable dialog saves exclusively to the user config, so repeating `provenance` inside the prompt dialog causes awkward wrapping without adding decision value. Only actionable anomalies (`invalid-fallback` and `restartPending`) appear as extra lines.
- `formatSettingProvenance` and the Settings list view remain unchanged.
- OpenTUI's `ui.dialog.prompt` renders `description` inside `<text>`, which natively supports `\n` line breaks.

### 3.3 Remove Raw Home Paths from Status, Doctor, and Profile Descriptions (`src/tui/panels.ts`)

Update four display formatters to drop raw `profile.home` paths:

| Function | Before | After |
| --- | --- | --- |
| `formatProfileDescription(profile)` | `` `${profile.home} [${profile.ownership}]` `` | `` `[${profile.ownership}]` `` (still appends `accountEmail` and `benched: <kind>` when present) |
| `statusDescription(status)` | `` `session: ${session.id} (${session.home}, ${session.ownership})` `` and `` `default: ${status.defaultProfile.id} (${status.defaultProfile.home}, ${status.defaultProfile.ownership})` `` | `` `session: ${session.id} (${session.ownership})` `` and `` `default: ${status.defaultProfile.id} (${status.defaultProfile.ownership})` `` |
| `showStatus(ctx)` | `` `Global default: ${result.defaultProfile.id} (${result.defaultProfile.home}, ${result.defaultProfile.ownership})` `` and `` `Session profile: ${result.activeProfile.id} (${result.activeProfile.home}, ${result.activeProfile.ownership})...` `` | `` `Global default: ${result.defaultProfile.id} (${result.defaultProfile.ownership})` `` and `` `Session profile: ${result.activeProfile.id} (${result.activeProfile.ownership})...` `` |
| `formatDoctorReport(report, collectedAt)` | `` `Active profile: ${report.activeProfile.id} (${report.activeProfile.home}, ${report.activeProfile.ownership})` `` | `` `Active profile: ${report.activeProfile.id} (${report.activeProfile.ownership})` `` |

**Retained `home` paths (intentional, actionable):**
- `deleteProfileAction`: confirmation prompt before deleting a plugin-owned directory from disk.
- `createProfileAction`: success toast confirming where the newly created directory resides.
- `buildManualLoginInstructions`: copy-only `HOME="..." agy login --no-browser` command.
- `AntigravityDashboardRpc` and `DoctorReport` payloads: keep `home` intact for programmatic callers.

---

## 4. Compatibility, Privacy, and Failure Modes

- **Stock OpenCode compatibility:** no new fork APIs are required. `ctx.ui.slot`, `rpc.settingsList`, `rpc.quotaGet`, and `\n` in `ui.dialog.prompt` already work on both fork and stock hosts.
- **Privacy:** `accountEmail` and quota buckets remain strictly in memory for display; neither is logged, stored in SQLite, or written to config/diagnostics.
- **No background polling:** zero `setInterval` calls in `src/tui.ts` or `src/tui/panels.ts`.
- **Fail-open behavior:**
  - `rpc.settingsList` failure/absence falls back to `DEFAULT_FOOTER_DISPLAY_PREFS` (all `true`).
  - `rpc.quotaGet` failure/absence leaves the profile badge visible without the quota segment.
  - Missing `onClick` / optional `@opentui/solid` peer continues to degrade silently via lazy `import("./tui/view")`.
- **Stale response protection:** `quotaGeneration` prevents late `rpc.quotaGet` responses started before `onStateChanged()` (for example profile rename, delete, or retry-after-review) from overwriting fresher data.
- **Single-key / focus safety:** footer click handlers use `onMouseUp` on separate flex items (`profile` and `quota`); keyboard focus is untouched.

---

## 5. Documentation Parity

- `docs/SETTINGS.md`: add rows for `acp_footer_show_profile`, `acp_footer_show_email`, and `acp_footer_show_quota` (mandatory per `settings-registry` contract in `docs/contracts/doc-contracts.json`).
- `assets/antigravity.schema.json`: regenerated via `npm run build:schema`.
- `docs/architecture/profiles-and-rpc.md`: document footer quota display, active-group selection, the three live footer toggles, quota blank-line separator, multi-line Settings prompt without provenance, and removal of redundant home paths in Status/Doctor/profile descriptions.

---

## 6. Verification Strategy

### 6.1 Unit Tests (Automated)

- `src/plugin/config/registry.test.ts` and `src/plugin/config/schema.test.ts`:
  - Update registry key count from `35` to `38` and add the three keys to `REGISTRY_KEYS`.
  - Verify defaults (`true`), schema rejection of non-booleans, metadata (`scope: "both"`, `channel: "dashboard"`, `applies: "dashboard"`, `status: "verified"`, `since: "1.6.4"`), and `docs/SETTINGS.md` + `assets/antigravity.schema.json` parity.
- `src/tui.test.ts`:
  - `selectFooterQuotaGroup`: Gemini model -> Gemini group; Claude/GPT model -> Claude group; text-fallback ungrouped buckets -> returned; mismatched group only -> empty.
  - `formatFooterQuota`: `5h` + `1w` rounding, single-tier bucket, width `< 72` hides quota, `showQuota: false` hides quota, semantic tones (`<= 10` error, `<= 25` warning, `> 25` muted).
  - `formatProfileBadge`: backward-compatible 2-arg call, all toggle combinations (including all `false` returning `undefined`, email-only, profile-only, benched/signed-out with `showProfile: false`).
  - `AntigravityTuiPlugin.setup`: loads footer prefs via `rpc.settingsList({})` (fail-open when absent/rejected), fetches quota via `rpc.quotaGet({ profileID, force: false })` asynchronously on ACP mount / `session.idle` / `session.model.selected` / `onStateChanged()`, deduplicates concurrent fetches, discards stale responses across `onStateChanged()`, refreshes footer immediately when `onStateChanged()` runs after saving toggles, and wires separate click handlers (`showQuickProfilePicker` vs `showQuota`).
- `src/tui/panels.test.ts`:
  - `quotaRows`: asserts blank `""` separator line between `Gemini Models` and `Claude and GPT models`, and no blank line for single-group or ungrouped lists.
  - `formatSettingPromptDescription`: asserts `Default:` line 1, `Current:` line 2, format hint line 3 for `string-array`, no `provenance`, and conditional `Validation:` / `Restart pending:` lines.
  - `showSettings`: asserts free-text `ui.dialog.prompt` description omits `provenance` and uses multiline `Default:` / `Current:`.
  - `statusDescription`, `dashboardMenuOptions`, `showStatus`, `formatDoctorReport`, and `formatProfileDescription`: assert raw home paths are omitted while profile id, ownership, email, and bench state remain visible.
  - Verify `deleteProfileAction`, `createProfileAction`, and `buildManualLoginInstructions` still include `home`.

### 6.2 Live Acceptance (Owner-Driven, Manual)

Because live rendering requires a real signed-in `agy` binary and running OpenCode TUI:

| Check | Expected Observable Outcome | Automated Status |
| --- | --- | --- |
| C1 Footer quota + toggles | Footer shows `ag: <profile> (<email>) · 5h XX% · 1w XX%` matching active model group; clicking profile opens quick picker, clicking quota opens Quota dialog; toggling each of the 3 settings in Settings updates the footer immediately without restart. | `NOT PERFORMED` (owner-driven) |
| C2 Dashboard polish | Quota tab shows 1 blank line between Gemini and Claude groups; Settings text input shows `Default`, `Current`, and guidance on separate lines without `provenance`; Status, Doctor, and Profiles list omit home paths. | `NOT PERFORMED` (owner-driven) |


