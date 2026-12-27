# ACP Usage Occupancy and Compaction Session Reset Design

- Date: 2026-12-27
- Status: approved; execution governed by `docs/superpowers/plans/2026-12-27-acp-usage-occupancy-and-compaction.md`
- Repository: opencode-antigravity-acp
- Related: `docs/ARCHITECTURE.md`, `docs/superpowers/specs/2026-12-20-agy-only-implementation-design.md` (usage occupancy and attribution), `docs/superpowers/specs/2026-12-12-antigravity-acp-transport-design.md`

## 1. Problem and success criteria

Two defects surfaced in live session `ses_d4b7bfd06ffebUERocC4cJ2pzr` after the main model switched to `antigravity-acp/gemini-helium#medium`:

1. **Cumulative turn usage is displayed as context occupancy.** One 19-minute
   ACP turn with 15 internal agy steps was recorded with
   `{ input: 0, output: 39420, reasoning: 7853, cache.read: 12678526 }`.
   OpenCode's context usage sums those fields, showing 12.7M tokens (1214% of
   the 1,048,576 window) and triggering an automatic compaction. A later turn
   that ran roughly four internal agy steps recorded `cache.read: 1116079`,
   showing 1,118,516 tokens (107%). The immediate post-compaction turn showed
   281,507 tokens (about 27%).
2. **OpenCode compaction does not shrink the agy-side context.** OpenCode
   compaction rewrites only OpenCode's history. The plugin's ACP session map
   still maps the OpenCode session to an existing agy session, and a changed
   history prefix selects `forkAndContinue`, so the old agy conversation context
   is inherited. The first post-compaction assistant turn reported
   `cache.read: 276044`, far above the compacted OpenCode prompt size.

Root causes in the current plugin code:

- `AcpTurnResult.usage` from agy (`session/prompt` result) is cumulative across
  all internal model calls of one ACP turn. `SseSynthesizer.onTurnDone` copies
  `resolved.inputTokens` to `promptTokenCount` and `resolved.cachedReadTokens` to
  `cachedContentTokenCount`, producing a frame where cached tokens can exceed
  prompt tokens and where `cache.read` is an aggregate across steps.
  Meanwhile `usage_update` already reports real context occupancy (`used`,
  `size`), but the synthesizer only uses it for verified-window persistence.
- `AcpSessionMap.planTurn` has no compaction boundary. After compaction the new
  first content (the OpenCode checkpoint message) differs from the stored
  fingerprints (LCP 0), so the planner returns `forkAndContinue` and inherits
  the old agy session context.
- When the first turn of an OpenCode session maps to ACP without an existing
  agy session, `planTurn` returns a delta containing all `contents`, so switching
  providers mid-session replays the entire OpenCode transcript to a fresh agy
  session. This is retained for non-compaction histories by decision, but must
  not combine with inherited agy context after compaction.

Success criteria:

1. The final Gemini usage frame carries a valid prompt/cache pair derived from
   context occupancy: `0 <= cachedContentTokenCount <= promptTokenCount`, the
   resolved cache shares (read plus scaled write) do not exceed
   `promptTokenCount`, and `promptTokenCount` is bounded by the model window.
   Output and thought counters remain the turn result values.
2. A turn with an attributed `usage_update` reports occupancy from
   `usage_update` (`used`); a turn without one falls back to an estimate of the
   outbound prompt. Cumulative agy totals are never emitted as `cache.read`.
3. When OpenCode starts a new or changed compaction checkpoint at
   `contents[0]`, the plugin creates a fresh agy session and sends the whole
   post-compaction contents once; the inherited agy context is not reused. The
   mapping changes only after a successful prompt.
4. Non-checkpoint `forkAndContinue`, `replayFresh`, and normal delta behavior
   remain unchanged.
5. No new configuration keys, dependencies, or protocol changes are introduced.
6. Hermetic tests cover every contract change; the live `usage-cache` check is
   extended; `docs/ARCHITECTURE.md` documents the new behavior.

## 2. Grounding facts

Current code and evidence this design relies on:

- `AcpTurnResult` carries optional `usage: AcpUsageTokens` with `inputTokens`,
  `outputTokens`, `thoughtTokens`, `cachedReadTokens`, `cachedWriteTokens`, and
  `totalTokens` (`src/plugin/acp/types.ts`).
- `SseSynthesizer.onUpdate` handles `usage_update` with `used` and `size`
  occupancy counters. Observations are attributed only after the turn prompt
  frame was written and the turn produced output; the synthesizer keeps the
  peak `used` and `size` and reports them through `onVerifiedWindow`
  (`src/plugin/acp/synthesizer.ts`). `usage_update` no longer accumulates token
  counters.
- `SseSynthesizer.onTurnDone` emits one Gemini SSE usage frame with
  `promptTokenCount: resolved.inputTokens`,
  `candidatesTokenCount: resolved.outputTokens`,
  `totalTokenCount: resolved.totalTokens`,
  `thoughtsTokenCount: resolved.thoughtTokens`, and
  `cachedContentTokenCount: resolved.cachedReadTokens`
  (`src/plugin/acp/synthesizer.ts`, `onTurnDone`).
- The ACP transport parses `contents` and `systemPrompt` from the incoming
  Gemini request and constructs the synthesizer (`src/plugin/acp/transport.ts`);
  the wire model id (for example `gemini-helium-medium`) is available there and
  in the synthesizer.
- `acpBaseModelWindow(modelId)` strips the tier suffix and resolves base windows;
  `gemini-helium` has context `1_048_576` and output `65_536`, and
  `ACP_FALLBACK_WINDOW` is `{ context: 200_000, output: 64_000 }`
  (`src/plugin/acp/model-windows.ts`).
- OpenCode renders a compaction summary as a user message whose text begins
  with `<conversation-checkpoint>` and wraps `<summary>` and optional
  `<recent-context>` (`packages/core/src/session/runner/to-llm-message.ts` in
  the fork). The plugin receives that checkpoint as the first content after
  compaction.
- `AcpSessionMap.planTurn` (`src/plugin/acp/session-map.ts`) currently:
  - returns `delta` with all contents when there is no mapping;
  - returns `replayFresh` with `boundedPrefixBlocks` prefix and last-message
    prompt when `contents.length <= lcp`;
  - returns `delta` with the new tail when `lcp === stored.length`;
  - returns `forkAndContinue` otherwise.
- `AcpRuntime.establishAndDispatch` handles the three current plan kinds and the
  respawned-load path through `establishFreshSession`, `conn.forkSession`,
  `conn.loadSession`, and `conn.prompt`; session-map commit happens after prompt
  success (except the pre-prompt prefix commit of `replayFresh` and the
  respawned-load replay), and persisted records are updated through the same
  commit path (`src/plugin/acp/runtime.ts`).
- OpenCode host behavior that consumes the frame: TUI context usage is the sum
  of the last assistant message's `input + output + reasoning + cache.read +
  cache.write`; the compaction trigger anchors on
  `input + cache.read + cache.write` of the last measured assistant turn; the
  Gemini parser treats `cachedContentTokenCount` as a subset of
  `promptTokenCount`.

## 3. Design

Two independent changes, both inside the plugin: turn-usage normalization and
compaction-driven fresh sessions.

### 3.1 Turn usage normalization

**New pure module `src/plugin/acp/turn-usage.ts`** (unit-testable without SSE or
runtime):

```ts
export interface TurnOccupancy {
  used: number
  size: number
}

export interface ResolveTurnUsageInput {
  modelId: string
  usage: AcpUsageTokens | undefined
  occupancy: TurnOccupancy | undefined // present only when attributed to this turn
  promptEstimateTokens: number
}

export interface ResolvedTurnUsage {
  promptTokens: number
  cachedContentTokens: number
  outputTokens: number
  thoughtTokens: number
  totalTokens: number
}

export function estimatePromptTokens(
  systemPrompt: string | undefined,
  contents: GeminiContent[],
): number

