# ACP Batch 1 Generic Tool Execution, Bridge v2, Hybrid Subagents, and Dynamic MCP Reload Design

- **Date:** 2026-12-29
- **Status:** draft for review
- **Repositories:** `opencode` fork (Part 1: `R3`) and `opencode-antigravity-acp` (Part 2: `R4`–`R8` plus companion display/question polish)
- **PRD:** `~/.config/opencode/docs/product/acp-fork-native-integration/PRD.md`
- **Covers:** R3, R4, R5, R6, R7, R8

## 1. Scope and Sequencing

This specification defines Batch 1 (Workstream A) of the approved
`acp-fork-native-integration` PRD. Product motivation, target users, success
metrics, and non-goals are governed by the PRD and are not repeated here.

Batch 1 spans two repositories delivered in strict order:

1. **Part 1 (`opencode` fork, branch `session-tool-execute` based on `origin/dev`):**
   Adds a Location-scoped `SessionToolExecution` service and exposes
   `ctx.session.tool.execute` plus `ctx.session.tool.definitions` on the plugin
   host (`R3`). Must land, pass `fork-check`, and install as a fork build
   (`v2.6.7-fork.6` or newer) before Part 2 live verification.
2. **Part 2 (`opencode-antigravity-acp`, branch `feat/acp-batch1-tool-bridge` based on `main`):**
   Upgrades the `opencode-tools` MCP bridge to execute allowlisted OpenCode
   tools through `ctx.session.tool.execute` (`R4`), enables OpenCode
   `subagent`/SDD delegation with full `orchestrator` and governance hooks
   (`R5`), introduces dynamic hybrid `AGY_OVERLAY_TEXT` (`R6`, absorbing draft
   `overlay-allow-readonly-subagents.md`), implements V1 curated allowlist
   matching with presets and a hard denylist (`R7`), fixes live MCP catalog
   observation and implements dynamic per-turn MCP reload (`R8`), and includes
   two tightly coupled display/UX fixes discovered during live verification:
   - Mapping `call_mcp_tool` in `AGY_TO_NATIVE` so non-bridged MCP calls render
     server/tool/arguments cleanly and do not trigger false-positive repetition
     guards from empty `{}` inputs.
   - Polishing `ask_question` elicitation UX: placing the full question in
     `Form.Field.description` with short tab headers (`Q1`, `Q2`, ...) in
     `Form.Field.title`, and sending ACP `session/cancel` when the user
     interactively dismisses a form (`esc`) so the turn stops cleanly.

## 2. Selected Architecture (Approach A)

- **Fork `opencode` (`R3`):** Dedicated Location-scoped `SessionToolExecution`
  service in a new file `packages/core/src/session/tool-execution.ts` (parallel
  to `packages/core/src/session/tool-parts.ts`), with thin insertions in
  `step.ts`, `publish-stream-event.ts`, `host.ts`, `instance.ts`, `internal.ts`,
  `llm.ts`, and `packages/plugin`. Keeps `SessionToolParts` dedicated to passive
  display reflection and minimizes rebase conflict surface for `fork-sync`.
- **Plugin `opencode-antigravity-acp` (`R4`–`R8`):** One in-process
  `LocalToolBridgeServer` (`127.0.0.1:0`, random 256-bit bearer token) per
  plugin setup instance, shared across all profile runtimes. The existing
  stdio process (`dist/src/plugin/expose/aggregator.js`) becomes a thin proxy
  forwarding MCP `tools/list` and `tools/call` (including `_meta`) to the local
  HTTP bridge using `ACP_TOOL_BRIDGE_URL` and `ACP_TOOL_BRIDGE_TOKEN` env vars
  (proven live in Spike S1).

## 3. Part 1: Fork `opencode` (`R3`: `ctx.session.tool`)

### 3.1 New Service: `packages/core/src/session/tool-execution.ts`

Location-scoped service following `SessionToolParts`:

- **Error type:** `NoActiveStep` (`Schema.TaggedError` with tag
  `"SessionToolExecution.NoActiveStep"`), raised when `active(sessionID)` is
  called outside an active model step.
