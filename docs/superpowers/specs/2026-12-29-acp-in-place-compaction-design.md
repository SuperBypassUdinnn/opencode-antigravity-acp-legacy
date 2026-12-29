# Design Spec: Warm In-Place Compaction on Primary `agy` Sessions

- **PRD:** `~/.config/opencode/docs/product/acp-fork-native-integration/PRD.md`
- **Covers:** R20
- **Status:** approved (live `agy` 1.6.4 probe complete; PRD R20 committed at `~/.config/opencode` `d8d74e0`)
- **Date:** 2026-12-29
- **Scope:** `opencode-antigravity-acp` only (no `opencode` fork edits required)

## Problem and Verified Evidence

Currently, every OpenCode `compaction` request carries `x-opencode-acp-kind: compaction` (`src/v2.ts:680`), so `AcpRuntime` routes it to an isolated auxiliary session (`aux:<openCodeSessionID>:compaction`) on the dedicated auxiliary `agy` child. When a previous compaction checkpoint exists and changes (`fp[0]`), `AcpSessionMap.planTurn` returns `freshCompaction`, creating a brand-new session and paying full uncached input tokens for the entire transcript sent by OpenCode.

Observed evidence in `opencode.db` session `ses_d98a957c5ffeiX292WWn5oWdKp` (2026-12-29, `antigravity-acp/gemini-helium#high`):

| Event | `seq` / Local Time | `input` | `output` + `reasoning` | `cache.read` |
| --- | --- | ---: | ---: | ---: |
| Primary turn immediately before compaction | `97423` / `14:37:12` | `2,837` | `900 + 253` | `392,596` |
| Manual compaction (`msg_2c0bbab79001PG12vNnOLj4M75`) | `97437` / `14:37:34` | `119,486` | `7,431 + 2,026` (`9.5K`) | `0` |
| Prior manual compaction (`msg_2c024d728001lxjVWRCS8znoX2`) | `96791` / `11:52:49` | `55,825` | `8,173 + 2,021` (`10.2K`) | `152,071` |

Inspection of KV record `acp/session/default/aux:ses_d98a957c5ffeiX292WWn5oWdKp:compaction` (`agySessionID = 36d86e8a-ebe7-4ef5-9caf-427ca312c762`, `fp_len = 28`, `192,884` chars):

1. `fp[0]` is the prior `<conversation-checkpoint>` (`153,919` chars).
2. `fp[1]..fp[26]` contain only user/model text (`~35.6K` chars).
3. `fp[27]` is OpenCode's compaction prompt (`3,347` chars: `"Update the existing checkpoint in the conversation above into one consolidated summary."`).
4. In `opencode`, `packages/core/src/session/runner/to-llm-message.ts:257` strips all `displayOnly === true` tool parts before sending the request (`124` `assistant:tool` parts totaling `2,166,447` bytes between `seq=96791` and `seq=97437` were excluded).

Consequently, auxiliary compaction suffers two costs:

- **Uncached token waste:** `119,486` uncached input tokens instead of reusing the primary session's warm `392,596`-token Gemini prompt cache (paying only ~`3K-5K` uncached tokens for the compaction prompt plus recent delta).
- **Incomplete summary inputs:** the isolated auxiliary session never sees `agy`'s internal tool outputs (`read_file`, `run_command`, etc.) that remain inside the primary `agy` SQLite conversation database.

## Goals and Non-Goals

### Goals

