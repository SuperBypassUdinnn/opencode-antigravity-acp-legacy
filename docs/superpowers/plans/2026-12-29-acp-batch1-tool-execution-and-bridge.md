# ACP Batch 1 Generic Tool Execution, Bridge v2, Hybrid Subagents, and Dynamic MCP Reload Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver Batch 1 (`R3`–`R8`, plus `call_mcp_tool` display mapping and `ask_question` UX polish) so `agy` sessions natively execute allowlisted OpenCode tools and `subagent`/SDD workflows through `ctx.session.tool.execute` with dynamic MCP reload and safe stock-OpenCode degradation.

**Architecture:** Part 1 adds a Location-scoped `SessionToolExecution` service and `ctx.session.tool.{execute,definitions}` surface to the personal `opencode` fork (`R3`), publishing executed tool parts with `displayOnly: true` onto the active step. Part 2 upgrades `opencode-antigravity-acp` with one in-process loopback `LocalToolBridgeServer`, upgrades `aggregator.js` to a thin stdio proxy, adds preset/wildcard/denylist allowlist matching, single-gate ACP-hop permission auto-allow, `call_mcp_tool` display mapping and duplicate suppression, dynamic hybrid `buildAgyOverlay`, live MCP catalog/reload handling, and `ask_question` short-tab plus `esc`-cancel polish.

**Tech Stack:** TypeScript (strict, `verbatimModuleSyntax`), Effect 3 (`opencode` fork), Bun (`bun test`, `bun run check`), Node.js `node:http` / `node:crypto`, Vitest 3 (`opencode-antigravity-acp`), Zod v4.

**Spec:** `docs/superpowers/specs/2026-12-29-acp-batch1-tool-execution-and-bridge-design.md`

## Global Constraints

- **Repo separation and sequencing:** Execute Part 1 (`opencode` fork, branch `session-tool-execute` off `origin/dev`) first; merge/install fork build (`v2.6.7-fork.6+`) before Part 2 live verification. Part 2 executes in `opencode-antigravity-acp` on branch `feat/acp-batch1-tool-bridge` off `main`.
- **Fork rebase discipline:** Keep `opencode` edits modular (new-file service plus thin insertions). Never edit upstream workflow files, never touch `packages/desktop` or `packages/cli-rs`, and never run `bun test` from the monorepo root (run inside `packages/core` or `packages/plugin`, wrapped with `test-gate` or `bun test` per memory caps).
- **Code style (`opencode-antigravity-acp`):** 2-space indent, double quotes, trailing commas, no semicolons, extensionless relative imports, named exports only, `import type`, never `as any` / `@ts-ignore` / `@ts-expect-error`.
- **Code style (`opencode` fork):** `.js` relative ESM imports, no star/aliased imports, prefer `const` and early returns, bind Effect services to named variables before calling methods.
- **Live build hazard:** Never run `npm run build` in `opencode-antigravity-acp` during an active `agy` model turn (triggers live plugin reload and aborts the turn); let the user build manually when ready.
- **Security & ToS invariants:** Preserve I1–I6 from `2026-12-25-acp-tool-exposure-boundary-design.md`: `acp_tool_expose` default `false`, empty allowlist exposes nothing, hard denylist non-overridable, auxiliary sessions always tool-free (`mcpServers: []`, permission cancel, `POST /tools/call` rejects `isAux`), loopback-only `127.0.0.1:0` with 256-bit bearer token checked via `timingSafeEqual`, zero token/argument/payload logging.
- **Pre-commit doc drift gate (`opencode-antigravity-acp`):** `scripts/doc_drift_check.py --check` requires commits modifying `src/**` (non-test files) to also update their contract-mapped doc (for example `docs/ARCHITECTURE.md` or `docs/SETTINGS.md`). Update the relevant doc bullet in each `src/**` task commit (or group final doc updates accordingly) so every commit passes the pre-commit hook cleanly.
- **No uninstructed git pushes or PRs:** Commit locally per task on the feature branch; do not push or open/merge PRs without explicit user command.

## Review Focus

1. **Out-of-step `ctx.session.tool.execute` calls:** Calling `execute` when no model step is active (or after step settlement) must reject with `SessionToolExecution.NoActiveStep`, never hang or mutate a settled message (pinned in Task 1 and Task 2).
2. **Bridge auth, unknown session, auxiliary, and denylist rejection:** `POST /tools/call` with missing/wrong bearer token, unknown `conversation_id`, auxiliary `conversation_id`, or denylisted tool (`read`, `shell`, `execute`) must fail closed (`401`/`403`) without invoking `ctx.session.tool.execute` (pinned in Task 4 and Task 5).
3. **Pre-bridge vs post-bridge failure display:** A bridged `opencode-tools` call already published by `ctx.session.tool.execute` must suppress the duplicate `call_mcp_tool` card (even on failure), whereas a pre-bridge failure (proxy crash/rejection before reaching `LocalToolBridgeServer`) must still emit `toolPart.fail` (pinned in Task 7).
4. **Interactive `esc` vs headless `ask_question` cancel:** Interactive dismissal (`result.action === "cancel"`) must reply `{ action: "cancel" }` AND emit `session/cancel` to stop the `agy` turn, while headless auto-cancel (`HEADLESS_RUN_CANCEL_MARKER`) must return `{ action: "error" }` with zero `session/cancel` so `agy` falls back to numbered text (pinned in Task 8).
5. **Mid-session `mcp-profiles` toggle while session is loaded:** `createOpencodeMcpCatalog` must observe `ctx.mcp.reload()` via one persistent transform observer and read `entry.name` + `entry.status.status === "disabled"` + `config.disabled === true`, and `AcpRuntime` must reload/replay on `mcpSignature` drift during `delta` turns without restarting OpenCode (pinned in Task 10).

---

## Part 1: Fork `opencode` (`R3`: `ctx.session.tool`)

