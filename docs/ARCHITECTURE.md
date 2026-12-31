# Architecture Guide

OpenCode plugin for Google Antigravity over the Agent Client Protocol (ACP).
All inference goes through Google's official `agy` binary over ACP. Credentials,
token refresh, model catalog, tools, and the primary conversation loop belong to
`agy`. The native fetch interceptor, OAuth flow, request transformation, account
rotation, and `google_search` are removed.

## Overview

The OpenCode host loads `opencode-antigravity-acp` (`src/v2.ts`, entrypoint
`index.ts`). On setup the plugin registers only provider `antigravity-acp` via
OpenCode's native `@opencode/ai/providers/google` package with a
`ctx.session.hook("http.request", ...)` short-circuit to `activeFetch()`. There
is no native Google provider, no `ctx.integration`, no `ctx.tool.transform`, no
native model transforms, and no `ctx.aisdk.hook`.

Every model request flows through `ProfileRequestRouter`, which reads
`x-opencode-session-id`, binds an unmapped session to the current default
profile, and dispatches to that profile's lazy ACP stack (`AcpTransport` +
`AcpRuntime`). Each profile isolates credentials, runtime children, conversation
mappings, health state, and auxiliary sessions under its own gemini root.
Login/quota commands run with `HOME=<profile home>`; named-profile ACP runtime
children keep the real user `HOME` for child shells and pass
`--gemini-dir <profile.home>/.gemini` with file-token storage pinned
(agy 1.6.4 redirects credential lookup as well as state when pinned).

Every non-trivial source file opens with a `Purpose` / `Data & Logic Flow` /
`Key Components` header comment.

## Deep-Dive Subsystem Docs

| Document | Scope |
| --- | --- |
| [tool-display-and-bridge.md](architecture/tool-display-and-bridge.md) | Tool display (native/narration), FIFO barrier, `call_mcp_tool`, diff metadata, edit attribution, V1 allowlist, `LocalToolBridgeServer`, stdio thin proxy, single-gate ACP-hop auto-allow, Mode A policy-enforcer native subagent guard, `src/v2.ts` bridge wiring |
| [sessions-and-mcp-reload.md](architecture/sessions-and-mcp-reload.md) | Session-map commit/divergence, PDF `resource` blobs, compaction checkpoints, per-connection `WeakMap` residency, live MCP reload, auxiliary isolation, `ask_question` elicitation, shadow subagent sessions |
| [deid-and-hooks-shim.md](architecture/deid-and-hooks-shim.md) | Deid partial/strict modes, outbound/inbound transforms, strict-mode scanner and heartbeat watch, `shim-core`/`shim`/`provision`, JSONL diagnostics sink |
| [profiles-and-rpc.md](architecture/profiles-and-rpc.md) | Profile home validation, dotfile linking, `buildProfileEnvironment` / `buildProfileRuntimeEnvironment`, derived named-profile `--gemini-dir`, `SettingsService`, `AntigravityDashboardRpc`, `/antigravity` TUI dashboard contract |
| [SETTINGS.md](SETTINGS.md) | Generated settings reference (`src/plugin/config/registry.ts`) |
| [ACP-AGENTS-OVERLAY.md](ACP-AGENTS-OVERLAY.md) | Dynamic hybrid subagent overlay (Mode A / Mode B) |
| [COMPATIBILITY.md](COMPATIBILITY.md) | Host compatibility matrix and feature-detection fallbacks |
| [VERIFICATION.md](VERIFICATION.md) | Verification events, pipeline gates, and verify-once cache |

## Module Structure

