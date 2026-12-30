# ACP Batch 3 Event-Driven Edit Attribution, Read-Only Shadow Sessions, and Compaction Epoch Signaling Design

- **Date:** 2026-12-30
- **Status:** approved
- **Repositories:** `opencode` fork (Part 1: `R13`, `R14`), `opencode-antigravity-acp` (Part 2: `R12`, `R13`, `R14`), and `~/.config/opencode` (Part 3: `R12`)
- **PRD:** `~/.config/opencode/docs/product/acp-fork-native-integration/PRD.md`
- **Covers:** R12, R13, R14

## 1. Scope and Sequencing

This specification defines Batch 3 (Workstream C) of the approved
`acp-fork-native-integration` PRD. Product motivation, target users, success
metrics, and non-goals are governed by the PRD and are not repeated here.

Batch 3 spans three repositories delivered in order:

1. **Part 1 (`opencode` fork, branch `feat/acp-batch3-readonly-and-compaction-epoch` from `dev`):**
   Adds a provider-neutral read-only session predicate and `Session.ReadOnlyError`
   (mapped to HTTP 409 Conflict) across interactive mutation entrypoints (`R13`),
   hides the TUI prompt composer behind a compact read-only banner for read-only
   sessions (`R13`), and injects an authoritative `x-opencode-compaction-epoch`
   HTTP header on `primary` model requests (`R14`). Contains zero
   `antigravity-acp`-specific logic or strings.
2. **Part 2 (`opencode-antigravity-acp`, branch `feat/acp-batch3-runtime-polish` from `main`):**
   Restricts the legacy JSONL edit-attribution writer to stock OpenCode fallback
   when `ctx.session.toolPart` is unavailable and adds `multi_replace_file_content`
   to `tool-display.ts` (`R12`), adds explicit `readOnly: true` alongside
   `external: "agy"` in shadow child session metadata (`R13`), and consumes
   `x-opencode-compaction-epoch` in `transport.ts` -> `runtime.ts` ->
   `session-map.ts` with persisted `compactionEpoch` and stock OpenCode
   `<conversation-checkpoint>` fallback (`R14`).
3. **Part 3 (`~/.config/opencode`, per-session worktree on `main`):**
   Replaces the 30-second JSONL file-polling consumer (`acp-journal.ts`) in
   `plugins/session-files/` with an event-driven consumer subscribed to canonical
   `SessionEvent.Tool.*` (`displayOnly`) events for both file mutators and
   `agent-shell` ledger entries, scoped per Location with bounded deduplication
   (`R12`).

## 2. Part 1 Design: `opencode` Fork (`R13` and `R14`)

### 2.1 Provider-Neutral Read-Only Enforcement (`R13`)

Create a focused helper module `packages/core/src/session/read-only.ts`:

```ts
export function isReadOnlyMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (!metadata) return false
  if (metadata.readOnly === true) return true
  return typeof metadata.external === "string" && metadata.external.trim().length > 0
}

export function externalSource(
  metadata: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  const value = metadata?.external
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}
```

Add `ReadOnlyError` to `packages/core/src/session/error.ts` (alongside
`ClosedError`):

```ts
export class ReadOnlyError extends Schema.TaggedError<ReadOnlyError>()("Session.ReadOnlyError", {
  sessionID: SessionSchema.ID,
  external: Schema.optional(Schema.String),
}) {
  override get message() {
    return this.external
      ? `Session is read-only (external: ${this.external}): ${this.sessionID}`
      : `Session is read-only: ${this.sessionID}`
  }
}
```

Export `requireWritable(session: SessionSchema.Info)` in
`packages/core/src/session/session.ts` (failing with `ReadOnlyError` when
`isReadOnlyMetadata(session.metadata)` is true, otherwise delegating to
`requireOpen(session)`).

**Enforcement matrix:**

