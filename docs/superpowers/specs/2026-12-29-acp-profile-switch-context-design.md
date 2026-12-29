# Mini-Spec: Profile-Switch Context Continuity and Session Handoff

Date: 2026-12-29
Status: Ready for approval (decisions finalized via grilling 2026-12-29)
Scope: `opencode-antigravity-acp` (`src/plugin/profiles/*`, `src/plugin/acp/runtime.ts`, `src/tui/panels.ts`)

## 1. Problem Statement

Switching a session from one named profile to another (for example, `pro-fadlonudin86` to `free-tier`) resets the session's `agy` state and can feel like context loss. Inspection of the current codebase on `main` (`ede26e5`) and session `ses_d98a957c5ffeiX292WWn5oWdKp` shows two distinct causes:

1. **Structural boundary (expected by design):** Each profile has an isolated `$HOME`, separate credentials, and its own `agy` SQLite conversation store. `agy` session IDs, reverse-fork checkpoints, internal built-in tool outputs not mirrored in OpenCode messages, thought signatures, and Gemini prompt cache cannot be copied across profiles.
2. **Concrete switch-path bugs and blind spots (unintended):**
   - **Same-profile switch wipes active state:** `ProfileRequestRouter.selectSessionProfile()` (`src/plugin/profiles/router.ts:107-135`) does not short-circuit when `profileID === currentProfileID`. Re-selecting the already-bound profile clears the session mapping when `hasStored` is true and forces a fresh `agy` session.
   - **Cold-start `hasStoredSession()` misses persisted records:** `ProfileRuntimeManager.hasStoredSession()` (`src/plugin/profiles/runtime-manager.ts:171-181`) only inspects `this.stores.get(profileID)`, which is populated lazily in `createStack()`. After a server restart, before the previous profile handles a request, `hasStoredSession()` returns `false`, so old `acp/session/<old>/*` records are never cleaned up on switch.
   - **Unawaited store deletion and unbound window:** `ProfileRequestRouter.selectSessionProfile()` calls `ProfileRuntimeManager.clearSession()` (`src/plugin/profiles/runtime-manager.ts:183-192`), which invokes `forgetSession()` (fire-and-forget `void this.store.remove(key)` in `src/plugin/acp/runtime.ts:1767-1774`) and calls `sessionBindings.remove(sessionID)` before `profileService.bindSession(sessionID, profileID)`. This leaves a brief window where a concurrent turn can rebind the session to `default_profile`, and leaves storage removal racing with subsequent reads.
   - **No switch or first-turn replay observability:** Neither `selectSessionProfile()` nor `AcpRuntime` logs whether the first turn on the target profile ran as `delta` (`sentCount: 0`) or `freshCompaction`, how many `contents` and bytes were sent, or whether a leading `<conversation-checkpoint>` was present. When a user reports missing context after switching, logs cannot distinguish an incomplete OpenCode transcript from expected loss of `agy`-internal state.
   - **Silent UX on switch:** `src/tui/panels.ts:425-431` shows only `"Session now uses profile <id>."` without explaining that a fresh `agy` session will start on the target profile and that old `agy`-internal state and cache will not carry over.

### Observed Incident Clarification

In `ses_d98a957c5ffeiX292WWn5oWdKp`, the user prompt at `seq=98118` (`2026-12-29 19:27:43` local) did not appear inside the compaction checkpoint at `seq=97437` (`14:37:34` local) purely because `seq=98118` is chronologically newer than the checkpoint, not because compaction or profile switching corrupted the checkpoint. Separately, the session switched profiles after `pro-fadlonudin86` held a `497 KB` checkpoint-prefixed `agy` session (`07c75100-...db`); `free-tier` started a fresh `agy` session with no prior `acp/session/free-tier/primary:ses_d98a957c5ffeiX292WWn5oWdKp` record.

## 2. Current Behavior (Verified on `main` `ede26e5`)

1. `selectSessionProfile(sessionID, profileID)` validates the target profile exists, reads `previous` from `sessionBindings`, checks `hasStoredSession(currentProfileID, sessionID)`, optionally refuses with `replay-required` when `replaySupported === false`, calls `clearSession(sessionID)` if `hasStored`, and calls `bindSession(sessionID, profileID)`.
2. On the first turn for the target profile, `AcpSessionMap.planTurn()` (`src/plugin/acp/session-map.ts:357-373`) sees `!mapped` and returns either:
   - `freshCompaction` (when `contents[0]` starts with `<conversation-checkpoint>`), sending all `deidTurn.contents` untrimmed, or
   - `delta` with `sentCount: 0` (when there is no leading checkpoint), also sending all `deidTurn.contents` untrimmed.
3. On completion, `AcpRuntime` persists the new mapping under `acp/session/<targetProfileID>/primary:<sessionID>`.

