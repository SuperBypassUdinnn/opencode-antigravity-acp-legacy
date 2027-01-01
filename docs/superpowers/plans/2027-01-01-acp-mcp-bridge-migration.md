# MCP Bridge Migration Plan

**Status:** design finalized (deferred; implement after fork API extension lands)
**Date:** 2027-01-01
**Scope:** `opencode-antigravity-acp` and the OpenCode fork (`opencode`) for generic plugin API additions
**Design spec:** [`2027-01-01-acp-mcp-bridge-migration-design.md`](../specs/2027-01-01-acp-mcp-bridge-migration-design.md)

## Goal

Route all OpenCode tools and MCP capabilities (tools, resources, and prompts) through the existing `opencode-tools` loopback bridge so `agy` isolation no longer loads mirrored global MCP configuration or spawns native MCP servers per profile/stack. OpenCode remains the single MCP process owner and permission gate.

## Current Problem

Two native MCP injection paths bypass the bridge:

1. `acp_home_mirror` defaults to `["config/skills.json", "config/mcp_config.json"]`, symlinking the user's global Gemini/agy MCP config into every derived profile. Each `agy acp` stack and even `agy usage` with a profile HOME loads those servers.
2. `createOpencodeMcpCatalog` mirrors enabled OpenCode MCP servers into ACP `mcpServers` parameters (`acp_mcp_include` / `acp_mcp_exclude`), so each agy stack spawns its own copies of those servers as well.

This caused duplicate heavy MCP processes per active profile (`codegraph`, `docker`, `genoffice`, `stocky`, `dart`, `gopls`, `redis`, `siagakita-postgres`, `github-mcp-server`, `plannotator-inbox`), gopls `go run ...@latest` compile/link storms when profile caches were cold, and large CPU/RAM spikes during parallel subagent/account activity. The quota isolation fix is defense in depth, not a replacement for single-owner MCP.

## Target Architecture

- OpenCode owns all MCP server processes, credentials, and MCP lifecycles.
- `opencode-tools` (loopback `LocalToolBridgeServer` + stdio `aggregator.js`) remains the single MCP server exposed to agy. It exposes allowlisted OpenCode session tools plus MCP tools, resources, and prompts.
- In bridge mode, agy receives only the lightweight `opencode-tools` aggregator server; its profile `.gemini/config/mcp_config.json` is not mirrored and ACP `mcpServers` does not include native OpenCode MCP server definitions.
- Existing single-gate permission, duplicate-card suppression, subagent/shadow-session isolation, and hard denylist remain active.
- MCP exposure through the bridge is independent of `acp_tool_expose`:
  - `acp_mcp_transport: "bridge"` exposes MCP tools/resources/prompts through `opencode-tools` even when `acp_tool_expose` is `false`; the aggregator is still injected for MCP.
  - `acp_tool_expose` and `acp_tool_expose_allowlist` continue to gate OpenCode built-in/local tools only. MCP tools are not filtered by `acp_tool_expose_allowlist`.

## Configuration

Add an explicit transport setting:

- `acp_mcp_transport`: enum `"native" | "bridge"`, default `"native"`.
  - `"native"`: current behavior (home mirror + ACP `mcpServers` native mirror), kept as the escape hatch.
  - `"bridge"`: expose MCP tools/resources/prompts only through `opencode-tools`; skip native `createOpencodeMcpCatalog` servers and ignore `config/mcp_config.json` in `acp_home_mirror`.
  - Default rollout: keep `"native"` as default initially. After the fork API extension, plugin bridge implementation, and owner-driven live E2E prove parity, flip the default to `"bridge"` in a separate change.

`acp_mcp_include` / `acp_mcp_exclude` select which enabled OpenCode MCP servers are exposed. The same server filter applies to tools, resources, resource templates, and prompts; exclude always wins over include. `HARD_DENYLIST` remains authoritative for MCP tool ids/names.

Mirroring and scope behavior:

- In `"bridge"` mode, any `config/mcp_config.json` entry in `acp_home_mirror` (default or explicit custom) is ignored, with a diagnostic warning; plugin-owned symlinks in derived profiles are removed best-effort only after verifying the link target matches a known plugin mirror source. Regular files, foreign symlinks, and custom mirror entries are left untouched.
- `acp_mcp_scope: "inherit"` / `"custom"` or an explicit `acp_gemini_dir` may point at a user-owned Gemini root containing `mcp_config.json`. In bridge mode these user files are never modified; Doctor/logs emit a warning that native MCP there may still be loaded by agy, and bridge remains active.
- In `"native"` mode, `acp_home_mirror`, `acp_mcp_scope`, `acp_gemini_dir`, and `createOpencodeMcpCatalog` retain current behavior and defaults.

## OpenCode Fork Plugin API Extension

Implement generic, upstream-friendly server JS host APIs in the `opencode` fork before the plugin bridge work. This phase is scoped to the server JS plugin host (`packages/core`, `packages/plugin` Effect/Promise types, generated client types); Rust ABI/TUI compat/native/script carriers are not changed for this migration.

- Extend `ctx.mcp` with generic resources/prompts operations alongside `list`/`transform`/`reload`:
  - metadata listing for enabled MCP servers (resources, resource templates, prompts), based on `Mcp.Service` `resources()`, `resourceCatalog()`, and `prompts()`
  - resource read (`readResource`) and prompt get (`prompt`)
  - all operations accept the calling `sessionID` so the host performs OpenCode permission assertions before content access
- Permission enforcement stays single-source in the host:
  - metadata list operations (`resources/list`, `resources/templates/list`, `prompts/list`) are served without an extra permission prompt once the session is authorized by the bridge
  - `resources/read` asserts the existing `opencode_read_mcp_resource` action with resource `${server}:${uri}`
  - `prompts/get` asserts a new `opencode_get_mcp_prompt` action with resource `${server}:${name}`
  - existing tool-side actions (`opencode_list_mcp_resources`, `opencode_read_mcp_resource`, MCP tool tool-name actions) remain unchanged
- Publish `mcp.prompts.changed` as a public plugin event in schema/event manifest and regenerated client/Rust/plugin types. `mcp.resources.changed` and `mcp.status.changed` are already public; tool catalog changes are observed through `ctx.tool.transform` rebuilds (do not expose `mcp.tools.changed` publicly in this migration).
- Update event-manifest tests and generated artifacts accordingly. Validate that plugins on older hosts without these `ctx.mcp` methods still detect absence at runtime and degrade gracefully.

## Bridge Protocol and Behavior

`opencode-tools` remains the single aggregator MCP server name and process.

- Aggregator protocol:
  - advertise capabilities for `tools`, `resources` (including templates where supported), and `prompts`
  - handle `initialize`, `initialized`, `tools/list`, `tools/call`, `resources/list`, `resources/templates/list`, `resources/read`, `prompts/list`, `prompts/get`
  - keep metadata pagination/cursor passthrough where the MCP SDK returns it; unknown methods return JSON-RPC method-not-found
- Loopback host server:
  - retain bearer-token auth, 127.0.0.1 binding, 2 MiB request-body cap (with explicit diagnostic if larger resource results are rejected), and aux-session isolation
  - add proxy routes for resources/prompts analogous to existing `/tools/list` and `/tools/call`
  - require `_meta["antigravity.google/conversation_id"]` on tools, resources, and prompts requests; reject requests missing it or resolving to `isAux` with 403
  - MCP tools/resources/prompts calls are permission-asserted through the host `ctx.mcp` APIs with the resolved `sessionID`
- Surface filtering:
  - tools: enabled OpenCode MCP servers filtered by `acp_mcp_include` / `acp_mcp_exclude`, then `HARD_DENYLIST`; expose OpenCode MCP tool ids through `opencode-tools`
  - resources/templates/prompts: only servers selected by the same include/exclude filter
  - built-in/local OpenCode tools remain gated by `acp_tool_expose` and `acp_tool_expose_allowlist`
- Dynamic catalog refresh:
  - compute a bridge catalog signature covering exposed tools, resources/templates, and prompts
  - observe `ctx.tool.transform` rebuilds, `mcp.resources.changed`, and `mcp.prompts.changed`; when the signature changes, trigger the existing in-process agy session reload (`session/load`) / stack refresh best-effort so agy re-probes MCP descriptors
  - no periodic polling; record a diagnostic if a reload fails