| Operation | Read-only session behavior | Rationale |
|---|---|---|
| `Session.prompt` | Fail with `ReadOnlyError` | External runtime owns execution |
| `Session.shell` | Fail with `ReadOnlyError` | No user shell runs in shadow session |
| `Session.skill` | Fail with `ReadOnlyError` | No skill activation in shadow session |
| `Session.compact` | Fail with `ReadOnlyError` | Shadow session has no model loop |
| `Session.resume` | Fail with `ReadOnlyError` | External runtime drives lifecycle |
| `Session.command` (`SessionCommand.execute`) | Fail with `ReadOnlyError` | Server slash commands invoke turns/tools |
| `Session.revert.stage` | Fail with `ReadOnlyError` | Shadow transcript is append-only audit |
| `Session.switchAgent` / `Session.switchModel` | Fail with `ReadOnlyError` | Shadow session has no editable agent/model |
| `Session.synthetic` (`resume !== false`) | Fail with `ReadOnlyError` | Prevent accidental runner wakeups |
| `Session.synthetic` (`resume === false`) | **Allowed** | Shadow bridge posts reports/status |
| `Session.setMetadata` | **Allowed** | Shadow bridge updates `state`/`childID` |
| `Session.archive`, `Session.unarchive`, `Session.remove`, `Session.rename` | **Allowed** | User lifecycle management and cleanup |

**HTTP mapping (`packages/server/src/handlers/session.ts`):**
Map `Session.ReadOnlyError` to `ConflictError` (HTTP `409 Conflict`, matching
`Session.ClosedError` without introducing a new `@opencode/protocol` error class),
preserving `error.message` verbatim on `prompt`, `command`, `shell`, `skill`,
`compact`, `resume`, `revert`, `switchAgent`, `switchModel`, and `synthetic`
endpoints.

### 2.2 TUI Read-Only Session Banner and Composer Suppression (`R13`)

Create a focused TUI component
`packages/tui/src/routes/session/read-only-banner.tsx` exporting:

- Pure helper `isReadOnlySession(metadata: Readonly<Record<string, unknown>> | undefined): boolean`
  and `formatReadOnlySummary(metadata)` (mirroring `read-only.ts` semantics,
  rendering e.g. `Read-only external session (agy)` plus optional `state` such
  as `running`, `reporting`, or `completed`, and parent-return hint when
  `parentID` is set).
- Component `ReadOnlySessionBanner` using semantic theme tokens only
  (`theme.text.muted`, `theme.text.base`, `theme.border.subtle`, no raw
  `theme.hue` values).

Apply a thin insertion in `packages/tui/src/routes/session/index.tsx`:

- Derive `readOnlySession = createMemo(() => isReadOnlySession(session()?.metadata))`.
- When `readOnlySession()` is true:
  - Suppress `<Composer>` (`open={!readOnlySession() && composerVisible()}`).
  - Match `<Match when={readOnlySession()}>` ahead of `<Match when={!disabled()}>`
    so `<Prompt />` never renders (even if the user presses `esc` or closes any
    drawer), rendering `<ReadOnlySessionBanner />` instead.
  - Keep transcript scrolling, find bar, status rendering, and parent-navigation
    shortcuts (`session()?.parentID`) active.

### 2.3 Authoritative Compaction Epoch Header (`R14`)

Extend `SessionContext` and `SessionModelRequest` without modifying plugin hook
schemas:

1. In `packages/core/src/session/context.ts` (`primary`), inspect
   `history.entries[0]?.message`:
   ```ts
   const head = history.entries[0]?.message
   const compactionEpoch =
     head?.type === "compaction" && head.status === "completed" ? head.id : undefined
   ```
   Return `compactionEpoch` from `primary()` and spread it through `load()`.
   When the session has never compacted, or when a skipped native checkpoint
   restored the original transcript, `head` is not a completed compaction row,
   so `compactionEpoch` is `undefined`.
2. In `packages/core/src/session/runner/llm.ts`, forward
   `compactionEpoch: loaded.compactionEpoch` into `context.request.primary(...)`.
3. In `packages/core/src/session/model-request.ts`:
   - Add optional `readonly compactionEpoch?: SessionMessage.ID` to `Input`.
   - Inside `prepare`, when `kind === "primary"`, add:
     ```ts
     "x-opencode-compaction-epoch": input.compactionEpoch ?? "none",
     ```
     to `base.http.headers`.
   - Auxiliary request kinds (`compaction`, `title`, `generate`) omit the header.
   - `provider(...)` merges `base.http.headers` into `model.request` and
     `request.http.headers`, so `ctx.session.hook("http.request")` receives the
     header directly on `event.request.headers`.

