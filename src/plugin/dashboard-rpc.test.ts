// Purpose: Unit tests for the dashboard RPC surface verifying method routing to fake services, replay-required refusal pass-through, single-stage login start/complete child reuse, force overwrite, cache invalidation, per-profile bench/email, timeout/expiry behavior, child replacement, secret redaction, and missing-home handling.
// Data & Logic Flow: Vitest suites mock node:child_process and node:fs, register the RPC with fake services, and invoke handlers to assert calls, returned URLs, stdin writes, kill behavior, cache invalidation, and that raw stderr/secrets never appear in outputs.
// Key Components: registerDashboardRpc, AntigravityDashboardRpc, makeServices, makeChild, handlersOf, call

/**
 * Dashboard RPC tests (Task 13, updated for single-stage login).
 *
 * Fake host `rpc.register` and fake services. Every method is asserted to route
 * to its service with parsed input; router refusals pass through unchanged;
 * confirmation passes through; no secret fields appear in outputs.
 */

import { EventEmitter } from "node:events"
import { afterEach, describe, expect, it, vi, type Mock } from "vitest"
import { spawn, type SpawnOptions } from "node:child_process"
import { existsSync, mkdirSync } from "node:fs"

import { registerDashboardRpc, AntigravityDashboardRpc } from "./dashboard-rpc"
import type { ProfileInfo } from "./profiles/service"
import type { ProfileSelectResult } from "./profiles/router"
import type { DoctorReport } from "./doctor"
import type { SaveResult, MigrateResult, SettingView } from "./settings-service"
import type { ConfigDiagnostic } from "./config/loader"
import { DEFAULT_CONFIG } from "./config/registry"

vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
}))
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>()
  return {
    ...actual,
    existsSync: vi.fn(() => true),
    mkdirSync: vi.fn(),
  }
})

const mockedSpawn = vi.mocked(spawn) as unknown as Mock<(command: string, args?: string[], options?: SpawnOptions) => unknown>
const mockedExistsSync = vi.mocked(existsSync)
const mockedMkdirSync = vi.mocked(mkdirSync)

afterEach(() => {
  vi.clearAllMocks()
  mockedExistsSync.mockReset().mockReturnValue(true)
  mockedMkdirSync.mockReset()
})

interface LoginChild {
  stdout: EventEmitter
  stderr: EventEmitter
  stdin: { writable: boolean; write: (...args: unknown[]) => boolean; end: () => void }
  kill: () => void
  on: (event: string | symbol, listener: (...args: unknown[]) => void) => LoginChild
}

function makeChild(stdout = "", stderr = "", exitCode = 0): LoginChild {
  const ee = new EventEmitter()
  const child: LoginChild = {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { writable: true, write: vi.fn(() => true), end: vi.fn() },
    kill: vi.fn(() => void ee.emit("exit", exitCode)),
    on: (event, listener) => {
      ee.on(event as string, listener)
      return child
    },
  }
  setTimeout(() => {
    if (stdout !== "") child.stdout.emit("data", Buffer.from(stdout))
    if (stderr !== "") child.stderr.emit("data", Buffer.from(stderr))
    ee.emit("exit", exitCode)
  }, 5)
  return child
}

// A child whose stdin is no longer writable: simulates an `agy login` child
// that already exited before the complete RPC ran.
function makeDeadChild(): LoginChild {
  const child: LoginChild = {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { writable: false, write: vi.fn(() => true), end: vi.fn() },
    kill: vi.fn(),
    on: () => child,
  }
  return child
}

// A child that never exits on its own: used to drive the completion timeout.
function makeSilentChild(): LoginChild {
  const child: LoginChild = {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { writable: true, write: vi.fn(() => true), end: vi.fn() },
    kill: vi.fn(),
    on: () => child,
  }
  return child
}

// A child whose stdout, stderr, exit, and error events are driven explicitly.
function makeControlledChild() {
  const ee = new EventEmitter()
  const child: LoginChild = {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { writable: true, write: vi.fn(() => true), end: vi.fn() },
    kill: vi.fn(),
    on: (event, listener) => {
      ee.on(event as string, listener)
      return child
    },
  }
  return {
    child,
    emitStdout: (text: string) => void child.stdout.emit("data", Buffer.from(text)),
    emitStderr: (text: string) => void child.stderr.emit("data", Buffer.from(text)),
    emitExit: (code: number) => void ee.emit("exit", code),
    emitError: (error: Error) => void ee.emit("error", error),
  }
}

function makeServices() {
  const profiles = {
    list: vi.fn(async () => [] as ProfileInfo[]),
    create: vi.fn(async (input: { id: string; home?: string }): Promise<ProfileInfo> => ({
      id: input.id,
      home: input.home ?? "",
      builtin: false,
      ownership: "plugin",
      currentDefault: false,
    })),
    setDefault: vi.fn(async (_profileID: string) => undefined),
    deleteProfile: vi.fn(async (_profileID: string, _options: { deleteHome: boolean }): Promise<{ deleted: true; clearedSessions: string[]; homeStatus: "removed" | "retained" | "not-owned" }> => ({
      deleted: true,
      clearedSessions: [] as string[],
      homeStatus: "retained",
    })),
    renameProfile: vi.fn(async (input: { fromID: string; toID: string }) => ({
      profile: {
        id: input.toID,
        home: `/tmp/${input.toID}`,
        builtin: false,
        ownership: "plugin" as "builtin" | "plugin" | "user",
        currentDefault: false,
      },
      previousID: input.fromID,
      unchanged: input.fromID === input.toID,
      updatedSessions: [] as string[],
    })),
    resolveForSession: vi.fn(async (_sessionID: string): Promise<ProfileInfo> => ({
      id: "system",
      home: "/real/home",
      builtin: true,
      ownership: "builtin",
      currentDefault: true,
    })),
  }
  const router = {
    selectSessionProfile: vi.fn(async (_sessionID: string, _profileID: string): Promise<ProfileSelectResult> => ({
      ok: false,
      code: "replay-required",
      message: "replay is required",
    })),
  }
  const health = {
    get: vi.fn(async (_profileID: string) => undefined as unknown),
    retryAfterReview: vi.fn(),
  }
  const quota = {
    get: vi.fn(),
    invalidate: vi.fn((_profileID?: string) => undefined),
  }
  const auth = {
    status: vi.fn(async (_profileID: string, _opts?: { force?: boolean }): Promise<{ signedIn: boolean; message: string; accountEmail?: string }> => ({
      signedIn: false,
      message: "not signed in",
    })),
    invalidate: vi.fn((_profileID?: string) => undefined),
    login: vi.fn(),
  }
  const modelCatalog = {
    get: vi.fn(),
    observe: vi.fn(),
    invalidate: vi.fn((_profileID?: string) => undefined),
  }
  const disposeProfileStack = vi.fn(async (_profileID: string) => undefined)
  const settings = {
    list: vi.fn(async () => ({ settings: [] as SettingView[], diagnostics: [] as ConfigDiagnostic[], ignoredKeys: [] })),
    save: vi.fn(async (_input: { updates: Record<string, unknown>; confirmRisky: boolean }): Promise<SaveResult> => ({
      ok: true,
      value: { path: "/x/antigravity.json", removedKeys: [], preservedUnknownKeys: [] },
      config: DEFAULT_CONFIG,
    })),
    migrate: vi.fn(async (): Promise<MigrateResult> => ({
      ok: true,
      value: { path: "/x/antigravity.json", removedKeys: [], preservedUnknownKeys: [] },
    })),
  }
  const doctor = vi.fn(async (): Promise<DoctorReport> => ({
    agy: { path: "agy", reachable: false },
    acp: { available: false, capabilities: [] },
    activeProfile: undefined,
    benches: [],
    config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
    deid: { integration: false, mode: "partial", active: false, vaultDetected: false, vaultReadable: false, hooks: [], diagnostics: [], strict: { denyRulesArmed: false, mediaListSource: "off", mediaExtensionCount: 0, inboundScan: "off" } },
    migrationBackups: [],
    legacyArtifacts: [],
    legacyAccountsStatus: undefined,
    compaction: { configured: "85%", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
    toolParts: { mode: "narration", narration: "summary" },
    expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [] },
    staleSessionMappings: [],
    renameWarnings: [],
    incidents: [],
  }))
  return { profiles, router, health, quota, auth, modelCatalog, disposeProfileStack, settings, doctor }
}

