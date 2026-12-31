// Purpose: Profile lifecycle service for list, create, default selection, session binding/resolution, deletion, and rename of opencode-antigravity-acp profiles.
// Data & Logic Flow: ProfileService re-reads config per call, wraps mutations in withPluginLock, writes only profiles.<id>.home, default_profile, or builtin_profile_name, and treats the built-in profile as undeletable and exempt from max_profiles. The built-in profile ID is config.builtin_profile_name (default "system"); the legacy id "default" is reserved and transparently aliased to the built-in at read time. renameProfile disposes an idle stack via disposeProfileStack and migrates session bindings + health benches via injected deps.
// Key Components: ProfileService, ProfileServiceDeps, ProfileInfo, RenameProfileInput, RenameProfileResult, PROFILE_ID_REGEX, RESERVED_LEGACY_PROFILE_ID, list, create, setDefault, resolveForSession, bindSession, deleteProfile, renameProfile

/**
 * Profile lifecycle service: list, create, default selection, session binding
 * and resolution, deletion, and rename for opencode-antigravity-acp profiles.
 *
 * The effective configuration is re-read through `loadState` on every call and
 * is never mutated in memory. Mutations are wrapped in `withPluginLock` and
 * write only `profiles.<id>.home` (create/rename), `default_profile` (set
 * default/rename), or `builtin_profile_name` (rename built-in) via
 * `writeUserConfig`. The built-in profile uses `realHome`, is never counted
 * against `max_profiles`, and cannot be deleted. Its user-facing ID is
 * `config.builtin_profile_name` (default `"system"`); the legacy id
 * `"default"` is reserved (users cannot create or rename to it) and is
 * transparently aliased to the built-in at read time.
 *
 * `renameProfile` is wired with an optional `healthStore` and an optional
 * `disposeProfileStack` hook so profile stacks and health benches are
 * migrated alongside config.
 */

import { mkdirSync } from "node:fs"
import { join } from "node:path"

import {
  builtinProfileHome,
  ensureBuiltinProfileHome,
  inspectProfileOwnership,
  migrateLegacyManagedRoot,
  prepareNamedProfileHome,
  removeProfileHome,
  updateOwnerMarkerProfileId,
  type ManagedMigrationResult,
} from "./home"
import { createSessionProfileStore, RESERVED_LEGACY_PROFILE_ID, type SessionProfileStore } from "./store"
import type { PluginPaths } from "../paths"
import type { LoadedConfig } from "../config/loader"
import { managedGeminiDir, type AntigravityConfig } from "../config/schema"
import { writeUserConfig, withPluginLock } from "../config/writer"
import type { ProfileHealthStore } from "./health"

const PROFILE_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,31}$/
const PROFILE_MUTATION_LOCK_FILENAME = "profile-mutations.lock"
const MAX_PARENT_INHERIT_DEPTH = 8

export interface ProfileInfo {
  id: string
  home: string
  builtin: boolean
  ownership: "builtin" | "plugin" | "user"
  currentDefault: boolean
  legacyMode?: boolean
}

/**
 * True only when the built-in profile is running in legacy real-HOME mode
 * (escape hatch or migration fallback) where file-token storage must not be
 * pinned.
 */
export function isDefaultHomeProfile(
  profile: Pick<ProfileInfo, "builtin" | "legacyMode">,
): boolean {
  return profile.builtin && profile.legacyMode === true
}

/**
 * True when config allows the built-in profile to use its derived plugin-owned
 * home root instead of the legacy real-HOME escape hatch.
 */
export function usesBuiltinDerivedRoot(
  config: Pick<AntigravityConfig, "acp_gemini_dir" | "acp_mcp_scope">,
): boolean {
  return config.acp_gemini_dir === "" && config.acp_mcp_scope === "managed"
}

export interface RenameProfileInput {
  fromID: string
  toID: string
}

export interface RenameProfileResult {
  profile: ProfileInfo
  previousID: string
  unchanged: boolean
  updatedSessions: string[]
}