Working repository: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode`
Branch: `git checkout -b session-tool-execute origin/dev`

### Task 1: Core `SessionToolExecution` service, `Tool.definitions()`, and active-step execution

**Files:**
- Create: `packages/core/src/session/tool-execution.ts`
- Modify: `packages/core/src/tool.ts`
- Modify: `packages/core/src/session/runner/publish-stream-event.ts`
- Modify: `packages/core/src/session/runner/step.ts`
- Modify: `packages/core/src/session/runner/llm.ts`
- Modify: `packages/core/src/instance.ts`
- Modify: `packages/core/src/plugin/internal.ts`
- Test: `packages/core/test/session-tool-execution.test.ts`

**Interfaces:**
- Produces in `packages/core/src/session/tool-execution.ts`:
  - `export * as SessionToolExecution from "./tool-execution.js"`
  - `export class NoActiveStep extends Schema.TaggedError<NoActiveStep>()("SessionToolExecution.NoActiveStep", {}) {}`
  - `export interface ExecuteInput { readonly tool: string; readonly input: unknown; readonly callID?: string }`
  - `export type ExecuteResult = { readonly status: "completed"; readonly callID: string; readonly content: ReadonlyArray<Tool.Content>; readonly output?: unknown; readonly metadata?: Tool.Metadata } | { readonly status: "error"; readonly callID: string; readonly error: { readonly message: string; readonly type?: string }; readonly metadata?: Tool.Metadata }`
  - `export interface Registration { readonly assistantMessageID: SessionMessage.ID; readonly execute: (input: ExecuteInput) => Effect.Effect<ExecuteResult> }`
  - `export interface Interface { readonly register: (sessionID: Session.ID, entry: Registration) => Effect.Effect<void, never, Scope.Scope>; readonly active: (sessionID: Session.ID) => Effect.Effect<Registration, NoActiveStep> }`
  - `export class Service extends Context.Service<Service, Interface>()("@opencode/Session/ToolExecution") {}`
  - `export const node = makeLocationNode({ service: Service, layer, deps: [] })`
- Produces in `packages/core/src/tool.ts`:
  - `Tool.Interface.definitions: () => Effect.Effect<ReadonlyArray<{ readonly id: string; readonly name: string; readonly namespace?: string; readonly description: string; readonly inputSchema: Readonly<Record<string, unknown>> }>>`
- Produces in `packages/core/src/session/runner/publish-stream-event.ts`:
  - `publisher.displayTool.completeContent(event: { readonly id: string; readonly content: ReadonlyArray<Tool.Content>; readonly metadata?: Tool.Metadata | undefined }): Effect.Effect<boolean>`

- [ ] **Step 1: Create fork branch and write failing tests in `packages/core/test/session-tool-execution.test.ts`**

Create branch `session-tool-execute` from `origin/dev`. Mirror `packages/core/test/session-tool-parts.test.ts` to cover:
- `active(sessionID)` fails with `SessionToolExecution.NoActiveStep` when no step is registered and after step scope closes.
- Executing a registered direct tool during an active step runs `tool.execute.before`, executes the tool with real `ToolContext` (`sessionID`, `agent`, `messageID`, `id`, `progress`), runs `tool.execute.after`, publishes `SessionEvent.Tool.Input.Started` (`displayOnly: true`), `Tool.Called` (`executed: false`), `Tool.Progress`, and `Tool.Success` (`executed: false`), returns `{ status: "completed", callID, content, output, metadata }`, and leaves `recorded.needsContinuation === false`.
- Executing a Code Mode namespaced tool (e.g. `namespace: "worktree"`, `name: "worktree_status"`, effective id `worktree_worktree_status`) resolves and executes cleanly.
- A tool returning `Tool.Error` (or permission denial) publishes `SessionEvent.Tool.Failed` and resolves to `{ status: "error", callID, error: { message, type }, metadata }` without crashing the step.
- Interrupting the step cancels an in-flight bridged tool via its `cancel` handle.
- `Tool.Service.definitions()` returns compiled JSON Schema (`inputSchema`) plus `id`, `name`, `namespace`, and `description` for both Effect-Schema and JSON-Schema tools.

- [ ] **Step 2: Run targeted test to verify it fails**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/core && test-gate -- bun test test/session-tool-execution.test.ts`
Expected: FAIL (missing `session/tool-execution.js` and `definitions`).

- [ ] **Step 3: Implement `SessionToolExecution`, `Tool.definitions()`, `displayTool.completeContent`, and `SessionStep.attempt` wiring**

- Create `packages/core/src/session/tool-execution.ts` mirroring `tool-parts.ts` with `Effect.acquireRelease` registration.
- In `packages/core/src/tool.ts`, add `definitions()` reading `state.get().tools` and `state.get().definitions` (returning `{ id, name: tool.name, ...(tool.options?.namespace ? { namespace: tool.options.namespace } : {}), description: def.description ?? tool.description ?? "", inputSchema: def.parameters as Record<string, unknown> }`).
- In `packages/core/src/session/runner/publish-stream-event.ts`, add `displayCompleteContent` publishing `SessionEvent.Tool.Success` with the full non-empty `content` array and `executed: false` while clearing `LiveToolMetadata`.
- In `packages/core/src/session/runner/step.ts`, yield `SessionToolExecution.Service`, maintain an active external-call cancel set stopped by `stopTools`, and register `toolExecution.register(input.sessionID, { assistantMessageID: input.assistantMessageID, execute })` implementing Spec Section 3.2 (last-step guard, `displayTool.start`, `executeTool` with `progress` and `cancel`, `toolOutput.truncate`, `displayTool.completeContent` / `failTool`).
- Wire `SessionToolExecution.node` into `packages/core/src/instance.ts`, `packages/core/src/plugin/internal.ts`, and `packages/core/src/session/runner/llm.ts`.

- [ ] **Step 4: Run targeted tests to verify they pass**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/core && test-gate -- bun test test/session-tool-execution.test.ts test/session-tool-parts.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit Task 1**

```bash
cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode
git add packages/core/src/session/tool-execution.ts packages/core/src/tool.ts packages/core/src/session/runner/publish-stream-event.ts packages/core/src/session/runner/step.ts packages/core/src/session/runner/llm.ts packages/core/src/instance.ts packages/core/src/plugin/internal.ts packages/core/test/session-tool-execution.test.ts
git commit -m "feat(core): add active-step SessionToolExecution service and tool definitions"
```

### Task 2: Expose `ctx.session.tool.{execute,definitions}` in plugin host and verify fork

**Files:**
- Modify: `packages/plugin/src/effect/session.ts`
- Modify: `packages/plugin/src/promise/session.ts`
- Modify: `packages/plugin/src/promise/adapter.ts`
- Modify: `packages/core/src/plugin/host.ts`
- Test: `packages/core/test/plugin/tool-execution-host.test.ts`

