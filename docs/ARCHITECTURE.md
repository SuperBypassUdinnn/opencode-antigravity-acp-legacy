# Architecture Guide

OpenCode plugin for Google Antigravity over the Agent Client Protocol (ACP). The
plugin has a single inference path through Google's official `agy` binary over
ACP. Credentials, token refresh, model catalog, tools, and the conversation loop
belong to `agy`. The native fetch interceptor, OAuth flow, request
transformation, account rotation, and `google_search` are removed.

## Overview

Every source and test file opens with the standardized architecture header
(`Purpose`, `Data & Logic Flow`, `Key Components`) required by the scaffold
governance audit; the per-module responsibilities documented below remain the
canonical map.

The OpenCode host loads `opencode-antigravity-acp` (`src/v2.ts`, entrypoint
`index.ts`). On setup the plugin registers the `antigravity-acp` provider with
ACP model hooks, a context hook, an ACP SDK hook, tool-part capability
detection, and disposal. There is no native Google provider, no `ctx.integration`,
no `ctx.tool.transform`, no native model transforms, and no Google SDK hook.

Every model request flows through `ProfileRequestRouter`, which reads the
`x-opencode-session-id` header, binds an unmapped session to the current default
profile, and dispatches to that profile's lazy ACP stack (`AcpTransport` +
`AcpRuntime`). When `acp_tool_expose` is on with a non-empty allowlist,
`resolveLiveMcpServers` appends a single `opencode-tools` bridge MCP server (the
allowlist baked into its environment) to each primary turn's live resolved list
(auxiliary turns always receive `[]`), so agy sessions see current bridged
capabilities. Each profile runs `agy acp` with its
own `$HOME`, so two profiles never share credential state, runtime children,
conversation mapping, health state, or auxiliary sessions.

## Module Structure

```
src/
├── v2.ts                    # OpenCode V2 plugin registration & lifecycle (ACP only)
├── index.ts                 # Package entrypoint, exports AntigravityV2Plugin
├── tui.ts                   # /antigravity and /ag dashboard plugin
├── tui/panels.ts            # Dashboard areas and formatting helpers
├── tui/view.tsx             # OpenTUI JSX dialog render adapter (box/text element)
├── release-invariants.test.ts
├── shims.d.ts
└── plugin/
    ├── acp/
    │   ├── agent-presence.ts        # agy CLI presence/version probe
    │   ├── agy-overlay.ts           # dynamic hybrid subagent overlay builder (Modes A/B)
    │   ├── aux-guard.ts             # S7 auxiliary tool execution guard
    │   ├── catalog.ts               # static ACP model catalog (agy 1.6.0 verified)
    │   ├── child-registry.ts        # process-global cap on agy acp children
    │   ├── child-monitor.ts         # child lifecycle monitoring
    │   ├── connection.ts            # AcpConnection: spawn, ndjson, 60s cap, 16MB frame
    │   ├── dialect.ts               # AcpNotice classification (tos/verification/license)
    │   ├── elicitation.ts           # agy elicitation to OpenCode form mapping
    │   ├── host/
    │   │   ├── opencode-edit-attribution.ts  # content-free edit observation journals (P-20261227-01)
    │   │   ├── opencode-shadow-subagent.ts   # shadow external child sessions for agy subagents (option 3b)
    │   │   ├── agy-subagent-reporter.ts      # executable agy hook reporter for subagent events (option 3b)
    │   │   ├── subagent-reporter-provision.ts # subagent-reporter bundle provisioning + gemini root resolution
    │   │   ├── opencode-form-gateway.ts
    │   │   ├── opencode-mcp-catalog.ts
    │   │   ├── opencode-permission-gateway.ts
    │   │   ├── opencode-prompt-policy.ts
    │   │   ├── opencode-session-identity.ts
    │   │   ├── opencode-session-store.ts
    │   │   └── opencode-tool-part-gateway.ts
    │   ├── mcp-mirror.ts            # mirror OpenCode MCP servers into agy sessions
    │   ├── model-families.ts        # model family grouping and tier resolution
    │   ├── model-limits.ts          # ACP-owned model context limits
    │   ├── model-windows.ts         # ACP base context windows
    │   ├── permission-map.ts        # permission option selection (single-use only)
    │   ├── ports.ts                 # shared ACP types
    │   ├── prompt-policy.ts         # trims OpenCode-only guidance, appends agy overlay
    │   ├── runtime.ts               # AcpRuntime: turn loop, session map, fresh compaction reset, serialization queue
    │   ├── session-map.ts           # AcpSessionMap: checkpoint-aware fresh compaction and prefix-aware commit
    │   ├── synthesizer.ts           # AcpSynthesizer: SSE frames, occupancy-derived usage, tool observations
    │   ├── tool-display.ts          # native tool parts vs text narration mapping
    │   ├── transport.ts             # AcpTransport: SSE fetch to agy acp
    │   ├── testing/fake-agy.ts      # fake agy for integration tests
    │   │                             # test doubles are typed without loophole casts (no `| any` unions)
    │   ├── turn-usage.ts            # prompt estimate and occupancy-derived turn usage resolution
    │   ├── types.ts
    │   └── verified-window.ts
    ├── compaction/
    │   ├── alignment.ts             # AGY_DEFAULT_COMPACTION_TOKENS etc., deriveCompactionPlan
    │   ├── override.ts              # parseCompactionOverride, validateCompactionOverride
    │   └── soft-errors.ts           # detectSoftFailure, versioned pattern registry
    ├── config/
    │   ├── index.ts                 # config module surface
    │   ├── loader.ts                # loadConfigState, loadConfig, getUserConfigPath
    │   ├── registry.ts              # SETTINGS registry, SettingDefinition, settingDefinition
    │   ├── schema.ts                # AntigravityConfigSchema, DEFAULT_CONFIG
    │   ├── models.ts / models-v2.ts # model config helpers
    │   ├── updater.ts / updater-v2.ts
    │   └── writer.ts                # writeUserConfig, withPluginLock, backupPrivateFile
    ├── dashboard-rpc.ts             # AntigravityDashboardRpc methods
    ├── doctor.ts                    # collectDoctorReport
    ├── logger.ts                    # createLogger
    ├── migration/legacy-accounts.ts # legacy account backup and purge
    ├── paths.ts                     # resolvePluginPaths
    ├── profiles/
    │   ├── auth.ts                  # createAgyAuthService (status/login)
    │   ├── command-runner.ts        # runCommand
    │   ├── dotfiles.ts              # dotfile allowlist, buildProfileEnvironment
    │   ├── health.ts                # ProfileHealthService, notice benching
    │   ├── home.ts                  # ensureAuxHome, prepareNamedProfileHome, inspectProfileOwnership
    │   ├── quota.ts                 # QuotaService, parseAgyUsageJson
    │   ├── router.ts                # ProfileRequestRouter
    │   ├── runtime-manager.ts       # ProfileRuntimeManager, per-profile stacks
    │   ├── service.ts               # ProfileService (CRUD, bindings)
    │   └── store.ts                 # SessionProfileStore
    ├── deid/
    │   ├── contract.ts        # Neutral capability and decision types (host-free)
    │   ├── vault.ts           # Vendored read-only vault core: loadVaultFrom is the single vault reader; loadVault delegates to it
    │   ├── transform.ts       # Vendored DeidEngine (buildEngine, pseudonymize/restore)
    │   ├── secrets.ts         # Vendored secret span detection and prefix compilation
    │   ├── secret-state.ts    # Vendored append-only secret shape store
    │   ├── engine-host.ts     # Host engine lifecycle: vault detection, shim state merge, fail-closed errors
    │   ├── outbound.ts        # Outbound transform: system prompt and contents masking for ACP turns
    │   ├── inbound.ts         # Inbound transform: display-side restore of masked session updates plus the cross-chunk placeholder restorer
    │   ├── scan.ts            # Strict-mode inbound scanner: restore-first with protected-span exclusion and non-placeholder marker masking
    │   ├── shape-patterns.ts  # Shared placeholder-shape regex sources and fresh matcher factories
    │   ├── strict-settings.ts # Pure strict-mode defaults, posture projection, and list normalization
    │   ├── strict-watch.ts    # Counter-only shim heartbeat watcher for strict mid-session failure diagnostics
    │   ├── shim-core.ts       # Pure PreToolUse/PostToolUse decisions plus heartbeat records
    │   └── shim.ts            # Executable shim entry: stdin JSON in, decision JSON out
    ├── expose/                    # tool-exposure bridge: capability adapters, V1 allowlist matcher/presets/hard denylist, loopback LocalToolBridgeServer, stdio MCP aggregator (entry-guarded, allowlist from env), bridge entry builder
    │   ├── capabilities/          # CapabilityAdapter contract + gamepad-list JSONL client over the gamepadd socket; socket errors report "connect" pre-connect and "call" once connected
    │   ├── allowlist.ts           # HARD_DENYLIST, ALLOWLIST_PRESETS (preset:coding, preset:gui, preset:v1), expandAllowlistTokens, isHardDenylisted, isToolAllowlisted, filterExposedTools
    │   ├── host-server.ts         # LocalToolBridgeServer (127.0.0.1:0, bearer token), detectSessionToolAPI, createBridgedCallTracker
    │   ├── aggregator.ts          # runAggregator: thin stdio proxy to LocalToolBridgeServer when ACP_TOOL_BRIDGE_URL/TOKEN are set, else local CAPABILITIES server
    │   └── bridge.ts              # buildBridgeEntry: opencode-tools stdio descriptor injecting expanded non-denylisted allowlist and optional bridge env vars
    ├── settings-service.ts          # SettingsService (list/save/migrate)
    └── startup.ts                   # runStartup
```