- **Types:**
  ```ts
  export interface ExecuteInput {
    readonly tool: string
    readonly input: unknown
    readonly callID?: string
  }

  export type ExecuteResult =
    | {
        readonly status: "completed"
        readonly callID: string
        readonly content: ReadonlyArray<Tool.Content>
        readonly output?: unknown
        readonly metadata?: Tool.Metadata
      }
    | {
        readonly status: "error"
        readonly callID: string
        readonly error: { readonly message: string; readonly type?: string }
        readonly metadata?: Tool.Metadata
      }

  export interface Registration {
    readonly assistantMessageID: SessionMessage.ID
    readonly execute: (input: ExecuteInput) => Effect.Effect<ExecuteResult>
  }

  export interface Interface {
    readonly register: (
      sessionID: Session.ID,
      entry: Registration,
    ) => Effect.Effect<void, never, Scope.Scope>
    readonly active: (sessionID: Session.ID) => Effect.Effect<Registration, NoActiveStep>
  }
  ```
- **Lifecycle:** `register` uses `Effect.acquireRelease` bound to the
  `SessionStep.attempt` scope so late calls after step settlement fail with
  `NoActiveStep` instead of attaching to a closed assistant message.
- **Wiring:** Export `SessionToolExecution.node = makeLocationNode(...)` and
  register it in `packages/core/src/instance.ts`, `packages/core/src/plugin/internal.ts`,
  `packages/core/src/session/runner/llm.ts`, and `packages/core/src/plugin/host.ts`.

### 3.2 Active-Step Execution in `step.ts` and `publish-stream-event.ts`

Inside `SessionStep.attempt` (`packages/core/src/session/runner/step.ts`),
register `toolExecution.register(input.sessionID, { assistantMessageID: input.assistantMessageID, execute })`:

1. **Call ID and last-step guard:** Derive `callID = Tool.CallID.make(exec.callID ?? \`call_${Identifier.ascending()}\`)`.
   If `input.lastStep` is true and `exec.tool !== input.endsTurnTool`, return
   `{ status: "error", callID, error: { message: "Tools are disabled on the last step.", type: "tool.execution" } }`.
2. **Start canonical `displayOnly` tool part:** Call
   `publisher.displayTool.start({ id: callID, name: exec.tool, input: toRecord(exec.input) })`.
   This awaits `pendingStartSnapshot`, ensures the assistant message is started,
   splits any open `text` or `reasoning` segment chronologically, and publishes
   `SessionEvent.Tool.Input.Started` (`displayOnly: true`) plus
   `SessionEvent.Tool.Called` (`executed: false`).
   - Using `displayOnly: true` guarantees the TUI renders the full native card
     (including clickable `Subagent` cards, live `progress` metadata, model
     labels, and cost) while preventing `SessionRunner` from starting a
     spurious Step 2 after `agy`'s SSE stream completes and keeping synthetic
     function pairs out of outbound Gemini `contents`.
3. **Execute through the real OpenCode pipeline:** Create a `Cancel` handle,
   track it in an active external-call set tied to `stopTools` (so user
   interruption stops any in-flight bridged tool or permission wait), and run:
   ```ts
   input.prepared.executeTool({
     sessionID: input.sessionID,
     agent: input.agent,
     messageID: input.assistantMessageID,
     call: { id: callID, name: exec.tool, input: exec.input },
     progress: (update) => publisher.progress(callID, update),
     cancel: cancel.effect,
   })
   ```
   This executes `tool.execute.before` (including `orchestrator` subagent
   routing, `worktree-session`, `ro-guard`, and `loop-watchdog`), resolves both
   direct tools (`subagent`, `skill`) and Code Mode namespaced tools
   (`worktree_*`, `session_files_*`, `mcp-profiles`, `desktop`, `screenshot`,
   `operator`, `automation`), evaluates OpenCode `permission.assert(...)`, runs
   `tool.execute.after`, normalizes images, and truncates via
   `toolOutput.truncate`.
