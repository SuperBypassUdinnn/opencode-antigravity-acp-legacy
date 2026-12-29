# Tool Display, Edit Attribution, and Tool Exposure Bridge

Detailed design reference extracted from [ARCHITECTURE.md](../ARCHITECTURE.md). Covers native tool parts, narration fallback, `call_mcp_tool` display, duplicate card suppression, diff metadata, edit attribution, the loopback `LocalToolBridgeServer`, stdio thin proxy, and single-gate ACP-hop auto-allow.

## Tool display: native or narration

`selectToolDisplay` returns native mode (narration forced off) when the host exposes the tool-part capability; otherwise narration mode (`summary`/`full`/`off`) per `acp_tool_narration`. The mapping table affects display only and never forwards OpenCode tool definitions into agy.

In native mode, `SseSynthesizer` gates subsequent text, reasoning, and final `STOP` SSE frames behind a bounded FIFO barrier (`250 ms` default) on the first observation of each tool call that carries a non-empty `toolCallId`/`id`, so post-tool chunks do not overtake `toolPart.start` on the host. Updates to already-started calls, id-less calls, narration mode (even when `onToolObservation` is wired for edit attribution or shadow subagents), and progressive `usage_update` frames bypass the barrier. A timeout only releases the FIFO gate; fallback narration runs strictly when the underlying `onToolObservation` promise resolves `false` or rejects, avoiding duplicate narration alongside a slow native tool card. Non-streaming callers await `flush()` after `onTurnDone()` before reading `chunks()`, and `fail()` cancels barrier timers and drains queued frames immediately.

The mapping table emits canonical TUI display names (`shell`, `read`, `write`, `edit`, `grep`, `glob`, `webfetch`, `websearch`, `subagent`, `todowrite`, `call_mcp_tool`, including agy aliases `view_file`, `write_to_file`, `replace_file_content`, `search_web`, and `read_url_content`), keeps agy-specific tools under their own names with only safe allowlisted fields (`manage_subagents`, `manage_task`, `schedule`, `define_subagent`, `send_message`, `list_resources`, `read_resource`, `run_workflow`, `swarm`; omitting raw `Input`, `Prompt`, `SystemPrompt`, `Message`, `Script`, `Args`, and `brief`), and maps agy's PascalCase `rawInput` keys (`CommandLine`, `Path`, `Content`, `Pattern`, `Query`, `Url`, `Role`, `TypeName`, `Model`, `Action`, `TaskId`, `ConversationIds`, `ServerName`, `ToolName`, `Arguments`) onto the canonical input keys each renderer reads. For `call_mcp_tool`, `redactInput` preserves `server`, `tool`, and `arguments` while bounding oversized serialized `arguments` to 2048 characters with an ellipsis and replacing unserializable values with a placeholder.

Tool output joins both flat `{ type: "text", text }` chunks and agy's nested `{ type: "content", content: { type: "text", text } }` blocks; when `content` is absent, `SseSynthesizer` forwards `rawOutput` (falling back to `output`) on `AcpToolCallObservation` and the tool-part gateway extracts text/content or bounded JSON (capped at 8192 characters) so tools that send `rawOutput` or `output` without `content` still render readable output.

> Upstream wire limitation (`agy` 1.6.4, captured 2026-12-29): completed `tool_call_update` frames for `manage_task` and `search_web` arrive once with only `["sessionUpdate","toolCallId","name","args","status","kind","title","rawInput"]` (`content`, `rawOutput`, and `output` all absent), and `edit_file` arrives with a `{ type: "diff", path, newText, oldText }` content block plus `rawOutput: {}` and no text block. Those cards legitimately render `(no output)` in the text slot (while `edit_file` diffs render through `metadata.files[]`).

Unmapped tools keep their own name with all input redacted.

## Duplicate bridged card suppression

When `createOpencodeToolPartGateway` is given `bridgedTools: { enabled: true, tracker? }`, `call_mcp_tool` observations targeting `opencode-tools` (`ServerName` or canonical `server`) for host tools (excluding direct local capabilities such as `gamepad-list`, which never publish a native OpenCode tool part) suppress duplicate cards because `ctx.session.tool.execute` publishes the native tool part:

- Non-failure statuses (`in_progress`, `pending`, unknown, `completed`) return `true` with no `toolPart.start`/`complete` calls and no narration fallback.
- Terminal `completed` consumes the corresponding `tracker` entry so later pre-bridge failures for the same tool name cannot match a stale record.
- Terminal failures (`failed`, `error`, `cancelled`/`canceled`) return `true` only when `tracker.consumeHandled(sessionID, toolName)` confirms the host bridge already received the call; pre-bridge failures still call `toolPart.fail`.
- Because agy may split a call across a full `tool_call` frame and sparse `tool_call_update` frames, the gateway tracks bridged `toolCallId -> innerToolName` in a bounded per-gateway map (FIFO evicted at 256 entries); terminal statuses clear the entry.