- Failure modes:
  - host lacks `ctx.session.tool`, bridge fails to start, or `opencode-tools` aggregator is unavailable in bridge mode: fail closed (do not spawn native MCP servers automatically); surface an actionable Doctor diagnostic and log warning
  - host has `ctx.session.tool` but lacks the new resources/prompts `ctx.mcp` methods: degrade to tools-only bridge with a Doctor warning naming the missing APIs; still do not spawn native MCP
  - agy omits `_meta` conversation id on resources/prompts requests: fail closed with 403 + diagnostic. Verify live with agy first; if agy omits it, implement a follow-up decision for per-session bridge credentials binding to `sessionID` before enabling those surfaces
- Doctor diagnostics report transport mode, active bridge surfaces (tools/resources/prompts), degraded state, ignored `acp_home_mirror` entries, custom/legacy Gemini-root MCP warnings, and reload failures.

## Implementation Tasks

### Phase 1: OpenCode fork (merge first)

1. Extend server JS plugin host `ctx.mcp` with generic resources/prompts operations.
   - Update `packages/core/src/plugin/host.ts`, `packages/plugin/src/effect/mcp.ts`, `packages/plugin/src/promise/mcp.ts`, `packages/plugin/src/promise/adapter.ts`, generated types, and tests.
   - Accept `sessionID` and enforce host-side permission assertions: no prompt for metadata list; `opencode_read_mcp_resource` for resource read; new `opencode_get_mcp_prompt` for prompt get.
   - Map core `Mcp.Service` error/degradation behavior explicitly (missing server, disconnected client, per-server failures, `ui://` filtering if applicable).
2. Publish `mcp.prompts.changed` as a public plugin event.
   - Update `packages/schema/src/mcp-event.ts`, `packages/schema/src/event-manifest.ts`, core emission wiring as needed, regenerated client/Rust/plugin artifacts, and event-manifest tests.
   - Keep `mcp.tools.changed` internal; document tool-change observation through `ctx.tool.transform`.
3. Fork verification.
   - Unit/integration tests for resources/prompts host methods, permission assertions, event visibility, and generated artifacts.
   - Confirm existing server JS host plugin ABI and older-host runtime detection degrade cleanly.

### Phase 2: `opencode-antigravity-acp` plugin (after Phase 1)

1. Add `acp_mcp_transport` setting (`native` default, `bridge` opt-in) to schema/registry; regenerate `docs/SETTINGS.md` and `assets/antigravity.schema.json`; document rollout.
2. Extend the bridge protocol and loopback server for MCP resources/templates/prompts while keeping the single `opencode-tools` server and existing tool routes; add meta authorization and aux rejection.
3. Integrate OpenCode MCP catalog filtering for tools/resources/templates/prompts with `acp_mcp_include`/`acp_mcp_exclude`; keep built-in/local tool exposure gated by `acp_tool_expose`/allowlist and MCP independent.
4. Disable native MCP paths in bridge mode: suppress `createOpencodeMcpCatalog` ACP servers, ignore `config/mcp_config.json` in `acp_home_mirror` with diagnostic, remove only verified plugin-owned profile symlinks, and warn on custom/legacy Gemini-root MCP config.
5. Add runtime host capability detection, tools-only degraded mode for partial host API, fail-closed diagnostics for missing `session.tool`/bridge startup failures, and Doctor reporting.
6. Implement bridge catalog signature tracking and auto-reload triggers from `ctx.tool.transform`, `mcp.resources.changed`, and `mcp.prompts.changed` best-effort.
7. Add unit tests for transport selection, host API detection/degradation, aggregator resource/prompt methods, host-server auth/meta/pagination/limits, include/exclude filtering across all surfaces, mirror ignore/cleanup, custom-scope warnings, signature reload, and Doctor diagnostics.
8. Extend live smoke/E2E scripts and docs (`README.md`, `docs/ARCHITECTURE.md`, `docs/architecture/profiles-and-rpc.md`, `CHANGELOG.md`).

## Acceptance Criteria