## Key Design Patterns

### 1. Single ACP inference path

All model requests go through `agy acp`. The plugin performs zero direct requests
to Google endpoints. The only client Google observes is `agy` with its own OAuth
login (`agy login`). Model availability depends on the agy presence probe only;
per-profile benches are enforced at request time.

### 2. Profile-isolated runtimes

`ProfileRuntimeManager` creates one lazy `ProfileStack` (transport + runtime)
per profile. Each stack is constructed with a profile-specific `spawnEnv`
(`HOME=<profile home>`, `AGY_CLI_DISABLE_AUTO_UPDATE=true`, blocked variables
removed) and a namespaced `createOpencodeSessionStore(ctx.storage, profile.id)`.
The global child registry caps concurrent `agy acp` children at
`acp_max_concurrent_children` (default 4).

### 3. Session binding and profile resolution

`ProfileRequestRouter.fetch` reads `x-opencode-session-id`, binds an unmapped
session to the current default profile, dispatches to that profile's stack only,
and leaves requests without a session header on the builtin default without
persisting. Session bindings persist in `ctx.storage` under
`acp/session/<namespace>/<keyID>` via `SessionProfileStore`. `resolveForSession`
keeps an existing binding after the default changes; on a missing or stale
binding it removes the stale binding, binds the current default, and calls
`onDiagnostic`.

### 4. Persistent notice benching

TOS, verification, and license notices bench the profile immediately. The bench
is persisted in `ctx.storage` under `profile/health`, checked before spawning or
dispatching to a profile, and clears only through explicit `retry after review`
(`ProfileHealthService.retryAfterReview`), which disposes that profile stack and
clears its stale session records. Auth, quota, and security notices do not bench.

### 5. Full context windows and OpenCode-managed compaction

`acpModelLimits(modelId)` advertises each model's full base context window and
output limit directly from `ACP_BASE_WINDOWS` / `ACP_FALLBACK_WINDOW` (e.g.,
`1,048,576` for 1M models). Compaction is governed solely by OpenCode's own
compaction configuration. `AGY_CLI_AUTO_COMPACT_OVERRIDE` is never injected into
`agy`, and any inherited host value is stripped from `spawnEnv`. The legacy
`acp_auto_compact_override` key is retired in `OBSOLETE_CONFIG_KEYS` (existing
files load with a `legacy-key` diagnostic and drop the key on explicit save or
migration).

### 6. Session-map commit on success

`AcpSessionMap` commits only the delivered prefix on establishment (`replayFresh`,
respawned load). The current user message is committed only in post-prompt
bookkeeping on success; any prompt failure leaves the mapping unchanged or
invalidated, never advanced.

Any history divergence, revert, regenerate, or truncation (`lcp < stored.length`
or `contents.length <= lcp`) selects `replayFresh` (`session/new` plus a bounded
surviving prefix) instead of ACP `session/fork`, so reverted turns never leak
from the old session tip. Non-image `inlineData` attachments (such as
`application/pdf`) are encoded as ACP `{ type: "resource", resource: { uri,
mimeType, blob } }` embedded blobs while `image/*` stays `{ type: "image" }`;
registered `antigravity-acp` models advertise `"pdf"` alongside `"text"` and
`"image"` in `capabilities.input` so OpenCode Core forwards PDF bytes instead
of replacing them with an unsupported-input error message. Oversized `resource`
blobs are dropped whole during bounded prefix replay rather than truncated
into invalid partial payloads.

A new or changed OpenCode compaction checkpoint at `contents[0]` produces
`freshCompaction`: the runtime establishes a fresh agy session, sends the full
post-compaction contents untrimmed, and commits and persists the new mapping
only after prompt success. A failed fresh session or prompt leaves the prior
mapping in place and the next turn retries. Continuation after a committed
checkpoint is a normal delta, while non-checkpoint divergence still forks.

When handing OpenCode history to a fresh or replayed ACP session,
`geminiPartsToAcpBlocks` serializes historical `functionCall`,
`functionResponse` (emitting nested `inlineData` attachments as separate image
blocks rather than inlining base64 into JSON), `fileData`, and any unrecognized
non-text Gemini part shapes into tagged text blocks (`[tool_call]`,
`[tool_result]`, `[tool_file]`, `[tool_part]`) instead of silently dropping
them. `filterReasoningParts` strips `thoughtSignature` from non-text content
parts (`functionCall`, `functionResponse`, `inlineData`, `fileData`) so Gemini
3 replay signatures such as `skip_thought_signature_validator` do not cause
historical tool calls or media to be discarded. Session records carry an
optional `fingerprintVersion` (`1` = legacy text/image-only formula, `2` =
includes serialized tool parts): restored legacy records without
`fingerprintVersion` default to `1` so active sessions keep matching stored
fingerprints without spurious forks, while fresh sessions commit `2`.

Session residency is tracked per `AcpConnection` via `WeakMap` sets
(`loadedSessions`, plus per-connection `appliedConfig` and
`appliedMcpSignature`), rather than a single runtime-wide respawn boolean.
Primary and auxiliary connections never share or clear each other's load,
config, or MCP signature state. On a respawned connection (or whenever another
session ran first), every persisted session missing from that connection's
`loadedSessions` runs `session/load` with the live MCP server list before
`session/prompt`; when a primary session is already loaded and its live MCP
signature drifts from `appliedMcpSignature`, the runtime reloads it via
in-process `session/load` with the live list (falling back to `replayFresh` on
non-notice errors). A failed `session/load` removes the record under its
namespaced `keyID` (not the bare OpenCode session id) before replaying fresh,
and a `-32002` / `Session not found` rejection from `session/prompt` evicts
that session id from the active connection's `loadedSessions` so the next turn
reloads it instead of repeating a bare prompt.

### 7. Single-use permission replies

`selectPermissionOption` returns only `allow_once`/`reject_once` matches;
`allow_always`/`reject_always` are never selected. A decision with no single-use
option resolves to cancellation. Concurrent permission requests from parallel
tool calls are tracked independently by request id and bound to updates by
`toolCallId`. A target change on a pending permission's own tool call fails
closed: that permission is answered `cancelled` and its tool part fails, while
sibling tool calls stay unaffected.

### 8. Tool display: native or narration

`selectToolDisplay` returns native mode (narration forced off) when the host
exposes the tool-part capability; otherwise narration mode
(`summary`/`full`/`off`) per `acp_tool_narration`. The mapping table affects
display only and never forwards OpenCode tool definitions into agy.

In native mode, `SseSynthesizer` gates subsequent text, reasoning, and final
`STOP` SSE frames behind a bounded FIFO barrier (`250 ms` default) on the first
observation of each tool call that carries a non-empty `toolCallId`/`id`, so
post-tool chunks do not overtake `toolPart.start` on the host. Updates to
already-started calls, id-less calls, narration mode (even when
`onToolObservation` is wired for edit attribution or shadow subagents), and
progressive `usage_update` frames bypass the barrier. A timeout only releases
the FIFO gate; fallback narration runs strictly when the underlying
`onToolObservation` promise resolves `false` or rejects, avoiding duplicate
narration alongside a slow native tool card. Non-streaming callers await
`flush()` after `onTurnDone()` before reading `chunks()`, and `fail()` cancels
barrier timers and drains queued frames immediately.

