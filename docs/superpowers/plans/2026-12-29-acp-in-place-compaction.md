# Implementation Plan: Warm In-Place Compaction on Primary `agy` Sessions

- **Spec:** `docs/superpowers/specs/2026-12-29-acp-in-place-compaction-design.md`
- **PRD:** `~/.config/opencode/docs/product/acp-fork-native-integration/PRD.md` (`R20`, committed `d8d74e0`)
- **Branch:** `feat/acp-in-place-compaction` (off `main` `f5694c9`)
- **Scope:** `opencode-antigravity-acp` only (no `opencode` fork edits)
- **Verification runner:** `test-gate -- npx vitest run ...` for unit tests; `lowprio -- python3 scripts/verify_pipeline.py --no-cache` for full gate

## Task Breakdown

### Task 1: Add `acp_compaction_strategy` setting, schema, and docs parity

**Files:**
- Modify: `src/plugin/config/registry.ts`
- Modify: `src/plugin/config/registry.test.ts`
- Modify: `src/plugin/config/schema.test.ts`
- Modify: `docs/SETTINGS.md`
- Modify: `assets/antigravity.schema.json`
- Modify: `src/plugin/acp/transport.ts` (add `compactionStrategy?: "in-place" | "aux"` to `AcpTransportConfig`)
- Modify: `src/v2.ts` (forward `compactionStrategy: acpConfig.acp_compaction_strategy`)

**Steps:**
1. Add failing tests in `registry.test.ts` (key count incremented, default `"in-place"`, accepts `"in-place"`/`"aux"`, rejects invalid enum values) and `schema.test.ts` (schema parity).
2. Run `test-gate -- npx vitest run src/plugin/config/` (expect FAIL).
3. Add `acpCompactionStrategySchema = z.enum(["in-place", "aux"])` and registry entry `acp_compaction_strategy` (`defaultValue: "in-place"`, `channel: "acp-config"`, `applies: "turn"`, `status: "verified"`, `since: "1.6.4"`, `scope: "both"`).
4. Add matching row to `docs/SETTINGS.md` (keeping `## Tool exposure bridge requirements` intact) and regenerate/update `assets/antigravity.schema.json`.
5. Add `compactionStrategy?: "in-place" | "aux"` to `AcpTransportConfig` in `src/plugin/acp/transport.ts` and forward it in `src/v2.ts`.
6. Run `test-gate -- npx vitest run src/plugin/config/` (expect PASS) and `lowprio -- python3 scripts/doc_drift_check.py --check` (expect PASS).

### Task 2: Suppress compaction side effects in `transport.ts`

**Files:**
- Modify: `src/plugin/acp/transport.ts`
- Modify: `src/plugin/acp/transport.test.ts`

**Steps:**
1. Add failing tests in `transport.test.ts`:
   - When `x-opencode-acp-kind: compaction` is sent, `onToolObservation` (tool parts, edit attribution, shadow subagents) and `onVerifiedWindow` are NOT called, and `toolNarration` is forced `"off"` so no `[tool]` line enters the compaction summary stream.
   - `acp_aux_requests: "skip"` still rejects `compaction` requests locally even when `compactionStrategy: "in-place"`.
   - `deid` masking/restore behavior remains unaffected on the runtime turn.
2. Run `test-gate -- npx vitest run src/plugin/acp/transport.test.ts` (expect FAIL).
3. Gate `onToolObservation`, `onVerifiedWindow`, and `toolNarration` on `requestKind !== "compaction"` inside `AcpTransport.fetch` (preserving `auxRequests === "skip"` check at lines 441-445).
4. Run `test-gate -- npx vitest run src/plugin/acp/transport.test.ts` (expect PASS).

### Task 3: Implement warm in-place compaction, three-layer guardrail, rollback, and aux fallback in `runtime.ts`

**Files:**
- Modify: `src/plugin/acp/runtime.ts`
- Modify: `src/plugin/acp/runtime.test.ts`

**Design notes:**
- Export constant `IN_PLACE_NO_TOOLS_NOTE = "Respond directly from the conversation above. Do not call any tools."`.
- Add `private readonly activeCompactionAgySessionIds = new Set<string>()`.
- Add `private readonly pendingInPlaceCompactions = new Map<string, PendingInPlaceCompaction>()` keyed by `openCodeSessionID`, where:
  ```ts
  interface PendingInPlaceCompaction {
    agySessionID: string
    modelID: string
    preSnapshotID: string
    preFingerprints: string[]
    preFingerprintVersion?: FingerprintVersion
  }
  ```
- **Three-layer guardrail in `handleServerRequest` / `handleElicitationRequest` / `onUpdate`:**
  1. Append `{ type: "text", text: IN_PLACE_NO_TOOLS_NOTE }` to the prompt blocks sent on the primary session.
  2. In `handleServerRequest`, check `this.activeCompactionAgySessionIds.has(agySessionID)` **before** `this.shouldAutoAllowBridgedTool(...)`: reply `conn.respondPermissionCancelled(req.id)` immediately. In `handleElicitationRequest`, check the same set before calling `this.forms`: reply `conn.failServerRequest(req.id, "elicitation is not available during compaction")` without `session/cancel`.
  3. In the in-place compaction `onUpdate` wrapper, if `String(update.update["sessionUpdate"] ?? "") === "tool_call"`, trigger `cancelSession`, mark `toolCallTripwired = true`, and abort the in-place attempt so rollback + aux fallback run cleanly.