**Interfaces:**
- Consumes: `SessionToolExecution.Service`, `SessionToolExecution.node`, `Tool.Interface.definitions` from Task 1.
- Produces in `@opencode/plugin` (`effect` and `promise`):
  - `SessionDomain.tool: SessionToolApi`
  - `SessionToolApi.execute(input: { sessionID: string; tool: string; input: unknown; callID?: string }): Promise<SessionToolExecuteResult>`
  - `SessionToolApi.definitions(): Promise<ReadonlyArray<SessionToolDefinition>>`

- [ ] **Step 1: Write failing host plugin test in `packages/core/test/plugin/tool-execution-host.test.ts`**

Mirror `packages/core/test/plugin/tool-part-host.test.ts` to verify:
- A Promise plugin calling `ctx.session.tool.definitions()` receives compiled JSON schemas including `id`, `name`, `namespace`, `description`, `inputSchema`.
- Calling `ctx.session.tool.execute({ sessionID, tool, input })` during an active step routes to the session's owning Location, runs hooks/permissions, publishes the `displayOnly: true` part, and resolves to `{ status: "completed", callID, content, output, metadata }`.
- Tool/permission failure resolves to `{ status: "error", callID, error: { message, type } }`.
- Calling `ctx.session.tool.execute` outside an active step or with an unknown `sessionID` rejects the Promise (`NoActiveStep` / `SessionNotFound`).

- [ ] **Step 2: Run test to verify it fails**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/core && test-gate -- bun test test/plugin/tool-execution-host.test.ts`
Expected: FAIL (`ctx.session.tool` is undefined).

- [ ] **Step 3: Wire `SessionToolApi` in `packages/plugin` and `packages/core/src/plugin/host.ts`**

- Add `SessionToolDefinition`, `SessionToolExecuteInput`, `SessionToolExecuteResult`, `SessionToolApi`, and `readonly tool: SessionToolApi` to `SessionDomain` in both `packages/plugin/src/effect/session.ts` and `packages/plugin/src/promise/session.ts`.
- In `packages/core/src/plugin/host.ts`, yield `SessionToolExecution.Service`, add `sessionToolExecution(sessionID, use)` mirroring `sessionToolParts`, add `SessionToolExecution.node` to host deps, and wire `session.tool: { execute, definitions }`.
- In `packages/plugin/src/promise/adapter.ts`, adapt `session.tool.execute` (allowing `NoActiveStep`/session errors to reject while tool errors already resolve as `{ status: "error" }`) and `session.tool.definitions`.

- [ ] **Step 4: Run fork tests and full `bun run check`**

Run:
```bash
cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode/packages/core && test-gate -- bun test test/plugin/tool-execution-host.test.ts test/plugin/tool-part-host.test.ts test/session-tool-execution.test.ts
cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode && lowprio -- bun run check
```
Expected: All tests PASS and `bun run check` exits 0 with zero type/lint errors.

- [ ] **Step 5: Commit Task 2 (Part 1 complete)**

```bash
cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode
git add packages/plugin/src/effect/session.ts packages/plugin/src/promise/session.ts packages/plugin/src/promise/adapter.ts packages/core/src/plugin/host.ts packages/core/test/plugin/tool-execution-host.test.ts
git commit -m "feat(plugin): expose ctx.session.tool execute and definitions API"
```

---

## Part 2: `opencode-antigravity-acp` (`R4`–`R8` + Display & Question Polish)

Working repository: `/home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp`
Branch: `feat/acp-batch1-tool-bridge` (already created from `main`)

### Task 3: V1 allowlist matcher, presets (`preset:coding`, `preset:gui`, `preset:v1`), and hard denylist

**Files:**
- Create: `src/plugin/expose/allowlist.ts`
- Test: `src/plugin/expose/allowlist.test.ts`
- Modify: `src/plugin/config/registry.ts`
- Modify: `assets/antigravity.schema.json`

**Interfaces:**
- Produces in `src/plugin/expose/allowlist.ts`:
  - `export const HARD_DENYLIST: ReadonlySet<string>` (`read`, `write`, `edit`, `patch`, `shell`, `grep`, `glob`, `question`, `todowrite`, `execute`, `file_diff`, `cancel`)
  - `export const ALLOWLIST_PRESETS: Readonly<Record<string, readonly string[]>>` (`preset:coding`, `preset:gui`, `preset:v1`)
  - `export interface ExposeToolDescriptor { readonly id: string; readonly name: string; readonly namespace?: string }`
  - `export function expandAllowlistTokens(tokens: readonly string[]): string[]`
  - `export function isHardDenylisted(tool: Pick<ExposeToolDescriptor, "id" | "name">): boolean`
  - `export function isToolAllowlisted(tool: ExposeToolDescriptor, tokens: readonly string[]): boolean`
  - `export function filterExposedTools<T extends ExposeToolDescriptor>(tools: readonly T[], tokens: readonly string[]): T[]`

- [ ] **Step 1: Write failing unit tests in `src/plugin/expose/allowlist.test.ts`**

Cover:
- Empty allowlist returns `[]` (I3).
- `preset:coding` matches `subagent`, `worktree:*` (`namespace: "worktree"`), `session-files:*`, `skill`, `mcp-profiles:*`, `lsp`, `effort_set`, `automation:*`, and omits `desktop:*`/`screenshot:*`/`operator:*`.
- `preset:gui` matches `desktop:*`, `screenshot:*`, `operator:*` only.
- `preset:v1` matches the union of `preset:coding` and `preset:gui`.
- Explicit namespace wildcard `worktree:*` matches every tool with `namespace: "worktree"` and ignores unrelated prefixes.
- Exact match works on `tool.id` and unambiguous `tool.name` (plus local capability `gamepad-list`).
- Hard denylist (`read`, `write`, `edit`, `patch`, `shell`, `grep`, `glob`, `question`, `todowrite`, `execute`, `file_diff`, `cancel`) always blocks even when explicitly listed or matched by wildcard/preset.
- Uninstalled allowlisted tools (e.g. `lsp`) produce no errors and are omitted silently.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp && test-gate -- npx vitest run src/plugin/expose/allowlist.test.ts`
Expected: FAIL (`allowlist` module not found).

- [ ] **Step 3: Implement `src/plugin/expose/allowlist.ts` and update `registry.ts` + `assets/antigravity.schema.json`**

