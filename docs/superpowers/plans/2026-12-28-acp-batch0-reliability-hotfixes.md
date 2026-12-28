# ACP Batch 0 Reliability and UX Hotfixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver all seven Batch 0 reliability and UX fixes (`R1`, `R2`, `R15`, `R16`, `R17`, `R18`, `R19`) purely inside `opencode-antigravity-acp` with zero `opencode` fork changes.

**Architecture:** Unify persistent gemini-root resolution for named profiles (`R1`), add fork-postfix/toolPart host detection with unbounded interactive form waits and instant stock fallback (`R2`), bridge answered elicitation questions/answers onto the native `question` tool card (`R17`), encode non-image `inlineData` such as `application/pdf` as ACP `resource` embedded blobs (`R18`), advertise full real base context windows and retire `acp_auto_compact_override` so OpenCode's compaction config governs solely (`R19`), switch provider transport in `src/v2.ts` from `aisdk:file://...@ai-sdk/google` to `@opencode/ai/providers/google` + `session:http.request` short-circuiting (`R15`), and route all history divergence (`lcp < stored.length`) to clean `replayFresh` (`R16`).

**Tech Stack:** TypeScript (strict ESM, extensionless relative imports, 2-space indent, double quotes, no semicolons), Vitest 4, Zod 4, `@opencode/plugin` / `@opencode/ai`, `scripts/verify_pipeline.py`.

**Spec:** `docs/superpowers/specs/2026-12-28-acp-batch0-reliability-hotfixes-design.md` (PRD: `~/.config/opencode/docs/product/acp-fork-native-integration/PRD.md`, Covers: `R1, R2, R15, R16, R17, R18, R19`)

## Global Constraints

- Repository: `opencode-antigravity-acp` only; zero changes in `opencode` fork.
- Code style: strict TypeScript (no `as any`, `@ts-ignore`, `@ts-expect-error`), extensionless relative imports, named exports only, 2-space indent, double quotes, trailing commas, no semicolons.
- Never write hooks into the real user interactive `~/.gemini` when `acp_mcp_scope: "inherit"` on the builtin `default` profile unless `acp_gemini_dir` is explicitly configured.
- Stock OpenCode degradation: `supportsInteractiveAcpForms` must return `false` for stock `2.6.7`, `2.6.8`, `3.0.0`, and `2.6.7-fork.1` (without `toolPart`) and must not use naive semver `>= 2.6.7-fork.2`.
- Never fabricate `ask_question` answers on cancelled, errored, or headless elicitations.
- Keep `AcpConnection.forkSession` intact on the low-level protocol wrapper (`src/plugin/acp/connection.ts`).
- Full verification gate before handoff: `python3 scripts/verify_pipeline.py --no-cache` (`npm test`, `npm run typecheck`, `knip`, doc drift check) and `npm run build`.

## Review Focus

1. Non-builtin named profile with empty `profileHome` and `mcpScope: "inherit"` must fail closed (`DeidActivationError` / `undefined`) rather than resolving `"/.gemini"` or `".gemini"` in cwd.
2. Stock OpenCode version `2.6.8` (no `-fork.<N>` postfix, no `toolPart`) must classify as non-form-capable (`false`) and trigger instant numbered-text fallback instead of waiting or hanging.
3. Unbounded `ask_question` form waits on fork hosts must still settle and clean up cleanly when the event stream ends, `cancelAll(sessionID)` runs, or the plugin disposes (no dangling timers or leaked `pending` entries).
4. `ask_question` with `status: "completed"` arriving when no accepted form reply exists (cancelled/headless/error) must not attach stale answers from an earlier turn or fabricate empty answers.
5. Migrating `src/v2.ts` to `@opencode/ai/providers/google` + `session:http.request` must preserve all `x-opencode-*` headers, keep dummy `apiKey`/`baseURL` settings so no `GOOGLE_API_KEY` env is required, and pass `knip` cleanly with `@ai-sdk/google`.

---

### Task 1: Resolve Persistent Gemini Root for Non-Builtin Named Profiles (R1)

