// Purpose: TUI flow tests covering the six-area dashboard menu, profile and settings actions, quota/doctor/migrate flows, login stages, error boundaries, and contract C-14/C-17 behavior.
// Data & Logic Flow: vitest suites use a fake RPC client and injected host dialogs/toasts to assert panel actions dispatch the right RPC calls and surface alerts instead of throwing.
// Key Components: AntigravityTuiPlugin, showDashboard, showDoctor, showLogin, showMigrate, showProfiles, showQuota, showSettings, showStatus, rpcClient, uiHost, makeContext

/**
 * TUI flow tests (Task 14, Step 2).
 *
 * Fake RPC client and injected host dialogs/toasts. Covers the behaviour
 * contract: six-area menu, status with bench and appeal URL, profile
 * create/select/set-default/login/retry/delete including the replay-required
 * refusal (selection unchanged), the second delete confirmation for
 * plugin-owned homes, delete blocked on live runtime/turn, risky settings
 * save with confirmation, cancel writes nothing, restart-pending display,
 * quota force:false open / force:true refresh and the advisory switch that
 * never selects automatically, doctor diagnostics, migrate confirmation and
 * report, the login flow: URL, pasted code, status poll, manual command
 * fallback without printing raw identity, the session-id resolution from the
 * router route (contract C-17), and the login RPC error boundaries (C-14).
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest"

type MockQuotaKeyHandler = (key: {
  name: string
  ctrl?: boolean
  meta?: boolean
  option?: boolean
  super?: boolean
  preventDefault: () => void
  stopPropagation: () => void
}) => void

const mockQuotaKeyHandlers: MockQuotaKeyHandler[] = []

vi.mock("@opentui/solid", () => ({
  useKeyboard: (handler: MockQuotaKeyHandler) => {
    mockQuotaKeyHandlers.push(handler)
  },
}))

vi.mock("@opentui/solid/jsx-dev-runtime", () => ({
  jsxDEV: (type: string, props: Record<string, unknown>) => ({ type, props }),
  Fragment: (props: { children?: unknown }) => props.children,
}))

import type { AntigravityDashboardRpc } from "./plugin/dashboard-rpc"
import type { RpcClient } from "@opencode/client"
import type { DashboardContext } from "./tui/panels"
import type { Plugin } from "@opencode/plugin/tui"
import type { KeymapLayer, SlotClaim } from "@opencode/plugin/tui/context"
import { createRoot } from "solid-js"
import {
  AntigravityTuiPlugin,
  BADGE_EMAIL_MIN_WIDTH,
  BADGE_QUOTA_MIN_WIDTH,
  DEFAULT_FOOTER_DISPLAY_PREFS,
  FOOTER_QUOTA_TTL_MS,
  formatAuthEntryStatus,
  formatFooterQuota,
  formatProfileBadge,
  QUOTA_ERROR_PERCENT,
  QUOTA_WARN_PERCENT,
  resolveBadgeColor,
  selectFooterQuotaGroup,
  shouldRenderBadgeSlot,
} from "./tui"
import { renderProfileBadge } from "./tui/view"
import {
  showDashboard,
  showDoctor,
  showLogin,
  showMigrate,
  showProfiles,
  showQuickProfilePicker,
  showQuota,
  showSettings,
  showStatus,
} from "./tui/panels"

const now = 1_700_000_000_000

type RenderedNode = { type?: string; props?: { children?: unknown } }

/** Flattens text children from the mocked OpenTUI JSX element tree. */
function renderedText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(renderedText).join("")
  if (node !== null && typeof node === "object") {
    const props = (node as RenderedNode).props
    return renderedText(props?.children)
  }
  return ""
}

function fullDoctorReport(): unknown {
  return {
    agy: { path: "agy", reachable: false, error: "agy binary not found" },
    acp: { available: false, capabilities: [], error: "no ACP capability detected" },
    activeProfile: undefined,
    benches: [],
    config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
    migrationBackups: [],
    legacyArtifacts: [],
    compaction: { configured: "85%", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
    toolParts: { mode: "narration", narration: "summary" },
    expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [] },
    staleSessionMappings: [],
    renameWarnings: [],
    incidents: [],
  }
}

function profile(id: string, overrides: { home?: string; builtin?: boolean; ownership?: "builtin" | "plugin" | "user"; currentDefault?: boolean } = {}): unknown {
  return {
    id,
    home: overrides.home ?? (id === "default" ? "/real/home" : `/tmp/${id}-home`),
    builtin: overrides.builtin ?? id === "default",
    ownership: overrides.ownership ?? (id === "default" ? "builtin" : "plugin"),
    currentDefault: overrides.currentDefault ?? id === "default",
  }
}

function rpcClient(overrides: Partial<RpcClient<typeof AntigravityDashboardRpc>> = {}): RpcClient<typeof AntigravityDashboardRpc> {
  const base = {
    status: vi.fn(),
    profiles: vi.fn(),
    profileCreate: vi.fn(),
    profileSelect: vi.fn(),
    profileSetDefault: vi.fn(),
    profileDelete: vi.fn(),
    profileRename: vi.fn(),
    profileRetryAfterReview: vi.fn(),
    profileLoginStart: vi.fn(),
    profileLoginComplete: vi.fn(),
    profileLoginStatus: vi.fn(),
    profileModels: vi.fn(),
    quotaGet: vi.fn(),
    settingsList: vi.fn(),
    settingsSave: vi.fn(),
    migrate: vi.fn(),
    doctor: vi.fn(),
  }
  return { ...base, ...overrides } as unknown as RpcClient<typeof AntigravityDashboardRpc>
}

function makeTheme(): Plugin.Context["theme"] {
  return {
    text: {
      base: "theme-text-base",
      muted: "theme-text-muted",
      feedback: {
        success: { base: "theme-success" },
        warning: { base: "theme-warning" },
        error: { base: "theme-error" },
      },
    },
  } as unknown as Plugin.Context["theme"]
}

interface MockUi {
  dialog: {
    show: Mock
    set: Mock
    clear: Mock
    select: Mock
    alert: Mock
    confirm: Mock
    prompt: Mock
  }
  toast: { show: Mock }
  router: { current: Mock<() => { type: "home" } | { type: "session"; sessionID: string }> }
  model: {
    current: Mock<() => { providerID: string; modelID: string; variant?: string } | undefined>
    set?: Mock<(model: { providerID: string; modelID: string; variant?: string }, options?: { recent?: boolean }) => boolean>
  }
  slot: Mock<(claim: SlotClaim) => () => void>
}

function uiHost(overrides: { withModelSet?: boolean } = {}): MockUi {
  return {
    dialog: {
      show: vi.fn((_render: () => unknown, onClose?: () => void) => { onClose?.() }),
      set: vi.fn(),
      clear: vi.fn(),
      select: vi.fn(),
      alert: vi.fn(),
      confirm: vi.fn(),
      prompt: vi.fn(),
    },
    toast: { show: vi.fn() },
    router: { current: vi.fn((): { type: "home" } | { type: "session"; sessionID: string } => ({ type: "home" })) },
    model: {
      current: vi.fn((): { providerID: string; modelID: string; variant?: string } | undefined => ({ providerID: "antigravity-acp", modelID: "gemini-helium" })),
      ...(overrides.withModelSet === true ? { set: vi.fn(() => true) } : {}),
    },
    slot: vi.fn((_claim: SlotClaim) => () => {}),
  }
}

/** Returns the options object of the n-th mock call (first call by default). */
function optionsOf<T = Record<string, unknown>>(mock: Mock, index = 0): T {
  const call = mock.mock.calls.at(index)
  return (call?.[0] ?? {}) as T
}

/** Returns the options object of the first mock call matching the predicate. */
function findCall<T = Record<string, unknown>>(mock: Mock, predicate: (options: T) => boolean): T | undefined {
  return mock.mock.calls
    .map((call) => call?.[0])
    .filter((options): options is T => options !== undefined)
    .find(predicate)
}

function makeContext(overrides: {
  rpc?: Partial<RpcClient<typeof AntigravityDashboardRpc>>
  currentSessionID?: string
  now?: () => number
  model?: { providerID: string; modelID: string; variant?: string } | undefined
  withModelSet?: boolean
} = {}): { ctx: DashboardContext; ui: MockUi; rpc: RpcClient<typeof AntigravityDashboardRpc> } {
  const rpc = rpcClient(overrides.rpc)
  const ui = uiHost({ withModelSet: overrides.withModelSet })
  if ("model" in overrides) ui.model.current.mockReturnValue(overrides.model)
  const context = {
    rpc,
    ui: ui as unknown as DashboardContext["ui"],
    location: { directory: "/tmp/antigravity-test" },
    currentSessionID: overrides.currentSessionID ?? "sess-1",
    now: overrides.now,
  } as unknown as DashboardContext
  return { ctx: context, ui, rpc }
}

interface MockProviderUiRegistration {
  providerID: string
  auth?: {
    id: string
    name: string
    category?: string
    searchText?: string
    status: () => { connected: boolean; summary?: string; attention?: "warning" | "error" }
    run: () => void | Promise<void>
  }
  modelPickerAction?: {
    title: string
    bind?: string
    run: (input: { providerID: string; modelID: string }) => void | Promise<void>
  }
  filterModel?: (input: {
    providerID: string
    modelID: string
    sessionID?: string
  }) => boolean
  onSessionCreated?: (input: {
    sessionID: string
    model: { providerID: string; modelID: string }
  }) => void | Promise<void>
}

function host(overrides: {
  rpc?: Partial<RpcClient<typeof AntigravityDashboardRpc>>
  route?: { type: "home" } | { type: "session"; sessionID: string }
  model?: { providerID: string; modelID: string; variant?: string } | undefined
  width?: number
  withProviderUi?: boolean
  withModelSet?: boolean
  initialPendingProfileID?: string
} = {}) {
  const rpc = rpcClient(overrides.rpc)
  const ui = uiHost({ withModelSet: overrides.withModelSet })
  if (overrides.route !== undefined) ui.router.current.mockReturnValue(overrides.route)
  if ("model" in overrides) ui.model.current.mockReturnValue(overrides.model)
  const pendingState: { pendingProfileID?: string } = overrides.initialPendingProfileID !== undefined
    ? { pendingProfileID: overrides.initialPendingProfileID }
    : {}
  const eventHandlers = new Map<string, Array<(event: unknown) => void>>()
  let resizeHandler: ((width: number, height: number) => void) | undefined
  const renderer = {
    width: overrides.width ?? 120,
    height: 40,
    on: vi.fn((event: string, handler: (width: number, height: number) => void) => {
      if (event === "resize") resizeHandler = handler
    }),
  }
  let registration: MockProviderUiRegistration | undefined
  const providerUi = {
    register: vi.fn((entry: MockProviderUiRegistration) => {
      registration = entry
      return () => { registration = undefined }
    }),
  }
  let layer: KeymapLayer | undefined
  const ctxBase = {
    client: { rpc: () => rpc } as unknown as Plugin.Context["client"],
    location: { directory: "/tmp/menu-test" },
    theme: makeTheme(),
    renderer: renderer as unknown as Plugin.Context["renderer"],
    storage: {
      memory: vi.fn(() => [
        pendingState,
        (mutate: (draft: { pendingProfileID?: string }) => void) => { mutate(pendingState) },
      ]),
      store: vi.fn(),
    } as unknown as Plugin.Context["storage"],
    data: {
      on: vi.fn((type: string, handler: (event: unknown) => void) => {
        const list = eventHandlers.get(type) ?? []
        list.push(handler)
        eventHandlers.set(type, list)
        return () => {
          eventHandlers.set(type, (eventHandlers.get(type) ?? []).filter((h) => h !== handler))
        }
      }),
    } as unknown as Plugin.Context["data"],
    ui: ui as unknown as Plugin.Context["ui"],
    keymap: { layer: (factory: () => KeymapLayer) => { layer = factory() } },
  }
  const ctx = (
    overrides.withProviderUi
      ? { ...ctxBase, experimental: { providerUi } }
      : ctxBase
  ) as unknown as Plugin.Context
  void AntigravityTuiPlugin.setup(ctx)
  const commands = layer?.commands ?? []
  const command = commands[0]
  if (!command) throw new Error("Command was not registered")
  return {
    command,
    commands,
    rpc,
    ui,
    pendingState,
    providerUi,
    getRegistration: () => registration,
    emit: (type: string, event: unknown) => {
      for (const handler of eventHandlers.get(type) ?? []) handler(event)
    },
    resize: (width: number, height = 40) => {
      renderer.width = width
      renderer.height = height
      resizeHandler?.(width, height)
    },
  }
}