`boundedPrefixBlocks()` (`16 KB` effective budget after the `16,000`-char checkpoint carve-out) is only used by `replayFresh` on history divergence/revert without a checkpoint, not by the initial unmapped turn after a profile switch.

## 3. Contract: What Transfers vs. What Stays Profile-Local

| Data | After Profile Switch | Reason |
| :--- | :--- | :--- |
| OpenCode visible transcript (`contents` sent by host) | Replayed untrimmed on first target turn | OpenCode owns durable message history. |
| Leading `<conversation-checkpoint>` from OpenCode | Replayed untrimmed via `freshCompaction` | Carried in `contents[0]`. |
| Serialized historical tool calls/results in `contents` | Replayed via `geminiPartsToAcpBlocks()` | Included in Gemini request body (fingerprint v2). |
| Old profile `agySessionID` and SQLite conversation DB | Never copied | Bound to old profile `$HOME` and backend account. |
| Reverse-fork `checkpoints` and `pendingPruneSessionIDs` | Cleared for old profile; never copied | Reference old profile conversation DBs. |
| `agy`-internal tool outputs not mirrored in OpenCode | Does not transfer | Only exists inside old `agy` session state. |
| Thought signatures and Gemini prompt cache | Does not transfer | Filtered out / backend session-scoped. |

Hard invariant: **never** copy `agySessionID`, `checkpoints`, or SQLite conversation files across profiles, and **never** apply `boundedPrefixBlocks()` truncation to the first unmapped turn after a profile switch.

## 4. Proposed Design (Option A: Recommended Baseline)

### 4.1 Hardened `selectSessionProfile()` and `ProfileRuntimeManager`

Validation order in `selectSessionProfile(sessionID, profileID)`:

1. **Profile existence:** If `profileID` does not exist, return `{ ok: false, code: "profile-not-found", message }`.
2. **Target bench guard:** Check `this.healthService.get(profileID)` before checking same-profile no-op or mutating any binding/store. If benched, return `{ ok: false, code: "profile-benched", message }` (carrying the stored bench message and optional appeal URL, matching `throwIfBenched()`). Do not modify bindings or delete old session records.
3. **No-op on same profile:** Read `previous` from `sessionBindings`. If `previous === profileID`, return `{ ok: true, previous, unchanged: true, hadStoredSession: false }` without clearing session records or touching the active `agy` session.
4. **Cold-start storage lookup:** Update `hasStoredSession(profileID, sessionID)` to construct `createOpencodeSessionStore(this.storage, profileID)` directly when `this.stores.get(profileID)` is absent (matching `ProfileHealthService.retryAfterReview` in `src/plugin/profiles/health.ts:169`).
5. **Replay gate:** If `hasStored && !this.replaySupported`, return `{ ok: false, code: "replay-required", message }`.
6. **Awaited cleanup without unbound window (no extra in-flight lock):**
   - When `hasStored` is true (or `previous !== undefined` when clearing old profile records), clear in-memory state on the live stack if loaded, cancel pending forms for `sessionID`, and **await** `store.remove(key)` for all four keys (`primary`, `title`, `compaction`, `generate`) on the previous profile's store (constructed on demand if the stack is not yet loaded).
   - No extra in-flight turn lock is added: next turn routes to the target profile cleanly.
   - Call `this.profileService.bindSession(sessionID, profileID)` directly instead of `sessionBindings.remove()` followed by `bindSession()`, eliminating the unbound window where a concurrent request could rebind to `default_profile`.
   - Preserve `clearSession(sessionID)`'s existing behavior (`forgetSession` + `sessionBindings.remove`) for `session.deleted`/`session.archived` in `src/v2.ts:777`.
7. **Return shape (`ProfileSelectResult` and `AntigravityDashboardRpc.methods.profileSelect.output`):**
   - Success: `{ ok: true, previous?: string, unchanged?: boolean, hadStoredSession?: boolean }`
   - Failure: `{ ok: false, code: "replay-required" | "profile-not-found" | "profile-benched", message: string }`

### 4.2 Switch and First-Turn Replay Diagnostics

Emit two structured, content-free diagnostics using the existing `onDiagnostic` channel (`"warn" | "debug"`):

1. On `selectSessionProfile()` when binding changes:
   - Event: `"ACP: session profile switched"`
   - Level: `"warn"` when `hadStoredSession === true`; `"debug"` when `hadStoredSession === false`.
   - Fields: `openCodeSessionID`, `previousProfileID`, `targetProfileID`, `hadStoredSession`, `clearedKeysCount`.
2. On `AcpRuntime` first unmapped turn (`priorMapped === undefined` for primary keys):
   - Event: `"ACP: establishing primary session on unmapped profile"`
   - Level: `"debug"`.
   - Fields: `openCodeSessionID`, `planKind` (`"delta"` | `"freshCompaction"`), `contentsCount`, `hasCheckpoint`, `promptEstimateTokens`.

