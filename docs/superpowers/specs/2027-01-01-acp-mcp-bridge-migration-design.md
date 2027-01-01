# ACP MCP Bridge Migration Design Spec

- **Status:** design confirmed (awaiting execution approval)
- **Date:** 2027-01-01
- **Scope:** `opencode-antigravity-acp` and the OpenCode fork (`opencode`) for generic plugin API additions
- **Implementation plan:** [`2027-01-01-acp-mcp-bridge-migration.md`](../plans/2027-01-01-acp-mcp-bridge-migration.md)

## 1. Problem Statement and Goals

`opencode-antigravity-acp` currently exposes MCP servers to `agy` through two native paths that bypass the `opencode-tools` loopback bridge:

1. `acp_home_mirror` defaults to `["config/skills.json", "config/mcp_config.json"]`, symlinking the user's global Gemini/agy MCP configuration into every derived profile.
2. `createOpencodeMcpCatalog` mirrors enabled OpenCode MCP servers into ACP `mcpServers` parameters for each `agy acp` stack.

Each active stack (or parallel account/subagent activity) can therefore spawn its own copy of every MCP server, causing duplicate heavy child processes, cache churn, CPU storms, and RAM spikes. The existing quota HOME isolation fix removes one symptom during quota probes but does not establish single ownership of MCP processes.

### Goals

- Make OpenCode the single owner of MCP server processes, credentials, and lifecycles; expose MCP capabilities to `agy` only through the `opencode-tools` loopback bridge in bridge mode.
- Provide full MCP surface parity: tools, resources (including resource templates where supported), and prompts.
- Preserve single-gate OpenCode permissions, hard denylist, auxiliary/shadow-session isolation, and endpoint authentication.
- Keep a `native` transport escape hatch with current behavior unchanged and roll out `bridge` opt-in first.
- Add generic, upstream-friendly OpenCode fork plugin APIs for MCP resources and prompts, with public catalog-change events.
- Provide explicit diagnostics and fail-closed/degraded behavior rather than silent MCP loss or automatic native fallback.

### Non-Goals

- Changing quota isolation behavior (already implemented separately).
- Removing the native MCP transport path in this migration.
- Exposing `mcp.tools.changed` as a public event or changing tool-change observation away from `ctx.tool.transform`.
- Extending Rust plugin ABI, native plugin, script carrier, or TUI compatibility layers for the new `ctx.mcp` methods in this migration.
- Automatic fallback from bridge mode to native MCP spawning when host or bridge prerequisites are missing.

## 2. Design Decisions

| ID | Decision | Choice and rationale |
| --- | --- | --- |
| D1 | Transport configuration | Add `acp_mcp_transport` enum `"native" \| "bridge"`, default `"native"`. Bridge is opt-in; flip default to `"bridge"` in a separate later change after live E2E and parity. |
| D2 | Surface scope | Full parity: tools, resources/templates, and prompts. No partial tools-only v1 as the final target. |
| D3 | Fork API shape | Add generic, upstream-friendly server JS host APIs on `ctx.mcp` for resources/prompts; do not build a bridge-specific private API. |
| D4 | Fork carrier scope | Implement only in server JS host layers (`packages/core`, `@opencode/plugin` Effect/Promise types, generated client types). Do not modify Rust ABI/TUI compat/native/script carriers now. |
| D5 | Permission enforcement | Host methods accept `sessionID` and assert OpenCode permissions internally before content access. Plugins do not enforce their own copy of the gate. |
| D6 | Metadata vs content gating | `resources/list`, `resources/templates/list`, and `prompts/list` metadata calls do not prompt once the session is bridge-authorized; `resources/read` and `prompts/get` assert OpenCode permissions. |
| D7 | Resource/prompt permission actions | Resource read reuses `opencode_read_mcp_resource` with `${server}:${uri}`; prompt get uses new `opencode_get_mcp_prompt` with `${server}:${name}`. Existing tool-side actions remain unchanged. |
| D8 | Public MCP catalog event | Publish only `mcp.prompts.changed` publicly (tools are observed via `ctx.tool.transform`; resources/status are already public). Keep `mcp.tools.changed` internal. |
| D9 | Server filtering | `acp_mcp_include`/`acp_mcp_exclude` select enabled OpenCode MCP servers for all surfaces; exclude wins. `HARD_DENYLIST` remains authoritative for MCP tool ids/names. |
| D10 | Allowlist separation | `acp_tool_expose_allowlist` filters OpenCode built-in/local tools only, not MCP tools/resources/prompts. |
| D11 | `acp_tool_expose` independence | Bridge MCP exposure works even when `acp_tool_expose` is `false`; built-in/local tools remain gated by `acp_tool_expose` + allowlist. |
| D12 | Bridge server identity | Keep the single aggregator server name `opencode-tools` and process for tools, resources, and prompts. |
| D13 | Bridge failure policy | Missing `ctx.session.tool`, bridge startup failure, or unavailable `opencode-tools` aggregate fails closed with a Doctor diagnostic and never auto-spawns native MCP. |
| D14 | Partial host API policy | If `ctx.session.tool` exists but resources/prompts `ctx.mcp` APIs are absent, degrade to tools-only bridge with a Doctor warning; still do not spawn native MCP. |
| D15 | Conversation authorization | Require `_meta["antigravity.google/conversation_id"]` on tool, resource, and prompt requests; missing or aux-resolved requests return 403 fail-closed and record diagnostics. Live-verify agy behavior before enabling resources/prompts; if agy omits meta there, decide a follow-up per-session bridge credential design. |
| D16 | Mirror handling in bridge | Ignore any `config/mcp_config.json` entry in `acp_home_mirror` (default or explicit) with a diagnostic warning. Remove only verified plugin-owned symlinks in derived profiles; leave regular files, foreign symlinks, and custom mirror entries untouched with warnings. |
| D17 | Custom/legacy Gemini roots | For `acp_mcp_scope: "inherit"`/`"custom"` or explicit `acp_gemini_dir`, never modify user MCP files; warn via Doctor/logs that native MCP there may still load and keep bridge active. |
| D18 | Catalog refresh | Track a bridge catalog signature over exposed tools/resources/templates/prompts; observe `ctx.tool.transform` rebuilds, `mcp.resources.changed`, and `mcp.prompts.changed`; on signature change trigger existing in-process `session/load`/stack refresh best-effort. No periodic polling. |
| D19 | Release order | Merge the generic OpenCode fork API/event change first, then implement the plugin bridge with runtime capability detection and degraded/fail-closed behavior; flip default transport later. |