- Implement `HARD_DENYLIST`, `ALLOWLIST_PRESETS`, `expandAllowlistTokens`, `isHardDenylisted`, `isToolAllowlisted`, and `filterExposedTools`.
- Update `acp_tool_expose` and `acp_tool_expose_allowlist` descriptions in `src/plugin/config/registry.ts` and `assets/antigravity.schema.json` to document exact names, `<namespace>:*` wildcards, `preset:coding`, `preset:gui`, `preset:v1`, and the non-overridable built-in denylist.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp && test-gate -- npx vitest run src/plugin/expose/allowlist.test.ts src/plugin/config/`
Expected: PASS.

- [ ] **Step 5: Commit Task 3**

```bash
cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp
git add src/plugin/expose/allowlist.ts src/plugin/expose/allowlist.test.ts src/plugin/config/registry.ts assets/antigravity.schema.json
git commit -m "feat(expose): add V1 allowlist matcher, presets, and hard denylist"
```

### Task 4: `LocalToolBridgeServer`, `detectSessionToolAPI`, and cross-profile `resolveSessionContext`

**Files:**
- Create: `src/plugin/expose/host-server.ts`
- Test: `src/plugin/expose/host-server.test.ts`
- Modify: `src/plugin/acp/runtime.ts`
- Modify: `src/plugin/profiles/runtime-manager.ts`

**Interfaces:**
- Consumes: `filterExposedTools`, `isToolAllowlisted`, `isHardDenylisted` from Task 3; `CAPABILITIES` from `src/plugin/expose/capabilities/gamepad-list.ts`.
- Produces in `src/plugin/expose/host-server.ts`:
  - `export interface SessionToolDefinition { readonly id: string; readonly name: string; readonly namespace?: string; readonly description: string; readonly inputSchema: Readonly<Record<string, unknown>> }`
  - `export interface SessionToolAPI { execute: (input: { sessionID: string; tool: string; input: unknown; callID?: string }) => Promise<SessionToolExecuteResult>; definitions: () => Promise<ReadonlyArray<SessionToolDefinition>> }`
  - `export function detectSessionToolAPI(session: unknown): SessionToolAPI | undefined`
  - `export interface BridgedCallTracker { markActive(sessionID: string, toolName: string): void; consumeHandled(sessionID: string, toolName: string): boolean }`
  - `export function createBridgedCallTracker(): BridgedCallTracker`
  - `export function startLocalToolBridgeServer(opts: { sessionTool: SessionToolAPI; allowlist: readonly string[]; resolveSessionContext: (conversationId: string) => { openCodeSessionID: string; isAux: boolean } | undefined; listAgents?: () => Promise<ReadonlyArray<{ id: string; mode?: string; hidden?: boolean; description?: string }>>; bridgedCalls?: BridgedCallTracker; onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void }): Promise<{ url: string; token: string; close: () => Promise<void> }>`
- Produces in `src/plugin/acp/runtime.ts` & `src/plugin/profiles/runtime-manager.ts`:
  - `AcpRuntime.resolveSessionContext(agySessionId: string): { openCodeSessionID: string; isAux: boolean } | undefined`
  - `ProfileRuntimeManager.resolveSessionContext(agySessionId: string): { openCodeSessionID: string; isAux: boolean } | undefined`

- [ ] **Step 1: Write failing tests in `src/plugin/expose/host-server.test.ts`**

Cover:
- `detectSessionToolAPI` returns `undefined` on stock `ctx.session` lacking `tool.execute`/`tool.definitions`, and returns the adapter when both functions exist.
- `GET /tools/list` rejects missing/wrong bearer token with `401`.
- `GET /tools/list` filters `sessionTool.definitions()` via `allowlist`, appends `Available subagents:` lines from `listAgents()` onto `subagent` description (excluding `primary` and `hidden` agents), omits denylisted tools, and includes `gamepad-list` when explicitly allowlisted.
- `POST /tools/call` rejects missing/wrong token (`401`), missing/unknown `conversation_id` (`403`), auxiliary `isAux: true` (`403`), and non-allowlisted or denylisted tools (`403`), all without calling `sessionTool.execute`.
- `POST /tools/call` for an allowlisted tool resolves `openCodeSessionID`, calls `bridgedCalls.markActive`, invokes `sessionTool.execute({ sessionID, tool, input })`, and maps completed text/content or `{ status: "error" }` to MCP `{ content, isError }`.
- `POST /tools/call` for explicit `gamepad-list` executes the local capability adapter.
- `close()` cleanly shuts down the `127.0.0.1` listener.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp && test-gate -- npx vitest run src/plugin/expose/host-server.test.ts`
Expected: FAIL (`host-server` not found).

- [ ] **Step 3: Implement `host-server.ts` and `resolveSessionContext` on `AcpRuntime` + `ProfileRuntimeManager`**

- In `src/plugin/acp/runtime.ts`, track auxiliary agy session IDs in a `Set<string>` (`auxAgySessionIds`, populated on auxiliary establishment and cleared on reset/dispose) and expose `resolveSessionContext(agySessionId)`.
- In `src/plugin/profiles/runtime-manager.ts`, expose `resolveSessionContext(agySessionId)` iterating live profile stacks and returning the first match.
- Implement `src/plugin/expose/host-server.ts` using `node:http` (`127.0.0.1:0`), `node:crypto` (`randomBytes(32).toString("hex")` and `timingSafeEqual` on equal-length buffers), bounded JSON body cap (e.g. 2 MiB), `createBridgedCallTracker` (capped at 64 entries/session), and zero payload/token logging.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp && test-gate -- npx vitest run src/plugin/expose/host-server.test.ts src/plugin/profiles/runtime-manager.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit Task 4**

```bash
cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp
git add src/plugin/expose/host-server.ts src/plugin/expose/host-server.test.ts src/plugin/acp/runtime.ts src/plugin/profiles/runtime-manager.ts
git commit -m "feat(expose): add loopback LocalToolBridgeServer and cross-profile session lookup"
```

### Task 5: Upgrade `aggregator.ts` to thin stdio proxy, update `bridge.ts`, and expand invariants

**Files:**
- Modify: `src/plugin/expose/aggregator.ts`
- Modify: `src/plugin/expose/aggregator.test.ts`
- Modify: `src/plugin/expose/bridge.ts`
- Modify: `src/plugin/expose/bridge.test.ts`
- Modify: `src/plugin/expose/invariants.test.ts`