No message text, system prompt text, tokens, or credentials are logged.

### 4.3 Clear TUI Feedback

In `src/tui/panels.ts` (`case "select"`), switch immediately without an extra confirmation dialog and distinguish:
- `ok: true, unchanged === true`: info toast `"Session already uses profile <id>."`
- `ok: true, hadStoredSession === true`: toast/notice `"Session now uses profile <id>. The next turn starts a fresh agy session and replays the OpenCode transcript; old agy-internal state and prompt cache do not carry over."`
- `ok: true` (no prior history): success toast `"Session now uses profile <id>."`
- `ok: false` (including `profile-benched`): alert dialog showing `${result.code}: ${result.message}` (unchanged error path).

## 5. Alternatives Considered

### Option B: Explicit OpenCode-Side Handoff Summary Before Switch

Generate a summary on the old profile before clearing its mapping and prepend it to the target profile's first turn.

- **Pros:** Can capture details that lived only in the old profile's `agy`-internal tool outputs.
- **Cons:** Adds latency, token cost, and failure modes; fails whenever the old profile is benched, logged out, or out of quota, which are the primary reasons users switch profiles.
- **Decision:** Defer. Only revisit if Option A plus live replay diagnostics show real gaps caused by unmirrored `agy`-internal state.

### Option C: Keep Per-Profile Session Mappings Alive on Switch

Leave `acp/session/<old>/*` intact so switching back might resume the old `agy` session.

- **Pros:** Zero reset if the user immediately flips back before sending a turn.
- **Cons:** After any turn on the new profile, the old session's fingerprints diverge anyway (forcing `replayFresh` or stale history), and idle storage/DB references accumulate indefinitely. A same-profile no-op handles accidental re-selection cleanly without keeping stale divergent records.
- **Decision:** Reject.

## 6. Verification Plan

1. **Unit tests (`src/plugin/profiles/router.test.ts`):**
   - Selecting the already-bound profile is a no-op (`unchanged: true`), does not call `clearSession`, and leaves stored records intact.
   - Switching after a simulated restart (no entry in `manager.stores` for the old profile) still detects `hasStoredSession() === true`, removes persisted `acp/session/<old>/*` records, and awaits removal before returning.
   - Switching updates `sessionBindings` directly without an intermediate `remove()` call (no unbound window).
   - Switching preserves `replay-required` refusal when `replaySupported === false`.
   - Switching to a benched target (both different profile and same already-bound profile) returns `{ ok: false, code: "profile-benched", message }` without modifying bindings or deleting records.
   - Switch diagnostic logs at `"warn"` when `hadStoredSession === true` and `"debug"` otherwise.
2. **Runtime tests (`src/plugin/acp/runtime.test.ts`):**
   - Switching profiles for a session with multi-turn transcript (with and without `<conversation-checkpoint>`) starts a fresh `agy` session on the target stack and delivers all `contents` untrimmed (no `boundedPrefixBlocks` truncation).
   - First-turn diagnostic emits content-free metadata at `"debug"` (`planKind`, `contentsCount`, `hasCheckpoint`, `promptEstimateTokens`).
3. **RPC & TUI tests (`src/plugin/dashboard-rpc.test.ts`, `src/tui.test.ts`):**
   - `AntigravityDashboardRpc.methods.profileSelect.output` accepts `unchanged`, `hadStoredSession`, and `"profile-benched"`.
   - Messages distinguish `unchanged`, `hadStoredSession`, and `profile-benched` refusal.
4. **Live E2E (owner-driven):**
   - Two signed-in profiles, one session: establish a unique fact in turn 1 on profile A, switch to profile B via `/antigravity` -> Profiles -> Select for this session, verify turn 2 on profile B recalls the fact and emits both diagnostics. Record `NOT PERFORMED` with blocker if two signed-in profiles are unavailable.

## 7. Finalized Decisions

1. **Scope:** Option A (switch-path bug fixes, content-free diagnostics, explicit TUI notice, untrimmed replay tests; no synthetic handoff summary).
2. **Benched target profile:** Refuse in `selectSessionProfile()` with `{ ok: false, code: "profile-benched", message }`, including when re-selecting the currently bound profile.
3. **Old auxiliary sessions on switch:** Delete and await all four persisted keys (`primary`, `title`, `compaction`, `generate`) on the previous profile.
4. **TUI confirmation UX:** Switch immediately without an extra confirmation dialog and display a clear notice when `hadStoredSession === true`.
5. **In-flight turns:** Keep simple with no extra turn lock; clear old mappings, cancel pending forms, and route the next turn to the target profile.
6. **Diagnostic log levels:** `"warn"` for switches with stored history; `"debug"` for switches without stored history and for first-turn unmapped replay metadata.
7. **Branching:** Implement on a new branch `fix/acp-profile-switch-context` from `main` (`ede26e5`) after approval.