4. **Publish terminal event and return structured outcome:**
   - Add `completeContent({ id, content, metadata })` on `publisher.displayTool`
     in `packages/core/src/session/runner/publish-stream-event.ts` so rich
     `ReadonlyArray<Tool.Content>` results publish intact via
     `SessionEvent.Tool.Success` (`executed: false`) without flattening non-text
     blocks; keep existing `displayTool.complete` unchanged.
   - On `Tool.Error` or interaction failure, truncate the error message via
     `ToolOutput.truncateText`, publish `SessionEvent.Tool.Failed` via
     `publisher.failTool(callID, ...)`, and return
     `{ status: "error", callID, error: { message, type }, metadata }`.
   - Always remove the `Cancel` handle in a `finally` / `Effect.ensuring` block.

### 3.3 Plugin Host Surface (`packages/plugin` and `packages/core/src/plugin/host.ts`)

Add `tool: SessionToolApi` to `SessionDomain` in both
`packages/plugin/src/effect/session.ts` and `packages/plugin/src/promise/session.ts`:

```ts
export interface SessionToolDefinition {
  readonly id: string
  readonly name: string
  readonly namespace?: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

export interface SessionToolExecuteInput {
  readonly sessionID: string
  readonly tool: string
  readonly input: unknown
  readonly callID?: string
}

export interface SessionToolApi {
  readonly execute: (input: SessionToolExecuteInput) => Promise<SessionToolExecuteResult>
  readonly definitions: () => Promise<ReadonlyArray<SessionToolDefinition>>
}
```

- **`execute`:** Routed through a Location-aware helper
  `sessionToolExecution(sessionID, use)` in `packages/core/src/plugin/host.ts`
  (identical in pattern to `sessionToolParts`). In `packages/plugin/src/promise/adapter.ts`,
  wraps the host Effect directly (no HTTP endpoint): tool/permission failures
  resolve to `{ status: "error", callID, error, metadata }`, while lifecycle or
  invalid-session failures (`NoActiveStep`, unknown `sessionID`) reject the
  Promise so callers distinguish infrastructure bugs from tool errors.
- **`definitions`:** Reads already-compiled JSON Schema definitions from
  `Tool.Service` (`data.definitions` and `data.tools` metadata for `id`, `name`,
  `options?.namespace`, `description`, `parameters`) so plugins never need to
  parse Effect Schema or Zod objects directly.

## 4. Part 2: `opencode-antigravity-acp` (`R4`, `R5`, `R7`, Display & Question Polish)

### 4.1 Allowlist, Presets, and Hard Denylist (`src/plugin/expose/allowlist.ts`)

- **Opt-in invariant (I3):** `acp_tool_expose` stays `false` by default and
  `acp_tool_expose_allowlist` stays `[]`. When disabled or empty, zero OpenCode
  tools are exposed and no `opencode-tools` MCP server entry is injected.
- **Supported allowlist entries:**
  - **Named presets:**
    - `preset:coding`: `["subagent", "worktree:*", "session-files:*", "skill", "mcp-profiles:*", "lsp", "effort_set", "automation:*"]`
    - `preset:gui`: `["desktop:*", "screenshot:*", "operator:*"]`
    - `preset:v1`: union of `preset:coding` and `preset:gui`
  - **Namespace wildcards (`<namespace>:*`):** Matched against
    `definition.namespace` (for example `worktree:*` matches every tool whose
    `namespace === "worktree"`, exposing its effective `id` such as
    `worktree_worktree_status`).
  - **Exact IDs:** Matched against `definition.id` or unambiguous
    `definition.name`, plus local plugin capabilities (`gamepad-list`) when
    explicitly listed.
- **Hard denylist (non-overridable):**
  `read`, `write`, `edit`, `patch`, `shell`, `grep`, `glob`, `question`,
  `todowrite`, `execute`, `file_diff`, `cancel`. Any tool whose `id` or `name`
  is in this set is always excluded regardless of presets or explicit tokens,
  preventing built-in duplication and raw loop/Code Mode forwarding (invariants
  I1 and I2).
- **Missing tools:** Allowlisted tools not installed in the current workspace
  (such as `lsp` when no LSP plugin is active) are omitted silently from
  `tools/list`.

### 4.2 `LocalToolBridgeServer` (`src/plugin/expose/host-server.ts`) and Stdio Proxy (`aggregator.ts`, `bridge.ts`)

