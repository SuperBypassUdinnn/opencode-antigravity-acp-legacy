// Purpose: Per-profile ACP runtime management creating one lazy ProfileStack (transport + runtime) per profile with a profile-specific child env and isolated gemini root.
// Data & Logic Flow: getStack and getStackForModel return the lazy per-profile stack, strip any inherited AGY_CLI_AUTO_COMPACT_OVERRIDE, keep the real HOME with cache paths, and point named profiles at --gemini-dir <profile.home>/.gemini.
// Key Components: ProfileRuntimeManager, ProfileStack, ProfileRuntimeManagerOptions, getStack, getStackForModel, createStack

/**
 * Per-profile ACP runtime management.
 *
 * Each named profile owns one lazy `ProfileStack` (an `AcpTransport` plus its
 * `AcpRuntime`) backed by a profile-specific child environment that keeps the
 * real user HOME/caches while stripping S1 credential variables, an isolated
 * gemini root (`--gemini-dir <profile.home>/.gemini`, file-token storage
 * pinned), and a namespaced session store (`acp/session/<profile-id>/`). Host
 * gateways and the global child registry are shared across stacks so
 * `acp_max_concurrent_children` remains a single process-wide concurrency
 * boundary. Stacks are created lazily on first use and the agy child is only
 * spawned on the first turn of a profile.
 */

import { existsSync } from "node:fs"
import { join } from "node:path"
import type { AcpTransportConfig } from "../acp/transport"
import { AcpTransport } from "../acp/transport"
import { AcpRuntime } from "../acp/runtime"
import type { SpawnAcpProcess } from "../acp/connection"
import type { ChildRegistry } from "../acp/child-registry"
import { childRegistry } from "../acp/child-registry"
import { createOpencodeSessionIdentity } from "../acp/host/opencode-session-identity"
import { createOpencodeSessionStore, type OpencodeStorage } from "../acp/host/opencode-session-store"
import { createVerifiedWindowStore } from "../acp/verified-window"
import type { AcpRequestKind, FormGateway, McpCatalog, PermissionGateway, SessionIdentity } from "../acp/ports"
import { sessionKeyId } from "../acp/ports"
import { createAuxiliaryToolGuard } from "../acp/aux-guard"
import { createDeidActivation } from "../deid/activation"
import { DEFAULT_STRICT_MEDIA_EXTENSIONS, resolveStrictMediaList } from "../deid/strict-settings"
import {
  provisionSubagentReporter,
  resolveSubagentGeminiRoot,
  subagentReporterPaths,
} from "../acp/host/subagent-reporter-provision"
import { PolicyEnforcerController } from "../policy-enforcer/controller"
import { provisionPolicyEnforcer } from "../policy-enforcer/provision"
import { resolvePluginPaths } from "../paths"
import { createSessionProfileStore, type SessionProfileStore } from "./store"
import { buildProfileRuntimeEnvironment } from "./dotfiles"
import type { ProfileInfo } from "./service"
import type { ProfileHealthStore } from "./health"
import type { AcpNotice } from "../acp/dialect"

export interface ProfileStack {
  transport: AcpTransport
  runtime: AcpRuntime
  dispose(): Promise<void>
}

export interface ProfileRuntimeManagerOptions {
  sessionBindings: SessionProfileStore
  storage: OpencodeStorage
  transportConfig: AcpTransportConfig
  cwd: string
  spawnProcess?: SpawnAcpProcess
  registry?: ChildRegistry
  identity?: SessionIdentity
  permission?: PermissionGateway
  mcp?: McpCatalog
  forms?: FormGateway
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
  // Persistent health store used to bench a profile when its runtime surfaces
  // a TOS, verification, or license notice.
  healthStore?: ProfileHealthStore
  buildProfileRuntimeEnvironment: typeof buildProfileRuntimeEnvironment
  baseEnv?: NodeJS.ProcessEnv
  blockedVariables?: readonly string[]
  // When true, each profile stack provisions the agy subagent-reporter hook
  // bundle under its persistent gemini root (option 3b). Provisioning is
  // fail-open: a failure degrades the shadow bridge to ACP-only signals.
  provisionSubagentReporter?: boolean
  // Shared policy-enforcer hook bundle and per-gemini-root state
  // (P-20261230-01). Disabled unless enabled is true so tests and Mode B
  // setups without tool exposure have no policy files or state writes.
  policyEnforcer?: {
    enabled?: boolean
    provisionHook?: boolean
    guardEnabled?: boolean
    allowlist?: readonly string[]
    subagentBridged?: boolean
  }
}