export interface ProfileServiceDeps {
  paths: PluginPaths
  realHome: string
  loadState: (directory: string) => LoadedConfig
  writeUserConfig: (
    input: Parameters<typeof writeUserConfig>[0],
  ) => Promise<Awaited<ReturnType<typeof writeUserConfig>>>
  sessionBindings: SessionProfileStore
  healthStore?: ProfileHealthStore
  disposeProfileStack?: (profileID: string) => Promise<void>
  updateOwnerMarker?: typeof updateOwnerMarkerProfileId
  managedGeminiRoot?: () => string
  migrationRename?: Parameters<typeof migrateLegacyManagedRoot>[0]["rename"]
  activity: {
    hasLiveRuntime(profileID: string): boolean
    hasLiveTurn(profileID: string): boolean
  }
  parentSessionID?: (sessionID: string) => Promise<string | undefined>
  onDiagnostic?: (message: string) => void
}

export class ProfileService {
  private readonly lockTarget: string
  private migrationResult: ManagedMigrationResult | undefined

  constructor(readonly deps: ProfileServiceDeps) {
    mkdirSync(deps.paths.stateDir, { recursive: true })
    this.lockTarget = join(deps.paths.stateDir, PROFILE_MUTATION_LOCK_FILENAME)
  }

  private readConfig(): LoadedConfig {
    return this.deps.loadState(this.deps.paths.configDir)
  }

  private validateProfileId(profileID: string): void {
    if (profileID === RESERVED_LEGACY_PROFILE_ID) {
      throw new Error(`"${RESERVED_LEGACY_PROFILE_ID}" is a reserved profile id`)
    }
    if (!PROFILE_ID_REGEX.test(profileID)) {
      throw new Error(`invalid profile id: "${profileID}"`)
    }
  }

  private builtinName(config: LoadedConfig): string {
    return config.config.builtin_profile_name
  }

  private isBuiltinProfileID(profileID: string, config: LoadedConfig): boolean {
    return profileID === this.builtinName(config) || profileID === RESERVED_LEGACY_PROFILE_ID
  }

  private resolveProfileID(profileID: string, config: LoadedConfig): string {
    return profileID === RESERVED_LEGACY_PROFILE_ID ? this.builtinName(config) : profileID
  }

  private builtinProfileInfo(config: LoadedConfig): ProfileInfo {
    const { default_profile } = config.config
    const builtin = this.builtinName(config)
    const currentDefault =
      default_profile === builtin || default_profile === RESERVED_LEGACY_PROFILE_ID
    if (usesBuiltinDerivedRoot(config.config)) {
      const builtinHome = builtinProfileHome(this.deps.paths)
      if (this.migrationResult === undefined) {
        const legacyRoot = (this.deps.managedGeminiRoot ?? managedGeminiDir)()
        const migrated = migrateLegacyManagedRoot({
          builtinHome,
          legacyRoot,
          rename: this.deps.migrationRename,
          onDiagnostic: (_level, message) => this.deps.onDiagnostic?.(message),
        })
        this.migrationResult = migrated
        if (migrated.status === "migrated") {
          this.deps.onDiagnostic?.(
            `built-in profile "${builtin}" root migrated from ${migrated.from} to ${migrated.to}; ` +
              "one-time sign-in required via Profiles -> Login",
          )
        } else if (migrated.status === "fallback-legacy") {
          this.deps.onDiagnostic?.(
            `built-in profile "${builtin}" migration from ${migrated.from} failed ` +
              `(${migrated.errorCode ?? "unknown"}: ${migrated.message}); staying in legacy mode`,
          )
        }
      }
      if (this.migrationResult.status === "fallback-legacy") {
        return {
          id: builtin,
          home: this.deps.realHome,
          builtin: true,
          ownership: "builtin",
          legacyMode: true,
          currentDefault,
        }
      }
      const prepared = ensureBuiltinProfileHome({
        paths: this.deps.paths,
        profileID: builtin,
      })
      return {
        id: builtin,
        home: prepared.home,
        builtin: true,
        ownership: "builtin",
        currentDefault,
      }
    }
    return {
      id: builtin,
      home: this.deps.realHome,
      builtin: true,
      ownership: "builtin",
      legacyMode: true,
      currentDefault,
    }
  }