When `bridgedTools` is absent or disabled, `opencode-tools` calls render normally; local capabilities, non-bridged MCP calls, and `read_file` observations for `<gemini-dir>/antigravity-cli/mcp/opencode-tools/*.json` always render normally.

## Diff metadata and per-session workdir

For completed edit-family tool calls (`diff: true` in `AGY_TO_NATIVE`), the tool-part gateway calls `buildDiffMetadata` to construct `metadata.files[]` (`type`, `relativePath`, `filePath`, `patch`, `additions`, `deletions`) from agy's `{ type: "diff", path, oldText?, newText? }` content blocks as a minimal unified diff: an LCS line diff (no external library) emits one or more hunks with at most three context lines and truthful per-hunk and total counts; added files render `--- /dev/null` with `@@ -0,0 +1,N @@` and emptied files `@@ -1,N +0,0 @@`; identical texts produce no metadata. Inputs over 2000 lines per side fall back to the whole-file single hunk to bound diff table memory. Paths inside the session workspace are relativized for display so patch headers do not carry `a//home/...`.

The agy workdir is per session: the transport resolves the OpenCode session's project directory through `cwdForSession` (fail-open) and passes it to the runtime as the `session/new` cwd for fresh, fork, and restore establishment paths. The agy child process cwd stays the plugin host location, and sessions without a resolvable directory keep the previous behavior.

## Edit attribution observations (P-20261227-01)

agy executes file tools itself, so ACP-runtime edits never pass through OpenCode's `tool.execute.before` hooks. The transport therefore offers every tool observation to an `EditAttributionBridge` (`ports.ts`). `opencode-edit-attribution.ts` records one content-free JSONL line per write/edit-family observation (session id, timestamp, tool call id, display tool, status, and observed file paths only, never file contents) under `<stateDir>/edit-attribution/<sanitized session id>.jsonl`. Turns without a session header, unknown tool names, and pathless observations are skipped. Appends are serialized per writer with size-based trimming, and failures demote to debug diagnostics. The bridge is independent of the tool-part capability and records in narration mode too. Journals carry restored paths (deid inbound restore covers `rawInput`).

## Tool exposure bridge and invariant guardrails

`src/plugin/expose/**` performs no permission handling and registers no native inference surface (`ctx.tool.transform`, `ctx.aisdk`, provider-stream hooks); `session/request_permission` is handled only through the gateway in `src/plugin/acp/runtime.ts`, `AUX_PERMISSIONS_DENY` covers `mcp(*)` for auxiliary sessions, and the aggregator error path fails with a bounded `CapabilityError` instead of hanging.

### Allowlist and hard denylist (`src/plugin/expose/allowlist.ts`)

Enforces empty-list fail-closed exposure (I3), supports exact ids/unambiguous names, `<namespace>:*` wildcards, and presets (`preset:coding`, `preset:gui`, `preset:v1`), ignores uninstalled entries silently, and applies a non-overridable `HARD_DENYLIST` (`read`, `write`, `edit`, `patch`, `shell`, `grep`, `glob`, `question`, `todowrite`, `execute`, `file_diff`, `cancel`) even when explicitly listed or matched by wildcard/preset (I1/I2).

### Shared guards (`src/plugin/expose/guards.ts`)

Provides `isRecord` and `nonEmptyString` reused by `aggregator.ts`, `bridge.ts`, `host-server.ts`, `runtime.ts`, and `src/v2.ts` without host dependencies.

### Loopback host bridge (`src/plugin/expose/host-server.ts`)

`detectSessionToolAPI(session)` fails closed unless `session.tool.execute` and `session.tool.definitions` are both functions. `startLocalToolBridgeServer` binds `127.0.0.1:0` with a 256-bit random hex bearer token verified via `timingSafeEqual` (401 on missing/wrong/wrong-length tokens, 404 on unknown paths, 405 on wrong methods) and never logs tokens, tool arguments, or payloads.