**Interfaces:**
- Consumes: `expandAllowlistTokens`, `HARD_DENYLIST` from Task 3; `LocalToolBridgeServer` HTTP contract (`GET /tools/list`, `POST /tools/call`) from Task 4.
- Produces in `src/plugin/expose/bridge.ts`:
  - `export function buildBridgeEntry(opts: { allowlist: string[]; bridgeUrl?: string; bridgeToken?: string }): AcpMcpServer | null`
- Produces in `src/plugin/expose/aggregator.ts`:
  - `createAggregator({ allowlist, bridgeUrl?, bridgeToken?, fetchImpl?, onDiagnostic? })`

- [ ] **Step 1: Add failing tests to `aggregator.test.ts`, `bridge.test.ts`, and `invariants.test.ts`**

Cover:
- `buildBridgeEntry`: when `bridgeUrl` and `bridgeToken` are provided with non-empty allowlist (including `preset:v1` or `subagent`), returns `opencode-tools` descriptor with `ACP_TOOL_BRIDGE_URL`, `ACP_TOOL_BRIDGE_TOKEN`, and `ACP_TOOL_EXPOSE_ALLOWLIST`; when `bridgeUrl`/`bridgeToken` are absent (stock host) and allowlist contains only OpenCode tools (`preset:v1`, `subagent`), returns `null` (fail-closed, I6); when `gamepad-list` is explicitly present on stock host, still builds standalone descriptor.
- `aggregator.ts` proxy mode: `tools/list` calls `GET <bridgeUrl>/tools/list` with `Authorization: Bearer <token>`; `tools/call` forwards `{ name, arguments, meta: params._meta }` to `POST <bridgeUrl>/tools/call` and returns MCP `result`; HTTP/network failure returns structured `isError: true` MCP result without crashing stdio loop; `server/discover` returns JSON-RPC `-32601`.
- `invariants.test.ts`: asserts I1–I6 hold with `preset:v1` (empty allowlist -> `null`, denylisted tools never exposed, stock host without `bridgeUrl` exposes zero OpenCode tools, auxiliary sessions never receive `opencode-tools`).

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp && test-gate -- npx vitest run src/plugin/expose/`
Expected: FAIL.

- [ ] **Step 3: Implement proxy forwarding in `aggregator.ts` and bridge wiring in `bridge.ts`**

- Update `aggregator.ts` to read `ACP_TOOL_BRIDGE_URL` and `ACP_TOOL_BRIDGE_TOKEN` in `runAggregator()`, forward `tools/list` and `tools/call` (with `params._meta`) over `fetch` when configured, and fall back to local `CAPABILITIES` only when bridge env vars are absent.
- Update `bridge.ts` so `buildBridgeEntry` accepts `{ allowlist, bridgeUrl?, bridgeToken? }`, injects bridge env vars when both URL and token are non-empty and expanded allowlist has non-denylisted entries, and falls back to local-only normalization when bridge URL/token are absent (I6).

- [ ] **Step 4: Run all expose tests**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp && test-gate -- npx vitest run src/plugin/expose/`
Expected: PASS.

- [ ] **Step 5: Commit Task 5**

```bash
cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp
git add src/plugin/expose/aggregator.ts src/plugin/expose/aggregator.test.ts src/plugin/expose/bridge.ts src/plugin/expose/bridge.test.ts src/plugin/expose/invariants.test.ts
git commit -m "feat(expose): upgrade opencode-tools aggregator to loopback HTTP proxy"
```

### Task 6: ACP-hop single-gate permission auto-allow for `opencode-tools/*`

**Files:**
- Modify: `src/plugin/acp/runtime.ts`
- Modify: `src/plugin/acp/runtime.test.ts`

**Interfaces:**
- Consumes: `isHardDenylisted`, `expandAllowlistTokens` from Task 3; `toolExposure` options on `AcpRuntimeOptions` (`{ enabled: boolean; allowlist: string[]; bridgeUrl?: string; bridgeToken?: string; isToolPermitted?: (toolName: string) => boolean }`).

- [ ] **Step 1: Add failing tests in `src/plugin/acp/runtime.test.ts`**

Cover:
- Primary session + bridge active + `call_mcp_tool` with `ServerName: "opencode-tools"` and permitted `ToolName: "subagent"` -> auto-answers `allow_once` without calling `permission.request`.
- Same call on a non-bridge MCP server (`ServerName: "codegraph"`) -> still calls `permission.request`.
- Same call on `opencode-tools` when `ToolName` is not permitted or in hard denylist (`"shell"`) -> does NOT auto-allow (routes to `permission.request` / fails closed).
- Same call on an auxiliary session -> always cancels (never auto-allows).
- Same call when bridge is inactive (stock host) -> does NOT auto-allow.
- Target-binding mutation during a pending permission still fails closed (`cancelled`).

- [ ] **Step 2: Run test to verify it fails**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp && test-gate -- npx vitest run src/plugin/acp/runtime.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement single-gate ACP-hop auto-allow in `src/plugin/acp/runtime.ts`**

In `handleServerRequest` (`session/request_permission`), check the five conditions from Spec Section 4.3 (`!isAux`, `toolExposure?.enabled`, `bridgeUrl && bridgeToken`, `toolName === "call_mcp_tool"` with `args.ServerName === "opencode-tools"`, and `isToolPermitted(toolName)` / not hard-denylisted). When all five hold, pick `selectPermissionOption(request.options, "allow_once")` and reply immediately without invoking `this.permission.request`.

- [ ] **Step 4: Run `runtime.test.ts` to verify pass**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp && test-gate -- npx vitest run src/plugin/acp/runtime.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit Task 6**

```bash
cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp
git add src/plugin/acp/runtime.ts src/plugin/acp/runtime.test.ts
git commit -m "feat(acp): auto-allow primary allowlisted opencode-tools hop for single permission gate"
```

### Task 7: `call_mcp_tool` native display mapping and duplicate card suppression

**Files:**
- Modify: `src/plugin/acp/tool-display.ts`
- Modify: `src/plugin/acp/tool-display.test.ts`
- Modify: `src/plugin/acp/host/opencode-tool-part-gateway.ts`
- Modify: `src/plugin/acp/host/opencode-tool-part-gateway.test.ts`