describe("Antigravity TUI dashboard", () => {
  beforeEach(() => { vi.clearAllMocks() })

  it("registers the AntigravityTuiPlugin with id opencode-antigravity-acp", () => {
    expect(AntigravityTuiPlugin.id).toBe("opencode-antigravity-acp")
  })

  it("registers /antigravity with alias /ag and /ag-profile with alias /antigravity-profile", async () => {
    const { commands } = host({
      rpc: { status: vi.fn().mockResolvedValue({ defaultProfile: profile("default"), login: { signedIn: true, message: "ok" } }) },
    })
    const dashboard = commands.find((c) => c.id === "antigravity.dashboard")
    const switcher = commands.find((c) => c.id === "antigravity.profile.switch")
    expect(dashboard?.slash).toEqual({ name: "antigravity", aliases: ["ag"] })
    expect(switcher?.slash).toEqual({ name: "ag-profile", aliases: ["antigravity-profile"] })
    expect(switcher?.title).toBe("Switch Antigravity profile")
    expect(switcher?.group).toBe("Antigravity")
    expect(switcher?.palette).toBe(true)
  })

  it("opens the six-area menu in exact order with a Close footer action and dispatches to Doctor", async () => {
    const { command, rpc, ui } = host({
      rpc: {
        status: vi.fn().mockResolvedValue({ defaultProfile: profile("default"), login: { signedIn: true, message: "ok" } }),
        doctor: vi.fn().mockResolvedValueOnce(fullDoctorReport()),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("doctor").mockResolvedValueOnce(undefined)
    await command.run!()

    expect(ui.dialog.select).toHaveBeenCalledTimes(2)
    const selectCall = optionsOf<{
      title: string
      options: { title: string; value: string }[]
      actions?: Array<{ bind: string; title: string; selection?: string; onTrigger: () => void }>
    }>(ui.dialog.select)
    expect(selectCall.title).toContain("Antigravity")
    expect(selectCall.options.map((option) => option.title)).toEqual([
      "Status", "Profiles", "Quota", "Settings", "Doctor", "Migrate",
    ])
    expect(selectCall.options.map((option) => option.value)).toEqual([
      "status", "profiles", "quota", "settings", "doctor", "migrate",
    ])
    expect(selectCall.actions?.map((a) => ({ bind: a.bind, title: a.title, selection: a.selection }))).toEqual([
      { bind: "escape", title: "Close", selection: "none" },
    ])
    // 1 initial badge refresh + 2 menu status fetches
    expect(rpc.status).toHaveBeenCalledTimes(3)
    expect(rpc.doctor).toHaveBeenCalledTimes(1)
  })

  it("exits when the main menu is cancelled (Esc) without dispatching an area", async () => {
    const { command, rpc, ui } = host({
      rpc: { status: vi.fn().mockResolvedValue({ defaultProfile: profile("default"), login: { signedIn: true, message: "ok" } }) },
    })
    ui.dialog.select.mockResolvedValueOnce(undefined)
    await command.run!()
    // 1 initial badge refresh + 1 menu status fetch
    expect(rpc.status).toHaveBeenCalledTimes(2)
    expect(rpc.doctor).not.toHaveBeenCalled()
  })

  it("showDashboard lists the six areas with a Close action and dispatches to the chosen area", async () => {
    const { ctx, ui } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValue({ defaultProfile: profile("default"), login: { signedIn: true, message: "ok" } }),
        doctor: vi.fn().mockResolvedValueOnce(fullDoctorReport()),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("doctor")

    await showDashboard(ctx)

    const selectCall = optionsOf<{
      title: string
      options: { title: string; value: string }[]
      actions?: Array<{ bind: string; title: string; selection?: string }>
    }>(ui.dialog.select)
    expect(selectCall.options.map((option) => option.title)).toEqual([
      "Status", "Profiles", "Quota", "Settings", "Doctor", "Migrate",
    ])
    expect(selectCall.options.map((option) => option.value)).toEqual([
      "status", "profiles", "quota", "settings", "doctor", "migrate",
    ])
    expect(selectCall.actions?.map((a) => ({ bind: a.bind, title: a.title, selection: a.selection }))).toEqual([
      { bind: "escape", title: "Close", selection: "none" },
    ])
    expect(ctx.rpc.doctor).toHaveBeenCalledTimes(1)
  })

  it("loops back to the menu after an area completes and exits on Close", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn()
          .mockResolvedValueOnce({ defaultProfile: profile("default"), login: { signedIn: true, message: "ok" } })
          .mockResolvedValueOnce({
            activeProfile: profile("work", { ownership: "plugin" }),
            defaultProfile: profile("default"),
            login: { signedIn: false, message: "not signed in" },
          }),
        doctor: vi.fn().mockResolvedValueOnce(fullDoctorReport()),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("doctor").mockResolvedValueOnce(undefined)

    await showDashboard(ctx)

    expect(rpc.status).toHaveBeenCalledTimes(2)
    expect(rpc.doctor).toHaveBeenCalledTimes(1)
    expect(ui.dialog.select).toHaveBeenCalledTimes(2)
    const firstMenu = optionsOf<{ options: { value: string; description: string }[] }>(ui.dialog.select, 0)
    const secondMenu = optionsOf<{ options: { value: string; description: string }[] }>(ui.dialog.select, 1)
    const firstStatus = firstMenu.options.find((option) => option.value === "status")?.description
    const secondStatus = secondMenu.options.find((option) => option.value === "status")?.description
    expect(firstStatus).toContain("session: default")
    expect(firstStatus).toContain("login: signed in")
    expect(secondStatus).toContain("session: work")
    expect(secondStatus).toContain("login: not signed in")
  })

  it("shows live state in the Status option description", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          activeProfile: profile("work", { ownership: "plugin" }),
          defaultProfile: profile("default"),
          login: { signedIn: true, message: "signed in" },
          bench: { kind: "verification_required", message: "waiting for identity verification" },
        }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce(undefined)

    await showDashboard(ctx)

    const selectCall = optionsOf<{ title: string; options: { title: string; value: string; description: string }[] }>(ui.dialog.select)
    const statusOption = selectCall.options.find((option) => option.value === "status")
    expect(statusOption).toBeDefined()
    expect(statusOption!.description).toContain("work")
    expect(statusOption!.description).toContain("default")
    expect(statusOption!.description).toContain("signed in")
    expect(statusOption!.description).toContain("verification_required")
  })

  it("falls back to the default profile in the description when no session profile is bound", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          defaultProfile: profile("default"),
          login: { signedIn: false, message: "not signed in" },
        }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce(undefined)

    await showDashboard(ctx)

    const selectCall = optionsOf<{ title: string; options: { title: string; value: string; description: string }[] }>(ui.dialog.select)
    const statusOption = selectCall.options.find((option) => option.value === "status")
    expect(statusOption).toBeDefined()
    expect(statusOption!.description).toContain("default")
    expect(statusOption!.description).toContain("not signed in")
    expect(statusOption!.description).not.toContain("bench")
  })

  it("alerts Fetch dashboard state failed and keeps the menu alive when status fails", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { status: vi.fn().mockRejectedValueOnce(new Error("rpc down")) },
    })
    ui.dialog.select.mockResolvedValueOnce(undefined)

    await showDashboard(ctx)

    const alert = findCall(ui.dialog.alert, (o) => (o as { title?: string }).title === "Fetch dashboard state failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("rpc down")
    // The rendered Status description is explicitly unavailable, not a misleading
    // "not signed in" value.
    const selectCall = optionsOf<{ title: string; options: { title: string; value: string; description: string }[] }>(ui.dialog.select)
    const statusOption = selectCall.options.find((option) => option.value === "status")
    expect(statusOption).toBeDefined()
    expect(statusOption!.description).toBe("state unavailable")
    // The menu stayed open: a select was still offered after the alert.
    expect(ui.dialog.select).toHaveBeenCalledTimes(1)
    // No area was dispatched.
    expect(rpc.doctor).not.toHaveBeenCalled()
  })

  it("returns to the menu and re-renders after an area is cancelled (Esc inside an area)", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn()
          .mockResolvedValueOnce({ defaultProfile: profile("default"), login: { signedIn: true, message: "ok" } })
          .mockResolvedValueOnce({
            activeProfile: profile("work", { ownership: "plugin" }),
            defaultProfile: profile("default"),
            login: { signedIn: false, message: "not signed in" },
          }),
        settingsList: vi.fn().mockResolvedValueOnce({
          settings: [{ key: "acp_idle_ms", effective: 600000, defaultValue: 600000, provenance: "user", validation: "valid", channel: "spawn-env", applies: "turn", editable: true, risk: "normal", restartPending: false, description: "Idle timeout" }],
          diagnostics: [],
          ignoredKeys: [],
        }),
      },
    })
    // Enter Settings, cancel (Esc) inside the area, then Close to exit the menu.
    ui.dialog.select
      .mockResolvedValueOnce("settings")
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)

    await showDashboard(ctx)

    // Live state is refetched before each render: once initially, once after the area returns.
    expect(rpc.status).toHaveBeenCalledTimes(2)
    // The menu re-rendered after the area was cancelled: three selects total.
    expect(ui.dialog.select).toHaveBeenCalledTimes(3)
    const firstMenu = optionsOf<{ options: { value: string; description: string }[] }>(ui.dialog.select, 0)
    const secondMenu = optionsOf<{ options: { value: string; description: string }[] }>(ui.dialog.select, 2)
    const firstStatus = firstMenu.options.find((option) => option.value === "status")?.description
    const secondStatus = secondMenu.options.find((option) => option.value === "status")?.description
    expect(firstStatus).toContain("session: default")
    expect(firstStatus).toContain("login: signed in")
    expect(secondStatus).toContain("session: work")
    expect(secondStatus).toContain("login: not signed in")
    // No settings were saved and no area completed.
    expect(rpc.settingsSave).not.toHaveBeenCalled()
  })

  it("exits on Close without dispatching an area", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { status: vi.fn().mockResolvedValue({ defaultProfile: profile("default"), login: { signedIn: true, message: "ok" } }) },
    })
    ui.dialog.select.mockImplementationOnce(async (opts: { actions?: Array<{ title: string; onTrigger: () => void }> }) => {
      opts.actions?.find((action) => action.title === "Close")?.onTrigger()
      return undefined
    })

    await showDashboard(ctx)

    expect(ui.dialog.select).toHaveBeenCalledTimes(1)
    expect(ui.dialog.clear).toHaveBeenCalledTimes(1)
    expect(rpc.doctor).not.toHaveBeenCalled()
  })
})

describe("session resolution from the router route (contract C-17)", () => {
  it("passes the router session id into panel RPCs on a session route", async () => {
    const { command, rpc, ui } = host({
      route: { type: "session", sessionID: "sess-9" },
      rpc: { status: vi.fn().mockResolvedValue({ defaultProfile: profile("default"), login: { signedIn: true, message: "ok" } }) },
    })
    ui.dialog.select.mockResolvedValueOnce("status").mockResolvedValueOnce("back").mockResolvedValueOnce(undefined)
    await command.run!()
    const call = (rpc.status as Mock).mock.calls[0]?.[0] as { sessionID?: string } | undefined
    expect(call?.sessionID).toBe("sess-9")
  })

  it("passes an undefined session id outside a session route", async () => {
    const { command, rpc, ui } = host({
      rpc: { status: vi.fn().mockResolvedValue({ defaultProfile: profile("default"), login: { signedIn: true, message: "ok" } }) },
    })
    ui.dialog.select.mockResolvedValueOnce("status").mockResolvedValueOnce("back").mockResolvedValueOnce(undefined)
    await command.run!()
    const call = (rpc.status as Mock).mock.calls[0]?.[0] as { sessionID?: string } | undefined
    expect(call?.sessionID).toBeUndefined()
  })
})

describe("panel top-level RPC failures surface alertFailure instead of throwing", () => {
  it("status", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { status: vi.fn().mockRejectedValueOnce(new Error("status down")) },
    })
    await showStatus(ctx)
    const alert = findCall(ui.dialog.alert, (o) => (o as { title?: string }).title === "Status failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("status down")
  })

  it("profiles", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { profiles: vi.fn().mockRejectedValueOnce(new Error("profiles down")) },
    })
    await showProfiles(ctx)
    const alert = findCall(ui.dialog.alert, (o) => (o as { title?: string }).title === "Profiles failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("profiles down")
  })

  it("quotaGet", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValueOnce({ activeProfile: undefined, defaultProfile: profile("default") }),
        quotaGet: vi.fn().mockRejectedValueOnce(new Error("quota down")),
      },
    })
    await showQuota(ctx)
    const alert = findCall(ui.dialog.alert, (o) => (o as { title?: string }).title === "Quota failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("quota down")
  })

  it("settingsList", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { settingsList: vi.fn().mockRejectedValueOnce(new Error("settings down")) },
    })
    await showSettings(ctx)
    const alert = findCall(ui.dialog.alert, (o) => (o as { title?: string }).title === "Settings failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("settings down")
  })

  it("doctor", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { doctor: vi.fn().mockRejectedValueOnce(new Error("doctor down")) },
    })
    await showDoctor(ctx)
    const alert = findCall(ui.dialog.alert, (o) => (o as { title?: string }).title === "Doctor failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("doctor down")
  })

  it("migrate", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: { migrate: vi.fn().mockRejectedValueOnce(new Error("migrate down")) },
    })
    ui.dialog.confirm.mockResolvedValueOnce(true)
    await showMigrate(ctx)
    const alert = findCall(ui.dialog.alert, (o) => (o as { title?: string }).title === "Migrate failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("migrate down")
  })
})

describe("showStatus", () => {
  it("shows session profile, global default, login, and bench state with appeal URL", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValue({
          activeProfile: profile("work", { ownership: "plugin" }),
          defaultProfile: profile("default"),
          login: { signedIn: true, message: "signed in" },
          bench: { kind: "verification_required", message: "waiting for identity verification", appealUrl: "https://example.com/appeal" },
        }),
        profileRetryAfterReview: vi.fn().mockResolvedValue({ ok: true }),
      },
    })
    let message = ""
    ui.dialog.show
      .mockImplementationOnce((render: () => unknown) => {
        mockQuotaKeyHandlers.length = 0
        message = renderedText(render())
        mockQuotaKeyHandlers[0]!({ name: "x", preventDefault: vi.fn(), stopPropagation: vi.fn() })
      })
      .mockImplementationOnce((render: () => unknown, onClose?: () => void) => {
        render()
        onClose?.()
      })
    ui.dialog.confirm.mockResolvedValueOnce(true)

    await showStatus(ctx)

    expect(rpc.status).toHaveBeenCalledWith({ sessionID: "sess-1" })
    expect(ui.dialog.select).not.toHaveBeenCalled()
    expect(message).toContain("work")
    expect(message).toContain("plugin")
    expect(message).not.toContain("/tmp/work-home")
    expect(message).toContain("default")
    expect(message).toContain("builtin")
    expect(message).not.toContain("/real/home")
    expect(message).toContain("signed in")
    expect(message).toContain("verification_required")
    expect(message).toContain("waiting for identity verification")
    expect(message).toContain("https://example.com/appeal")
    expect(rpc.profileRetryAfterReview).toHaveBeenCalledWith({ profileID: "work" })
    expect(optionsOf<{ variant?: string }>(ui.toast.show).variant).toBe("success")
  })

  it("clears the bench only via the explicit retry action", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValue({
          activeProfile: profile("work"),
          defaultProfile: profile("default"),
          login: { signedIn: false, message: "not signed in" },
          bench: { kind: "tos_disabled", message: "TOS disabled", appealUrl: "https://example.com/tos" },
        }),
        profileRetryAfterReview: vi.fn().mockResolvedValue({ ok: true }),
      },
    })
    ui.dialog.show
      .mockImplementationOnce((render: () => unknown) => {
        mockQuotaKeyHandlers.length = 0
        render()
        mockQuotaKeyHandlers[0]!({ name: "x", preventDefault: vi.fn(), stopPropagation: vi.fn() })
      })
      .mockImplementationOnce((render: () => unknown, onClose?: () => void) => {
        render()
        onClose?.()
      })
    ui.dialog.confirm.mockResolvedValueOnce(false)

    await showStatus(ctx)

    expect(rpc.profileRetryAfterReview).not.toHaveBeenCalled()
  })

  it("shows runtime state and no bench action for the default profile", async () => {
    const { ctx, ui } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          defaultProfile: profile("default"),
          login: { signedIn: false, message: "not signed in" },
        }),
      },
    })
    let message = ""
    ui.dialog.show.mockImplementationOnce((render: () => unknown, onClose?: () => void) => {
      message = renderedText(render())
      onClose?.()
    })

    await showStatus(ctx)

    expect(message).toContain("Runtime")
    expect(message).toContain("ACP")
    expect(message).not.toContain("Bench")
    expect(message).not.toContain("x retry after review")
    expect(ui.dialog.confirm).not.toHaveBeenCalled()
  })
})

