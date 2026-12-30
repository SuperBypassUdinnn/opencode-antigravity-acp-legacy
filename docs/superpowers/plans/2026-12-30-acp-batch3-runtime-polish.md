# ACP Batch 3 Event-Driven Edit Attribution, Read-Only Shadow Sessions, and Compaction Epoch Signaling Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver event-driven `displayOnly` edit and shell attribution in `session-files` (`R12`), host-side read-only enforcement and TUI banner for `external` shadow child sessions (`R13`), and authoritative `x-opencode-compaction-epoch` signaling with stock OpenCode fallback (`R14`).

**Architecture:** Delivered in three sequential parts across three repositories: Part 1 adds provider-neutral read-only session gating (`ReadOnlyError`, HTTP 409), a TUI read-only banner, and the `x-opencode-compaction-epoch` header in the `opencode` fork; Part 2 updates `opencode-antigravity-acp` to restrict JSONL edit-attribution writing to stock-host fallback, add `multi_replace_file_content` to `tool-display.ts`, stamp `readOnly: true` on shadow child sessions, and consume/persist `compactionEpoch`; Part 3 replaces `acp-journal.ts` polling in `~/.config/opencode/plugins/session-files/` with a multi-location-safe `SessionEvent.Tool.*` subscriber.

**Tech Stack:** TypeScript (`strict`, `verbatimModuleSyntax`; Bun/Effect/SolidJS in `opencode` fork; Vitest 3 / Node ESM in `opencode-antigravity-acp`; Bun test in `~/.config/opencode/plugins/session-files/`).

**Spec:** `docs/superpowers/specs/2026-12-30-acp-batch3-runtime-polish-design.md` (PRD: `~/.config/opencode/docs/product/acp-fork-native-integration/PRD.md`; Covers: `R12`, `R13`, `R14`).

## Global Constraints

- Zero `antigravity-acp`-specific logic or strings in the `opencode` fork; follow the new-file-service plus thin-insertion pattern so `fork-sync` rebases stay clean and `bun run check` passes.
- Reuse `@opencode/protocol` `ConflictError` (HTTP `409 Conflict`) for `Session.ReadOnlyError`; do not add a new protocol error schema unless required.
- Preserve `Session.synthetic` with `resume: false` and `Session.setMetadata` on read-only sessions so `opencode-shadow-subagent.ts` can still update status and post child reports.
- Do not change `@opencode/plugin` hook schemas for `R14`; pass `x-opencode-compaction-epoch` strictly via HTTP headers in `SessionModelRequest.prepare`.
- Do not auto-delete existing on-disk state files (`acp-journal-cursor.json`, `edit-attribution/*.jsonl`).
- In `opencode-antigravity-acp`: extensionless relative imports, no semicolons, double quotes, `import type`, no `as any`/`@ts-ignore`/`empty catch`/`console.log(` in `src/`. Unset `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` when running tests and `scripts/verify_pipeline.py`.
- In `~/.config/opencode`: edit only through the per-session worktree (never shell-write tracked files in the main tree); never `git push` local-only scoped repos.
- Keep `npm run build` manual (operator-driven) unless explicitly requested.

## Review Focus