export function resolveTurnUsage(input: ResolveTurnUsageInput): ResolvedTurnUsage
```

**Prompt/occupancy resolution order:**

1. `modelWindow = acpBaseModelWindow(modelId)?.context ?? ACP_FALLBACK_WINDOW.context`.
2. Primary source: `occupancy.used`, when finite and greater than zero
   (`used` and `size` are clamped to `modelWindow`). `size` is not otherwise
   used; it remains the verified-window concern.
3. Fallback: `promptEstimateTokens` when occupancy is absent, non-finite, or
   not greater than zero. The estimate is clamped to `modelWindow`.
4. `estimatePromptTokens` sums the outbound prompt text: `systemPrompt`
   characters plus text-part characters from `contents` (excluding parts with
   `thought: true`), divided by `PROMPT_CHARS_PER_TOKEN = 4` and rounded up,
   plus `PROMPT_TOKENS_PER_IMAGE = 258` for each inline image part. Inline
   image bytes are never counted as text characters. `resolveTurnUsage`
   clamps the estimate to the window.
5. Negative, NaN, or infinite numeric inputs are treated as zero; no string or
   prompt content is logged or persisted.

**Cache proportion scaling:** from `usage` (all missing/invalid counters are 0):

- `denom = inputTokens + cachedReadTokens + cachedWriteTokens`.
- If `denom > 0`: `cachedReadShare = cachedReadTokens / denom`,
  `cachedWriteShare = cachedWriteTokens / denom`; compute
  `cachedContentTokens = min(promptTokens, round(promptTokens * cachedReadShare))`
  and `cachedWriteTokens = min(promptTokens - cachedContentTokens, round(promptTokens * cachedWriteShare))`
  so `cachedContentTokens + cachedWriteTokens <= promptTokens = resolved occupancy`.
- If `denom === 0` (or usage absent): `cachedContentTokens = 0`.

**Output and totals:** `outputTokens` and `thoughtTokens` are the turn-result
values (0 when usage is absent, sanitized as above); `totalTokens =
promptTokens + outputTokens + thoughtTokens`. agy's cumulative `inputTokens`,
`totalTokens`, and raw `cachedReadTokens` never reach `usageMetadata`.

**Wiring:**

- `SseSynthesizer` constructor accepts `promptEstimateTokens: number` from the
  transport; the transport computes it from the parsed request's `systemPrompt`
  and `contents` (`estimatePromptTokens(systemPrompt, contents)`) before
  `startTurn`.
- `SseSynthesizer.onTurnDone(result)` calls
  `resolveTurnUsage({ modelId: this.modelId, usage: result.usage ?? this.usage, occupancy: this.attributed ? this.peakOccupancy : undefined, promptEstimateTokens })`
  and emits `promptTokenCount`, `cachedContentTokenCount`, `candidatesTokenCount`,
  `thoughtsTokenCount`, and `totalTokenCount` from the resolved value.
- `usage_update` attribution (`promptWritten && outputProduced`), peak occupancy
  tracking, `onVerifiedWindow` reporting, and `occupancy()` behavior stay
  unchanged. A `usage_update` observation is still recorded for the verified
  window even when its `used` value is unusable for prompt resolution.
- The frame-level comment in `synthesizer.ts` about `cachedReadTokens` changes
  to describe occupancy-derived prompt and scaled cache values.

**Invariants:**

- `0 <= cachedContentTokenCount <= promptTokenCount <= modelWindow`.
- `promptTokenCount` is either the attributed occupancy or the outbound prompt
  estimate, never the cumulative `inputTokens + cachedReadTokens` of agy's
  internal steps.
- `totalTokenCount = promptTokenCount + candidatesTokenCount + thoughtsTokenCount`.
- `candidatesTokenCount` and `thoughtsTokenCount` remain the turn totals from
  `AcpTurnResult.usage`.

### 3.2 Compaction checkpoint detection and `freshCompaction` plan

**Detection in `src/plugin/acp/session-map.ts`:**

- Export `COMPACTION_CHECKPOINT_TAG = "<conversation-checkpoint>"` and a pure
  predicate `isCompactionCheckpoint(content: GeminiContent): boolean` that is
  true when `content.role === "user"` and its first text part, after trimming
  leading whitespace, starts with the tag.
- Extend `TurnPlan` with:

```ts
| { kind: "freshCompaction"; promptBlocks: AcpContentBlock[] }
```

**Planning rules in `AcpSessionMap.planTurn(key, contents)`, evaluated in order:**

1. Compute `fingerprints` and `checkpoint = contents.length > 0 && isCompactionCheckpoint(contents[0])`.
2. If `checkpoint` and (`mapped === undefined` or `mapped.fingerprints[0] !== fingerprints[0]`):
   return `{ kind: "freshCompaction", promptBlocks: geminiPartsToAcpBlocks(partsOf(contents)) }`.
   This is a new or replaced compaction boundary: the whole post-compaction
   contents (checkpoint summary, recent context, and all newer messages) is the
   single prompt to a fresh agy session, with no `boundedPrefixBlocks` trimming.
3. Otherwise run the existing no-mapping, LCP, `replayFresh`, `delta`, and
   `forkAndContinue` rules unchanged. Consequences:
   - Continuing after a committed compaction has the same checkpoint
     fingerprint at index 0, so the normal `delta` sends only the new tail.
   - Regenerating/truncating within the post-compaction history still yields
     `replayFresh`.
   - A changed history without a new checkpoint still yields `forkAndContinue`
     against the current agy session (which, after a successful compaction
     reset, is the post-compaction session).
   - An auxiliary key follows the same rules under its own mapping key.

**Runtime handling in `src/plugin/acp/runtime.ts`:**

- Add a `plan.kind === "freshCompaction"` branch beside `replayFresh` in
  `establishAndDispatch`:
  1. Establish a new agy session through the existing fresh path:
     `establishFreshSession(conn, this.cwd, deidTurn.systemPrompt, systemPromptSupported, mcpServers)`,
     then `conn.setModel(sessionId, input.modelId, info.models.availableModels)`
     and `applyTurnConfig(conn, sessionId, input)`.
  2. Do not call `forkSession` or `loadSession`, and do not replay a prefix.
  3. Prompt the new session once with `plan.promptBlocks` (all post-compaction
     contents).
  4. Do not call `commitFresh` before the prompt settles. On prompt success,
     the existing `commitTurn` non-delta path calls
     `commitFresh(key, sessionId, newDeltaModelId, contents)` and persists the
     record with the post-compaction fingerprints and the new agy session id.
  5. On establishment or prompt failure, propagate through the existing
     `enrichTurnFailure` path. The in-memory mapping and persisted record stay
     untouched (the previous agy session remains mapped), so the next turn
     computes the same new-checkpoint condition and retries a fresh
     establishment.
- `sessionOpenCodeIDs`, `agyToOpenCodeSession`, MCP resolution, deid masking,
  permission routing, and notice/soft-failure handling around the shared path
  remain unchanged. `newDeltaModelId` is set from the fresh session info as on
  the other establishment paths.
- No migration or record-schema version bump: existing mappings continue until
  the next new compaction checkpoint triggers `freshCompaction`; new OpenCode
  sessions map normally.

## 4. Boundaries, non-goals, and failure modes

**Non-goals:**

- Changing the fork (`opencode`) Gemini parser, TUI context display, or
  compaction trigger logic.
- agy tool/subagent visibility, display-only tool parts (Phase 2b), or the
  worktree-redirect bridge proposal.
- Persisting or reporting agy's cumulative multi-step usage for billing; the
  cumulative totals are dropped from the usage frame, not stored elsewhere.
- Session-record migration, new configuration keys, new dependencies, or
  protocol/field additions to ACP messages or Gemini frames.

**Failure modes:**

- No attributed `usage_update` (e.g., agy emits none, or it arrives before the
  prompt frame/output): usage frame uses the prompt estimate; output/thought
  still come from the turn result.
- Missing `result.usage`: prompt uses occupancy/estimate, cache and output and
  thought are zero.
- Occupancy or estimate exceeds the model window: clamped to the base model
  window, falling back to `ACP_FALLBACK_WINDOW.context` for unknown models.
- Fresh compaction session establishment or prompt fails: turn fails, old
  mapping and persisted record are preserved, and the next turn retries.
- Session-record persistence fails after a successful turn: existing warn
  diagnostic and failure propagation in `commitTurn` apply unchanged.
- Compaction checkpoint appears in a history where mapping already starts with
  the same checkpoint fingerprint (continuation): treated as normal delta, never
  a second reset.

## 5. Verification and documentation

**Hermetic tests (all with `env -u AGY_CLI_AUTO_COMPACT_OVERRIDE`):**

- New `src/plugin/acp/turn-usage.test.ts`:
  - occupancy-derived prompt with cache proportions scaled so
    `cachedContentTokenCount <= promptTokenCount`; `cachedWriteTokens` share
    included in the denominator; `denom === 0` yields zero cache;
  - occupancy above window clamps to model window; unknown model uses
    `ACP_FALLBACK_WINDOW.context`;
  - fallback to prompt estimate when occupancy is absent/zero/non-finite;
    estimate includes system prompt and text/image parts, excludes thought
    parts, clamps to window;
  - missing/partial `usage` preserves output/thought and recomputes total;
    cumulative `inputTokens`/`totalTokens`/raw `cachedReadTokens` never appear
    in the resolved result.
- Extend `src/plugin/acp/synthesizer.test.ts`: final frame carries occupancy
  prompt and scaled cached count, not `cachedReadTokens`; multi-step cumulative
  totals produce bounded occupancy-based usage; fallback estimate path;
  `onVerifiedWindow` still receives peak occupancy.
- Extend `src/plugin/acp/transport.test.ts`: transport computes and passes
  `promptEstimateTokens` from the parsed request.
- Extend `src/plugin/acp/session-map.test.ts`: new checkpoint with an existing
  mapping and checkpoint on an unmapped session both return `freshCompaction`
  with all content blocks untrimmed; unchanged checkpoint plus new tail returns
  `delta`; regenerate within post-compaction returns `replayFresh`;
  non-checkpoint mismatch returns `forkAndContinue`; checkpoint detection
  ignores non-user roles and non-leading tag text.
- Extend `src/plugin/acp/runtime.test.ts`: `freshCompaction` calls
  `establishFreshSession` (no `forkSession`/`loadSession`), prompts the full
  post-compaction blocks once, commits and persists the new agy session id on
  success, and on prompt failure leaves the prior mapping/persisted record
  unchanged and retries on the next turn.
- Extend live `usage-cache` in `script/test-acp-engine.ts`: in addition to the
  numeric-cache assertion, assert `0 <= cachedContentTokenCount <= promptTokenCount`
  and `promptTokenCount <=` the model's base window context, so cumulative
  multi-step totals can no longer pass. Occupancy-source provenance is covered
  by the hermetic synthesizer tests (which inject `usage_update`); the live
  harness drives `AcpTransport` and does not observe internal updates. If agy is
  absent or not signed in, keep the existing NOT PERFORMED behavior.
- Compaction reset verification is hermetic only; no live agy compaction
  check is required.

**Documentation:** update `docs/ARCHITECTURE.md` in the same commit as the
implementation to describe occupancy-derived turn usage and the
compaction-checkpoint `freshCompaction` lifecycle, and update the module/key
component notes in `src/plugin/acp/session-map.ts`, `synthesizer.ts`,
`runtime.ts`, and `transport.ts`.

**Gates:** `npm run typecheck`, targeted vitest files, full `npm test`,
`python3 scripts/verify_pipeline.py` (fast and full as required), and the
two-axis `code-review` before committing implementation. The live engine check
is run where an authenticated `agy` is available; otherwise its NOT PERFORMED
result is recorded with the blocker.

## 6. Open decisions

None. All interview decisions are resolved: plugin-only scope, occupancy
primary with proportional cache scaling, outbound-prompt estimate fallback,
cumulative totals dropped, checkpoint detection in `session-map` returning a
fresh plan with full post-compaction contents, fail-closed retry without
mapping migration, unchanged non-checkpoint `forkAndContinue`, and live
verification limited to the extended `usage-cache` check.

