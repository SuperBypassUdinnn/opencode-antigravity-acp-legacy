# ACP Usage Occupancy and Compaction Session Reset Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Derive the Gemini usage frame from agy context occupancy (with a bounded prompt-estimate fallback) and start a fresh agy session when OpenCode begins a new compaction checkpoint, so cumulative multi-step totals stop inflating context usage and compaction actually shrinks agy-side context.

**Architecture:** A pure `turn-usage.ts` module resolves prompt/cache/output/thought numbers; `SseSynthesizer` uses it in `onTurnDone` with occupancy attributed from `usage_update` and a prompt estimate computed by `AcpTransport`. `AcpSessionMap.planTurn` returns a new `freshCompaction` plan for a new or changed `<conversation-checkpoint>` at `contents[0]`; `AcpRuntime` establishes a fresh agy session, sends the full post-compaction contents once, and commits only on prompt success.

**Tech Stack:** Strict TypeScript (ESNext, vitest 3), existing fake-agy test harness (`src/plugin/acp/testing/fake-agy.ts`), real `agy acp` only for the live `usage-cache` check in `script/test-acp-engine.ts`.

**Spec:** `docs/superpowers/specs/2026-12-27-acp-usage-occupancy-and-compaction-design.md`

## Global Constraints

- Plugin-only scope: no changes to the `opencode` fork, TUI context usage, or compaction trigger logic.
- Non-goals: agy tool/subagent visibility/display-only tool parts (Phase 2b); persisting or reporting cumulative multi-step usage for billing; session-record migration or schema version bump; new config keys, npm dependencies, ACP message fields, or Gemini frame fields.
- Cumulative agy turn totals (`inputTokens`/`cachedReadTokens`/`totalTokens` across internal steps) never reach `usageMetadata`. `promptTokenCount` is attributed occupancy or outbound estimate, clamped to the base model window; cache read is scaled proportionally so `0 <= cachedContentTokenCount <= promptTokenCount`; `candidatesTokenCount`/`thoughtsTokenCount` stay turn-result totals; `totalTokenCount = promptTokenCount + candidatesTokenCount + thoughtsTokenCount`.
- `freshCompaction` applies only when `contents[0]` is a compaction checkpoint (role `user`, first text part after leading whitespace starts with `<conversation-checkpoint>`) and is new or changed relative to the stored mapping. Its prompt sends all post-compaction blocks untrimmed; mapping and persisted record change only after prompt success; any establishment/prompt failure leaves them untouched and the next turn retries. Non-checkpoint `forkAndContinue`, `replayFresh`, and normal `delta` stay unchanged.
- Strict TS/style: double quotes, no semicolons, 2-space indentation, trailing commas in multiline constructs, extensionless relative imports, `import type` for type-only imports, named exports only, no `as any`/`@ts-ignore`/`@ts-expect-error`; every new file carries the architecture header trio (`Purpose`, `Data & Logic Flow`, `Key Components`) within its first 300 characters.
- Run vitest with `env -u AGY_CLI_AUTO_COMPACT_OVERRIDE` (the host exports `85%`, which breaks one pre-existing runtime-manager test); prefix any command that runs `npm test` (including `scripts/verify_pipeline.py` full mode) the same way.
- Diagnostics stay content-free: no prompt text, contents, or secret values in logs, errors, or persisted records; only model ids, counts, session keys, and ids.
- Doc co-evolution: each task that stages `src/**` co-stages its matching `docs/ARCHITECTURE.md` hunks; Task 4 co-stages the `AGENTS.md` check description with `script/test-acp-engine.ts`.
- Conventional Commits (`<type>(<scope>): <subject>`), plain text, no Markdown. Commit only in this worktree/branch; no push or PR in this plan.

## Review Focus

Five uncovered failure modes most likely to bite, each pinned by a test in its owning task:

1. Cumulative multi-step usage leaking into prompt/context: a 15-step turn's `cache.read` is 12.7M and must not become `promptTokenCount` or `cachedContentTokenCount`. Tasks 1 and 2 assert occupancy-derived values and rejection of cumulative totals.
2. Cache rounding or cache-write shares pushing cache over prompt: mixed input/cache read/cache write proportions and round-up boundary cases must keep scaled cache <= prompt. Task 1 and Task 2 assert exact values and inequality.
3. Compaction checkpoint mis-detected or re-triggered: tag inside prose or a model-role message must not reset; continuation after a committed checkpoint must be `delta`; regenerate within post-compaction history must be `replayFresh`; non-checkpoint divergence must still fork. Task 3 session-map tests cover each.
4. Fresh-session compaction failure mutating the mapping or sending trimmed history: prompt or `session/new` failure must preserve the old persisted record and retry fresh next turn; a >32KB post-compaction transcript must be sent whole. Task 3 runtime/session-map tests cover both.
5. Missing/unusable occupancy or usage producing unbounded or wrongly zero frames: no attributed `usage_update`, `used: 0`, NaN/Infinity/negative inputs, or missing `result.usage` must still yield a bounded prompt and valid cache pair. Tasks 1 and 2 test fallback paths; Task 4 bounds the live frame.

---

## File Structure

