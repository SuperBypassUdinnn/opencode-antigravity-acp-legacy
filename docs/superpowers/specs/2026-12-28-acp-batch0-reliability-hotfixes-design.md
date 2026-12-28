# ACP Batch 0 Reliability and UX Hotfixes Design

- **Date:** 2026-12-28
- **Status:** approved
- **Repository:** `opencode-antigravity-acp` (zero changes required in `opencode` fork)
- **PRD:** `~/.config/opencode/docs/product/acp-fork-native-integration/PRD.md`
- **Covers:** R1, R2, R15, R16, R17, R18, R19

## 1. Context and Goals

Batch 0 of the `acp-fork-native-integration` PRD resolves seven daily-use
reliability and UX regressions on `opencode-antigravity-acp` without requiring
any new commits or releases on the personal `opencode` fork (`v2.6.7-fork.5`
already ships all required host surfaces):

1. **R1 (Named-profile persistent gemini root):** Non-builtin named profiles
   currently fail `deid` activation (`mcp scope "inherit" cannot guarantee a
   persistent gemini root in phase 1`) and skip `subagent-reporter`
   provisioning because `ProfileRuntimeManager` forces `mcpScope = "inherit"`
   for non-builtin profiles while `resolveGeminiRoot` and
   `resolveSubagentGeminiRoot` reject `"inherit"` indiscriminately.
2. **R2 (Host-aware `ask_question` form wait):** Interactive `ask_question`
   forms still time out after 5 minutes even on fork builds that render
   locationless plugin forms reliably, kicking users into numbered-text
   fallback while thinking. On stock OpenCode hosts without form-event
   rendering, creating a form should instead fall back immediately to numbered
   text rather than waiting 5 minutes.
3. **R15 (Live mid-turn `context used` end to end):** Although PR #5 in the
   fork added `StreamEvent.usage` -> `session.step.usage` -> `LiveUsage` to
   OpenCode's native Gemini parser (`packages/ai/src/protocols/gemini.ts`) and
   PR #66 emitted progressive `usageMetadata` frames from `SseSynthesizer`,
   `src/v2.ts` still registers `antigravity-acp` via
   `aisdk:file://...@ai-sdk/google`. `@ai-sdk/google` buffers `usageMetadata`
   until stream `finish`, so TUI `context used` stays frozen until turn end.
4. **R16 (Clean revert-branch replay):** On OpenCode history divergence /
   revert-then-reprompt (`lcp < stored.length` with new user text),
   `AcpSessionMap.planTurn` selects `forkAndContinue` (`session/fork`).
   Because ACP `session/fork` takes no truncation index, it forks the old
   session's tip and leaks reverted turns into the new `agy` session.
5. **R17 (Answered `ask_question` display):** Completed `ask_question` tool
   calls currently render as generic `ask_question` with `input: {}` and
   `output: (no output)` because `ask_question` is unmapped in `AGY_TO_NATIVE`
   and `agy` sends empty `content` on `tool_call_update` (`status: completed`)
   after receiving the `elicitation/create` reply.
6. **R18 (PDF attachment encoding as ACP `resource` blob):** `geminiPartsToAcpBlocks`
   currently encodes every `part.inlineData` as `{ type: "image" }`, which causes
   `agy` to reject `application/pdf` with `-32602: Invalid prompt: image:
   unsupported mimeType "application/pdf"`. Live spike on `/usr/bin/agy`
   (2026-12-28) confirmed `promptCapabilities.embeddedContext: true` and verified
   that `{ type: "resource", resource: { uri, mimeType: "application/pdf", blob } }`
   is ingested natively by `agy` without tool calls.
7. **R19 (Full real context window & retire `acp_auto_compact_override`):**
   `deriveCompactionPlan` currently shrinks advertised `limit.context` by
   `acp_auto_compact_override` (default `85%`, advertising `891,289` instead of
   `1,048,576` on 1M models), distorting TUI context percentages (`621K = 70%`
   instead of `59%`) and double-applying margins on top of OpenCode's own
   `compaction.buffer`. Compaction should follow OpenCode's configuration alone
   with no `AGY_CLI_AUTO_COMPACT_OVERRIDE` sent to `agy`.