1. **Multi-location event fan-out in `session-files` (`R12`):** `ctx.event.subscribe()` subscribes to the process-wide `Bus`, so every loaded Location receives every `session.tool.*` event. Without filtering by `sessionDirectory === ctx.location.directory` plus bounded `(callID, absPath)` / `callID` dedup, N open Locations would produce N duplicate ledger rows and N concurrent claims (pinned in Task 6).
2. **Shadow report delivery vs read-only enforcement (`R13`):** `Session.synthetic` must allow `resume: false` on read-only sessions while rejecting `resume !== false` with `ReadOnlyError`, and `Session.setMetadata` must remain open so `opencode-shadow-subagent.ts` can transition `running` -> `reporting` -> `completed` (pinned in Task 1).
3. **TUI composer escape hatch on child sessions (`R13`):** `routes/session/index.tsx` opens `<Composer defaultTab="subagents" />` for sessions with `parentID`, and closing it normally falls through to `<Prompt />`. On read-only sessions, neither `<Composer>` nor `<Prompt />` may render; closing or pressing back returns to `parentID` and `<ReadOnlySessionBanner />` stays shown (pinned in Task 2).
4. **Upgrade safety and pre-compaction sentinel (`R14`):** Fork core must emit `x-opencode-compaction-epoch: none` on pre-compaction `primary` requests so `transport.ts` can distinguish an authoritative fork host (`"none"` -> `epoch: undefined`, tag fallback disabled) from stock OpenCode (absent header -> `<conversation-checkpoint>` fallback). Existing pre-upgrade `AcpSessionRecord` entries (`compactionEpoch: undefined`) must stay on `delta` when `"none"` arrives (pinned in Tasks 3 and 5).
5. **Cold-start and cross-epoch revert semantics (`R14`):** When `stored === undefined` and an authoritative non-`"none"` epoch arrives, `planTurn` must select `freshCompaction` (so `runtime.ts` uses `planChunkedPrefix` with `preserveHead: true`) and persist `compactionEpoch`; reverting from an epoch back to `"none"` must select `replayFresh` and clear `compactionEpoch` (pinned in Task 5).

---

## Part 1: `opencode` Fork (`branch: feat/acp-batch3-readonly-and-compaction-epoch` from `dev`)

### Task 1: Core Read-Only Session Predicate, `Session.ReadOnlyError`, and Server HTTP 409 Mapping (`R13`)

**Files:**
- Create: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/core/src/session/read-only.ts`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/core/src/session/error.ts`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/core/src/session/session.ts`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/core/src/session/synthetic.ts`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/core/src/session/command.ts`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/core/src/session.ts`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/server/src/handlers/session.ts`
- Test: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/core/test/session-read-only.test.ts`

**Interfaces:**
- Consumes: `SessionSchema.Info`, `requireOpen`, `ClosedError`, `SessionSynthetic`, `SessionCommand`, `ConflictError` in `packages/server/src/handlers/session.ts`.
- Produces:
  - `isReadOnlyMetadata(metadata)` and `externalSource(metadata)` in `packages/core/src/session/read-only.ts`.
  - `Session.ReadOnlyError` tagged error in `packages/core/src/session/error.ts` and re-exported from `packages/core/src/session.ts`.
  - `requireWritable(session)` enforced in `prompt`, `shell`, `skill`, `compact`, `resume`, `command`, `revert.stage`, `switchAgent`, `switchModel`, and `synthetic` when `resume !== false`; `synthetic({ resume: false })`, `setMetadata`, `archive`, `unarchive`, `remove`, and `rename` remain allowed.
  - Server handler helper `readOnlySession(error)` mapping `Session.ReadOnlyError` -> `ConflictError` (HTTP 409) with `error.message`.

- [ ] **Step 1: Create feature branch in `opencode` fork**
  Run: `git -C /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode checkout -b feat/acp-batch3-readonly-and-compaction-epoch dev`
- [ ] **Step 2: Write failing unit/integration tests in `packages/core/test/session-read-only.test.ts`**
  Cover: `isReadOnlyMetadata` (`readOnly: true`, `external: "agy"`, empty/whitespace `external`, absent metadata); rejecting `prompt`, `shell`, `skill`, `compact`, `resume`, `command`, `revert`, `switchAgent`, `switchModel`, and `synthetic({ resume: true })` with `Session.ReadOnlyError`; allowing `synthetic({ resume: false })`, `setMetadata`, `rename`, `archive`, and `remove` on a `{ source: "subagent", external: "agy", readOnly: true }` session.
- [ ] **Step 3: Run test to verify failure**
  Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/core && test-gate bun test test/session-read-only.test.ts`
  Expected: FAIL (`Cannot find module '../src/session/read-only'`).
- [ ] **Step 4: Implement `read-only.ts`, `ReadOnlyError`, `requireWritable` gates, and HTTP 409 mapping in `packages/server/src/handlers/session.ts`**
  Keep `Session.ReadOnlyError` caught alongside `Session.ClosedError` on every affected route in `packages/server/src/handlers/session.ts`.
- [ ] **Step 5: Run tests to verify pass**
  Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/core && test-gate bun test test/session-read-only.test.ts`
  Expected: PASS.