```
src/plugin/acp/turn-usage.ts        (new)  Pure prompt estimate and turn usage resolution
src/plugin/acp/turn-usage.test.ts   (new)  Unit tests for windows, occupancy, cache scaling, sanitization
src/plugin/acp/synthesizer.ts       (modify) Constructor promptEstimateTokens; onTurnDone emits resolved usage
src/plugin/acp/synthesizer.test.ts  (modify) Update frame expectations; occupancy, fallback, cumulative tests
src/plugin/acp/transport.ts         (modify) Compute estimatePromptTokens and pass promptEstimateTokens
src/plugin/acp/transport.test.ts    (modify) Assert estimate-derived frame through real transport
src/plugin/acp/session-map.ts       (modify) Checkpoint predicate and freshCompaction plan
src/plugin/acp/session-map.test.ts  (modify) Checkpoint detection, plan classification, untrimmed blocks
src/plugin/acp/runtime.ts           (modify) Handle freshCompaction with fresh session and full prompt
src/plugin/acp/runtime.test.ts      (modify) Fresh reset success, continuation, failure preservation, retry
script/test-acp-engine.ts           (modify) Bound live usage-cache frame assertions to model window
docs/ARCHITECTURE.md                (modify) Module tree, usage frame contract, session-map commit section
AGENTS.md                           (modify) Update usage-cache live check description
```

---

### Task 1: Pure Turn Usage Resolution

**Files:**
- Create: `src/plugin/acp/turn-usage.ts`
- Create: `src/plugin/acp/turn-usage.test.ts`
- Modify: `docs/ARCHITECTURE.md` (module tree under `src/plugin/acp/`)

**Interfaces:**
- Consumes: `AcpUsageTokens` from `./types`, `GeminiContent` from `./session-map`, `acpBaseModelWindow` and `ACP_FALLBACK_WINDOW` from `./model-windows`.
- Produces: `PROMPT_CHARS_PER_TOKEN = 4`, `PROMPT_TOKENS_PER_IMAGE = 258`, `TurnOccupancy { used: number; size: number }`, `ResolveTurnUsageInput { modelId: string; usage: AcpUsageTokens | undefined; occupancy: TurnOccupancy | undefined; promptEstimateTokens: number }`, `ResolvedTurnUsage { promptTokens: number; cachedContentTokens: number; outputTokens: number; thoughtTokens: number; totalTokens: number }`, `estimatePromptTokens(systemPrompt: string | undefined, contents: GeminiContent[]): number`, `resolveTurnUsage(input: ResolveTurnUsageInput): ResolvedTurnUsage`.

- [ ] **Step 1: Write the failing test**

Create `src/plugin/acp/turn-usage.test.ts` with a first-line Purpose/Flow/Components header comment and imports from `vitest`, `./model-windows`, `./turn-usage`, `./types`, and `./session-map`. Use these tests:

```ts
const baseUsage: AcpUsageTokens = {
  inputTokens: 0, outputTokens: 21, thoughtTokens: 3,
  cachedReadTokens: 31, cachedWriteTokens: 7, totalTokens: 62,
}

it("estimates prompt tokens from text plus per-image allowance and excludes thought parts", () => {
  expect(PROMPT_CHARS_PER_TOKEN).toBe(4)
  expect(PROMPT_TOKENS_PER_IMAGE).toBe(258)
  const contents: GeminiContent[] = [
    { role: "user", parts: [
      { text: "abcd" },
      { inlineData: { mimeType: "image/png", data: "x".repeat(4000) } },
      { text: "ignored", thought: true },
    ] },
  ]
  expect(estimatePromptTokens("12345678", contents)).toBe(2 + 1 + 258)
  expect(estimatePromptTokens(undefined, [])).toBe(0)
})

it("derives prompt from occupancy and scales cache reads by result proportions", () => {
  expect(resolveTurnUsage({
    modelId: "gemini-helium-medium",
    occupancy: { used: 1000, size: 1_048_576 },
    promptEstimateTokens: 50,
    usage: { inputTokens: 10, outputTokens: 5, thoughtTokens: 2, cachedReadTokens: 30, cachedWriteTokens: 10, totalTokens: 999_999 },
  })).toEqual({ promptTokens: 1000, cachedContentTokens: 600, outputTokens: 5, thoughtTokens: 2, totalTokens: 1007 })
})

it("caps scaled cache read at prompt", () => {
  const out = resolveTurnUsage({
    modelId: "gemini-helium",
    occupancy: { used: 10, size: 1_048_576 },
    promptEstimateTokens: 0,
    usage: { inputTokens: 1, outputTokens: 0, thoughtTokens: 0, cachedReadTokens: 999, cachedWriteTokens: 1, totalTokens: 0 },
  })
  expect(out.cachedContentTokens).toBe(10)
  expect(out.cachedContentTokens).toBeLessThanOrEqual(out.promptTokens)
})

it("clamps occupancy to the base window and uses the fallback window for unknown models", () => {
  expect(resolveTurnUsage({ modelId: "gemini-helium-high", occupancy: { used: 2_000_000, size: 2_000_000 }, promptEstimateTokens: 0, usage: baseUsage }).promptTokens).toBe(1_048_576)
  expect(resolveTurnUsage({ modelId: "unknown-model", occupancy: { used: 500_000, size: 500_000 }, promptEstimateTokens: 0, usage: baseUsage }).promptTokens).toBe(ACP_FALLBACK_WINDOW.context)
})

it("falls back to the outbound estimate when occupancy is absent or unusable", () => {
  for (const occupancy of [
    undefined, { used: 0, size: 1_048_576 }, { used: Number.NaN, size: 1_048_576 },
    { used: Number.POSITIVE_INFINITY, size: 1_048_576 }, { used: -5, size: 1_048_576 },
  ]) {
    expect(resolveTurnUsage({ modelId: "gemini-helium-high", occupancy, promptEstimateTokens: 1234, usage: baseUsage }).promptTokens).toBe(1234)
  }
})

it("clamps the fallback estimate to the model window", () => {
  expect(resolveTurnUsage({ modelId: "unknown-model", occupancy: undefined, promptEstimateTokens: 500_000, usage: undefined }).promptTokens).toBe(200_000)
})

it("keeps prompt from occupancy or estimate and zeroes cache/output/thought when usage is missing", () => {
  expect(resolveTurnUsage({ modelId: "gemini-helium", occupancy: { used: 900, size: 1_048_576 }, promptEstimateTokens: 50, usage: undefined }))
    .toEqual({ promptTokens: 900, cachedContentTokens: 0, outputTokens: 0, thoughtTokens: 0, totalTokens: 900 })
  expect(resolveTurnUsage({ modelId: "gemini-helium", occupancy: undefined, promptEstimateTokens: 50, usage: undefined }))
    .toEqual({ promptTokens: 50, cachedContentTokens: 0, outputTokens: 0, thoughtTokens: 0, totalTokens: 50 })
})

it("ignores cumulative multi-step totals", () => {
  const out = resolveTurnUsage({
    modelId: "gemini-helium-medium",
    occupancy: { used: 281_507, size: 1_048_576 },
    promptEstimateTokens: 100,
    usage: { inputTokens: 0, outputTokens: 39_420, thoughtTokens: 7_853, cachedReadTokens: 12_678_526, cachedWriteTokens: 0, totalTokens: 12_725_799 },
  })
  expect(out.promptTokens).toBe(281_507)
  expect(out.cachedContentTokens).toBe(281_507)
  expect(out.totalTokens).toBe(281_507 + 39_420 + 7_853)
})

it("treats negative or non-finite counters as zero", () => {
  expect(resolveTurnUsage({
    modelId: "gemini-helium",
    occupancy: undefined,
    promptEstimateTokens: 100,
    usage: { inputTokens: -5, outputTokens: Number.NaN, thoughtTokens: Number.POSITIVE_INFINITY, cachedReadTokens: -1, cachedWriteTokens: Number.NaN, totalTokens: -9 },
  })).toEqual({ promptTokens: 100, cachedContentTokens: 0, outputTokens: 0, thoughtTokens: 0, totalTokens: 100 })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `env -u AGY_CLI_AUTO_COMPACT_OVERRIDE npx vitest run src/plugin/acp/turn-usage.test.ts`
Expected: FAIL because `./turn-usage` cannot be resolved.

- [ ] **Step 3: Implement `src/plugin/acp/turn-usage.ts`**

Export the constants, types, and two functions from the Interfaces block. `estimatePromptTokens` sums `systemPrompt` length and text lengths of non-thought parts, divides by `PROMPT_CHARS_PER_TOKEN` rounding up, adds `PROMPT_TOKENS_PER_IMAGE` per `inlineData` part (never counting inline data bytes as text), and returns 0 for no prompt content. `resolveTurnUsage` computes `window = acpBaseModelWindow(modelId)?.context ?? ACP_FALLBACK_WINDOW.context`, chooses finite positive `occupancy.used` else `promptEstimateTokens`, clamps to `window`, sanitizes usage fields (finite non-negative else 0), computes `denom = inputTokens + cachedReadTokens + cachedWriteTokens`, and when `denom > 0` computes `cachedContentTokens = min(promptTokens, round(promptTokens * cachedReadTokens / denom))` after also constraining the write share so read plus write never exceeds prompt; `outputTokens`/`thoughtTokens` are sanitized turn-result fields and `totalTokens` is their sum with `promptTokens`.

- [ ] **Step 4: Run test to verify it passes**

Run: `env -u AGY_CLI_AUTO_COMPACT_OVERRIDE npx vitest run src/plugin/acp/turn-usage.test.ts`
Expected: PASS, 9 tests.

- [ ] **Step 5: Update `docs/ARCHITECTURE.md` module tree**

Add a line under the `src/plugin/acp/` entries for `turn-usage.ts` describing prompt estimate and occupancy-derived turn usage resolution.

- [ ] **Step 6: Verify typecheck and commit**

Run: `npm run typecheck` (PASS). Then:

```bash
git add src/plugin/acp/turn-usage.ts src/plugin/acp/turn-usage.test.ts docs/ARCHITECTURE.md
git commit -m "feat(acp): resolve turn usage from context occupancy"
```

---

### Task 2: Wire Occupancy-Derived Usage into Synthesizer and Transport

**Files:**
- Modify: `src/plugin/acp/synthesizer.ts`
- Modify: `src/plugin/acp/transport.ts`
- Modify: `src/plugin/acp/synthesizer.test.ts`
- Modify: `src/plugin/acp/transport.test.ts`
- Modify: `docs/ARCHITECTURE.md` (model request dispatch usage paragraph; synthesizer module description)

**Interfaces:**
- Consumes: Task 1 `resolveTurnUsage`, `estimatePromptTokens`, `ResolvedTurnUsage`.
- Produces: `SseSynthesizer` constructor opts gains required `promptEstimateTokens: number`; `onTurnDone(result)` emits resolved `usageMetadata`; `AcpTransport.fetch` computes `estimatePromptTokens(systemPrompt, contents)` from the parsed request and passes it to `new SseSynthesizer`.

- [ ] **Step 1: Update and extend `src/plugin/acp/synthesizer.test.ts`**

Change the helper to `function synth(opts: { promptEstimateTokens?: number } = {}): SseSynthesizer` constructing `new SseSynthesizer({ modelId: "gemini-4-neon-high", promptEstimateTokens: opts.promptEstimateTokens ?? 0 })`. Add `promptEstimateTokens: 0` to every other direct `new SseSynthesizer({...})` call in this file (the off/full narration, display-mode, tool-part gateway, and narration tests). Make these assertion changes:

- First test exact expected final frame becomes `promptTokenCount: 0`, `cachedContentTokenCount: 0`, `totalTokenCount: 7` (candidates 5 + thoughts 2 + prompt 0), keeping the candidates/thoughts values.
- Replace the test "reports prompt-cache read tokens as cachedContentTokenCount in the usage frame" with:

```ts
it("derives prompt and cache from attributed occupancy and result proportions", () => {
  const s = synth({ promptEstimateTokens: 10 })
  s.markPromptWritten()
  s.onUpdate(messageChunk("part"))
  s.onUpdate(usageUpdate({ used: 1000, size: 1_048_576 }))
  s.onTurnDone({
    stopReason: "end_turn",
    usage: { inputTokens: 10, outputTokens: 5, thoughtTokens: 2, cachedReadTokens: 30, cachedWriteTokens: 10, totalTokens: 57 },
  })
  const frame = JSON.parse(s.chunks()[0]!.slice(5).slice(0, -2))
  expect(frame.usageMetadata).toEqual({
    promptTokenCount: 1000,
    candidatesTokenCount: 5,
    totalTokenCount: 1007,
    thoughtsTokenCount: 2,
    cachedContentTokenCount: 600,
  })
})