## 2. Approach

**Selected approach (Plugin-Only Unified Batch 0):** deliver all four fixes
inside `opencode-antigravity-acp`, switching the provider registration in
`src/v2.ts` from `aisdk:file://...@ai-sdk/google` to OpenCode's built-in
`@opencode/ai/providers/google` with `ctx.session.hook("http.request")`
short-circuiting (`event.response = await activeFetch()(event.request)`).

**Rejected alternative (Hybrid Fork + Plugin):** keeping `aisdk:@ai-sdk/google`
and adding a new `ctx.session.stepUsage.report` host API in the fork would
increase `fork-sync` rebase surface and require a new fork PR and release just
to duplicate `StreamEvent.usage`, which is already live in `v2.6.7-fork.5`.

## 3. Detailed Design

### 3.1 R1: Persistent Gemini Root for Named Profiles

Unify persistent gemini-root resolution so `deid`, `subagent-reporter`, and
`doctor` enforce one single source of truth:

- Extend `resolveGeminiRoot` (`src/plugin/deid/provision.ts`) and
  `resolveSubagentGeminiRoot` (`src/plugin/acp/host/subagent-reporter-provision.ts`)
  to accept `{ explicitGeminiDir: string; mcpScope: string; profileHome?: string; isBuiltin?: boolean }`
  (with `isBuiltin` defaulting to `true` so callers that omit it stay
  conservative). Extract a shared pure helper or delegate one to the other.
- Resolution precedence:
  1. Non-empty `explicitGeminiDir` -> return `explicitGeminiDir`.
  2. `mcpScope === "managed"` -> return `managedGeminiDir()`.
  3. `mcpScope === "inherit"` and `isBuiltin === false` and non-empty
     `profileHome` -> return `join(profileHome, ".gemini")` (persistent root
     owned by the isolated profile home).
  4. Otherwise (`isolated`, or `inherit` on the builtin `default` profile) ->
     `resolveGeminiRoot` throws `DeidActivationError` (preserving the invariant
     that the plugin never writes hooks into the user's real interactive
     `~/.gemini` unless `acp_gemini_dir` is explicitly configured), and
     `resolveSubagentGeminiRoot` returns `undefined`.
- Wire `profileHome: profile.home` and `isBuiltin: profile.builtin` at every
  caller:
  - `ProfileRuntimeManager.createStack` (`src/plugin/profiles/runtime-manager.ts`)
    into both `resolveSubagentGeminiRoot` and `createDeidActivation`.
  - `createDeidActivation` (`src/plugin/deid/activation.ts`) into
    `resolveGeminiRoot`.
  - `collectDoctorReport` (`src/plugin/doctor.ts`) so `/antigravity` Doctor
    probes and reports `deid` status and hook heartbeats accurately for named
    profiles as well as `default`.

### 3.2 R2: Host-Aware `ask_question` Form Lifetime

Add a pure host-capability predicate `supportsInteractiveAcpForms` in
`src/plugin/acp/host/opencode-form-gateway.ts` (re-exported for `v2.ts` and
tests):

```ts
export function supportsInteractiveAcpForms(input: {
  appVersion?: string
  hasToolPartAPI: boolean
}): boolean
```

- Returns `true` when:
  1. `input.hasToolPartAPI === true` (host exposes `ctx.session.toolPart`,
     shipped in `v2.6.7-fork.3` and any future compatible fork), **OR**
  2. `input.appVersion` matches `/^v?(\d+)\.(\d+)\.(\d+)-fork\.(\d+)$/` with
     either `(major, minor, patch) > (2, 6, 7)` and `forkN >= 1` (covering
     future `fork-sync` rebases such as `2.6.8-fork.1`), or
     `(major, minor, patch) === (2, 6, 7)` and `forkN >= 2` (PR #2 landed in
     `2.6.7-fork.2`).