## 3. Part 2 Design: `opencode-antigravity-acp` (`R12`, `R13`, `R14`)

### 3.1 Conditional JSONL Fallback and `multi_replace_file_content` Display Alias (`R12`)

1. In `src/v2.ts`, gate `createOpencodeEditAttributionWriter(...)` behind
   `acpToolPart === undefined`:
   - On fork hosts where `ctx.session.toolPart` is detected (`acpToolPart !== undefined`),
     `editAttribution` is `undefined` so the plugin stops writing per-turn JSONL
     journals while `ctx.session.toolPart` emits canonical `SessionEvent.Tool.*`
     (`displayOnly`) events.
   - On stock OpenCode hosts where `ctx.session.toolPart` is absent,
     `editAttribution` remains active as a backward-compatible fallback.
   - Existing files in `~/.local/state/opencode-antigravity-acp/edit-attribution/`
     are left untouched on disk (never auto-deleted).
2. In `src/plugin/acp/tool-display.ts`, add `"multi_replace_file_content": editSpec`
   to `AGY_TO_NATIVE` so multi-chunk edits map cleanly to `"edit"` with
   allowlisted `path` and `diff: true` for both TUI display and `R12`
   event-driven attribution.

### 3.2 Explicit `readOnly: true` on Shadow Child Sessions (`R13`)

In `src/plugin/acp/host/opencode-shadow-subagent.ts`:

- Include `readOnly: true` alongside `source: "subagent"` and `external: "agy"`
  in both `sessionApi.create({ metadata })` and `updateMetadata(...)`.
- Continue posting correlated child reports via
  `sessionApi.synthetic({ sessionID, text, metadata, delivery: "queue", resume: false })`
  (allowed by the fork read-only contract) and never post synthetic wakeups into
  the parent session.

### 3.3 Compaction Epoch Header Consumer and Persistence (`R14`)

Add a small discriminated representation for the parsed header:

```ts
export type CompactionEpochSignal =
  | { readonly authoritative: false }
  | { readonly authoritative: true; readonly epoch: string | undefined }
```

1. **Header parsing (`src/plugin/acp/transport.ts`):**
   - Read `headers.get("x-opencode-compaction-epoch")`.
   - `null` -> `{ authoritative: false }` (stock OpenCode host; keep
     `<conversation-checkpoint>` tag fallback).
   - Trimmed value `"none"` or `""` -> `{ authoritative: true, epoch: undefined }`.
   - Non-empty trimmed ID -> `{ authoritative: true, epoch: value }`.
   - Pass `compactionEpoch` on `AcpPromptInput` into `runtime.ts` (for primary
     requests; auxiliary requests ignore it).
2. **Persistence (`src/plugin/acp/ports.ts`, `src/plugin/acp/session-map.ts`, `src/plugin/acp/runtime.ts`):**
   - Add optional `compactionEpoch?: string` to `AcpSessionRecord` and
     `MappedSession`, hydrated when loading from `AcpSessionStore` and persisted
     on successful `commitDelta` / establishment commits.
   - Pre-upgrade records have `compactionEpoch: undefined`.