/**
 * One lazy runtime stack per profile. Disposal closes the agy child and
 * releases its registry slot.
 */
export class ProfileRuntimeManager {
  private readonly stacks = new Map<string, ProfileStack>()
  private readonly stores = new Map<string, ReturnType<typeof createOpencodeSessionStore>>()
  private readonly sessionBindings: SessionProfileStore
  private readonly storage: OpencodeStorage
  private readonly transportConfig: AcpTransportConfig
  private readonly cwd: string
  private readonly spawnProcess: SpawnAcpProcess | undefined
  private readonly registry: ChildRegistry
  private readonly identity: SessionIdentity
  private readonly permission: PermissionGateway | undefined
  private readonly mcp: McpCatalog | undefined
  private readonly forms: FormGateway | undefined
  private readonly onDiagnostic: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
  private readonly buildProfileRuntimeEnvironment: typeof buildProfileRuntimeEnvironment
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly blockedVariables: readonly string[]
  private readonly healthStore: ProfileHealthStore | undefined
  private readonly provisionSubagentReporter: boolean
  private readonly policyController: PolicyEnforcerController | undefined
  private readonly provisionPolicyEnforcerHook: boolean
  // Per-profile gemini roots backing the subagent-reporter bundle (option 3b).
  private readonly subagentRoots = new Map<string, string>()
  private disposed = false
  constructor(opts: ProfileRuntimeManagerOptions) {
    this.sessionBindings = opts.sessionBindings
    this.storage = opts.storage
    this.transportConfig = opts.transportConfig
    this.cwd = opts.cwd
    this.spawnProcess = opts.spawnProcess
    this.registry = opts.registry ?? childRegistry
    this.identity = opts.identity ?? createOpencodeSessionIdentity()
    this.permission = opts.permission
    this.mcp = opts.mcp
    this.forms = opts.forms
    this.onDiagnostic = opts.onDiagnostic ?? (() => {})
    this.buildProfileRuntimeEnvironment = opts.buildProfileRuntimeEnvironment
    this.baseEnv = opts.baseEnv ?? process.env
    this.blockedVariables = opts.blockedVariables ?? []
    this.healthStore = opts.healthStore
    this.provisionSubagentReporter = opts.provisionSubagentReporter ?? false
    const policyEnforcer = opts.policyEnforcer
    this.provisionPolicyEnforcerHook = policyEnforcer?.provisionHook !== false
    this.policyController =
      policyEnforcer?.enabled === true
        ? new PolicyEnforcerController({
            guardEnabled: policyEnforcer.guardEnabled !== false,
            subagentBridged: policyEnforcer.subagentBridged === true,
            allowlist: policyEnforcer.allowlist ?? [],
            onDiagnostic: this.onDiagnostic,
          })
        : undefined
  }

  /** Update Mode A status across every registered policy-enforcer state file. */
  setNativeSubagentBridged(subagentBridged: boolean): void {
    this.policyController?.setSubagentBridged(subagentBridged)
  }

  getStack(profile: ProfileInfo): ProfileStack {
    if (this.disposed) {
      throw new Error("ProfileRuntimeManager has been disposed")
    }
    let stack = this.stacks.get(profile.id)
    if (stack === undefined) {
      stack = this.createStack(profile)
      this.stacks.set(profile.id, stack)
    }
    return stack
  }