The mapping table emits the canonical TUI display names (`shell`, `read`,
`write`, `edit`, `grep`, `glob`, `webfetch`, `websearch`, `subagent`,
`todowrite`, `call_mcp_tool`, including agy aliases `view_file`,
`write_to_file`, `replace_file_content`, `search_web`, and `read_url_content`),
keeps agy-specific tools under their own names with only safe allowlisted
fields (`manage_subagents`, `manage_task`, `schedule`, `define_subagent`,
`send_message`, `list_resources`, `read_resource`, `run_workflow`, `swarm`;
omitting raw `Input`, `Prompt`, `SystemPrompt`, `Message`, `Script`, `Args`,
and `brief`), and maps agy's PascalCase `rawInput` keys (`CommandLine`, `Path`,
`Content`, `Pattern`, `Query`, `Url`, `Role`, `TypeName`, `Model`, `Action`,
`TaskId`, `ConversationIds`, `ServerName`, `ToolName`, `Arguments`) onto the
canonical input keys each renderer reads, so specialized cards render instead
of the generic fallback. For `call_mcp_tool`, `redactInput` preserves `server`,
`tool`, and `arguments` while bounding oversized serialized `arguments` to
2048 characters with an ellipsis and replacing unserializable values with a
placeholder, so non-bridged MCP calls (such as `codegraph` or `memory`) keep
meaningful display input without risking unbounded payloads. Tool output joins both flat `{ type: "text", text }` chunks and agy's nested
`{ type: "content", content: { type: "text", text } }` blocks; when `content`
is absent, `SseSynthesizer` forwards `rawOutput` (falling back to `output`) on
`AcpToolCallObservation` and the tool-part gateway extracts text/content or
bounded JSON (capped at 8192 characters) so tools that send `rawOutput` or
`output` without `content` still render readable output. Live wire capture on
`agy` 1.6.4 (2026-12-29) confirmed an upstream limitation where completed
`tool_call_update` frames for `manage_task` and `search_web` arrive once with
only `["sessionUpdate","toolCallId","name","args","status","kind","title","rawInput"]`
(`content`, `rawOutput`, and `output` all absent), and `edit_file` arrives with
a `{ type: "diff", path, newText, oldText }` content block plus `rawOutput: {}`
and no text block; those cards therefore legitimately render `(no output)` in
the text slot (while `edit_file` diffs still render through `metadata.files[]`).
Unmapped tools keep their own name with all input redacted.

When `createOpencodeToolPartGateway` is given `bridgedTools: { enabled: true,
tracker? }`, `call_mcp_tool` observations targeting `opencode-tools`
(`ServerName` or canonical `server`) for host tools (excluding direct local
capabilities such as `gamepad-list`, which never publish a native OpenCode
tool part) suppress duplicate cards because `ctx.session.tool.execute`
publishes the native tool part: non-failure statuses (`in_progress`, `pending`,
unknown, `completed`) return `true` with no `toolPart.start`/`complete` calls
and no narration fallback, terminal `completed` consumes the corresponding
`tracker` entry so later pre-bridge failures for the same tool name cannot
match a stale record, and terminal failures (`failed`, `error`,
`cancelled`/`canceled`) return `true` only when
`tracker.consumeHandled(sessionID, toolName)` confirms the host bridge already
received the call (pre-bridge failures with a missing tracker, empty inner tool
name, or unmatched tracker entry still call `toolPart.fail`). Because agy may
split a call across a full `tool_call` frame (name + rawInput) and sparse
`tool_call_update` frames (only `toolCallId` + status), the gateway tracks
bridged `toolCallId` -> inner tool name in a bounded per-gateway map (FIFO
evicted at 256 entries) so sparse updates match the same call; terminal statuses
clear the entry. When `bridgedTools` is absent or disabled, `opencode-tools`
calls render normally; local capabilities, non-bridged MCP calls, and
`read_file` observations for `<gemini-dir>/antigravity-cli/mcp/opencode-tools/*.json`
always render normally.

For completed edit-family tool calls (`diff: true` in `AGY_TO_NATIVE`), the
tool-part gateway calls `buildDiffMetadata` to construct `metadata.files[]`
(`type`, `relativePath`, `filePath`, `patch`, `additions`, `deletions`) from
agy's `{ type: "diff", path, oldText?, newText? }` content blocks as a minimal
unified diff: an LCS line diff (no external library) emits one or more hunks
with at most three context lines and truthful per-hunk and total counts; added
files render `--- /dev/null` with `@@ -0,0 +1,N @@` and emptied files
`@@ -1,N +0,0 @@`; identical texts produce no
metadata. Inputs over 2000 lines per side fall back to the Phase 2b
whole-file single hunk to bound the diff table memory. Paths inside the session
workspace are relativized against that workspace for display, so patch headers
do not carry the `a//home/...` double-slash form. When agy sends no usable diff
block (or the tool is not in the edit family), `complete()` runs without
`metadata` so nothing is fabricated. The narration fallback is unchanged.

The agy workdir is per session (Phase 2c): the transport resolves the OpenCode
session's project directory through `cwdForSession` (host session surface,
fail-open) and passes it to the runtime, which uses it as the `session/new` cwd
for that session's fresh, fork, and restore establishment paths. The agy child
process cwd stays the plugin host location, and sessions without a resolvable
directory keep the previous behavior. A live probe confirmed agy honors the
`session/new` cwd over its process cwd, so no per-location child multiplexing
is needed.

#### Edit attribution observations (P-20261227-01)

agy executes file tools itself, so ACP-runtime edits never pass through
OpenCode's `tool.execute.before` hooks and the attribution plugins see nothing.
The transport therefore also offers every tool observation to an
`EditAttributionBridge` (ports.ts). The OpenCode adapter
(`opencode-edit-attribution.ts`) records one content-free JSONL line per
write/edit-family observation — session id, timestamp, tool call id, display
tool, status, and the observed file paths only, never file contents — under
`<stateDir>/edit-attribution/<sanitized session id>.jsonl`. The sink is scoped:
turns without a session header are never recorded, unknown tool names and
pathless observations are skipped, appends are serialized through a per-writer
queue with size-based trimming, and every sink failure demotes to a debug
diagnostic so attribution can never break turns, display, or narration. The
bridge is independent of the tool-part capability and records in narration mode
too. Journals are written asynchronously (fire-and-forget), so consumers poll
rather than assume synchronous visibility. Journals carry restored paths: the
deid inbound restore covers `rawInput`, so paths the model echoed in masked
form are journaled as the real filesystem paths the claim registry needs.
Consumers (the session-files/worktree-session attribution layer) read
these journals as a fallback when their `OPENCODE_SESSION_ID` path yields
nothing; the registry format and pre-commit hooks are unchanged.

### 9. Auxiliary session isolation

`title`, `compaction`, and `generate` requests run in isolated agy ACP sessions
per function, persist separate ACP sessions, execute no tools, and fail locally
without provider or profile fallback when `acp_aux_requests` is `skip`. The
`AuxiliaryToolGuard` enforces tool-free auxiliary turns (S7 mechanism).

### 10. Doctor report pagination

The dashboard renders long doctor reports with non-letter pagination actions,
so callers move between pages with explicit next/previous controls instead of
relying on a host that maps letter keys to pages.

### 12. Config v2 provenance

`loadConfigState` parses each present key against its registry schema, merges
defaults then user then project, skips user-only keys from project config, and
reports diagnostics (`invalid-json`, `invalid-value`, `legacy-key`,
`unknown-key`, `user-only-ignored`, `invalid-profile-reference`,
`profile-limit-exceeded`) without auto-rewriting. Explicit writes go through
`writeUserConfig` (atomic rename, mode `0600`, `0700` backup dir).

### 13. Connection setup cap

`AcpConnection.spawn` bounds the initialize handshake with an abortable
`SETUP_TIMEOUT_MS` (60 seconds). The same cap covers session establishment:
`session/new`, `session/load`, and `session/fork` are sent through
`requestCapped`, which applies the 60-second timeout and kills the agy child on
timeout so a stalled setup cannot leave an orphaned process.

### 14. Headless question delivery