it("ignores cumulative multi-step totals and reports attributed occupancy", () => {
  const s = synth({ promptEstimateTokens: 100 })
  s.markPromptWritten()
  s.onUpdate(messageChunk("working"))
  s.onUpdate(usageUpdate({ used: 281_507, size: 1_048_576 }))
  s.onTurnDone({
    stopReason: "end_turn",
    usage: { inputTokens: 0, outputTokens: 39_420, thoughtTokens: 7_853, cachedReadTokens: 12_678_526, cachedWriteTokens: 0, totalTokens: 12_725_799 },
  })
  const frame = JSON.parse(s.chunks().at(-1)!.slice(5).slice(0, -2))
  expect(frame.usageMetadata).toEqual({
    promptTokenCount: 281_507,
    candidatesTokenCount: 39_420,
    totalTokenCount: 281_507 + 39_420 + 7_853,
    thoughtsTokenCount: 7_853,
    cachedContentTokenCount: 281_507,
  })
})

it("falls back to the prompt estimate without attributed occupancy", () => {
  const s = synth({ promptEstimateTokens: 400 })
  s.markPromptWritten()
  s.onUpdate(messageChunk("ok"))
  s.onTurnDone({
    stopReason: "end_turn",
    usage: { inputTokens: 12, outputTokens: 3, thoughtTokens: 1, cachedReadTokens: 9, cachedWriteTokens: 0, totalTokens: 25 },
  })
  const frame = JSON.parse(s.chunks().at(-1)!.slice(5).slice(0, -2))
  expect(frame.usageMetadata.promptTokenCount).toBe(400)
  expect(frame.usageMetadata.cachedContentTokenCount).toBe(0)
  expect(frame.usageMetadata.totalTokenCount).toBe(404)
})

it("falls back to estimate when attributed occupancy is zero and zeroes missing result usage", () => {
  const s = synth({ promptEstimateTokens: 400 })
  s.markPromptWritten()
  s.onUpdate(messageChunk("ok"))
  s.onUpdate(usageUpdate({ used: 0, size: 1_048_576 }))
  s.onTurnDone({ stopReason: "end_turn" })
  const frame = JSON.parse(s.chunks().at(-1)!.slice(5).slice(0, -2))
  expect(frame.usageMetadata).toEqual({
    promptTokenCount: 400,
    candidatesTokenCount: 0,
    totalTokenCount: 400,
    thoughtsTokenCount: 0,
    cachedContentTokenCount: 0,
  })
})
```

- In "usage_update records context occupancy (used, size) instead of token counters", the attributed occupancy (800,000) now drives prompt: update the frame assertion to expect `totalTokenCount":800013` (800,000 + output 13 + thought 0), `promptTokenCount":800000`, and `cachedContentTokenCount":0`.
- In "usage_update no longer accumulates inputTokens or outputTokens", no prompt was marked written so occupancy is unattributed and the fallback estimate is 0: update the assertion to `totalTokenCount":13` (output 13 only) and keep the `not.toContain(999)` check.
- Keep all occupancy attribution, usage_update before output/prompt, occupancy tracking, `fail()` occupancy, narration, stream parsing, and tool-part tests unchanged in expectation.

Run: `env -u AGY_CLI_AUTO_COMPACT_OVERRIDE npx vitest run src/plugin/acp/synthesizer.test.ts`
Expected: FAIL (constructor option missing/old frame values).

- [ ] **Step 2: Update and extend `src/plugin/acp/transport.test.ts`**

Keep the existing "final SSE frame carries usage..." test (fake usage output 1 and `"ping"` estimate 1 still give total 2; also assert `promptTokenCount === 1` and `cachedContentTokenCount === 0`). Add:

```ts
it("derives promptTokenCount from the outbound prompt estimate when no occupancy arrives", async () => {
  const transport = new AcpTransport({
    config: { ...spawnOpts(), idleMs: 5000, permissionFallback: "deny" },
    cwd: "/tmp/agy-acp-transport-test",
    spawnProcess: () => createFakeAgy("pong"),
  })
  const res = await post(transport, "gemini-4-neon-high", {
    contents: contents("ping"),
    systemInstruction: { parts: [{ text: "abcd" }] },
  })
  expect(res.status).toBe(200)
  const text = await res.text()
  const frames = text.split("\n\n").filter((line) => line.length > 0)
  const last = JSON.parse(frames.at(-1)!.slice(5))
  expect(last.usageMetadata.promptTokenCount).toBe(2)
  expect(last.usageMetadata.cachedContentTokenCount).toBe(0)
  expect(last.usageMetadata.candidatesTokenCount).toBe(1)
  expect(last.usageMetadata.totalTokenCount).toBe(3)
  await transport.dispose()
})
```

