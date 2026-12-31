// Purpose: Defines the antigravity.dashboard RPC (status, profiles, single-stage login, quota, settings, doctor) and registers handlers routing to backing services while never leaking tokens, raw stderr, or backup contents.
// Data & Logic Flow: registerDashboardRpc wires methods to profiles/list/create/delete/rename, router.selectSessionProfile, health, quota, auth (with TTL cache invalidation on mutations), settings, and doctor; login holds one agy login child per profile in pendingLogins and pastes the code into the same child on complete, with force overwrite, timeouts, and no respawn after expiry.
// Key Components: AntigravityDashboardRpc, registerDashboardRpc, DashboardRpcServices, PendingLogin, pendingLogins, startAgyLogin, loginFailure

/**
 * Dashboard RPC surface for opencode-antigravity-acp.
 *
 * Every method routes to its backing service with parsed input and returns an
 * error-shaped output that preserves messages without ever including tokens,
 * raw stderr, or backup contents. `accountEmail` is returned only as an
 * ephemeral in-memory field for TUI display and is never logged or persisted.
 * Refusals from the profile router (replay-required / profile-not-found /
 * profile-benched) pass through unchanged; there is no silent fallback.
 *
 * `profileLoginStart` / `profileLoginComplete` run the single-stage sign-in
 * flow under the profile's own HOME: `agy login --no-browser` with bounded
 * output capture, sign-in URL extraction, pasted-code completion, and forced
 * `auth.status` verification after invalidating the cache. Passing `force: true`
 * to `profileLoginStart` bypasses the `alreadySignedIn` short-circuit so a new
 * authorization code can overwrite existing credentials without deleting them
 * first. `loginFailure` builds `{ ok: false, message, manualCommand, url? }`
 * without inspecting ownership or removing any home.
 *
 * Start keeps the spawned `agy login --no-browser` child alive after
 * capturing the sign-in URL, and complete pastes the authorization code into
 * that same child's stdin. A fresh process can never exchange a code printed
 * by a different process, so one child per profile is held in `pendingLogins`
 * until completion or failure.
 */