agy 1.6.0 emits `ask_question` as a tool call plus an `elicitation/create`. In
headless turns the plugin rejects the elicitation (no client to answer it), and
agy 1.6.0 can then leave the tool call pending instead of falling back on its
own. A turn is pre-classified as headless when the `x-opencode-client` header
is absent or the host exposes no form bridge (`ctx.session.form`). `opencode
run` is not identified by the request header and the server's form bridge
always exists, so the gateway tags forms with `metadata.kind = "question"`; the
non-interactive run client auto-cancels the form with its fixed cancellation
message, and the gateway maps that cancellation to an elicitation error so agy
falls back to its numbered text question. The runtime detects the pending
headless `ask_question` tool call and completes it through a client-to-server
`session/update` (`AcpConnection.notifyToolCallUpdate`), so agy proceeds,
delivers the question text to the user, and ends the turn cleanly. Interactive elicitation is host-aware (`supportsInteractiveAcpForms`): on fork
hosts exposing `ctx.session.toolPart` or a `-fork.<N>` version at or after
`2.6.7-fork.2` (including newer fork rebases such as `2.6.8-fork.1`), forms wait
without a timeout until the user replies or cancels, the event stream ends,
`cancelAll` runs, or the plugin disposes. Stock OpenCode hosts without form
event support report `formsAvailable: false` and fall back immediately to agy's
numbered text question. `formWaitTimeoutMs` remains optional for tests. An ordinary interactive user cancellation answers `cancel` and immediately
sends a `session/cancel` JSON-RPC notification (`AcpConnection.cancelSession`)
so agy stops the active turn; headless auto-cancels and other errors respond
with a JSON-RPC error without sending `session/cancel`, so agy falls back to
its numbered text question. `ask_question` maps to the native `question` tool card in
`src/plugin/acp/tool-display.ts`, and accepted form replies pass
`input.questions`, `metadata.answers`, and formatted `Q:/A:` fallback `output`
from `opencode-form-gateway.ts` into `opencode-tool-part-gateway.ts`, using
`field.description ?? field.title ?? field.key` for both pending `peekQuestions`
and settled `consumeAnswer` cards so full question text is shown instead of
short tab headers.
`update_steps` maps to the native `todowrite` card, normalizing `steps`
(array or JSON string) to `{ todos: [{ content, status }] }` with ASCII
checklist fallback output.

Interactive questions map agy's `requestedSchema` to OpenCode form fields in
`src/plugin/acp/elicitation.ts`: `oneOf` option lists and array `anyOf` lists
become option fields, and a plain string companion property keyed
`<question>_other` is folded into its options field as the inline custom row
(`custom: true`) so the write-in answer stays on the same question screen.
Schema `description` values are preserved on mapped fields. Short non-question
titles (non-empty, at most 24 characters, no `?`) stay unchanged (preserving
any separate `description`); otherwise, when a title or description is present,
the full question text (original title if present, else description) is placed
in `field.description` and the visible field receives a sequential short tab
header (`Q1`, `Q2`, ...) without counting folded `<question>_other` companions.
`mapFormAnswer` routes an option selection back under the question key and
custom text back to `<question>_other`, matching agy's requested schema.

### 15. Deid outbound masking and inbound restore

When `acp_deid_integration` is enabled and `detectVault` finds a deid vault,
`ProfileRuntimeManager.createStack` runs `createDeidActivation` before
constructing the transport/runtime (fail-closed: a `DeidActivationError` on
provisioning failure prevents stack creation). Both `partial` and `strict`
modes activate through the same provisioning path under the persistent gemini
root and build the host engine whose `shim-state.jsonl` file is resolved through
the same `deidAdapterPaths`/`shimStatePath` helpers as provisioning, next to
the heartbeat under `<geminiRoot>/antigravity-cli/plugin_data/deid-adapter/`. In
`strict` mode, `ProfileRuntimeManager` forwards the resolved
`acp_deid_strict_media_extensions` (via `resolveStrictMediaList`) and
`acp_deid_strict_deny_tools` lists into `createDeidActivation` to bake into the
hooks bundle, `transformInbound` composes `createChunkRestorer` hold-back (for
message/thought chunks) with `createDeidScanner.restoreAndScan` (restored
values stay readable; leaks outside restored spans are masked with
`[REDACTED:deid]`; scanner failures degrade to restore-only and emit a
once-per-session `warn` diagnostic via `onDiagnostic`), and `capabilities()`
reports `mode: "strict"`, `denyRulesArmed: true`, and `inboundScanActive: true`
(`partial` leaves the scanner off and reports `mode: "partial"` with both
strict flags `false`). On turn completion, `AcpRuntime` invokes `postTurn` with
the agy session id and a sink emitter: `createDeidActivation` clears and flushes
only that session's chunk restorers (buffered tails are emitted as synthetic
text updates so other concurrent sessions on the same profile stack are
untouched and trailing marker prefixes are not dropped), then advances the
heartbeat watch.

On every turn, `AcpRuntime.establishAndDispatch` applies the activation's
outbound transform immediately after `filterReasoningParts` and before session
planning: the system prompt and message contents (including string payloads
inside `functionCall.args`, `functionResponse.response`, `fileData.fileUri`,
and unrecognized part shapes, while leaving binary `inlineData` untouched) are
pseudonymized, and every later use (fresh-session establishment, prefix replay,
commit contents) switches to the masked values. An engine() throw fails the
turn before `conn.prompt` is dispatched. Auxiliary turns flow through the same
path and are masked by construction.

Every emitted session update passes through the activation's inbound transform
inside `AcpConnection.emitUpdate` (a single choke point covering SSE-sourced and
connection-synthetic updates). The transform restores only display fields —
`title`, `content` text, `output`/`rawOutput`, and `rawInput` (recursively,
bounded depth), so tool args the model echoed in masked form (e.g. file paths)
reach OpenCode consumers as the real values the tools actually ran with — and
degrades to the original masked update with a diagnostic on failure; permission
server requests never pass through it. The live E2E check `deid` in `script/test-acp-engine.ts` drives a real `agy acp` turn against a disposable vault and gemini root and verifies the four spec section 10 observables: the masked prompt reaches agy, the restored tool call executes on real values, the tool result is masked before the model sees it, and the display is restored while the canonical stays masked. The live E2E check `deid-strict` in the same suite drives real `agy acp` turns through strict activation with a canary vault to verify three observables: a text-file read reaches the canonical transcript masked, a `.png` `read_file` call is denied by the shim's static media rule with its reason in the tool-call display, and an echoed raw canary is redacted with `[REDACTED:deid]` by the inbound scanner.

Deid bookkeeping: `buildMaps` entries carry `value.token` (restored upstream semantics), and Doctor's deid `integration` flag on an empty report is read from effective configuration where reachable (`acp_deid_integration`) rather than inferred from vault presence. Pure strict-mode defaults, `buildStrictPosture`, and list normalization live in `src/plugin/deid/strict-settings.ts` (`DEFAULT_STRICT_MEDIA_EXTENSIONS`, `BUILTIN_EXFIL_TOOL_NAMES`, `resolveStrictMediaList`, `normalizeStringList`). `DeidEngine.findValueSpans` exposes non-overlapping, sorted, case-insensitive vault value match spans (longest value preferred at equal start indexes) for host-side inbound scanning; `DeidHostEngine.customPrefixes()` returns the compiled vault custom prefixes explicitly after the engine is built.

Strict-mode inbound scanning lives in `src/plugin/deid/scan.ts` (`DEID_REDACTION_MARKER = "[REDACTED:deid]"`, `createDeidScanner`). In a single pure pass, `restoreAndScan` locates well-formed and loose placeholder shapes left-to-right using `src/plugin/deid/shape-patterns.ts` (shared with `shim-core.ts` and `transform.ts`), restores recognized shapes with `engine.restoreShape(shape, true)` while tracking their output intervals as protected spans, collects vault value spans (`engine.findValueSpans`), built-in and custom secret spans (`findSecretSpans` using `DeidHostEngine.customPrefixes()` compiled from `vault.secret_prefixes`), and remaining unrestorable shape spans on the restored text, drops matches overlapping protected spans, merges remaining overlaps, and replaces them right-to-left with `[REDACTED:deid]`. The marker never matches any placeholder shape pattern, and any throw inside `restoreAndScan` (or an engine-build failure while obtaining the scanner) invokes `onScanFailure` at most once per activation and degrades to the original masked update. In strict mode, `src/plugin/deid/strict-watch.ts` (`createStrictWatch`) diffs counter-only shim heartbeat records in `postTurn()` (invoked once per dispatched turn completion from `AcpRuntime` in a `finally` block) to emit single-shot `warn` diagnostics when hook errors increase or tool calls occur without the `pre` counter advancing, while staying quiet on deny-only updates and missing files.