- Returns `false` for stock OpenCode builds without `-fork.<N>` and without
  `toolPart` (including `2.6.7`, `2.6.8`, `3.0.0`, avoiding false positives
  from naive semver comparisons like `2.6.8 >= 2.6.7-fork.2`), and for
  `2.6.7-fork.1` or missing/unparseable versions without `toolPart`.
- Gateway and transport behavior:
  - When `supportsInteractiveAcpForms(...)` is `false` (stock host): pass
    `formsAvailable: false` (or have the gateway fail fast before calling
    `form.create`), so `agy` immediately receives an elicitation error and
    falls back to its numbered text question with zero 5-minute hang.
  - When `supportsInteractiveAcpForms(...)` is `true` (capable fork host):
    default `formWaitTimeoutMs` in `createOpencodeFormGateway` to `undefined`
    (no timeout). The form waits indefinitely until `form.replied`,
    `form.cancelled` (including `opencode run`'s `HEADLESS_RUN_CANCEL_MARKER`),
    event-stream close, `cancelAll` on session delete/archive, or runtime
    `dispose()`. Keep optional `formWaitTimeoutMs?: number` injectable for
    unit tests.

### 3.3 R15: Native `@opencode/ai/providers/google` + `http.request` Short-Circuit

Replace the `@ai-sdk/google` AISDK path in `src/v2.ts` with OpenCode's native
Gemini provider path:

- Set `GOOGLE_PACKAGE = "@opencode/ai/providers/google"` (replacing
  `` `aisdk:${SDK_PACKAGE}` `` and removing the `import.meta.resolve("@ai-sdk/google")`
  bootstrap in `src/v2.ts`).
- Supply dummy provider settings `{ apiKey: ACP_API_KEY, baseURL: ACP_DUMMY_BASE_URL }`
  on the registered `antigravity-acp` `Provider.Info` so `ModelResolver`
  constructs `@opencode/ai/providers/google` without requiring any user
  `GOOGLE_API_KEY` environment variable or OpenCode credential record.
- Replace `ctx.aisdk.hook("sdk", ...)` with:

```ts
registrations.push(
  await ctx.session.hook(
    "http.request",
    async (event) => {
      event.response = await activeFetch()(event.request)
    },
    { providerID: ACP_PROVIDER_ID },
  ),
)
```

- Request/response compatibility verified against OpenCode core (`v2.6.7-fork.5`):
  - `packages/core/src/session/model-request.ts` (`http` wrapper) triggers
    `session:http.request` after `model.request` headers (`x-opencode-session-id`,
    `x-opencode-acp-kind`, `x-opencode-model-variant`, `x-opencode-agent`,
    `x-opencode-client`) are attached, and short-circuits network I/O when
    `event.response` is populated.
  - `packages/ai/src/protocols/gemini.ts` sends standard
    `/models/<modelId>:streamGenerateContent?alt=sse` (or `:generateContent`)
    requests with `{ contents, systemInstruction, generationConfig: { thinkingConfig } }`,
    matching `AcpTransport.fetch` verbatim, and parses `SseSynthesizer`'s
    progressive `usageMetadata`-only frames into `StreamEvent.usage` ->
    `SessionEvent.Step.Usage` -> `LiveUsage` -> TUI live `context used`.
  - `% cached` remains hidden mid-turn (`runningWithoutCache` in TUI) because
    `agy`'s `usage_update` carries occupancy only, and reconciles to exact
    cache percentages on `session.step.ended`.
  - Interaction with the OpenCode `deid` plugin: `deid`'s `http.request`
    pseudonymization is idempotent and `deid`'s `http.response` only restores
    vault identity tokens (keeping detected ephemeral secrets masked).
  - Keep `@ai-sdk/google` in `devDependencies` (or `dependencies` if needed by
    existing tests/knip; verify with `knip` during implementation).

### 3.4 R16: Clean `replayFresh` on All History Divergence / Revert

Simplify `AcpSessionMap.planTurn` (`src/plugin/acp/session-map.ts`) so
reverted messages never leak into a new `agy` session via `session/fork`:

- `planTurn(key, contents)` returns:
  1. `freshCompaction` when `contents[0]` is a new/changed compaction
     checkpoint.
  2. `delta` when no mapping exists yet (`sentCount: 0`) or when
     `lcp === stored.length && contents.length > stored.length`.
  3. `replayFresh` for **every** remaining case (`lcp < stored.length` or
     `contents.length <= lcp`), establishing a fresh `agy` session via
     `session/new`, replaying `boundedPrefixBlocks(contents.slice(0, -1))`
     (including serialized historical tool calls/results from PR #66), and
     delivering `contents.at(-1)` as the current prompt.
- Remove the `forkAndContinue` union variant from `TurnPlan` and the
  `plan.kind === "forkAndContinue"` branch from `AcpRuntime.establishAndDispatch`
  (`src/plugin/acp/runtime.ts`).
- Keep `AcpConnection.forkSession` on the low-level protocol wrapper
  (`src/plugin/acp/connection.ts`) so protocol tests and future explicit fork
  use cases remain intact.
- Preserve commit-only-on-success semantics: `replayFresh` commits only the
  delivered prefix before `conn.prompt`, and `commitTurn` commits the full
  contents only after `conn.prompt` settles successfully.

### 3.5 R17: Native `question` Card Display for Answered `ask_question` Calls

Surface the questions and user answers captured during `elicitation/create`
onto the completed display-only tool part so OpenCode's native `Question` TUI
renderer (`packages/tui/src/routes/session/index.tsx:4105`) renders `# Questions`
with each question and answer instead of `output: (no output)`:

- Add `ask_question` to `AGY_TO_NATIVE` (`src/plugin/acp/tool-display.ts`)
  mapping to `{ name: "question", inputFields: [field("questions", "Questions")] }`.
- When `createOpencodeFormGateway` (`src/plugin/acp/host/opencode-form-gateway.ts`)
  settles a form with `action: "accept"`, record a per-session settled summary
  (bounded FIFO queue keyed by `openCodeSessionID`, cleared on `cancelAll` and
  `dispose`):
  - `questions`: `Array<{ question: string }>` derived from the form fields'
    labels/descriptions (matching `parseQuestions` in TUI).
  - `answers`: `Array<Array<string>>` matching the field order (single-select
    and free-text as `[value]`, multi-select as `string[]`, matching
    `parseQuestionAnswers` in TUI).
  - `output`: human-readable plain-text fallback (`Q: ...\nA: ...` per
    question) for non-TUI clients or log inspection.
- Expose a narrow read/consume callback from the form gateway into
  `createOpencodeToolPartGateway` (`src/plugin/acp/host/opencode-tool-part-gateway.ts`):
  - When completing a `question` (`ask_question`) observation that carries no
    text output from `agy`, consume the oldest settled question record for
    `openCodeSessionID`, ensure `toolPart.start` carries `input: { questions }`
    when `rawInput` omitted `questions` (note: if `start` already ran with
    empty input, check whether `toolPart.complete` alone supplies
    `metadata.answers` while `start` receives `input.questions` from `rawInput`
    or pending form state — specifically, record `questions` when
    `form.create` runs so `start` can populate `input.questions` immediately
    even before reply!), and call
    `toolPart.complete({ sessionID, id, output, metadata: { answers } })`.
  - On cancelled/errored/headless elicitations (no accepted answer record),
    keep existing failure/completion behavior without fabricating answers.

### 3.6 R18: Encode Non-Image `inlineData` (PDF) as ACP `resource` Embedded Blob

- Extend `AcpContentBlock` (`src/plugin/acp/types.ts`) with:
  ```ts
  | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } }
  ```
- Update `geminiPartsToAcpBlocks` and `boundedPrefixBlocks` (`src/plugin/acp/session-map.ts`):
  - When `inlineData.mimeType.startsWith("image/")`, keep `{ type: "image", data, mimeType }`.
  - Otherwise (including `application/pdf`), emit
    `{ type: "resource", resource: { uri: "attachment://inline-<n>", mimeType, blob: data } }`.
  - Apply the same rule to nested `functionResponse.parts[].inlineData` and
    account for `resource.blob` byte length in `boundedPrefixBlocks` and
    `estimatePromptTokens` (`src/plugin/acp/turn-usage.ts`).

### 3.7 R19: Advertise Full Real Context Windows and Retire `acp_auto_compact_override`

- Advertise each model's full base context window directly to OpenCode:
  - Simplify `acpModelLimits(acpModelId)` (`src/plugin/acp/model-windows.ts` /
    `model-limits.ts`) to return `{ context: base.context, output: base.output }`
    directly from `ACP_BASE_WINDOWS` / `ACP_FALLBACK_WINDOW` (e.g., `1,048,576`
    for `gemini-4-neon`, `gemini-4-hydrogen`, and `gemini-helium`), with no
    85% shrinkage.
- Never send `AGY_CLI_AUTO_COMPACT_OVERRIDE` to `agy`:
  - `ProfileRuntimeManager.createStack` (`src/plugin/profiles/runtime-manager.ts`)
    continues stripping any stale host `AGY_CLI_AUTO_COMPACT_OVERRIDE` from
    `spawnEnv` and never injects one. Remove `autoCompactOverride`,
    `setCompactionOverride`, and compaction-override stack recreation.
- Retire `acp_auto_compact_override` in config v2:
  - Move `acp_auto_compact_override` out of active v2 keys in
    `src/plugin/config/registry.ts` / `schema.ts` and into the legacy/obsolete
    key list so existing `antigravity.json` files containing it keep loading
    without errors (reported as a legacy key by Doctor and dropped on explicit
    v2 save/migrate).
  - Remove the dead `src/plugin/compaction/override.ts`, `alignment.ts`, and
    their tests while keeping `src/plugin/compaction/soft-errors.ts` intact,
    and update `src/plugin/settings-service.ts`, `src/plugin/doctor.ts`,
    `src/plugin/startup.ts`, `src/v2.ts`, generated schema/settings docs, and
    harness expectations (`script/test-acp-integration.mjs`,
    `script/test-agy-only-e2e.ts`).

### 3.8 Documentation Updates

Update together in the same change (per `docs/contracts/doc-contracts.json`):

- `docs/ARCHITECTURE.md`: document named-profile `inherit` gemini root,
  host-aware no-timeout `ask_question` forms + stock fallback, native
  `question` card mapping for `ask_question`, ACP `resource` blob encoding for
  non-image attachments (PDF), full base context windows with retired
  `acp_auto_compact_override` (never sending `AGY_CLI_AUTO_COMPACT_OVERRIDE`),
  native `@opencode/ai/providers/google` + `http.request` transport wiring, and
  `replayFresh` replacing `forkAndContinue` on history divergence/revert.
- `docs/COMPATIBILITY.md` and `AGENTS.md`: update references to `ctx.aisdk.hook`
  and the 5-minute form timeout where applicable.

## 4. Error Handling and Edge Cases

- **Named profile with missing/empty `profileHome`:** falls through to
  `DeidActivationError` / `undefined` (fail-closed, never writes to `/.gemini`
  or real `~/.gemini`).
- **Stream abort or session delete while `ask_question` waits indefinitely:**
  `cancelAll(openCodeSessionID)` and `dispose()` cancel all pending forms and
  abort the event-stream subscription so no waiter or form leaks.
- **Stock OpenCode host on `R15`:** `@opencode/ai/providers/google` and
  `session:http.request` exist in stock OpenCode v2.6.7, so turns continue to
  work identically; progressive `usageMetadata`-only frames are ignored
  harmlessly by stock hosts that lack PR #5.
- **Failed `replayFresh` prompt after revert:** the prefix commit covers only
  what was delivered; the current user message is never marked delivered on
  failure so retry re-sends it cleanly.

## 5. Verification Plan

1. **Unit & contract tests (`vitest`):**
   - `R1`: `src/plugin/deid/provision.test.ts`,
     `src/plugin/deid/activation.test.ts`,
     `src/plugin/acp/host/subagent-reporter-provision.test.ts`,
     `src/plugin/profiles/runtime-manager.test.ts`, `src/plugin/doctor.test.ts`.
   - `R2`: `src/plugin/acp/host/opencode-form-gateway.test.ts` and `src/v2.test.ts`
     covering version matrix (`2.6.7-fork.2`, `2.6.7-fork.5`, `2.6.8-fork.1`,
     `2.6.7`, `2.6.8`, `3.0.0`, `2.6.7-fork.1`, missing version, with and
     without `toolPart`), infinite wait until reply/cancel/dispose, and instant
     stock fallback.
   - `R15`: `src/v2.test.ts` and `src/release-invariants.test.ts` verifying
     `@opencode/ai/providers/google` registration, dummy `apiKey`/`baseURL`
     settings, `http.request` short-circuit calling `activeFetch()`, and header
     forwarding.
   - `R16`: `src/plugin/acp/session-map.test.ts`, `src/plugin/acp/runtime.test.ts`,
     and `src/plugin/acp/transport.test.ts` verifying revert-then-reprompt
     selects `replayFresh` (`session/new`, zero `forkSession` calls) and omits
     reverted messages.
   - `R17`: `src/plugin/acp/tool-display.test.ts`,
     `src/plugin/acp/host/opencode-form-gateway.test.ts`, and
     `src/plugin/acp/host/opencode-tool-part-gateway.test.ts` verifying
     `ask_question` maps to `question` with `input.questions`,
     `metadata.answers`, and formatted text `output`, and never fabricates
     answers on cancel/error.
   - `R18`: `src/plugin/acp/session-map.test.ts` and
     `src/plugin/acp/turn-usage.test.ts` verifying `application/pdf`
     `inlineData` encodes as `{ type: "resource", resource: { uri, mimeType, blob } }`,
     `image/*` stays `{ type: "image" }`, and prefix budget + token estimation
     handle `resource` blocks cleanly.
   - `R19`: `src/plugin/acp/model-windows.test.ts`,
     `src/plugin/acp/model-limits.test.ts`, `src/plugin/config/registry.test.ts`,
     `src/plugin/config/schema.test.ts`, `src/plugin/profiles/runtime-manager.test.ts`,
     `src/plugin/settings-service.test.ts`, `src/plugin/doctor.test.ts`, and
     `src/v2.test.ts` verifying full `1,048,576` advertised window, zero
     `AGY_CLI_AUTO_COMPACT_OVERRIDE` in `spawnEnv`, and graceful legacy-key
     handling when `acp_auto_compact_override` appears in existing
     `antigravity.json`.
2. **Full verification pipeline:**
   `python3 scripts/verify_pipeline.py --no-cache` (`npm test`,
   `npm run typecheck`, `knip`, doc drift check) + `npm run build`.
3. **Owner-driven live acceptance (against `opencode v2.6.7-fork.5`):**
   - `R1`: run a turn on a named profile with `deid` vault present -> succeeds
     without `deid activation failed`.
   - `R2` & `R17`: leave an `ask_question` form open > 5 minutes on the fork
     TUI -> stays active, accepts the reply, and renders the native
     `# Questions` card showing each question and answer.
   - `R15`: run a multi-tool `agy` turn -> observe `context used` updating
     mid-turn in TUI before the turn completes.
   - `R16`: revert a turn in OpenCode and send a different follow-up -> verify
     `acp-server` log starts a fresh `session/new` without the reverted context.