function registerRpc(services: ReturnType<typeof makeServices>) {
  let capturedDefinition: unknown = null
  let capturedHandlers: unknown = null
  const ctx = {
    rpc: {
      register: vi.fn(async (_definition: unknown, handlers: unknown) => {
        capturedDefinition = _definition
        capturedHandlers = handlers
        return { dispose: async () => undefined } as unknown
      }),
    },
  }
  const promise = registerDashboardRpc(ctx as never, services as never)
  return { ctx, promise, captured: () => ({ definition: capturedDefinition, handlers: capturedHandlers }) }
}

// Each RPC handler receives (input, context); the handlers never read context,
// so call them with a minimal context object.
const context = { signal: new AbortController().signal } as { signal: AbortSignal }

async function handlersOf(ctx: ReturnType<typeof registerRpc>) {
  await ctx.promise
  return ctx.captured().handlers as Record<string, (input: unknown, context?: unknown) => Promise<unknown>>
}

async function call<T>(handlers: Record<string, (input: unknown, context?: unknown) => Promise<unknown>>, name: string, input: unknown): Promise<T> {
  return (await handlers[name]!(input, context)) as T
}

function expectNoUndefined(value: unknown, path: string): void {
  if (value === undefined) throw new Error(`explicit undefined at ${path}`)
  if (Array.isArray(value)) for (const [i, item] of value.entries()) expectNoUndefined(item, `${path}[${i}]`)
  else if (value !== null && typeof value === "object")
    for (const [k, v] of Object.entries(value)) expectNoUndefined(v, `${path}.${k}`)
}

describe("AntigravityDashboardRpc surface", () => {
  it("is a definition with the dashboard id and single-stage login methods", () => {
    expect(AntigravityDashboardRpc.id).toBe("antigravity.dashboard")
    const expected = [
      "status",
      "profiles",
      "profileCreate",
      "profileSelect",
      "profileSetDefault",
      "profileDelete",
      "profileRename",
      "profileRetryAfterReview",
      "profileLoginStart",
      "profileLoginComplete",
      "profileLoginStatus",
      "profileModels",
      "quotaGet",
      "settingsList",
      "settingsSave",
      "migrate",
      "doctor",
    ]
    const methods = (AntigravityDashboardRpc as { methods: Record<string, unknown> }).methods
    expect(Object.keys(methods).sort()).toEqual([...expected].sort())
    expect(methods.profileLoginPrimaryStart).toBeUndefined()
    expect(methods.profileLoginPrimaryComplete).toBeUndefined()
    expect(methods.profileLoginAuxiliaryStart).toBeUndefined()
    expect(methods.profileLoginAuxiliaryComplete).toBeUndefined()
  })
})