Plugin observability: `configureFileSink` wires an always-on JSONL diagnostics
file at `<stateDir>/logs/diagnostics.log` (directory 0700, file 0600). Every
`warn` and `error` entry is appended there even when console and TUI logging
are both disabled, so production incidents stay diagnosable; the sink never
throws, and a failed append or an unusable directory is dropped silently.

### 16. Invariant guardrails (tool exposure)

`src/plugin/expose/**` performs no permission handling and registers no native inference surface (`ctx.tool.transform`, `ctx.aisdk`, provider-stream hooks); `session/request_permission` is handled only through the gateway in `src/plugin/acp/runtime.ts`, `AUX_PERMISSIONS_DENY` covers `mcp(*)` for auxiliary sessions, and the aggregator error path fails with a bounded CapabilityError instead of hanging (the I6 guardrail asserts a 9-14 s window under a 15 s vitest timeout). V1 allowlist matching (`src/plugin/expose/allowlist.ts`) enforces empty-list fail-closed exposure (I3), supports exact ids/unambiguous names, `<namespace>:*` wildcards, and presets (`preset:coding`, `preset:gui`, `preset:v1`), ignores uninstalled entries silently, and applies a non-overridable hard denylist (`read`, `write`, `edit`, `patch`, `shell`, `grep`, `glob`, `question`, `todowrite`, `execute`, `file_diff`, `cancel`) blocking core built-in and loop tools even when explicitly listed or matched by wildcard/preset (I1/I2).

Loopback host bridge (`src/plugin/expose/host-server.ts`): `detectSessionToolAPI(session)` fails closed unless `session.tool.execute` and `session.tool.definitions` are both functions. `startLocalToolBridgeServer` binds `127.0.0.1:0` with a 256-bit random hex bearer token verified via `timingSafeEqual` (401 on missing/wrong/wrong-length tokens, 404 on unknown paths, 405 on wrong methods) and never logs tokens, tool arguments, or payloads. `GET /tools/list` returns `{ tools }` filtered by `filterExposedTools`, enriches `subagent` with non-primary/non-hidden entries from `listAgents`, and appends explicitly allowlisted `CAPABILITIES` entries. `POST /tools/call` enforces a 2 MiB JSON body cap (413/400), resolves `meta["antigravity.google/conversation_id"]` across live profile stacks via `ProfileRuntimeManager.resolveSessionContext` and `AcpRuntime.resolveSessionContext` (tracking auxiliary sessions in `auxAgySessionIds`, cleared with `agyToOpenCodeSession` on invalidation/disposal), rejects missing/unknown/auxiliary sessions and non-allowlisted/denylisted tools with 403, executes local capabilities directly, or marks the bounded per-session FIFO `BridgedCallTracker` (cap 64) before calling `sessionTool.execute` and mapping completed/error/thrown outcomes to MCP `{ content, isError }`.

Stdio thin proxy (`src/plugin/expose/aggregator.ts` and `src/plugin/expose/bridge.ts`): when both `bridgeUrl` and `bridgeToken` are non-empty, `buildBridgeEntry({ allowlist, bridgeUrl?, bridgeToken? })` expands allowlist tokens via `expandAllowlistTokens`, strips `HARD_DENYLIST` entries, returns `null` if nothing remains, and otherwise emits `opencode-tools` with `ACP_TOOL_EXPOSE_ALLOWLIST`, `ACP_TOOL_BRIDGE_URL`, and `ACP_TOOL_BRIDGE_TOKEN`. When either credential is absent or empty (stock host or partial config), `buildBridgeEntry` fails closed to local-only `normalizeAllowlist` (so presets and OpenCode tool tokens return `null`, while explicit `gamepad-list` still builds a standalone descriptor). In proxy mode (`ACP_TOOL_BRIDGE_URL` and `ACP_TOOL_BRIDGE_TOKEN` both non-empty in `runAggregator` or passed to `createAggregator`), `tools/list` sends `GET <bridgeUrl>/tools/list` with `Authorization: Bearer <token>` (normalizing trailing slashes and failing closed to `{ tools: [] }` on HTTP/network/parse errors) and `tools/call` forwards `{ name, arguments, meta: params._meta }` to `POST <bridgeUrl>/tools/call` (returning `{ content: [{ type: "text", text }], isError: true }` on HTTP/network/parse errors without crashing the stdio loop or logging tokens/URLs/payloads). `server/discover` continues returning JSON-RPC `-32601` and `initialize` reports `2025-11-25`.

Single-gate ACP-hop auto-allow (`src/plugin/acp/runtime.ts` and `src/plugin/acp/transport.ts`): `toolExposure` on `AcpTransportConfig` and `AcpRuntimeOptions` accepts `{ enabled, allowlist, bridgeUrl?, bridgeToken?, isToolPermitted? }`. `maybeAppendBridge` forwards `bridgeUrl` and `bridgeToken` into `buildBridgeEntry` and logs only counts and `bridgeActive` (never tokens, URLs, or allowlist entries). In `handleServerRequest` (`session/request_permission`), the runtime immediately selects `allow_once` via `selectPermissionOption(request.options, "allow")` without calling `permission.request` or recording an entry in `pendingPermissions` only when all five conditions hold: (1) the session is primary (not in `auxAgySessionIds`; auxiliary connections cancel unconditionally), (2) `toolExposure.enabled === true` with non-empty trimmed `bridgeUrl` and `bridgeToken` and a non-null `buildBridgeEntry`, (3) `request.toolName === "call_mcp_tool"` with `args.ServerName === "opencode-tools"` and a non-empty unpadded string `args.ToolName`, (4) the inner `ToolName` is outside `HARD_DENYLIST` (defense-in-depth regardless of allowlist or hook) and passes `isToolPermitted(toolName)` when provided (throwing fails closed) or `isToolAllowlisted({ id, name }, allowlist)` by default, and (5) a selectable `allow_once` option is offered (otherwise failing closed to `permission.request`). All other MCP servers, built-in tools, inactive or partial bridge configs, and non-permitted/denylisted calls remain gated through `permission.request`, preserving target-binding mutation cancellation.

Live MCP catalog and dynamic per-turn reload (`src/plugin/acp/host/opencode-mcp-catalog.ts` and `src/plugin/acp/runtime.ts`): `createOpencodeMcpCatalog` matches OpenCode v2 status entries (`{ name, status: { status } }`) by `name` (never bleeding a named entry onto an omitted server at the same index), honors `config.disabled === true` even when status is unavailable, and retains compatibility with legacy flat positional status shapes. `AcpRuntime` resolves live MCP servers per primary turn via `resolveLiveMcpServers` instead of caching per connection, passes `[]` on every auxiliary turn without calling `mcp.list()` or injecting `opencode-tools`, tracks `appliedMcpSignature` per `(AcpConnection, agySessionId)`, passes live servers on cold `session/load`, and reloads already-loaded primary sessions via in-process `session/load` on signature drift (falling back to `replayFresh` on non-notice errors; probed on `agy` 1.6.4 with an isolated `--gemini-dir`: server addition initializes in-place without restarting `agy`, while billed `tools/call` and server removal detachment remain unverified).

Plugin setup wiring (`src/v2.ts` and `src/plugin/doctor.ts`): `setup(ctx)` registers `ctx.mcp.transform` once and caches the latest editor entries across repeated `acpMcp.list()` calls (disposing all registrations on `cleanup()`). It feature-detects `ctx.session.tool.{execute,definitions}` via `detectSessionToolAPI(ctx.session)`, creates one `BridgedCallTracker`, and starts a single loopback `LocalToolBridgeServer` per setup when `acp_tool_expose` is true, the allowlist is non-empty, and `sessionToolAPI` is present (`bridgeServer.close()` runs during `cleanup()`). The bridge credentials and a synchronous `isToolPermitted` callback (backed by cached exposed ids plus `isToolAllowlisted` and non-overridable `isHardDenylisted`) are forwarded into `acpTransportConfig.toolExposure` and passed through `ProfileRuntimeManager.createStack` into each stack's `AcpRuntime`; `bridgedTools: { enabled: bridgeServer !== undefined, tracker: bridgedCalls }` is passed into `createOpencodeToolPartGateway` to suppress duplicate `call_mcp_tool` cards; and the `context` hook refreshes exposed tool ids and selects Mode A or Mode B dynamically via `buildAgyOverlay` (failing closed to `AGY_OVERLAY_TEXT` on stock hosts or definition read errors). `collectDoctorReport` exposes `hostToolExecuteSupported`, active `presets`, and a stock-host diagnostic notice when OpenCode tool allowlist entries are configured without `ctx.session.tool`.