- With `acp_mcp_transport: "bridge"`, an agy turn can list and call selected OpenCode MCP tools via `call_mcp_tool(ServerName="opencode-tools", ToolName=...)`, list/read resources, and list/get prompts through `opencode-tools` (subject to live agy prompt-surface verification).
- Derived profiles in bridge mode have no plugin-created `.gemini/config/mcp_config.json` symlink, and ACP `mcpServers` contains no native OpenCode MCP server definitions.
- Active profile stacks in bridge mode spawn no native MCP server children (only `opencode-tools` aggregator and agy internals); `agy usage --json` remains MCP-free.
- MCP exposure still works in bridge mode when `acp_tool_expose: false`; built-in/local tool exposure remains gated by `acp_tool_expose` + allowlist.
- Permission prompts, TUI tool cards, hard denylist, and aux-session tool-free isolation remain correct for tools and new resources/prompts calls; metadata list does not prompt, read/get does.
- Host missing full API degrades to tools-only with Doctor warning; missing `session.tool`/bridge failure fails closed with Doctor diagnostic and no automatic native MCP fallback.
- `acp_mcp_transport: "native"` reproduces pre-migration behavior and is covered by tests.
- Full verification pipeline passes and a two-axis review records no blocking findings.

## Risks

- Whether agy attaches `_meta["antigravity.google/conversation_id"]` to resources/prompts requests is unverified; bridge must fail closed until live trace confirms it, and per-session credentials may be needed if absent.
- Whether agy exposes MCP prompts to the model (beyond protocol prompts/list/get support) is unverified; live E2E must confirm before flipping the default.
- OpenCode host MCP permission behavior is currently inconsistent (prompt slash commands perform no assertion; resource tools assert). New host APIs must make permission enforcement consistent and avoid bypass paths.
- Extending `ctx.mcp` and public events touches core host, Effect/Promise plugin types, schema manifests, and generated client/Rust artifacts; keep the fork change generic and add focused tests.
- Removing `config/mcp_config.json` mirroring in bridge mode changes availability for Gemini-only servers until they are registered in OpenCode or the `native` escape hatch is selected.
- Existing custom `acp_home_mirror` entries or custom/legacy Gemini roots can bypass plugin cleanup; warnings and diagnostics must make residual native MCP risk visible.
- Auto-reload of agy sessions on catalog signature changes may cause session/load churn; debounce/coalesce signature changes and report reload failures.

## Rollout

1. Implement and merge the OpenCode fork PR first (generic `ctx.mcp` resources/prompts API + `mcp.prompts.changed` public event + verification).
2. Implement the plugin change with `acp_mcp_transport` default `"native"`; bridge mode is opt-in and degrades to tools-only on older hosts.
3. Run owner-driven live E2E in bridge mode: verify tools/resources/prompts through `opencode-tools`, confirm `_meta` conversation id trace, verify zero profile-local MCP child processes, and check permission/aux isolation; record any NOT PERFORMED items explicitly.
4. Fix parity gaps found live; keep `native` as escape hatch.
5. Flip default `acp_mcp_transport` to `"bridge"` in a separate change with docs, schema regeneration, and migration notes.
6. Keep quota isolation regardless of transport mode.

## Live E2E Checklist (owner-driven; NOT PERFORMED until run)

1. Start with fork API extension merged and plugin built/restarted.
2. Set `acp_mcp_transport: "bridge"` and verify an agy turn can list/call at least one OpenCode MCP tool through `opencode-tools` and list/read at least one MCP resource and list/get at least one MCP prompt where supported by agy.
3. Confirm permission prompts appear for MCP tool calls, `resources/read`, and `prompts/get`, while `resources/list`, `resources/templates/list`, and `prompts/list` do not trigger extra prompts.
4. Confirm aux sessions remain tool-free and cannot call MCP tools/resources/prompts.
5. Confirm derived profiles have no `mcp_config.json` symlink and no native MCP child processes spawn for `agy acp` or `agy usage`.
6. Verify Doctor diagnostics show active bridge surfaces and warnings for ignored `acp_home_mirror` mcp_config entries and custom/legacy Gemini roots.
7. Verify runtime catalog changes trigger session reload best-effort and that timestamps/permissions do not deadlock.
8. Verify `acp_mcp_transport: "native"` still uses current mirror/ACP MCP paths unchanged.