describe("showProfiles", () => {
  it("lists profiles and selects one for the current session", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("work"), profile("default")] }),
        profileSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "default" }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("select").mockResolvedValueOnce(undefined)

    await showProfiles(ctx)

    expect(rpc.profiles).toHaveBeenCalledWith({})
    expect(rpc.profileSelect).toHaveBeenCalledWith({ sessionID: "sess-1", profileID: "work" })
    const toast = ui.toast.show.mock.calls.some((call: unknown[]) => {
      const opts = call[0] as { message?: string; variant?: string } | undefined
      return (opts?.message?.includes("work") ?? false) && opts?.variant === "success"
    })
    expect(toast).toBe(true)
  })

  it("displays a replay-required refusal and leaves the selection unchanged", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("work"), profile("default")] }),
        profileSelect: vi.fn().mockResolvedValueOnce({
          ok: false,
          code: "replay-required",
          message: 'session "sess-1" has stored history on profile "default"; switching profiles requires context replay, which is not supported',
        }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("select").mockResolvedValueOnce(undefined)

    await showProfiles(ctx)

    expect(rpc.profileSelect).toHaveBeenCalledTimes(1)
    expect(rpc.profileSelect).toHaveBeenCalledWith({ sessionID: "sess-1", profileID: "work" })
    const alert = findCall(ui.dialog.alert, (options) => (options as { message?: string }).message?.includes("replay-required") ?? false)
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("context replay")
  })

  it("shows an info toast when re-selecting the already active profile", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("work"), profile("default")] }),
        profileSelect: vi.fn().mockResolvedValueOnce({
          ok: true,
          previous: "work",
          unchanged: true,
          hadStoredSession: false,
        }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("select").mockResolvedValueOnce(undefined)

    await showProfiles(ctx)

    const toast = findCall(ui.toast.show, (options) => {
      const opts = options as { message?: string; variant?: string }
      return (opts.message?.includes("already uses profile work") ?? false) && opts.variant === "info"
    })
    expect(toast).toBeDefined()
  })

  it("explains fresh agy session replay when switching a session with stored history", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("work"), profile("default")] }),
        profileSelect: vi.fn().mockResolvedValueOnce({
          ok: true,
          previous: "default",
          unchanged: false,
          hadStoredSession: true,
        }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("select").mockResolvedValueOnce(undefined)

    await showProfiles(ctx)

    const toast = findCall(ui.toast.show, (options) => {
      const opts = options as { message?: string; variant?: string }
      return (
        (opts.message?.includes("fresh agy session") ?? false) &&
        (opts.message?.includes("replays the OpenCode transcript") ?? false) &&
        opts.variant === "info"
      )
    })
    expect(toast).toBeDefined()
  })

  it("shows shared-session continuity toast when continuedConversation is true", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValue({
          profiles: [
            profile("work"),
            profile("system", { home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true }),
          ],
        }),
        profileSelect: vi.fn().mockResolvedValueOnce({
          ok: true,
          previous: "system",
          unchanged: false,
          hadStoredSession: true,
          continuedConversation: true,
        }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("select").mockResolvedValueOnce(undefined)

    await showProfiles(ctx)

    const toast = findCall(ui.toast.show, (options) => {
      const opts = options as { message?: string; variant?: string }
      return (
        opts.message === "Session now uses profile work. Conversation continues on the shared agy session (prompt cache starts fresh on the new account)." &&
        opts.variant === "info"
      )
    })
    expect(toast).toBeDefined()
  })

  it("renders built-in profile labels with (built-in) instead of (builtin) in showProfiles and quick picker", async () => {
    const { ctx, ui } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValue({
          activeProfile: profile("system", { home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true }),
          defaultProfile: profile("system", { home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true }),
          login: { signedIn: true, message: "ok" },
        }),
        profiles: vi.fn().mockResolvedValue({
          profiles: [
            profile("system", { home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true }),
            profile("work", { currentDefault: false }),
          ],
        }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)

    await showProfiles(ctx)
    const listOpts = optionsOf<{ options: Array<{ title: string; value: string }> }>(ui.dialog.select, 0)
    expect(listOpts.options.find((o) => o.value === "system")?.title).toBe("system (built-in) - default")
    expect(listOpts.options.find((o) => o.value === "system")?.title).not.toContain("(builtin)")

    await showQuickProfilePicker(ctx)
    const pickerOpts = optionsOf<{ options: Array<{ title: string; value: string }> }>(ui.dialog.select, 1)
    expect(pickerOpts.options.find((o) => o.value === "system")?.title).toBe("system (built-in) - current - default")

    // Renamed built-in that is no longer default renders cleanly without "- default"
    const renamed = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValue({
          profiles: [
            profile("work-local", { home: "/real/home", builtin: true, ownership: "builtin", currentDefault: false }),
            profile("pro", { currentDefault: true }),
          ],
        }),
      },
    })
    renamed.ui.dialog.select.mockResolvedValueOnce(undefined)
    await showProfiles(renamed.ctx)
    const renamedOpts = optionsOf<{ options: Array<{ title: string; value: string }> }>(renamed.ui.dialog.select, 0)
    expect(renamedOpts.options.find((o) => o.value === "work-local")?.title).toBe("work-local (built-in)")
  })

  it("exposes Rename for both built-in and named profiles and updates pendingProfile and state", async () => {
    let pending: string | undefined = "work"
    const onStateChanged = vi.fn()
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValue({
          profiles: [
            profile("system", { home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true }),
            profile("work", { currentDefault: false }),
          ],
        }),
        profileRename: vi.fn()
          .mockResolvedValueOnce({
            ok: true,
            profile: profile("pro", { currentDefault: false }),
            previousID: "work",
            unchanged: false,
            updatedSessions: ["sess-1"],
          })
          .mockResolvedValueOnce({
            ok: true,
            profile: profile("work-local", { home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true }),
            previousID: "system",
            unchanged: false,
            updatedSessions: [],
          }),
      },
    })
    ctx.pendingProfile = {
      get: () => pending,
      set: (id) => { pending = id },
    }
    ctx.onStateChanged = onStateChanged

    // Rename named profile "work" -> "pro"
    ui.dialog.select
      .mockResolvedValueOnce("work")
      .mockResolvedValueOnce("rename")
      // Rename built-in profile "system" -> "work-local"
      .mockResolvedValueOnce("system")
      .mockResolvedValueOnce("rename")
      .mockResolvedValueOnce(undefined)
    ui.dialog.prompt.mockResolvedValueOnce("pro").mockResolvedValueOnce("work-local")

    await showProfiles(ctx)

    const workActions = optionsOf<{ options: Array<{ title: string; value: string }> }>(ui.dialog.select, 1)
    expect(workActions.options.map((o) => o.value)).toContain("rename")
    const builtinActions = optionsOf<{ options: Array<{ title: string; value: string }> }>(ui.dialog.select, 3)
    expect(builtinActions.options.map((o) => o.value)).toContain("rename")

    expect(rpc.profileRename).toHaveBeenNthCalledWith(1, { fromID: "work", toID: "pro" })
    expect(rpc.profileRename).toHaveBeenNthCalledWith(2, { fromID: "system", toID: "work-local" })
    expect(pending).toBe("pro")
    expect(onStateChanged).toHaveBeenCalledTimes(2)
    expect(ui.toast.show).toHaveBeenCalledWith(expect.objectContaining({ variant: "success", title: "Profile renamed" }))
  })

  it("handles unchanged no-op, cancel, and error states in Rename action", async () => {
    let pending: string | undefined = "work"
    const onStateChanged = vi.fn()
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("work")] }),
        profileRename: vi.fn()
          .mockResolvedValueOnce({
            ok: true,
            profile: profile("work"),
            previousID: "work",
            unchanged: true,
            updatedSessions: [],
          })
          .mockRejectedValueOnce(new Error('profile "work" has an active turn')),
      },
    })
    ctx.pendingProfile = {
      get: () => pending,
      set: (id) => { pending = id },
    }
    ctx.onStateChanged = onStateChanged

    // Enter actions -> cancel rename (stays in actions) -> unchanged (back to list)
    // -> enter actions -> error (stays in actions) -> back -> exit
    ui.dialog.select
      .mockResolvedValueOnce("work")
      .mockResolvedValueOnce("rename")
      .mockResolvedValueOnce("rename")
      .mockResolvedValueOnce("work")
      .mockResolvedValueOnce("rename")
      .mockResolvedValueOnce("back")
      .mockResolvedValueOnce(undefined)
    ui.dialog.prompt
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce("work")
      .mockResolvedValueOnce("pro")

    await showProfiles(ctx)

    expect(rpc.profileRename).toHaveBeenCalledTimes(2)
    expect(pending).toBe("work")
    expect(ui.toast.show).toHaveBeenCalledWith(expect.objectContaining({
      variant: "info",
      title: "Profile unchanged",
    }))
    const failed = findCall(ui.dialog.alert, (o) => (o as { title?: string }).title === "Rename failed")
    expect(failed).toBeDefined()
    expect((failed as { message: string }).message).toContain("has an active turn")
  })

  it("displays an alert when selecting a benched profile", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("work"), profile("default")] }),
        profileSelect: vi.fn().mockResolvedValueOnce({
          ok: false,
          code: "profile-benched",
          message: "license required",
        }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("select").mockResolvedValueOnce(undefined)

    await showProfiles(ctx)

    const alert = findCall(ui.dialog.alert, (options) =>
      (options as { message?: string }).message?.includes("profile-benched") ?? false,
    )
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("license required")
  })

  it("creates a new profile via footer keybind action", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("default")] }),
        profileCreate: vi.fn().mockResolvedValueOnce({ profile: profile("new-profile") }),
      },
    })
    ui.dialog.select
      .mockImplementationOnce(async (opts: { actions?: Array<{ bind: string; title: string; onTrigger: () => void }> }) => {
        expect(opts.actions?.map((a) => ({ bind: a.bind, title: a.title }))).toEqual([
          { bind: "ctrl+g", title: "Create profile" },
          { bind: "escape", title: "Close" },
        ])
        opts.actions?.find((action) => action.title === "Create profile")?.onTrigger()
        return undefined
      })
      .mockResolvedValueOnce(undefined)
    ui.dialog.prompt.mockResolvedValueOnce("new-profile")

    await showProfiles(ctx)

    expect(ui.dialog.clear).toHaveBeenCalledTimes(1)
    expect(rpc.profileCreate).toHaveBeenCalledWith({ id: "new-profile" })
    const toast = ui.toast.show.mock.calls.some((call: unknown[]) => {
      const opts = call[0] as { message?: string; variant?: string } | undefined
      return (opts?.message?.includes("new-profile") ?? false) && opts?.variant === "success"
    })
    expect(toast).toBe(true)
  })

  it("refuses session selection when no session is bound instead of sending an empty id", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("work"), profile("default")] }),
        profileSelect: vi.fn(),
      },
    })
    ctx.currentSessionID = undefined
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("select").mockResolvedValueOnce(undefined)

    await showProfiles(ctx)

    expect(rpc.profileSelect).not.toHaveBeenCalled()
    const refused = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Profile selection refused")
    expect(refused).toBeDefined()
    expect((refused as { message: string }).message).toContain("No active session")
  })

  it("sets the global default profile", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("work"), profile("default")] }),
        profileSetDefault: vi.fn().mockResolvedValue(undefined),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("set-default").mockResolvedValueOnce(undefined)

    await showProfiles(ctx)

    expect(rpc.profileSetDefault).toHaveBeenCalledWith({ profileID: "work" })
    expect(optionsOf<{ variant?: string }>(ui.toast.show).variant).toBe("success")
  })

  it("retries a benched profile after review", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("work"), profile("default")] }),
        profileRetryAfterReview: vi.fn().mockResolvedValue({ ok: true }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("retry").mockResolvedValueOnce(undefined)

    await showProfiles(ctx)

    expect(rpc.profileRetryAfterReview).toHaveBeenCalledWith({ profileID: "work" })
    expect(optionsOf<{ variant?: string }>(ui.toast.show).variant).toBe("success")
  })

  it("deleting a plugin-owned home asks a second confirmation before profileDelete({ deleteHome: true })", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("work", { ownership: "plugin" }), profile("default")] }),
        profileDelete: vi.fn().mockResolvedValueOnce({ deleted: true, clearedSessions: ["sess-1"], homeStatus: "removed" }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("delete").mockResolvedValueOnce(undefined)
    ui.dialog.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(true)

    await showProfiles(ctx)

    expect(rpc.profileDelete).toHaveBeenCalledTimes(1)
    expect(rpc.profileDelete).toHaveBeenCalledWith({ profileID: "work", deleteHome: true })
    expect(ui.dialog.confirm).toHaveBeenCalledTimes(2)
    expect(optionsOf<{ variant?: string }>(ui.toast.show).variant).toBe("success")
  })

  it("deleting a plugin-owned home without the second confirmation keeps the home", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("work", { ownership: "plugin" }), profile("default")] }),
        profileDelete: vi.fn().mockResolvedValueOnce({ deleted: true, clearedSessions: [], homeStatus: "retained" }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("delete").mockResolvedValueOnce(undefined)
    ui.dialog.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false)

    await showProfiles(ctx)

    expect(rpc.profileDelete).toHaveBeenCalledWith({ profileID: "work", deleteHome: false })
  })

  it("deleting a user-owned profile does not ask about the home", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("work", { ownership: "user" }), profile("default")] }),
        profileDelete: vi.fn().mockResolvedValueOnce({ deleted: true, clearedSessions: [], homeStatus: "not-owned" }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work").mockResolvedValueOnce("delete").mockResolvedValueOnce(undefined)
    ui.dialog.confirm.mockResolvedValueOnce(true)

    await showProfiles(ctx)

    expect(rpc.profileDelete).toHaveBeenCalledWith({ profileID: "work", deleteHome: false })
    expect(ui.dialog.confirm).toHaveBeenCalledTimes(1)
  })

  it("delete blocked on live runtime/turn shows the refusal verbatim and does not delete", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("work"), profile("default")] }),
        profileDelete: vi.fn().mockRejectedValueOnce(new Error(`profile "work" has a live runtime or turn; deletion is blocked`)),
      },
    })
    ui.dialog.select
      .mockResolvedValueOnce("work")
      .mockResolvedValueOnce("delete")
      .mockResolvedValueOnce("back")
      .mockResolvedValueOnce(undefined)
    ui.dialog.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(true)

    await showProfiles(ctx)

    expect(rpc.profileDelete).toHaveBeenCalledWith({ profileID: "work", deleteHome: true })
    const failed = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Delete failed")
    expect(failed).toBeDefined()
    expect((failed as { message: string }).message).toContain("has a live runtime or turn; deletion is blocked")
  })
})