describe("registerDashboardRpc routing", () => {
  it("registers the definition and handlers with the host", async () => {
    const services = makeServices()
    const ctx = registerRpc(services)
    await handlersOf(ctx)
    expect(vi.mocked(ctx.ctx.rpc.register)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(ctx.ctx.rpc.register).mock.calls[0]![0]).toBe(AntigravityDashboardRpc)
  })

  it("status routes to profiles.list, resolveForSession, auth.status and health.get and includes accountEmail", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([
      { id: "default", home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true },
      { id: "work", home: "/tmp/work", builtin: false, ownership: "plugin", currentDefault: false },
    ])
    services.auth.status.mockResolvedValueOnce({ signedIn: true, message: "signed in", accountEmail: "user@example.com" })
    services.health.get.mockResolvedValueOnce({ kind: "tos_disabled", message: "tos", appealUrl: "https://appeal.example", recordedAt: "2026-12-20T00:00:00Z" })
    services.profiles.resolveForSession.mockResolvedValueOnce({
      id: "work",
      home: "/tmp/work",
      builtin: false,
      ownership: "plugin",
      currentDefault: false,
    })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{
      login: { signedIn: boolean; message: string; accountEmail?: string }
      defaultProfile: { id: string; home: string; ownership: string }
      activeProfile?: { id: string; home: string; ownership: string }
      bench?: { kind: string; message: string; appealUrl?: string }
    }>(handlers, "status", { sessionID: "s1" })
    expect(services.profiles.list).toHaveBeenCalled()
    expect(services.profiles.resolveForSession).toHaveBeenCalledWith("s1")
    expect(services.auth.status).toHaveBeenCalledWith("work")
    expect(services.auth.status).not.toHaveBeenCalledWith("default")
    expect(result.login).toEqual({ signedIn: true, message: "signed in", accountEmail: "user@example.com" })
    expect(result.defaultProfile).toEqual({ id: "default", home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true })
    expect(result.activeProfile).toEqual({ id: "work", home: "/tmp/work", builtin: false, ownership: "plugin", currentDefault: false })
    expect(result.bench).toEqual({ kind: "tos_disabled", message: "tos", appealUrl: "https://appeal.example" })
    expect((result as Record<string, unknown>).token).toBeUndefined()
  })

  it("status({ force: true }) bypasses auth status cache", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([
      { id: "default", home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true },
    ])
    services.auth.status.mockResolvedValueOnce({ signedIn: true, message: "signed in", accountEmail: "fresh@example.com" })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ login: { signedIn: boolean; message: string; accountEmail?: string } }>(handlers, "status", { force: true })
    expect(services.auth.status).toHaveBeenCalledWith("default", { force: true })
    expect(result.login).toEqual({ signedIn: true, message: "signed in", accountEmail: "fresh@example.com" })
  })

  it("profiles returns per-profile bench and optional accountEmail from auth status", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([
      { id: "default", home: "/h", builtin: true, ownership: "builtin", currentDefault: true },
      { id: "work", home: "/w", builtin: false, ownership: "plugin", currentDefault: false },
    ])
    services.health.get
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ kind: "verification_required", message: "verify account", appealUrl: "https://verify.example", recordedAt: "2026-12-30T00:00:00Z" })
    services.auth.status
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
      .mockResolvedValueOnce({ signedIn: true, message: "signed in", accountEmail: "work@example.com" })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{
      profiles: Array<{
        id: string
        home: string
        builtin: boolean
        ownership: string
        currentDefault: boolean
        bench?: { kind: string; message: string; appealUrl?: string }
        accountEmail?: string
      }>
    }>(handlers, "profiles", {})
    expect(services.profiles.list).toHaveBeenCalled()
    expect(result.profiles).toEqual([
      { id: "default", home: "/h", builtin: true, ownership: "builtin", currentDefault: true },
      {
        id: "work",
        home: "/w",
        builtin: false,
        ownership: "plugin",
        currentDefault: false,
        bench: { kind: "verification_required", message: "verify account", appealUrl: "https://verify.example" },
        accountEmail: "work@example.com",
      },
    ])
  })

  it("profiles routes to profiles.list and omits bench/accountEmail when absent", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([{ id: "default", home: "/h", builtin: true, ownership: "builtin", currentDefault: true }])
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ profiles: Array<{ id: string; home: string; builtin: boolean; ownership: string; currentDefault: boolean }> }>(handlers, "profiles", {})
    expect(services.profiles.list).toHaveBeenCalled()
    expect(result.profiles).toEqual([{ id: "default", home: "/h", builtin: true, ownership: "builtin", currentDefault: true }])
  })

  it("profileCreate routes to profiles.create with parsed input", async () => {
    const services = makeServices()
    services.profiles.create.mockResolvedValueOnce({ id: "work", home: "/tmp/work", builtin: false, ownership: "plugin", currentDefault: false })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ profile: { id: string; home: string; builtin: boolean; ownership: string; currentDefault: boolean } }>(handlers, "profileCreate", { id: "work", home: "/tmp/work" })
    expect(services.profiles.create).toHaveBeenCalledWith({ id: "work", home: "/tmp/work" })
    expect(result.profile).toEqual({ id: "work", home: "/tmp/work", builtin: false, ownership: "plugin", currentDefault: false })
  })

  it("profileSelect passes the router replay-required refusal through unchanged", async () => {
    const services = makeServices()
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; code: "replay-required" | "profile-not-found"; message: string }>(handlers, "profileSelect", { sessionID: "s1", profileID: "work" })
    expect(services.router.selectSessionProfile).toHaveBeenCalledWith("s1", "work")
    expect(result).toEqual({ ok: false, code: "replay-required", message: "replay is required" })
  })

  it("profileSelect passes continuedConversation through on shared-session switch", async () => {
    const services = makeServices()
    services.router.selectSessionProfile.mockResolvedValueOnce({
      ok: true,
      previous: "system",
      unchanged: false,
      hadStoredSession: true,
      continuedConversation: true,
    })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{
      ok: true
      previous?: string
      unchanged?: boolean
      hadStoredSession?: boolean
      continuedConversation?: boolean
    }>(handlers, "profileSelect", { sessionID: "s1", profileID: "work" })
    expect(services.router.selectSessionProfile).toHaveBeenCalledWith("s1", "work")
    expect(result).toEqual({
      ok: true,
      previous: "system",
      unchanged: false,
      hadStoredSession: true,
      continuedConversation: true,
    })
  })

  it("profileSetDefault routes to profiles.setDefault", async () => {
    const services = makeServices()
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean }>(handlers, "profileSetDefault", { profileID: "work" })
    expect(services.profiles.setDefault).toHaveBeenCalledWith("work")
    expect(result).toEqual({ ok: true })
  })

  it("profileDelete routes to profiles.deleteProfile and invalidates auth cache", async () => {
    const services = makeServices()
    services.profiles.deleteProfile.mockResolvedValueOnce({ deleted: true, clearedSessions: ["s1"], homeStatus: "removed" })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ deleted: boolean; clearedSessions: string[]; homeStatus: "removed" | "retained" | "not-owned" }>(handlers, "profileDelete", { profileID: "work", deleteHome: true })
    expect(services.profiles.deleteProfile).toHaveBeenCalledWith("work", { deleteHome: true })
    expect(services.auth.invalidate).toHaveBeenCalledWith("work")
    expect(services.modelCatalog.invalidate).toHaveBeenCalledWith("work")
    expect(result).toEqual({ deleted: true, clearedSessions: ["s1"], homeStatus: "removed" })
  })

  it("profileRename routes to profiles.renameProfile and invalidates auth and quota caches", async () => {
    const services = makeServices()
    services.profiles.renameProfile.mockResolvedValueOnce({
      profile: { id: "pro", home: "/tmp/uuid/home", builtin: false, ownership: "plugin", currentDefault: true },
      previousID: "pro-old",
      unchanged: false,
      updatedSessions: ["s1", "s2"],
    })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{
      ok: true
      profile: ProfileInfo
      previousID: string
      unchanged: boolean
      updatedSessions: string[]
    }>(handlers, "profileRename", { fromID: "pro-old", toID: "pro" })
    expect(services.profiles.renameProfile).toHaveBeenCalledWith({ fromID: "pro-old", toID: "pro" })
    expect(services.auth.invalidate).toHaveBeenCalledWith("pro-old")
    expect(services.auth.invalidate).toHaveBeenCalledWith("pro")
    expect(services.quota.invalidate).toHaveBeenCalledWith("pro-old")
    expect(services.quota.invalidate).toHaveBeenCalledWith("pro")
    expect(result).toEqual({
      ok: true,
      profile: { id: "pro", home: "/tmp/uuid/home", builtin: false, ownership: "plugin", currentDefault: true },
      previousID: "pro-old",
      unchanged: false,
      updatedSessions: ["s1", "s2"],
    })
    expectNoUndefined(result, "profileRename")
  })

  it("profileRename invalidates legacy fromID, resolved previousID, and new profile.id", async () => {
    const services = makeServices()
    services.profiles.renameProfile.mockResolvedValueOnce({
      profile: { id: "work-local", home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true },
      previousID: "system",
      unchanged: false,
      updatedSessions: ["s-legacy"],
    })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: true; previousID: string; profile: ProfileInfo; unchanged: boolean; updatedSessions: string[] }>(
      handlers,
      "profileRename",
      { fromID: "default", toID: "work-local" },
    )
    expect(services.profiles.renameProfile).toHaveBeenCalledWith({ fromID: "default", toID: "work-local" })
    expect(services.auth.invalidate).toHaveBeenCalledWith("default")
    expect(services.auth.invalidate).toHaveBeenCalledWith("system")
    expect(services.auth.invalidate).toHaveBeenCalledWith("work-local")
    expect(services.quota.invalidate).toHaveBeenCalledWith("default")
    expect(services.quota.invalidate).toHaveBeenCalledWith("system")
    expect(services.quota.invalidate).toHaveBeenCalledWith("work-local")
    expect(services.modelCatalog.invalidate).toHaveBeenCalledWith("default")
    expect(services.modelCatalog.invalidate).toHaveBeenCalledWith("system")
    expect(services.modelCatalog.invalidate).toHaveBeenCalledWith("work-local")
    expect(result.previousID).toBe("system")
    expect(result.profile.id).toBe("work-local")
  })

  it("profileRename returns unchanged no-op without invalidating caches", async () => {
    const services = makeServices()
    services.profiles.renameProfile.mockResolvedValueOnce({
      profile: { id: "work", home: "/tmp/work", builtin: false, ownership: "plugin", currentDefault: false },
      previousID: "work",
      unchanged: true,
      updatedSessions: [],
    })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: true; unchanged: boolean; updatedSessions: string[] }>(
      handlers,
      "profileRename",
      { fromID: "work", toID: "work" },
    )
    expect(result.unchanged).toBe(true)
    expect(result.updatedSessions).toEqual([])
    expect(services.auth.invalidate).not.toHaveBeenCalled()
    expect(services.quota.invalidate).not.toHaveBeenCalled()
    expect(services.modelCatalog.invalidate).not.toHaveBeenCalled()
  })

  it("profileRename propagates errors from profiles.renameProfile", async () => {
    const services = makeServices()
    services.profiles.renameProfile.mockRejectedValueOnce(new Error('profile "work" has an active turn'))
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    await expect(call(handlers, "profileRename", { fromID: "work", toID: "work2" })).rejects.toThrow("has an active turn")
    expect(services.auth.invalidate).not.toHaveBeenCalled()
    expect(services.quota.invalidate).not.toHaveBeenCalled()
  })

  it("profileRetryAfterReview routes to health.retryAfterReview and invalidates auth cache", async () => {
    const services = makeServices()
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean }>(handlers, "profileRetryAfterReview", { profileID: "work" })
    expect(services.health.retryAfterReview).toHaveBeenCalledWith("work")
    expect(services.auth.invalidate).toHaveBeenCalledWith("work")
    expect(services.modelCatalog.invalidate).toHaveBeenCalledWith("work")
    expect(result).toEqual({ ok: true })
  })

  it("profileLoginStart returns alreadySignedIn and accountEmail when force is omitted or false", async () => {
    const workHome = "/tmp/ag-rpc-already-home"
    const services = makeServices()
    services.profiles.list
      .mockResolvedValueOnce([{ id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }])
      .mockResolvedValueOnce([{ id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }])
    services.auth.status
      .mockResolvedValueOnce({ signedIn: true, message: "signed in", accountEmail: "signed@example.com" })
      .mockResolvedValueOnce({ signedIn: true, message: "signed in", accountEmail: "signed@example.com" })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const omitted = await call<{ ok: boolean; message: string; alreadySignedIn?: boolean; accountEmail?: string; url?: string }>(handlers, "profileLoginStart", { profileID: "work" })
    const explicitFalse = await call<{ ok: boolean; message: string; alreadySignedIn?: boolean; accountEmail?: string; url?: string }>(handlers, "profileLoginStart", { profileID: "work", force: false })
    expect(mockedSpawn).not.toHaveBeenCalled()
    expect(omitted).toEqual({
      ok: true,
      message: "profile work is already signed in",
      alreadySignedIn: true,
      accountEmail: "signed@example.com",
    })
    expect(explicitFalse).toEqual({
      ok: true,
      message: "profile work is already signed in",
      alreadySignedIn: true,
      accountEmail: "signed@example.com",
    })
  })

  it("profileLoginComplete returns failure and cleans up pendingLogins on non-zero exit during force overwrite", async () => {
    const workHome = "/tmp/ag-rpc-overwrite-fail-home"
    const services = makeServices()
    const profile: ProfileInfo = { id: "overwrite-fail", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
    services.profiles.list
      .mockResolvedValueOnce([profile]) // start
      .mockResolvedValueOnce([profile]) // first complete (non-zero exit)
      .mockResolvedValueOnce([profile]) // second complete (must report expired)
    // Prior credentials remain signed in on disk when overwrite exits non-zero.
    services.auth.status.mockResolvedValue({ signedIn: true, message: "signed in", accountEmail: "prior@example.com" })
    const controlled = makeControlledChild()
    mockedSpawn.mockReturnValue(controlled.child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const startPromise = call<{ ok: boolean; message: string; url?: string }>(handlers, "profileLoginStart", { profileID: "overwrite-fail", force: true })
    await Promise.resolve()
    await Promise.resolve()
    controlled.emitStdout("https://accounts.example.com/overwrite\n")
    const start = await startPromise
    expect(start.ok).toBe(true)

    const completePromise = call<{ ok: boolean; message: string; manualCommand?: string; accountEmail?: string }>(handlers, "profileLoginComplete", { profileID: "overwrite-fail", code: "bad-overwrite-code" })
    await Promise.resolve()
    await Promise.resolve()
    controlled.emitStderr("invalid_grant\n")
    controlled.emitExit(1)
    const result = await completePromise

    expect(result.ok).toBe(false)
    expect(result.message).toBe("login did not complete for profile overwrite-fail")
    expect(result.accountEmail).toBeUndefined()
    expect(result.manualCommand).toBe(`HOME="${workHome}" agy login --no-browser`)
    expect(services.auth.invalidate).toHaveBeenCalledWith("overwrite-fail")
    expect(services.quota.invalidate).toHaveBeenCalledWith("overwrite-fail")
    expect(services.disposeProfileStack).not.toHaveBeenCalled()

    const retryComplete = await call<{ ok: boolean; message: string }>(handlers, "profileLoginComplete", { profileID: "overwrite-fail", code: "another-code" })
    expect(retryComplete.ok).toBe(false)
    expect(retryComplete.message).toBe("login session expired; start again")
  })

  it("profileLoginStart({ profileID, force: true }) bypasses alreadySignedIn and returns URL", async () => {
    const workHome = "/tmp/ag-rpc-force-home"
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([{ id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }])
    services.auth.status.mockResolvedValueOnce({ signedIn: true, message: "signed in", accountEmail: "old@example.com" })
    const child = makeChild("https://accounts.example.com/overwrite\n", "", 0)
    mockedSpawn.mockReturnValue(child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; message: string; alreadySignedIn?: boolean; url?: string }>(handlers, "profileLoginStart", { profileID: "work", force: true })
    expect(services.auth.status).not.toHaveBeenCalled()
    expect(mockedSpawn).toHaveBeenCalledTimes(1)
    const [cmd, args, opts] = mockedSpawn.mock.calls[0]!
    expect(cmd).toBe("agy")
    expect(args).toEqual(["login", "--no-browser"])
    expect(opts!.cwd).toBe(workHome)
    expect(opts!.env!.HOME).toBe(workHome)
    expect(result.ok).toBe(true)
    expect(result.alreadySignedIn).toBeUndefined()
    expect(result.url).toBe("https://accounts.example.com/overwrite")
  })

  it("profileLoginStart returns the captured URL without removing a plugin-owned home", async () => {
    const workHome = "/tmp/ag-rpc-primary-start-home"
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([{ id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }])
    services.auth.status.mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
    const child = makeChild("https://accounts.example.com/device\n", "", 0)
    mockedSpawn.mockReturnValue(child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; message: string; url?: string }>(handlers, "profileLoginStart", { profileID: "work" })
    expect(mockedSpawn).toHaveBeenCalledTimes(1)
    const [cmd, args, opts] = mockedSpawn.mock.calls[0]!
    expect(cmd).toBe("agy")
    expect(args).toEqual(["login", "--no-browser"])
    expect(opts!.cwd).toBe(workHome)
    expect(opts!.env!.HOME).toBe(workHome)
    expect(child.stdin.write).not.toHaveBeenCalled()
    expect(child.stdin.end).not.toHaveBeenCalled() // child stays alive for the matching complete
    expect(result.ok).toBe(true)
    expect(result.url).toBe("https://accounts.example.com/device")
    expect(mockedMkdirSync).not.toHaveBeenCalled()
  })

  it("profileLoginStart and complete reuse the same spawned child and invalidate auth cache", async () => {
    const workHome = "/tmp/ag-rpc-pair-home"
    const services = makeServices()
    const profile: ProfileInfo = { id: "pair-single", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
    services.profiles.list
      .mockResolvedValueOnce([profile]) // start
      .mockResolvedValueOnce([profile]) // complete
    services.auth.status
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" }) // start pre-check
      .mockResolvedValueOnce({ signedIn: true, message: "signed in", accountEmail: "new@example.com" }) // complete verify
    const child = makeChild("https://accounts.example.com/device\n", "", 0)
    mockedSpawn.mockReturnValue(child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const start = await call<{ ok: boolean; message: string; url?: string }>(handlers, "profileLoginStart", { profileID: "pair-single" })
    expect(mockedSpawn).toHaveBeenCalledTimes(1)
    const [cmd, args, opts] = mockedSpawn.mock.calls[0]!
    expect(cmd).toBe("agy")
    expect(args).toEqual(["login", "--no-browser"])
    expect(opts!.cwd).toBe(workHome)
    expect(opts!.env!.HOME).toBe(workHome)
    expect(child.stdin.write).not.toHaveBeenCalled()
    expect(child.stdin.end).not.toHaveBeenCalled()
    expect(start.ok).toBe(true)
    expect(start.url).toBe("https://accounts.example.com/device")

    const result = await call<{ ok: boolean; message: string; alreadySignedIn?: boolean; accountEmail?: string }>(handlers, "profileLoginComplete", { profileID: "pair-single", code: "AUTH-CODE" })
    expect(mockedSpawn).toHaveBeenCalledTimes(1) // no second spawn for complete
    expect(child.stdin.write).toHaveBeenCalledWith("AUTH-CODE\n")
    expect(child.stdin.write).toHaveBeenCalledBefore(child.stdin.end as unknown as Mock)
    expect(services.auth.invalidate).toHaveBeenCalledWith("pair-single")
    expect(services.quota.invalidate).toHaveBeenCalledWith("pair-single")
    expect(services.disposeProfileStack).toHaveBeenCalledWith("pair-single")
    expect(services.modelCatalog.invalidate).toHaveBeenCalledWith("pair-single")
    expect(services.auth.status).toHaveBeenNthCalledWith(2, "pair-single", { force: true })
    expect(result).toEqual({
      ok: true,
      message: "signed in to profile pair-single",
      alreadySignedIn: false,
      accountEmail: "new@example.com",
    })
  })

  it("profileLoginComplete keeps the sign-in result when disposing the old profile stack fails", async () => {
    const workHome = "/tmp/ag-rpc-dispose-fail-home"
    const services = makeServices()
    const profile: ProfileInfo = { id: "dispose-fail", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
    services.profiles.list.mockResolvedValueOnce([profile]).mockResolvedValueOnce([profile])
    services.auth.status.mockResolvedValueOnce({ signedIn: true, message: "signed in", accountEmail: "new@example.com" })
    services.disposeProfileStack.mockRejectedValueOnce(new Error("dispose failed"))
    mockedSpawn.mockReturnValue(makeChild("https://accounts.example.com/device\n", "", 0))
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const start = await call<{ ok: boolean }>(handlers, "profileLoginStart", { profileID: "dispose-fail", force: true })
    expect(start.ok).toBe(true)
    const result = await call<{ ok: boolean; message: string }>(handlers, "profileLoginComplete", { profileID: "dispose-fail", code: "AUTH-CODE" })
    expect(services.disposeProfileStack).toHaveBeenCalledWith("dispose-fail")
    expect(result.ok).toBe(true)
    expect(result.message).toBe("signed in to profile dispose-fail")
  })

  it("profileLoginComplete without a pending start returns 'login session expired; start again'", async () => {
    const workHome = "/tmp/ag-rpc-cold-home"
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([{ id: "cold-single", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }])
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const result = await call<{ ok: boolean; message: string; manualCommand: string }>(handlers, "profileLoginComplete", { profileID: "cold-single", code: "any-code" })
    expect(mockedSpawn).not.toHaveBeenCalled()
    expect(result.ok).toBe(false)
    expect(result.message).toBe("login session expired; start again")
    expect(result.manualCommand).toBe(`HOME="${workHome}" agy login --no-browser`)
  })

  it("an already-exited pending child returns the expired failure without spawning again", async () => {
    const workHome = "/tmp/ag-rpc-dead-home"
    const services = makeServices()
    const profile: ProfileInfo = { id: "dead-single", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
    services.profiles.list
      .mockResolvedValueOnce([profile]) // start
      .mockResolvedValueOnce([profile]) // complete
    services.auth.status.mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
    const child = makeDeadChild()
    mockedSpawn.mockReturnValue(child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const startPromise = call<{ ok: boolean; message: string; url?: string }>(handlers, "profileLoginStart", { profileID: "dead-single" })
    await Promise.resolve()
    await Promise.resolve()
    child.stdout.emit("data", Buffer.from("https://accounts.example.com/device\n"))
    const start = await startPromise
    expect(start.ok).toBe(true)
    expect(start.url).toBe("https://accounts.example.com/device")
    expect(mockedSpawn).toHaveBeenCalledTimes(1)

    const result = await call<{ ok: boolean; message: string }>(handlers, "profileLoginComplete", { profileID: "dead-single", code: "any-code" })
    expect(mockedSpawn).toHaveBeenCalledTimes(1) // no respawn for an expired child
    expect(result.ok).toBe(false)
    expect(result.message).toBe("login session expired; start again")
  })

  it("a timed-out pending child returns the expired failure without spawning again", async () => {
    vi.useFakeTimers()
    try {
      const workHome = "/tmp/ag-rpc-timeout-home"
      const services = makeServices()
      const profile: ProfileInfo = { id: "timeout-single", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
      services.profiles.list
        .mockResolvedValueOnce([profile]) // start
        .mockResolvedValueOnce([profile]) // complete
      services.auth.status.mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
      const child = makeSilentChild()
      mockedSpawn.mockReturnValue(child)
      const ctx = registerRpc(services)
      const handlers = await handlersOf(ctx)

      const startPromise = call<{ ok: boolean; message: string; url?: string }>(handlers, "profileLoginStart", { profileID: "timeout-single" })
      await Promise.resolve()
      await Promise.resolve()
      child.stdout.emit("data", Buffer.from("https://accounts.example.com/device\n"))
      const start = await startPromise
      expect(start.ok).toBe(true)
      expect(start.url).toBe("https://accounts.example.com/device")
      expect(mockedSpawn).toHaveBeenCalledTimes(1)

      const completePromise = call<{ ok: boolean; message: string }>(handlers, "profileLoginComplete", { profileID: "timeout-single", code: "any-code" })
      await Promise.resolve()
      vi.advanceTimersByTime(120_000)
      const result = await completePromise

      expect(mockedSpawn).toHaveBeenCalledTimes(1) // no respawn after the timeout
      expect(child.kill).toHaveBeenCalled()
      expect(result.ok).toBe(false)
      expect(result.message).toBe("login session expired; start again")
    } finally {
      vi.useRealTimers()
    }
  })

  it("profileLoginStart kills a child that hangs without emitting a URL and returns login failure", async () => {
    vi.useFakeTimers()
    try {
      const workHome = "/tmp/ag-rpc-start-timeout-home"
      const services = makeServices()
      const profile: ProfileInfo = { id: "start-timeout", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
      services.profiles.list.mockResolvedValueOnce([profile])
      services.auth.status.mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
      const child = makeSilentChild()
      mockedSpawn.mockReturnValue(child)
      const ctx = registerRpc(services)
      const handlers = await handlersOf(ctx)

      const startPromise = call<{ ok: boolean; message: string; manualCommand: string; url?: string }>(handlers, "profileLoginStart", { profileID: "start-timeout" })
      await Promise.resolve()
      await Promise.resolve()
      vi.advanceTimersByTime(30_000)
      const result = await startPromise

      expect(mockedSpawn).toHaveBeenCalledTimes(1)
      expect(child.kill).toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
      expect(result.ok).toBe(false)
      expect(result.message).toBe("login did not produce a sign-in URL for profile start-timeout")
      expect(result.manualCommand).toBe(`HOME="${workHome}" agy login --no-browser`)
      expect(result.url).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it("starting login twice kills and replaces the prior pending child", async () => {
    const workHome = "/tmp/ag-rpc-replace-home"
    const services = makeServices()
    const profile: ProfileInfo = { id: "replace-login", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
    services.profiles.list
      .mockResolvedValueOnce([profile]) // first start
      .mockResolvedValueOnce([profile]) // second start
    services.auth.status
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" }) // first start
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" }) // second start
    const child1 = makeChild("https://first.example.com\n", "", 0)
    const child2 = makeChild("https://second.example.com\n", "", 0)
    mockedSpawn.mockReturnValueOnce(child1).mockReturnValueOnce(child2)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const first = await call<{ ok: boolean; message: string; url?: string }>(handlers, "profileLoginStart", { profileID: "replace-login" })
    expect(first.ok).toBe(true)
    expect(first.url).toBe("https://first.example.com")

    const second = await call<{ ok: boolean; message: string; url?: string }>(handlers, "profileLoginStart", { profileID: "replace-login" })
    expect(second.ok).toBe(true)
    expect(second.url).toBe("https://second.example.com")
    expect(mockedSpawn).toHaveBeenCalledTimes(2)
    expect(child1.kill).toHaveBeenCalled()
  })

  it("profileLoginStart failure leaves the profile home intact", async () => {
    const workHome = "/tmp/ag-rpc-fail-home"
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([{ id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }])
    services.auth.status.mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
    mockedSpawn.mockImplementation(() => { throw new Error("spawn failed") })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; message: string; manualCommand: string }>(handlers, "profileLoginStart", { profileID: "work" })
    expect(result.ok).toBe(false)
    expect(result.manualCommand).toBe(`HOME="${workHome}" agy login --no-browser`)
    expect(mockedMkdirSync).not.toHaveBeenCalled()
  })

  it("profileLoginStart resolves immediately on async spawn error without stalling", async () => {
    vi.useFakeTimers()
    try {
      const workHome = "/tmp/ag-rpc-spawn-error-home"
      const services = makeServices()
      const profile: ProfileInfo = { id: "spawn-error", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
      services.profiles.list.mockResolvedValueOnce([profile])
      services.auth.status.mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
      const controlled = makeControlledChild()
      mockedSpawn.mockReturnValue(controlled.child)
      const ctx = registerRpc(services)
      const handlers = await handlersOf(ctx)

      const startPromise = call<{ ok: boolean; message: string; manualCommand: string; url?: string }>(handlers, "profileLoginStart", { profileID: "spawn-error" })
      await Promise.resolve()
      await Promise.resolve()
      controlled.emitError(Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }))
      const result = await startPromise

      expect(mockedSpawn).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
      expect(result.ok).toBe(false)
      expect(result.message).toBe("login did not produce a sign-in URL for profile spawn-error")
      expect(result.manualCommand).toBe(`HOME="${workHome}" agy login --no-browser`)
      expect(result.url).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it("profileLoginComplete failure leaves the profile home intact and omits raw stderr", async () => {
    const workHome = "/tmp/ag-rpc-complete-fail-home"
    const services = makeServices()
    const profile: ProfileInfo = { id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
    services.profiles.list
      .mockResolvedValueOnce([profile])
      .mockResolvedValueOnce([profile])
    services.auth.status
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" }) // start pre-check
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" }) // complete verify fails
    const controlled = makeControlledChild()
    mockedSpawn.mockReturnValue(controlled.child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const startPromise = call<{ ok: boolean; message: string; url?: string }>(handlers, "profileLoginStart", { profileID: "work" })
    await Promise.resolve()
    await Promise.resolve()
    controlled.emitStdout("https://accounts.example.com/device\n")
    const start = await startPromise
    expect(start.ok).toBe(true)

    const completePromise = call<{ ok: boolean; message: string; manualCommand: string }>(handlers, "profileLoginComplete", { profileID: "work", code: "bad" })
    await Promise.resolve()
    await Promise.resolve()
    controlled.emitStderr("code rejected secret-token\n")
    controlled.emitExit(1)
    const result = await completePromise

    expect(mockedSpawn).toHaveBeenCalledTimes(1)
    expect(result.ok).toBe(false)
    expect(result.message).toBe("login did not complete for profile work")
    expect(JSON.stringify(result)).not.toContain("secret-token")
    expect(JSON.stringify(result)).not.toContain("code rejected")
    expect(result.manualCommand).toBe(`HOME="${workHome}" agy login --no-browser`)
    expect(mockedMkdirSync).not.toHaveBeenCalled()
  })

  it("complete from a superseded start does not kill the replacement child", async () => {
    const workHome = "/tmp/ag-rpc-race-home"
    const services = makeServices()
    const profile: ProfileInfo = { id: "race-login", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }
    services.profiles.list
      .mockResolvedValueOnce([profile]) // start 1
      .mockResolvedValueOnce([profile]) // complete 1
      .mockResolvedValueOnce([profile]) // start 2
      .mockResolvedValueOnce([profile]) // complete 2
    services.auth.status
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" }) // start 1
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" }) // start 2
      .mockResolvedValueOnce({ signedIn: true, message: "signed in" })      // complete 2 verify (complete 1 exited 1)
    const first = makeControlledChild()
    const second = makeControlledChild()
    mockedSpawn.mockReturnValueOnce(first.child).mockReturnValueOnce(second.child)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const start1Promise = call<{ ok: boolean; url?: string }>(handlers, "profileLoginStart", { profileID: "race-login" })
    await Promise.resolve()
    await Promise.resolve()
    first.emitStdout("https://first.example.com\n")
    expect((await start1Promise).ok).toBe(true)

    const complete1Promise = call<{ ok: boolean; message: string }>(handlers, "profileLoginComplete", { profileID: "race-login", code: "OLD-CODE" })
    await Promise.resolve()
    await Promise.resolve()
    expect(first.child.stdin.write).toHaveBeenCalledWith("OLD-CODE\n")

    const start2Promise = call<{ ok: boolean; url?: string }>(handlers, "profileLoginStart", { profileID: "race-login" })
    await Promise.resolve()
    await Promise.resolve()
    first.emitExit(1)
    second.emitStdout("https://second.example.com\n")
    expect((await start2Promise).ok).toBe(true)
    expect(first.child.kill).toHaveBeenCalledTimes(1)

    const complete1 = await complete1Promise
    expect(complete1.ok).toBe(false)
    expect(second.child.kill).not.toHaveBeenCalled()

    const complete2Promise = call<{ ok: boolean; message: string }>(handlers, "profileLoginComplete", { profileID: "race-login", code: "NEW-CODE" })
    await Promise.resolve()
    await Promise.resolve()
    expect(second.child.stdin.write).toHaveBeenCalledWith("NEW-CODE\n")
    second.emitExit(0)
    const complete2 = await complete2Promise
    expect(complete2.ok).toBe(true)
  })

  it("profileLoginStart does not recreate a missing profile home", async () => {
    const workHome = "/tmp/ag-rpc-missing-home"
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([{ id: "work", home: workHome, builtin: false, ownership: "plugin", currentDefault: false }])
    mockedExistsSync.mockReturnValueOnce(false) // profile home does not exist
    services.auth.status.mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; message: string; manualCommand: string }>(handlers, "profileLoginStart", { profileID: "work" })
    expect(result.ok).toBe(false)
    expect(result.message).toBe("profile home missing or unreadable for profile work")
    expect(result.manualCommand).toBe(`HOME="${workHome}" agy login --no-browser`)
    expect(mockedSpawn).not.toHaveBeenCalled()
    expect(mockedMkdirSync).not.toHaveBeenCalled()
  })

  it("profileLoginStatus routes to auth.status with optional force and accountEmail", async () => {
    const services = makeServices()
    services.auth.status
      .mockResolvedValueOnce({ signedIn: false, message: "not signed in" })
      .mockResolvedValueOnce({ signedIn: true, message: "signed in", accountEmail: "me@example.com" })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    const cached = await call<{ signedIn: boolean; message: string; accountEmail?: string }>(handlers, "profileLoginStatus", { profileID: "work" })
    expect(services.auth.status).toHaveBeenNthCalledWith(1, "work")
    expect(cached).toEqual({ signedIn: false, message: "not signed in" })

    const forced = await call<{ signedIn: boolean; message: string; accountEmail?: string }>(handlers, "profileLoginStatus", { profileID: "work", force: true })
    expect(services.auth.status).toHaveBeenNthCalledWith(2, "work", { force: true })
    expect(forced).toEqual({ signedIn: true, message: "signed in", accountEmail: "me@example.com" })
  })

  it("quotaGet passes force through and returns only bucket summaries", async () => {
    const services = makeServices()
    services.quota.get.mockResolvedValueOnce({ ok: true, profileID: "work", quota: { buckets: [{ label: "5-hour", remainingPercent: 60 }] }, fetchedAt: 1000 })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; profileID: string; buckets: Array<{ label: string; remainingPercent?: number }>; fetchedAt: number }>(handlers, "quotaGet", { profileID: "work", force: true })
    expect(services.quota.get).toHaveBeenCalledWith("work", { force: true })
    expect(result).toEqual({ ok: true, profileID: "work", buckets: [{ label: "5-hour", remainingPercent: 60 }], fetchedAt: 1000 })
  })

  it("settingsList routes to settings.list", async () => {
    const services = makeServices()
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ settings: SettingView[]; diagnostics: ConfigDiagnostic[]; ignoredKeys: unknown[] }>(handlers, "settingsList", {})
    expect(services.settings.list).toHaveBeenCalled()
    expect(result.settings).toEqual([])
  })

  it("settingsSave confirmation-required passes through and writes nothing", async () => {
    const services = makeServices()
    services.settings.save.mockResolvedValueOnce({ ok: false, code: "confirmation-required", message: "confirm acp_auto_approve", keys: ["acp_auto_approve"] })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; code: string; message: string; keys?: string[] }>(handlers, "settingsSave", { updates: { acp_auto_approve: true }, confirmRisky: false })
    expect(services.settings.save).toHaveBeenCalledWith({ updates: { acp_auto_approve: true }, confirmRisky: false })
    expect(result).toEqual({ ok: false, code: "confirmation-required", message: "confirm acp_auto_approve", keys: ["acp_auto_approve"] })
  })

  it("settingsSave confirmed save routes through with no secret fields", async () => {
    const services = makeServices()
    services.settings.save.mockResolvedValueOnce({ ok: true, value: { path: "/x/antigravity.json", removedKeys: [], preservedUnknownKeys: ["foo"] }, config: DEFAULT_CONFIG })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean; value?: { path: string; removedKeys: string[]; preservedUnknownKeys: string[] } }>(handlers, "settingsSave", { updates: { acp_idle_ms: 1 }, confirmRisky: true })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected ok")
    expect(result.value!.preservedUnknownKeys).toEqual(["foo"])
    expect((result as Record<string, unknown>).token).toBeUndefined()
  })

  it("migrate routes to settings.migrate", async () => {
    const services = makeServices()
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<{ ok: boolean }>(handlers, "migrate", {})
    expect(services.settings.migrate).toHaveBeenCalled()
    expect(result.ok).toBe(true)
  })

  it("rpc outputs are json-strict with no explicitly-undefined keys", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValueOnce([
      { id: "default", home: "/home/default", builtin: true, ownership: "builtin", currentDefault: true },
    ])
    services.doctor.mockResolvedValueOnce({
      agy: { path: "agy", version: "1.6.1", reachable: true },
      acp: { available: true, capabilities: ["tools", "mcp"] },
      benches: [],
      config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
      deid: { integration: false, mode: "partial", active: false, vaultDetected: false, vaultReadable: false, hooks: [], diagnostics: [], strict: { denyRulesArmed: false, mediaListSource: "off", mediaExtensionCount: 0, inboundScan: "off" } },
      migrationBackups: [],
      legacyArtifacts: [],
      compaction: { configured: "85%", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
      toolParts: { mode: "narration", narration: "summary" },
      expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [] },
      staleSessionMappings: [],
      renameWarnings: [],
      incidents: [],
    })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    for (const [method, input] of [
      ["status", { sessionID: "ses_json_strict" }],
      ["profiles", {}],
      ["doctor", {}],
    ] as const) {
      const result = await call<unknown>(handlers, method, input)
      expectNoUndefined(result, method)
    }
  })

  it("doctor returns the report without secret fields", async () => {
    const services = makeServices()
    const report: DoctorReport = {
      agy: { path: "agy", reachable: false },
      acp: { available: false, capabilities: [] },
      activeProfile: undefined,
      benches: [],
      config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
      deid: { integration: false, mode: "partial", active: false, vaultDetected: false, vaultReadable: false, hooks: [], diagnostics: [], strict: { denyRulesArmed: false, mediaListSource: "off", mediaExtensionCount: 0, inboundScan: "off" } },
      migrationBackups: [],
      legacyArtifacts: [],
      legacyAccountsStatus: undefined,
      compaction: { configured: "85%", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
      toolParts: { mode: "narration", narration: "summary" },
      expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [] },
      staleSessionMappings: [],
      renameWarnings: [],
      incidents: [],
    }
    services.doctor.mockResolvedValueOnce(report)
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const result = await call<DoctorReport>(handlers, "doctor", {})
    expect(services.doctor).toHaveBeenCalled()
    expect(result).toEqual(report)
    expect("token" in result).toBe(false)
  })

  it("profileModels resolves explicit profileID, sessionID, and default profile in order", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValue([
      { id: "system", home: "/real/home", builtin: true, ownership: "builtin", currentDefault: false },
      { id: "work", home: "/tmp/work", builtin: false, ownership: "plugin", currentDefault: true },
    ])
    services.profiles.resolveForSession.mockResolvedValueOnce({
      id: "free-tier",
      home: "/tmp/free",
      builtin: false,
      ownership: "plugin",
      currentDefault: false,
    })
    services.modelCatalog.get.mockResolvedValue({
      ok: true,
      profileID: "free-tier",
      models: [
        { modelId: "gemini-helium-low", name: "Gemini Helium (Low)" },
        { modelId: "gemini-helium-high", name: "Gemini Helium (High)" },
      ],
      families: [{ modelId: "gemini-helium", name: "Gemini Helium", tiers: ["low", "high"] }],
      fetchedAt: 1234,
    })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)

    // 1. Explicit profileID wins over sessionID and default.
    const explicit = await call<{
      ok: boolean
      profileID: string
      available: boolean
      models: Array<{ modelId: string; name: string; tiers: string[] }>
      wireModelIds: string[]
      fetchedAt: number
    }>(handlers, "profileModels", { profileID: "explicit", sessionID: "sess-1", force: true })
    expect(services.modelCatalog.get).toHaveBeenNthCalledWith(1, "explicit", { force: true })
    expect(services.profiles.resolveForSession).not.toHaveBeenCalled()
    expect(explicit).toEqual({
      ok: true,
      profileID: "free-tier",
      available: true,
      models: [{ modelId: "gemini-helium", name: "Gemini Helium", tiers: ["low", "high"] }],
      wireModelIds: ["gemini-helium-low", "gemini-helium-high"],
      fetchedAt: 1234,
    })

    // 2. sessionID resolves via profiles.resolveForSession.
    await call(handlers, "profileModels", { sessionID: "sess-1" })
    expect(services.profiles.resolveForSession).toHaveBeenCalledWith("sess-1")
    expect(services.modelCatalog.get).toHaveBeenNthCalledWith(2, "free-tier", { force: false })

    // 3. Fallback to currentDefault profile (or builtin when none marked currentDefault).
    await call(handlers, "profileModels", {})
    expect(services.modelCatalog.get).toHaveBeenNthCalledWith(3, "work", { force: false })
  })

  it("profileModels returns available: false on catalog failure or missing modelCatalog service", async () => {
    const services = makeServices()
    services.profiles.list.mockResolvedValue([
      { id: "system", home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true },
    ])
    services.modelCatalog.get.mockResolvedValueOnce({
      ok: false,
      profileID: "free-tier",
      error: "agy models failed",
      fetchedAt: 999,
    })
    const ctx = registerRpc(services)
    const handlers = await handlersOf(ctx)
    const failed = await call<{
      ok: boolean
      profileID: string
      available: boolean
      models: unknown[]
      wireModelIds: string[]
      fetchedAt: number
      error?: string
    }>(handlers, "profileModels", { profileID: "free-tier" })
    expect(failed).toEqual({
      ok: false,
      profileID: "free-tier",
      available: false,
      models: [],
      wireModelIds: [],
      fetchedAt: 999,
      error: "agy models failed",
    })

    const minimalServices = {
      profiles: services.profiles,
      router: services.router,
      health: services.health,
      quota: services.quota,
      auth: services.auth,
      settings: services.settings,
      doctor: services.doctor,
    }
    const minimalCtx = registerRpc(minimalServices as ReturnType<typeof makeServices>)
    const minimalHandlers = await handlersOf(minimalCtx)
    const missing = await call<{
      ok: boolean
      profileID: string
      available: boolean
      models: unknown[]
      wireModelIds: string[]
      fetchedAt: number
      error?: string
    }>(minimalHandlers, "profileModels", {})
    expect(missing.ok).toBe(false)
    expect(missing.profileID).toBe("system")
    expect(missing.available).toBe(false)
    expect(missing.models).toEqual([])
    expect(missing.wireModelIds).toEqual([])
    expect(missing.error).toBe("model catalog service unavailable")
  })

  it("profileModels rejects empty profileID and sessionID", () => {
    const schema = AntigravityDashboardRpc.methods.profileModels.input
    expect(schema.safeParse({ profileID: "" }).success).toBe(false)
    expect(schema.safeParse({ sessionID: "" }).success).toBe(false)
    expect(schema.safeParse({ profileID: "free-tier", force: true }).success).toBe(true)
    expect(schema.safeParse({}).success).toBe(true)
  })
})

describe("session id schema guard (contract C-17)", () => {
  it("profileSelect rejects an empty session id and accepts a real one", () => {
    const schema = AntigravityDashboardRpc.methods.profileSelect.input
    expect(schema.safeParse({ sessionID: "", profileID: "work" }).success).toBe(false)
    expect(schema.safeParse({ sessionID: "sess-1", profileID: "work" }).success).toBe(true)
  })

  it("status rejects an empty session id, accepts a real one, force, and absence", () => {
    const schema = AntigravityDashboardRpc.methods.status.input
    expect(schema.safeParse({ sessionID: "" }).success).toBe(false)
    expect(schema.safeParse({ sessionID: "sess-1" }).success).toBe(true)
    expect(schema.safeParse({ force: true }).success).toBe(true)
    expect(schema.safeParse({ sessionID: "sess-1", force: false }).success).toBe(true)
    expect(schema.safeParse({}).success).toBe(true)
  })

  it("profileLoginStart and profileLoginStatus schemas accept optional force", () => {
    expect(AntigravityDashboardRpc.methods.profileLoginStart.input.safeParse({ profileID: "work", force: true }).success).toBe(true)
    expect(AntigravityDashboardRpc.methods.profileLoginStart.input.safeParse({ profileID: "work" }).success).toBe(true)
    expect(AntigravityDashboardRpc.methods.profileLoginStatus.input.safeParse({ profileID: "work", force: true }).success).toBe(true)
    expect(AntigravityDashboardRpc.methods.profileLoginStatus.input.safeParse({ profileID: "work" }).success).toBe(true)
  })

  it("profileSelect output schema supports unchanged, hadStoredSession, continuedConversation, and profile-benched", () => {
    const schema = AntigravityDashboardRpc.methods.profileSelect.output
    expect(
      schema.safeParse({ ok: true, previous: "system", unchanged: true, hadStoredSession: false }).success,
    ).toBe(true)
    expect(
      schema.safeParse({ ok: true, previous: "system", unchanged: false, hadStoredSession: true, continuedConversation: true }).success,
    ).toBe(true)
    expect(
      schema.safeParse({ ok: true, previous: "system", unchanged: false, hadStoredSession: true, continuedConversation: false }).success,
    ).toBe(true)
    expect(
      schema.safeParse({ ok: false, code: "profile-benched", message: "license required" }).success,
    ).toBe(true)
  })

  it("profileRename input and output schemas reject empty ids and validate result shape", () => {
    const input = AntigravityDashboardRpc.methods.profileRename.input
    expect(input.safeParse({ fromID: "", toID: "work" }).success).toBe(false)
    expect(input.safeParse({ fromID: "work", toID: "" }).success).toBe(false)
    expect(input.safeParse({ fromID: "pro-old", toID: "pro" }).success).toBe(true)

    const output = AntigravityDashboardRpc.methods.profileRename.output
    expect(
      output.safeParse({
        ok: true,
        profile: { id: "pro", home: "/tmp/uuid/home", builtin: false, ownership: "plugin", currentDefault: false },
        previousID: "pro-old",
        unchanged: false,
        updatedSessions: ["s1"],
      }).success,
    ).toBe(true)
  })
})