**Interfaces:**
- Consumes: `BridgedCallTracker` from Task 4.
- Produces in `src/plugin/acp/tool-display.ts`:
  - `AGY_TO_NATIVE.call_mcp_tool` mapping `ServerName` -> `server`, `ToolName` -> `tool`, `Arguments` -> `arguments` (bounded safely for display).
- Produces in `src/plugin/acp/host/opencode-tool-part-gateway.ts`:
  - Optional `bridgedTools?: { enabled: boolean; tracker?: BridgedCallTracker }` on `createOpencodeToolPartGateway`.

- [ ] **Step 1: Add failing tests in `tool-display.test.ts` and `opencode-tool-part-gateway.test.ts`**

Cover:
- `mapToolForDisplay("call_mcp_tool")` maps to `{ name: "call_mcp_tool", inputFields: [server, tool, arguments] }` and `redactInput` preserves `server`, `tool`, and `arguments` (so non-bridged calls like `codegraph` / `codegraph_explore` do not collapse to `{}`).
- In `opencode-tool-part-gateway`:
  - Non-bridged `call_mcp_tool` (`ServerName: "codegraph"`) calls `toolPart.start`/`complete` with `{ server: "codegraph", tool: "codegraph_explore", arguments: ... }`.
  - Bridged `call_mcp_tool` (`ServerName: "opencode-tools"`) with `bridgedTools.enabled === true`: `in_progress` and `completed` suppress `toolPart.start`/`complete` and resolve `true` (no narration fallback).
  - Bridged `call_mcp_tool` (`ServerName: "opencode-tools"`) with `status: "failed"`:
    - When `tracker.consumeHandled(sessionID, toolName)` returns `true` (already published by `ctx.session.tool.execute`): suppresses duplicate `toolPart.fail` and resolves `true`.
    - When `tracker.consumeHandled` returns `false` (pre-bridge crash/rejection): calls `toolPart.fail` so the error is surfaced.
  - `read_file` on `<gemini-dir>/antigravity-cli/mcp/opencode-tools/subagent.json` still renders as a normal `read` part.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp && test-gate -- npx vitest run src/plugin/acp/tool-display.test.ts src/plugin/acp/host/opencode-tool-part-gateway.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `call_mcp_tool` display spec and duplicate suppression**

- Add `call_mcp_tool` spec in `src/plugin/acp/tool-display.ts` (`server`, `tool`, `arguments`), bounding serialized `arguments` cleanly if oversized.
- Add `bridgedTools` handling in `src/plugin/acp/host/opencode-tool-part-gateway.ts` before `toolPart.start`/`complete`/`fail` per Spec Section 4.4.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp && test-gate -- npx vitest run src/plugin/acp/tool-display.test.ts src/plugin/acp/host/opencode-tool-part-gateway.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit Task 7**

```bash
cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp
git add src/plugin/acp/tool-display.ts src/plugin/acp/tool-display.test.ts src/plugin/acp/host/opencode-tool-part-gateway.ts src/plugin/acp/host/opencode-tool-part-gateway.test.ts
git commit -m "feat(acp): map call_mcp_tool display fields and suppress duplicate bridged cards"
```

### Task 8: `ask_question` UX polish (short tab headers + interactive `esc` `session/cancel`)

**Files:**
- Modify: `src/plugin/acp/connection.ts`
- Modify: `src/plugin/acp/elicitation.ts`
- Modify: `src/plugin/acp/elicitation.test.ts`
- Modify: `src/plugin/acp/host/opencode-form-gateway.ts`
- Modify: `src/plugin/acp/host/opencode-form-gateway.test.ts`
- Modify: `src/plugin/acp/runtime.ts`
- Modify: `src/plugin/acp/runtime.test.ts`

**Interfaces:**
- Produces in `src/plugin/acp/connection.ts`:
  - `AcpConnection.cancelSession(sessionId: string): void` (writes JSON-RPC notification `{ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }`)
- Modifies `mapElicitationSchema` in `src/plugin/acp/elicitation.ts` (short `title` tab label + full question in `description`) and `buildSettledQuestionAnswer` in `src/plugin/acp/host/opencode-form-gateway.ts` (`field.description ?? field.title ?? field.key`).

- [ ] **Step 1: Add failing tests in `elicitation.test.ts`, `opencode-form-gateway.test.ts`, and `runtime.test.ts`**

Cover:
- `mapElicitationSchema`: a property with long `title` (`"Kalau lagi fokus kerja atau ngoding, minuman andalan kamu apa?"`) and no `description` maps to `title: "Q1"` and `description: "Kalau lagi fokus kerja atau ngoding, minuman andalan kamu apa?"`; a second property gets `title: "Q2"`; a property that already supplies both a short `title` (<= 24 chars without `?`) and a separate `description` preserves both.
- `opencode-form-gateway`: `peekQuestions` and `consumeAnswer` use `field.description ?? field.title ?? field.key` so the native `# Questions` card displays the full question text (not `"Q1"`).
- `runtime.ts` (`handleElicitationRequest`):
  - When `forms.request` returns `{ action: "cancel" }` (interactive `esc` dismissal), `runtime.ts` sends `respondToServerRequest(req.id, { action: "cancel" })` AND calls `conn.cancelSession(agySessionID)`.
  - When `forms.request` returns `{ action: "error", message }` (headless `opencode run` auto-cancel), `runtime.ts` calls `failServerRequest` and does NOT call `conn.cancelSession`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp && test-gate -- npx vitest run src/plugin/acp/elicitation.test.ts src/plugin/acp/host/opencode-form-gateway.test.ts src/plugin/acp/runtime.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `cancelSession`, short tab headers, and interactive-cancel turn stop**

- Add `cancelSession(sessionId: string): void` to `AcpConnection` in `src/plugin/acp/connection.ts`.
- Update `mapProperty` / `mapElicitationSchema` in `src/plugin/acp/elicitation.ts` so long or question-like `title` values move to `description` and receive concise tab headers `Q1`, `Q2`, ... (counting non-folded question fields).
- Update `opencode-form-gateway.ts` to prefer `field.description ?? field.title ?? field.key`.
- In `src/plugin/acp/runtime.ts` (`handleElicitationRequest`), call `conn.cancelSession(agySessionID)` right after `conn.respondToServerRequest(req.id, { action: "cancel" })`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp && test-gate -- npx vitest run src/plugin/acp/elicitation.test.ts src/plugin/acp/host/opencode-form-gateway.test.ts src/plugin/acp/runtime.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit Task 8**