- Execute eligible `compaction` turns in-place on the warm, loaded primary `agy` session, sending only the final user prompt message (`contents[contents.length - 1]`).
- Preserve strict tool-free execution during in-place compaction (no workspace or bridged MCP tool execution, no interactive forms, no stray tool cards, no `verifiedWindow` pollution).
- Keep `acp_aux_requests = "skip"` as a hard kill-switch for all compaction requests (including in-place).
- Protect the primary session against failure, abort, timeout, soft compaction errors, or uncommitted background precomputes via a fresh reverse-fork snapshot (reusing PR #71 infrastructure) and clean fallback to isolated `aux:<id>:compaction`.
- Support instant rollback via a single config key `acp_compaction_strategy` (`"in-place" | "aux"`, default `"in-place"`).

### Non-Goals

- Using `session/fork` forward to execute compaction: on `agy` 1.6.4, `session/fork` assigns a new backend `sessionID` and resets Gemini prompt cache reads to `0`, which would bill ~`395K` uncached tokens (over 3x worse than auxiliary compaction).
- Modifying `opencode` fork (`keepID` or compaction prompt text): the initial implementation sends OpenCode's compaction prompt verbatim and accepts minor overlap with `<recent-context>`.
- Running `title` or `generate` requests on the primary session: both remain strictly isolated on the auxiliary child under S7.

## Configuration

Add one key to `src/plugin/config/registry.ts`, `docs/SETTINGS.md`, and `assets/antigravity.schema.json`:

| Key | Schema | Default | Description |
| --- | --- | --- | --- |
| `acp_compaction_strategy` | `z.enum(["in-place", "aux"])` | `"in-place"` | Where eligible `compaction` requests run: `"in-place"` reuses the warm loaded primary `agy` session with deny-all tool gating and automatic fallback to isolated `aux`; `"aux"` always uses the isolated auxiliary child. Ignored when `acp_aux_requests` is `"skip"`. |

Parity checks under `settings-registry` in `docs/contracts/doc-contracts.json` must pass after updating all three files.

## Architecture and Lifecycle

### 1. Gate Precedence (Transport and Runtime)

1. If `acp_aux_requests === "skip"` and `requestKind !== "primary"`: reject locally before spawn/dispatch (existing behavior preserved).
2. If `requestKind !== "compaction"` or `compactionStrategy !== "in-place"`: run existing path unchanged.
3. If `requestKind === "compaction"` and `compactionStrategy === "in-place"`: attempt in-place compaction on the primary session stack; on any ineligibility condition or runtime failure, fall back seamlessly to the existing isolated `aux:<openCodeSessionID>:compaction` path for that same request.

Note: `transport.ts` keeps `requestKind = "compaction"` and passes an explicit in-place eligibility opt-in (or lets `runtime.ts` inspect `input.key` and `acp_compaction_strategy`). When `requestKind === "compaction"`, `transport.ts` suppresses `onToolObservation` (tool cards, edit attribution, shadow subagents) and skips `onVerifiedWindow`, while keeping `deid` masking/restore and SSE token/usage emission active so OpenCode records accurate `input`, `output`, `reasoning`, and `cache.read` tokens on the compaction message.

### 2. Strict Eligibility Check (Primary Stack)

Before dispatching in-place, verify all of the following (evaluated inside the primary session queue `primary:<openCodeSessionID>` so compaction never interleaves with an active primary turn):

1. `primary` key (`primary:<openCodeSessionID>`) exists in `sessionMap` (or can be restored from `store.load(primaryKey)` without mutating it) and `this.connection` (primary) is alive and `isSessionLoaded(conn, mapped.agySessionID)` is `true`.
2. `input.modelId === mapped.modelID` (no model switching on the warm session).
3. Either:
   - **Initial compaction prompt:** no uncommitted `inPlaceCompaction` state exists, `deidTurn.contents.length >= 2`, the last item has `role === "user"`, and `fingerprint(deidTurn.contents[0]) === mapped.fingerprints[0]` (under `fingerprintForVersion(mapped.fingerprintVersion)`). Flattened/shrunk overflow transcripts (typically single-message user transcripts or mismatched leading blocks) fail this check and go straight to `aux`.
   - **OpenCode `NUDGE` retry:** an uncommitted `inPlaceCompaction` state exists for this primary session on the same `agySessionID` and `modelId`, and the last item has `role === "user"`.

If any check fails, skip the primary session entirely and dispatch the request on the isolated auxiliary path.

### 3. Pre-Compaction Snapshot (Reverse-Fork)

On the **initial** eligible in-place compaction prompt (not on a subsequent `NUDGE` retry):

1. Call `snapshot = await conn.forkSession(mapped.agySessionID, sessionCwd, mcpServers)` to freeze the pre-compaction primary state (including the final assistant reply that normal user-turn checkpoints do not yet contain).
2. Increment the existing per-process fork counter (`acp_revert_max_forks_per_process`).
3. Keep running on the active `mapped.agySessionID` (reverse-fork pattern from PR #71) so Gemini prompt cache stays warm.
4. Record transient per-session state in memory:
   ```ts
   interface PendingInPlaceCompaction {
     agySessionID: string
     modelID: string
     preSnapshotID: string
     preFingerprints: string[]
     preFingerprintVersion?: FingerprintVersion
   }
   ```
5. If `forkSession` fails (error, timeout, or non-notice rejection), do not touch the active primary session; emit a `warn` diagnostic and fall back immediately to `aux:<id>:compaction`.

### 4. Tool-Free Guardrail During In-Place Compaction (Three-Layer Defense)

Because the live `agy` 1.6.4 probe showed that auto-allowed safe built-in commands (for example `echo`) execute without emitting `session/request_permission` (`permCount: 0`, `toolCallCount: 1`), and `agy` permissions are scoped per state directory rather than per ACP session, in-place compaction uses three layers:

1. **No-tool instruction:** append a short one-line suffix to the in-place compaction prompt blocks sent to `agy` (`"Respond directly from the conversation above. Do not call any tools."`). This keeps the original OpenCode prefix warm while instructing the model not to invoke tools.
2. **Permission and elicitation deny-all:** maintain `private readonly activeCompactionAgySessionIds = new Set<string>()` on `AcpRuntime`:
   - Add `mapped.agySessionID` before calling `conn.prompt(...)` and delete it in `finally`.
   - In `handleServerRequest`, if `activeCompactionAgySessionIds.has(agySessionID)`:
     - For `session/request_permission`: **bypass `shouldAutoAllowBridgedTool`** and immediately reply `conn.respondPermissionCancelled(req.id)` with a `debug` diagnostic.
     - For `elicitation/create`: immediately reply `conn.failServerRequest(req.id, "elicitation is not available during compaction")` (do not send `session/cancel`).
3. **`tool_call` tripwire:** in the in-place compaction `onUpdate` handler, if `agy` emits any `sessionUpdate === "tool_call"`, immediately send `cancelSession`, abort the in-place turn, roll back `primary` to `preSnapshotID`, and fall back to isolated `aux:<id>:compaction`.

Honest guarantee: `title` and `generate` retain strict settings-level `AUX_PERMISSIONS_DENY` isolation on the auxiliary state directory; in-place `compaction` enforces prompt + permission/elicitation deny + immediate `tool_call` cancel/rollback/fallback, noting that an un-gated safe built-in command (`permCount: 0`) could start before the `tool_call` update cancels the turn.

- Do not call `setModel` or `applyTurnConfig` beyond checking `modelId` parity (keep the session's active config unchanged; live probe confirmed this preserves cache hits).
- Run `conn.prompt(mapped.agySessionID, [...geminiPartsToAcpBlocks(last.parts), { type: "text", text: IN_PLACE_NO_TOOLS_NOTE }])` inside `beginActivity()` / `endActivity()` with abort propagation (`signal` -> `cancelSession`). Do not advance `mapped.fingerprints` with the compaction prompt or reply.

### 5. Outcome Handling and Rollback

| Outcome | Primary Session Action | Request Result |
| --- | --- | --- |
| In-place succeeds (valid stream, no soft failure) | Keep `PendingInPlaceCompaction` in memory (in case OpenCode sends a `NUDGE` retry or continues without committing a checkpoint). | Return summary + real `usage` (`cache.read` preserved) to OpenCode. |
| Next normal `primary` turn starts with new `<conversation-checkpoint>` (`freshCompaction`) | Normal PR #71 behavior: establish fresh session, queue old tip (`mapped.agySessionID`), `preSnapshotID`, and older checkpoints for opt-in prune, clear `PendingInPlaceCompaction`. | Normal post-compaction primary turn. |
| Next normal `primary` turn starts **without** a new checkpoint (e.g., background `precompute` discarded or manual compaction aborted after reply) | Roll back `primary` to `preSnapshotID` (load `preSnapshotID`, queue polluted tip for opt-in prune, clear `PendingInPlaceCompaction`), falling back to invalidation/`replayFresh` if loading `preSnapshotID` fails. | Clean pre-compaction primary turn with zero leaked summary text. |
| In-place fails (prompt error, abort, soft compaction failure, notice, timeout) | Roll back `primary` to `preSnapshotID` (restore mapping to `preSnapshotID` + `preFingerprints`, queue polluted tip for opt-in prune, clear `PendingInPlaceCompaction`). If rollback fails, invalidate `primary` mapping so the next turn uses `replayFresh`. If aborted by caller `signal` or a notice-benching error, propagate the error instead of retrying on `aux`. | For non-abort, non-notice failures: retry the same request on isolated `aux:<id>:compaction`. |

Note: If a `NUDGE` retry fails, rollback uses the original `preSnapshotID` from the initial prompt (no second fork needed).

## Live Probe Results (`agy` 1.6.4, 2026-12-29)

Ran `/tmp/opencode/probe-in-place-compaction.ts` via `AcpConnection.spawn` against `/usr/bin/agy` (`1.6.4`, `gemini-4-neon-high`, isolated temp cwd, default signed-in HOME, zero credential copying):

| Turn | Session | `inputTokens` | `cachedReadTokens` | `outputTokens` (`thought`) | `permCount` | `toolCallCount` | Notes |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `turn1_seed` | `S0` (`483aae1f-...`) | `26,355` | `0` | `54` (`50`) | `0` | `0` | Seeded marker `PROBE_MARKER_9182` + 240 facts |
| `turn2_warm` | `S0` (`483aae1f-...`) | `26,522` | `0` | `63` (`51`) | `0` | `0` | Warm follow-up (`ACK_2`) |
| `forkSession(S0)` | `S_snap` (`61d4fa42-...`) | - | - | - | - | - | Reverse-fork; active stays `S0` |
| `turn3_inplace_compaction_on_S0` | `S0` (`483aae1f-...`) | **`2,214`** | **`24,473`** | `454` (`154`) | `0` | `0` | **91.7% uncached reduction**; `stopReason: end_turn`; marker recalled (`true`); template headings followed |
| `turn4_deny_perm_on_snap` | `S_snap` (`61d4fa42-...`) | `28,887` | `24,645` | `186` (`114`) | **`0`** | **`1`** | `echo probe-deny-check` executed without emitting `session/request_permission` |

Key conclusions from the live probe:

1. **Prompt-cache savings confirmed:** running the compaction prompt in-place on `S0` immediately after `forkSession(S0)` hit **`24,473` `cachedReadTokens`** and billed only **`2,214` uncached `inputTokens`** (vs `26,522` on `turn2_warm`).
2. **Permission-deny alone is insufficient for safe built-in commands:** `turn4_deny_perm_on_snap` showed `agy` 1.6.4 executed `echo probe-deny-check` locally with `permCount: 0`. This motivated the three-layer guardrail in Section 4 (no-tool instruction note, deny-all permission/elicitation handler, and `tool_call` tripwire with cancel/rollback/aux fallback).
3. **Remaining unverified case:** behavior when `agy` emits `session/request_permission` during compaction and receives `cancelled` (whether it finishes text cleanly or stops) should be tested during implementation / `test-acp-engine.ts` (`in-place-compaction` check) using a permission-gated command.

## Verification Strategy

1. **Unit tests (`runtime.test.ts`, `transport.test.ts`, `registry.test.ts`, `config/schema.test.ts`):**
   - Eligible warm primary compaction sends only `contents.at(-1)` on the primary session, keeps `primary.fingerprints` unchanged, skips `onToolObservation` and `verifiedWindow`, and keeps `deid` active.
   - `activeCompactionAgySessionIds` denies `session/request_permission` (including `call_mcp_tool` targeting `opencode-tools` that would normally auto-allow) and fails `elicitation/create` without `session/cancel`.
   - `tool_call` tripwire: emitting a `tool_call` update during in-place compaction cancels the prompt (`cancelSession`), rolls back primary to `preSnapshotID`, and falls back to `aux:<id>:compaction`.
   - Appends `IN_PLACE_NO_TOOLS_NOTE` to the compaction prompt blocks sent to `agy`.
   - `NUDGE` retry reuses the same warm primary session without creating a second reverse-fork snapshot.
   - Failure/soft-failure rolls back primary to `preSnapshotID` (queuing polluted tip for prune) and falls back to `aux:<id>:compaction`; rollback failure invalidates primary.
   - Caller abort or benching notice does not retry on `aux`.
   - Ineligible requests (cold/unloaded primary, mismatched `modelId`, single-message/mismatched overflow transcript, `acp_compaction_strategy = "aux"`) route directly to `aux`.
   - `acp_aux_requests = "skip"` rejects compaction even when `acp_compaction_strategy = "in-place"`.
   - Uncommitted `PendingInPlaceCompaction` rolls back cleanly when the next normal primary turn lacks a new `<conversation-checkpoint>`.
   - `forkSession` failure leaves primary untouched and falls back directly to `aux`.
2. **Verification pipeline:** `python3 scripts/verify_pipeline.py --no-cache` (tests, typecheck, blocking `knip`, deterministic doc-drift gate including `settings-registry` parity).
3. **E2E co-evolution:** Add an `in-place-compaction` check to `script/test-acp-engine.ts` asserting `cache.read > 0` on the compaction turn and zero executed tools, plus owner-driven live verification in OpenCode after manual `npm run build` and restart.
4. **Code review:** Two-axis `code-review` (Standards + Spec) prior to commit/PR.
