# Batch B Design Spec: Per-Profile Model Catalog Filtering, Mode A Shell Bridge, and Shadow Subagent Lifecycle

- **Status:** approved (2026-12-31, user-approved for execution; stacked on Batch A PR #84)
- **Date:** 2026-12-31
- **Parent design:** Follows Batch A (`2026-12-30-acp-batch-a-shared-conversations-and-profiles-design.md`, PR #84) and the user-approved 3-batch roadmap (`Batch A` -> `Batch B` -> `Batch C`)
- **Repositories:**
  1. `opencode` fork (`packages/plugin`, `packages/tui`)
  2. `opencode-antigravity-acp` (`src/plugin/profiles/`, `src/plugin/acp/`, `src/plugin/expose/`, `src/plugin/policy-enforcer/`, `src/plugin/config/`, `src/plugin/dashboard-rpc.ts`, `src/v2.ts`, `src/tui.ts`, `src/tui/panels.ts`, docs)
  3. `~/.config/opencode` (`plugins/orchestrator/`)

---

## 1. Problem Statement and Goals

Batch A stabilized ACP session continuity across profile switches and cold starts. Three operational gaps remain in daily multi-account and agentic use, each empirically verified against `agy 1.6.4`:

1. **Free-tier accounts see unsupported paid models (Workstream B1):**
   - Live probing confirms `pro-fadlonudin86` advertises 23 models (`gemini-4-neon-*`, `gemini-4-carbon-*`, `gemini-helium-*`, `gemini-4-hydrogen-*`, `gemini-pro-orchestrator*`, `claude-opus-5-5-*`, `claude-sonnet-5-5-*`), while `free-tier` advertises exactly 8 models (`gemini-helium-*` and `gemini-4-hydrogen-*`).
   - `opencode-antigravity-acp` registers the full static catalog globally in `src/v2.ts` without per-profile filtering. Users on `free-tier` see Neon, Carbon, Orchestrator, and Claude in `/models`, and switching from a Pro profile to `free-tier` leaves the session pointed at an unsupported model.
   - `~/.config/opencode/plugins/orchestrator/` has no visibility into the active session's per-profile ACP catalog and can route or rescue a `free-tier` session to paid models. In addition, empirical Test 1 proved that `session/set_model` across effort tiers on `agy` (for example `gemini-4-neon-medium` -> `gemini-4-neon-high`) produces `cachedReadTokens: 0` (cold cache on the first turn after the switch), whereas `utility-scorer.ts` currently treats same-base variant switches as warm-cache / exempt from compaction-before-switch evaluation.

2. **Shell commands run by `agy` cannot be interrupted per command (Workstream B2):**
   - `agy` executes `run_command` internally and reflects it to OpenCode only as a `displayOnly` tool part. Because `"shell"` is currently in `HARD_DENYLIST` (`src/plugin/expose/allowlist.ts`), commands never enter OpenCode's Shell tab and cannot be killed individually (`composer.shell.kill`) without aborting the entire turn.
   - Exposing OpenCode's `shell` tool through the existing loopback `opencode-tools` bridge and enforcing Mode A via `policy-enforcer` (blocking native `run_command` unless allowlisted) gives OpenCode ownership of shell execution, live streaming, and per-command interruption.

3. **Shadow child sessions for native `agy` subagents flip to `done` prematurely (Workstream B3):**
   - `agy`'s `invoke_subagent` is asynchronous: the tool call completes in under a second with `{ conversationId, status: "running" }` while the child conversation continues executing in the background.
   - `src/plugin/acp/host/opencode-shadow-subagent.ts` currently writes `state: "completed"` immediately in `handleTerminal()` before starting `correlate()`, and polls `events.jsonl` on a 1 s interval capped at 90 s. Long-running subagents show as done immediately and miss reports beyond 90 s.

### Goals

- **B1:** Detect and cache each profile's supported ACP model catalog (from passive `session/new`/`session/load`/`session/fork` observations and on-demand `agy models`), expose it via `antigravity.dashboard` RPC, hide unsupported models per active/pending profile in `/models` through provider-neutral fork `experimental.providerUi`, auto-switch to a compatible fallback model with an explanatory toast when switching to an incompatible profile, and align `orchestrator` with both per-profile ACP catalogs and cold-cache effort-tier switches.
- **B2:** Move `shell` out of `HARD_DENYLIST` into `preset:coding` (and therefore `preset:v1`), enforce Mode A native `run_command` denial through `policy-enforcer` behind `acp_native_shell_guard` (default `true`) and `acp_native_shell_allowlist` (default `[]`), update the Mode A dynamic overlay, and preserve auxiliary session isolation (`403 auxiliary_session` + `AUX_PERMISSIONS_DENY`).
- **B3:** Keep shadow child sessions in `state: "running"` after `invoke_subagent` completes whenever the reporter hook is active, replace the 90 s polling loop with event-driven `fs.watch` on `events.jsonl` (with no fixed timeout cap), and finalize any active shadow sessions cleanly when the parent turn ends, cancels, or fails so no shadow session or file watcher leaks.

### Non-Goals

- Footer quota display, settings toggles for footer items, Quota tab spacing, Settings prompt multiline layout, and Status/Doctor home-path removal (deferred to **Batch C**).
- Changing OpenCode's static `ctx.provider.transform` model registration globally per location (different sessions in the same location can be bound to different profiles simultaneously, so filtering must stay per-session / per-pending-profile).
- Persisting model catalogs or `accountEmail` to disk.

---

## 2. Workstream B1: Per-Profile Model Catalog Filtering and Orchestrator Alignment

### 2.1 `ProfileModelCatalogService` (`opencode-antigravity-acp`)

Create `src/plugin/profiles/model-catalog.ts`:

- **CLI output parser (`parseAgyModelsOutput(stdout: string): AcpModelInfo[]`):**
  - Splits `stdout` by `/\r?\n/`.
  - Accepts lines containing a tab separator (`<modelId>\t<displayName>`) where `modelId` (trimmed) matches `/^[a-z0-9][a-z0-9._-]*$/i` and `displayName` (trimmed) is non-empty.
  - Ignores preamble/status lines (such as `Fetching available models...`), blank lines, and error lines.
  - Deduplicates by `modelId`, preserving first-seen order.

- **Service (`ProfileModelCatalogService`):**
  - Dependencies: `{ getProfile(profileID), run: typeof runCommand, agyPath, now?: () => number }`.
  - Constants: `MODEL_CATALOG_TTL_MS = 5 * 60_000` (5 minutes), `MODEL_CATALOG_TIMEOUT_MS = 30_000`.
  - In-memory state only (zero disk writes, zero background `setInterval`):
    - `caches: Map<string, { models: AcpModelInfo[]; fetchedAt: number }>`
    - `inFlight: Map<string, Promise<ProfileModelsResult>>` (deduplicates concurrent `agy models` probes for the same profile).
  - **Passive warming (`observe(profileID: string, models: readonly AcpModelInfo[]): void`):**
    - When `models.length > 0`, clones and stores `{ models: [...models], fetchedAt: now() }`.
    - Wired from `AcpRuntime` (`onAvailableModels?: (models: readonly AcpModelInfo[]) => void` on `AcpRuntimeOptions`) through `ProfileRuntimeManager` (`onAvailableModels?: (profileID: string, models: readonly AcpModelInfo[]) => void`) whenever `session/new`, `session/load`, or `session/fork` returns non-empty `info.models.availableModels`.
  - **On-demand fetch (`get(profileID: string, options?: { force?: boolean }): Promise<ProfileModelsResult>`):**
    - Returns cached `{ ok: true, profileID, models, families: groupAcpModelFamilies(models), fetchedAt }` when fresh (`!force && now - fetchedAt < MODEL_CATALOG_TTL_MS`).
    - Otherwise resolves `profile = await getProfile(profileID)` and executes `agy models` via `runCommand` with `buildProfileEnvironment({ baseEnv: process.env, profileHome: profile.home, blockedVariables: S1_BLOCKED_ENV_VARIABLES, isDefaultHome: profile.builtin })`.
    - If `exitCode === 0` and `parseAgyModelsOutput(stdout).length > 0`, caches and returns `{ ok: true, ... }`.
    - Otherwise returns `{ ok: false, profileID, error, fetchedAt: now }` without throwing and without overwriting a non-empty error with stale data when `force: true`.
  - **Cache invalidation (`invalidate(profileID: string): void`):** deletes `caches.get(profileID)` and is called on `profileLoginComplete`, `profileDelete`, `profileRename` (all affected IDs), and `profileRetryAfterReview`.

- **Compatible fallback selector (`pickCompatibleFallbackModel`):**
  ```ts
  export type CompatibleModelCheck =
    | { readonly compatible: true }
    | {
        readonly compatible: false
        readonly fallback?: { readonly modelID: string; readonly variant?: CatalogTier }
      }
  ```
  - Given `{ currentModelID, currentVariant, supportedModels }`:
    1. Group `supportedModels` via `groupAcpModelFamilies(supportedModels)`.
    2. Look up `matched = families.find((f) => f.modelId === currentModelID)`.
    3. If `matched` exists:
       - If `matched.tiers.length === 0` (tierless model) or `currentVariant === undefined` or `matched.tiers.includes(currentVariant)`, return `{ compatible: true }`.
       - Otherwise pick the nearest tier in `matched.tiers` to `currentVariant` (by distance in `TIER_ORDER = ["low", "medium", "high", "xhigh"]`, tie-breaking toward higher tier) and return `{ compatible: false, fallback: { modelID: matched.modelId, variant: nearestTier } }`.
    4. If `matched` does not exist (for example `gemini-4-neon` on `free-tier`):
       - Pick target family in preference order: `"gemini-helium"` -> `"gemini-4-hydrogen"` -> `families[0]`.
       - If `families.length === 0`, return `{ compatible: false, fallback: undefined }`.
       - Pick variant for target family:
         - If `target.tiers.length === 0`: `variant = undefined`.
         - Else if `currentVariant` is in `TIER_ORDER`: pick exact match in `target.tiers`, else nearest tier in `TIER_ORDER` (tie-break higher).
         - Else prefer `"high"` -> `"medium"` -> `target.tiers[0]`.
       - Return `{ compatible: false, fallback: { modelID: target.modelId, variant } }`.

### 2.2 Dashboard RPC (`src/plugin/dashboard-rpc.ts`)

Add `profileModels` to `AntigravityDashboardRpc`:

- **Input:** `z.object({ profileID: z.string().min(1).optional(), sessionID: z.string().min(1).optional(), force: z.boolean().optional() })`
- **Resolution order:** explicit `profileID` -> `profiles.resolveForSession(sessionID)` when `sessionID` is provided -> current default profile (`list.find((p) => p.currentDefault) ?? list.find((p) => p.builtin)`).
- **Output:**
  ```ts
  z.object({
    ok: z.boolean(),
    profileID: z.string(),
    available: z.boolean(),
    models: z.array(
      z.object({
        modelId: z.string(),
        name: z.string(),
        tiers: z.array(z.string()),
      }),
    ),
    wireModelIds: z.array(z.string()),
    fetchedAt: z.number(),
    error: z.string().optional(),
  })
  ```
- `available` is `true` iff `ok === true && models.length > 0`. Callers fail open whenever `available === false` so signed-out or offline profiles never hide the entire `/models` picker.
- `DashboardRpcServices` gains optional `modelCatalog?: ProfileModelCatalogService` (wired in `src/v2.ts`); when omitted in minimal test fixtures, `profileModels` returns `{ ok: false, profileID, available: false, models: [], wireModelIds: [], fetchedAt: Date.now(), error: "model catalog service unavailable" }`.

### 2.3 Fork `opencode` TUI Surface (Provider-Neutral)

Follow the fork rebase discipline (thin localized insertions, zero `antigravity-acp` references):

1. **`packages/plugin/src/tui/context.ts`:**
   - Extend `ExperimentalProviderUiRegistration` with:
     ```ts
     readonly filterModel?: (input: {
       readonly providerID: string
       readonly modelID: string
       readonly sessionID?: string
     }) => boolean
     ```
   - Extend `UI["model"]` with:
     ```ts
     set?(
       model: { readonly providerID: string; readonly modelID: string; readonly variant?: string },
       options?: { readonly recent?: boolean },
     ): boolean
     ```
2. **`packages/tui/src/plugin/provider-ui.ts`:**
   - Export `isProviderModelAllowed(registry, input: { readonly providerID: string; readonly modelID: string; readonly sessionID?: string }): boolean`:
     - Collects all registrations matching `entry.registration.providerID === input.providerID && entry.registration.filterModel !== undefined`.
     - If none exist, returns `true`.
     - Evaluates each `filterModel(input)` inside `try/catch`; any `false` hides the model, and any thrown error fails open (`true`).
3. **`packages/tui/src/plugin/api.tsx`:**
   - Implement `ui.model.set(model, options)`:
     - Checks `host.local.model.available({ providerID: model.providerID, modelID: model.modelID })`; returns `false` if invalid.
     - Calls `host.local.model.set({ providerID: model.providerID, modelID: model.modelID }, options)`.
     - If `model.variant !== undefined` and `host.local.model.variant.list().includes(model.variant)`, calls `host.local.model.variant.set(model.variant)`.
     - Returns `true`.
4. **`packages/tui/src/component/dialog-model.tsx`:**
   - Read active `sessionID` via `useRoute()` (`route.data.type === "session" ? route.data.sessionID : undefined`).
   - Filter `models()` through `isProviderModelAllowed(providerUiRegistry, { providerID: model.providerID, modelID: model.id, sessionID })` inside a `visibleModels` memo used by `modelOptions`, `Favorites`, and `Recent` (so unsupported models disappear from every section of `/models` while other sessions on Pro still see all models).

### 2.4 Plugin TUI Integration (`src/tui.ts` and `src/tui/panels.ts`)

- **Reactive per-profile model filter (`src/tui.ts`):**
  - Maintain a reactive signal `allowedModelIdsByProfile: Record<string, ReadonlySet<string>>` populated asynchronously via `rpc.profileModels({ profileID })` whenever the active/pending profile changes (or when `badge()` resolves to a profile not yet in the cache).
  - Register `filterModel: ({ providerID, modelID }) => { ... }` inside `providerUi.register({ providerID: ACP_PROVIDER_ID, ... })`:
    - Determine the target profile ID for the current route (`pendingProfile.get()` on Home when set, else `badge()?.profileID`).
    - Look up `allowed = allowedModelIdsByProfile()[profileID]`.
    - If `allowed === undefined` (not yet fetched, signed out, or `available === false`), return `true` (fail-open).
    - Return `allowed.has(modelID)`.
- **Automatic model fallback on incompatible profile switch (`src/tui/panels.ts`):**
  - In `selectProfileForTarget`, after a successful profile switch (both active session via `rpc.profileSelect` and Home `pendingProfile.set`):
    - Inspect `const current = ctx.ui.model?.current?.()`.
    - If `current?.providerID === "antigravity-acp"`, call `rpc.profileModels({ profileID: profile.id })`.
    - When `res.available === true`:
      - Reconstruct `AcpModelInfo[]` from `res.models` (or pass `res.models` directly to a family-level overload of `pickCompatibleFallbackModel`).
      - If `!check.compatible && check.fallback !== undefined`:
        - Feature-detect `ctx.ui.model?.set`.
        - If available and `ctx.ui.model.set({ providerID: "antigravity-acp", modelID: check.fallback.modelID, variant: check.fallback.variant }, { recent: true })` returns `true`, show an `"info"` toast:
          `Switched model from ${formatModelRef(current.modelID, current.variant)} to ${formatModelRef(check.fallback.modelID, check.fallback.variant)} because profile ${profile.id} does not support ${current.modelID}.`
        - On stock hosts without `ui.model.set`, show a `"warning"` toast recommending `check.fallback` without throwing.

### 2.5 Orchestrator Alignment (`~/.config/opencode/plugins/orchestrator/`)

1. **Per-profile ACP model catalog consumer (`src/health/antigravity-models.ts`):**
   - Defines a local minimal `Rpc.define({ id: "antigravity.dashboard", events: {}, methods: { profileModels: ... } })` so `orchestrator` never imports across repositories.
   - Calls `ctx.rpc(AntigravityProfileModelsRpc).profileModels({ sessionID }, { signal })` with a 1,500 ms `AbortSignal.timeout` cap so the routing hot path never stalls.
   - Caches `{ available, allowedBaseIds: ReadonlySet<string>, fetchedAt }` per `sessionID` (30 s TTL; invalidated on `session.model.selected` or profile change).
   - **Fail-open contract:** if `ctx.rpc` is unavailable, the `antigravity.dashboard` RPC is not registered, the call times out/rejects, or `res.available === false`, returns `undefined` (no extra filtering).
   - **Filtering in `index.ts` and `src/routing/router.ts`:**
     - `SessionTurnRoutingOptions` accepts optional `allowedAcpModels?: ReadonlySet<string>` (containing base IDs such as `"antigravity-acp/gemini-helium"`, `"antigravity-acp/gemini-4-hydrogen"`).
     - Before scoring in `Router.route(...)`, when `allowedAcpModels !== undefined`, drop any candidate with `baseModelId(c).startsWith("antigravity-acp/") && !allowedAcpModels.has(baseModelId(c))`, recording the drop reason `"not supported by active antigravity profile"` for stop-early diagnostics.
     - In `rescueVirtualAutoIfNeeded` (`index.ts`), filter the rescue candidate list (`DEFAULT_CONCRETE_RESCUE_REF` and fallbacks) through `allowedAcpModels` so a `free-tier` session rescues to `gemini-helium`/`gemini-4-hydrogen` rather than `gemini-4-neon`.

2. **Cold-cache effort-tier switching (`src/routing/utility-scorer.ts`):**
   - Add pure exported helper:
     ```ts
     export function isColdVariantSwitch(currentModel: string, candidateModel: string): boolean {
       if (currentModel === candidateModel) return false;
       const currentBase = baseModelIdOf(currentModel);
       if (currentBase !== baseModelIdOf(candidateModel)) return false;
       return currentBase.startsWith("antigravity-acp/");
     }
     ```
   - In `scoreCandidatesByUtility`:
     - Keep `isStay = allowStickiness && currentModel !== undefined && modelRef === currentModel` (already exact match, so effort-tier switches already incur full uncached input cost and `latencyPenaltyForCandidate` switch penalty).
     - Replace `if (!isSameBase)` on the compaction-before-switch savings check with `if (!isSameBase || isColdVariantSwitch(currentModel, modelRef))` so large-context effort-tier switches on `antigravity-acp` accurately evaluate compaction savings instead of assuming a warm cache.
   - In `applyPrimaryWorkhorsePolicy`:
     - When `currentModel` is on `antigravity-acp/` and `stickyWarmth > 0`, preserve exact `c === currentModel` (not other variants of the same deferring Gemini base model), because switching `gemini-4-neon#medium` -> `gemini-4-neon#high` receives zero KV cache reuse on `agy` anyway.

---

## 3. Workstream B2: Mode A Bridged `shell` Tool and Native `run_command` Guard

### 3.1 Tool Exposure Allowlist (`src/plugin/expose/allowlist.ts`)

- Remove `"shell"` from `HARD_DENYLIST` (the remaining 11 hard-denylisted core/loop tools stay non-overridably blocked: `"read"`, `"write"`, `"edit"`, `"patch"`, `"grep"`, `"glob"`, `"question"`, `"todowrite"`, `"execute"`, `"file_diff"`, `"cancel"`).
- Add `"shell"` to `CODING_PRESET` (automatically included in both `preset:coding` and `preset:v1`).
- Unchanged security invariants:
  - `acp_tool_expose` remains default `false` and `acp_tool_expose_allowlist` remains default `[]`.
  - Auxiliary sessions (`title`, `compaction`, `generate`) still deny `mcp(*)` and `command(*)` via `AUX_PERMISSIONS_DENY`, and `LocalToolBridgeServer` still rejects any auxiliary `/tools/call` (including `shell`) with HTTP `403 { error: "forbidden", reason: "auxiliary_session" }`.
  - Every bridged `shell` invocation routes through OpenCode's `sessionTool.execute`, inherits OpenCode's permission rules, enters OpenCode's Shell tab (enabling per-command `composer.shell.kill`), and is deduplicated in `opencode-tool-part-gateway.ts` via `BridgedCallTracker` so no duplicate `call_mcp_tool` card is rendered.

### 3.2 Config Keys (`src/plugin/config/registry.ts` and `schema.ts`)

Add two config keys mirroring `acp_native_subagent_guard` / `acp_native_subagent_allowlist`:

| Key | Schema | Default | Scope | Channel / Applies | Semantics |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `acp_native_shell_guard` | `z.boolean()` | `true` | `both` | `acp-config` / `turn` | Denies `agy` native `run_command` via `policy-enforcer` PreToolUse hook while Mode A shell bridge is active (`acp_tool_expose` on and `shell` bridged). |
| `acp_native_shell_allowlist` | `z.array(z.string().min(1))` | `[]` | `both` | `acp-config` / `turn` | OpenCode session IDs permitted to call native `run_command` despite `acp_native_shell_guard`. Applies only to the mapped conversation; never inherited by child/shadow conversations. |

Update `acp_tool_expose_allowlist` description in `registry.ts` and synchronize `docs/SETTINGS.md`, `assets/antigravity.schema.json`, and `docs/architecture/tool-display-and-bridge.md` to pass `settings-registry` and `tool-exposure` doc-drift gates.

### 3.3 `policy-enforcer` Extension (`src/plugin/policy-enforcer/`)

Preserve backward-compatible `POLICY_ENFORCER_STATE_VERSION = 1` with optional boolean fields:

- **`contract.ts`:**
  - `PolicyConversationState`: add `readonly allowNativeRunCommand?: boolean`.
  - `PolicyEnforcerState`: add `readonly shellBridged?: boolean` and `readonly shellGuardEnabled?: boolean`.
  - `arePolicyEnforcerState`: validate `isOptionalBoolean(value.shellBridged)`, `isOptionalBoolean(value.shellGuardEnabled)`, and `isOptionalBoolean(entry.allowNativeRunCommand)`.
  - `evaluatePreToolUse` deterministic rule order:
    1. Native `invoke_subagent` guard (`state.guardEnabled && state.subagentBridged && toolName === "invoke_subagent" && override?.allowNativeInvokeSubagent !== true`) -> deny with subagent remediation.
    2. Native `run_command` guard (`state.shellGuardEnabled === true && state.shellBridged === true && toolName === "run_command" && override?.allowNativeRunCommand !== true`) -> deny with remediation:
       `Native run_command is disabled while OpenCode's shell tool is bridged in Mode A. Use call_mcp_tool(ServerName="opencode-tools", ToolName="shell", Arguments={ command, description, workdir?, timeout? }) instead so commands appear in OpenCode's Shell tab and can be interrupted individually. To permit native run_command for <target>, add its OpenCode session id to acp_native_shell_allowlist (guard toggle: acp_native_shell_guard).`
- **`state.ts`:** extend `createPolicyEnforcerState` to accept optional `shellBridged?: boolean` and `shellGuardEnabled?: boolean`.
- **`controller.ts`:**
  - Extend `PolicyEnforcerControllerOptions` with `shellGuardEnabled?: boolean`, `shellBridged?: boolean`, `shellAllowlist?: readonly string[]`.
  - Add `setShellBridged(shellBridged: boolean): void` (rewrites registered roots when changed).
  - Populate `shellGuardEnabled`, `shellBridged`, and per-conversation `allowNativeRunCommand: this.shellAllowlist.has(openCodeSessionID)` in `buildState`.
- **`runtime-manager.ts` & `v2.ts`:**
  - Track `nativeShellBridged = seen.has("shell")` inside `refreshExposedTools()`, propagate via `manager?.setNativeShellBridged(nativeShellBridged)`, and pass `shellGuardEnabled`, `shellAllowlist`, and `shellBridged` into `manager`'s `policyEnforcer` options.

### 3.4 Dynamic Overlay (`src/plugin/acp/agy-overlay.ts` and `docs/ACP-AGENTS-OVERLAY.md`)

- Extend `AgyOverlayOptions` with `readonly shellBridged?: boolean`.
- When `shellBridged === true`, replace the `- run_command: ...` bullet in `COMMON_TOOL_LINES` with a bridged-shell bullet instructing `agy` to run workspace shell commands through `call_mcp_tool` (`ServerName="opencode-tools"`, `ToolName="shell"`), while preserving the `test-gate` and `/tmp/opencode/<name>.log` guidance.
- Keep Mode B (`shellBridged !== true`) byte-identical to `AGY_OVERLAY_TEXT`, and keep all variants under 1,200 tokens.
- Pass `shellBridged: exposed.includes("shell")` in `v2.ts`'s `context` hook and update `docs/ACP-AGENTS-OVERLAY.md`.

---

## 4. Workstream B3: Shadow Subagent Lifecycle (`fs.watch` and Accurate `running` State)

### 4.1 Root Cause Recap

In `src/plugin/acp/host/opencode-shadow-subagent.ts`, `invoke_subagent` settles asynchronously in `< 1 s` with `status: "completed"` while the child conversation keeps running inside `agy`. Currently, `handleTerminal()` sets `state: "completed"` immediately before calling `correlate()`, and `correlate()` polls `events.jsonl` once per second with a hard `90_000 ms` timeout.

### 4.2 Port and Transport Lifecycle Extension

- **`src/plugin/acp/ports.ts` (`SubagentSessionBridge`):**
  ```ts
  export interface SubagentSessionBridge {
    record(observation: AcpToolCallObservation, meta: { openCodeSessionID: string }): void
    onParentTurnEnd?(meta: {
      openCodeSessionID: string
      outcome: "completed" | "cancelled" | "failed"
    }): void
    dispose?(): void
  }
  ```
- **`src/plugin/acp/transport.ts`:**
  - When a primary non-compaction turn settles (`handle.done` resolves or rejects), invoke `subagentSessions?.onParentTurnEnd?.({ openCodeSessionID: sessionID, outcome })` where:
    - `outcome = "cancelled"` if `outcome.result?.stopReason === "cancelled"` or the error is an abort/cancel error,
    - `outcome = "failed"` on any other turn error,
    - `outcome = "completed"` on normal turn completion.
  - Ensure `onParentTurnEnd` is invoked at most once per turn (shared helper for streaming and non-streaming branches).
- **`src/v2.ts`:**
  - Call `subagentSessions.dispose?.()` inside `cleanup()`.
  - On `session.deleted` / `session.archived`, call `subagentSessions.onParentTurnEnd?.({ openCodeSessionID: sessionID, outcome: "cancelled" })`.

### 4.3 Event-Driven Watcher and State Machine (`opencode-shadow-subagent.ts`)

1. **Launch start (`handleStart`):**
   - Creates shadow child session with `{ source: "subagent", agent: typeName, state: "running", external: "agy", readOnly: true }` and records `ShadowEntry` in `shadows`.
2. **Launch tool failure (`handleTerminal` with `failed === true`):**
   - Immediately updates metadata to `{ state: status === "cancelled" || status === "canceled" ? "cancelled" : "failed" }` and removes the entry (no watcher started).
3. **Launch tool completion (`handleTerminal` with `failed === false`):**
   - Resolves `eventsPath = await eventsPathFor?.(entry.parentSessionID)`.
   - **Reporter unavailable (`eventsPath === undefined`):** degrades cleanly to the legacy behavior: immediately updates metadata to `{ state: "completed" }` and removes the entry.
   - **Reporter available (`eventsPath !== undefined`):**
     - **Keeps `state: "running"`** (does NOT write `state: "completed"`).
     - Starts a per-entry watcher (`watchEventsFile`) with **no 90-second timeout cap**:
       - Watches `dirname(eventsPath)` (via `node:fs` `watch`, non-recursive, `persistent: false` so it never blocks Node exit) because `events.jsonl` may not exist yet or may be atomically rewritten/trimmed by `agy-subagent-reporter.ts` (`writeFileSync` replaces contents).
       - Performs an immediate `scanEvents()` pass right after attaching the watcher so events written before `watch()` attached are never missed.
       - Debounces/coalesces rapid FS events (serialized single in-flight scan with `rescanRequested` flag).
       - **On `post` event matching `toolCallId` with `childConversationId`:** stores `entry.childID`, updates shadow metadata to `{ state: "running", childID }` (staying `"running"` while child works).
       - **On `send_message` event matching `conversationId === entry.childID` with `message !== undefined`:**
         1. Posts `message` into `entry.shadowSessionID` via `postSynthetic(..., { source: "subagent", agent: entry.agent, state: "completed", childID })` (still NEVER queuing a synthetic message into the parent session).
         2. Updates shadow metadata to `{ state: "completed", childID }`.
         3. Closes the `FSWatcher` and deletes the entry from `shadows`.
       - **Fallback safety:** if `watch()` throws (for example `ENOENT` on an uncreated directory or OS `EMFILE` limit), falls back to a low-frequency timer (`pollIntervalMs`, default `1_000 ms`, `unref()`) without any 90 s expiration until either the child report arrives or `onParentTurnEnd` / `dispose` runs.
4. **Parent turn end / cancel safeguard (`onParentTurnEnd`):**
   - Locates all active `shadows` entries with `entry.parentSessionID === meta.openCodeSessionID`.
   - Runs one final `scanEvents()` pass (for `outcome !== "cancelled"`, allows a short configurable `finalDrainMs`, default `250 ms`, so a hook write racing turn settlement still lands).
   - If the child's report landed during the final scan, finishes normally as `"completed"` with the posted report.
   - Otherwise closes the watcher/timer, updates shadow metadata to `{ state: meta.outcome === "cancelled" ? "cancelled" : meta.outcome === "failed" ? "failed" : "completed", ...(entry.childID ? { childID: entry.childID } : {}) }`, and deletes the entry from `shadows`.
5. **`dispose()`:**
   - Closes all open `FSWatcher` handles and clears any fallback timers and `shadows` entries without throwing.

---

## 4.5. Workstream B4: Minimal Myers $O(ND)$ Line Diff for Large Files (`tool-display.ts`)

### 4.5.1 Root Cause Recap

In `src/plugin/acp/tool-display.ts`, `diffLineKinds` currently builds a full `(n + 1) * (m + 1)` LCS dynamic programming table (`Int32Array`) and falls back to a whole-file single hunk (`-all old / +all new`) whenever either side exceeds `MINIMAL_DIFF_MAX_LINES = 2000`. Real `agy` `edit_file` blocks carry full `oldText`/`newText`, so small 1-2 line edits in 2,100-6,000+ line files render as full-file rewrites in OpenCode's diff view (21 observed cases in recent `opencode.db` history, 0 cases under 2,000 lines).

### 4.5.2 Algorithm and Contract

Replace the $O(N \times M)$ DP table in `diffLineKinds` with zero-dependency **prefix/suffix trimming + Myers $O(ND)$ line diff**:

1. Trim identical leading lines (`prefixLen`) and identical trailing lines (`suffixLen`, bounded so `prefixLen + suffixLen <= min(oldLines.length, newLines.length)`). Emit `"equal"` ops directly for both ends.
2. If the remaining middle slice is empty on either side, emit pure `"insert"` or `"delete"` ops in $O(n + m)$ without running Myers.
3. Run Myers $O(ND)$ forward shortest-edit-script search on the middle slices with a bounded edit-distance cap (`MYERS_MAX_EDIT_DISTANCE`, e.g., `2000`, and/or `MAX_DIFF_OPS` memory guard) so adversarial near-total rewrites remain memory-bounded and fast.
   - Save frontier `V` copies per step `d` and backtrack to emit exact `"equal" | "delete" | "insert"` ops in order.
   - Re-use existing `buildMinimalHunks`, `collectChangeSpans`, and `clusterChangeSpans` (`-U3` unified hunk formatting) unchanged.
4. Keep the whole-file single-hunk fallback **only** when the actual edit distance exceeds `MYERS_MAX_EDIT_DISTANCE` (genuine massive rewrite) or input lines exceed a generous safety cap if needed, never merely because a file exceeds 2,000 lines.
5. Preserve existing invariants: identical texts return `undefined`, empty `oldText` emits `"add"`, deleted file emits `@@ -1,n +0,0 @@`, zero new dependencies.

---

## 5. Documentation and Contract Parity

Every `severity: "block"` contract in `docs/contracts/doc-contracts.json` must stay synchronized:

1. `settings-registry`: `src/plugin/config/registry.ts` + `schema.ts` <-> `docs/SETTINGS.md` + `assets/antigravity.schema.json` (new `acp_native_shell_guard` and `acp_native_shell_allowlist`, updated `acp_tool_expose_allowlist` description).
2. `tool-exposure`: `src/plugin/expose/allowlist.ts` <-> `docs/architecture/tool-display-and-bridge.md` (`shell` moved from `HARD_DENYLIST` into `preset:coding` / `preset:v1`; Mode A `run_command` guard documented).
3. `agy-overlay`: `src/plugin/acp/agy-overlay.ts` <-> `docs/ACP-AGENTS-OVERLAY.md` (`shellBridged` variant documented; token budget verified < 1,200 tokens).
4. `docs/architecture/profiles-and-rpc.md`: document `profileModels` RPC method and `ProfileModelCatalogService`.
5. `docs/ARCHITECTURE.md` & `AGENTS.md`: summarize per-profile model catalog filtering, Mode A `shell` bridge, and `fs.watch` shadow subagent lifecycle where relevant.

---

## 6. Verification Strategy and E2E Matrix

### 6.1 Automated Hermetic Verification

| Repository | Commands |
| :--- | :--- |
| `opencode` fork | `test-gate bun test` (targeted `packages/tui/test/provider-ui.test.ts` + `dialog-model-provider-filter.test.ts`), `"$HOME/.scripts/lowprio" -- bun run check` |
| `opencode-antigravity-acp` | `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE test-gate npx vitest run` (targeted + full), `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --no-cache` |
| `~/.config/opencode` (`plugins/orchestrator`) | `test-gate bun test` and `bun run typecheck` inside worktree `plugins/orchestrator/` |

### 6.2 Owner-Driven Live E2E Acceptance (after merge, fork rebuild, `npm run build`, and full `opencode serve` restart)

| Scenario | Expected Observable Result | Status Before Build |
| :--- | :--- | :--- |
| B1 Free-tier `/models` | Active session bound to `free-tier` hides Neon, Carbon, Orchestrator, and Claude in `/models`; sibling session on `pro-fadlonudin86` still shows all 23 models (grouped families). | `NOT PERFORMED` (owner-driven) |
| B1 Incompatible profile switch | Switching from `pro-fadlonudin86` (`gemini-4-neon#high`) to `free-tier` switches model to `gemini-helium#high` automatically with explanatory toast. | `NOT PERFORMED` (owner-driven) |
| B1 Orchestrator free-tier & tier switch | `orchestrator` on `free-tier` routes only to `gemini-helium` / `gemini-4-hydrogen` and treats `antigravity-acp` tier switches as cold cache. | `NOT PERFORMED` (owner-driven) |
| B2 Mode A bridged `shell` | With `acp_tool_expose: true` and `preset:coding` (or `preset:v1`), `agy` native `run_command` is denied with remediation; `call_mcp_tool(opencode-tools, shell)` appears in OpenCode Shell tab and can be killed per command (`composer.shell.kill`). | `NOT PERFORMED` (owner-driven) |
| B3 Shadow subagent lifecycle | Launching a native `invoke_subagent` (with session allowlisted) keeps the shadow child session in `running` while the child works (even > 90 s), posts the report and flips to `completed` only when `send_message` arrives, and flips to `cancelled` if the parent turn is aborted. | `NOT PERFORMED` (owner-driven) |
| B4 Large-file minimal diff | Editing 1-2 lines (or two distant edits) in a > 2,000-line file via `agy` `edit_file` renders minimal `-U3` unified hunks with accurate line numbers instead of a whole-file `-N/+N` rewrite. | `NOT PERFORMED` (owner-driven) |