```bash
cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp
git add src/plugin/acp/connection.ts src/plugin/acp/elicitation.ts src/plugin/acp/elicitation.test.ts src/plugin/acp/host/opencode-form-gateway.ts src/plugin/acp/host/opencode-form-gateway.test.ts src/plugin/acp/runtime.ts src/plugin/acp/runtime.test.ts
git commit -m "fix(acp): use short question tab headers and cancel agy turn on interactive dismiss"
```

### Task 9: Dynamic hybrid `buildAgyOverlay` (`R6`)

**Files:**
- Modify: `src/plugin/acp/agy-overlay.ts`
- Modify: `src/plugin/acp/prompt-policy.test.ts`
- Modify: `src/plugin/acp/host/opencode-prompt-policy.test.ts`

**Interfaces:**
- Produces in `src/plugin/acp/agy-overlay.ts`:
  - `export interface AgyOverlayOptions { readonly bridgeActive?: boolean; readonly subagentBridged?: boolean; readonly exposedToolSummary?: readonly string[] }`
  - `export function buildAgyOverlay(options?: AgyOverlayOptions): string`
  - `export const AGY_OVERLAY_TEXT: string` (equals `buildAgyOverlay({ bridgeActive: false, subagentBridged: false })`)

- [ ] **Step 1: Add failing tests in `prompt-policy.test.ts` and `opencode-prompt-policy.test.ts`**

Cover:
- `buildAgyOverlay({ bridgeActive: true, subagentBridged: true, exposedToolSummary: ["subagent", "worktree:*", "mcp-profiles:*"] })`:
  - Directs subagent/SDD/review/research delegation by default to `opencode-tools` / `subagent`.
  - States async `<background-result kind="subagent">` completion and forbids sleep/polling.
  - Allows `invoke_subagent` only on explicit user request.
  - Lists only the supplied `exposedToolSummary` entries.
  - Forbids mode switching and raw host conversation control.
  - Stays strictly under 1,200 tokens.
- `buildAgyOverlay({ bridgeActive: false, subagentBridged: false })` (and `AGY_OVERLAY_TEXT`):
  - Forbids SDD controller orchestration, writer/implementer subagents, mode switching, and raw conversation control.
  - Permits `invoke_subagent` narrowly for bounded read-only `research` and parallel two-axis `code-review`.
  - Does not mention `opencode-tools` or `subagent` bridge.
  - Stays strictly under 1,200 tokens.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp && test-gate -- npx vitest run src/plugin/acp/prompt-policy.test.ts src/plugin/acp/host/opencode-prompt-policy.test.ts`
Expected: FAIL (`buildAgyOverlay` not exported).

- [ ] **Step 3: Implement `buildAgyOverlay` and update `AGY_OVERLAY_TEXT` in `src/plugin/acp/agy-overlay.ts`**

Implement both modes concisely (<400 tokens each) following Spec Section 5 verbatim.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp && test-gate -- npx vitest run src/plugin/acp/prompt-policy.test.ts src/plugin/acp/host/opencode-prompt-policy.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit Task 9**

```bash
cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp
git add src/plugin/acp/agy-overlay.ts src/plugin/acp/prompt-policy.test.ts src/plugin/acp/host/opencode-prompt-policy.test.ts
git commit -m "feat(acp): add dynamic hybrid subagent overlay builder (R6)"
```

### Task 10: Live MCP catalog fix and dynamic per-turn MCP reload (`R8`)

**Files:**
- Modify: `src/plugin/acp/host/opencode-mcp-catalog.ts`
- Modify: `src/plugin/acp/host/opencode-mcp-catalog.test.ts`
- Modify: `src/plugin/acp/runtime.ts`
- Modify: `src/plugin/acp/runtime.test.ts`

**Interfaces:**
- Consumes: `buildBridgeEntry` from Task 5.
- Modifies `createOpencodeMcpCatalog` in `src/plugin/acp/host/opencode-mcp-catalog.ts` to match OpenCode v2 `{ name, status: { status } }` entries by name and honor `config.disabled === true`.
- Modifies `AcpRuntime` in `src/plugin/acp/runtime.ts` to resolve live primary MCP servers per turn (`resolveLiveMcpServers`), track applied `mcpSignature` per `(conn, agySessionId)`, and reload when `liveSig !== appliedSig`.

- [ ] **Step 1: Run one-time live `/usr/bin/agy` probe for in-process `session/load` MCP replacement**

Run a throwaway Node script (in `/tmp/opencode/`, cleaned up afterwards) against `/usr/bin/agy acp` (isolated `--gemini-dir`) that creates a session with MCP server A, calls `session/load` on the **same running `AcpConnection`** with `[A, B]` (without restarting `agy`), and tests whether server B is callable. Record the verdict in a brief code comment in `runtime.ts`:
- If `agy` replaces MCP servers on in-process `session/load`: use `conn.loadSession(..., liveServers)` on `delta` signature drift (falling back to `replayFresh` on non-notice error).
- If `agy` retains the stale MCP list in memory: use `replayFresh` (`session/new` with `liveServers` + bounded surviving prefix; respawning only if `session/new` also caches MCP state).

- [ ] **Step 2: Add failing tests in `opencode-mcp-catalog.test.ts` and `runtime.test.ts`**

Cover:
- `createOpencodeMcpCatalog`:
  - Reads OpenCode v2 shape `{ data: [{ name: "tavily", status: { status: "disabled" } }, { name: "memory", status: { status: "connected" } }] }` matched by `name` even when order differs from `transform.list()`.
  - Excludes entries whose config object has `disabled: true` even if `list()` status is unavailable.
  - Preserves backward compatibility with flat `{ status: "disabled" }` positional mock shapes.
- `runtime.ts`:
  - Primary turn evaluates `this.mcp.list()` live (not stale connection cache); unchanged `mcpSignature` on `delta` invokes zero `loadSession`/`newSession` calls.
  - Changed `mcpSignature` on an already-loaded `delta` session triggers the probe-verified reload path with the updated server list and persists the new `mcpServers` and `mcpSignature` in `commitTurn`.
  - Cold `session/load` (after restart) passes the live MCP list rather than stripping newly added servers against stale `record.mcpServers`.
  - Auxiliary turns always pass `[]` (never `this.mcp.list()`, never `opencode-tools`).

- [ ] **Step 3: Run tests to verify they fail**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp && test-gate -- npx vitest run src/plugin/acp/host/opencode-mcp-catalog.test.ts src/plugin/acp/runtime.test.ts`
Expected: FAIL.