- **Feature detection:** `detectSessionToolAPI(ctx.session)` checks that
  `ctx.session.tool.execute` and `ctx.session.tool.definitions` are functions.
  On stock OpenCode hosts where either is absent, generic OpenCode tool
  bridging is disabled (fail-closed, invariant I6) and only explicit local
  capabilities (such as `gamepad-list`) remain eligible.
- **Loopback HTTP server:** Created once per plugin setup in `src/v2.ts` when
  `acp_tool_expose === true`, allowlist is non-empty, and `sessionToolAPI` is
  present. Binds to `127.0.0.1:0` with a per-process 32-byte random hex token
  verified via `crypto.timingSafeEqual` on `Authorization: Bearer <token>`.
  Closed in plugin `cleanup()`. Never logs tokens, tool arguments, or payloads.
- **HTTP endpoints:**
  - `GET /tools/list`: Calls `sessionToolAPI.definitions()`, filters via
    `matchAllowlist(...)`, enriches the `subagent` tool description with
    available non-primary, non-hidden agents from `ctx.agent.list()`
    (`Available subagents:\n- <id>: <description>`), appends any allowlisted
    local capability adapters (`gamepad-list`), and returns MCP `Tool` entries
    (`{ name, description, inputSchema }`).
  - `POST /tools/call`: Accepts `{ name, arguments, meta }`:
    1. Extracts `conversationId = meta?.["antigravity.google/conversation_id"]`.
    2. Resolves `{ openCodeSessionID, isAux }` via
       `ProfileRuntimeManager.resolveSessionContext(conversationId)`.
    3. **Fail-closed checks:** Rejects if `conversationId` is missing/unknown,
       `isAux === true` (invariant I5), `name` is not currently allowlisted or
       is in the hard denylist, or `sessionToolAPI` is unavailable.
    4. If `name` is a local plugin capability (`gamepad-list`), executes its
       adapter directly.
    5. Otherwise records the active bridged execution in a per-session
       in-flight tracker (`bridgedCallTracker.begin(openCodeSessionID, name)`),
       calls `sessionToolAPI.execute({ sessionID: openCodeSessionID, tool: name, input: arguments })`,
       marks completion (`bridgedCallTracker.finish(...)`), and maps the result
       to MCP `{ content: [...], isError }`.
- **Stdio thin proxy (`src/plugin/expose/aggregator.ts` and `bridge.ts`):**
  - `buildBridgeEntry({ allowlist, bridgeUrl?, bridgeToken? })` returns an
    `AcpMcpServer` named `"opencode-tools"` launching
    `node <resolved dist/src/plugin/expose/aggregator.js>` with env entries
    `ACP_TOOL_EXPOSE_ALLOWLIST`, and when the host server is active,
    `ACP_TOOL_BRIDGE_URL` and `ACP_TOOL_BRIDGE_TOKEN`.
  - When `ACP_TOOL_BRIDGE_URL` and `ACP_TOOL_BRIDGE_TOKEN` are set,
    `aggregator.ts` proxies `tools/list` to `GET /tools/list` and `tools/call`
    (forwarding `params._meta` verbatim) to `POST /tools/call`. When unset
    (standalone/legacy mode), it falls back to local `CAPABILITIES` only.
  - Continues answering `server/discover` with JSON-RPC `-32601` so `agy`
    proceeds cleanly to `initialize` (`2025-11-25`).

### 4.3 Single-Gate Permission and `subagent`/SDD Flow (`R4`, `R5`)

- **ACP-hop auto-allow in `src/plugin/acp/runtime.ts`:**
  In `handleServerRequest` (`session/request_permission`), before calling
  `this.permission.request(request)`:
  - Auto-select `allow_once` **only** when all five conditions hold:
    1. The session is a primary session (never auxiliary).
    2. `toolExposure.enabled === true` and `sessionToolBridgeActive === true`.
    3. `toolName === "call_mcp_tool"` and `args.ServerName === "opencode-tools"`.
    4. `args.ToolName` is currently permitted by the effective allowlist and
       outside the hard denylist.
    5. Target-binding checks still pass (a mutating target during pending
       handling still fails closed with `cancelled`).
  - OpenCode Core's `permission.assert(...)` inside `ctx.session.tool.execute`
    then serves as the sole interactive permission prompt for the user.
  - All other MCP servers (`codegraph`, `memory`, etc.) and all `agy` built-in
    tools remain gated through `this.permission.request(request)`.