- `GET /tools/list` returns `{ tools }` filtered by `filterExposedTools`, enriches `subagent` with non-primary/non-hidden entries from `listAgents`, and appends explicitly allowlisted `CAPABILITIES` entries.
- `POST /tools/call` decomposes validation and dispatch into `authorizeBridgeCall`, `handleLocalCapabilityCall`, and `handleSessionToolCall`: enforces a 2 MiB JSON body cap (413/400), resolves `meta["antigravity.google/conversation_id"]` across live profile stacks via `ProfileRuntimeManager.resolveSessionContext` and `AcpRuntime.resolveSessionContext` (tracking auxiliary sessions in `auxAgySessionIds`), rejects missing/unknown/auxiliary sessions and non-allowlisted/denylisted tools with 403, executes local capabilities directly, or marks the bounded per-session FIFO `BridgedCallTracker` (cap 64) before calling `sessionTool.execute` and mapping completed/error/thrown outcomes to MCP `{ content, isError }`.

### Stdio thin proxy (`src/plugin/expose/aggregator.ts`, `src/plugin/expose/bridge.ts`)

When both `bridgeUrl` and `bridgeToken` are non-empty, `buildBridgeEntry` expands allowlist tokens via `expandAllowlistTokens`, strips `HARD_DENYLIST` entries, returns `null` if nothing remains, and emits `opencode-tools` with `ACP_TOOL_EXPOSE_ALLOWLIST`, `ACP_TOOL_BRIDGE_URL`, and `ACP_TOOL_BRIDGE_TOKEN`. When either credential is absent or empty, it fails closed to local-only `normalizeAllowlist` (so presets and OpenCode tool tokens return `null`, while explicit `gamepad-list` still builds a standalone descriptor).

In proxy mode (`ACP_TOOL_BRIDGE_URL` and `ACP_TOOL_BRIDGE_TOKEN` both non-empty), `tools/list` sends `GET <bridgeUrl>/tools/list` with `Authorization: Bearer <token>` (failing closed to `{ tools: [] }` on HTTP/network/parse errors) and `tools/call` forwards `{ name, arguments, meta: params._meta }` to `POST <bridgeUrl>/tools/call` (returning `{ content: [{ type: "text", text }], isError: true }` on errors without crashing the stdio loop). `server/discover` returns JSON-RPC `-32601` and `initialize` reports `2025-11-25`.

### Single-gate ACP-hop auto-allow (`src/plugin/acp/runtime.ts`)

`toolExposure` on `AcpTransportConfig` and `AcpRuntimeOptions` accepts `{ enabled, allowlist, bridgeUrl?, bridgeToken?, isToolPermitted? }`, forwarded through `ProfileRuntimeManager.createStack` into each stack's `AcpRuntime`. `maybeAppendBridge` logs only counts and `bridgeActive` (never tokens, URLs, or allowlist entries).

In `handleServerRequest` (`session/request_permission`), the runtime immediately selects `allow_once` via `selectPermissionOption(request.options, "allow")` without calling `permission.request` only when all five conditions hold: (1) primary session only, (2) `toolExposure.enabled === true` with non-empty `bridgeUrl`/`bridgeToken` and a non-null `buildBridgeEntry`, (3) `request.toolName === "call_mcp_tool"` with `args.ServerName === "opencode-tools"` and a non-empty unpadded string `args.ToolName`, (4) inner `ToolName` is outside `HARD_DENYLIST` and passes `isToolPermitted(toolName)` when provided (strictly checking `exposedToolIds` in `src/v2.ts`; throwing fails closed) or `isToolAllowlisted` by default, and (5) a selectable `allow_once` option is offered. All other calls remain gated through `permission.request`, preserving target-binding mutation cancellation.

### Plugin setup wiring (`src/v2.ts`, `src/plugin/doctor.ts`)

`setup(ctx)` registers `ctx.mcp.transform` once and caches the latest editor entries across `acpMcp.list()` calls (disposing all registrations on `cleanup()`, logging dispose failures via `onDiagnostic("debug", ...)`). It feature-detects `ctx.session.tool.{execute,definitions}` via `detectSessionToolAPI(ctx.session)`, creates one `BridgedCallTracker`, starts a single loopback `LocalToolBridgeServer` when `acp_tool_expose` is true, allowlist is non-empty, and `sessionToolAPI` is present (`bridgeServer.close()` runs during `cleanup()`), wires `listBridgeAgents(ctx.agent)`, wires `bridgedTools` into `createOpencodeToolPartGateway`, and refreshes `exposedToolIds` in the `context` hook to select Mode A or Mode B dynamically via `buildAgyOverlay` (failing closed to `AGY_OVERLAY_TEXT`). `collectDoctorReport` exposes `hostToolExecuteSupported`, active `presets`, and a stock-host diagnostic notice when OpenCode tool allowlist entries are configured without `ctx.session.tool`.