import { spawn, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { z } from "zod"
import { Rpc } from "@opencode/schema/rpc"
import type { RpcHandlers } from "@opencode/plugin/promise/rpc"

import type { DoctorReport } from "./doctor"
import type { BenchRecord, ProfileHealthService } from "./profiles/health"
import { isDefaultHomeProfile, type ProfileInfo, type RenameProfileResult } from "./profiles/service"
import type { ProfileRequestRouter } from "./profiles/router"
import type { QuotaService } from "./profiles/quota"
import type { AgyAuthService } from "./profiles/auth"
import type { ProfileModelCatalogService } from "./profiles/model-catalog"
import type { SettingsService, SaveResult, MigrateResult } from "./settings-service"
import { buildProfileEnvironment, S1_BLOCKED_ENV_VARIABLES } from "./profiles/dotfiles"

const LOGIN_OUTPUT_CAP = 64 * 1024
const LOGIN_START_TIMEOUT_MS = 30_000
const LOGIN_COMPLETION_TIMEOUT_MS = 120_000

// Matches a sign-in URL emitted by `agy login --no-browser` on stdout or stderr.
const SIGN_IN_URL = /https?:\/\/[^\s]+/

// One live `agy login --no-browser` child per profile, keyed by profileID.
// Start keeps the child alive after capturing the URL; complete writes the
// code into that same child's stdin. `exit` resolves when the child exits.
interface PendingLogin {
  child: ChildProcess
  exit: Promise<number>
}
const pendingLogins = new Map<string, PendingLogin>()

function removePendingLogin(key: string, pending: PendingLogin): void {
  if (pendingLogins.get(key) !== pending) return
  pendingLogins.delete(key)
  pending.child.kill()
}

const Bench = z.object({
  kind: z.enum(["tos_disabled", "verification_required", "license_required"]),
  message: z.string(),
  appealUrl: z.string().optional(),
})

const Profile = z.object({
  id: z.string(),
  home: z.string(),
  builtin: z.boolean(),
  ownership: z.enum(["builtin", "plugin", "user"]),
  currentDefault: z.boolean(),
  bench: Bench.optional(),
  accountEmail: z.string().optional(),
})

export const AntigravityDashboardRpc = Rpc.define({
  id: "antigravity.dashboard",
  events: {},
  methods: {
    status: {
      // An empty session id is meaningless: the schema rejects it (contract
      // C-17) so callers cannot silently resolve the default profile with "".
      input: z.object({
        sessionID: z.string().min(1).optional(),
        force: z.boolean().optional(),
      }),
      output: z.object({
        activeProfile: Profile.optional(),
        defaultProfile: Profile,
        login: z.object({
          signedIn: z.boolean(),
          message: z.string(),
          accountEmail: z.string().optional(),
        }),
        bench: Bench.optional(),
      }),
    },
    profiles: {
      input: z.object({}),
      output: z.object({ profiles: z.array(Profile) }),
    },
    profileCreate: {
      input: z.object({ id: z.string(), home: z.string().optional() }),
      output: z.object({ profile: Profile }),
    },
    profileSelect: {
      // A session binding requires a real session id; an empty string would
      // bind the empty key (contract C-17).
      input: z.object({ sessionID: z.string().min(1), profileID: z.string() }),
      output: z.union([
        z.object({
          ok: z.literal(true),
          previous: z.string().optional(),
          unchanged: z.boolean().optional(),
          hadStoredSession: z.boolean().optional(),
          continuedConversation: z.boolean().optional(),
        }),
        z.object({
          ok: z.literal(false),
          code: z.enum(["replay-required", "profile-not-found", "profile-benched"]),
          message: z.string(),
        }),
      ]),
    },
    profileSetDefault: {
      input: z.object({ profileID: z.string() }),
      output: z.object({ ok: z.boolean() }),
    },
    profileDelete: {
      input: z.object({ profileID: z.string(), deleteHome: z.boolean() }),
      output: z.object({
        deleted: z.boolean(),
        clearedSessions: z.array(z.string()),
        homeStatus: z.enum(["removed", "retained", "not-owned"]),
      }),
    },
    profileRename: {
      input: z.object({ fromID: z.string().min(1), toID: z.string().min(1) }),
      output: z.object({
        ok: z.literal(true),
        profile: Profile,
        previousID: z.string(),
        unchanged: z.boolean(),
        updatedSessions: z.array(z.string()),
      }),
    },
    profileRetryAfterReview: {
      input: z.object({ profileID: z.string() }),
      output: z.object({ ok: z.boolean() }),
    },
    profileLoginStart: {
      input: z.object({
        profileID: z.string(),
        force: z.boolean().optional(),
      }),
      output: z.object({
        ok: z.boolean(),
        message: z.string(),
        alreadySignedIn: z.boolean().optional(),
        accountEmail: z.string().optional(),
        manualCommand: z.string().optional(),
        url: z.string().optional(),
      }),
    },
    profileLoginComplete: {
      input: z.object({ profileID: z.string(), code: z.string().min(1) }),
      output: z.object({
        ok: z.boolean(),
        message: z.string(),
        alreadySignedIn: z.boolean().optional(),
        accountEmail: z.string().optional(),
        manualCommand: z.string().optional(),
      }),
    },
    profileLoginStatus: {
      input: z.object({
        profileID: z.string(),
        force: z.boolean().optional(),
      }),
      output: z.object({
        signedIn: z.boolean(),
        message: z.string(),
        accountEmail: z.string().optional(),
      }),
    },
    profileModels: {
      input: z.object({
        profileID: z.string().min(1).optional(),
        sessionID: z.string().min(1).optional(),
        force: z.boolean().optional(),
      }),
      output: z.object({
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
      }),
    },
    quotaGet: {
      input: z.object({ profileID: z.string(), force: z.boolean().optional() }),
      output: z.object({
        ok: z.boolean(),
        profileID: z.string(),
        buckets: z.array(
          z.object({
            label: z.string(),
            group: z.string().optional(),
            window: z.string().optional(),
            remainingPercent: z.number().optional(),
            resetsAt: z.string().optional(),
          }),
        ),
        fetchedAt: z.number(),
        error: z.string().optional(),
      }),
    },
    settingsList: {
      input: z.object({}),
      output: z.object({
        settings: z.array(z.unknown()),
        diagnostics: z.array(z.unknown()),
        ignoredKeys: z.array(z.unknown()),
      }),
    },
    settingsSave: {
      input: z.object({ updates: z.record(z.string(), z.unknown()), confirmRisky: z.boolean() }),
      output: z.object({
        ok: z.boolean(),
        value: z
          .object({ path: z.string(), removedKeys: z.array(z.string()), preservedUnknownKeys: z.array(z.string()) })
          .optional(),
        config: z.record(z.string(), z.unknown()).optional(),
        code: z.string().optional(),
        message: z.string().optional(),
        keys: z.array(z.string()).optional(),
      }),
    },
    migrate: {
      input: z.object({}),
      output: z.object({
        ok: z.boolean(),
        value: z
          .object({ path: z.string(), removedKeys: z.array(z.string()), preservedUnknownKeys: z.array(z.string()) })
          .optional(),
        code: z.string().optional(),
        message: z.string().optional(),
      }),
    },
    doctor: {
      input: z.object({}),
      output: z.custom<DoctorReport>(),
    },
  },
})

export interface DashboardRpcServices {
  profiles: {
    list(): Promise<ProfileInfo[]>
    create(input: { id: string; home?: string }): Promise<ProfileInfo>
    setDefault(profileID: string): Promise<void>
    deleteProfile(profileID: string, options: { deleteHome: boolean }): Promise<{ deleted: true; clearedSessions: string[]; homeStatus: "removed" | "retained" | "not-owned" }>
    renameProfile(input: { fromID: string; toID: string }): Promise<RenameProfileResult>
    resolveForSession(sessionID: string): Promise<ProfileInfo>
  }
  router: ProfileRequestRouter
  health: ProfileHealthService
  quota: QuotaService
  auth: AgyAuthService
  modelCatalog?: ProfileModelCatalogService
  disposeProfileStack?: (profileID: string) => Promise<void>
  settings: SettingsService
  doctor: () => Promise<DoctorReport>
}

export function registerDashboardRpc(
  ctx: {
    rpc: {
      register(definition: typeof AntigravityDashboardRpc, handlers: RpcHandlers<typeof AntigravityDashboardRpc>): Promise<{ dispose(): Promise<void> }>
    }
  },
  services: DashboardRpcServices,
): Promise<{ dispose(): Promise<void> }> {
  const { profiles, router, health, quota, auth, modelCatalog, disposeProfileStack, settings, doctor } = services

  const handlers: RpcHandlers<typeof AntigravityDashboardRpc> = {
    status: async (input) => {
      const list = await profiles.list()
      const defaultProfile = list.find((p) => p.builtin === true)
      if (defaultProfile === undefined) throw new Error("the built-in profile is not available")
      const activeProfile = input.sessionID !== undefined ? await profiles.resolveForSession(input.sessionID) : defaultProfile
      const login = input.force === true
        ? await auth.status(activeProfile.id, { force: true })
        : await auth.status(activeProfile.id)
      const bench = activeProfile.id !== defaultProfile.id ? await health.get(activeProfile.id) : undefined
      return {
        activeProfile: activeProfile.builtin === true ? undefined : pickProfile(activeProfile),
        defaultProfile: pickProfile(defaultProfile),
        login: {
          signedIn: login.signedIn,
          message: login.message,
          ...(login.accountEmail !== undefined ? { accountEmail: login.accountEmail } : {}),
        },
        ...(bench === undefined ? {} : { bench: shapeBench(bench) }),
      }
    },

    profiles: async () => {
      const list = await profiles.list()
      const enriched = await Promise.all(
        list.map(async (profile) => {
          const [bench, authStatus] = await Promise.all([
            health.get(profile.id),
            readCachedAuthStatus(auth, profile.id),
          ])
          return pickProfile(profile, bench, authStatus?.accountEmail)
        }),
      )
      return { profiles: enriched }
    },

    profileCreate: async (input) => {
      const created = await profiles.create({ id: input.id, home: input.home })
      return { profile: pickProfile(created) }
    },

    profileSelect: async (input) => {
      const result = await router.selectSessionProfile(input.sessionID, input.profileID)
      return result
    },

    profileSetDefault: async (input) => {
      await profiles.setDefault(input.profileID)
      return { ok: true }
    },

    profileDelete: async (input) => {
      const result = await profiles.deleteProfile(input.profileID, { deleteHome: input.deleteHome })
      auth.invalidate(input.profileID)
      modelCatalog?.invalidate(input.profileID)
      return { deleted: true, clearedSessions: result.clearedSessions, homeStatus: result.homeStatus }
    },

    profileRename: async (input) => {
      const result = await profiles.renameProfile({ fromID: input.fromID, toID: input.toID })
      if (!result.unchanged) {
        const idsToInvalidate = new Set<string>([input.fromID, result.previousID, result.profile.id])
        for (const id of idsToInvalidate) {
          auth.invalidate(id)
          quota.invalidate(id)
          modelCatalog?.invalidate(id)
        }
      }
      return {
        ok: true as const,
        profile: pickProfile(result.profile),
        previousID: result.previousID,
        unchanged: result.unchanged,
        updatedSessions: result.updatedSessions,
      }
    },

    profileRetryAfterReview: async (input) => {
      await health.retryAfterReview(input.profileID)
      auth.invalidate(input.profileID)
      modelCatalog?.invalidate(input.profileID)
      return { ok: true }
    },

    profileLoginStart: async (input) => {
      const list = await profiles.list()
      const profile = list.find((p) => p.id === input.profileID)
      if (profile === undefined) {
        return { ok: false, message: `profile "${input.profileID}" not found` }
      }

      if (input.force !== true) {
        const already = await auth.status(input.profileID)
        if (already.signedIn) {
          return {
            ok: true,
            message: `profile ${input.profileID} is already signed in`,
            alreadySignedIn: true,
            ...(already.accountEmail !== undefined ? { accountEmail: already.accountEmail } : {}),
          }
        }
      }

      if (!existsSync(profile.home)) {
        return loginFailure(profile.home, `profile home missing or unreadable for profile ${input.profileID}`)
      }

      const existing = pendingLogins.get(input.profileID)
      if (existing !== undefined) {
        removePendingLogin(input.profileID, existing)
      }

      let capture: { child: ChildProcess; exit: Promise<number>; url?: string }
      try {
        capture = await startAgyLogin(profile.home, buildProfileEnvironment({
          baseEnv: process.env,
          profileHome: profile.home,
          blockedVariables: S1_BLOCKED_ENV_VARIABLES,
          isDefaultHome: isDefaultHomeProfile(profile),
        }))
      } catch (error) {
        return loginFailure(profile.home, `login process failed: ${error instanceof Error ? error.message : String(error)}`)
      }

      if (capture.url === undefined || capture.url === "") {
        capture.child.kill()
        return loginFailure(profile.home, `login did not produce a sign-in URL for profile ${input.profileID}`)
      }

      pendingLogins.set(input.profileID, { child: capture.child, exit: capture.exit })
      return { ok: true, message: `sign-in URL ready for profile ${input.profileID}`, url: capture.url }
    },

    profileLoginComplete: async (input) => {
      const list = await profiles.list()
      const profile = list.find((p) => p.id === input.profileID)
      if (profile === undefined) {
        return { ok: false, message: `profile "${input.profileID}" not found` }
      }

      if (!existsSync(profile.home)) {
        return loginFailure(profile.home, `profile home missing or unreadable for profile ${input.profileID}`)
      }

      const pending = pendingLogins.get(input.profileID)
      if (pending === undefined) {
        return loginFailure(profile.home, "login session expired; start again")
      }

      const child = pending.child
      const stdin = child.stdin
      if (stdin === null || !stdin.writable) {
        removePendingLogin(input.profileID, pending)
        return loginFailure(profile.home, "login session expired; start again")
      }

      stdin.write(`${input.code}\n`)
      stdin.end()

      let exitCode: number
      let completionTimeout: NodeJS.Timeout | undefined = undefined
      exitCode = await Promise.race([
        pending.exit,
        new Promise<number>((resolve) => {
          completionTimeout = setTimeout(() => {
            child.kill()
            resolve(-1)
          }, LOGIN_COMPLETION_TIMEOUT_MS)
        }),
      ])
      if (completionTimeout !== undefined) {
        clearTimeout(completionTimeout)
      }

      removePendingLogin(input.profileID, pending)

      if (exitCode === -1) {
        return loginFailure(profile.home, "login session expired; start again")
      }

      auth.invalidate(input.profileID)
      quota.invalidate(input.profileID)
      modelCatalog?.invalidate(input.profileID)
      if (exitCode !== 0) {
        return loginFailure(profile.home, `login did not complete for profile ${input.profileID}`)
      }

      const verified = await auth.status(input.profileID, { force: true })
      if (!verified.signedIn) {
        return loginFailure(profile.home, `login did not complete for profile ${input.profileID}`)
      }

      // A live agy acp child caches the previous account's token and quota
      // state in memory; dispose the profile stack so the next turn spawns a
      // child authenticated with the new credentials.
      try {
        await disposeProfileStack?.(input.profileID)
      } catch {
        // Best-effort: a failed dispose still recycles when the stack goes idle.
      }

      return {
        ok: true,
        message: `signed in to profile ${input.profileID}`,
        alreadySignedIn: false,
        ...(verified.accountEmail !== undefined ? { accountEmail: verified.accountEmail } : {}),
      }
    },

    profileLoginStatus: async (input) => {
      const status = input.force === true
        ? await auth.status(input.profileID, { force: true })
        : await auth.status(input.profileID)
      return {
        signedIn: status.signedIn,
        message: status.message,
        ...(status.accountEmail !== undefined ? { accountEmail: status.accountEmail } : {}),
      }
    },

    profileModels: async (input) => {
      let profileID: string
      if (input.profileID !== undefined) {
        profileID = input.profileID
      } else if (input.sessionID !== undefined) {
        const resolved = await profiles.resolveForSession(input.sessionID)
        profileID = resolved.id
      } else {
        const list = await profiles.list()
        const target = list.find((p) => p.currentDefault) ?? list.find((p) => p.builtin)
        if (target === undefined) {
          return {
            ok: false,
            profileID: "",
            available: false,
            models: [],
            wireModelIds: [],
            fetchedAt: Date.now(),
            error: "no default profile available",
          }
        }
        profileID = target.id
      }
      if (modelCatalog === undefined) {
        return {
          ok: false,
          profileID,
          available: false,
          models: [],
          wireModelIds: [],
          fetchedAt: Date.now(),
          error: "model catalog service unavailable",
        }
      }
      const result = await modelCatalog.get(profileID, { force: input.force === true })
      if (!result.ok) {
        return {
          ok: false,
          profileID: result.profileID,
          available: false,
          models: [],
          wireModelIds: [],
          fetchedAt: result.fetchedAt,
          error: result.error,
        }
      }
      const models = result.families.map((family) => ({
        modelId: family.modelId,
        name: family.name,
        tiers: [...family.tiers],
      }))
      return {
        ok: true,
        profileID: result.profileID,
        available: models.length > 0,
        models,
        wireModelIds: result.models.map((model) => model.modelId),
        fetchedAt: result.fetchedAt,
      }
    },

    quotaGet: async (input) => {
      const result = await quota.get(input.profileID, { force: input.force === true })
      if (!result.ok) {
        return { ok: false, profileID: input.profileID, buckets: [], fetchedAt: result.fetchedAt, error: result.error }
      }
      return {
        ok: true,
        profileID: input.profileID,
        buckets: result.quota.buckets.map((b) => ({
          label: b.label,
          group: b.group,
          window: b.window,
          remainingPercent: b.remainingPercent,
          resetsAt: b.resetsAt,
        })),
        fetchedAt: result.fetchedAt,
      }
    },

    settingsList: async () => {
      const { settings: views, diagnostics, ignoredKeys } = await settings.list()
      return { settings: views, diagnostics, ignoredKeys }
    },

    settingsSave: async (input) => {
      const result = await settings.save({ updates: input.updates, confirmRisky: input.confirmRisky })
      return shapeSaveResult(result)
    },

    migrate: async () => {
      const result = await settings.migrate()
      return shapeMigrateResult(result)
    },

    doctor: async () => {
      return await doctor()
    },
  }

  // The RPC JSON encoder rejects values containing explicitly-undefined keys
  // ("Expected JSON value"), so every handler output passes through a JSON
  // round-trip that drops them before registration.
  const jsonReady = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
  type DashboardHandlerMap = RpcHandlers<typeof AntigravityDashboardRpc>
  const wrap = <K extends keyof DashboardHandlerMap>(key: K): DashboardHandlerMap[K] => {
    const handler = handlers[key]
    return (async (
      input: Parameters<DashboardHandlerMap[K]>[0],
      context: Parameters<DashboardHandlerMap[K]>[1],
    ) => jsonReady(await handler(input, context))) as DashboardHandlerMap[K]
  }

  return ctx.rpc.register(AntigravityDashboardRpc, {
    status: wrap("status"),
    profiles: wrap("profiles"),
    profileCreate: wrap("profileCreate"),
    profileSelect: wrap("profileSelect"),
    profileSetDefault: wrap("profileSetDefault"),
    profileDelete: wrap("profileDelete"),
    profileRename: wrap("profileRename"),
    profileRetryAfterReview: wrap("profileRetryAfterReview"),
    profileLoginStart: wrap("profileLoginStart"),
    profileLoginComplete: wrap("profileLoginComplete"),
    profileLoginStatus: wrap("profileLoginStatus"),
    profileModels: wrap("profileModels"),
    quotaGet: wrap("quotaGet"),
    settingsList: wrap("settingsList"),
    settingsSave: wrap("settingsSave"),
    migrate: wrap("migrate"),
    doctor: wrap("doctor"),
  })
}

async function readCachedAuthStatus(auth: AgyAuthService, profileID: string) {
  try {
    return await auth.status(profileID)
  } catch {
    return undefined
  }
}

function shapeBench(bench: BenchRecord) {
  return {
    kind: bench.kind,
    message: bench.message,
    ...(bench.appealUrl !== undefined ? { appealUrl: bench.appealUrl } : {}),
  }
}

function pickProfile(profile: ProfileInfo, bench?: BenchRecord, accountEmail?: string) {
  return {
    id: profile.id,
    home: profile.home,
    builtin: profile.builtin,
    ownership: profile.ownership,
    currentDefault: profile.currentDefault ?? false,
    ...(bench !== undefined ? { bench: shapeBench(bench) } : {}),
    ...(accountEmail !== undefined ? { accountEmail } : {}),
  }
}

function loginFailure(
  home: string,
  message: string,
  url?: string,
): { ok: false; message: string; manualCommand: string; url?: string } {
  return { ok: false, message, manualCommand: `HOME="${home}" agy login --no-browser`, ...(url === undefined ? {} : { url }) }
}

function shapeSaveResult(result: SaveResult) {
  if (result.ok) {
    return {
      ok: true,
      value: {
        path: result.value.path,
        removedKeys: result.value.removedKeys,
        preservedUnknownKeys: result.value.preservedUnknownKeys,
      },
      config: result.config,
    }
  }
  return { ok: false, code: result.code, message: result.message, ...(result.keys !== undefined ? { keys: result.keys } : {}) }
}

function shapeMigrateResult(result: MigrateResult) {
  if (result.ok) {
    return {
      ok: true,
      value: {
        path: result.value.path,
        removedKeys: result.value.removedKeys,
        preservedUnknownKeys: result.value.preservedUnknownKeys,
      },
    }
  }
  return { ok: false, code: result.code, message: result.message }
}

/**
 * Spawn `agy login --no-browser` without an authorization code, capture the
 * sign-in URL from bounded output within the start timeout, and keep the
 * child alive so the matching complete RPC can paste the code into its stdin.
 * Streams are captured but never logged, so no token or raw identity is
 * exposed.
 */
async function startAgyLogin(
  profileHome: string,
  env: NodeJS.ProcessEnv,
): Promise<{ child: ChildProcess; exit: Promise<number>; url?: string }> {
  const child = spawn("agy", ["login", "--no-browser"], { cwd: profileHome, env, stdio: ["pipe", "pipe", "pipe"] })
  if (child.stdout === null || child.stderr === null || child.stdin === null) {
    throw new Error("failed to open agy login streams")
  }

  const stdoutChunks: Buffer[] = []
  const stderrChunks: Buffer[] = []
  child.stdout.on("data", (chunk: Buffer) => {
    stdoutChunks.push(chunk)
    if (Buffer.concat(stdoutChunks).length > LOGIN_OUTPUT_CAP) {
      child.kill()
    }
  })
  child.stderr.on("data", (chunk: Buffer) => {
    stderrChunks.push(chunk)
    if (Buffer.concat(stderrChunks).length > LOGIN_OUTPUT_CAP) {
      child.kill()
    }
  })

  const exit = new Promise<number>((resolve) => {
    child.on("exit", (exitCode) => resolve(exitCode ?? 0))
    child.on("error", () => resolve(1))
  })

  // Arm the start timeout immediately after spawning so a child that hangs
  // without emitting a URL is killed and cannot stall the start RPC.
  let settled = false
  let startTimeout: NodeJS.Timeout | undefined = undefined
  const url = await new Promise<string | undefined>((resolve) => {
    const finish = (value: string | undefined) => {
      if (settled) return
      settled = true
      if (startTimeout !== undefined) {
        clearTimeout(startTimeout)
      }
      resolve(value)
    }
    startTimeout = setTimeout(() => {
      child.kill()
      finish(undefined)
    }, LOGIN_START_TIMEOUT_MS)
    const extract = () => {
      if (settled) return
      const all = Buffer.concat([...stdoutChunks, ...stderrChunks]).toString("utf8")
      const found = all.match(SIGN_IN_URL)?.[0]
      if (found !== undefined) {
        finish(found)
      }
    }
    child.stdout.on("data", extract)
    child.stderr.on("data", extract)
    child.on("exit", () => finish(undefined))
    child.on("error", () => finish(undefined))
    extract()
  })

  return { child, exit, url }
}