- [ ] **Step 4: Implement catalog fix and per-turn dynamic MCP reload**

- Update `src/plugin/acp/host/opencode-mcp-catalog.ts` for name-based lookup, nested `status.status === "disabled"`, and `config.disabled === true`.
- Update `src/plugin/acp/runtime.ts`: remove primary connection-lifetime `mcpServersCache`, add `appliedMcpSignature: WeakMap<AcpConnection, Map<string, string>>`, resolve live MCP servers + bridge on primary turns only, trigger reload/fallback on `appliedSig !== liveSig`, and pass live servers on cold `session/load`.

- [ ] **Step 5: Run tests to verify they pass**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp && test-gate -- npx vitest run src/plugin/acp/host/opencode-mcp-catalog.test.ts src/plugin/acp/runtime.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit Task 10**

```bash
cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp
git add src/plugin/acp/host/opencode-mcp-catalog.ts src/plugin/acp/host/opencode-mcp-catalog.test.ts src/plugin/acp/runtime.ts src/plugin/acp/runtime.test.ts
git commit -m "feat(acp): fix live MCP status detection and reload on signature drift (R8)"
```

### Task 11: End-to-end wiring in `v2.ts`, `doctor.ts`, documentation, and full verification

**Files:**
- Modify: `src/v2.ts`
- Modify: `src/v2.test.ts`
- Modify: `src/plugin/doctor.ts`
- Modify: `src/plugin/doctor.test.ts`
- Modify: `docs/ARCHITECTURE.md`
- Modify: `docs/ACP-AGENTS-OVERLAY.md`
- Modify: `docs/SETTINGS.md`
- Modify: `docs/COMPATIBILITY.md`
- Modify: `~/.config/opencode/docs/proposals/drafts/overlay-allow-readonly-subagents.md` (status update only, separate commit in `~/.config/opencode` worktree if applicable)

**Interfaces:**
- Consumes: `detectSessionToolAPI`, `createBridgedCallTracker`, `startLocalToolBridgeServer` (Task 4); `filterExposedTools`, `isToolAllowlisted` (Task 3); `bridgedTools` option on `createOpencodeToolPartGateway` (Task 7); `buildAgyOverlay` (Task 9); single `ctx.mcp.transform` observer (Task 10).

- [ ] **Step 1: Add failing tests in `src/v2.test.ts` and `src/plugin/doctor.test.ts`**

Cover:
- `src/v2.test.ts`:
  - Registers `ctx.mcp.transform` **once** during setup (not inside `acpMcp.list()`); calling `acpMcp.list()` repeatedly never registers additional transforms.
  - When `ctx.session.tool.{execute,definitions}` is present and `acp_tool_expose: true` with `["preset:v1"]`: starts `LocalToolBridgeServer`, closes it in `cleanup()`, passes `bridgeUrl`/`bridgeToken` to transport config, wires `bridgedTools` into `toolPartGateway`, and injects the bridged hybrid overlay from `buildAgyOverlay` in the `context` hook.
  - When `ctx.session.tool` is absent (stock OpenCode): starts no HTTP bridge server, falls back to non-bridged overlay, and fails closed for OpenCode tools.
- `src/plugin/doctor.test.ts`:
  - Reports `expose.hostToolExecuteSupported` (true/false), active presets/allowlist summary, and diagnostic notice when `acp_tool_expose: true` on a stock host lacking `ctx.session.tool.execute`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp && test-gate -- npx vitest run src/v2.test.ts src/plugin/doctor.test.ts`
Expected: FAIL.

- [ ] **Step 3: Wire everything in `src/v2.ts`, `src/plugin/doctor.ts`, and update docs**

- In `src/v2.ts`:
  - Replace repeated `ctx.mcp.transform(...)` inside `acpMcpTransform.list()` with one registered `ctx.mcp.transform((editor) => { latestMcpEntries = editor.list() })` stored in `registrations`.
  - Detect `sessionToolAPI = detectSessionToolAPI(ctx.session)`, create `bridgedCalls = createBridgedCallTracker()`, start `LocalToolBridgeServer` when `acpConfig.acp_tool_expose && acpConfig.acp_tool_expose_allowlist.length > 0 && sessionToolAPI !== undefined` (bound via lazy `resolveSessionContext` forwarding to `manager`), and close it in `cleanup()`.
  - Pass `bridgedTools: { enabled: bridgeServer !== undefined, tracker: bridgedCalls }` into `createOpencodeToolPartGateway`.
  - Pass `bridgeUrl`, `bridgeToken`, and `isToolPermitted` into `acpTransportConfig.toolExposure`.
  - Compute live `buildAgyOverlay(...)` in the `context` hook using `sessionToolAPI.definitions()` filtered by `filterExposedTools`.
- Update `src/plugin/doctor.ts` and `docs/ARCHITECTURE.md`, `docs/ACP-AGENTS-OVERLAY.md`, `docs/SETTINGS.md`, `docs/COMPATIBILITY.md` to match the shipped behavior and satisfy `doc_drift_check.py`.

- [ ] **Step 4: Run full verification pipeline**

Run: `cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp && python3 scripts/verify_pipeline.py --no-cache`
Expected: `npm test`, `npm typecheck`, `knip`, and `doc drift check` all **PASS** (exit 0). Do **not** run `npm run build` during an active `agy` turn.

- [ ] **Step 5: Commit Task 11 and run two-axis `code-review`**

```bash
cd /home/superbypassudin/.clone/Github/SuperBypassUdinnn/opencode-antigravity-acp
git add src/v2.ts src/v2.test.ts src/plugin/doctor.ts src/plugin/doctor.test.ts docs/ARCHITECTURE.md docs/ACP-AGENTS-OVERLAY.md docs/SETTINGS.md docs/COMPATIBILITY.md
git commit -m "feat(acp): wire Batch 1 tool bridge, hybrid overlay, doctor, and docs"
```
Then run the two-axis `code-review` gate (Standards + Spec) against both branches (`session-tool-execute` in `opencode` fork and `feat/acp-batch1-tool-bridge` in `opencode-antigravity-acp`), resolve any Critical/Important findings, and hand off to the owner for manual `npm run build` and the 4 live E2E acceptance checks in Spec Section 8.3.