describe("showSettings", () => {
  it("saves a normal setting without confirmation", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [{ key: "acp_idle_ms", effective: 600000, defaultValue: 600000, valueType: "number", provenance: "user", validation: "valid", channel: "spawn-env", applies: "turn", editable: true, risk: "normal", restartPending: false, description: "Idle timeout" }],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn().mockResolvedValueOnce({ ok: true, value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] }, config: {} }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("acp_idle_ms").mockResolvedValueOnce(undefined)
    ui.dialog.prompt.mockResolvedValueOnce("120000")

    await showSettings(ctx)

    expect(rpc.settingsSave).toHaveBeenCalledWith({ updates: { acp_idle_ms: 120000 }, confirmRisky: false })
    const toast = optionsOf<{ message: string; variant?: string }>(ui.toast.show)
    expect(toast.message).toContain("Saved")
    expect(toast.variant).toBe("success")
  })

  it("cancel writes nothing", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [{ key: "acp_idle_ms", effective: 600000, defaultValue: 600000, valueType: "number", provenance: "user", validation: "valid", channel: "spawn-env", applies: "turn", editable: true, risk: "normal", restartPending: false, description: "Idle timeout" }],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn(),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("acp_idle_ms").mockResolvedValueOnce(undefined)
    ui.dialog.prompt.mockResolvedValueOnce(undefined)

    await showSettings(ctx)

    expect(rpc.settingsSave).not.toHaveBeenCalled()
  })

  it("risky save shows the security consequence and writes only after confirmation", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [{ key: "acp_auto_approve", effective: false, defaultValue: false, valueType: "boolean", provenance: "user", validation: "valid", channel: "managed-settings", applies: "spawn", editable: true, risk: "risky", restartPending: false, description: "Auto approve", reason: "Automatic tool approval removes per-turn consent" }],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn(),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("acp_auto_approve").mockResolvedValueOnce("true").mockResolvedValueOnce(undefined)
    ui.dialog.confirm.mockResolvedValueOnce(false)

    await showSettings(ctx)

    const confirmCall = optionsOf<{ message: string }>(ui.dialog.confirm)
    expect(confirmCall.message).toContain("automatically approves every tool call")
    expect(confirmCall.message).toContain("per-turn consent")
    expect(rpc.settingsSave).not.toHaveBeenCalled()
    expect(optionsOf<{ title: string; variant?: string }>(ui.toast.show).variant).toBe("info")
  })

  it("risky save writes after confirmation and marks restart pending for spawn-time keys", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [{ key: "acp_auto_approve", effective: false, defaultValue: false, valueType: "boolean", provenance: "user", validation: "valid", channel: "managed-settings", applies: "spawn", editable: true, risk: "risky", restartPending: false, description: "Auto approve", reason: "Automatic tool approval removes per-turn consent" }],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn().mockResolvedValueOnce({ ok: true, value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] }, config: {} }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("acp_auto_approve").mockResolvedValueOnce("true").mockResolvedValueOnce(undefined)
    ui.dialog.confirm.mockResolvedValueOnce(true)

    await showSettings(ctx)

    expect(rpc.settingsSave).toHaveBeenCalledWith({ updates: { acp_auto_approve: true }, confirmRisky: true })
    const alert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Spawn-time setting pending")
    expect(alert).toBeDefined()
    expect((alert as { title: string; message: string }).title).toBe("Spawn-time setting pending")
    expect((alert as { message: string }).message).toContain("stays pending")
    expect((alert as { message: string }).message).not.toContain("Restart the profile runtime to apply")
  })
})

describe("showQuota", () => {
  it("opens view-only quota with force: false and refreshes on r with force: true", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          defaultProfile: profile("default"),
          login: { signedIn: false, message: "not signed in" },
        }),
        quotaGet: vi.fn().mockResolvedValue({ ok: true, profileID: "default", buckets: [{ label: "6-hour", remainingPercent: 60, window: "6-hour" }], fetchedAt: now }),
      },
      now: () => now,
    })
    const texts: string[] = []
    ui.dialog.show
      .mockImplementationOnce((render: () => unknown) => {
        mockQuotaKeyHandlers.length = 0
        texts.push(renderedText(render()))
        mockQuotaKeyHandlers[0]!({ name: "r", preventDefault: vi.fn(), stopPropagation: vi.fn() })
      })
      .mockImplementationOnce((render: () => unknown, onClose?: () => void) => {
        texts.push(renderedText(render()))
        onClose?.()
      })

    await showQuota(ctx)

    expect(ui.dialog.select).not.toHaveBeenCalled()
    expect(rpc.quotaGet).toHaveBeenNthCalledWith(1, { profileID: "default", force: false })
    expect(rpc.quotaGet).toHaveBeenNthCalledWith(2, { profileID: "default", force: true })
    expect(texts[0]).toContain("fresh")
    expect(texts[0]).toContain("6-hour")
    expect(optionsOf<{ variant?: string }>(ui.toast.show, 0).variant).toBe("info")
    expect(optionsOf<{ variant?: string }>(ui.toast.show, 1).variant).toBe("info")
  })

  it("quota failure offers a profile select via s and re-queries the chosen profile", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          defaultProfile: profile("default"),
          login: { signedIn: false, message: "not signed in" },
        }),
        quotaGet: vi.fn()
          .mockResolvedValueOnce({ ok: false, profileID: "default", buckets: [], fetchedAt: now, error: "not signed in" })
          .mockResolvedValueOnce({ ok: true, profileID: "work", buckets: [{ label: "6-hour", remainingPercent: 60, window: "6-hour" }], fetchedAt: now }),
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("default"), profile("work")] }),
      },
      now: () => now,
    })
    const texts: string[] = []
    ui.dialog.show
      .mockImplementationOnce((render: () => unknown) => {
        mockQuotaKeyHandlers.length = 0
        texts.push(renderedText(render()))
        mockQuotaKeyHandlers[0]!({ name: "s", preventDefault: vi.fn(), stopPropagation: vi.fn() })
      })
      .mockImplementationOnce((render: () => unknown, onClose?: () => void) => {
        texts.push(renderedText(render()))
        onClose?.()
      })
    ui.dialog.select.mockResolvedValueOnce("work")

    await showQuota(ctx)

    expect(rpc.quotaGet).toHaveBeenNthCalledWith(1, { profileID: "default", force: false })
    expect(rpc.quotaGet).toHaveBeenNthCalledWith(2, { profileID: "work", force: false })
    expect(rpc.profileSelect).not.toHaveBeenCalled()
    const switchSelect = findCall(ui.dialog.select, (o) => (o as { title?: string }).title === "Switch profile")
    expect(switchSelect).toBeDefined()
    expect((switchSelect as { options: { title: string }[] }).options.map((o) => o.title)).toEqual(["work"])
    expect(texts[1]).toContain("Quota — work")
  })

  it("quota failure cancelled returns to the menu without selecting or re-querying", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          defaultProfile: profile("default"),
          login: { signedIn: false, message: "not signed in" },
        }),
        quotaGet: vi.fn().mockResolvedValueOnce({ ok: false, profileID: "default", buckets: [], fetchedAt: now, error: "not signed in" }),
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("default"), profile("work")] }),
        profileSelect: vi.fn(),
      },
      now: () => now,
    })
    ui.dialog.show.mockImplementationOnce((render: () => unknown, onClose?: () => void) => {
      render()
      onClose?.()
    })

    await showQuota(ctx)

    expect(rpc.quotaGet).toHaveBeenCalledTimes(1)
    expect(rpc.profileSelect).not.toHaveBeenCalled()
    expect(ui.dialog.confirm).not.toHaveBeenCalled()
  })
})

describe("showDoctor", () => {
  it("renders diagnostics through dialog.show with staleness, appeal URLs, and copy-only commands, without secrets", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        doctor: vi.fn().mockResolvedValueOnce({
          agy: { path: "agy", reachable: false, error: "agy binary not found" },
          acp: { available: false, capabilities: [], error: "no ACP capability detected" },
          activeProfile: undefined,
          benches: [{ profileID: "work", record: { kind: "license_required", message: "license rejected", appealUrl: "https://example.com/appeal" } }],
          config: {
            usable: true,
            diagnostics: [{ code: "legacy-key", key: "google_search", source: "user", path: "/tmp/cfg/antigravity.json", message: "obsolete native key" }],
            ignoredKeys: [],
            provenance: {},
          },
          migrationBackups: [],
          legacyArtifacts: [],
          compaction: { configured: "85%", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
          toolParts: { mode: "narration", narration: "summary" },
          expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [] },
          staleSessionMappings: [],
          renameWarnings: [],
          incidents: [],
        }),
      },
      now: () => now,
    })

    await showDoctor(ctx)

    expect(ui.dialog.alert).not.toHaveBeenCalled()
    expect(ui.dialog.show).toHaveBeenCalledTimes(1)
    const render = ui.dialog.show.mock.calls[0]?.[0] as () => unknown
    const node = render()
    // Regression: dialog.show must receive a host JSX element, not a bare string.
    expect(typeof node).toBe("object")
    expect((node as RenderedNode).type).toBe("box")
    const message = renderedText(node)
    expect(message).toContain("Antigravity doctor")
    expect(message).toContain(new Date(now).toISOString())
    expect(message).toContain("static until refreshed")
    expect(message).toContain("not reachable")
    expect(message).toContain("license rejected")
    expect(message).toContain("https://example.com/appeal")
    expect(message).toContain("obsolete native key")
    expect(message).toContain("copy-only")
    expect(message).not.toContain("sk-antigravity-secret-12345")
    expect(message).not.toContain("not signed in")
    expect(message).not.toContain("Use Settings or Migrate from the dashboard menu")
    expect(rpc.doctor).toHaveBeenCalledTimes(1)
  })

  it("restyles dialog.show to medium and non-centered when closed asynchronously", async () => {
    const { ctx, ui } = makeContext({
      rpc: {
        doctor: vi.fn().mockResolvedValueOnce(fullDoctorReport()),
      },
      now: () => now,
    })
    let closeDialog: (() => void) | undefined
    ui.dialog.show.mockImplementationOnce((_render: () => unknown, onClose?: () => void) => {
      closeDialog = onClose
    })

    const pending = showDoctor(ctx)
    await vi.waitFor(() => {
      expect(ui.dialog.set).toHaveBeenCalledWith({ size: "medium", centered: false })
    })
    expect(closeDialog).toBeDefined()
    closeDialog!()
    await pending
    expect(ui.dialog.select).not.toHaveBeenCalled()
  })

  it("does not restyle dialog.show when closed synchronously", async () => {
    const { ctx, ui } = makeContext({
      rpc: {
        doctor: vi.fn().mockResolvedValueOnce(fullDoctorReport()),
      },
      now: () => now,
    })

    await showDoctor(ctx)

    expect(ui.dialog.show).toHaveBeenCalledTimes(1)
    expect(ui.dialog.set).not.toHaveBeenCalled()
    expect(ui.dialog.select).not.toHaveBeenCalled()
  })

  it("shows an info progress toast before calling rpc.doctor", async () => {
    const events: string[] = []
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        doctor: vi.fn().mockImplementationOnce(async () => {
          events.push("rpc.doctor")
          return fullDoctorReport()
        }),
      },
      now: () => now,
    })
    ui.toast.show.mockImplementationOnce((opts: { variant?: string }) => {
      events.push(`toast:${opts.variant}`)
    })

    await showDoctor(ctx)

    expect(events[0]).toBe("toast:info")
    expect(events[1]).toBe("rpc.doctor")
    expect(rpc.doctor).toHaveBeenCalledTimes(1)
    expect(ui.dialog.select).not.toHaveBeenCalled()
  })

  it("refreshes diagnostics via r key and exits cleanly on esc without opening a follow-up select", async () => {
    let tick = now
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        doctor: vi.fn()
          .mockResolvedValueOnce(fullDoctorReport())
          .mockResolvedValueOnce({
            ...(fullDoctorReport() as Record<string, unknown>),
            agy: { path: "agy", reachable: true, version: "1.6.0" },
          }),
      },
      now: () => tick,
    })
    const renders: string[] = []
    ui.dialog.show
      .mockImplementationOnce((render: () => unknown) => {
        mockQuotaKeyHandlers.length = 0
        renders.push(renderedText(render()))
        tick = now + 5_000
        mockQuotaKeyHandlers[0]!({ name: "r", preventDefault: vi.fn(), stopPropagation: vi.fn() })
      })
      .mockImplementationOnce((render: () => unknown, onClose?: () => void) => {
        renders.push(renderedText(render()))
        onClose?.()
      })

    await showDoctor(ctx)

    expect(rpc.doctor).toHaveBeenCalledTimes(2)
    expect(ui.dialog.show).toHaveBeenCalledTimes(2)
    expect(ui.dialog.clear).toHaveBeenCalledTimes(1)
    expect(ui.dialog.select).not.toHaveBeenCalled()
    expect(renders[0]).toContain("not reachable")
    expect(renders[0]).toContain(new Date(now).toISOString())
    expect(renders[0]).toContain("r refresh   esc close")
    expect(renders[1]).toContain("reachable")
    expect(renders[1]).toContain(new Date(now + 5_000).toISOString())
    expect(ui.toast.show).toHaveBeenCalledTimes(2)
    expect(ui.toast.show.mock.calls[1]?.[0]).toMatchObject({ variant: "info" })
  })

  it("paginates long doctor reports via n/p keys and resets to page 1 on r refresh", async () => {
    const longReport = (prefix: string) => ({
      ...(fullDoctorReport() as Record<string, unknown>),
      legacyArtifacts: Array.from({ length: 18 }, (_, i) => `${prefix}-artifact-${i + 1}`),
    })
    let tick = now
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        doctor: vi.fn()
          .mockResolvedValueOnce(longReport("v1"))
          .mockResolvedValueOnce(longReport("v2")),
      },
      now: () => tick,
    })

    const renders: string[] = []
    ui.dialog.show
      .mockImplementationOnce((render: () => unknown) => {
        mockQuotaKeyHandlers.length = 0
        renders.push(renderedText(render()))
        mockQuotaKeyHandlers[0]!({ name: "n", preventDefault: vi.fn(), stopPropagation: vi.fn() })
      })
      .mockImplementationOnce((render: () => unknown) => {
        mockQuotaKeyHandlers.length = 0
        renders.push(renderedText(render()))
        tick = now + 5_000
        mockQuotaKeyHandlers[0]!({ name: "r", preventDefault: vi.fn(), stopPropagation: vi.fn() })
      })
      .mockImplementationOnce((render: () => unknown, onClose?: () => void) => {
        renders.push(renderedText(render()))
        onClose?.()
      })

    await showDoctor(ctx)

    // Paging does not re-call rpc.doctor; only r refreshes.
    expect(rpc.doctor).toHaveBeenCalledTimes(2)
    expect(ui.dialog.show).toHaveBeenCalledTimes(3)
    expect(ui.dialog.clear).toHaveBeenCalledTimes(2)
    expect(ui.dialog.select).not.toHaveBeenCalled()
    expect(renders[0]).toContain("Doctor (1/3)")
    expect(renders[0]).toContain("r refresh   n next   esc close")
    expect(renders[1]).toContain("Doctor (2/3)")
    expect(renders[1]).toContain("r refresh   p prev   n next   esc close")
    expect(renders[2]).toContain("Doctor (1/3)")

    const page1 = renders[0]!
    const page2 = renders[1]!
    const refreshed = renders[2]!
    expect(page1).toContain("v1-artifact-1")
    expect(page1).not.toContain("v1-artifact-9")
    expect(page1).toContain("static until refreshed.")
    expect(page1).toContain(new Date(now).toISOString())
    expect(page1).toContain("Page 1 of 3")
    expect(page2).toContain("v1-artifact-9")
    expect(page2).toContain("v1-artifact-18")
    expect(page2).toContain("static until refreshed.")
    expect(page2).toContain(new Date(now).toISOString())
    expect(page2).toContain("Page 2 of 3")
    expect(refreshed).toContain("v2-artifact-1")
    expect(refreshed).toContain(new Date(now + 5_000).toISOString())
    expect(refreshed).toContain("Page 1 of 3")
  })
})

describe("showMigrate", () => {
  it("migrates after confirmation and reports backup, removed keys, and preserved unknown keys", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        migrate: vi.fn().mockResolvedValueOnce({
          ok: true,
          value: {
            path: "/tmp/cfg/antigravity.json",
            backup: { path: "/tmp/legacy-backups/antigravity.json.bak", sha256: "abc123", size: 456 },
            removedKeys: ["google_search", "auto_update"],
            preservedUnknownKeys: ["my_custom_key"],
          },
        }),
      },
    })
    ui.dialog.confirm.mockResolvedValueOnce(true)

    await showMigrate(ctx)

    expect(rpc.migrate).toHaveBeenCalledTimes(1)
    const message = optionsOf<{ message: string }>(ui.dialog.alert).message
    expect(message).toContain("/tmp/cfg/antigravity.json")
    expect(message).toContain("/tmp/legacy-backups/antigravity.json.bak")
    expect(message).toContain("google_search")
    expect(message).toContain("my_custom_key")
  })

  it("cancel writes nothing", async () => {
    const { ctx, ui, rpc } = makeContext({ rpc: { migrate: vi.fn() } })
    ui.dialog.confirm.mockResolvedValueOnce(false)

    await showMigrate(ctx)

    expect(rpc.migrate).not.toHaveBeenCalled()
    expect(optionsOf<{ title: string; variant?: string }>(ui.toast.show).variant).toBe("info")
  })
})