## 3. Architecture

### 3.1 Ownership and data flow

OpenCode remains the single MCP client and process owner. In `bridge` mode, an agy turn reaches MCP capabilities through one loopback MCP server:

1. `agy` starts the stdio `opencode-tools` aggregator (`aggregator.js`) as its only plugin-injected MCP server.
2. The aggregator forwards MCP JSON-RPC requests to the plugin's loopback `LocalToolBridgeServer` using the existing bearer token and loopback URL.
3. The loopback server authenticates the request, extracts the conversation/session binding, rejects auxiliary or shadow sessions, filters the requested surface by the active MCP server selection, and delegates to the OpenCode host.
4. The OpenCode host executes the operation with host-side permission enforcement where required and returns the result to the loopback server, aggregator, and `agy`.

In `native` mode, the existing paths remain in effect: `createOpencodeMcpCatalog` supplies ACP `mcpServers`, and `acp_home_mirror` symlinks configured files including `config/mcp_config.json`.

### 3.2 OpenCode fork API surface

The fork adds generic server JS host APIs on `ctx.mcp` for resources and prompts, alongside the existing `list`, `transform`, and `reload` members. The exact method names follow OpenCode naming conventions, but the contract is:

- list MCP resources and resource templates for selected/enabled servers
- read one MCP resource by server and URI
- list MCP prompts for selected/enabled servers
- get one MCP prompt by server and name

All content-bearing operations accept the calling `sessionID`. The host resolves the session and asserts OpenCode permissions before accessing `Mcp.Service` content. This keeps permission enforcement in one place and avoids requiring every plugin to duplicate gate logic.

Permission rules:

- Metadata lists (`resources/list`, `resources/templates/list`, `prompts/list`) require a valid bridge-authorized session but do not open a permission prompt per item.
- `resources/read` asserts `opencode_read_mcp_resource` with resource key `${server}:${uri}`.
- `prompts/get` asserts new action `opencode_get_mcp_prompt` with resource key `${server}:${name}`.
- Existing tool-side resource listing and reading actions remain unchanged.

The fork also promotes `mcp.prompts.changed` to a public plugin event so plugins can observe prompt catalog changes. `mcp.resources.changed` and `mcp.status.changed` are already public. Tool catalog changes stay observed through `ctx.tool.transform` rebuilds rather than exposing `mcp.tools.changed` publicly. The fork change updates the plugin Effect/Promise types, host implementation, schema/event manifest, generated artifacts, and focused tests.

## 4. Bridge Behavior

### 4.1 Protocol surface

The `opencode-tools` aggregator continues to serve tools and adds resources and prompts:

- Advertise `tools`, `resources` (with template support where the MCP SDK and host expose it), and `prompts` capabilities in `initialize`.
- Handle `tools/list`, `tools/call`, `resources/list`, `resources/templates/list`, `resources/read`, `prompts/list`, and `prompts/get`.
- Preserve pagination/cursor fields returned by the host/MCP SDK where available.
- Return JSON-RPC method-not-found for unsupported methods.

The loopback server adds routes corresponding to the resource and prompt operations, retaining the current 127.0.0.1 binding, bearer authentication, request-body limit, and error mapping. If a larger resource result must be rejected by a safety limit, the rejection is explicit and diagnostic rather than silent truncation.

### 4.2 Session and authorization binding

The conversation id meta field is required for tools, resources, and prompts requests. Missing meta or a meta value resolving to an auxiliary/shadow session is rejected with HTTP 403 and a diagnostic. The live E2E trace must confirm that `agy` sends the same meta on resource/prompt requests. Until that is confirmed, resources and prompts fail closed rather than bypassing session binding.

### 4.3 Filtering

- Enabled OpenCode MCP servers are filtered by `acp_mcp_include` and `acp_mcp_exclude`; exclude wins over include. The selected server set applies consistently to tools, resources, resource templates, and prompts.
- `HARD_DENYLIST` continues to block forbidden MCP tool ids/names regardless of include/exclude selection.
- `acp_tool_expose` and `acp_tool_expose_allowlist` continue to gate OpenCode built-in/local tools only. Bridge MCP tools/resources/prompts remain available when `acp_tool_expose` is `false`, and an empty/restrictive tool-expose allowlist does not filter MCP tools.
- Auxiliary and shadow sessions remain tool-free and cannot access MCP tools, resources, or prompts.

### 4.4 Host capability detection and failure modes

At startup and when bridge operations are first needed, the plugin detects available host APIs:

- Missing `ctx.session.tool`, bridge startup failure, or unavailable aggregator in `bridge` mode: fail closed. Do not spawn native MCP servers. Surface an actionable Doctor diagnostic explaining the missing prerequisite.
- `ctx.session.tool` available but new resource/prompt `ctx.mcp` APIs absent: degraded tools-only bridge. Tools remain available through `opencode-tools`; resources and prompts are unavailable; Doctor logs a warning naming the missing APIs. No automatic fallback to native MCP.
- Host API present but an individual MCP server/client is disconnected or a per-server call fails: return an MCP error for that server/operation without disabling unrelated servers.

### 4.5 Mirroring, cleanup, and custom roots in bridge mode

- In `bridge` mode, `config/mcp_config.json` entries in `acp_home_mirror` (default or explicit) are ignored and reported as diagnostics.
- Existing derived-profile symlinks created by the plugin for that mirror entry are removed best-effort only when the link target matches a known plugin mirror source. Regular files, symlinks not recognized as plugin-owned, and custom mirror entries are left untouched with warnings.
- For `acp_mcp_scope: "inherit"` or `"custom"`, or an explicit `acp_gemini_dir`, user-owned MCP configuration files are never modified. Doctor and logs warn that native MCP configuration there may still be loaded by `agy`, while bridge remains active.
- `native` mode retains current mirror and ACP `mcpServers` behavior and defaults.

### 4.6 Catalog refresh

The plugin maintains a bridge catalog signature over exposed MCP tools, resources/templates, and prompts (and the local tool surface where relevant). It refreshes the signature on:

- `ctx.tool.transform` rebuilds after the MCP tool registry reloads
- public `mcp.resources.changed` events
- public `mcp.prompts.changed` events
- relevant bridge request handling where live catalog reads already occur

When the signature changes, the plugin triggers the existing in-process `session/load`/stack refresh path in a debounced, coalesced manner so `agy` re-probes available MCP descriptors. Reload failures are recorded as diagnostics and do not crash the session. No periodic polling timer is added.

## 5. Configuration and Compatibility

- New setting: `acp_mcp_transport` enum `"native" | "bridge"`, default `"native"`.
- Schema, registry metadata, `docs/SETTINGS.md`, and `assets/antigravity.schema.json` are updated together.
- Existing settings keep their current defaults and meanings. `native` mode is behavior-compatible with pre-migration releases.
- Older OpenCode hosts without the new `ctx.mcp` methods do not break bridge startup; they receive the tools-only degraded behavior and warning. Hosts missing `ctx.session.tool` fail closed in bridge mode with diagnostics.
- The plugin remains compatible with current `agy` capabilities; if `agy` lacks a prompt surface in practice, that limitation is documented and tracked from live probe evidence rather than assumed.

## 6. Diagnostics and Observability

Doctor output and structured logs report:

- active transport (`native` or `bridge`) and active bridge surfaces (`tools`, `resources`, `prompts`)
- degraded tools-only state with missing host API names
- fail-closed startup failures (missing `ctx.session.tool`, bridge/aggregator unavailable)
- ignored `acp_home_mirror` entries in bridge mode and cleanup actions/skips for profile symlinks
- warnings for custom/legacy Gemini roots that may still load native MCP configuration
- rejected unauthorized/missing-meta requests and aux-session denials
- catalog signature reload attempts and failures

Diagnostics must not include bearer tokens, MCP credentials, or secret config values.

## 7. Testing Strategy

### 7.1 Fork (`opencode`)

- Unit/integration tests for the new `ctx.mcp` resource/prompt methods, including `sessionID` forwarding, permission assertions, metadata list no-prompt behavior, and read/get gating.
- Event manifest and schema tests confirming `mcp.prompts.changed` is public while `mcp.tools.changed` remains internal.
- Generated artifact consistency tests for plugin types, client types, and Rust-facing generated files affected by schema/event changes.

### 7.2 Plugin (`opencode-antigravity-acp`)

- Config/registry tests for `acp_mcp_transport`, defaults, and schema generation documentation parity.
- Aggregator tests for resource/template/prompt JSON-RPC methods, capability advertisement, pagination passthrough, unsupported method errors, and meta forwarding.
- Loopback server tests for new routes, bearer auth, 403 on missing meta or aux sessions, body limits, filter enforcement, permission delegation via host methods, and error mapping.
- Integration tests for bridge MCP visibility independent of `acp_tool_expose` and allowlist, and for include/exclude filtering across all surfaces.
- Mirror tests for bridge-mode ignore behavior, verified plugin-owned symlink cleanup, preservation of regular/foreign files, custom mirror warnings, and custom-path MCP warnings.
- Host capability detection tests for full API, partial API degradation, missing `session.tool`, and bridge startup failure diagnostics.
- Catalog signature/reload tests for tool/resource/prompt change triggers, debounce/coalescing, and failure diagnostics.
- Doctor formatting/RPC tests for the new transport and bridge status fields.
- Documentation updates (`README.md`, `docs/ARCHITECTURE.md`, `docs/architecture/profiles-and-rpc.md`, `CHANGELOG.md`).

### 7.3 Live E2E (owner-driven)

Live verification requires the fork API change merged, the plugin built and restarted in a signed-in environment, and a live ACP trace. The checklist in the implementation plan remains NOT PERFORMED until executed and recorded. It covers:

- tools/resources/prompts through `opencode-tools`, including a live trace of `_meta` conversation id on resource/prompt requests
- permission prompts for tools, resource read, and prompt get; no extra prompts for metadata list
- aux session isolation
- absence of profile-local `mcp_config.json` symlinks and native MCP child processes
- Doctor diagnostics and runtime catalog reload
- native transport regression check

## 8. Risks and Mitigations

| Risk | Mitigation |
| --- | --- |
| `agy` does not send conversation id meta on resource/prompt requests | Fail closed with actionable diagnostic; verify live before enabling surfaces; if absent, design per-session bridge credentials as a follow-up decision. |
| `agy` does not surface MCP prompts to the model in practice | Record live findings; keep protocol support and docs accurate; track as a known limitation if needed. |
| Host permission inconsistency (prompt slash commands currently unasserted) | Host-side assertions in new `ctx.mcp` APIs; keep resource read/action parity and add explicit prompt-get action. |
| Fork changes ripple into generated client/Rust artifacts | Keep scope to server JS host and required generated outputs; rely on fork generation scripts and tests. |
| Old hosts cause partial MCP loss in bridge mode | Tools-only degraded mode plus Doctor warning; never auto-fallback to native spawning. |
| Auto-reload churn from frequent catalog changes | Debounce and coalesce signature changes; report reload failures; no polling. |
| Plugin mirror cleanup deletes user files | Only remove symlinks verified as plugin-owned; preserve all other files and custom entries with warnings. |
| Native MCP servers used via custom/legacy Gemini roots bypass the bridge | Explicit Doctor/log warnings; document that bridge manages OpenCode MCP servers while user-owned roots remain user responsibility. |

## 9. Rollout

1. Merge the OpenCode fork PR with generic `ctx.mcp` resources/prompts APIs and public `mcp.prompts.changed`.
2. Merge the plugin change with `acp_mcp_transport` defaulting to `native`; bridge mode is opt-in and degrades tools-only on older hosts.
3. Run the owner-driven live E2E checklist in bridge mode and record results, including any NOT PERFORMED items.
4. Resolve parity gaps; keep `native` as the escape hatch.
5. Flip the default to `bridge` in a separate change with schema/docs updates and migration notes once live E2E and parity are proven.