3. **Authoritative planning (`AcpSessionMap.planTurn`):**
   - When `signal.authoritative === false` (header absent, stock OpenCode):
     preserve existing behavior unchanged (`isCompactionCheckpoint(contents[0])`
     check).
   - When `signal.authoritative === true`:
     - Never run `<conversation-checkpoint>` text matching (prevents false
       resets from user messages beginning with that tag and survives upstream
       wrapper format changes).
     - **Cold start (`mapped === undefined`):**
       - If `signal.epoch !== undefined`: return `{ kind: "freshCompaction", promptBlocks }`.
       - If `signal.epoch === undefined` (`"none"`): return `{ kind: "delta", sentCount: 0, promptBlocks }`.
     - **Existing mapping (`mapped !== undefined`):**
       - If `signal.epoch !== mapped.compactionEpoch`:
         - If `signal.epoch !== undefined` (new compaction or revert to an
           earlier compaction epoch): return `{ kind: "freshCompaction", promptBlocks }`.
         - If `signal.epoch === undefined` (reverted past compaction back to
           pre-compaction history): return `{ kind: "replayFresh", prefixBlocks, promptBlocks }`
           (bypassing checkpoint restore against post-compaction checkpoints).
       - If `signal.epoch === mapped.compactionEpoch` (including pre-upgrade
         `undefined === undefined` when `"none"` arrives): proceed directly to
         standard LCP / `delta` / `restoreCheckpoint` / `replayFresh` logic.
   - In `runtime.ts`, when `plan.kind === "freshCompaction"` and
     `signal.authoritative === true`, pass `preserveHead: true` to
     `planChunkedPrefix` (independent of whether `contents[0]` starts with
     `<conversation-checkpoint>`), and commit `compactionEpoch: signal.epoch`
     only after the turn succeeds (preserving session-map commit-on-success).
   - When `R20` warm in-place compaction executes (`requestKind === "compaction"`),
     it does not carry `x-opencode-compaction-epoch` and leaves
     `stored.compactionEpoch` untouched; the subsequent `primary` turn receives
     the new `<compactionMessageID>` and cleanly establishes a fresh compacted
     session.

## 4. Part 3 Design: `~/.config/opencode/plugins/session-files/` (`R12`)

### 4.1 Event-Driven `displayOnly` Attribution Module

Create a pure, testable module
`~/.config/opencode/plugins/session-files/display-attribution.ts` wired into
`ctx.event.subscribe(...)` inside `plugins/session-files/index.ts`.

**Tracked event sequence:**

1. `session.tool.input.started`:
   - Ignore unless `data.displayOnly === true` and `data.name` belongs to
     `MUTATING_TOOLS` (`write`, `edit`, `multiedit`, `patch`) or `SHELL_TOOLS`
     (`bash`, `shell`).
   - Record `{ sessionID, name, kind: "mutator" | "shell", claimedPaths: Set<string>, shellRecorded: boolean }`
     in a bounded per-tracker map keyed by `${sessionID}:${id}` (FIFO-evicted at
     cap, e.g. 512 entries, so abandoned calls cannot leak memory).
2. `session.tool.called`:
   - Look up `${sessionID}:${id}`; ignore untracked (non-`displayOnly` or
     non-tracked tool) calls.
   - **Multi-location ownership check (Section 4.2):** resolve the session's
     owning directory; if it does not match `ctx.location.directory`, drop the
     event without mutating the registry or ledger.
   - **Mutator (`write`, `edit`, `multiedit`, `patch`):** extract target path
     from `data.input` (`path` / `filePath` / `file_path`), resolve relative
     paths against `sessionDirectory(ctx, sessionID)`, deduplicate against
     `claimedPaths` and the process-wide bounded dedup set, append an
     `agent-tool` ledger entry (with root session `r` when child), and register
     a `claim()` when inside `repoRoots`.
   - **Shell (`bash`, `shell`):** extract command from `data.input`
     (`command` / `cmd`), check `mentionsRepo(cmd, roots)` against `repoRoots`
     plus `sessionProjectDir`, deduplicate per `callID`, and append an
     `agent-shell` ledger entry (`c: cmd.slice(0, 500)`, with root session `r`
     when child), matching `shellHook` in `index.ts`.
3. `session.tool.success`:
   - Look up `${sessionID}:${id}`.
   - For mutators, extract any paths from `data.metadata?.files` (entries with a
     non-empty string `path` or `file` field) as a fallback when `called` was
     sparse (e.g. `agy` diff block arrived only on terminal update). Deduplicate
     against already-claimed `(callID, absPath)` pairs, then register any newly
     discovered paths via the same claim + `agent-tool` ledger path.
   - Delete `${sessionID}:${id}` from the active tracker map.
4. `session.tool.failed`:
   - Delete `${sessionID}:${id}` from the active tracker map.

All handler work is fail-open: errors are caught and sent to `recordError(...)`
without breaking the `ctx.event.subscribe` loop.

### 4.2 Multi-Location Event Scoping and Deduplication Invariant

Because `ctx.event.subscribe()` in `packages/core/src/plugin/host.ts` subscribes
to the process-wide `Bus` without filtering by Location, every open Location in
`opencode serve` runs its own `session-files` plugin instance and observes every
session's events. To prevent N open Locations from recording N duplicate claims
and N duplicate ledger rows:

1. **Location ownership filter:** compare the event's owning Location directory
   (`sessionDirectory(ctx, sessionID)`) against `ctx.location.directory`
   (normalized via `resolve(...)`). Only the `session-files` instance whose
   `ctx.location.directory` matches the session's Location processes the event.
2. **Process-wide bounded dedup guard:** keep a small `globalThis`-backed
   FIFO-bounded `Set<string>` (cap 1,024) keyed by
   `${sessionID}:${callID}:${absPath}` (for mutators) and
   `${sessionID}:${callID}:shell` (for shell commands) as a second defense
   during plugin hot-reloads or overlapping subscriptions.

### 4.3 Poller Removal and On-Disk State Preservation

- Remove `~/.config/opencode/plugins/session-files/acp-journal.ts` and
  `acp-journal.test.ts`, plus the `startAcpJournalPolling` import, startup call,
  and teardown stop in `plugins/session-files/index.ts`.
- Do **not** auto-delete `~/.local/state/opencode-session-files/acp-journal-cursor.json`
  or `~/.local/state/opencode-antigravity-acp/edit-attribution/*.jsonl`; leave
  existing state files intact on disk for rollback safety and stock OpenCode
  compatibility.

## 5. Stock OpenCode Compatibility and Upgrade Safety

- **Stock OpenCode hosts (no fork changes):**
  - `R12`: `ctx.session.toolPart` is absent -> `opencode-antigravity-acp` keeps
    `createOpencodeEditAttributionWriter` enabled so external stock consumers
    still receive JSONL records.
  - `R13`: `sessionApi.create({ metadata: { ..., readOnly: true } })` passes
    plain metadata; stock hosts ignore unknown metadata keys without error.
  - `R14`: `x-opencode-compaction-epoch` header is absent -> `transport.ts`
    yields `{ authoritative: false }` and `session-map.ts` preserves the
    existing `<conversation-checkpoint>` text detection unchanged.
- **Upgrade from pre-Batch-3 persisted `AcpSessionRecord` on the fork:**
  - Pre-compaction sessions (`stored.compactionEpoch === undefined`) receiving
    `x-opencode-compaction-epoch: none` normalize `"none"` to `undefined` ->
    `undefined === undefined` -> continue on `delta` with zero spurious resets.
  - Already-compacted sessions (`stored.compactionEpoch === undefined`)
    receiving `x-opencode-compaction-epoch: <msg_id>` trigger one clean
    `freshCompaction` and persist `<msg_id>` for all subsequent turns.

## 6. Verification Matrix

| Area | Automated Verification | Live / Owner E2E Verification |
|---|---|---|
| `R13` fork core + server | `bun test packages/core/test/session-read-only.test.ts` covering all blocked/allowed ops + HTTP 409 | Open shadow child session in rebuilt fork TUI; verify banner, hidden composer, parent shortcut, and HTTP 409 on direct `POST /api/session/<id>/prompt` |
| `R13` fork TUI | `bun test packages/tui/test/session-read-only-banner.test.ts` + `bun run check` | Visual confirmation in fork TUI (no composer even after `esc`) |
| `R14` fork core | `bun test packages/core/test/session-compaction-epoch.test.ts` + `bun run check` | Verify `x-opencode-compaction-epoch` transitions from `none` to `<msg_id>` across live compaction |
| `R12` + `R13` + `R14` plugin | `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --no-cache` (unit tests for `v2.ts`, `tool-display.ts`, `opencode-shadow-subagent.ts`, `transport.ts`, `session-map.ts`, `runtime.ts`) | Rebuild `dist/` + full `opencode serve` restart; confirm edit attribution registers immediately without JSONL growth, shadow metadata carries `readOnly: true`, and post-compaction turn resets cleanly via epoch header |
| `R12` `session-files` | `bun test` in `~/.config/opencode/plugins/session-files/` (display-only mutators, sparse `success` fallback, relative paths, `agent-shell`, multi-location dedup, fail-open) | Perform an `agy` `edit_file` in a scoped repo and run `session_files_status` / `session_files_history` immediately (0 s lag) |