describe("showLogin", () => {
  it("shows progress, renders the extracted URL, accepts the pasted code, and polls status", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profileLoginStart: vi.fn().mockResolvedValueOnce({
          ok: true,
          message: "sign-in required",
          url: "https://accounts.google.com/o/oauth2/auth?challenge=abc",
          manualCommand: 'HOME="/tmp/work-home" agy login --no-browser',
        }),
        profileLoginComplete: vi.fn().mockResolvedValueOnce({ ok: true, message: "signed in to profile work" }),
        profileLoginStatus: vi.fn(),
      },
    })
    ui.dialog.prompt.mockResolvedValueOnce("the-pasted-code")

    await showLogin(ctx, "work")

    expect(ui.toast.show.mock.calls.some((call: unknown[]) => (call[0] as { message?: string })?.message?.includes("sign-in") ?? false)).toBe(true)
    const urlAlert = optionsOf<{ message: string }>(ui.dialog.alert)
    expect(urlAlert.message).toContain("https://accounts.google.com/o/oauth2/auth?challenge=abc")
    expect(ui.dialog.prompt).toHaveBeenCalled()
    expect(rpc.profileLoginComplete).toHaveBeenCalledWith({ profileID: "work", code: "the-pasted-code" })
    const signedIn = ui.toast.show.mock.calls.some((call: unknown[]) => {
      const opts = call[0] as { message?: string; variant?: string } | undefined
      return (opts?.message?.includes("Signed in") ?? false) && opts?.variant === "success"
    })
    expect(signedIn).toBe(true)
  })

  it("failure renders the manual command fallback and rechecks status without printing raw identity", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profileLoginStart: vi.fn().mockResolvedValueOnce({
          ok: true,
          message: "sign-in required",
          url: "https://accounts.google.com/o/oauth2/auth?challenge=abc",
          manualCommand: 'HOME="/tmp/work-home" agy login --no-browser',
        }),
        profileLoginComplete: vi.fn().mockResolvedValueOnce({ ok: false, message: "code rejected", manualCommand: 'HOME="/tmp/work-home" agy login --no-browser' }),
        profileLoginStatus: vi.fn().mockResolvedValueOnce({ signedIn: false, message: "not signed in" }),
      },
    })
    ui.dialog.prompt.mockResolvedValueOnce("bad-code")
    ui.dialog.confirm.mockResolvedValueOnce(true)

    await showLogin(ctx, "work")

    const manualAlert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title?.includes("failed") ?? false)
    expect(manualAlert).toBeDefined()
    expect((manualAlert as { message: string }).message).toContain('HOME="/tmp/work-home" agy login --no-browser')
    expect(rpc.profileLoginStatus).toHaveBeenCalledWith({ profileID: "work" })
    const rendered = JSON.stringify({ alert: ui.dialog.alert.mock.calls, toast: ui.toast.show.mock.calls })
    expect(rendered).not.toContain("raw identity")
    expect(rendered).not.toMatch(/@/)
  })

  it("a rejected sign-in start surfaces an operation-named alert instead of throwing (contract C-14)", async () => {
    const { ctx, ui } = makeContext({
      rpc: { profileLoginStart: vi.fn().mockRejectedValueOnce(new Error("agy spawn failed")) },
    })

    await expect(showLogin(ctx, "work")).resolves.toBeUndefined()

    const alert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Sign-in failed for work")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("agy spawn failed")
    expect(ui.dialog.prompt).not.toHaveBeenCalled()
  })

  it("a rejected code exchange alerts and offers the status recheck instead of throwing", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profileLoginStart: vi.fn().mockResolvedValueOnce({ ok: true, message: "sign-in required", url: "https://accounts.google.com/o/oauth2/auth?challenge=abc" }),
        profileLoginComplete: vi.fn().mockRejectedValueOnce(new Error("rpc channel closed")),
        profileLoginStatus: vi.fn(),
      },
    })
    ui.dialog.prompt.mockResolvedValueOnce("the-pasted-code")
    ui.dialog.confirm.mockResolvedValueOnce(false)

    await expect(showLogin(ctx, "work")).resolves.toBeUndefined()

    const alert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Sign-in failed for work")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("rpc channel closed")
    expect(ui.dialog.confirm).toHaveBeenCalledTimes(1)
    expect(rpc.profileLoginStatus).not.toHaveBeenCalled()
  })

  it("a rejected status poll surfaces a login-status alert instead of throwing", async () => {
    const { ctx, ui } = makeContext({
      rpc: {
        profileLoginStart: vi.fn().mockResolvedValueOnce({ ok: true, message: "sign-in required", url: "https://accounts.google.com/o/oauth2/auth?challenge=abc" }),
        profileLoginComplete: vi.fn().mockResolvedValueOnce({ ok: false, message: "code rejected" }),
        profileLoginStatus: vi.fn().mockRejectedValueOnce(new Error("status probe down")),
      },
    })
    ui.dialog.prompt.mockResolvedValueOnce("bad-code")
    ui.dialog.confirm.mockResolvedValueOnce(true)

    await expect(showLogin(ctx, "work")).resolves.toBeUndefined()

    const alert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title === "Login status failed")
    expect(alert).toBeDefined()
    expect((alert as { message: string }).message).toContain("status probe down")
  })

  it("emits info progress toast before login start and success on completion (C-11/C-13)", async () => {
    const events: string[] = []
    const { ctx, ui } = makeContext({
      rpc: {
        profileLoginStart: vi.fn().mockImplementationOnce(async () => {
          events.push("login-start")
          return { ok: true, message: "sign-in required", url: "https://accounts.google.com/login?code=abc" }
        }),
        profileLoginComplete: vi.fn().mockResolvedValueOnce({ ok: true, message: "signed in" }),
      },
    })
    ui.toast.show.mockImplementation((opts: { variant?: string; message?: string }) => {
      events.push(`toast:${opts.variant}:${opts.message}`)
    })
    ui.dialog.prompt.mockResolvedValueOnce("code-123")

    await showLogin(ctx, "work")

    const startIdx = events.indexOf("login-start")
    expect(startIdx).toBeGreaterThan(0)
    expect(events[startIdx - 1]).toContain("toast:info:")
    expect(events.at(-1)).toContain("toast:success:")
  })

  it("renders a manual-command alert when login start returns no URL", async () => {
    const { ctx, ui } = makeContext({
      rpc: {
        profileLoginStart: vi.fn().mockResolvedValueOnce({
          ok: false,
          message: "login did not produce a sign-in URL",
          manualCommand: 'HOME="/tmp/work-home" agy login --no-browser',
        }),
        profileLoginStatus: vi.fn(),
      },
    })

    await showLogin(ctx, "work")

    const manualAlert = findCall(ui.dialog.alert, (options) => (options as { title?: string }).title?.includes("failed") ?? false)
    expect(manualAlert).toBeDefined()
    expect((manualAlert as { message: string }).message).toContain('HOME="/tmp/work-home" agy login --no-browser')
    expect(ui.dialog.prompt).not.toHaveBeenCalled()
  })

  it("skips completion when start reports already signed in and user declines overwrite", async () => {
    const { ctx, ui, rpc } = makeContext({
      rpc: {
        profileLoginStart: vi.fn().mockResolvedValueOnce({ ok: true, alreadySignedIn: true, accountEmail: "me@example.com" }),
        profileLoginComplete: vi.fn(),
      },
    })
    ui.dialog.confirm.mockResolvedValueOnce(false)

    await showLogin(ctx, "work")

    expect(ui.dialog.confirm).toHaveBeenCalledTimes(1)
    expect(optionsOf<{ message: string }>(ui.dialog.confirm).message).toContain("me@example.com")
    expect(rpc.profileLoginStart).toHaveBeenCalledTimes(1)
    expect(rpc.profileLoginComplete).not.toHaveBeenCalled()
    expect(ui.dialog.prompt).not.toHaveBeenCalled()
  })
})

describe("formatProfileBadge and semantic theme colors", () => {
  it("formats normal, pending, benched, and signed-out states across narrow and wide widths", () => {
    expect(BADGE_EMAIL_MIN_WIDTH).toBe(96)
    expect(formatProfileBadge({
      profileID: "work",
      accountEmail: "dev@example.com",
      pending: false,
      signedIn: true,
      benched: false,
    }, 120)).toEqual({ text: "ag: work (dev@example.com)", tone: "muted" })

    expect(formatProfileBadge({
      profileID: "work",
      accountEmail: "dev@example.com",
      pending: false,
      signedIn: true,
      benched: false,
    }, 95)).toEqual({ text: "ag: work", tone: "muted" })

    expect(formatProfileBadge({
      profileID: "work",
      accountEmail: "dev@example.com",
      pending: true,
      signedIn: true,
      benched: false,
    }, 96)).toEqual({ text: "ag: work (dev@example.com, next)", tone: "base" })

    expect(formatProfileBadge({
      profileID: "work",
      accountEmail: "dev@example.com",
      pending: true,
      signedIn: true,
      benched: false,
    }, 80)).toEqual({ text: "ag: work (next)", tone: "base" })

    expect(formatProfileBadge({
      profileID: "work",
      accountEmail: "dev@example.com",
      pending: false,
      signedIn: true,
      benched: true,
    }, 120)).toEqual({ text: "ag: work (benched)", tone: "error" })

    expect(formatProfileBadge({
      profileID: "work",
      accountEmail: "dev@example.com",
      pending: true,
      signedIn: false,
      benched: false,
    }, 120)).toEqual({ text: "ag: work (signed out)", tone: "warning" })
  })

  it("maps badge tones strictly to semantic theme tokens", () => {
    const theme = makeTheme()
    expect(resolveBadgeColor(theme, "muted")).toBe("theme-text-muted")
    expect(resolveBadgeColor(theme, "base")).toBe("theme-text-base")
    expect(resolveBadgeColor(theme, "warning")).toBe("theme-warning")
    expect(resolveBadgeColor(theme, "error")).toBe("theme-error")
  })

  it("formats /auth entry status summaries and attention levels", () => {
    expect(formatAuthEntryStatus(undefined)).toEqual({ connected: false, summary: "loading..." })
    expect(formatAuthEntryStatus({ profileID: "work", accountEmail: "dev@example.com", pending: false, signedIn: true, benched: false }))
      .toEqual({ connected: true, summary: "work · dev@example.com" })
    expect(formatAuthEntryStatus({ profileID: "work", pending: false, signedIn: true, benched: false }))
      .toEqual({ connected: true, summary: "work · signed in" })
    expect(formatAuthEntryStatus({ profileID: "work", pending: false, signedIn: true, benched: true }))
      .toEqual({ connected: false, summary: "work · benched", attention: "error" })
    expect(formatAuthEntryStatus({ profileID: "work", pending: false, signedIn: false, benched: false }))
      .toEqual({ connected: false, summary: "work · signed out", attention: "warning" })
  })

  it("handles footer display toggle combinations in formatProfileBadge", () => {
    const healthy = {
      profileID: "work",
      accountEmail: "dev@example.com",
      pending: false,
      signedIn: true,
      benched: false,
    }
    expect(DEFAULT_FOOTER_DISPLAY_PREFS).toEqual({
      showProfile: true,
      showEmail: true,
      showQuota: true,
    })
    expect(formatProfileBadge(healthy, 120, { showProfile: true, showEmail: false, showQuota: true }))
      .toEqual({ text: "ag: work", tone: "muted" })
    expect(formatProfileBadge(healthy, 120, { showProfile: false, showEmail: true, showQuota: true }))
      .toEqual({ text: "ag: dev@example.com", tone: "muted" })
    expect(formatProfileBadge({ ...healthy, pending: true }, 120, { showProfile: false, showEmail: true, showQuota: true }))
      .toEqual({ text: "ag: dev@example.com (next)", tone: "base" })
    expect(formatProfileBadge({ ...healthy, benched: true }, 120, { showProfile: false, showEmail: true, showQuota: true }))
      .toEqual({ text: "ag: dev@example.com (benched)", tone: "error" })
    expect(formatProfileBadge({ ...healthy, signedIn: false }, 120, { showProfile: false, showEmail: true, showQuota: true }))
      .toEqual({ text: "ag: dev@example.com (signed out)", tone: "warning" })
    expect(formatProfileBadge(healthy, 80, { showProfile: false, showEmail: true, showQuota: true }))
      .toBeUndefined()
    expect(formatProfileBadge(healthy, 120, { showProfile: false, showEmail: false, showQuota: true }))
      .toBeUndefined()
  })

  it("selects active model group quota buckets and formats thresholds and tones", () => {
    expect(BADGE_QUOTA_MIN_WIDTH).toBe(72)
    expect(QUOTA_WARN_PERCENT).toBe(25)
    expect(QUOTA_ERROR_PERCENT).toBe(10)

    const structured = [
      { group: "Gemini Models", window: "5h", remainingPercent: 82.4 },
      { group: "Gemini Models", window: "weekly", remainingPercent: 93.6 },
      { group: "Claude and GPT models", window: "5h", remainingPercent: 25 },
      { group: "Claude and GPT models", window: "weekly", remainingPercent: 9.8 },
    ]
    expect(selectFooterQuotaGroup(structured, "gemini-helium").map((b) => b.group)).toEqual([
      "Gemini Models",
      "Gemini Models",
    ])
    expect(selectFooterQuotaGroup(structured, undefined).map((b) => b.group)).toEqual([
      "Gemini Models",
      "Gemini Models",
    ])
    expect(selectFooterQuotaGroup(structured, "claude-sonnet-5-5").map((b) => b.group)).toEqual([
      "Claude and GPT models",
      "Claude and GPT models",
    ])
    expect(selectFooterQuotaGroup(structured, "gpt-oss").map((b) => b.group)).toEqual([
      "Claude and GPT models",
      "Claude and GPT models",
    ])
    expect(
      selectFooterQuotaGroup([{ window: "5h", remainingPercent: 50 }], "gemini-helium"),
    ).toEqual([{ window: "5h", remainingPercent: 50 }])
    expect(
      selectFooterQuotaGroup(
        [{ group: "Claude and GPT models", window: "5h", remainingPercent: 50 }],
        "gemini-helium",
      ),
    ).toEqual([])

    expect(formatFooterQuota(structured, "gemini-4-neon", 120)).toEqual({
      text: "5h 82% · 1w 94%",
      tone: "muted",
    })
    expect(formatFooterQuota(structured, "claude-opus-5-5", 72)).toEqual({
      text: "5h 25% · 1w 10%",
      tone: "error",
    })
    expect(
      formatFooterQuota(
        [{ group: "Claude and GPT models", window: "5h", remainingPercent: 25 }],
        "claude-sonnet-5-5",
        80,
      ),
    ).toEqual({
      text: "5h 25%",
      tone: "warning",
    })
    expect(
      formatFooterQuota(
        [{ group: "Gemini Models", window: "7d", remainingPercent: 77.2 }],
        "gemini-helium",
        80,
      ),
    ).toEqual({
      text: "1w 77%",
      tone: "muted",
    })
    expect(formatFooterQuota(structured, "gemini-helium", 71)).toBeUndefined()
    expect(
      formatFooterQuota(structured, "gemini-helium", 120, {
        showProfile: true,
        showEmail: true,
        showQuota: false,
      }),
    ).toBeUndefined()
    expect(
      formatFooterQuota([{ group: "Gemini Models", window: "5h" }], "gemini-helium", 120),
    ).toBeUndefined()
  })

  it("renders profile-only, profile+quota with distinct handlers, and quota-only footer views", () => {
    const onProfile = vi.fn()
    const onQuota = vi.fn()

    const profileOnly = renderProfileBadge({
      text: "ag: work",
      color: "theme-text-muted",
      onClick: onProfile,
    }) as unknown as { props: { onMouseUp?: () => void } }
    expect(renderedText(profileOnly)).toBe("ag: work")
    profileOnly.props.onMouseUp?.()
    expect(onProfile).toHaveBeenCalledTimes(1)

    const combined = renderProfileBadge({
      text: "ag: work (dev@example.com)",
      color: "theme-text-muted",
      onClick: onProfile,
      quotaText: "5h 82% · 1w 94%",
      quotaColor: "theme-warning",
      separatorColor: "theme-text-muted",
      onQuotaClick: onQuota,
    }) as unknown as { props: { children: Array<{ props?: { onMouseUp?: () => void } }> } }
    expect(renderedText(combined)).toBe("ag: work (dev@example.com) · 5h 82% · 1w 94%")
    const [profileChild, , quotaChild] = combined.props.children
    profileChild?.props?.onMouseUp?.()
    quotaChild?.props?.onMouseUp?.()
    expect(onProfile).toHaveBeenCalledTimes(2)
    expect(onQuota).toHaveBeenCalledTimes(1)

    const quotaOnly = renderProfileBadge({
      quotaText: "5h 82% · 1w 94%",
      quotaColor: "theme-text-muted",
      onQuotaClick: onQuota,
    }) as unknown as { props: { onMouseUp?: () => void } }
    expect(renderedText(quotaOnly)).toBe("ag: 5h 82% · 1w 94%")
    quotaOnly.props.onMouseUp?.()
    expect(onQuota).toHaveBeenCalledTimes(2)

    expect(renderProfileBadge({})).toBeNull()
  })
})