- [ ] **Step 6: Commit in `opencode` fork**
  Commit message: `feat(core): enforce read-only external sessions with ReadOnlyError`

### Task 2: TUI Read-Only Session Banner and Composer Suppression (`R13`)

**Files:**
- Create: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/tui/src/routes/session/read-only-banner.tsx`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/tui/src/routes/session/index.tsx`
- Test: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/tui/test/session-read-only-banner.test.ts`

**Interfaces:**
- Consumes: `session()?.metadata`, `session()?.parentID`, semantic theme tokens in `packages/tui`.
- Produces:
  - `isReadOnlySession(metadata)`, `formatReadOnlySummary(metadata, hasParent)`, and `<ReadOnlySessionBanner />` in `read-only-banner.tsx`.
  - Thin insertion in `routes/session/index.tsx` suppressing `<Composer>` and `<Prompt />` whenever `readOnlySession()` is true and rendering `<ReadOnlySessionBanner />`.

- [ ] **Step 1: Write failing unit tests in `packages/tui/test/session-read-only-banner.test.ts`**
  Cover: `isReadOnlySession` (`{ external: "agy" }`, `{ readOnly: true }`, normal subagent without `external`/`readOnly` returns false); `formatReadOnlySummary` formatting external source, `state` (`running` / `reporting` / `completed`), and parent return hint.
- [ ] **Step 2: Run test to verify failure**
  Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/tui && test-gate bun test test/session-read-only-banner.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Create `read-only-banner.tsx` and wire thin insertion in `routes/session/index.tsx`**
  Ensure `<Composer open={!readOnlySession() && composerVisible()} ... />` and `<Match when={readOnlySession()}><ReadOnlySessionBanner ... /></Match>` precede `<Match when={!disabled()}>` so `<Prompt />` cannot appear even after pressing `esc`.
- [ ] **Step 4: Run TUI test to verify pass**
  Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/tui && test-gate bun test test/session-read-only-banner.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit in `opencode` fork**
  Commit message: `feat(tui): hide composer and render banner for read-only sessions`

### Task 3: Core Authoritative `x-opencode-compaction-epoch` Header (`R14`)

**Files:**
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/core/src/session/context.ts`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/core/src/session/runner/llm.ts`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/core/src/session/model-request.ts`
- Test: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/core/test/session-compaction-epoch.test.ts`

**Interfaces:**
- Consumes: `history.entries` in `SessionContext.primary`, `SessionModelRequest.Input`.
- Produces:
  - `compactionEpoch?: SessionMessage.ID` returned by `SessionContext.primary` / `load`, forwarded in `runner/llm.ts`, and emitted on `primary` requests as HTTP header `x-opencode-compaction-epoch: <id | "none">` (omitted on `compaction`/`title`/`generate`).

- [ ] **Step 1: Write failing unit tests in `packages/core/test/session-compaction-epoch.test.ts`**
  Cover: `SessionModelRequest.primary` emitting `x-opencode-compaction-epoch: none` when `compactionEpoch` is undefined; emitting `x-opencode-compaction-epoch: msg_cmp_1` when `compactionEpoch` is set; `compaction`/`title`/`generate` omitting the header; `SessionContext` extracting `id` only when `entries[0].message` has `type === "compaction"` and `status === "completed"`.
- [ ] **Step 2: Run test to verify failure**
  Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/core && test-gate bun test test/session-compaction-epoch.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement thin insertions in `context.ts`, `runner/llm.ts`, and `model-request.ts`**
  Keep plugin hook schemas untouched.
- [ ] **Step 4: Run targeted tests and fork monorepo check**
  Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/core && test-gate bun test test/session-compaction-epoch.test.ts test/session-read-only.test.ts && cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode && "$HOME/.scripts/lowprio" -- bun run check`
  Expected: PASS.