### 17. Shadow subagent sessions (option 3b)

agy runs subagents inside its own conversations, invisible to OpenCode's
session tree, and the ACP wire carries no child identity (probe
`~/.local/state/opencode-work/acp-subagent-probe/FINDINGS.md`). When
`acp_subagent_shadow_sessions` is on (default), the plugin mirrors agy
subagents into read-only shadow OpenCode child sessions with standard
subagent metadata (`source: "subagent"`, `agent`, `state`, `external: "agy"`):

- On an `invoke_subagent` tool call start, the bridge (`opencode-shadow-subagent.ts`)
  creates a shadow session under the parent (`ctx.session.create` with
  `parentID`) named from the call's `TypeName`/`Role` input fields; prompt
  text is never copied. Repeated observations are idempotent per tool call id.
- When the parent tool call settles, the bridge updates the shadow metadata
  (`state`), then correlates hook evidence for a bounded window (90 s): the
  provisioned `subagent-reporter` hook bundle records agy `PreToolUse` /
  `PostToolUse` events — including child-side events carrying
  `conversationId` / `rootConversationId` and the child's final `send_message`
  report — into `<gemini root>/antigravity-cli/plugin_data/subagent-reporter/events.jsonl`.
  The bridge attaches the child conversation id as `childID`, posts the
  child's report into the shadow session, and posts a compact notice line
  into the parent with the standard subagent metadata (queue delivery,
  `resume: false`, so the active ACP turn is never woken or steered).
- Completion of the parent `invoke_subagent` call precedes the subagent
  finishing, so shadow `state` values describe the observed phase (`running`,
  `completed` for the parent tool, `reporting` once child evidence arrives),
  never a fabricated child result. Without hook evidence (hooks not
  provisioned, unknown scope) the shadow session degrades to start plus
  parent-tool completion and no output is invented.
- Shadow sessions are non-continuable by construction: the plugin never
  prompts them; execution stays owned by agy. Host-side read-only enforcement
  is a fork concern. Provisioning happens per profile stack under the same
  persistent gemini root semantics as deid (explicit `acp_gemini_dir` wins,
  managed scope uses the managed gemini dir, other scopes degrade to
  ACP-only signals) and is fail-open: a provisioning failure only disables
  hook correlation, never the stack.

## Request Flow

### 1. Interception and registration

`AntigravityV2Plugin.setup` runs at OpenCode startup: it loads config state,
registers the `antigravity-acp` provider, probes agy presence, creates the
profile runtime manager, router, health store, quota service, auth service,
settings service, and dashboard RPC, and runs `runStartup` (config load, legacy
account cleanup once when usable, non-blocking capability probe).

### 2. Model request dispatch

A model request carries `x-opencode-session-id`. The router binds the session to
a profile, resolves that profile's stack, and calls `AcpTransport.fetch` which
POSTs to `agy acp` over SSE. `SseSynthesizer` delivers frames incrementally; when
the host cancels the stream, the synthesizer detaches its controller and drops
later agy updates so an abandoned turn cannot enqueue onto a closed controller
or abort the shared agy stdout message loop. The
model is applied via `session/set_model` after every establishment: a base
family id composes with the selected variant tier into agy's tiered wire id
(`gemini-4-neon` + `high` becomes `gemini-4-neon-high`), falling back to the
base id when agy rejects the tiered one; `x-opencode-model-variant` carries the
selected variant (authoritative) with the request body thinking config as
fallback. The final SSE usage frame derives `promptTokenCount` from the
attributed `usage_update` occupancy (clamped to the base model window), falling
back to an outbound prompt estimate computed from the system prompt and
contents (including serialized tool parts). During a turn, attributed
`usage_update` notifications that change the clamped occupancy also emit
progressive occupancy-only SSE `usageMetadata` frames (`promptTokenCount` and
`totalTokenCount`, omitting `candidates` and cache/output counters so
mid-stream consumers do not misread an unknown cache count as a cold start);
verified-window persistence runs on both `onTurnDone` and `fail` when occupancy
was attributed. Live mid-turn context-meter rendering in the OpenCode TUI
further requires host-side streaming usage propagation before
`session.step.ended`, because current native Gemini stream parsing buffers
`usageMetadata` until stream finish. `cachedContentTokenCount` is scaled from
the turn result's cache-read share over input plus cache read and write so
cache never exceeds prompt; output and thought counts remain the turn totals
and `totalTokenCount` is their sum. Cumulative multi-step agy totals are not
emitted, while `usage_update` still feeds verified-window persistence. When a turn carrying both
`systemPrompt.append` and mirrored MCP servers fails with
`RESOURCE_EXHAUSTED`/429 before any update reaches the sink, the runtime degrades
once to an append-free session for that key and retries the turn transparently.

### 3. Tool execution

Tool calls are answered through OpenCode's `ctx.permission.assert`. An allow
grants execution in agy; deny or cancel blocks it. With native tool parts present,
narration is suppressed. Without the capability, `acp_tool_narration` controls
transcript narration.

### 4. Auxiliary requests

`title`, `compaction`, and `generate` are classified as auxiliary and routed
through the profile's stack under separate agy session keys. They execute no
tools and fail locally when `acp_aux_requests` is `skip`.

## Profiles: Isolated Homes and Routing

### HOME validation and ownership

`prepareNamedProfileHome` rejects `/`, the real HOME, ancestors of real HOME,
system directories, symlinked final paths, duplicate paths, and nested profile
paths. Managed directories are created under `profilesDir/<id>/home` with mode
`0700` and an `.opencode-antigravity-acp-owner.json` marker (`{ version: 1,
profileId }`). A pre-existing custom absolute directory is accepted as
`ownership: "user"` without writing a marker. `removeProfileHome` removes only a
non-symlink plugin-marked directory with a matching id and never deletes symlink
targets outside the directory.

### Dotfile linking

`linkProfileDotfiles` links only exact regular files from the S1-approved
allowlist (empty when S1 approved none), skips missing sources, rejects excluded
credential paths and symlink-escaping paths, and creates real intermediate
directories. Writes through a link reach the real user file.

### Environment construction

`buildProfileEnvironment` sets `HOME` to the profile, removes every variable in
`S1_BLOCKED_ENV_VARIABLES` (always including `HOME` redirects and the credential
state variables), retains unrelated host variables, and never falls back to real
HOME. `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` is pinned in non-default-HOME
profile environments only (S8 result). `ProfileRuntimeManager.createStack`
passes `isDefaultHome: profile.builtin`, so the builtin `default` profile keeps
its OS keyring login under the real HOME, including under the `managed` scope
where `--gemini-dir` points at the plugin-managed Gemini root; named profiles
stay pinned to file-based token storage under the profile HOME.

## Settings Service and Dashboard RPC

`SettingsService.list` exposes all keys with effective value, default,
provenance (`default`/`user`/`project`), channel, applies, editable, risk, and
validation state. `save` validates against the registry and compaction parser,
rejects unknown/non-editable keys, requires `confirmRisky: true` for
`acp_auto_approve: true` or `acp_permission_fallback: "allow"`, writes user
config only through `writeUserConfig` at the resolved user config directory
(never the project directory), preserves unknown keys, drops obsolete keys,
and calls `markRestartPending` for changed spawn-time keys. `migrate`
rewrites with `reason: "explicit-migration"`, refuses invalid JSON, and never
writes the project file.