- [ ] **Step 3: Implement `src/plugin/acp/synthesizer.ts` changes**

Add `promptEstimateTokens: number` to the constructor options and store it. In `onTurnDone(result)`, after the unchanged `onVerifiedWindow` reporting, call:

```ts
const resolved = resolveTurnUsage({
  modelId: this.modelId,
  usage: result.usage ?? this.usage,
  occupancy: this.attributed ? this.peakOccupancy : undefined,
  promptEstimateTokens: this.promptEstimateTokens,
})
```

Emit `usageMetadata` with `promptTokenCount: resolved.promptTokens`, `candidatesTokenCount: resolved.outputTokens`, `totalTokenCount: resolved.totalTokens`, `thoughtsTokenCount: resolved.thoughtTokens`, and `cachedContentTokenCount: resolved.cachedContentTokens`. Keep `usage_update` attribution, peak occupancy tracking, `onVerifiedWindow`, and `occupancy()` unchanged. Update the file header comment and the outdated frame comment about `cachedReadTokens` to describe occupancy-derived prompt and scaled cache values.

- [ ] **Step 4: Implement `src/plugin/acp/transport.ts` wiring**

Import `estimatePromptTokens` from `./turn-usage`. After parsing `systemPrompt` and `contents` (and before constructing the synthesizer), compute `const promptEstimateTokens = estimatePromptTokens(systemPrompt, contents)` and pass `promptEstimateTokens` in the `new SseSynthesizer({...})` options. Update the module Key Components comment to mention the estimate passed to the synthesizer.

- [ ] **Step 5: Update `docs/ARCHITECTURE.md` usage paragraph**

In section 2 "Model request dispatch" (~line 317), replace the sentence "The final SSE usage frame mirrors agy's `cachedReadTokens` as Gemini `cachedContentTokenCount`, so `@ai-sdk/google` reports cache reads and the OpenCode sidebar shows the prompt-cache hit rate." with prose stating: the final SSE usage frame derives `promptTokenCount` from the attributed `usage_update` occupancy (clamped to the base model window), falling back to an outbound prompt estimate computed from the system prompt and contents; `cachedContentTokenCount` is scaled from the turn result's cache-read share over input plus cache read/write so cache never exceeds prompt; output and thought counts remain the turn totals and `totalTokenCount` is their sum; cumulative multi-step agy totals are not emitted, while `usage_update` still feeds verified-window persistence. Update the module tree synthesizer line to mention occupancy-derived usage frames.

- [ ] **Step 6: Run tests and commit**

Run: `env -u AGY_CLI_AUTO_COMPACT_OVERRIDE npx vitest run src/plugin/acp/turn-usage.test.ts src/plugin/acp/synthesizer.test.ts src/plugin/acp/transport.test.ts` and `npm run typecheck`. Expected: PASS.

```bash
git add src/plugin/acp/synthesizer.ts src/plugin/acp/transport.ts src/plugin/acp/synthesizer.test.ts src/plugin/acp/transport.test.ts docs/ARCHITECTURE.md
git commit -m "fix(acp): derive turn usage from context occupancy"
```

---

### Task 3: Fresh agy Session at Compaction Checkpoints

**Files:**
- Modify: `src/plugin/acp/session-map.ts`
- Modify: `src/plugin/acp/session-map.test.ts`
- Modify: `src/plugin/acp/runtime.ts`
- Modify: `src/plugin/acp/runtime.test.ts`
- Modify: `docs/ARCHITECTURE.md` (module tree lines for session-map/runtime and section 6 session-map commit)

**Interfaces:**
- Consumes: existing `AcpSessionMap`, `AcpRuntime.establishAndDispatch`, `establishFreshSession`, `commitTurn` non-delta commit path, `enrichTurnFailure`, `SessionStore`.
- Produces: `COMPACTION_CHECKPOINT_TAG = "<conversation-checkpoint>"`, `isCompactionCheckpoint(content: GeminiContent): boolean`, and `TurnPlan` union member `{ kind: "freshCompaction"; promptBlocks: AcpContentBlock[] }` returned by `planTurn`.

- [ ] **Step 1: Write failing `src/plugin/acp/session-map.test.ts` cases**

Import `COMPACTION_CHECKPOINT_TAG`, `isCompactionCheckpoint` and add tests (existing `u`, `a1`, `u2`, `blocks`, `expectPlanKind` helpers stay):