- **OpenCode `subagent`/SDD end-to-end flow (`R5`):**
  - `agy` invokes `call_mcp_tool(ServerName="opencode-tools", ToolName="subagent", Arguments={ agent, description, prompt, sessionID? })`.
  - `ctx.session.tool.execute` fires `tool.execute.before` (`orchestrator`
    routes worker models, `ro-guard` and `loop-watchdog` enforce governance),
    `subagent.ts` enforces `SubagentDepth.reached` and `permission.assert`,
    publishes live `progress` (`{ sessionID, status: "running" }`), starts
    `SubagentJob`, and returns immediately with `{ sessionID, status: "running", output }`.
  - `agy` receives the async receipt, ends its turn without polling, and
    wakes up automatically on the next turn when `SubagentJob` delivers
    `<background-result kind="subagent">` into the parent session inbox.

### 4.4 `call_mcp_tool` Display Mapping, Duplicate Card Suppression, and `ask_question` Polish

- **`call_mcp_tool` in `AGY_TO_NATIVE` (`src/plugin/acp/tool-display.ts`):**
  - Add a native spec for `call_mcp_tool` with allowlisted input fields
    `server` (`ServerName`), `tool` (`ToolName`), and `arguments` (`Arguments`,
    bounded safely for display).
  - Non-bridged MCP calls (`codegraph`, `memory`, etc.) render with real
    server/tool/arguments in the TUI instead of empty `{}` inputs, eliminating
    false-positive repetition-guard triggers in `loop-watchdog`.
- **Duplicate card suppression (`src/plugin/acp/host/opencode-tool-part-gateway.ts`):**
  - When `observation` is `call_mcp_tool` with `ServerName === "opencode-tools"`
    and the bridge is active for the session:
    - Suppress `toolPart.start` and `toolPart.complete` (return `true` so
      `SseSynthesizer` does not fall back to text narration), leaving the
      native tool part published by `ctx.session.tool.execute` as the single
      card in the transcript.
    - On terminal failure (`failed`, `error`, `cancelled`), suppress only if
      `bridgedCallTracker` (a bounded per-session counter/queue keyed by
      `(openCodeSessionID, toolName)`, incremented when `POST /tools/call`
      enters `sessionToolAPI.execute` and decremented/consumed on terminal
      `call_mcp_tool` observation) recorded that `ctx.session.tool.execute`
      already received and published the call; if the call failed before
      reaching the host bridge (for example stdio proxy crash or pre-bridge
      rejection), call `toolPart.fail(...)` so the error remains visible.
  - `read_file` observations for `<gemini-dir>/antigravity-cli/mcp/opencode-tools/*.json`
    remain visible as ordinary `read` parts.
- **`ask_question` UX polish (`elicitation.ts`, `opencode-form-gateway.ts`, `runtime.ts`):**
  - **Short tab headers:** In `mapProperty` (`src/plugin/acp/elicitation.ts`),
    when a schema property has no distinct `description` (or `title` is longer
    than 24 characters or contains `?`), move the full question text into
    `field.description` and assign a short tab header (`Q1`, `Q2`, ...; using
    the original `title` only when a separate `description` exists or `title`
    is already short without `?`).
  - **Card question text:** In `src/plugin/acp/host/opencode-form-gateway.ts`,
    prefer `field.description ?? field.title ?? field.key` when populating
    pending questions and `SettledQuestionAnswer` so `# Questions` cards retain
    the complete question sentence.
  - **Interactive `esc` dismiss stops turn:** In `handleElicitationRequest`
    (`src/plugin/acp/runtime.ts`), when `result.action === "cancel"` (user
    interactively dismissed the form; distinct from headless `opencode run`
    which returns `{ action: "error" }`), send
    `conn.respondToServerRequest(req.id, { action: "cancel" })` and immediately
    call `conn.cancelSession(agySessionID)` so `agy` stops the current turn
    cleanly, matching native OpenCode `QuestionTool.CancelledError` behavior.

## 5. Dynamic Hybrid Overlay (`R6`)