- [ ] **Step 5: Commit in `opencode` fork**
  Commit message: `feat(core): emit x-opencode-compaction-epoch header on primary requests`

---

## Part 2: `opencode-antigravity-acp` (`branch: feat/acp-batch3-runtime-polish` from `main`)

### Task 4: Conditional JSONL Fallback, `multi_replace_file_content` Display Alias, and Shadow `readOnly: true` (`R12`, `R13`)

**Files:**
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp/src/v2.ts`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp/src/v2.test.ts`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp/src/plugin/acp/tool-display.ts`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp/src/plugin/acp/tool-display.test.ts`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp/src/plugin/acp/host/opencode-shadow-subagent.ts`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp/src/plugin/acp/host/opencode-shadow-subagent.test.ts`

**Interfaces:**
- Consumes: `acpToolPart` detection in `src/v2.ts`, `AGY_TO_NATIVE` in `src/plugin/acp/tool-display.ts`, `ShadowSessionHostAPI` in `src/plugin/acp/host/opencode-shadow-subagent.ts`.
- Produces:
  - `editAttribution` created only when `acpToolPart === undefined` (stock OpenCode fallback); `undefined` when native `toolPart` events are available.
  - `mapToolForDisplay("multi_replace_file_content")` resolves to `editSpec` (`name: "edit"`, `diff: true`, allowlisted `path`).
  - Shadow session `create` and `updateMetadata` both include `readOnly: true` alongside `source: "subagent"` and `external: "agy"`.

- [ ] **Step 1: Create feature branch in `opencode-antigravity-acp`**
  Run: `git checkout -b feat/acp-batch3-runtime-polish main`
- [ ] **Step 2: Write failing tests in `v2.test.ts`, `tool-display.test.ts`, and `opencode-shadow-subagent.test.ts`**
  Cover: `v2.ts` omitting JSONL `editAttribution` when `ctx.session.toolPart` is present and enabling it when absent; `mapToolForDisplay("multi_replace_file_content")` returning `editSpec`; `opencode-shadow-subagent.ts` sending `readOnly: true` in both `create` and `update`.
- [ ] **Step 3: Run targeted tests to verify failure**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/v2.test.ts src/plugin/acp/tool-display.test.ts src/plugin/acp/host/opencode-shadow-subagent.test.ts`
  Expected: FAIL.
- [ ] **Step 4: Implement changes in `src/v2.ts`, `src/plugin/acp/tool-display.ts`, and `src/plugin/acp/host/opencode-shadow-subagent.ts`**
  Keep existing `opencode-edit-attribution.ts` intact for stock OpenCode fallback; do not delete any files on disk.
- [ ] **Step 5: Run targeted tests to verify pass**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/v2.test.ts src/plugin/acp/tool-display.test.ts src/plugin/acp/host/opencode-shadow-subagent.test.ts`
  Expected: PASS.
- [ ] **Step 6: Commit in `opencode-antigravity-acp`**
  Commit message: `feat(acp): gate JSONL edit attribution on stock fallback, map multi_replace_file_content, and mark shadow sessions readOnly`

### Task 5: Authoritative `x-opencode-compaction-epoch` Consumer, Persistence, and Stock Fallback (`R14`)