```ts
const checkpointText = "<conversation-checkpoint>\n<summary>old</summary>\n</conversation-checkpoint>"
const cp: GeminiContent = { role: "user", parts: [text(checkpointText)] }

it("detects a compaction checkpoint only as a leading user text tag", () => {
  expect(COMPACTION_CHECKPOINT_TAG).toBe("<conversation-checkpoint>")
  expect(isCompactionCheckpoint(u("  \n" + checkpointText))).toBe(true)
  expect(isCompactionCheckpoint({ role: "model", parts: [text(checkpointText)] })).toBe(false)
  expect(isCompactionCheckpoint(u("hello <conversation-checkpoint>"))).toBe(false)
})

it("new checkpoint on an unmapped session -> freshCompaction with all blocks untrimmed", () => {
  const map = new AcpSessionMap()
  const big = u("x".repeat(40_000))
  const plan = map.planTurn("cp1", [cp, big, a1])
  const fresh = expectPlanKind(plan, "freshCompaction")
  expect(fresh.promptBlocks).toEqual([
    { type: "text", text: checkpointText },
    { type: "text", text: "x".repeat(40_000) },
    { type: "text", text: "a1" },
  ])
})

it("new checkpoint replacing committed history -> freshCompaction", () => {
  const map = new AcpSessionMap()
  map.commitFresh("cp2", "agy-old", "gemini-helium-high", [u1, a1])
  const plan = map.planTurn("cp2", [cp, u2])
  const fresh = expectPlanKind(plan, "freshCompaction")
  expect(fresh.promptBlocks).toEqual([
    { type: "text", text: checkpointText },
    { type: "text", text: "u2" },
  ])
})

it("unchanged checkpoint plus appended turn -> delta with only the new tail", () => {
  const map = new AcpSessionMap()
  map.commitFresh("cp3", "agy-fresh", "gemini-helium-high", [cp, a1])
  const plan = map.planTurn("cp3", [cp, a1, u2])
  const delta = expectPlanKind(plan, "delta")
  expect(delta.sentCount).toBe(2)
  expect(delta.promptBlocks).toEqual(blocks("u2"))
})

it("regenerate within post-compaction history -> replayFresh", () => {
  const map = new AcpSessionMap()
  map.commitFresh("cp4", "agy-fresh", "gemini-helium-high", [cp, a1])
  const plan = map.planTurn("cp4", [cp])
  const replay = expectPlanKind(plan, "replayFresh")
  expect(replay.prefixBlocks).toEqual([])
  expect(replay.promptBlocks).toEqual([{ type: "text", text: checkpointText }])
})

it("non-checkpoint divergence still forks and a checkpoint appended later is not a boundary", () => {
  const map = new AcpSessionMap()
  map.commitFresh("cp5", "agy-old", "gemini-helium-high", [u1, a1, u2])
  const fork = expectPlanKind(map.planTurn("cp5", [u1, a1, u2b]), "forkAndContinue")
  expect(fork.forkFrom).toBe("agy-old")
  const appended = expectPlanKind(map.planTurn("cp5", [u1, cp]), "forkAndContinue")
  expect(appended.forkFrom).toBe("agy-old")
  expect(appended.promptBlocks).toEqual([{ type: "text", text: checkpointText }])
})
```

(The existing diverge-with-append `forkAndContinue` test already pins the non-checkpoint path; the new leading/tag/role checks and checkpoint plan cases above close the new rules.)

Run: `env -u AGY_CLI_AUTO_COMPACT_OVERRIDE npx vitest run src/plugin/acp/session-map.test.ts`
Expected: FAIL (missing exports/plan kind).

- [ ] **Step 2: Implement `src/plugin/acp/session-map.ts`**

Export `COMPACTION_CHECKPOINT_TAG = "<conversation-checkpoint>"` and `isCompactionCheckpoint(content)`: true when `content.role === "user"` and the first text part (scanning parts for the first `typeof part.text === "string"`) has `text.trimStart().startsWith(COMPACTION_CHECKPOINT_TAG)`. Extend `TurnPlan` with `{ kind: "freshCompaction"; promptBlocks: AcpContentBlock[] }`. In `planTurn`, after computing `fingerprints`, compute `const checkpoint = contents.length > 0 && contents[0] !== undefined && isCompactionCheckpoint(contents[0])`; if `checkpoint && (mapped === undefined || mapped.fingerprints[0] !== fingerprints[0])`, return `{ kind: "freshCompaction", promptBlocks: geminiPartsToAcpBlocks(partsOf(contents)) }`. Leave every existing no-mapping, LCP, `replayFresh`, `delta`, and `forkAndContinue` branch unchanged. Update the module header comment.

Run the session-map test file again. Expected: PASS.

- [ ] **Step 3: Write failing `src/plugin/acp/runtime.test.ts` cases**

Add `contentFingerprint` as a value import from `./session-map` (currently only `type GeminiContent` is imported). Use a stored-map store helper like the existing respawn tests. Add:

```ts
it("uses a fresh agy session for a new compaction checkpoint and reuses it for continuation", async () => {
  const stored = new Map<string, AcpSessionRecord>()
  const store: SessionStore = {
    load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
    save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => { stored.set(record.keyID, record) }),
    remove: vi.fn().mockResolvedValue(undefined),
  }
  const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
  const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession")
  const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt")
  const { fake } = spawnSpy("pong", { sessionCount: 8, distinctSessionIds: true })
  const runtime = buildRuntime(fake, { store })
  const sink = { onUpdate: (update: AcpUpdate): void => {} }
  const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
  const a1: GeminiContent = { role: "model", parts: [{ text: "a1" }] }
  const cp: GeminiContent = { role: "user", parts: [{ text: "<conversation-checkpoint>\n<summary>old</summary>\n</conversation-checkpoint>" }] }
  const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }
  const u3: GeminiContent = { role: "user", parts: [{ text: "u3" }] }
  try {
    const first = await (await runtime.startTurn({ key, modelId, contents: [u1, a1] }, sink)).done
    promptSpy.mockClear()
    const after = await (await runtime.startTurn({ key, modelId, contents: [cp, u2] }, sink)).done
    expect(after.sessionId).not.toBe(first.sessionId)
    expect(newSessionSpy).toHaveBeenCalledTimes(2)
    expect(forkSpy).not.toHaveBeenCalled()
    expect(promptSpy.mock.calls.at(-1)![1]).toHaveLength(2)
    const checkpointPrompt = JSON.stringify(promptSpy.mock.calls.at(-1)![1])
    expect(checkpointPrompt).toContain("<conversation-checkpoint>")
    expect(checkpointPrompt).toContain("u2")
    expect(stored.get("primary:ses_1")!.agySessionID).toBe(after.sessionId)
    expect(stored.get("primary:ses_1")!.fingerprints).toEqual([contentFingerprint(cp), contentFingerprint(u2)])

    const continuation = await (await runtime.startTurn({ key, modelId, contents: [cp, u2, u3] }, sink)).done
    expect(continuation.sessionId).toBe(after.sessionId)
    expect(newSessionSpy).toHaveBeenCalledTimes(2)
    expect(promptSpy.mock.calls.at(-1)![1]).toHaveLength(1)
    expect(JSON.stringify(promptSpy.mock.calls.at(-1)![1])).toContain("u3")
  } finally {
    await runtime.dispose()
    newSessionSpy.mockRestore()
    forkSpy.mockRestore()
    promptSpy.mockRestore()
  }
})

it("keeps the prior mapping when a fresh compaction prompt fails and retries next turn", async () => {
  const stored = new Map<string, AcpSessionRecord>()
  const store: SessionStore = {
    load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
    save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => { stored.set(record.keyID, record) }),
    remove: vi.fn().mockResolvedValue(undefined),
  }
  const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
  const forkSpy = vi.spyOn(AcpConnection.prototype, "forkSession")
  const promptSpy = vi.spyOn(AcpConnection.prototype, "prompt")
  const { fake } = spawnSpy("pong", { sessionCount: 8, distinctSessionIds: true })
  const runtime = buildRuntime(fake, { store })
  const sink = { onUpdate: (update: AcpUpdate): void => {} }
  const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
  const a1: GeminiContent = { role: "model", parts: [{ text: "a1" }] }
  const cp: GeminiContent = { role: "user", parts: [{ text: "<conversation-checkpoint>\n<summary>old</summary>\n</conversation-checkpoint>" }] }
  const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }
  try {
    await (await runtime.startTurn({ key, modelId, contents: [u1, a1] }, sink)).done
    const firstRecord = stored.get("primary:ses_1")!
    promptSpy.mockRejectedValueOnce(new Error("compaction prompt failed"))
    const failed = await runtime.startTurn({ key, modelId, contents: [cp, u2] }, sink)
    await expect(failed.done).rejects.toThrow(/compaction prompt failed/)
    expect(stored.get("primary:ses_1")).toEqual(firstRecord)

    const retried = await (await runtime.startTurn({ key, modelId, contents: [cp, u2] }, sink)).done
    expect(retried.sessionId).not.toBe(firstRecord.agySessionID)
    expect(newSessionSpy.mock.calls.length).toBe(3)
    expect(forkSpy).not.toHaveBeenCalled()
    expect(stored.get("primary:ses_1")!.agySessionID).toBe(retried.sessionId)
  } finally {
    await runtime.dispose()
    newSessionSpy.mockRestore()
    forkSpy.mockRestore()
    promptSpy.mockRestore()
  }
})

it("keeps the prior mapping when fresh compaction session establishment fails", async () => {
  const stored = new Map<string, AcpSessionRecord>()
  const store: SessionStore = {
    load: vi.fn().mockImplementation(async (keyID: string) => stored.get(keyID)),
    save: vi.fn().mockImplementation(async (record: AcpSessionRecord) => { stored.set(record.keyID, record) }),
    remove: vi.fn().mockResolvedValue(undefined),
  }
  const newSessionSpy = vi.spyOn(AcpConnection.prototype, "newSession")
  const { fake } = spawnSpy("pong", { sessionCount: 8, distinctSessionIds: true })
  const runtime = buildRuntime(fake, { store })
  const sink = { onUpdate: (update: AcpUpdate): void => {} }
  const u1: GeminiContent = { role: "user", parts: [{ text: "u1" }] }
  const a1: GeminiContent = { role: "model", parts: [{ text: "a1" }] }
  const cp: GeminiContent = { role: "user", parts: [{ text: "<conversation-checkpoint>\n<summary>old</summary>\n</conversation-checkpoint>" }] }
  const u2: GeminiContent = { role: "user", parts: [{ text: "u2" }] }
  try {
    await (await runtime.startTurn({ key, modelId, contents: [u1, a1] }, sink)).done
    const firstRecord = stored.get("primary:ses_1")!
    newSessionSpy.mockRejectedValueOnce(new Error("session/new failed"))
    await expect(runtime.startTurn({ key, modelId, contents: [cp, u2] }, sink)).rejects.toThrow(/session\/new failed/)
    expect(stored.get("primary:ses_1")).toEqual(firstRecord)

    const retried = await (await runtime.startTurn({ key, modelId, contents: [cp, u2] }, sink)).done
    expect(retried.sessionId).not.toBe(firstRecord.agySessionID)
    expect(newSessionSpy.mock.calls.length).toBe(3)
  } finally {
    await runtime.dispose()
    newSessionSpy.mockRestore()
  }
})
```

Run: `env -u AGY_CLI_AUTO_COMPACT_OVERRIDE npx vitest run src/plugin/acp/runtime.test.ts`
Expected: FAIL on the new fresh-compaction tests.

- [ ] **Step 4: Implement `src/plugin/acp/runtime.ts` freshCompaction branch**

In `establishAndDispatch`, add an `else if (plan.kind === "freshCompaction")` branch beside `replayFresh` that: calls `establishFreshSession(conn, this.cwd, deidTurn.systemPrompt, systemPromptSupported, mcpServers)`, sets `sessionId = info.sessionId` and `newDeltaModelId = info.models.currentModelId`, calls `conn.setModel(sessionId, input.modelId, info.models.availableModels)` and `applyTurnConfig(conn, sessionId, input)`, and does not call `forkSession`, `loadSession`, `conn.prompt` for a prefix, or `sessionMap.commitFresh` before the main prompt. `promptBlocks` remains `plan.promptBlocks`. The existing post-prompt `commitTurn` non-delta path then commits all `contents` and persists on success; establishment or prompt failure propagates through `enrichTurnFailure` with no map/persist write. Update the module header/Key Components text for the new plan.