Absorbs `~/.config/opencode/docs/proposals/drafts/overlay-allow-readonly-subagents.md`.

- **Builder API (`src/plugin/acp/agy-overlay.ts`):**
  - Keep `AGY_OVERLAY_TEXT` exported as the default non-bridged overlay string
    for backward compatibility.
  - Add `buildAgyOverlay(input: { bridgeActive: boolean; subagentBridged: boolean; exposedToolSummary?: readonly string[] }): string`.
  - Every generated variant must stay well under the 1,200-token prompt budget
    (target ~250–400 tokens).
- **Mode A (`subagentBridged === true`):**
  - Instruct `agy` to delegate all subagent work (SDD implementation, code
    review, research) by default via
    `call_mcp_tool(ServerName="opencode-tools", ToolName="subagent", Arguments={ agent, description, prompt, sessionID? })`.
  - Document the async lifecycle: `subagent` returns immediately with
    `status: "running"` and `sessionID`; completion arrives as
    `<background-result kind="subagent">` on a subsequent turn; never sleep,
    poll, or duplicate the child's work; continue non-overlapping work or end
    the response.
  - Permit `agy`'s internal `invoke_subagent` only when explicitly requested by
    the user.
  - List a concise summary of other OpenCode tools/namespaces actually exposed
    in `opencode-tools` for this session (never list disabled or unexposed tools).
- **Mode B (`subagentBridged === false`: bridge off, `subagent` excluded, or stock OpenCode):**
  - Continue prohibiting SDD controller orchestration and writer/implementer
    subagents via `invoke_subagent`.
  - Permit `invoke_subagent` narrowly for bounded read-only work: broad
    codebase `research` and parallel two-axis `code-review` (Standards + Spec).
- **Always prohibited in both modes:** Switching OpenCode modes or directly
  controlling the host conversation flow.
- **Wiring (`src/v2.ts`):** Evaluate `buildAgyOverlay(...)` inside the
  `context` hook using live bridge state (`sessionToolAPI !== undefined && acpConfig.acp_tool_expose`)
  and the filtered `sessionToolAPI.definitions()` list so toggling
  `acp_tool_expose` or running on stock OpenCode immediately reflects accurate
  instructions.

## 6. Live MCP Catalog Fix and Dynamic MCP Reload (`R8`)

### 6.1 Fixing Live MCP Catalog Observation (`src/v2.ts`, `src/plugin/acp/host/opencode-mcp-catalog.ts`)

Two pre-existing bugs prevent live `mcp-profiles` changes from being observed:

1. **Repeated `ctx.mcp.transform` registration in `src/v2.ts`:** `acpMcpTransform.list()`
   currently calls `ctx.mcp.transform(...)` on every invocation, leaking a new
   transform registration each call and risking stale snapshots. Replace with a
   single `ctx.mcp.transform((editor) => { latestMcpEntries = editor.list() })`
   observer registered once during plugin setup (disposed in `cleanup()`). Each
   `ctx.mcp.reload()` invoked by `mcp-profiles` updates `latestMcpEntries`
   automatically.
2. **Status shape and positional mismatch in `opencode-mcp-catalog.ts`:**
   `ctx.mcp.list()` returns `{ data: [{ name: string, status: { status: string } }] }`
   on OpenCode v2, whereas `createOpencodeMcpCatalog` indexed `statusData`
   positionally and checked `entry.status === "disabled"` (object !== string).
   Update `createOpencodeMcpCatalog` to:
   - Map `statusData` by `entry.name` when present (retaining positional
     fallback only for legacy/test shapes without `name`).
   - Treat a server as disabled if `entry.status?.status === "disabled"`,
     `entry.status === "disabled"`, `entry.disabled === true`, or the config
     object from `editor.list()` has `disabled === true`.

### 6.2 Per-Turn Signature Evaluation and Reload (`src/plugin/acp/runtime.ts`)

- **Live evaluation per primary turn:** Remove connection-lifetime caching of
  the primary MCP server list (`mcpServersCache`). At the start of every
  primary turn in `establishAndDispatch`, resolve `liveServers = await this.resolveLiveMcpServers()`
  (live `this.mcp.list()` + `maybeAppendBridge(servers)` when bridge is active)
  and compute `liveSig = mcpSignature(liveServers)`. Auxiliary turns always
  receive `[]` (never the catalog and never `opencode-tools`).