  /**
   * Returns the lazy stack for the profile. Compaction is governed solely by
   * OpenCode's configuration, so no model-dependent override env or stack
   * recreation occurs here.
   */
  async getStackForModel(profile: ProfileInfo, _modelId: string): Promise<ProfileStack> {
    return this.getStack(profile)
  }

  hasLiveRuntime(profileID: string): boolean {
    const stack = this.stacks.get(profileID)
    return stack !== undefined && stack.runtime.isAlive()
  }

  hasLiveTurn(profileID: string): boolean {
    const stack = this.stacks.get(profileID)
    return stack !== undefined && stack.runtime.isActive()
  }

  resolveSessionContext(agySessionId: string): { openCodeSessionID: string; isAux: boolean } | undefined {
    for (const stack of this.stacks.values()) {
      const ctx = stack.runtime.resolveSessionContext(agySessionId)
      if (ctx !== undefined) return ctx
    }
    return undefined
  }

  /**
   * Resolves the subagent-reporter events journal for the session's bound
   * profile (option 3b). Undefined when the session has no bound profile or
   * the profile has no persistent gemini root (ACP-only degradation).
   */
  async subagentEventsPath(sessionID: string): Promise<string | undefined> {
    const profileID = await this.sessionBindings.get(sessionID).catch(() => undefined)
    if (profileID === undefined) return undefined
    const root = this.subagentRoots.get(profileID)
    if (root === undefined) return undefined
    return subagentReporterPaths(root).eventsPath
  }

  private getStoreForRead(profileID: string): ReturnType<typeof createOpencodeSessionStore> {
    return this.stores.get(profileID) ?? createOpencodeSessionStore(this.storage, profileID)
  }

  async hasStoredSession(profileID: string, sessionID: string): Promise<boolean> {
    const store = this.getStoreForRead(profileID)
    try {
      return (await store.load(sessionKeyId({ kind: "primary", openCodeSessionID: sessionID }))) !== undefined
    } catch {
      return false
    }
  }

  async clearSessionRecords(
    profileID: string,
    sessionID: string,
    scope: "all" | AcpRequestKind = "all",
  ): Promise<number> {
    const keys: string[] =
      scope === "all"
        ? [
            sessionKeyId({ kind: "primary", openCodeSessionID: sessionID }),
            sessionKeyId({ kind: "aux", openCodeSessionID: sessionID, requestKind: "title" }),
            sessionKeyId({ kind: "aux", openCodeSessionID: sessionID, requestKind: "compaction" }),
            sessionKeyId({ kind: "aux", openCodeSessionID: sessionID, requestKind: "generate" }),
          ]
        : scope === "primary"
          ? [sessionKeyId({ kind: "primary", openCodeSessionID: sessionID })]
          : [sessionKeyId({ kind: "aux", openCodeSessionID: sessionID, requestKind: scope })]
    const stack = this.stacks.get(profileID)
    if (stack !== undefined) {
      stack.runtime.forgetSession(sessionID, scope, { skipStoreRemove: true })
    }
    const store = this.getStoreForRead(profileID)
    for (const key of keys) {
      await store.remove(key)
    }
    return keys.length
  }

  async clearSession(sessionID: string, scope: "all" | AcpRequestKind = "all"): Promise<void> {
    const previous = await this.sessionBindings.get(sessionID)
    if (previous !== undefined) {
      const stack = this.stacks.get(previous)
      if (stack !== undefined) {
        stack.runtime.forgetSession(sessionID, scope)
      }
    }
    await this.sessionBindings.remove(sessionID)
  }

  async clearProfile(profileID: string): Promise<void> {
    const stack = this.stacks.get(profileID)
    if (stack !== undefined) {
      await stack.dispose()
      this.stacks.delete(profileID)
      this.stores.delete(profileID)
    }
    await this.sessionBindings.removeProfileBindings(profileID)
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const stacks = [...this.stacks.values()]
    this.stacks.clear()
    this.stores.clear()
    this.subagentRoots.clear()
    await Promise.all(stacks.map((stack) => stack.dispose().catch(() => undefined)))
  }