Run the runtime test file, the session-map test file, and `npm run typecheck`. Expected: PASS.

- [ ] **Step 5: Update `docs/ARCHITECTURE.md`**

Update the module tree `session-map.ts` line to mention checkpoint-aware fresh compaction plans and `runtime.ts` line if needed. In section 6 "Session-map commit on success", add that a new or changed OpenCode compaction checkpoint at `contents[0]` produces `freshCompaction`: the runtime establishes a fresh agy session, sends the full post-compaction contents untrimmed, and commits/persists the new mapping only after prompt success; a failed fresh session or prompt leaves the prior mapping in place and the next turn retries; continuation after a committed checkpoint is a normal delta, while non-checkpoint divergence still forks.

- [ ] **Step 6: Commit**

```bash
git add src/plugin/acp/session-map.ts src/plugin/acp/session-map.test.ts src/plugin/acp/runtime.ts src/plugin/acp/runtime.test.ts docs/ARCHITECTURE.md
git commit -m "feat(acp): reset agy session at compaction checkpoints"
```

---

### Task 4: Bound the Live `usage-cache` Check and Run Full Verification

**Files:**
- Modify: `script/test-acp-engine.ts`
- Modify: `AGENTS.md` (Helper Scripts `usage-cache` description)

**Interfaces:**
- Consumes: `acpBaseModelWindow` and `ACP_FALLBACK_WINDOW` from `../src/plugin/acp/model-windows`; existing `MODEL_ID`, `parseSseFrames`, and `checkUsageCacheFrame` in `script/test-acp-engine.ts`.
- Produces: `checkUsageCacheFrame()` FAIL results for non-numeric/non-finite `promptTokenCount`, negative counts, `cachedContentTokenCount > promptTokenCount`, or `promptTokenCount >` the base model window context (`acpBaseModelWindow(MODEL_ID)?.context ?? ACP_FALLBACK_WINDOW.context`).

- [ ] **Step 1: Update `script/test-acp-engine.ts`**

Add the import:

```ts
import { ACP_FALLBACK_WINDOW, acpBaseModelWindow } from "../src/plugin/acp/model-windows"
```

In `checkUsageCacheFrame` (around lines 705–755), update the function docblock to say the final usage frame carries a bounded occupancy-derived prompt count within the base model window and a cached count no larger than prompt. After reading `cached` and `prompt` from `usageFrame.usageMetadata`, replace the cached-only validation with:

```ts
const baseWindow = acpBaseModelWindow(MODEL_ID)?.context ?? ACP_FALLBACK_WINDOW.context
if (typeof cached !== "number" || !Number.isFinite(cached)) {
  return {
    name: "usage-cache",
    status: "FAIL",
    detail: `the final usage frame carries no finite cachedContentTokenCount (got ${JSON.stringify(cached)})`,
    evidence: logPath,
  }
}
if (typeof prompt !== "number" || !Number.isFinite(prompt)) {
  return {
    name: "usage-cache",
    status: "FAIL",
    detail: `the final usage frame carries no finite promptTokenCount (got ${JSON.stringify(prompt)})`,
    evidence: logPath,
  }
}
if (cached < 0 || prompt < 0 || cached > prompt || prompt > baseWindow) {
  return {
    name: "usage-cache",
    status: "FAIL",
    detail: `usage frame out of bounds: cachedContentTokenCount=${cached}, promptTokenCount=${prompt}, base window=${baseWindow}`,
    evidence: logPath,
  }
}
const hitPercent = prompt > 0 ? ((cached / prompt) * 100).toFixed(1) : "?"
return {
  name: "usage-cache",
  status: "PASS",
  detail: `final usage frame bounded: cachedContentTokenCount=${cached} of promptTokenCount=${prompt} (${hitPercent}% cached read, base window=${baseWindow})`,
  evidence: logPath,
}
```

Keep the NOT PERFORMED paths for missing `agy` and unsigned-in account and the turn-failure handling unchanged.

- [ ] **Step 2: Update `AGENTS.md`**

In the Helper Scripts bullet for `script/test-acp-engine.ts`, replace the `usage-cache` parenthetical with: `usage-cache` (the final usage frame carries numeric `cachedContentTokenCount` and `promptTokenCount` with `0 <= cached <= prompt <=` the model base context window, occupancy-derived rather than cumulative). Keep the other checks and NOT PERFORMED description intact.

- [ ] **Step 3: Run the full verification pipeline**

Run: `env -u AGY_CLI_AUTO_COMPACT_OVERRIDE python3 scripts/verify_pipeline.py`
Expected: PASS (typecheck, knip, doc drift, and `npm test` all pass). The `env -u` prefix is required because the pipeline runs `npm test` inheriting the host's `AGY_CLI_AUTO_COMPACT_OVERRIDE=85%`. If the pre-commit cache is stale, rerun with `--no-cache`.

- [ ] **Step 4: Attempt the live `usage-cache` check**

Run: `env -u AGY_CLI_AUTO_COMPACT_OVERRIDE npx tsx script/test-acp-engine.ts usage-cache`
Expected: exit 0; report `PASS` with the bounded usage detail, or `NOT PERFORMED` with the exact blocker when `agy` is absent/not signed in. Record the verbatim outcome in the task report.

- [ ] **Step 5: Commit**

```bash
git add script/test-acp-engine.ts AGENTS.md
git commit -m "test(acp): bound live usage-cache frame assertions"
```


