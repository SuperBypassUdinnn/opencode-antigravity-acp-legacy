# ACP Revert Checkpoints & Abort Handling Design (Option A + B)

Date: 2026-12-29
Status: Approved for implementation (`feat/acp-revert-checkpoints`)
Environment verified: `agy` 1.6.4 (`gemini-4-neon-high`)

## Problem

On message revert/branch/regenerate, `AcpSessionMap.planTurn` detects history divergence (`lcp < stored.length` or `contents.length <= lcp`) and selects `replayFresh` (`session/new` + bounded 16 KB prefix replay). This causes two user-visible issues:

1. **Large `context used` drop:** The fresh `agy` session only receives `boundedPrefixBlocks` (`32,000 - 16,000 = 16,000` bytes), so `usage_update.used` drops sharply and older context is discarded.
2. **Stalled prompt submission:**
   - `replayFresh` awaits `conn.prompt(info.sessionId, plan.prefixBlocks, ...)` silently before `startTurn` resolves, without `beginActivity()` or a replay timeout.
   - `AcpTransport.fetch` does not propagate `AbortSignal` or stream cancellation to `conn.cancelSession`, so an aborted/reverted turn continues inside `agy` and holds `sessionQueues`.

## Spike Evidence (`agy` 1.6.4)

Three probes were executed before finalizing this design (artifacts in `~/.local/state/opencode-work/antigravity-auth/spike-option-b-*.mjs`):

- `agentCapabilities.sessionCapabilities` exposes `{ resume, close, load, list, additionalDirectories, fork }` — no revert/rewind/truncate/delete RPC exists.
- **Latency:** `session/new` ~`1783 ms`; `session/fork` **`10–29 ms`**; `session/load` **`8–9 ms`** (warm) / `1590 ms` (cold respawn); `session/set_model` `3 ms`; `session/set_config_option` `8 ms`.
- **Isolation & occupancy:** Forking `S0 -> S1`, running `T2` on `S1`, reverting to `S0`, forking `S0 -> S2`, and running `T3` on `S2` preserved `S0`'s full `usage_update.used` (`18,366 -> 18,624` / `1,048,576`), returned `"ALPHA-111"` with zero leak of `"BRAVO-222"`, kept sibling `S1` intact (`"ALPHA-111\nBRAVO-222"`), and worked with MCP `tools/call` after cold respawn (`"ALPHA-111\nECHOED:FORK_MCP_OK"`).
- **Critical resource constraint:** `session/close` does **not** close SQLite file descriptors or evict sessions from RAM (`3 FDs/fork`: `.db`, `-wal`, `-shm`; `47 -> 137` FDs and `+~60 MB` RSS across 30 forks). Unlinking `.db` while `agy` is alive leaves `(deleted)` FDs; space is reclaimed only when `agy` exits. After cold respawn, loading an unlinked session fails cleanly with `-32002` (`Session not found`), with zero crash or corruption.

## Design

### Part A — Abort Propagation & Bounded Replay (Always On)

1. `AcpTurnInput.signal?: AbortSignal` and `AcpTurnHandle.cancel?: () => void`.
2. `AcpTransport.fetch` forwards `init?.signal ?? (input instanceof Request ? input.signal : undefined)` into `runtime.startTurn` and wires `SseSynthesizer`'s `onCancel` callback (invoked once on `ReadableStream.cancel()`) to `handle.cancel?.()`.
3. `AcpRuntime`:
   - Checks `input.signal?.aborted` before dequeued establishment and throws `AbortError` without spawning or sending prompts.
   - Wraps `replayFresh` and load-fallback prefix `conn.prompt(...)` in `beginActivity()` / `endActivity()` and a bounded `REPLAY_TIMEOUT_MS = 60_000` race against both timeout and `AbortSignal`. On abort or timeout, sends `conn.cancelSession(sessionId)` safely and rejects cleanly.
   - Registers the active primary/aux `{ conn, sessionId }` per `queueKey` while a prompt is in flight so `signal` abort or `handle.cancel()` sends `session/cancel` once (idempotent).

### Part B — Managed Proactive `session/fork` Checkpointing

#### Configuration (`src/plugin/config/registry.ts`)

| Key | Type / Range | Default | Behavior |
| --- | --- | --- | --- |
| `acp_revert_checkpoints` | int `0..20` | `5` | Number of frozen user-turn `agy` session checkpoints kept per primary OpenCode session (`0` disables proactive forks). |
| `acp_revert_max_forks_per_process` | int `5..100` | `24` | Primary child recycle threshold (when `activityCount === 0`) to bound `agy` 1.6.4's FD/RSS leak (`3 FDs + ~2 MB` per fork). |
| `acp_revert_prune_on_recycle` | boolean | `false` | Opt-in: after closing/recycling the primary child, unlink `.db`/`-wal`/`-shm` files of evicted/abandoned checkpoint session IDs (fail-open). |

#### Data Model (`src/plugin/acp/ports.ts`, `src/plugin/acp/session-map.ts`)

Optional backward-compatible fields on `AcpSessionRecord` and `MappedSession`:

- `checkpoints?: AcpCheckpoint[]` where `AcpCheckpoint = { agySessionID: string; fingerprints: string[]; fingerprintVersion?: FingerprintVersion }` (ordered oldest to newest).
- `pendingPruneSessionIDs?: string[]` (IDs evicted by sliding window or abandoned on revert).

#### Turn Lifecycle