- **Session-level applied signature tracking:** Track the last applied
  `mcpSignature` per `(AcpConnection, agySessionId)` alongside `loadedSessions`.
- **Delta turn signature mismatch handling:**
  - When `plan.kind === "delta"` and `mapped` is already in `loadedSet(conn)`:
    - If `appliedSig === liveSig`, proceed with `conn.prompt` directly (zero
      extra RPC overhead).
    - If `appliedSig !== liveSig`:
      1. During Part 2 implementation, run a one-time live probe against
         `/usr/bin/agy` verifying whether calling `conn.loadSession(agySessionId, sessionCwd, ..., liveServers)`
         on an already-loaded session in the same `agy` child replaces its
         active MCP server set.
      2. If `agy` honors in-process `session/load` MCP replacement, execute
         `conn.loadSession(..., liveServers)`, update `appliedSig`, and persist
         the updated `mcpServers` and `mcpSignature` on `commitTurn`.
      3. If `agy` retains the stale MCP set on in-process `session/load` (or if
         `loadSession` fails with a non-notice error), fall back cleanly to
         `replayFresh` (`session/new` with `liveServers` and bounded surviving
         prefix; respawning the connection first only if `agy` caches MCP
         processes per child across `session/new`), guaranteeing that
         `mcp-profiles` enable/disable takes effect on the very next turn
         without restarting OpenCode.
- **Cold reload (`session/load` after restart):** Update `rebuiltMcpServers` to
  pass `liveServers` directly (logging a debug diagnostic when the live set
  differs from the previously recorded `mcpServers`) so newly connected MCP
  servers are never stripped during post-restart `session/load`.

## 7. Stock Compatibility, Security, and Invariants