**Files:**
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp/src/plugin/acp/ports.ts`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp/src/plugin/acp/session-map.ts`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp/src/plugin/acp/session-map.test.ts`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp/src/plugin/acp/transport.ts`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp/src/plugin/acp/transport.test.ts`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp/src/plugin/acp/runtime.ts`
- Modify: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp/src/plugin/acp/runtime.test.ts`

**Interfaces:**
- Consumes: HTTP header `x-opencode-compaction-epoch` on incoming `Request` in `transport.ts`, `AcpSessionStore` records in `runtime.ts`.
- Produces:
  - `CompactionEpochSignal` discriminated union (`{ authoritative: false } | { authoritative: true; epoch: string | undefined }`) and optional `compactionEpoch?: string` on `AcpSessionRecord` and `MappedSession`.
  - `parseCompactionEpochHeader(header: string | null): CompactionEpochSignal` in `transport.ts` (`null` -> non-authoritative stock fallback; `"none"` / `""` -> authoritative `undefined`; non-empty -> authoritative trimmed ID).
  - Updated `AcpSessionMap.planTurn(key, contents, compactionEpoch?)` implementing authoritative cold-start (`freshCompaction`), epoch transition (`freshCompaction`), revert-to-`"none"` (`replayFresh`), same-epoch tag-bypass (`delta` / `restoreCheckpoint` / `replayFresh`), and stock fallback.
  - `runtime.ts` hydrating and committing `compactionEpoch` on success only, passing `preserveHead: true` to `planChunkedPrefix` on authoritative `freshCompaction`, and leaving `R20` in-place compaction unaffected.

- [ ] **Step 1: Write failing tests in `session-map.test.ts`, `transport.test.ts`, and `runtime.test.ts`**
  Cover:
  1. `parseCompactionEpochHeader`: `null`, `""`, `"none"`, `"  none  "`, `"msg_cmp_1"`.
  2. Authoritative `"none"` with leading `<conversation-checkpoint>` user text stays on `delta` (no false reset).
  3. Authoritative `"none"` against pre-upgrade stored record (`compactionEpoch: undefined`) stays on `delta`.
  4. Cold start (`stored === undefined`) with authoritative `"msg_cmp_1"` chooses `freshCompaction` (even without `<conversation-checkpoint>` tag) and commits `compactionEpoch: "msg_cmp_1"`.
  5. Epoch change `"msg_cmp_1"` -> `"msg_cmp_2"` (and revert `"msg_cmp_2"` -> `"msg_cmp_1"`) chooses `freshCompaction` with chunked `preserveHead: true` and updates `compactionEpoch` only on prompt success (failure preserves previous epoch).
  6. Revert `"msg_cmp_1"` -> `"none"` chooses `replayFresh` and clears `compactionEpoch` to `undefined`.
  7. Header absent (`null`) preserves legacy `<conversation-checkpoint>` fallback end-to-end.
  8. `R20` warm in-place compaction ignores epoch header and subsequent `primary` turn with new epoch resets cleanly.
- [ ] **Step 2: Run targeted tests to verify failure**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run src/plugin/acp/session-map.test.ts src/plugin/acp/transport.test.ts src/plugin/acp/runtime.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement changes in `ports.ts`, `session-map.ts`, `transport.ts`, and `runtime.ts`**
  Keep session-map commit-on-success invariant intact (never advance `compactionEpoch` before prompt completion).
- [ ] **Step 4: Run full plugin verification pipeline and sync CodeGraph**
  Run: `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --no-cache && codegraph sync .`
  Expected: PASS (`npm test`, `typecheck`, `typecheck:scripts`, `knip`, source hygiene, doc drift).
- [ ] **Step 5: Commit in `opencode-antigravity-acp`**
  Commit message: `feat(acp): consume authoritative x-opencode-compaction-epoch header with stock fallback`

---

## Part 3: `~/.config/opencode` (`plugins/session-files/`, via per-session worktree)

### Task 6: Event-Driven `displayOnly` Attribution Consumer and Poller Removal (`R12`)

**Files:**
- Create: `~/.config/opencode/plugins/session-files/display-attribution.ts`
- Create: `~/.config/opencode/plugins/session-files/display-attribution.test.ts`
- Modify: `~/.config/opencode/plugins/session-files/index.ts`
- Delete: `~/.config/opencode/plugins/session-files/acp-journal.ts`
- Delete: `~/.config/opencode/plugins/session-files/acp-journal.test.ts`

**Interfaces:**
- Consumes: `ctx.event.subscribe()` stream (`session.tool.input.started`, `session.tool.called`, `session.tool.success`, `session.tool.failed`), `claim`, `appendEdit`, `sessionRoot`, `sessionDirectory`, `sessionProjectDir`, `mentionsRepo`, `repoRoots`, `ctx.location.directory`.
- Produces:
  - `createDisplayAttributionHandler(deps)` handling `displayOnly` mutators (`write`, `edit`, `multiedit`, `patch`) and shell tools (`bash`, `shell`) with Location ownership filtering (`resolve(sessionDir) === resolve(locationDir)`), bounded per-call tracking (cap 512), process-wide bounded dedup (`globalThis`, cap 1,024), `called` immediate claim + `success` `metadata.files` fallback, relative-path resolution, and fail-open error reporting.
  - Zero polling timers (`acp-journal.ts` removed; on-disk `acp-journal-cursor.json` and `edit-attribution/*.jsonl` untouched).

- [ ] **Step 1: Write failing unit tests in `display-attribution.test.ts`**
  Cover:
  1. Non-`displayOnly` tool events are ignored (no double-claim with `execute.before`).
  2. `displayOnly` `write`/`edit` registers claim + `agent-tool` ledger (with root session `r`) immediately on `session.tool.called`, resolving relative paths against `sessionDirectory`.
  3. Sparse `session.tool.called` (missing `input.path`) falls back to `session.tool.success` `metadata.files[].path`, and duplicate `(callID, absPath)` across `called` + `success` registers only once.
  4. `displayOnly` `shell`/`bash` mentioning a scoped repo or project dir records one `agent-shell` ledger entry (`c` truncated to 500 chars) and ignores unrelated commands.
  5. Multi-location fan-out: an instance with a non-matching `locationDirectory` skips the event completely, and process-wide dedup prevents double registration across overlapping instances.
  6. `session.tool.failed` cleans up tracked state; thrown errors route to `onError` without throwing out of the event handler.
- [ ] **Step 2: Run test to verify failure**
  Run inside the worktree's `plugins/session-files`: `test-gate bun test display-attribution.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement `display-attribution.ts`, wire it into `index.ts` event loop, and delete `acp-journal.ts` + `acp-journal.test.ts`**
  Use `session_files_status` before committing in `~/.config/opencode`; land the per-session worktree cleanly after tests pass.
- [ ] **Step 4: Run full `session-files` test suite**
  Run inside the worktree's `plugins/session-files`: `test-gate bun test`
  Expected: PASS (all existing tests + new `display-attribution.test.ts` green).
- [ ] **Step 5: Code review (two-axis) and commit in `~/.config/opencode`**
  Run Standards + Spec code-review on the implementation changes, resolve any blocking findings, land worktree, and commit with: `feat(session-files): replace ACP JSONL polling with event-driven displayOnly attribution`

---

## Part 4: Cross-Repo Verification and Live E2E Gate

- [ ] **Step 1: Two-axis `code-review` (Standards + Spec)** on each implementation PR/branch (`opencode` fork, `opencode-antigravity-acp`, and `~/.config/opencode/plugins/session-files`) before committing/merging.
- [ ] **Step 2: Owner build and restart**
  1. Rebuild `opencode` fork binary (after PR merge into `dev`) and `npm run build` in `opencode-antigravity-acp` (after PR merge into `main`).
  2. Full restart of `opencode serve`.
- [ ] **Step 3: Live E2E checks (record PASS or NOT PERFORMED with blocker)**
  1. `R12`: Edit a file in a scoped repo via `agy` and immediately run `session_files_status` / `session_files_history` -> claim and `agent-tool` entry present with 0 s lag and no new JSONL writes.
  2. `R13`: Open an `external: "agy"` shadow child session in TUI -> read-only banner shown, composer hidden (even after `esc`), parent shortcut works; direct `POST /api/session/<id>/prompt` returns HTTP `409`.
  3. `R14`: Trigger compaction on a live `antigravity-acp` session -> next primary turn receives `x-opencode-compaction-epoch: <msg_id>`, establishes a fresh compacted `agy` session, and subsequent turns stay on `delta`.
- [ ] **Step 4: Update `~/.config/opencode/docs/superpowers/INDEX.md`**
  Mark Batch 3 (`R12`, `R13`, `R14`) done on the `acp-fork-native-integration` product row (completing all `R1`-`R20` requirements in the PRD).