describe("footer badge slots and route guard", () => {
  it("guards home vs session slots so Home never duplicates the badge and non-ACP hides it", () => {
    expect(shouldRenderBadgeSlot("home", "home", "antigravity-acp")).toBe(true)
    expect(shouldRenderBadgeSlot("session", "home", "antigravity-acp")).toBe(false)
    expect(shouldRenderBadgeSlot("home", "session", "antigravity-acp")).toBe(false)
    expect(shouldRenderBadgeSlot("session", "session", "antigravity-acp")).toBe(true)
    expect(shouldRenderBadgeSlot("home", "home", "openai")).toBe(false)
    expect(shouldRenderBadgeSlot("session", "session", undefined)).toBe(false)
  })

  it("claims both footer slots, omits email on narrow resize, hides for non-ACP, and opens quick picker on click", async () => {
    const h = host({
      route: { type: "home" },
      width: 120,
      rpc: {
        status: vi.fn().mockResolvedValue({
          defaultProfile: profile("default"),
          login: { signedIn: true, message: "ok", accountEmail: "dev@example.com" },
        }),
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("default")] }),
      },
    })
    await vi.waitFor(() => {
      expect(h.rpc.status).toHaveBeenCalledTimes(1)
    })

    const homeClaim = h.ui.slot.mock.calls.find(
      (call): call is [Extract<SlotClaim, { append: "home.footer.status" }>] =>
        call[0].append === "home.footer.status",
    )?.[0]
    const promptClaim = h.ui.slot.mock.calls.find(
      (call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] =>
        call[0].append === "prompt.footer.status",
    )?.[0]
    expect(homeClaim).toBeDefined()
    expect(promptClaim).toBeDefined()

    h.ui.dialog.select.mockResolvedValueOnce(undefined)

    await createRoot(async (dispose) => {
      let homeNode: { type?: string; props?: { onMouseUp?: () => void; children?: unknown } } | undefined
      await vi.waitFor(() => {
        homeNode = homeClaim!.render({}) as unknown as { type?: string; props?: { onMouseUp?: () => void; children?: unknown } }
        expect(renderedText(homeNode)).toBe("ag: default (dev@example.com)")
      })
      const promptNode = promptClaim!.render({ mode: "normal", showDetails: false })
      expect(promptNode).toBeFalsy()

      // Click opens quick profile picker.
      homeNode?.props?.onMouseUp?.()
      await vi.waitFor(() => {
        expect(h.rpc.profiles).toHaveBeenCalledTimes(1)
      })

      // Narrow terminal omits accountEmail.
      h.resize(80)
      const narrowNode = homeClaim!.render({}) as unknown
      expect(renderedText(narrowNode)).toBe("ag: default")

      // Non-ACP model hides badge completely.
      h.ui.model.current.mockReturnValue({ providerID: "openai", modelID: "gpt-5" })
      const hiddenNode = homeClaim!.render({})
      expect(hiddenNode).toBeFalsy()

      dispose()
    })
  })

  it("renders prompt.footer.status on a session route while home.footer.status returns falsy", async () => {
    const h = host({
      route: { type: "session", sessionID: "sess-42" },
      width: 120,
      rpc: {
        status: vi.fn().mockResolvedValue({
          activeProfile: profile("work"),
          defaultProfile: profile("default"),
          login: { signedIn: true, message: "ok", accountEmail: "work@example.com" },
        }),
      },
    })
    await vi.waitFor(() => {
      expect(h.rpc.status).toHaveBeenCalledTimes(1)
    })

    const homeClaim = h.ui.slot.mock.calls.find(
      (call): call is [Extract<SlotClaim, { append: "home.footer.status" }>] =>
        call[0].append === "home.footer.status",
    )?.[0]
    const promptClaim = h.ui.slot.mock.calls.find(
      (call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] =>
        call[0].append === "prompt.footer.status",
    )?.[0]

    await createRoot(async (dispose) => {
      const homeNode = homeClaim!.render({})
      expect(homeNode).toBeFalsy()
      await vi.waitFor(() => {
        const promptNode = promptClaim!.render({ sessionID: "sess-42", mode: "normal", showDetails: false })
        expect(renderedText(promptNode)).toBe("ag: work (work@example.com)")
      })
      dispose()
    })
  })

  it("wires live footer quota, settingsList prefs, independent click targets, and fails open without polling", async () => {
    const intervalSpy = vi.spyOn(globalThis, "setInterval")
    try {
      const settingsPayload = {
        settings: [
          { key: "acp_footer_show_profile", effective: true },
          { key: "acp_footer_show_email", effective: true },
          { key: "acp_footer_show_quota", effective: true },
        ],
        diagnostics: [],
        ignoredKeys: [],
      }
      const geminiQuota = {
        ok: true,
        fetchedAt: now,
        buckets: [
          { label: "5h", group: "Gemini Models", window: "5h", remainingPercent: 82 },
          { label: "1w", group: "Gemini Models", window: "weekly", remainingPercent: 94 },
          { label: "5h", group: "Claude and GPT models", window: "5h", remainingPercent: 18 },
        ],
      }
      const quotaGet = vi.fn().mockResolvedValue(geminiQuota)
      const h = host({
        route: { type: "session", sessionID: "sess-q" },
        width: 120,
        model: { providerID: "antigravity-acp", modelID: "gemini-helium" },
        rpc: {
          status: vi.fn().mockResolvedValue({
            activeProfile: profile("work"),
            defaultProfile: profile("default"),
            login: { signedIn: true, message: "ok", accountEmail: "work@example.com" },
          }),
          profiles: vi.fn().mockResolvedValue({ profiles: [profile("work")] }),
          settingsList: vi.fn().mockImplementation(async () => settingsPayload),
          quotaGet,
        },
      })
      expect(intervalSpy).not.toHaveBeenCalled()

      const promptClaim = h.ui.slot.mock.calls.find(
        (call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] =>
          call[0].append === "prompt.footer.status",
      )?.[0]
      expect(promptClaim).toBeDefined()

      await createRoot(async (dispose) => {
        let node: { props?: { children?: Array<{ props?: { onMouseUp?: () => void } }> } } | undefined
        await vi.waitFor(() => {
          node = promptClaim!.render({ sessionID: "sess-q", mode: "normal", showDetails: false }) as unknown as {
            props?: { children?: Array<{ props?: { onMouseUp?: () => void } }> }
          }
          expect(renderedText(node)).toBe("ag: work (work@example.com) · 5h 82% · 1w 94%")
        })
        expect(h.rpc.quotaGet).toHaveBeenCalledWith({ profileID: "work", force: false })

        // Clicking profile opens quick picker; clicking quota opens Quota dialog.
        const [profileBox, , quotaBox] = node!.props!.children!
        h.ui.dialog.select.mockResolvedValueOnce(undefined)
        profileBox?.props?.onMouseUp?.()
        await vi.waitFor(() => {
          expect(h.rpc.profiles).toHaveBeenCalledTimes(1)
        })

        h.ui.dialog.show.mockImplementationOnce((_render: () => unknown, onClose?: () => void) => {
          onClose?.()
        })
        quotaBox?.props?.onMouseUp?.()
        await vi.waitFor(() => {
          expect(h.ui.dialog.show).toHaveBeenCalledTimes(1)
        })

        // Event-driven triggers fetch cached quota.
        h.emit("session.idle", { type: "session.idle", data: { sessionID: "sess-q" } })
        h.emit("session.model.selected", {
          type: "session.model.selected",
          data: { sessionID: "sess-q", model: { providerID: "antigravity-acp", modelID: "claude-sonnet-5-5" } },
        })
        await vi.waitFor(() => {
          expect(quotaGet.mock.calls.length).toBeGreaterThanOrEqual(3)
        })
        dispose()
      })
    } finally {
      intervalSpy.mockRestore()
    }
  })

  it("deduplicates concurrent quotaGet calls and discards stale responses after onStateChanged", async () => {
    let resolveFirst!: (value: unknown) => void
    const firstPromise = new Promise((resolve) => {
      resolveFirst = resolve
    })
    let callCount = 0
    const quotaGet = vi.fn().mockImplementation(() => {
      callCount += 1
      if (callCount === 1) return firstPromise
      return Promise.resolve({
        ok: true,
        fetchedAt: now + 1000,
        buckets: [{ label: "5h", group: "Gemini Models", window: "5h", remainingPercent: 99 }],
      })
    })
    const h = host({
      withProviderUi: true,
      route: { type: "session", sessionID: "sess-race" },
      width: 120,
      model: { providerID: "antigravity-acp", modelID: "gemini-helium" },
      rpc: {
        status: vi.fn().mockResolvedValue({
          activeProfile: profile("work"),
          defaultProfile: profile("default"),
          login: { signedIn: true, message: "ok", accountEmail: "work@example.com" },
        }),
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("work")] }),
        profileSetDefault: vi.fn().mockResolvedValue({ ok: true }),
        quotaGet,
      },
    })

    const promptClaim = h.ui.slot.mock.calls.find(
      (call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] =>
        call[0].append === "prompt.footer.status",
    )?.[0]

    await createRoot(async (dispose) => {
      await vi.waitFor(() => {
        expect(quotaGet).toHaveBeenCalledTimes(1)
      })
      // Concurrent session.idle while first fetch is still pending must be deduplicated.
      h.emit("session.idle", { type: "session.idle", data: { sessionID: "sess-race" } })
      expect(quotaGet).toHaveBeenCalledTimes(1)

      // Trigger onStateChanged via /auth -> set-default, bumping quotaGeneration.
      h.ui.dialog.select
        .mockResolvedValueOnce("work")
        .mockResolvedValueOnce("set-default")
        .mockResolvedValueOnce(undefined)
      await h.getRegistration()!.auth!.run()

      await vi.waitFor(() => {
        const node = promptClaim!.render({ sessionID: "sess-race", mode: "normal", showDetails: false })
        expect(renderedText(node)).toBe("ag: work (work@example.com) · 5h 99%")
      })

      // Resolve the stale first response (11%) — it must be discarded.
      resolveFirst({
        ok: true,
        fetchedAt: now,
        buckets: [{ label: "5h", group: "Gemini Models", window: "5h", remainingPercent: 11 }],
      })
      await Promise.resolve()
      await Promise.resolve()

      const finalNode = promptClaim!.render({ sessionID: "sess-race", mode: "normal", showDetails: false })
      expect(renderedText(finalNode)).toBe("ag: work (work@example.com) · 5h 99%")
      dispose()
    })
  })

  it("hides the footer completely when all toggles are false and updates live after saving Settings", async () => {
    let settingsPayload = {
      settings: [
        { key: "acp_footer_show_profile", effective: true, defaultValue: true, valueType: "boolean", provenance: "default", validation: "valid", channel: "dashboard", applies: "dashboard", editable: true, risk: "normal", restartPending: false, description: "show profile" },
        { key: "acp_footer_show_email", effective: true, defaultValue: true, valueType: "boolean", provenance: "default", validation: "valid", channel: "dashboard", applies: "dashboard", editable: true, risk: "normal", restartPending: false, description: "show email" },
        { key: "acp_footer_show_quota", effective: true, defaultValue: true, valueType: "boolean", provenance: "default", validation: "valid", channel: "dashboard", applies: "dashboard", editable: true, risk: "normal", restartPending: false, description: "show quota" },
      ],
      diagnostics: [],
      ignoredKeys: [],
    }
    const h = host({
      route: { type: "session", sessionID: "sess-live" },
      width: 120,
      model: { providerID: "antigravity-acp", modelID: "gemini-helium" },
      rpc: {
        status: vi.fn().mockResolvedValue({
          activeProfile: profile("work"),
          defaultProfile: profile("default"),
          login: { signedIn: true, message: "ok", accountEmail: "work@example.com" },
        }),
        settingsList: vi.fn().mockImplementation(async () => settingsPayload),
        settingsSave: vi.fn().mockImplementation(async (input: { updates: Record<string, boolean> }) => {
          settingsPayload = {
            ...settingsPayload,
            settings: settingsPayload.settings.map((s) =>
              s.key in input.updates ? { ...s, effective: input.updates[s.key]! } : s,
            ),
          }
          return { ok: true, value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] }, config: {} }
        }),
        quotaGet: vi.fn().mockResolvedValue({
          ok: true,
          fetchedAt: now,
          buckets: [{ label: "5h", group: "Gemini Models", window: "5h", remainingPercent: 80 }],
        }),
      },
    })

    const promptClaim = h.ui.slot.mock.calls.find(
      (call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] =>
        call[0].append === "prompt.footer.status",
    )?.[0]

    await createRoot(async (dispose) => {
      await vi.waitFor(() => {
        const node = promptClaim!.render({ sessionID: "sess-live", mode: "normal", showDetails: false })
        expect(renderedText(node)).toBe("ag: work (work@example.com) · 5h 80%")
      })

      // Open /antigravity -> Settings and disable all three toggles.
      h.ui.dialog.select
        .mockResolvedValueOnce("settings")
        .mockResolvedValueOnce("acp_footer_show_profile")
        .mockResolvedValueOnce("false")
        .mockResolvedValueOnce("acp_footer_show_email")
        .mockResolvedValueOnce("false")
        .mockResolvedValueOnce("acp_footer_show_quota")
        .mockResolvedValueOnce("false")
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)

      await h.command.run!("")

      await vi.waitFor(() => {
        expect(promptClaim!.render({ sessionID: "sess-live", mode: "normal", showDetails: false })).toBeFalsy()
      })
      dispose()
    })
  })

  it("keeps profile badge visible when settingsList or quotaGet fails", async () => {
    const h = host({
      route: { type: "session", sessionID: "sess-err" },
      width: 120,
      model: { providerID: "antigravity-acp", modelID: "gemini-helium" },
      rpc: {
        status: vi.fn().mockResolvedValue({
          activeProfile: profile("work"),
          defaultProfile: profile("default"),
          login: { signedIn: true, message: "ok", accountEmail: "work@example.com" },
        }),
        settingsList: vi.fn().mockRejectedValue(new Error("settings boom")),
        quotaGet: vi.fn().mockResolvedValue({ ok: false, fetchedAt: now, error: "quota boom" }),
      },
    })
    const promptClaim = h.ui.slot.mock.calls.find(
      (call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] =>
        call[0].append === "prompt.footer.status",
    )?.[0]

    await createRoot(async (dispose) => {
      await vi.waitFor(() => {
        expect(h.rpc.quotaGet).toHaveBeenCalledTimes(1)
        const node = promptClaim!.render({ sessionID: "sess-err", mode: "normal", showDetails: false })
        expect(renderedText(node)).toBe("ag: work (work@example.com)")
      })
      dispose()
    })
  })

  it("refreshes footer quota on session.execution.succeeded/failed/interrupted and syncs manual Quota refresh without overwriting fresher data", async () => {
    let fakeNow = now
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow)
    try {
      let currentQuota = { fetchedAt: now, percent: 12 }
      const quotaGet = vi.fn().mockImplementation(async () => ({
        ok: true,
        profileID: "work",
        fetchedAt: currentQuota.fetchedAt,
        buckets: [{ label: "1w", group: "Gemini Models", window: "weekly", remainingPercent: currentQuota.percent }],
      }))
      const h = host({
        route: { type: "session", sessionID: "sess-exec" },
        width: 120,
        model: { providerID: "antigravity-acp", modelID: "gemini-helium" },
        rpc: {
          status: vi.fn().mockResolvedValue({
            activeProfile: profile("work"),
            defaultProfile: profile("default"),
            login: { signedIn: true, message: "ok", accountEmail: "work@example.com" },
          }),
          quotaGet,
        },
      })
      const promptClaim = h.ui.slot.mock.calls.find(
        (call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] =>
          call[0].append === "prompt.footer.status",
      )?.[0]

      await createRoot(async (dispose) => {
        let node: { props?: { children?: Array<{ props?: { onMouseUp?: () => void } }> } } | undefined
        await vi.waitFor(() => {
          node = promptClaim!.render({ sessionID: "sess-exec", mode: "normal", showDetails: false }) as unknown as {
            props?: { children?: Array<{ props?: { onMouseUp?: () => void } }> }
          }
          expect(renderedText(node)).toBe("ag: work (work@example.com) · 1w 12%")
        })
        expect(quotaGet).toHaveBeenNthCalledWith(1, { profileID: "work", force: false })

        fakeNow = now + 61_000
        currentQuota = { fetchedAt: fakeNow, percent: 25 }
        h.emit("session.execution.succeeded", {
          type: "session.execution.succeeded",
          data: { sessionID: "sess-exec" },
        })
        await vi.waitFor(() => {
          node = promptClaim!.render({ sessionID: "sess-exec", mode: "normal", showDetails: false }) as unknown as {
            props?: { children?: Array<{ props?: { onMouseUp?: () => void } }> }
          }
          expect(renderedText(node)).toBe("ag: work (work@example.com) · 1w 25%")
        })
        expect(quotaGet).toHaveBeenNthCalledWith(2, { profileID: "work", force: true })

        fakeNow = now + 72_000
        currentQuota = { fetchedAt: fakeNow, percent: 30 }
        h.emit("session.execution.interrupted", {
          type: "session.execution.interrupted",
          data: { sessionID: "sess-exec", reason: "user" },
        })
        await vi.waitFor(() => {
          expect(renderedText(promptClaim!.render({ sessionID: "sess-exec", mode: "normal", showDetails: false }))).toBe(
            "ag: work (work@example.com) · 1w 30%",
          )
        })
        expect(quotaGet).toHaveBeenNthCalledWith(3, { profileID: "work", force: true })

        fakeNow = now + 83_000
        currentQuota = { fetchedAt: fakeNow, percent: 35 }
        h.emit("session.execution.failed", {
          type: "session.execution.failed",
          data: { sessionID: "sess-exec", error: "boom" },
        })
        await vi.waitFor(() => {
          expect(renderedText(promptClaim!.render({ sessionID: "sess-exec", mode: "normal", showDetails: false }))).toBe(
            "ag: work (work@example.com) · 1w 35%",
          )
        })
        expect(quotaGet).toHaveBeenNthCalledWith(4, { profileID: "work", force: true })

        // Opening the Quota dialog syncs its ok snapshot directly into the footer.
        fakeNow = now + 85_000
        currentQuota = { fetchedAt: fakeNow, percent: 50 }
        h.ui.dialog.show.mockImplementationOnce((render: () => unknown, onClose?: () => void) => {
          render()
          onClose?.()
        })
        const [, , quotaBox] = node!.props!.children!
        quotaBox?.props?.onMouseUp?.()
        await vi.waitFor(() => {
          expect(renderedText(promptClaim!.render({ sessionID: "sess-exec", mode: "normal", showDetails: false }))).toBe(
            "ag: work (work@example.com) · 1w 50%",
          )
        })

        // Stale older response must not overwrite the fresher 50% snapshot.
        fakeNow = now + 96_000
        currentQuota = { fetchedAt: now + 10_000, percent: 9 }
        const callsBefore = quotaGet.mock.calls.length
        h.emit("session.execution.succeeded", {
          type: "session.execution.succeeded",
          data: { sessionID: "sess-exec" },
        })
        await vi.waitFor(() => {
          expect(quotaGet.mock.calls.length).toBeGreaterThan(callsBefore)
        })
        await Promise.resolve()
        expect(renderedText(promptClaim!.render({ sessionID: "sess-exec", mode: "normal", showDetails: false }))).toBe(
          "ag: work (work@example.com) · 1w 50%",
        )
        dispose()
      })
    } finally {
      nowSpy.mockRestore()
    }
  })

  it("caches footer quota for 10 seconds and bypasses the server 60s cache once stale", async () => {
    expect(FOOTER_QUOTA_TTL_MS).toBe(10_000)
    const baseNow = 1_800_000_000_000
    let fakeNow = baseNow
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow)
    try {
      let currentPercent = 80
      const quotaGet = vi.fn().mockImplementation(async () => ({
        ok: true,
        profileID: "work",
        fetchedAt: fakeNow,
        buckets: [{ label: "1w", group: "Gemini Models", window: "weekly", remainingPercent: currentPercent }],
      }))
      const h = host({
        route: { type: "session", sessionID: "sess-ttl" },
        width: 120,
        model: { providerID: "antigravity-acp", modelID: "gemini-helium" },
        rpc: {
          status: vi.fn().mockResolvedValue({
            activeProfile: profile("work"),
            defaultProfile: profile("default"),
            login: { signedIn: true, message: "ok", accountEmail: "work@example.com" },
          }),
          quotaGet,
        },
      })
      const promptClaim = h.ui.slot.mock.calls.find(
        (call): call is [Extract<SlotClaim, { append: "prompt.footer.status" }>] =>
          call[0].append === "prompt.footer.status",
      )?.[0]

      await createRoot(async (dispose) => {
        await vi.waitFor(() => {
          expect(quotaGet).toHaveBeenCalledTimes(1)
          expect(renderedText(promptClaim!.render({ sessionID: "sess-ttl", mode: "normal", showDetails: false }))).toBe(
            "ag: work (work@example.com) · 1w 80%",
          )
        })
        expect(quotaGet).toHaveBeenNthCalledWith(1, { profileID: "work", force: false })

        // Within 10 seconds: footer cache hit skips RPC completely.
        fakeNow = baseNow + 9_999
        currentPercent = 70
        h.emit("session.execution.succeeded", {
          type: "session.execution.succeeded",
          data: { sessionID: "sess-ttl" },
        })
        await Promise.resolve()
        await Promise.resolve()
        expect(quotaGet).toHaveBeenCalledTimes(1)
        expect(renderedText(promptClaim!.render({ sessionID: "sess-ttl", mode: "normal", showDetails: false }))).toBe(
          "ag: work (work@example.com) · 1w 80%",
        )

        // At 10 seconds: bypasses the 60s server cache via force: true.
        fakeNow = baseNow + 10_000
        h.emit("session.execution.succeeded", {
          type: "session.execution.succeeded",
          data: { sessionID: "sess-ttl" },
        })
        await vi.waitFor(() => {
          expect(quotaGet).toHaveBeenCalledTimes(2)
          expect(renderedText(promptClaim!.render({ sessionID: "sess-ttl", mode: "normal", showDetails: false }))).toBe(
            "ag: work (work@example.com) · 1w 70%",
          )
        })
        expect(quotaGet).toHaveBeenNthCalledWith(2, { profileID: "work", force: true })

        // Negative age (backward clock skew) treats the snapshot as stale and forces refresh.
        fakeNow = baseNow + 5_000
        h.emit("session.execution.succeeded", {
          type: "session.execution.succeeded",
          data: { sessionID: "sess-ttl" },
        })
        await vi.waitFor(() => {
          expect(quotaGet).toHaveBeenCalledTimes(3)
        })
        expect(quotaGet).toHaveBeenNthCalledWith(3, { profileID: "work", force: true })
        dispose()
      })
    } finally {
      nowSpy.mockRestore()
    }
  })
})