1. **Normal primary `delta` turn (existing mapped session, `revertCheckpoints > 0`):**
   - Snapshot via `const snapshot = await conn.forkSession(mapped.agySessionId, sessionCwd, mcpServers)` before sending the prompt (reverse-fork: in `agy` 1.6.4, `session/fork` assigns a new backend `sessionID` to the fork and resets Gemini prompt caching to `0`, while keeping the source session's backend `sessionID` and cache warm; verified live: `cachedReadTokens = 16,492` after fork vs `0` on the fork).
   - Increment `primaryForkCount`.
   - Record frozen `snapshot.sessionId` (with contiguous leading `role: "model"` replies appended to `mapped.fingerprints`, stopping before any unseen `user` message) as a checkpoint (capped at `revertCheckpoints`, pushing evicted IDs into `pendingPruneSessionIDs` and runtime `pendingPruneIDs`).
   - Continue running `conn.prompt` on the active `mapped.agySessionId` (skipping redundant `setModel`/`applyTurnConfig` on the snapshot until restore).
   - On `forkSession` error: fail-open (warn diagnostic, continue directly on `mapped.agySessionId`).
   - On prompt failure: `mapped` remains untouched.
   - Auxiliary turns never fork or store checkpoints.
2. **Revert / branch / regenerate (`lcp < stored.length` or `contents.length <= lcp`, non-checkpoint):**
   - `AcpSessionMap.planTurn` searches `checkpoints` newest-to-oldest for an exact match against `contents.slice(0, -1)` (matching length and every fingerprint with `cp.fingerprintVersion`).
   - If matched, emits `TurnPlan` `{ kind: "restoreCheckpoint", agySessionId, checkpointIndex, promptBlocks, sentCount, fingerprintVersion }`.
   - Runtime loads `cp.agySessionId` (if not resident on `conn` or MCP signature drifted). On non-notice load error (including `-32002` after opt-in pruning), clears `nextAgySessionId = undefined`, calls `runReplayFresh` (which clears `nextCheckpoints = []` and queues the prior tip and stale checkpoints for prune because the fresh session breaks checkpoint lineage), and falls back cleanly to `replayFresh`.
   - When load succeeds, keeps `cp.agySessionId` frozen by forking a branch session `branchId` (when `revertCheckpoints > 0`; fail-open to using `cp.agySessionId` directly and popping it from checkpoints if fork fails).
   - Moves abandoned tip `mapped.agySessionId` and checkpoints strictly newer than `checkpointIndex` into `pendingPruneSessionIDs`.
3. **Process recycle & opt-in pruning:**
   - Inside `endActivity()` when `activityCount === 0` and `primaryForkCount >= revertMaxForksPerProcess`: close primary `connection`, reset `primaryForkCount = 0`, and if `revertPruneOnRecycle === true`, run `pruneExpiredSessions()`.
   - Also run `pruneExpiredSessions()` after idle `close()` when `revertPruneOnRecycle === true`.
   - Safety guards: runs only when `this.connection === null`, skips `mcpScope === "isolated"`, validates strict UUID format, skips any ID currently live or retained in `this.sessionMap`, and catches unlink errors fail-open.

## Verification Strategy

- Unit tests in `src/plugin/acp/session-map.test.ts`: checkpoint recording, window eviction, exact-match `restoreCheckpoint`, fallback to `replayFresh`, backward-compatible restore without `checkpoints`.
- Unit tests in `src/plugin/acp/runtime.test.ts`: proactive fork on primary delta, no fork on aux or when `revertCheckpoints === 0`, fail-open fork error, `restoreCheckpoint` load+fork+abandoned prune queue, fallback to `replayFresh` on `-32002`, `AbortSignal` / `handle.cancel()` -> `session/cancel`, `REPLAY_TIMEOUT_MS` timeout, recycle on `revertMaxForksPerProcess`, and opt-in pruning safety guards (UUID validation, skip retained IDs, skip when disabled, fail-open).
- Unit tests in `src/plugin/acp/transport.test.ts` and `src/plugin/acp/synthesizer.test.ts`: `AbortSignal` forwarding and `stream().cancel()` invoking `onCancel` once.
- Store round-trip tests in `src/plugin/acp/host/opencode-session-store.test.ts` and end-to-end store wiring in `src/plugin/acp/runtime.test.ts`: `decodeRecord()` preserves `checkpoints` and `pendingPruneSessionIDs` across JSON persist/load.
- Engine smoke check `revert-checkpoint` in `script/test-acp-engine.ts` exercises live Turn 1 -> Turn 2 (reverse-fork snapshot) -> Turn 3 (revert) via `createOpencodeSessionStore`.
- Regenerate `docs/SETTINGS.md` and `assets/antigravity.schema.json` for the three new registry keys.
- Run `python3 scripts/verify_pipeline.py --no-cache` and two-axis `code-review` before committing.

## Live Verification Evidence (`agy` 1.6.4, 2026-12-29)

- Reverse-fork cache preservation probe (`gemini-4-neon-high`): `S0` kept backend `sessionID` (`2431192785183627056`) and hit `cachedReadTokens: 16,492` after `session/fork(S0 -> S_cp)`; snapshot `S_cp` stayed isolated (`"ALPHA-111\nBRAVO-222"`, zero leak of `"CHARLIE-333"`).
- Live revert in OpenCode session `ses_d3f9e358fffeccIJk0oJE2sAwN`: Turn 1 (`input: 41,009`, `cache.read: 0`) -> Turn 2 (`input: 2,772`, `cache.read: 39,382`) -> Turn 3 PDF (`input: 26,819`, `cache.read: 44,425`, `cp: 2`) -> Revert Turn (`input: 76,049`, `cp: 3`, `pp: ["152a2426-28bf-4472-836c-219b1fbaaeae"]`).