**Files:**
- Modify: `src/plugin/deid/provision.ts:44-59`
- Modify: `src/plugin/deid/activation.ts:36-70`
- Modify: `src/plugin/acp/host/subagent-reporter-provision.ts:19-26`
- Modify: `src/plugin/profiles/runtime-manager.ts:305-345`
- Modify: `src/plugin/doctor.ts:270-305`
- Test: `src/plugin/deid/provision.test.ts`, `src/plugin/deid/activation.test.ts`, `src/plugin/acp/host/subagent-reporter-provision.test.ts`, `src/plugin/profiles/runtime-manager.test.ts`, `src/plugin/doctor.test.ts`

**Interfaces:**
- Consumes: `managedGeminiDir()` from `src/plugin/config/schema`, `ProfileInfo` (`{ id, home, builtin }`) from `src/plugin/profiles/service`.
- Produces:
  - `resolveGeminiRoot(opts: { explicitGeminiDir: string; mcpScope: string; profileHome?: string; isBuiltin?: boolean }): string`
  - `resolveSubagentGeminiRoot(opts: { explicitGeminiDir: string; mcpScope: string; profileHome?: string; isBuiltin?: boolean }): string | undefined`
  - `createDeidActivation` accepts optional `isBuiltin?: boolean` (defaults to `true`).

- [ ] **Step 1: Write failing unit tests for named-profile `inherit` resolution and edge cases**

Add tests in:
- `src/plugin/deid/provision.test.ts`: `resolveGeminiRoot` returns `join(profileHome, ".gemini")` when `mcpScope: "inherit"`, `isBuiltin: false`, and `profileHome` is non-empty; throws `DeidActivationError` when `isBuiltin: true` (or omitted), when `profileHome` is empty/missing, or when `mcpScope: "isolated"`.
- `src/plugin/acp/host/subagent-reporter-provision.test.ts`: matching cases returning `join(profileHome, ".gemini")` vs `undefined`.
- `src/plugin/profiles/runtime-manager.test.ts`: creating a stack for a non-builtin named profile with a detected vault activates `deid` and provisions under `<profile.home>/.gemini` without throwing `deid activation failed`.
- `src/plugin/doctor.test.ts`: `collectDoctorReport` resolves `<profile.home>/.gemini` for named profiles in `loaded.config.profiles` without emitting `"has no persistent gemini root"` when `acp_mcp_scope: "managed"`.

- [ ] **Step 2: Run targeted tests to confirm failure**

Run: `npx vitest run src/plugin/deid/provision.test.ts src/plugin/acp/host/subagent-reporter-provision.test.ts src/plugin/profiles/runtime-manager.test.ts src/plugin/doctor.test.ts`
Expected: FAIL on the new named-profile `inherit` assertions.

- [ ] **Step 3: Implement unified named-profile root resolution**

- In `src/plugin/deid/provision.ts`, update `resolveGeminiRoot`:
  1. `explicitGeminiDir !== ""` -> return `explicitGeminiDir`
  2. `mcpScope === "managed"` -> return `managedGeminiDir()`
  3. `mcpScope === "inherit" && opts.isBuiltin === false && typeof opts.profileHome === "string" && opts.profileHome.length > 0` -> return `join(opts.profileHome, ".gemini")`
  4. Otherwise throw `DeidActivationError`.