  private createStack(profile: ProfileInfo): ProfileStack {
    const spawnEnv = this.buildProfileRuntimeEnvironment({
      baseEnv: this.baseEnv,
      blockedVariables: this.blockedVariables,
      isDefaultHome: profile.builtin,
    })
    // OpenCode's own compaction configuration governs solely; strip any
    // inherited AGY_CLI_AUTO_COMPACT_OVERRIDE and never inject one.
    delete spawnEnv.AGY_CLI_AUTO_COMPACT_OVERRIDE
    const store = createOpencodeSessionStore(this.storage, profile.id)
    this.stores.set(profile.id, store)
    // Verified per-model windows are stored under per-model keys so concurrent
    // sessions for different models never clobber each other (spec 7.1.1).
    const verifiedWindowStore = createVerifiedWindowStore(this.storage, profile.id)
    // P-20261230-02 success path (spike-verified on agy 1.6.4): named profiles
    // keep the real HOME for child shells and point --gemini-dir at the
    // existing profile gemini root, which redirects both state and credential
    // lookup when file-token storage is pinned. Explicit acp_gemini_dir config
    // still wins for any profile; the builtin default keeps its configured
    // scope (managed default).
    const explicitGeminiDir = this.transportConfig.geminiDir.length > 0
    let mcpScope = this.transportConfig.mcpScope
    let geminiDir = this.transportConfig.geminiDir
    let ensureGeminiDir = this.transportConfig.ensureGeminiDir
    if (!explicitGeminiDir && !profile.builtin) {
      mcpScope = "custom"
      geminiDir = join(profile.home, ".gemini")
      ensureGeminiDir = true
    }
    // Subagent reporter (option 3b): resolve this profile's persistent gemini
    // root and provision the hook bundle fail-open. A failure (or an
    // unresolvable root) degrades shadow sessions to ACP-only signals.
    const subagentRoot = resolveSubagentGeminiRoot({
      explicitGeminiDir: geminiDir,
      mcpScope,
      profileHome: profile.home,
      isBuiltin: profile.builtin,
    })
    if (subagentRoot !== undefined) {
      this.subagentRoots.set(profile.id, subagentRoot)
      if (this.provisionSubagentReporter) {
        try {
          provisionSubagentReporter({ geminiRoot: subagentRoot })
        } catch (error) {
          this.onDiagnostic("debug", "ACP: subagent reporter provisioning failed; shadow sessions degrade to ACP-only signals", {
            profileID: profile.id,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }
    // Policy-enforcer hook bundle and state (P-20261230-01): provision under
    // the same persistent gemini root fail-open, and register the root with
    // the controller only when the directory exists or the runtime will create
    // it (derived named-profile root or managed scope). An explicit user
    // acp_gemini_dir that does not exist is left for the transport's strict
    // missing-directory error instead of being created as a side effect here.
    if (this.policyController !== undefined && subagentRoot !== undefined) {
      const rootAvailable =
        mcpScope === "managed" || ensureGeminiDir === true || existsSync(subagentRoot)
      if (rootAvailable) {
        if (this.provisionPolicyEnforcerHook) {
          try {
            provisionPolicyEnforcer({ geminiRoot: subagentRoot })
          } catch (error) {
            this.onDiagnostic(
              "debug",
              "ACP: policy-enforcer hook provisioning failed; native subagent guard degrades to fail-open",
              {
                profileID: profile.id,
                error: error instanceof Error ? error.message : String(error),
              },
            )
          }
        }
        this.policyController.registerRoot(profile.id, subagentRoot)
      }
    }
    const config: AcpTransportConfig = {
      ...this.transportConfig,
      spawnEnv,
      mcpScope,
      geminiDir,
      ...(ensureGeminiDir !== undefined ? { ensureGeminiDir } : {}),
    }
    // Deid activation is wired before the transport/runtime are constructed so a
    // provisioning failure fails stack creation with DeidActivationError
    // (spec 4.2 fail-closed). explicitGeminiDir / mcpScope are the same resolved
    // values the stack passes to the transport; the shim state file lives next to
    // the heartbeat written by provisionHooksBundle under the same dataDir.
    const paths = resolvePluginPaths(this.baseEnv, profile.home)
    const mediaList = resolveStrictMediaList(
      config.acpDeidStrictMediaExtensions ?? DEFAULT_STRICT_MEDIA_EXTENSIONS,
    )
    const activation = createDeidActivation({
      integrationEnabled: config.acpDeidIntegration ?? true,
      mode: config.acpDeidMode ?? "partial",
      profileHome: profile.home,
      isBuiltin: profile.builtin,
      explicitGeminiDir: geminiDir,
      mcpScope,
      hostStateFile: join(paths.stateDir, "deid", "host-secret-state.jsonl"),
      onDiagnostic: this.onDiagnostic,
      strict: {
        mediaExtensions: mediaList.list,
        denyTools: config.acpDeidStrictDenyTools ?? [],
      },
    })
    // AcpRuntime requires non-optional gateways; fall back to safe defaults
    // (deny-all permission, empty catalog) when the manager was built without
    // them. AcpTransport applies its own defaults for undefined gateways.
    const runtimeMcp: McpCatalog = this.mcp ?? { list: async () => [], signature: () => "" }
    const runtimePermission: PermissionGateway = this.permission ?? {
      request: async () => "cancel" as const,
    }
    // The dedicated auxiliary connection (S7, R9) shares the profile's single
    // primary login under <profile.home>/.gemini and isolates its deny-all
    // settings.json under antigravity-cli/aux/ via --cli_dir_name aux.
    // Primary settings at <profile.home>/.gemini/antigravity-cli/settings.json
    // are never modified; legacy <profile.home>/aux-home dirs are left untouched.
    const auxGeminiDir = join(profile.home, ".gemini")
    const auxCliDirName = "aux"
    const auxiliaryTools = createAuxiliaryToolGuard({
      onDiagnostic: this.onDiagnostic,
      auxGeminiDir,
      auxCliDirName,
    })
    const runtime = new AcpRuntime({
      config,
      cwd: this.cwd,
      identity: this.identity,
      store,
      mcp: runtimeMcp,
      spawnProcess: this.spawnProcess,
      registry: this.registry,
      permission: runtimePermission,
      forms: this.forms,
      onDiagnostic: this.onDiagnostic,
      verifiedWindowStore,
      auxiliaryTools,
      auxGeminiDir,
      auxCliDirName,
      deid: activation?.transformOutbound,
      inboundTransform: activation?.transformInbound,
      postTurn: activation?.postTurn,
      ...(this.policyController !== undefined
        ? {
            onConversationMapped: (conversationId: string, openCodeSessionID: string) => {
              this.policyController?.recordConversationMapping(
                profile.id,
                conversationId,
                openCodeSessionID,
              )
            },
          }
        : {}),
      toolExposure: config.toolExposure,
      // Bench this profile when the runtime surfaces a benching notice. The
      // health store persists it so the bench survives restarts and disposal.
      onNotice: (notice: AcpNotice): void => {
        if (
          this.healthStore !== undefined &&
          (notice.kind === "tos_disabled" ||
            notice.kind === "verification_required" ||
            notice.kind === "license_required")
        ) {
          void this.healthStore.bench(profile.id, {
            kind: notice.kind,
            message: notice.message,
            appealUrl: notice.appealUrl,
          })
        }
      },
    })
    const transport = new AcpTransport({
      config,
      cwd: this.cwd,
      runtime,
      identity: this.identity,
      store,
      spawnProcess: this.spawnProcess,
      registry: this.registry,
      permission: this.permission,
      forms: this.forms,
      profile,
    })
    return { transport, runtime, dispose: () => transport.dispose() }
  }
}