```
src/
├── v2.ts                 # OpenCode V2 plugin registration & lifecycle (ACP only)
├── index.ts              # Package entrypoint, exports AntigravityV2Plugin
├── tui.ts                # /antigravity and /ag dashboard plugin
├── tui/                  # Dashboard panels and OpenTUI JSX view adapter
└── plugin/
    ├── acp/              # ACP transport, runtime, session map, catalog, limits, elicitation, tool display, host/ adapters
    ├── compaction/       # Compaction alignment, validation, soft-error detection
    ├── config/           # Registry, Zod schema, loader, writer, models, updaters
    ├── deid/             # Vendored vault/engine, outbound/inbound transforms, scanner, strict watch, hooks shim
    ├── expose/           # V1 allowlist, shared guards, loopback host server, stdio proxy, bridge builder, capabilities/
    ├── migration/        # Legacy account backup and purge
    ├── policy-enforcer/   # Shared agy hook contract, atomic state, controller, executable, provisioner
    ├── profiles/         # Isolated homes, dotfiles, health benching, auth, quota, router, runtime manager
    ├── dashboard-rpc.ts  # AntigravityDashboardRpc handlers
    ├── doctor.ts         # collectDoctorReport
    ├── logger.ts         # createLogger and diagnostics file sink
    ├── paths.ts          # resolvePluginPaths
    ├── settings-service.ts
    └── startup.ts
```

## Key Design Patterns