- **Strict eligibility inside the primary queue (`primary:<openCodeSessionID>`):**
  - `this.config.compactionStrategy === "in-place"` (default `"in-place"` when unset).
  - Primary key exists in `sessionMap` (or restored via `this.store.load(primaryKey)` without advancing it).
  - `this.connection` is alive and `this.loadedSet(this.connection).has(mapped.agySessionId)`.
  - `input.modelId === mapped.modelId`.
  - Either initial prompt (`!pending`, `deidTurn.contents.length >= 2`, last item `role === "user"`, `fingerprint(deidTurn.contents[0]) === mapped.fingerprints[0]` under `fingerprintForVersion(mapped.fingerprintVersion)`) or `NUDGE` retry (`pending` exists on the same `agySessionId` and `modelId`, last item `role === "user"`).
- **Pre-compaction snapshot (reverse-fork):**
  - On the initial eligible prompt only (not `NUDGE`), call `snapshot = await conn.forkSession(mapped.agySessionId, sessionCwd, mcpServers)` and increment `this.primaryForkCount`.
  - On `forkSession` failure, leave primary untouched, emit `warn`, and fall back to isolated `aux:<id>:compaction`.
  - Store `PendingInPlaceCompaction` before dispatching `conn.prompt(...)` with `activeCompactionAgySessionIds.add(mapped.agySessionId)`. Do not advance `mapped.fingerprints`.
- **Outcome and rollback:**
  - On success: keep `PendingInPlaceCompaction` in memory and return real `usage` (`cache.read` preserved) to OpenCode. Do not persist mutated fingerprints.
  - On next **normal primary turn** in `establishAndDispatch`:
    - If `plan.kind === "freshCompaction"`: queue `pending.preSnapshotID` (alongside `priorMapped.agySessionId` and checkpoints) for opt-in prune, then delete `pending`.
    - Otherwise (no new `<conversation-checkpoint>`, e.g., background `precompute` discarded): restore `primary` to `pending.preSnapshotID` (queue polluted tip for opt-in prune, delete `pending`); if load fails, invalidate `primary` mapping so `replayFresh` runs cleanly.
  - On in-place failure (error, timeout, soft failure, notice, or `tool_call` tripwire):
    - Roll back `primary` to `pending.preSnapshotID` (queue polluted tip for opt-in prune, delete `pending`); if rollback load fails, invalidate `primary` mapping.
    - If caused by caller `signal` abort or a benching notice (`tos_disabled`/`verification_required`/`license_required`), propagate the error without retrying on `aux`.
    - Otherwise, dispatch the same request on the isolated `aux:<id>:compaction` path.
- Keep `sendTurnCancel` shared between normal turns and in-place compaction (avoid duplicating `cancelSession` closure).

**Steps:**
1. Add failing unit tests in `src/plugin/acp/runtime.test.ts` covering every case in Spec Verification Strategy:
   - Eligible warm primary compaction sends only `contents.at(-1)` + `IN_PLACE_NO_TOOLS_NOTE`, leaves `primary.fingerprints` unchanged, keeps `deid` active, and returns real `usage` (`cachedReadTokens`).
   - `activeCompactionAgySessionIds` denies `session/request_permission` (including `call_mcp_tool` for `opencode-tools`) and fails `elicitation/create` without `session/cancel`.
   - `tool_call` tripwire triggers `cancelSession`, rolls back primary to `preSnapshotID`, queues polluted tip for prune, and falls back to `aux`.
   - `NUDGE` retry reuses the same warm primary session without issuing a second `forkSession`.
   - Non-abort / soft-failure rolls back primary and falls back to `aux`; rollback failure invalidates primary.
   - Caller abort or benching notice does NOT retry on `aux`.
   - Ineligible requests (cold/unloaded primary, mismatched `modelId`, single-message/mismatched overflow transcript, `compactionStrategy: "aux"`) route directly to `aux`.
   - Uncommitted `PendingInPlaceCompaction` rolls back cleanly when the next normal primary turn arrives without a new `<conversation-checkpoint>`.
   - `forkSession` failure leaves primary untouched and falls back directly to `aux`.
2. Run `test-gate -- npx vitest run src/plugin/acp/runtime.test.ts` (expect FAIL).
3. Implement minimal, cohesive helpers in `src/plugin/acp/runtime.ts`.
4. Run `test-gate -- npx vitest run src/plugin/acp/runtime.test.ts` (expect PASS).

### Task 4: Update architecture docs and add `in-place-compaction` E2E check

**Files:**
- Modify: `docs/architecture/sessions-and-mcp-reload.md`
- Modify: `script/test-acp-engine.ts`

**Steps:**
1. Document warm in-place compaction (`acp_compaction_strategy`, three-layer guardrail, reverse-fork rollback, aux fallback, and live `agy` 1.6.4 `permCount: 0` finding) in `docs/architecture/sessions-and-mcp-reload.md` under `Auxiliary session isolation and connection setup cap`.
2. Add `in-place-compaction` check to `script/test-acp-engine.ts` exercising real `/usr/bin/agy` through `AcpTransport` + `createOpencodeSessionStore`: seeds a warm primary session, sends an `x-opencode-acp-kind: compaction` request, and asserts `cachedContentTokenCount > 0`, `toolCallCount === 0`, marker recall, and clean post-compaction session behavior.
3. Run `npx tsx script/test-acp-engine.ts in-place-compaction` (record PASS or NOT PERFORMED with exact blocker).

### Task 5: Full verification and two-axis code review

**Steps:**
1. Run `lowprio -- python3 scripts/verify_pipeline.py --no-cache` (must pass `npm test`, `npm typecheck`, blocking `knip`, and deterministic doc-drift gate including `settings-registry` parity).
2. Run `codegraph sync .`.
3. Run two-axis `code-review` (Standards + Spec against `main` `f5694c9` and `docs/superpowers/specs/2026-12-29-acp-in-place-compaction-design.md`) and resolve any blocking findings.
4. Present diff summary and verification evidence; wait for user instruction before committing, pushing, or opening a PR.