  private async profileInfo(profileID: string, config: LoadedConfig): Promise<ProfileInfo> {
    const { default_profile } = config.config
    if (this.isBuiltinProfileID(profileID, config)) {
      return this.builtinProfileInfo(config)
    }
    const home = config.config.profiles[profileID]?.home
    const ownershipRaw = home === undefined ? "user" : await inspectProfileOwnership(home, profileID)
    return {
      id: profileID,
      home: home ?? this.deps.realHome,
      builtin: false,
      ownership: ownershipRaw === "plugin" ? "plugin" : "user",
      currentDefault: default_profile === profileID,
    }
  }

  async list(): Promise<ProfileInfo[]> {
    const config = this.readConfig()
    const infos: ProfileInfo[] = [this.builtinProfileInfo(config)]
    for (const [id] of Object.entries(config.config.profiles)) {
      infos.push(await this.profileInfo(id, config))
    }
    return infos
  }

  async create(input: { id: string; home?: string }): Promise<ProfileInfo> {
    const { id, home: configuredHome } = input
    return withPluginLock(this.lockTarget, async () => {
      const config = this.readConfig()
      const builtin = this.builtinName(config)
      if (id === RESERVED_LEGACY_PROFILE_ID || id === builtin) {
        throw new Error(`profile "${id}" is reserved`)
      }
      this.validateProfileId(id)
      const profiles = config.config.profiles
      if (Object.prototype.hasOwnProperty.call(profiles, id)) {
        throw new Error(`profile "${id}" already exists`)
      }
      if (Object.keys(profiles).length >= config.config.max_profiles) {
        throw new Error(
          `profile limit reached: ${config.config.max_profiles} named profiles maximum (${builtin} is not counted)`,
        )
      }
      const prepared = await prepareNamedProfileHome({
        profileID: id,
        configuredHome,
        paths: this.deps.paths,
        realHome: this.deps.realHome,
        existingProfiles: profiles,
      })
      if (!prepared.ok) {
        throw new Error(prepared.message)
      }
      const { home } = prepared.value

      await this.deps.writeUserConfig({
        directory: this.deps.paths.configDir,
        updates: { profiles: { ...profiles, [id]: { home } } },
        reason: "settings-save",
      })

      return {
        id,
        home,
        builtin: false,
        ownership: prepared.value.ownership,
        currentDefault: config.config.default_profile === id,
      }
    })
  }

  async setDefault(profileID: string): Promise<void> {
    const config = this.readConfig()
    const builtin = this.builtinName(config)
    const isBuiltin = profileID === builtin || profileID === RESERVED_LEGACY_PROFILE_ID
    if (!isBuiltin) {
      this.validateProfileId(profileID)
      if (!Object.prototype.hasOwnProperty.call(config.config.profiles, profileID)) {
        throw new Error(`profile "${profileID}" not found`)
      }
    }

    return withPluginLock(this.lockTarget, async () => {
      const config = this.readConfig()
      const profiles = config.config.profiles
      if (!isBuiltin && !Object.prototype.hasOwnProperty.call(profiles, profileID)) {
        throw new Error(`profile "${profileID}" not found`)
      }

      await this.deps.writeUserConfig({
        directory: this.deps.paths.configDir,
        updates: { default_profile: profileID },
        reason: "settings-save",
      })
    })
  }