| Invariant / Requirement | Enforcement Mechanism |
| --- | --- |
| **I1 & I2 (Loop ownership & boundary)** | `agy` keeps its primary loop and built-ins; OpenCode tools enter only via MCP `opencode-tools`; hard denylist blocks built-in duplicates and `execute`. |
| **I3 (Opt-in & allowlist)** | `acp_tool_expose` defaults `false`; empty allowlist injects no bridge server and opens no HTTP listener. |
| **I4 (Permission & target binding)** | Single-gate OpenCode `permission.assert` inside `ctx.session.tool.execute`; ACP-hop auto-allow applies only to primary, allowlisted `opencode-tools/*` with intact target binding. |
| **I5 (Auxiliary isolation)** | Three layers: auxiliary `mcpServers` is always `[]`, auxiliary permissions always cancel, and `POST /tools/call` rejects `isAux === true`. |
| **I6 (Fail closed on stock host)** | `detectSessionToolAPI(ctx.session)` disables generic OpenCode bridging when `ctx.session.tool.execute`/`definitions` are absent; doctor reports unsupported host cleanly. |
| **Deid compatibility** | `PreToolUse` restores placeholders before `opencode-tools` receives arguments (native OpenCode tools see real paths; `subagent` re-enters OpenCode's outbound `deid` pipeline); `PostToolUse` masks text results before `agy` sees them. |
| **Loopback & secret hygiene** | `127.0.0.1:0`, 256-bit bearer token, `timingSafeEqual`, zero token/argument/payload logging. |

## 8. Documentation, Doctor, and Verification Plan

### 8.1 Documentation Updates (Part 2 Commit)

Update in the same commit as implementation to satisfy `doc_drift_check.py`:
- `docs/ARCHITECTURE.md` (tool exposure bridge v2, `LocalToolBridgeServer`,
  `call_mcp_tool` display & suppression, dynamic MCP reload, `ask_question`
  tab/cancel semantics).
- `docs/ACP-AGENTS-OVERLAY.md` (dynamic hybrid subagent policy).
- `docs/SETTINGS.md`, `assets/antigravity.schema.json`, and
  `src/plugin/config/registry.ts` (presets `preset:coding`, `preset:gui`,
  `preset:v1`, namespace wildcards, hard denylist).
- `docs/COMPATIBILITY.md` (host requirement `ctx.session.tool` for generic tool
  bridging and stock fallback behavior).
- `src/plugin/doctor.ts` (report bridge status, host capability support,
  resolved allowlist/preset summary).
- Mark `~/.config/opencode/docs/proposals/drafts/overlay-allow-readonly-subagents.md`
  as absorbed by Spec 1 (`R6`).

### 8.2 Automated Verification

- **Part 1 (`opencode` fork):**
  - New test suite `packages/core/test/tool-execution.test.ts` covering: direct
    tool execution (`subagent`-like), Code Mode namespaced tool execution,
    `tool.execute.before` / `tool.execute.after` hooks, permission denial
    returning `{ status: "error" }`, `NoActiveStep` rejection outside an active
    step, `displayOnly: true` publication without triggering a second LLM step,
    `definitions()` JSON Schema export, and step interruption cancelling an
    in-flight tool.
  - Run `bun run check` from fork root and targeted `bun test` in
    `packages/core` and `packages/plugin` (skipping `packages/desktop` and
    `packages/cli-rs`).
- **Part 2 (`opencode-antigravity-acp`):**
  - Unit and invariant tests covering:
    - `allowlist.ts`: presets (`preset:coding`, `preset:gui`, `preset:v1`),
      namespace wildcards, exact IDs, hard denylist immunity, missing-tool
      silence, `gamepad-list` compatibility.
    - `host-server.ts` & `aggregator.ts`: loopback auth (bad/missing token
      rejected), `GET /tools/list` with `subagent` agent enrichment,
      `POST /tools/call` conversation ID routing across profiles, auxiliary
      rejection, fail-closed when host API absent.
    - `runtime.ts`: ACP-hop auto-allow only for primary allowlisted
      `opencode-tools/*`, non-bridge MCP still prompted, interactive
      `ask_question` `esc` cancel sends `session/cancel` while headless cancel
      stays `{ action: "error" }`, dynamic MCP signature mismatch reload and
      fallback.
    - `tool-display.ts` & `opencode-tool-part-gateway.ts`: `call_mcp_tool`
      mapping (`server`, `tool`, `arguments`), duplicate card suppression for
      bridged `opencode-tools` calls, pre-bridge failure surfacing.
    - `elicitation.ts` & `opencode-form-gateway.ts`: short tab headers (`Q1`,
      `Q2`) + full question in `description` and `# Questions` card.
    - `agy-overlay.ts`: dynamic `buildAgyOverlay` in bridged vs non-bridged
      modes, `< 1,200` tokens across all modes.
    - `opencode-mcp-catalog.ts`: single transform observer, `entry.name` +
      `entry.status.status === "disabled"` + `config.disabled === true`.
  - Run `python3 scripts/verify_pipeline.py --no-cache` (full vitest, typecheck,
    knip, doc drift check). Do not run `npm run build` during an active `agy`
    turn.

### 8.3 Live E2E Acceptance (Owner-Driven on Fork `v2.6.7-fork.6+`)

1. **Subagent / SDD (`R3`, `R4`, `R5`, `R6`):** From a primary `agy` session
   with `acp_tool_expose: true` and `["preset:v1"]`, invoke `subagent`; verify
   `orchestrator` routes the child worker, exactly one native clickable
   `Subagent` card renders (no duplicate `call_mcp_tool` card), and
   `<background-result>` resumes the parent `agy` session on child completion.
2. **Allowlist & single permission gate (`R4`, `R7`):** Invoke a V1 tool (such
   as `worktree_status`, `session_files_status`, or `mcp_status`); verify only
   one OpenCode permission prompt appears and denylisted tools (`read`, `shell`,
   `execute`) are absent and rejected.
3. **Dynamic MCP reload (`R8`):** Toggle an MCP server mid-session via
   `mcp_connect`/`mcp_disable`; verify the next `agy` turn reflects the updated
   MCP server list without restarting OpenCode.
4. **`call_mcp_tool` display & `ask_question` polish:** Call a non-bridged MCP
   tool (`codegraph`) and verify arguments display cleanly without false
   `loop-watchdog` alerts; trigger a multi-question `ask_question` and verify
   short tabs (`Q1`, `Q2`), full question body, and immediate turn stop on `esc`.