- In `src/plugin/acp/host/subagent-reporter-provision.ts`, apply the identical rule returning `string | undefined`.
- Thread `isBuiltin: profile.builtin` and `profileHome: profile.home` in `src/plugin/profiles/runtime-manager.ts`, `src/plugin/deid/activation.ts`, and `src/plugin/doctor.ts` (for `doctor.ts`, compute effective `mcpScope = !explicitGeminiDir && !isBuiltin ? "inherit" : loaded.config.acp_mcp_scope` matching `ProfileRuntimeManager.createStack`, and resolve each named profile's `home` from `loaded.config.profiles[profileID]?.home`).

- [ ] **Step 4: Run targeted tests to confirm pass**

Run: `npx vitest run src/plugin/deid/provision.test.ts src/plugin/deid/activation.test.ts src/plugin/acp/host/subagent-reporter-provision.test.ts src/plugin/profiles/runtime-manager.test.ts src/plugin/doctor.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit Task 1**

```bash
git add src/plugin/deid/provision.ts src/plugin/deid/provision.test.ts src/plugin/deid/activation.ts src/plugin/deid/activation.test.ts src/plugin/acp/host/subagent-reporter-provision.ts src/plugin/acp/host/subagent-reporter-provision.test.ts src/plugin/profiles/runtime-manager.ts src/plugin/profiles/runtime-manager.test.ts src/plugin/doctor.ts src/plugin/doctor.test.ts
git commit -m "fix(acp): resolve persistent gemini root for non-builtin named profiles"
```

---

### Task 2: Host-Aware `ask_question` Form Lifetime Without Timeout on Fork (R2)

**Files:**
- Modify: `src/plugin/acp/host/opencode-form-gateway.ts`
- Modify: `src/v2.ts:240-335`
- Test: `src/plugin/acp/host/opencode-form-gateway.test.ts`, `src/v2.test.ts`

**Interfaces:**
- Consumes: `ctx.app?.version`, `detectToolPartAPI(ctx.session)`.
- Produces:
  - `supportsInteractiveAcpForms(input: { appVersion?: string; hasToolPartAPI: boolean }): boolean` exported from `src/plugin/acp/host/opencode-form-gateway.ts`.
  - `createOpencodeFormGateway` defaults `formWaitTimeoutMs` to `undefined` (no timeout); when `formWaitTimeoutMs` is `undefined`, `waitForFormSettlement` awaits `waitForFormEvent` directly with zero timer.

- [ ] **Step 1: Write failing unit tests for version detection and unbounded wait**

Add tests in `src/plugin/acp/host/opencode-form-gateway.test.ts` and `src/v2.test.ts`:
- `supportsInteractiveAcpForms` version matrix:
  - `true` for `hasToolPartAPI: true` regardless of version
  - `true` for `"2.6.7-fork.2"`, `"v2.6.7-fork.5"`, `"2.6.8-fork.1"`, `"3.0.0-fork.1"`
  - `false` for stock `"2.6.7"`, `"2.6.8"`, `"3.0.0"`, `"2.6.7-fork.1"`, `"2.6.6-fork.9"`, `""`, `undefined` (when `hasToolPartAPI: false`)
- Default `createOpencodeFormGateway` (no `formWaitTimeoutMs` option) does NOT time out when fake timers advance past 5 minutes (`vi.advanceTimersByTime(600_000)`), and still settles cleanly on `form.replied`, `form.cancelled`, stream end (`abandoned`), or `cancelAll`.
- When `formWaitTimeoutMs` is explicitly provided (tests), timeout behavior still fires cleanly.
- In `src/v2.ts`, when `supportsInteractiveAcpForms` is `false` (stock host `2.6.8` without `toolPart`), `formsAvailable` is `false` so elicitation immediately falls back to numbered text without creating a form.

- [ ] **Step 2: Run targeted tests to confirm failure**

Run: `npx vitest run src/plugin/acp/host/opencode-form-gateway.test.ts src/v2.test.ts`
Expected: FAIL on missing `supportsInteractiveAcpForms` and default 5-minute timeout.

- [ ] **Step 3: Implement `supportsInteractiveAcpForms` and remove default timeout**

- In `src/plugin/acp/host/opencode-form-gateway.ts`:
  - Export `supportsInteractiveAcpForms({ appVersion, hasToolPartAPI })` implementing the exact `-fork.<N>` regex `/^v?(\d+)\.(\d+)\.(\d+)-fork\.(\d+)$/` check (`(maj,min,pat) > (2,6,7)` with `forkN >= 1`, or `(2,6,7)` with `forkN >= 2`) OR `hasToolPartAPI`.
  - Change default `formWaitTimeoutMs` from `FORM_WAIT_TIMEOUT_MS` (300,000) to `undefined`.
  - In `waitForFormSettlement(events, formID, waitMs?: number)`, when `waitMs === undefined`, await `waitForFormEvent(events, formID)` without creating a timer; otherwise keep the `Promise.race` + `clearTimeout` cleanup.
- In `src/v2.ts`:
  - Compute `const appVersion = (ctx.app as { version?: string } | undefined)?.version`.
  - Set `const formsAvailable = formAPI !== undefined && supportsInteractiveAcpForms({ appVersion, hasToolPartAPI: toolPartAPI !== undefined })`.

- [ ] **Step 4: Run targeted tests to confirm pass**

Run: `npx vitest run src/plugin/acp/host/opencode-form-gateway.test.ts src/v2.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit Task 2**

```bash
git add src/plugin/acp/host/opencode-form-gateway.ts src/plugin/acp/host/opencode-form-gateway.test.ts src/v2.ts src/v2.test.ts
git commit -m "fix(acp): remove ask_question wait timeout on fork hosts and fail fast on stock"
```

---

### Task 3: Render Native `question` Card Output for Answered `ask_question` Calls (R17)

**Files:**
- Modify: `src/plugin/acp/tool-display.ts`
- Modify: `src/plugin/acp/host/opencode-form-gateway.ts`
- Modify: `src/plugin/acp/host/opencode-tool-part-gateway.ts`
- Modify: `src/v2.ts:165-315`
- Test: `src/plugin/acp/tool-display.test.ts`, `src/plugin/acp/host/opencode-form-gateway.test.ts`, `src/plugin/acp/host/opencode-tool-part-gateway.test.ts`

**Interfaces:**
- Consumes: `FormGateway` (`opencode-form-gateway.ts`), `AcpToolPartAPI` (`opencode-tool-part-gateway.ts`).
- Produces:
  - `AGY_TO_NATIVE["ask_question"] = { name: "question", inputFields: [field("questions", "Questions")] }` in `src/plugin/acp/tool-display.ts`.
  - `SettledQuestionAnswer = { questions: Array<{ question: string }>; answers: Array<Array<string>>; output: string }` recorded by `createOpencodeFormGateway` on accepted form replies and exposed via `peekPendingQuestions(openCodeSessionID)` / `consumeSettledAnswer(openCodeSessionID)`.
  - `createOpencodeToolPartGateway` optional `questionState?: { peekQuestions(sessionID: string): Array<{ question: string }> | undefined; consumeAnswer(sessionID: string): SettledQuestionAnswer | undefined }` attaching `input.questions`, `metadata: { answers }`, and formatted `output` on completed `question` parts.

- [ ] **Step 1: Write failing unit tests for `ask_question` mapping and answer display**

Add tests in:
- `src/plugin/acp/tool-display.test.ts`: `mapToolForDisplay("ask_question")` returns `{ name: "question", inputFields: [{ key: "questions", aliases: ["Questions"] }] }`.
- `src/plugin/acp/host/opencode-form-gateway.test.ts`: accepted single-select, multi-select, and free-text forms populate `consumeSettledAnswer(sessionID)` with `questions`, `answers` (`string[][]`), and readable `Q:/A:` `output`; cancelled, errored, or headless forms enqueue nothing; `cancelAll(sessionID)` clears pending question state.
- `src/plugin/acp/host/opencode-tool-part-gateway.test.ts`: completing an `ask_question` observation with empty `content` consumes the settled answer, passes `input: { questions }` on `start` (when missing in `rawInput`), and calls `complete({ sessionID, id, output, metadata: { answers } })`; when no settled answer exists (cancelled/error), `complete` passes `metadata: undefined` and never fabricates answers.

- [ ] **Step 2: Run targeted tests to confirm failure**

Run: `npx vitest run src/plugin/acp/tool-display.test.ts src/plugin/acp/host/opencode-form-gateway.test.ts src/plugin/acp/host/opencode-tool-part-gateway.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `ask_question` -> `question` mapping and answer state wiring**

- Add `questionSpec` and `ask_question: questionSpec` to `AGY_TO_NATIVE` in `src/plugin/acp/tool-display.ts`.
- In `src/plugin/acp/host/opencode-form-gateway.ts`:
  - Build `questions = fields.map((f) => ({ question: f.label }))` when creating the form and store pending questions per `openCodeSessionID`.
  - On `form.replied` (`action: "accept"`), derive `answers: string[][]` per field (preserving multi-select arrays and custom write-in text) and readable `output`, enqueue into a bounded per-session FIFO queue (`MAX_SETTLED_PER_SESSION = 16`), and expose `peekQuestions` / `consumeAnswer` on the returned gateway object.
  - Clear session entries in `cancelAll`.
- In `src/plugin/acp/host/opencode-tool-part-gateway.ts`:
  - Accept optional `questionState` option.
  - When `displayName === "question"`, supplement `input` with `{ questions }` from `questionState.peekQuestions(sessionID)` if `input.questions` is missing; on `status === COMPLETED_STATUS`, call `questionState.consumeAnswer(sessionID)` and pass `output: outputText(observation) ?? settled?.output` plus `metadata: settled ? { answers: settled.answers } : undefined`.
- Wire `acpFormGateway` before `toolPartGateway` in `src/v2.ts` and pass `questionState` into `createOpencodeToolPartGateway`.

- [ ] **Step 4: Run targeted tests to confirm pass**

Run: `npx vitest run src/plugin/acp/tool-display.test.ts src/plugin/acp/host/opencode-form-gateway.test.ts src/plugin/acp/host/opencode-tool-part-gateway.test.ts src/v2.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit Task 3**

```bash
git add src/plugin/acp/tool-display.ts src/plugin/acp/tool-display.test.ts src/plugin/acp/host/opencode-form-gateway.ts src/plugin/acp/host/opencode-form-gateway.test.ts src/plugin/acp/host/opencode-tool-part-gateway.ts src/plugin/acp/host/opencode-tool-part-gateway.test.ts src/v2.ts
git commit -m "fix(acp): display ask_question questions and answers on native question card"
```

---

### Task 4: Switch `antigravity-acp` Provider to `@opencode/ai/providers/google` + `http.request` (R15)

**Files:**
- Modify: `src/v2.ts:55-100,498-605`
- Modify: `package.json` (only if `knip` flags `@ai-sdk/google` unused in runtime deps; keep as devDependency if used by `synthesizer.test.ts`)
- Test: `src/v2.test.ts`, `src/release-invariants.test.ts`

**Interfaces:**
- Consumes: `ctx.provider.transform`, `ctx.session.hook("http.request", ..., { providerID: "antigravity-acp" })`, `activeFetch()` from `src/plugin/acp/active-router.ts`.
- Produces:
  - Provider `antigravity-acp` registered with `package: "@opencode/ai/providers/google"` and `settings: { apiKey: ACP_API_KEY, baseURL: ACP_DUMMY_BASE_URL }`.
  - `session:http.request` hook short-circuiting requests via `event.response = await activeFetch()(event.request)`.

- [ ] **Step 1: Write failing tests for native Google provider registration and `http.request` short-circuit**

Update/add tests in `src/v2.test.ts` (and check `src/release-invariants.test.ts`):
- Provider `antigravity-acp` and its models register `package: "@opencode/ai/providers/google"` (NOT `aisdk:...`) and `settings: { apiKey: "antigravity-acp-oauth", baseURL: "https://antigravity-acp.invalid/v1beta" }`.
- `ctx.session.hook("http.request", ..., { providerID: "antigravity-acp" })` is registered and sets `event.response` to the `Response` returned by `activeFetch()(event.request)`, preserving headers and streaming body.
- `ctx.aisdk.hook` is no longer called by `AntigravityV2Plugin`.

- [ ] **Step 2: Run targeted tests to confirm failure**

Run: `npx vitest run src/v2.test.ts src/release-invariants.test.ts`
Expected: FAIL.

- [ ] **Step 3: Migrate `src/v2.ts` to `@opencode/ai/providers/google` + `http.request`**

- Remove `createGoogleGenerativeAI` import, `createRequire`/`pathToFileURL`, and `SDK_PACKAGE` resolution in `src/v2.ts`.
- Set `const GOOGLE_PACKAGE = "@opencode/ai/providers/google"`.
- In `ctx.provider.transform`, configure `settings: { apiKey: ACP_API_KEY, baseURL: ACP_DUMMY_BASE_URL }` on the `antigravity-acp` provider info (and keep `package: GOOGLE_PACKAGE` on provider & models).
- Replace `ctx.aisdk.hook("sdk", ...)` with `ctx.session.hook("http.request", async (event) => { event.response = await activeFetch()(event.request) }, { providerID: ACP_PROVIDER_ID })`.
- Check `knip` and adjust `@ai-sdk/google` in `package.json` only if needed.

- [ ] **Step 4: Run targeted tests and `knip` to confirm pass**

Run: `npx vitest run src/v2.test.ts src/release-invariants.test.ts src/plugin/acp/synthesizer.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit Task 4**

```bash
git add src/v2.ts src/v2.test.ts src/release-invariants.test.ts
git commit -m "fix(acp): route antigravity-acp via native google provider and http.request"
```

---

### Task 5: Replace `forkAndContinue` with Clean `replayFresh` on Revert/Divergence (R16)

**Files:**
- Modify: `src/plugin/acp/session-map.ts:297-361`
- Modify: `src/plugin/acp/runtime.ts:893-956,1235-1260`
- Test: `src/plugin/acp/session-map.test.ts`, `src/plugin/acp/runtime.test.ts`, `src/plugin/acp/transport.test.ts`

**Interfaces:**
- Consumes: `boundedPrefixBlocks`, `geminiPartsToAcpBlocks`, `AcpRuntime.establishFreshSession`.
- Produces:
  - `TurnPlan` union narrowed to `"delta" | "replayFresh" | "freshCompaction"` (no `"forkAndContinue"`).
  - `planTurn` returns `replayFresh` for every divergence where `lcp < stored.length` or `contents.length <= lcp`.

- [ ] **Step 1: Write/update failing tests asserting revert-then-reprompt uses `replayFresh` (`session/new`)**

Update/add tests in:
- `src/plugin/acp/session-map.test.ts`: diverging mid-history (`[u1, a1, u2_new]` after `[u1, a1, u2, a2]`) returns `{ kind: "replayFresh", prefixBlocks, promptBlocks }` containing only `[u1, a1]` in `prefixBlocks` and `u2_new` in `promptBlocks` (no `u2`/`a2`).
- `src/plugin/acp/runtime.test.ts`: revert-then-reprompt opens a fresh `session/new` (`forkSession` called 0 times), replays only surviving prefix, sends `u2_new`, and keeps the mapping unchanged if the prompt fails.
- `src/plugin/acp/transport.test.ts`: update any test expecting `session/fork` on history divergence to assert `session/new` + bounded prefix replay instead.

- [ ] **Step 2: Run targeted tests to confirm failure**

Run: `npx vitest run src/plugin/acp/session-map.test.ts src/plugin/acp/runtime.test.ts src/plugin/acp/transport.test.ts`
Expected: FAIL on the updated revert-divergence assertions.

- [ ] **Step 3: Remove `forkAndContinue` from `session-map.ts` and `runtime.ts`**

- In `src/plugin/acp/session-map.ts`: remove `{ kind: "forkAndContinue"; ... }` from `TurnPlan` and route all `lcp < stored.length` / `contents.length <= lcp` cases to the `replayFresh` return branch.
- In `src/plugin/acp/runtime.ts`: remove the `if (plan.kind === "forkAndContinue")` branch in `establishAndDispatch` and update the `commitTurn` comment accordingly. Keep `AcpConnection.forkSession` untouched in `src/plugin/acp/connection.ts`.

- [ ] **Step 4: Run targeted tests to confirm pass**

Run: `npx vitest run src/plugin/acp/session-map.test.ts src/plugin/acp/runtime.test.ts src/plugin/acp/transport.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit Task 5**

```bash
git add src/plugin/acp/session-map.ts src/plugin/acp/session-map.test.ts src/plugin/acp/runtime.ts src/plugin/acp/runtime.test.ts src/plugin/acp/transport.test.ts
git commit -m "fix(acp): use clean replayFresh instead of session/fork on revert divergence"
```

---

### Task 6: Encode Non-Image `inlineData` (PDF) as ACP `resource` Embedded Blobs (R18)

**Files:**
- Modify: `src/plugin/acp/types.ts`
- Modify: `src/plugin/acp/session-map.ts`
- Modify: `src/plugin/acp/turn-usage.ts`
- Test: `src/plugin/acp/session-map.test.ts`, `src/plugin/acp/turn-usage.test.ts`

**Interfaces:**
- Produces:
  - `AcpContentBlock` extended with `{ type: "resource"; resource: { uri: string; mimeType: string; blob: string } }`.
  - `geminiPartsToAcpBlocks` maps `image/*` `inlineData` to `{ type: "image" }` and non-image `inlineData` (such as `application/pdf`) to `{ type: "resource", resource: { uri, mimeType, blob } }`.

- [ ] **Step 1: Write failing tests for PDF `resource` encoding, prefix budget, and token estimation**

Add tests in `src/plugin/acp/session-map.test.ts` and `src/plugin/acp/turn-usage.test.ts`:
- `geminiPartsToAcpBlocks([{ inlineData: { mimeType: "application/pdf", data: "JVBERi0=" } }])` produces `{ type: "resource", resource: { uri: expect.stringMatching(/^attachment:\/\//), mimeType: "application/pdf", blob: "JVBERi0=" } }`.
- `image/png` continues producing `{ type: "image", mimeType: "image/png", data }`.
- `boundedPrefixBlocks` and `estimatePromptTokens` account for `resource.blob` sizes without crashing or ignoring them.

- [ ] **Step 2: Run targeted tests to confirm failure**

Run: `npx vitest run src/plugin/acp/session-map.test.ts src/plugin/acp/turn-usage.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `resource` block encoding in `types.ts`, `session-map.ts`, and `turn-usage.ts`**

- Add the `resource` union variant to `AcpContentBlock` in `src/plugin/acp/types.ts`.
- Add helper `inlineDataToAcpBlock(inlineData, index)` in `src/plugin/acp/session-map.ts` returning `type: "image"` for `mimeType.startsWith("image/")` and `type: "resource"` otherwise; update `boundedPrefixBlocks` and `estimatePromptTokens` (`src/plugin/acp/turn-usage.ts`) to measure `block.resource.blob` size.

- [ ] **Step 4: Run targeted tests to confirm pass**

Run: `npx vitest run src/plugin/acp/session-map.test.ts src/plugin/acp/turn-usage.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit Task 6**

```bash
git add src/plugin/acp/types.ts src/plugin/acp/session-map.ts src/plugin/acp/session-map.test.ts src/plugin/acp/turn-usage.ts src/plugin/acp/turn-usage.test.ts
git commit -m "fix(acp): encode non-image inlineData attachments as ACP resource blobs"
```

---

### Task 7: Advertise Full Real Context Windows and Retire `acp_auto_compact_override` (R19)

**Files:**
- Modify: `src/plugin/acp/model-windows.ts`, `src/plugin/acp/model-limits.ts`
- Modify: `src/plugin/config/registry.ts`, `src/plugin/config/schema.ts` (and regenerate `assets/antigravity.schema.json` + `docs/SETTINGS.md` if generated)
- Modify: `src/plugin/profiles/runtime-manager.ts`, `src/plugin/settings-service.ts`, `src/plugin/doctor.ts`, `src/plugin/startup.ts`, `src/v2.ts`
- Delete: `src/plugin/compaction/override.ts`, `src/plugin/compaction/override.test.ts`, `src/plugin/compaction/alignment.ts`, `src/plugin/compaction/alignment.test.ts` (keep `src/plugin/compaction/soft-errors.ts` and `soft-errors.test.ts`)
- Modify: `script/test-acp-integration.mjs`, `script/test-agy-only-e2e.ts`
- Test: `src/plugin/acp/model-windows.test.ts`, `src/plugin/acp/model-limits.test.ts`, `src/plugin/config/registry.test.ts`, `src/plugin/config/schema.test.ts`, `src/plugin/profiles/runtime-manager.test.ts`, `src/plugin/settings-service.test.ts`, `src/plugin/doctor.test.ts`, `src/v2.test.ts`

**Interfaces:**
- Produces:
  - `acpModelLimits(acpModelId: string): AcpModelLimits` returning full `{ context: base.context, output: base.output }` with no `CompactionPlan` parameter.
  - `acp_auto_compact_override` classified as a legacy/obsolete key in config v2; `AGY_CLI_AUTO_COMPACT_OVERRIDE` stripped from `spawnEnv` and never injected.

- [ ] **Step 1: Write/update failing tests for full advertised windows and retired override key**

Update/add tests asserting:
- `acpModelLimits("gemini-4-neon-high")` returns `{ context: 1_048_576, output: 262_144 }` (full window, no 85% shrinkage).
- `ProfileRuntimeManager` never injects `AGY_CLI_AUTO_COMPACT_OVERRIDE` and strips any inherited host `AGY_CLI_AUTO_COMPACT_OVERRIDE`.
- Loading an `antigravity.json` containing `"acp_auto_compact_override": "85%"` succeeds cleanly with a `legacy-key` diagnostic and drops it on explicit save/migrate.
- `v2.ts` advertises `limit.context === 1_048_576` for 1M models.

- [ ] **Step 2: Run targeted tests to confirm failure**

Run: `npx vitest run src/plugin/acp/model-windows.test.ts src/plugin/acp/model-limits.test.ts src/plugin/config/registry.test.ts src/plugin/profiles/runtime-manager.test.ts src/plugin/settings-service.test.ts src/plugin/doctor.test.ts src/v2.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement full base window advertisement and retire `acp_auto_compact_override`**

- Update `acpModelLimits` (`model-windows.ts` / `model-limits.ts`) to return full `base.context` and `base.output`.
- Move `acp_auto_compact_override` from active v2 registry keys into the legacy key set in `src/plugin/config/registry.ts` (and regenerate schema/settings docs if scripted).
- Remove override/alignment plumbing from `runtime-manager.ts` (keeping `delete spawnEnv.AGY_CLI_AUTO_COMPACT_OVERRIDE`), `v2.ts`, `startup.ts`, `doctor.ts`, and `settings-service.ts`; remove dead `src/plugin/compaction/{override,alignment}.{ts,test.ts}` and update `script/test-acp-integration.mjs` + `script/test-agy-only-e2e.ts`.

- [ ] **Step 4: Run targeted tests and `knip` to confirm pass**

Run: `npx vitest run src/plugin/acp/model-windows.test.ts src/plugin/acp/model-limits.test.ts src/plugin/config/registry.test.ts src/plugin/config/schema.test.ts src/plugin/profiles/runtime-manager.test.ts src/plugin/settings-service.test.ts src/plugin/doctor.test.ts src/v2.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit Task 7**

```bash
git add -A
git commit -m "feat(acp): advertise full model context windows and retire acp_auto_compact_override"
```

---

### Task 8: Documentation Sync, Two-Axis Review, and Full Verification

**Files:**
- Modify: `docs/ARCHITECTURE.md`
- Modify: `docs/COMPATIBILITY.md`
- Modify: `AGENTS.md`

- [ ] **Step 1: Update governing documentation**

Update `docs/ARCHITECTURE.md`, `docs/COMPATIBILITY.md`, and `AGENTS.md` to accurately reflect:
- Named-profile persistent gemini root resolution (`R1`).
- Host-aware no-timeout `ask_question` forms on fork builds (`-fork.<N>` / `toolPart`) and instant fallback on stock hosts (`R2`).
- Native `question` card rendering with captured questions/answers for `ask_question` (`R17`).
- Native `@opencode/ai/providers/google` + `session:http.request` transport wiring enabling end-to-end live `context used` on fork builds (`R15`).
- Clean `replayFresh` replacing `forkAndContinue` on revert/history divergence (`R16`).

- [ ] **Step 2: Run full verification pipeline and build**

Run: `python3 scripts/verify_pipeline.py --no-cache && npm run build`
Expected: PASS (`npm test`, `npm run typecheck`, `knip`, doc drift check, build).

- [ ] **Step 3: Run two-axis code review**

Review full branch diff (`main...HEAD`) against `CODING_STANDARDS.md` (Standards axis) and `docs/superpowers/specs/2026-12-28-acp-batch0-reliability-hotfixes-design.md` (Spec axis), resolve any blocking findings, and re-run `python3 scripts/verify_pipeline.py --no-cache && npm run build`.

- [ ] **Step 4: Commit documentation updates**

```bash
git add docs/ARCHITECTURE.md docs/COMPATIBILITY.md AGENTS.md
git commit -m "docs(acp): update architecture and compatibility docs for batch 0 fixes"
```

- [ ] **Step 5: Record owner-driven live acceptance status**

Note live checks (`R1`, `R2`, `R15`, `R16`, `R17` against `opencode v2.6.7-fork.5`) as `NOT PERFORMED` until executed interactively by the owner, with exact commands and observable criteria from Spec 0 Section 5.