`AntigravityDashboardRpc` exposes `status`, `profiles`, `profileCreate`,
`profileSelect`, `profileSetDefault`, `profileDelete`, `profileRetryAfterReview`,
`profileLoginPrimaryStart`, `profileLoginPrimaryComplete`,
`profileLoginAuxiliaryStart`, `profileLoginAuxiliaryComplete`,
`profileLoginStatus`, `quotaGet`, `settingsList`, `settingsSave`,
`migrate`, and `doctor`. Outputs never include tokens, raw login identity, or
backup contents. Missing or unreadable profile homes fail explicitly without
creating directories, login completion failures return fixed stage-specific
messages rather than raw stderr, and auxiliary login failures in the TUI offer
the status recheck follow-up consistently. A start RPC keeps its spawned
`agy login --no-browser` child alive (one per `<stage>:<profileID>`) and the
matching complete pastes the authorization code into that same child; a
complete with no live pending child fails with an explicit "login session
expired; start again" message instead of spawning a new process. Pending-entry
cleanup checks entry identity so a superseded complete cannot kill a newer
start's replacement child. The start timeout is armed immediately after
spawning, and URL capture settles immediately on child `error`, `exit`, or
timeout (stopping extraction once settled), so a child that hangs or fails to
spawn returns a login failure rather than stalling the start RPC.

The `/antigravity` TUI command resolves the active session id from the host
router when it runs: on a session route the panels act on that session's
profile, elsewhere on the default profile. The `status` and `profileSelect`
inputs reject an empty session id, and the profiles panel refuses session
selection when no session is bound. Login RPC rejections surface
operation-named alerts with an optional status recheck instead of escaping
to the host.

The dashboard menu loops: before each render it refetches `rpc.status` inside a
per-action boundary, renders the six areas in contracted order plus a trailing
`Close` exit item, and returns to the menu after the chosen area completes or is
cancelled. Esc at the main menu exits the dashboard; `Close` exits. A failed
status fetch alerts `Fetch dashboard state failed` with the error text, keeps the
menu open, and renders an explicit `state unavailable` marker in the `Status`
option description via the `DashboardStatus` discriminated union (`{ available:
false }`, carrying no fabricated profile or login defaults). The `Status` option
description is live, reporting the
session profile (or the default profile when no session profile is bound), the
global default, the sign-in state, and the bench when present; the other area
descriptions stay stable.

No dashboard dialog ends in a dead end. A quota failure offers a direct
"Switch profile" select of the other profiles; choosing one re-runs `quotaGet`
for that profile, and cancelling returns to the dashboard menu without the
refresh confirm, with no automatic profile selection and no `profileSelect`
call from that path. A spawn-time settings save
reports the pending condition factually (the saved key stays pending until the
profile runtime is recreated) instead of instructing a restart. The doctor report
is rendered through a custom `dialog.show` surface backed by a repository-local
`showWideContent` helper (matching the shared helper semantics in
`~/.config/opencode/plugins/lib/tui-dashboard.ts`, which lives outside this
package and cannot be imported portably). The dialog content is a real OpenTUI
JSX element (`<box><text>…</text></box>`) from `src/tui/view.tsx`, never a bare
string, because OpenTUI rejects bare text at the dialog root; the package
declares `@opentui/solid` as an optional peer dependency supplied by the
OpenCode host, keeps `solid-js` as a runtime dependency, and compiles the view
through the `@opentui/solid` JSX import source. The view module loads lazily
when the dialog opens. Doctor states its snapshot timestamp and
staleness, and follows it with a direct follow-up select offering
"Open Settings", "Open Migrate", and "Close", plus a footer "Refresh" action
bound to `ctrl+r` that re-collects diagnostics while letter keys stay available
for select search. The report's tool exposure section (enabled, allowlist,
bridge injected, capabilities) is rendered content-free from the loaded config
only; nothing is probed or spawned. Dashboard toasts use explicit variants
(`success` for verified RPC outcomes and `info` for progress and cancel
notices), with progress toasts emitted before primary and auxiliary login
starts, quota reads, and doctor collection.

End-to-end coverage note: the packaged OpenCode harness
(`script/test-opencode-package.mjs`) drives the real plugin entrypoint through
concurrent permission requests and the 429 degrade-retry with the synthetic
agent. The dashboard settings-save path itself is not drivable headlessly in
that harness (`NOT PERFORMED`: TUI/dashboard RPC interaction); its write-target
contract is covered by the SettingsService regression tests that use distinct
config and project directories.

## Hooks Adapter Shim (`src/plugin/deid/shim-core.ts`, `src/plugin/deid/shim.ts`)

The hooks-adapter shim runs as a spawned executable: argv `pre`/`post`, one
stdin JSON payload, decision JSON on stdout, always exit 0.

`buildShimEngine` builds a `DeidEngine` per invocation from `DEID_VAULT_PATH`
(read-only) plus `DEID_SHIM_STATE`. Before building, the vault JSON is
structurally validated against the real `Vault` shape (`isVault` from
`vault.ts`); an unreadable or malformed vault throws `DeidVaultError`, which
`shim.ts` wraps as the documented fail-open residual: an empty-object decision
`{}` on stdout, exit code 0, and an incremented `error` heartbeat counter.
Payload content is never written to disk.

`isPlainObject` is defined once in `shim-core.ts` and imported by `shim.ts`.
Bad argv and bad-JSON stdin both take the same fail-open path. Successful
PreToolUse handling records a `pre` heartbeat and successful PostToolUse
handling records a `post` heartbeat (in addition to the `error` heartbeat on
the fail-open residual). Heartbeat records are counter-only (`version: 1`,
ISO `lastEventAt`, `pre`/`post`/`deny`/`error` counts) and never contain
payloads.

In strict mode, `readShimDenyPolicy` parses `DEID_MEDIA_DENY` and
`DEID_DENY_TOOLS` CSV env vars into normalized lists. A policy is armed
whenever either env key is present, even with empty values, so strict mode with
an empty media list still runs the built-in exfil deny; when both keys are
unset (partial mode, where provisioning omits them) the deny layer stays off.
`handlePreToolCall` evaluates `staticDenyDecision` first (case-insensitive
force-deny tool names, then media extensions on any string or string-array
element under `PATH_ARG_KEYS`, recursively across nested argument objects) even
when `buildShimEngine` failed and `engine` is `null`; in `pre` mode `shim.ts`
records an `error` heartbeat and continues with `engine = null` so static deny
still runs, while `post` mode still fails open immediately without an engine.
When an engine and policy are both present, `exfilDenyDecision` also denies
`BUILTIN_EXFIL_TOOL_NAMES` calls whose restored arguments contain an
unrestorable shape or vault value spans (pure `engine.findValueSpans`; no
`pseudonymize` mutation or shape persistence). Deny reasons never include path
or vault values; denied calls increment both `pre` and `deny` heartbeat
counters.

`provisionHooksBundle` (`src/plugin/deid/provision.ts`) creates `<geminiRoot>/config/plugins/deid-adapter/`
and the shim data dir (`DEID_SHIM_STATE`/`DEID_SHIM_HEARTBEAT` home) at mode 0700, writes
`plugin.json` (`{ "name": "deid-adapter" }`) and `hooks.json` (PreToolUse/PostToolUse, matcher `*`,
single-quoted `DEID_VAULT_PATH`/`DEID_SHIM_STATE`/`DEID_SHIM_HEARTBEAT`/`node` baked values plus, whenever the deny policy is armed (strict mode, including empty lists, or any non-empty deny list), single-quoted `DEID_MEDIA_DENY`/`DEID_DENY_TOOLS` CSV values; timeout 25)
for the `sh -c` inline-env form, and resolves the shim via `resolveShimJsPath` (`dist/src/plugin/deid/shim.js`
nearest the package.json ancestor of `import.meta.url`) and the root via `resolveGeminiRoot`
(`acp_gemini_dir` for the custom scope; `managedGeminiDir()` —
$XDG_DATA_HOME/opencode/antigravity-acp/gemini, fallback
~/.local/share/opencode/antigravity-acp/gemini, one persistent root shared
across profiles — for the managed scope; `isolated`/`inherit` are rejected).
createDeidActivation accepts an optional shimJsPath; when provided it is used
verbatim (activation tests inject a stub so they never depend on the dist build
artifact), otherwise resolveShimJsPath resolves dist/src/plugin/deid/shim.js.
Rewrite is idempotent and byte-identical; `DEID_MEDIA_DENY` and `DEID_DENY_TOOLS` are baked at provisioning as lowercase CSV strings (empty when none, single quotes rejected) in strict mode and omitted in partial mode, so `hooks.json` is rewritten only when a baked value changes. Activation tests are hermetic twice
over: the capability test pins a fixture vault via DEID_VAULT_PATH (a clean
runner has no ambient vault) on top of the stub shim.