  async resolveForSession(sessionID: string): Promise<ProfileInfo> {
    const config = this.readConfig()
    const { default_profile } = config.config
    const builtin = this.builtinName(config)
    const bindings = await this.deps.sessionBindings.bindings()
    const bound = bindings[sessionID]

    const resolveDefault = (candidate: string): string =>
      candidate === RESERVED_LEGACY_PROFILE_ID ? builtin : candidate

    if (bound !== undefined) {
      const resolved = resolveDefault(bound)
      if (this.isValidProfile(resolved, config)) {
        return this.profileInfo(resolved, config)
      }

      // Stale binding: the bound profile no longer exists. Remove it, bind the
      // current default, and surface the change through onDiagnostic.
      await this.deps.sessionBindings.remove(sessionID)
      const target = resolveDefault(default_profile)
      await this.deps.sessionBindings.set(sessionID, target)
      this.deps.onDiagnostic?.(
        `session "${sessionID}" was bound to profile "${bound}" which no longer exists; ` +
          `rebound to the current default profile "${target}"`,
      )
      return this.profileInfo(target, config)
    }

    const inherited = await this.findInheritedProfile(sessionID, bindings, config)
    const target = resolveDefault(inherited ?? default_profile)
    await this.deps.sessionBindings.set(sessionID, target)
    return this.profileInfo(target, config)
  }

  private isValidProfile(profileID: string, config: LoadedConfig): boolean {
    return (
      profileID === RESERVED_LEGACY_PROFILE_ID ||
      profileID === this.builtinName(config) ||
      Object.prototype.hasOwnProperty.call(config.config.profiles, profileID)
    )
  }