describe("slash commands", () => {
  it("routes /ag profile shorthand and /ag-profile directly to showQuickProfilePicker", async () => {
    const h = host({
      route: { type: "session", sessionID: "sess-1" },
      rpc: {
        status: vi.fn().mockResolvedValue({
          activeProfile: profile("default"),
          defaultProfile: profile("default"),
          login: { signedIn: true, message: "ok" },
        }),
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("default"), profile("work")] }),
      },
    })
    h.ui.dialog.select.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)

    await h.command.run!("profile")
    expect(h.rpc.profiles).toHaveBeenCalledTimes(1)
    expect(optionsOf<{ title: string }>(h.ui.dialog.select, 0).title).toBe("Switch Antigravity profile")

    const switcher = h.commands.find((c) => c.id === "antigravity.profile.switch")
    expect(switcher).toBeDefined()
    await switcher!.run!()
    expect(h.rpc.profiles).toHaveBeenCalledTimes(2)
  })
})

describe("experimental.providerUi fork hooks", () => {
  it("registers /auth and /models actions and binds/clears pending profile deterministically on ACP sessions", async () => {
    const h = host({
      withProviderUi: true,
      route: { type: "home" },
      initialPendingProfileID: "work",
      rpc: {
        status: vi.fn().mockResolvedValue({
          defaultProfile: profile("default"),
          login: { signedIn: true, message: "ok" },
        }),
        profiles: vi.fn().mockResolvedValue({
          profiles: [profile("default"), profile("work")],
        }),
        profileLoginStatus: vi.fn().mockResolvedValue({
          signedIn: true,
          message: "ok",
          accountEmail: "work@example.com",
        }),
        profileSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "default" }),
      },
    })

    const reg = h.getRegistration()
    expect(reg).toBeDefined()
    expect(reg?.providerID).toBe("antigravity-acp")
    expect(reg?.auth?.id).toBe("antigravity-acp")
    expect(reg?.auth?.name).toBe("Antigravity (ACP)")
    expect(reg?.auth?.category).toBe("Popular")
    expect(reg?.modelPickerAction?.title).toBe("switch profile")

    await vi.waitFor(() => {
      expect(reg?.auth?.status()).toEqual({ connected: true, summary: "work · work@example.com" })
    })

    // Non-ACP Turn 1 keeps pending untouched and never calls profileSelect.
    await reg!.onSessionCreated!({ sessionID: "sess-other", model: { providerID: "openai", modelID: "gpt-5" } })
    expect(h.rpc.profileSelect).not.toHaveBeenCalled()
    expect(h.pendingState.pendingProfileID).toBe("work")

    // ACP Turn 1 binds and clears pending.
    await reg!.onSessionCreated!({ sessionID: "sess-acp", model: { providerID: "antigravity-acp", modelID: "gemini-helium" } })
    expect(h.rpc.profileSelect).toHaveBeenCalledWith({ sessionID: "sess-acp", profileID: "work" })
    expect(h.pendingState.pendingProfileID).toBeUndefined()

    // /auth run opens showProfiles; /models run opens showQuickProfilePicker.
    h.ui.dialog.select.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
    await reg!.auth!.run()
    expect(optionsOf<{ title: string }>(h.ui.dialog.select, 0).title).toBe("Profiles")
    await reg!.modelPickerAction!.run({ providerID: "antigravity-acp", modelID: "gemini-helium" })
    expect(optionsOf<{ title: string }>(h.ui.dialog.select, 1).title).toBe("Switch Antigravity profile")
  })

  it("throws on profile-benched (keeping pending) and clears+throws on profile-not-found", async () => {
    const h = host({
      withProviderUi: true,
      initialPendingProfileID: "work",
      rpc: {
        status: vi.fn().mockResolvedValue({ defaultProfile: profile("default"), login: { signedIn: true, message: "ok" } }),
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("default"), profile("work")] }),
        profileLoginStatus: vi.fn().mockResolvedValue({ signedIn: true, message: "ok" }),
        profileSelect: vi.fn()
          .mockResolvedValueOnce({ ok: false, code: "profile-benched", message: "profile work is benched" })
          .mockResolvedValueOnce({ ok: false, code: "profile-not-found", message: "profile work not found" }),
      },
    })
    const reg = h.getRegistration()!

    await expect(
      reg.onSessionCreated!({ sessionID: "sess-1", model: { providerID: "antigravity-acp", modelID: "gemini-helium" } }),
    ).rejects.toThrow("profile work is benched")
    expect(h.pendingState.pendingProfileID).toBe("work")

    await expect(
      reg.onSessionCreated!({ sessionID: "sess-2", model: { providerID: "antigravity-acp", modelID: "gemini-helium" } }),
    ).rejects.toThrow("profile work not found")
    expect(h.pendingState.pendingProfileID).toBeUndefined()
  })
  it("refreshes /auth status on non-ACP models including after onStateChanged and keeps footer badge hidden", async () => {
    const h = host({
      withProviderUi: true,
      route: { type: "home" },
      model: { providerID: "openai", modelID: "gpt-5" },
      rpc: {
        status: vi.fn()
          .mockResolvedValueOnce({
            defaultProfile: profile("default"),
            login: { signedIn: false, message: "not signed in" },
          })
          .mockResolvedValueOnce({
            defaultProfile: profile("work"),
            login: { signedIn: true, message: "ok", accountEmail: "work@example.com" },
          }),
        profiles: vi.fn().mockResolvedValueOnce({ profiles: [profile("default"), profile("work")] }),
        profileSetDefault: vi.fn().mockResolvedValueOnce({ ok: true }),
      },
    })

    const reg = h.getRegistration()!
    await vi.waitFor(() => {
      expect(reg.auth?.status()).toEqual({
        connected: false,
        summary: "default · signed out",
        attention: "warning",
      })
    })

    // Footer badge stays hidden while active model is non-ACP.
    const homeClaim = h.ui.slot.mock.calls.find(
      (call): call is [Extract<SlotClaim, { append: "home.footer.status" }>] =>
        call[0].append === "home.footer.status",
    )?.[0]
    await createRoot(async (dispose) => {
      expect(homeClaim!.render({})).toBeFalsy()
      dispose()
    })

    // Mutation through showProfiles triggers onStateChanged and refreshes /auth even on non-ACP.
    h.ui.dialog.select
      .mockResolvedValueOnce("work")
      .mockResolvedValueOnce("set-default")
      .mockResolvedValueOnce(undefined)
    await reg.auth!.run()
    await vi.waitFor(() => {
      expect(reg.auth?.status()).toEqual({
        connected: true,
        summary: "work · work@example.com",
      })
    })
  })
})