## V2 Provider Registration (`src/v2.ts`)

`AntigravityV2Plugin` (id `opencode-antigravity-acp`) registers only provider
`antigravity-acp` using OpenCode's native `@opencode/ai/providers/google`
package with dummy `{ apiKey, baseURL }` settings and a
`ctx.session.hook("http.request", ...)` short-circuit to `activeFetch()`.
Setup loads config, sets the child registry limit, probes agy
presence, wires `runStartup`, builds the profile runtime manager, router, health
service, quota/auth/settings services, and registers the dashboard RPC. Model
catalog loading stays lazy. No native provider, OAuth method, native model
transform, `google_search`, or `ctx.aisdk.hook` is registered. For non-builtin
named profiles running with `mcpScope: "inherit"` (when `acp_gemini_dir` is
unset), `resolveGeminiRoot` and `resolveSubagentGeminiRoot` resolve
`<profile.home>/.gemini` as the persistent root for `deid` and
`subagent-reporter` hooks while keeping builtin `default` and `isolated`
rejected.

## Config Schema v2

Keys: `config_version`, `profiles`, `default_profile`, `max_profiles`,
`acp_aux_requests`, `agy_path`, `acp_min_version`,
`acp_sandbox`, `acp_idle_ms`, `acp_permission_fallback`, `acp_auto_approve`,
`acp_mcp_scope`, `acp_gemini_dir`, `acp_mcp_include`, `acp_mcp_exclude`,
`acp_max_concurrent_children`, `acp_thought_level`, `acp_tool_narration`, `acp_deid_integration`, `acp_deid_mode`, `acp_deid_strict_media_extensions`, `acp_deid_strict_deny_tools`, `acp_tool_expose`, `acp_tool_expose_allowlist`, `acp_subagent_shadow_sessions`, `debug`.

`profiles`, `default_profile`, and `max_profiles` are user-config only.
`max_profiles` defaults to 5 (range 1-10) and counts named profiles only;
`default` is always present, uses real `$HOME`, cannot be deleted, and is not
counted. `acp_aux_requests` is `agy` or `skip` (default `agy`).
`acp_tool_narration` is `summary`/`full`/`off` (default `summary`). `debug`
defaults false. `acp_auto_compact_override` is retired and kept in
`OBSOLETE_CONFIG_KEYS` for clean legacy migration.

The generated schema (`assets/antigravity.schema.json`) and settings table
(`docs/SETTINGS.md`) are produced from `SETTINGS` in `src/plugin/config/registry.ts`
by `npm run build:schema` and `npx tsx script/build-settings-docs.ts`.

## Migration, Doctor, and Startup

Legacy `antigravity-accounts.json` is deleted only after a verified `0600` backup
and valid effective config; failures preserve the original and backups are never
deleted automatically. `collectDoctorReport` reports config diagnostics,
ignored keys, provenance, stale session mappings, benched profiles, legacy
backups and artifacts, tool-part mode, tool exposure (enabled, allowlist, bridge injected, capabilities), rename warnings, and deid activation/vault/hook/strict state, with no secrets. Deid hook entries carry an optional `geminiRoot` — omitted when no persistent root resolves (isolated/inherit scope, with the diagnostic reason retained) — plus `provisioned` and `heartbeat`; collection is read-only and never provisions or writes. The `deid.strict` object reports `denyRulesArmed`, `mediaListSource` (`default` | `setting` | `off`), `mediaExtensionCount`, and `inboundScan` (`active` | `off`) via the shared `buildStrictPosture` helper; `denyRulesArmed` is true and `inboundScan` is `active` when `integration && vaultDetected && mode === "strict"`, while `deid.active` stays `integration && vaultDetected && mode === "partial"` (strict sessions report active via the runtime). When `acp_deid_mode=strict` is set without a detected vault, diagnostics include `deid: acp_deid_mode=strict requires a detected vault` (the phase-2 placeholder diagnostic is removed).
`runStartup` loads config, runs legacy cleanup once when usable, and starts the
agy capability probe without awaiting it so startup never blocks on agy.
Doctor builds a fresh report on demand through collectDoctorReport (spec 5.3:
reads current config, calls the agy presence probe once, and reports current
agy reachability, ACP availability, and tool-part mode rather than a startup
snapshot). runStartup reports a successful probe through the same onDiagnostic
channel, so the startup snapshot is populated on success as well as on failure;
the probe remains fire-and-forget and never blocks or fails startup.

## Model Catalog

`ACP_STATIC_CATALOG` keeps only agy 1.6.0-verified ids (the `gemini-helium-*`
family) and retains the orchestrator models (`gemini-pro-orchestrator-neon`,
`gemini-pro-orchestrator`) visible by default; `gemini-pro-orchestrator-argon`
is dropped. `acpModelLimits(modelId)` advertises each model's full base context
window and output cap from ACP-owned base context windows, without native
account definitions or compaction shrinkage.

`ACP_BASE_WINDOWS` carries the base context window and output cap per tierless
model id: hydrogen and neon at 1M/262,144, helium at 1M/65,536 (per Google's
Helium announcement and models.dev's google entry), and the Claude 5.5 pair at
200K/64,000. Ids without an entry fall to the 200K/64,000 fallback window, so
every family meant for real traffic needs a row here.

## Key Functions Reference

- `AntigravityV2Plugin.setup(ctx)` — provider registration and lifecycle.
- `setActiveRouter(fetch)` / `activeFetch()` — process-wide aisdk fetch
  indirection (`src/plugin/acp/active-router.ts`). Each plugin generation
  registers its router fetch; the SDK hook resolves through `activeFetch`, so
  stale closures captured before a plugin reload (reconciliation re-runs setup
  while turns are in flight) delegate to the newest generation instead of
  failing with "ProfileRuntimeManager has been disposed". A cleanup unregisters
  only when it still owns the newest generation. The registry lives on
  `globalThis` because a reload can re-evaluate the module graph with a fresh
  `require.cache`, and the host AISDK service caches SDKs and language models
  per model for process lifetime, so closures from an earlier evaluation stay
  callable. Session continuity across a reload comes from persisted session
  bindings and ACP session-map replay.
- `loadConfigState(directory, env?)` — provenance-aware v2 config load.
- `loadConfig(directory, env?)` — convenience wrapper returning `loadConfigState(directory, env).config`.
- `writeUserConfig(input)` — atomic user-config write with backup.
- `ProfileRequestRouter.fetch(input, init?)` — per-profile request dispatch.
- `ProfileRuntimeManager.getStack(profile)` — lazy per-profile ACP stack.
- `ProfileHealthService.retryAfterReview(profileID)` — clears a bench.
- `QuotaService.get(profileID, { force? })` — on-demand cached quota.
- `SettingsService.save(input)` — validated settings write.
- `collectDoctorReport(input)` — aggregated diagnostics report.
- `selectToolDisplay(input)` — native vs narration mode selection.
- `deriveCompactionPlan(input)` — compaction env and window derivation.

Dead native-era exports and constants (OAuth client identity, `initLogger`,
`DEFAULT_COMPACTION_OVERRIDE`, and unused config, compaction, model, quota,
doctor, and logger exports) were pruned from the source surface; no documented
behavior or public API changed.

Code style across the whole source tree follows the ACP core convention:
2-space indentation, double quotes, no trailing semicolons, extensionless
relative imports, and `import type` for type-only imports.

## Debugging

- `createLogger("module-name")` for structured logging; `console.log` only for
  CLI/user-facing output.
- Doctor report (`/antigravity` -> Doctor) surfaces config diagnostics, stale
  mappings, benches, legacy artifacts, and tool-part mode without secrets
  through `formatDoctorReport` and a custom `dialog.show` surface with a
  snapshot/staleness line. It is followed by a direct follow-up select offering
  "Open Settings", "Open Migrate", and "Close", plus a footer "Refresh" action
  bound to `ctrl+r` that loops to re-collect diagnostics. The on-demand
  collection
  omits optional fields whose value is undefined, since the RPC JSON encoder
  rejects explicitly-undefined keys. Every dashboard RPC handler output passes
  through the same JSON round-trip at registration, so no handler can emit an
  explicitly-undefined key.
- `settings doctor` and `settings migrate` are available through the dashboard.