1. **Single ACP inference path:** All inference flows through `agy acp`; zero direct requests hit Google endpoints. Availability depends on the `agy` presence probe; benches are enforced per profile at request time.
2. **Uniform derived profile roots, shared conversations, and home mirroring:** `ProfileRuntimeManager` builds one lazy `ProfileStack` (transport + runtime) per profile with `AGY_CLI_DISABLE_AUTO_UPDATE=true` and S1-blocked variables removed. Under the default `acp_mcp_scope: "managed"` with empty `acp_gemini_dir`, both named profiles and the built-in profile use plugin-owned homes (`<profilesDir>/<storageId>/home` or `<profilesDir>/builtin/home`, mode `0700`, v2 owner marker `0600`), keep the real user `HOME` and `REAL_HOME` in `buildProfileRuntimeEnvironment`, pin `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`, and pass `--gemini-dir <profile.home>/.gemini`. On first resolution, any legacy `managedGeminiDir()` root moves once via `rename` to `<builtinHome>/.gemini` with `.migrated-from-managed` (fail-open to legacy real-HOME mode on rename error, requiring one-time built-in sign-in on success). Escape hatches (`inherit`, `isolated`, `custom`, or explicit `acp_gemini_dir`) keep legacy unpinned real-HOME behavior for the built-in profile; login, auth, quota, and model-catalog commands use `buildProfileEnvironment` (`HOME=<profile home>`). Before linking shared conversations, `ensureHomeMirror` symlinks allowlisted `acp_home_mirror` entries (default `config/skills.json`, `config/mcp_config.json`) from `<REAL_HOME>/.gemini` into each derived profile root while rejecting traversal and credential/state paths (writes by `agy` through a mirrored link modify the user's original file). Eligible derived roots then symlink `<geminiRoot>/antigravity-cli/conversations` to `sharedConversationsDir` (`$XDG_STATE_HOME/opencode-antigravity-acp/shared/conversations`, mode `0700`) via `ensureSharedConversationsLink`, keeping per-profile OAuth tokens, `conversation_summaries.db`, `aux/settings.json`, and plugin hooks isolated while leaving standalone `~/.gemini/antigravity-cli/conversations/` untouched. The global child registry caps concurrent `agy acp` children at `acp_max_concurrent_children` (default 4). See [profiles-and-rpc.md](architecture/profiles-and-rpc.md).
3. **Session binding, shared primary store, and profile resolution:** `ProfileRequestRouter.fetch` binds unmapped `x-opencode-session-id` requests to the current `default_profile`; headerless requests use the built-in profile (`builtin_profile_name`, default `"system"`, with legacy `"default"` read aliasing) without persisting. For shared-conversations stacks, `createSharedAwareSessionStore` stores primary records under `acp/session/shared/` (with transparent read-through migration from `acp/session/<profileNamespace>/`) so switching profiles preserves the shared primary `agy` session (`continuedConversation: true`) while auxiliary keys remain profile-namespaced.
4. **Persistent notice benching:** TOS, verification, and license notices bench a profile immediately under `profile/health` and clear only through explicit `retry after review` (`ProfileHealthService.retryAfterReview`). Auth, quota, and security notices do not bench.
5. **Full context windows and OpenCode-managed compaction:** `acpModelLimits(modelId)` advertises full base windows from `ACP_BASE_WINDOWS` / `ACP_FALLBACK_WINDOW`. `AGY_CLI_AUTO_COMPACT_OVERRIDE` is never injected and inherited values are stripped from `spawnEnv`. Legacy `acp_auto_compact_override` is retired in `OBSOLETE_CONFIG_KEYS`.
6. **Deterministic session-map continuity:** `AcpSessionMap` commits only the delivered prefix on establishment and advances on prompt success only. Forward turns with non-user prefix drift and an intact user-message spine stay on `delta` (`driftResync: true`) and resync stored fingerprints on commit; true reverts without a matching checkpoint select `replayFresh` with untrimmed `prefixBlocks` packed via `planChunkedPrefix` (up to `6 x 120 KB`, removing the 16 KB cap from `planTurn`). On cold-start `session/load`, transient failures retry once (`LOAD_RETRY_DELAY_MS`, default 500 ms) and fail explicitly without removing the persisted mapping; only permanent missing sessions (`-32002` / absent `.db`) discard the record and run chunked replay. Per-connection residency (`loadedSessions`, `appliedConfig`, `appliedMcpSignature`) lives in `WeakMap`s, and primary turns resolve live MCP servers with drift reload via `session/load`. See [sessions-and-mcp-reload.md](architecture/sessions-and-mcp-reload.md).
7. **Single-use permission replies:** `selectPermissionOption` returns only `allow_once`/`reject_once` (`allow_always`/`reject_always` are never selected). Target mutations on a pending permission fail closed (`cancelled`). For primary, allowlisted, non-denylisted `opencode-tools` calls over the active loopback bridge, the ACP hop auto-allows once so OpenCode's `permission.assert(...)` acts as the single interactive gate. See [tool-display-and-bridge.md](architecture/tool-display-and-bridge.md).
8. **Tool display (native or narration):** Uses native tool parts when the host exposes `ctx.session.toolPart`, otherwise text narration per `acp_tool_narration`. Includes `call_mcp_tool` display mapping, duplicate bridged-card suppression (excluding direct local capabilities), `rawOutput`/`output` fallback (with documented `agy` 1.6.4 wire omissions), LCS diff metadata, per-session workdir, and content-free edit attribution journals (`P-20261227-01`). See [tool-display-and-bridge.md](architecture/tool-display-and-bridge.md).
9. **Auxiliary session isolation and cross-model in-place compaction (R9):** `title` and `generate` run in isolated tool-free agy ACP sessions (`AuxiliaryToolGuard`) spawned with `--cli_dir_name aux` so they share the profile's single primary login while writing deny-all settings to `<profile.home>/.gemini/antigravity-cli/aux/settings.json` (mode `0600`, no `aux-home` second login required). Eligible `compaction` requests run warm in-place on the primary session behind a reverse-fork `preSnapshotID`, including across `agy` model switches via `conn.setModel`, with automatic fallback to isolated `aux:<id>:compaction`. Auxiliary sessions always receive `[]` MCP servers and fail locally when `acp_aux_requests` is `skip`.
10. **Config v2 provenance:** `loadConfigState` merges defaults, user, and project configs, ignores user-only keys in project config, and reports diagnostics without auto-rewriting. Explicit writes use `writeUserConfig` (atomic rename, mode `0600`, `0700` backup dir).
11. **Connection setup cap:** `AcpConnection.spawn` and `requestCapped` (`session/new`, `session/load`, `session/fork`) enforce an abortable 60-second `SETUP_TIMEOUT_MS`, killing stalled children.
12. **Headless and interactive question delivery:** Pre-classifies headless turns (`ask_question` completed via `notifyToolCallUpdate` for numbered text fallback) and maps interactive `elicitation/create` schemas to OpenCode forms with short tab headers (`Q1`, `Q2`, ...), inline `<question>_other` write-in rows, and `session/cancel` on interactive dismiss. See [sessions-and-mcp-reload.md](architecture/sessions-and-mcp-reload.md).
13. **Deid outbound masking and inbound restore:** Masks prompts outbound before dispatch and restores display fields inbound through `AcpConnection.emitUpdate`. Strict mode adds static shim deny rules, `restoreAndScan` (`[REDACTED:deid]`), and heartbeat watching. See [deid-and-hooks-shim.md](architecture/deid-and-hooks-shim.md).
14. **Tool exposure bridge and invariants:** Opt-in (`acp_tool_expose: false`, allowlist `[]`). Loopback `LocalToolBridgeServer` (`127.0.0.1:0`, timing-safe 256-bit bearer token) serves `GET /tools/list` and `POST /tools/call`; stdio `aggregator.js` proxies when credentials are set and falls back to local `CAPABILITIES` otherwise. `HARD_DENYLIST` is non-overridable. See [tool-display-and-bridge.md](architecture/tool-display-and-bridge.md).
15. **Shadow subagent sessions (option 3b):** When `acp_subagent_shadow_sessions` is enabled (default), `invoke_subagent` calls mirror into read-only shadow OpenCode child sessions correlated through the `subagent-reporter` hook bundle. See [sessions-and-mcp-reload.md](architecture/sessions-and-mcp-reload.md).
16. **Doctor report pagination and diagnostics sink:** Doctor collects read-only state on demand (config, benches, tool-part mode, exposure support, deid posture, legacy artifacts) with explicit pagination and `ctrl+r` refresh. `configureFileSink` appends `warn`/`error` entries to `<stateDir>/logs/diagnostics.log` (`0700`/`0600`). See [profiles-and-rpc.md](architecture/profiles-and-rpc.md).
17. **Single-stage login, pre-Turn-1 binding, and TUI integration (R9-R11):** Login uses one stage (`profileLoginStart` / `profileLoginComplete`) with `force: true` credential overwrite, a 30s in-memory auth status TTL cache, and ephemeral in-memory `accountEmail` (never logged or persisted). Subagents inherit their ancestor session's bound profile (`parentSessionID`, cycle-guarded, max depth 8). On Home, pending profile selection queues in `ctx.storage.memory`, binds deterministically on `experimental.providerUi.onSessionCreated` on fork hosts (with stock `session.created` fallback), and surfaces footer badges (`prompt.footer.status` / `home.footer.status`), `showQuickProfilePicker`, nested `ESC` navigation, in-place Quota/Status refresh, and Zod-typed Settings editors with `null` unset sentinel. See [profiles-and-rpc.md](architecture/profiles-and-rpc.md).
18. **Mode A native subagent guard (P-20261230-01):** When the exposure bridge is active and `subagent` is exposed, the plugin provisions the shared `policy-enforcer` agy hook bundle and atomically writes per-gemini-root state (`subagentBridged`, `guardEnabled`, per-conversation overrides). `acp_native_subagent_guard` (default on) denies native `invoke_subagent` in every Mode A conversation, including child/shadow conversations, with `acp_native_subagent_allowlist` permitting only the conversation mapped to a listed OpenCode session; Mode B is pass-through. Fail-open on missing/corrupt state or hook error with bounded synchronous `policy.log` logging. See [tool-display-and-bridge.md](architecture/tool-display-and-bridge.md).

## Request Flow

1. **Setup:** `AntigravityV2Plugin.setup` loads config, caps concurrent children, probes `agy` presence, runs `runStartup`, builds profile manager/router/services/dashboard RPC, registers a single `ctx.mcp.transform` observer, starts `LocalToolBridgeServer` when enabled on a compatible host (configuring the Mode A policy-enforcer guard on the manager), and wires `http.request` and `context` hooks.
2. **Dispatch:** `ProfileRequestRouter.fetch` resolves the session profile and calls `AcpTransport.fetch`. `SseSynthesizer` streams frames incrementally (dropping updates after stream cancellation). Model selection composes family + variant tier via `session/set_model` (falling back to base id on rejection). Final usage derives `promptTokenCount` from attributed `usage_update` occupancy (clamped to base window), emits progressive occupancy-only deltas mid-turn, and scales `cachedContentTokenCount`. A 429/`RESOURCE_EXHAUSTED` with both `systemPrompt.append` and mirrored MCP servers before any update retries once without append.
3. **Tools & auxiliary calls:** Built-in `agy` tools go through `ctx.permission.assert`; bridged `opencode-tools` calls run via `ctx.session.tool.execute` with a single OpenCode permission prompt. Auxiliary calls stay isolated and tool-free.

## Config Schema v2, Model Catalog, and Migration

- **Config:** Single source of truth is `SETTINGS` in `src/plugin/config/registry.ts`; `docs/SETTINGS.md` and `assets/antigravity.schema.json` are generated by `npx tsx script/build-settings-docs.ts` and `npm run build:schema`. User-only keys: `profiles`, `default_profile`, `builtin_profile_name`, `max_profiles`.
- **Model catalog:** `ACP_STATIC_CATALOG` holds `agy` 1.6.0-verified ids (including `gemini-helium-*` and orchestrator models, dropping `gemini-pro-orchestrator-argon`). `ACP_BASE_WINDOWS` defines tierless windows (hydrogen/neon: `1M/262,144`; helium: `1M/65,536`; Claude 5.5 (Opus and Sonnet): `1M/64,000`; fallback: `200K/64,000`).
- **Migration:** Legacy `antigravity-accounts.json` is deleted only after a verified `0600` backup and valid effective config; backups are never auto-deleted.

## Key Functions Reference

- `AntigravityV2Plugin.setup(ctx)` — provider registration and lifecycle.
- `setActiveRouter(fetch)` / `activeFetch()` — `globalThis`-backed reload indirection so stale closures captured before plugin reload delegate to the newest generation.
- `loadConfigState(directory, env?)` / `loadConfig(directory, env?)` — provenance-aware v2 config load.
- `writeUserConfig(input)` — atomic user-config write with `0600` backup.
- `ProfileRequestRouter.fetch(input, init?)` — per-profile request dispatch.
- `ProfileRuntimeManager.getStack(profile)` — lazy per-profile ACP stack.
- `buildProfileRuntimeEnvironment(input)` — ACP runtime child env (real HOME, cache defaults); `buildProfileEnvironment(input)` — login/auth/quota env (profile HOME).
- `provisionPolicyEnforcer(input)` / `evaluatePreToolUse(input)` — shared hook bundle and Mode A guard contract.
- `ensureSharedConversationsLink(input)` — idempotent symlink migration from `<geminiRoot>/antigravity-cli/conversations` to `sharedConversationsDir`.
- `ensureHomeMirror(input)`: idempotent realtime symlink mirroring of allowlisted `acp_home_mirror` entries from `<REAL_HOME>/.gemini` into derived profile roots.
- `migrateLegacyManagedRoot(input)`: one-time rename from legacy `managedGeminiDir()` into `<builtinHome>/.gemini` with fail-open fallback.
- `analyzeWorkspaceRuleDedupe(systemPrompt, workspaceDirs, readRuleFile?, maskForMatch?)`: exact `AGENTS.md` deduplication (including fail-closed matching in the masked space when `maskForMatch` is provided from `DeidActivation.maskText`) returning structured miss reasons and `matchedForm` (`exact` or `masked`) for debug logging without leaking prompt text.
- `ProfileService.renameProfile(input)` — built-in and named profile rename with active-turn guard, idle stack disposal, owner-marker update, and binding/bench migration.
- `ProfileHealthService.retryAfterReview(profileID)` — explicit bench clearing.
- `QuotaService.get(profileID, { force? })` — on-demand cached quota.
- `SettingsService.save(input)` — validated settings write.
- `collectDoctorReport(input)` — aggregated content-free diagnostics report.
- `selectToolDisplay(input)` — native vs narration display selection.
- `deriveCompactionPlan(input)` — compaction env and window derivation.