describe("stock OpenCode session.created fallback", () => {
  it("ignores child sessions (parentID set) so subagents never consume pendingProfileID", async () => {
    const h = host({
      withProviderUi: false,
      initialPendingProfileID: "work",
      rpc: {
        status: vi.fn().mockResolvedValue({ defaultProfile: profile("default"), login: { signedIn: true, message: "ok" } }),
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("default"), profile("work")] }),
        profileLoginStatus: vi.fn().mockResolvedValue({ signedIn: true, message: "ok" }),
        profileSelect: vi.fn(),
      },
    })

    h.emit("session.created", {
      type: "session.created",
      data: {
        sessionID: "sess-child",
        parentID: "sess-parent",
        model: { providerID: "antigravity-acp", modelID: "gemini-helium" },
      },
    })

    await Promise.resolve()
    expect(h.rpc.profileSelect).not.toHaveBeenCalled()
    expect(h.pendingState.pendingProfileID).toBe("work")
  })

  it("binds pending profile on ACP session.created, emits race toast when hadStoredSession is true, and ignores non-ACP", async () => {
    const h = host({
      withProviderUi: false,
      initialPendingProfileID: "work",
      rpc: {
        status: vi.fn().mockResolvedValue({ defaultProfile: profile("default"), login: { signedIn: true, message: "ok" } }),
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("default"), profile("work")] }),
        profileLoginStatus: vi.fn().mockResolvedValue({ signedIn: true, message: "ok" }),
        profileSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "default", hadStoredSession: true }),
      },
    })

    // Non-ACP event leaves pending untouched.
    h.emit("session.created", {
      type: "session.created",
      data: { sessionID: "sess-other", model: { providerID: "openai", modelID: "gpt-5" } },
    })
    expect(h.rpc.profileSelect).not.toHaveBeenCalled()
    expect(h.pendingState.pendingProfileID).toBe("work")

    // ACP event binds, clears pending, and shows race toast because hadStoredSession: true.
    h.emit("session.created", {
      type: "session.created",
      data: { sessionID: "sess-acp", model: { providerID: "antigravity-acp", modelID: "gemini-helium" } },
    })
    await vi.waitFor(() => {
      expect(h.rpc.profileSelect).toHaveBeenCalledWith({ sessionID: "sess-acp", profileID: "work" })
      expect(h.pendingState.pendingProfileID).toBeUndefined()
    })
    const raceToast = findCall(h.ui.toast.show, (o) => {
      const opts = o as { message?: string; variant?: string }
      return (opts.message?.includes("Turn 1 started") ?? false) && opts.variant === "info"
    })
    expect(raceToast).toBeDefined()
  })
})

describe("per-profile filterModel and auto-fallback on incompatible profile switch", () => {
  const freeTierCatalog = {
    ok: true,
    profileID: "free-tier",
    available: true,
    models: [
      { modelId: "gemini-helium", name: "Gemini Helium", tiers: ["low", "medium", "high"] },
      { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", tiers: ["low", "medium", "high"] },
    ],
    wireModelIds: [
      "gemini-helium-low",
      "gemini-helium-medium",
      "gemini-helium-high",
      "gemini-4-hydrogen-low",
      "gemini-4-hydrogen-medium",
      "gemini-4-hydrogen-high",
    ],
    fetchedAt: now,
  }

  it("hides unsupported paid models for active session profile and fails open on mismatched sessionID or non-ACP provider", async () => {
    const h = host({
      withProviderUi: true,
      route: { type: "session", sessionID: "sess-free" },
      rpc: {
        status: vi.fn().mockResolvedValue({
          activeProfile: profile("free-tier"),
          defaultProfile: profile("pro"),
          login: { signedIn: true, message: "ok" },
        }),
        profileModels: vi.fn().mockResolvedValue(freeTierCatalog),
      },
    })
    const reg = h.getRegistration()!
    expect(typeof reg.filterModel).toBe("function")

    // Before catalog resolves, filterModel fails open.
    expect(reg.filterModel!({ providerID: "antigravity-acp", modelID: "gemini-4-neon", sessionID: "sess-free" })).toBe(true)

    await vi.waitFor(() => {
      expect(h.rpc.profileModels).toHaveBeenCalledWith({ profileID: "free-tier" })
      expect(reg.filterModel!({ providerID: "antigravity-acp", modelID: "gemini-4-neon", sessionID: "sess-free" })).toBe(false)
    })

    expect(reg.filterModel!({ providerID: "antigravity-acp", modelID: "claude-sonnet-5-5", sessionID: "sess-free" })).toBe(false)
    expect(reg.filterModel!({ providerID: "antigravity-acp", modelID: "gemini-helium", sessionID: "sess-free" })).toBe(true)
    expect(reg.filterModel!({ providerID: "antigravity-acp", modelID: "gemini-4-hydrogen", sessionID: "sess-free" })).toBe(true)
    // Mismatched sessionID fails open so another session's profile is never leaked.
    expect(reg.filterModel!({ providerID: "antigravity-acp", modelID: "gemini-4-neon", sessionID: "sess-other" })).toBe(true)
    // Non-ACP provider is never filtered.
    expect(reg.filterModel!({ providerID: "openai", modelID: "gpt-5", sessionID: "sess-free" })).toBe(true)
    // Concurrent lookups are deduplicated to one RPC call.
    expect(h.rpc.profileModels).toHaveBeenCalledTimes(1)
  })

  it("filters by pendingProfile on Home and fails open when profileModels reports available: false", async () => {
    const h = host({
      withProviderUi: true,
      route: { type: "home" },
      initialPendingProfileID: "free-tier",
      rpc: {
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("pro"), profile("free-tier")] }),
        profileLoginStatus: vi.fn().mockResolvedValue({ signedIn: true, message: "ok" }),
        profileModels: vi.fn().mockResolvedValueOnce(freeTierCatalog),
      },
    })
    const reg = h.getRegistration()!

    await vi.waitFor(() => {
      expect(reg.filterModel!({ providerID: "antigravity-acp", modelID: "gemini-4-neon" })).toBe(false)
    })
    expect(reg.filterModel!({ providerID: "antigravity-acp", modelID: "gemini-helium" })).toBe(true)

    const unavailableHost = host({
      withProviderUi: true,
      route: { type: "home" },
      rpc: {
        status: vi.fn().mockResolvedValue({
          defaultProfile: profile("signed-out"),
          login: { signedIn: false, message: "not signed in" },
        }),
        profileModels: vi.fn().mockResolvedValueOnce({
          ok: false,
          profileID: "signed-out",
          available: false,
          models: [],
          wireModelIds: [],
          fetchedAt: now,
          error: "signed out",
        }),
      },
    })
    await vi.waitFor(() => {
      expect(unavailableHost.rpc.profileModels).toHaveBeenCalledWith({ profileID: "signed-out" })
    })
    expect(
      unavailableHost.getRegistration()!.filterModel!({ providerID: "antigravity-acp", modelID: "gemini-4-neon" }),
    ).toBe(true)
  })

  it("auto-switches model and emits info toast when switching to an incompatible profile", async () => {
    const h = host({
      withProviderUi: true,
      withModelSet: true,
      route: { type: "session", sessionID: "sess-1" },
      model: { providerID: "antigravity-acp", modelID: "gemini-4-neon", variant: "high" },
      rpc: {
        status: vi.fn().mockResolvedValue({
          activeProfile: profile("pro"),
          defaultProfile: profile("pro"),
          login: { signedIn: true, message: "ok" },
        }),
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("pro"), profile("free-tier")] }),
        profileSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "pro", continuedConversation: true }),
        profileModels: vi.fn().mockResolvedValue(freeTierCatalog),
      },
    })
    h.ui.dialog.select.mockResolvedValueOnce("free-tier")
    await h.getRegistration()!.modelPickerAction!.run({ providerID: "antigravity-acp", modelID: "gemini-4-neon" })

    expect(h.rpc.profileSelect).toHaveBeenCalledWith({ sessionID: "sess-1", profileID: "free-tier" })
    expect(h.ui.model.set).toHaveBeenCalledWith(
      { providerID: "antigravity-acp", modelID: "gemini-helium", variant: "high" },
      { recent: true },
    )
    const switchToast = findCall(h.ui.toast.show, (o) => {
      const opts = o as { message?: string; variant?: string }
      return opts.variant === "info" &&
        opts.message === "Switched model from gemini-4-neon#high to gemini-helium#high because profile free-tier does not support gemini-4-neon."
    })
    expect(switchToast).toBeDefined()
  })

  it("leaves model untouched when switching to a compatible profile", async () => {
    const { ctx, ui, rpc } = makeContext({
      withModelSet: true,
      model: { providerID: "antigravity-acp", modelID: "gemini-helium", variant: "high" },
      rpc: {
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("pro"), profile("free-tier")] }),
        profileSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "pro" }),
        profileModels: vi.fn().mockResolvedValueOnce(freeTierCatalog),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("free-tier").mockResolvedValueOnce("select").mockResolvedValueOnce(undefined)
    await showProfiles(ctx)

    expect(rpc.profileModels).toHaveBeenCalledWith({ profileID: "free-tier" })
    expect(ui.model.set).not.toHaveBeenCalled()
  })

  it("emits a warning toast without throwing on stock hosts lacking ui.model.set", async () => {
    const { ctx, ui, rpc } = makeContext({
      withModelSet: false,
      model: { providerID: "antigravity-acp", modelID: "gemini-4-neon", variant: "high" },
      rpc: {
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("pro"), profile("free-tier")] }),
        profileSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "pro" }),
        profileModels: vi.fn().mockResolvedValueOnce(freeTierCatalog),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("free-tier").mockResolvedValueOnce("select").mockResolvedValueOnce(undefined)
    await expect(showProfiles(ctx)).resolves.toBeUndefined()

    expect(rpc.profileSelect).toHaveBeenCalledWith({ sessionID: "sess-1", profileID: "free-tier" })
    const warnToast = findCall(ui.toast.show, (o) => {
      const opts = o as { message?: string; variant?: string }
      return opts.variant === "warning" && (opts.message?.includes("gemini-helium#high") ?? false)
    })
    expect(warnToast).toBeDefined()
  })

  it("emits a warning toast when ui.model.set returns false", async () => {
    const { ctx, ui, rpc } = makeContext({
      withModelSet: true,
      model: { providerID: "antigravity-acp", modelID: "gemini-4-neon", variant: "high" },
      rpc: {
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("pro"), profile("free-tier")] }),
        profileSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "pro" }),
        profileModels: vi.fn().mockResolvedValueOnce(freeTierCatalog),
      },
    })
    ui.model.set!.mockReturnValueOnce(false)
    ui.dialog.select.mockResolvedValueOnce("free-tier").mockResolvedValueOnce("select").mockResolvedValueOnce(undefined)
    await expect(showProfiles(ctx)).resolves.toBeUndefined()

    expect(rpc.profileSelect).toHaveBeenCalledWith({ sessionID: "sess-1", profileID: "free-tier" })
    expect(ui.model.set).toHaveBeenCalledWith(
      { providerID: "antigravity-acp", modelID: "gemini-helium", variant: "high" },
      { recent: true },
    )
    const warnToast = findCall(ui.toast.show, (o) => {
      const opts = o as { message?: string; variant?: string }
      return opts.variant === "warning" && (opts.message?.includes("gemini-helium#high") ?? false)
    })
    expect(warnToast).toBeDefined()
  })

  it("fails open without blocking profile switch when profileModels rejects", async () => {
    const { ctx, ui, rpc } = makeContext({
      withModelSet: true,
      model: { providerID: "antigravity-acp", modelID: "gemini-4-neon", variant: "high" },
      rpc: {
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("pro"), profile("free-tier")] }),
        profileSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "pro" }),
        profileModels: vi.fn().mockRejectedValueOnce(new Error("probe timeout")),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("free-tier").mockResolvedValueOnce("select").mockResolvedValueOnce(undefined)
    await expect(showProfiles(ctx)).resolves.toBeUndefined()

    expect(rpc.profileSelect).toHaveBeenCalledWith({ sessionID: "sess-1", profileID: "free-tier" })
    expect(ui.model.set).not.toHaveBeenCalled()
    expect(ui.dialog.alert).not.toHaveBeenCalled()
  })

  it("auto-switches model when queueing an incompatible pending profile on Home", async () => {
    const h = host({
      withProviderUi: true,
      withModelSet: true,
      route: { type: "home" },
      model: { providerID: "antigravity-acp", modelID: "gemini-4-neon", variant: "high" },
      rpc: {
        status: vi.fn().mockResolvedValue({
          defaultProfile: profile("pro"),
          login: { signedIn: true, message: "ok" },
        }),
        profiles: vi.fn().mockResolvedValue({ profiles: [profile("pro"), profile("free-tier")] }),
        profileLoginStatus: vi.fn().mockResolvedValue({ signedIn: true, message: "ok" }),
        profileModels: vi.fn().mockResolvedValue(freeTierCatalog),
      },
    })
    h.ui.dialog.select.mockResolvedValueOnce("free-tier")
    await h.getRegistration()!.modelPickerAction!.run({ providerID: "antigravity-acp", modelID: "gemini-4-neon" })

    expect(h.pendingState.pendingProfileID).toBe("free-tier")
    expect(h.ui.model.set).toHaveBeenCalledWith(
      { providerID: "antigravity-acp", modelID: "gemini-helium", variant: "high" },
      { recent: true },
    )
    const switchToast = findCall(h.ui.toast.show, (o) => {
      const opts = o as { message?: string; variant?: string }
      return opts.variant === "info" &&
        opts.message === "Switched model from gemini-4-neon#high to gemini-helium#high because profile free-tier does not support gemini-4-neon."
    })
    expect(switchToast).toBeDefined()
  })
})