  private async findInheritedProfile(
    sessionID: string,
    bindings: Record<string, string>,
    config: LoadedConfig,
  ): Promise<string | undefined> {
    const resolveParent = this.deps.parentSessionID
    if (resolveParent === undefined) return undefined

    const visited = new Set<string>([sessionID])
    let current = sessionID
    for (let depth = 0; depth < MAX_PARENT_INHERIT_DEPTH; depth += 1) {
      let parentID: string | undefined
      try {
        parentID = await resolveParent(current)
      } catch (err) {
        this.deps.onDiagnostic?.(
          `failed to resolve parent session for "${current}"; falling back to default_profile: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        )
        return undefined
      }
      if (parentID === undefined || parentID.length === 0 || visited.has(parentID)) {
        return undefined
      }
      visited.add(parentID)
      const parentBound = bindings[parentID]
      if (parentBound !== undefined) {
        return this.isValidProfile(parentBound, config) ? parentBound : undefined
      }
      current = parentID
    }
    return undefined
  }

  async bindSession(sessionID: string, profileID: string): Promise<{ previous?: string }> {
    const config = this.readConfig()
    const builtin = this.builtinName(config)
    const isBuiltin = profileID === builtin || profileID === RESERVED_LEGACY_PROFILE_ID
    if (!isBuiltin) {
      this.validateProfileId(profileID)
      if (!Object.prototype.hasOwnProperty.call(config.config.profiles, profileID)) {
        throw new Error(`profile "${profileID}" not found`)
      }
    }

    const previous = await this.deps.sessionBindings.get(sessionID)
    await this.deps.sessionBindings.set(sessionID, profileID)
    return previous === undefined ? {} : { previous }
  }

  async deleteProfile(
    profileID: string,
    options: { deleteHome: boolean },
  ): Promise<{ deleted: true; clearedSessions: string[]; homeStatus: "removed" | "retained" | "not-owned" }> {
    const config = this.readConfig()
    const builtin = this.builtinName(config)
    if (profileID === builtin || profileID === RESERVED_LEGACY_PROFILE_ID) {
      throw new Error(`the built-in "${builtin}" profile cannot be deleted`)
    }
    this.validateProfileId(profileID)

    return withPluginLock(this.lockTarget, async () => {
      const config = this.readConfig()
      const profiles = config.config.profiles
      if (!Object.prototype.hasOwnProperty.call(profiles, profileID)) {
        throw new Error(`profile "${profileID}" not found`)
      }
      const profileEntry = profiles[profileID]
      if (profileEntry === undefined) {
        throw new Error(`profile "${profileID}" not found`)
      }
      if (config.config.default_profile === profileID) {
        throw new Error(
          `profile "${profileID}" is the current default_profile; switch the default with setDefault before deleting`,
        )
      }
      if (this.deps.activity.hasLiveRuntime(profileID) || this.deps.activity.hasLiveTurn(profileID)) {
        throw new Error(`profile "${profileID}" has a live runtime or turn; deletion is blocked`)
      }

      const home = profileEntry.home
      const nextProfiles = { ...profiles }
      delete nextProfiles[profileID]

      await this.deps.writeUserConfig({
        directory: this.deps.paths.configDir,
        updates: { profiles: nextProfiles },
        reason: "settings-save",
      })

      // Dormant session bindings are cleared only after the profile has been
      // deleted from the config.
      const clearedSessions = await this.deps.sessionBindings.removeProfileBindings(profileID)

      const ownership = await inspectProfileOwnership(home, profileID)
      let homeStatus: "removed" | "retained" | "not-owned"
      if (ownership === "plugin" && options.deleteHome) {
        homeStatus = (await removeProfileHome(home, profileID)) === "removed" ? "removed" : "retained"
      } else if (ownership === "plugin") {
        homeStatus = "retained"
      } else {
        homeStatus = "not-owned"
      }

      return { deleted: true, clearedSessions, homeStatus }
    })
  }

  async renameProfile(input: RenameProfileInput): Promise<RenameProfileResult> {
    const { fromID: rawFromID, toID: rawToID } = input
    const fromID = rawFromID.trim()
    const toID = rawToID.trim()

    return withPluginLock(this.lockTarget, async () => {
      const config = this.readConfig()
      const builtin = this.builtinName(config)
      const resolvedFromID = this.resolveProfileID(fromID, config)
      const isBuiltin = resolvedFromID === builtin

      // Validate toID: regex + not reserved "default"
      this.validateProfileId(toID)

      // Verify fromID exists (built-in or named)
      const fromExists = isBuiltin || Object.prototype.hasOwnProperty.call(config.config.profiles, resolvedFromID)
      if (!fromExists) {
        throw new Error(`profile "${resolvedFromID}" not found`)
      }

      // No-op when renaming to the same ID
      if (resolvedFromID === toID) {
        const profile = await this.profileInfo(resolvedFromID, config)
        return { profile, previousID: resolvedFromID, unchanged: true, updatedSessions: [] }
      }

      // Reject if toID collides with builtin or any named profile
      if (toID === builtin) {
        throw new Error(`profile "${builtin}" already exists`)
      }
      if (Object.prototype.hasOwnProperty.call(config.config.profiles, toID)) {
        throw new Error(`profile "${toID}" already exists`)
      }

      // Reject if there is a live turn on fromID (built-in also checks "default")
      const hasTurn =
        this.deps.activity.hasLiveTurn(resolvedFromID) ||
        (isBuiltin && this.deps.activity.hasLiveTurn(RESERVED_LEGACY_PROFILE_ID))
      if (hasTurn) {
        throw new Error(
          `profile "${resolvedFromID}" has an active turn; wait for the turn to finish before renaming`,
        )
      }

      // Dispose any idle runtime stacks before mutating config (built-in also
      // disposes a stack still keyed under legacy "default").
      if (this.deps.activity.hasLiveRuntime(resolvedFromID)) {
        await this.deps.disposeProfileStack?.(resolvedFromID)
      }
      if (
        isBuiltin &&
        resolvedFromID !== RESERVED_LEGACY_PROFILE_ID &&
        this.deps.activity.hasLiveRuntime(RESERVED_LEGACY_PROFILE_ID)
      ) {
        await this.deps.disposeProfileStack?.(RESERVED_LEGACY_PROFILE_ID)
      }

      let updatedSessions: string[] = []
      let nextProfiles: Record<string, { home: string }> = { ...config.config.profiles }
      let nextDefaultProfile = config.config.default_profile

      if (isBuiltin) {
        // Built-in rename: write builtin_profile_name: toID and keep any
        // plugin-owned built-in v2 owner marker aligned with rollback on failure.
        const updates: Record<string, unknown> = { builtin_profile_name: toID }
        if (config.config.default_profile === resolvedFromID || config.config.default_profile === RESERVED_LEGACY_PROFILE_ID) {
          updates.default_profile = toID
          nextDefaultProfile = toID
        }
        const builtinHome = builtinProfileHome(this.deps.paths)
        const builtinOwnership = await inspectProfileOwnership(builtinHome, resolvedFromID)
        const updateMarker = this.deps.updateOwnerMarker ?? updateOwnerMarkerProfileId
        if (builtinOwnership === "plugin") {
          updateMarker(builtinHome, resolvedFromID, toID)
        }
        try {
          await this.deps.writeUserConfig({
            directory: this.deps.paths.configDir,
            updates,
            reason: "settings-save",
          })
        } catch (err) {
          if (builtinOwnership === "plugin") {
            try {
              updateMarker(builtinHome, toID, resolvedFromID)
            } catch (rollbackErr) {
              this.deps.onDiagnostic?.(
                `failed to roll back owner marker for "${resolvedFromID}" after rename config write failure: ` +
                  `${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
              )
            }
          }
          throw err
        }
      } else {
        // Named profile rename: copy home under toID, delete fromID, same home path
        const profileEntry = config.config.profiles[resolvedFromID]
        if (profileEntry === undefined) {
          throw new Error(`profile "${resolvedFromID}" not found`)
        }
        const home = profileEntry.home
        const ownership = await inspectProfileOwnership(home, resolvedFromID)
        const rebuilt: Record<string, { home: string }> = {}
        for (const [id, entry] of Object.entries(config.config.profiles)) {
          if (id === resolvedFromID) {
            rebuilt[toID] = entry
          } else {
            rebuilt[id] = entry
          }
        }
        nextProfiles = rebuilt
        const updates: Record<string, unknown> = { profiles: rebuilt }
        if (config.config.default_profile === resolvedFromID) {
          updates.default_profile = toID
          nextDefaultProfile = toID
        }

        // Update owner marker before writing config so a marker failure never
        // leaves config renamed; roll back the marker if the config write fails.
        const updateMarker = this.deps.updateOwnerMarker ?? updateOwnerMarkerProfileId
        if (ownership === "plugin") {
          updateMarker(home, resolvedFromID, toID)
        }
        try {
          await this.deps.writeUserConfig({
            directory: this.deps.paths.configDir,
            updates,
            reason: "settings-save",
          })
        } catch (err) {
          if (ownership === "plugin") {
            try {
              updateMarker(home, toID, resolvedFromID)
            } catch (rollbackErr) {
              this.deps.onDiagnostic?.(
                `failed to roll back owner marker for "${resolvedFromID}" after rename config write failure: ` +
                  `${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
              )
            }
          }
          throw err
        }
      }

      // Migrate session bindings and health benches (built-in also migrates legacy "default")
      const extraFromAliases = isBuiltin ? [RESERVED_LEGACY_PROFILE_ID] : undefined
      updatedSessions = await this.deps.sessionBindings.renameProfileBindings(
        resolvedFromID,
        toID,
        extraFromAliases,
      )
      await this.deps.healthStore?.renameBench(resolvedFromID, toID, extraFromAliases)

      // Return the updated profile info reflecting the renamed config
      const updatedConfig: LoadedConfig = {
        ...config,
        config: {
          ...config.config,
          builtin_profile_name: isBuiltin ? toID : config.config.builtin_profile_name,
          default_profile: nextDefaultProfile,
          profiles: isBuiltin ? config.config.profiles : nextProfiles,
        },
      }
      const profile = await this.profileInfo(toID, updatedConfig)
      return { profile, previousID: resolvedFromID, unchanged: false, updatedSessions }
    })
  }
}
