// Purpose: Unit tests for src/tui/panels.ts covering the six dashboard areas (Accounts v3), Add account staging flow, deletion with default promotion, zero-account empty states, quota cache contract, setting provenance formatting, and manual login instruction quoting.
// Data & Logic Flow: vitest suites import pure exports and panel actions from ./panels with mocked v3 AntigravityDashboardRpc methods and host dialogs/toasts.
// Key Components: DASHBOARD_AREAS, formatAccountShortID, formatQuotaCacheState, formatResetStamp, quotaRows, formatSettingProvenance, buildManualLoginInstructions, dashboardMenuOptions, statusDescription, showAccounts, showAddAccount, showQuickAccountPicker, showReauth, showQuota, showStatus

import { describe, expect, it, vi } from "vitest"

type MockKeyHandler = (key: {
  name: string
  ctrl?: boolean
  meta?: boolean
  option?: boolean
  super?: boolean
  preventDefault: () => void
  stopPropagation: () => void
}) => void

const mockKeyboardHandlers: MockKeyHandler[] = []

vi.mock("@opentui/solid", () => ({
  useKeyboard: (handler: MockKeyHandler) => {
    mockKeyboardHandlers.push(handler)
  },
}))

vi.mock("@opentui/solid/jsx-dev-runtime", () => ({
  jsxDEV: (type: string, props: Record<string, unknown>) => ({ type, props }),
  Fragment: (props: { children?: unknown }) => props.children,
}))

import type { RpcClient } from "@opencode/client"
import type { AntigravityDashboardRpc } from "../plugin/dashboard-rpc"
import type { SettingView } from "../plugin/settings-service"
import {
  buildManualLoginInstructions,
  DASHBOARD_AREAS,
  dashboardMenuOptions,
  type DashboardContext,
  formatAccountShortID,
  formatDoctorReport,
  formatQuotaCacheState,
  formatResetStamp,
  formatSettingPromptDescription,
  formatSettingProvenance,
  paginateDoctorReport,
  quotaRows,
  showAccounts,
  showAddAccount,
  showDoctor,
  showQuickAccountPicker,
  showQuota,
  showReauth,
  showSettings,
  showStatus,
  statusDescription,
} from "./panels"

const now = 1_700_000_000_000
const UUID_A = "550e8400-e29b-41d4-a716-446655440000"
const UUID_B = "6ba7b810-9dad-41d1-80b4-00c04fd430c8"

function view(overrides: Partial<SettingView>): SettingView {
  return {
    key: "acp_idle_ms",
    effective: 600000,
    defaultValue: 600000,
    valueType: "number",
    provenance: "default",
    validation: "valid",
    channel: "spawn-env",
    applies: "spawn",
    editable: true,
    risk: "normal",
    restartPending: false,
    description: "ACP child idle timeout in milliseconds",
    ...overrides,
  }
}

describe("DASHBOARD_AREAS", () => {
  it("has six areas in the contracted order with Accounts label", () => {
    expect(DASHBOARD_AREAS).toHaveLength(6)
    expect(DASHBOARD_AREAS.map((area) => area.id)).toEqual([
      "status",
      "accounts",
      "quota",
      "settings",
      "doctor",
      "migrate",
    ])
    expect(DASHBOARD_AREAS.map((area) => area.label)).toEqual([
      "Status",
      "Accounts",
      "Quota",
      "Settings",
      "Doctor",
      "Migrate",
    ])
    for (const area of DASHBOARD_AREAS) {
      expect(typeof area.description).toBe("string")
      expect(area.description.length).toBeGreaterThan(0)
    }
    const migrateArea = DASHBOARD_AREAS.find((area) => area.id === "migrate")
    expect(migrateArea?.description).toContain("v3")
  })
})

describe("formatAccountShortID", () => {
  it("shortens lowercase UUIDv4 IDs to 8 chars and preserves legacy slugs", () => {
    expect(formatAccountShortID(UUID_A)).toBe("550e8400")
    expect(formatAccountShortID("free-tier")).toBe("free-tier")
    expect(formatAccountShortID("system")).toBe("system")
  })
})

describe("formatQuotaCacheState", () => {
  it("is fresh at age 0", () => {
    const state = formatQuotaCacheState(now, now)
    expect(state.fresh).toBe(true)
    expect(state.ageSeconds).toBe(0)
    expect(state.label).toContain("fresh")
    expect(state.label).toContain("60")
  })

  it("is fresh at age 59 seconds", () => {
    const state = formatQuotaCacheState(now - 59_000, now)
    expect(state.fresh).toBe(true)
    expect(state.ageSeconds).toBe(59)
  })

  it("is stale at age 60 seconds", () => {
    const state = formatQuotaCacheState(now - 60_000, now)
    expect(state.fresh).toBe(false)
    expect(state.ageSeconds).toBe(60)
    expect(state.label).toContain("60")
    expect(state.label).toContain("stale")
  })

  it("clamps negative ages to zero seconds and stays fresh", () => {
    const state = formatQuotaCacheState(now + 10_000, now)
    expect(state.fresh).toBe(true)
    expect(state.ageSeconds).toBe(0)
  })
})

describe("formatResetStamp", () => {
  it("formats a UTC stamp deterministically", () => {
    expect(formatResetStamp("2026-12-28T06:29:41Z", { timeZone: "UTC" })).toBe("resets 28 Dec 06:29")
  })

  it("formats midnight without the hour-24 quirk", () => {
    expect(formatResetStamp("2026-12-28T00:30:00Z", { timeZone: "UTC" })).toBe("resets 28 Dec 00:30")
  })

  it("returns reset time unknown for missing stamps", () => {
    expect(formatResetStamp(undefined)).toBe("reset time unknown")
    expect(formatResetStamp("")).toBe("reset time unknown")
  })

  it("passes through unparseable stamps verbatim", () => {
    expect(formatResetStamp("not-a-date")).toBe("resets at not-a-date")
  })
})

describe("quotaRows", () => {
  const buckets = [
    { label: "Weekly Limit Remaining", group: "Gemini Models", window: "weekly", remainingPercent: 95, resetsAt: "2026-12-28T06:29:41Z" },
    { label: "Five Hour Limit Remaining", group: "Gemini Models", window: "5h", remainingPercent: 100, resetsAt: "2026-12-24T09:44:44Z" },
    { label: "Weekly Limit Remaining", group: "Claude and GPT models", window: "weekly", remainingPercent: 50, resetsAt: "2026-12-27T01:36:41Z" },
    { label: "Five Hour Limit Remaining", group: "Claude and GPT models", window: "5h", remainingPercent: 100 },
  ]

  it("mirrors the agy usage shape: one header per model group separated by a blank line, 1w and 5h tiers with two decimals and countdown", () => {
    const fixedNow = Date.parse("2026-12-25T16:54:41Z")
    expect(quotaRows(buckets, { timeZone: "UTC", now: fixedNow })).toEqual([
      "Gemini Models",
      "  1w: 95.00% remaining, resets 28 Dec 06:29 (2d 13h 35m)",
      "  5h: 100.00% remaining, resets 24 Dec 09:44 (ready)",
      "",
      "Claude and GPT models",
      "  1w: 50.00% remaining, resets 27 Dec 01:36 (1d 8h 42m)",
      "  5h: 100.00% remaining, timer not started",
    ])
  })

  it("keeps consecutive rows under the same group header without leading or trailing blank lines", () => {
    const rows = quotaRows([buckets[0]!, buckets[1]!], { timeZone: "UTC" })
    expect(rows.filter((row) => !row.startsWith(" "))).toEqual(["Gemini Models"])
    expect(rows[0]).not.toBe("")
    expect(rows[rows.length - 1]).not.toBe("")
  })

  it("falls back to the bucket label as tier and marks unknown percents", () => {
    expect(quotaRows([{ label: "6-hour", remainingPercent: undefined, resetsAt: undefined }])).toEqual([
      "  6-hour: unknown remaining, reset time unknown",
    ])
  })

  it("reports timer not started for full buckets with empty or missing reset time and unknown for partial ones", () => {
    expect(
      quotaRows([
        { label: "5h", window: "5h", remainingPercent: 100, resetsAt: "" },
        { label: "5h", window: "5h", remainingPercent: 80, resetsAt: "" },
        { label: "5h", window: "5h", remainingPercent: 80 },
      ]),
    ).toEqual([
      "  5h: 100.00% remaining, timer not started",
      "  5h: 80.00% remaining, reset time unknown",
      "  5h: 80.00% remaining, reset time unknown",
    ])
  })

  it("handles empty and unloaded states", () => {
    expect(quotaRows([])).toEqual(["No quota buckets reported by agy usage."])
    expect(quotaRows(undefined)).toEqual(["Quota has not been loaded yet."])
  })
})

describe("formatSettingProvenance", () => {
  it("names the schema default origin without a path", () => {
    const result = formatSettingProvenance(view({ provenance: "default" }))
    expect(result).toContain("default")
    expect(result).toContain("schema default")
    expect(result).not.toContain("/")
  })

  it("names the user config path", () => {
    const result = formatSettingProvenance(
      view({ provenance: "user", sourcePath: "/tmp/cfg/antigravity.json" }),
    )
    expect(result).toContain("user")
    expect(result).toContain("/tmp/cfg/antigravity.json")
  })

  it("names the project path and marks it read-only", () => {
    const result = formatSettingProvenance(
      view({ provenance: "project", sourcePath: "/tmp/proj/.opencode/antigravity.json" }),
    )
    expect(result).toContain("project")
    expect(result).toContain("/tmp/proj/.opencode/antigravity.json")
    expect(result).toContain("read-only")
  })

  it("shows validation fallback status with its message", () => {
    const result = formatSettingProvenance(
      view({
        provenance: "user",
        validation: "invalid-fallback",
        validationMessage: "expected an integer between 50 and 95",
      }),
    )
    expect(result).toContain("invalid-fallback")
    expect(result).toContain("expected an integer between 50 and 95")
  })

  it("shows restart pending for spawn-time keys", () => {
    const result = formatSettingProvenance(view({ applies: "spawn", restartPending: true }))
    expect(result).toContain("restart")
  })

  it("never prints effective or secret values", () => {
    const result = formatSettingProvenance(
      view({ provenance: "user", effective: "sk-antigravity-secret-12345", sourcePath: "/tmp/cfg/antigravity.json" }),
    )
    expect(result).not.toContain("sk-antigravity-secret-12345")
    expect(result).not.toContain("effective")
  })
})

describe("buildManualLoginInstructions", () => {
  it("quotes a path with spaces and names the manual login command", () => {
    const result = buildManualLoginInstructions("work", "/tmp/my profile/home")
    expect(result).toContain(`HOME="/tmp/my profile/home" agy login --no-browser`)
    expect(result).toContain("work")
    expect(result).toContain("recheck")
  })

  it("quotes a path without spaces too", () => {
    const result = buildManualLoginInstructions("system", "/tmp/home")
    expect(result).toContain('HOME="/tmp/home" agy login --no-browser')
    expect(result).toContain("agy login --no-browser")
  })

  it("escapes shell metacharacters in a hostile home path", () => {
    const home = '/tmp/my "weird" $HOME `dir` \\end'
    const result = buildManualLoginInstructions("work", home)
    expect(result).toContain(
      `HOME="/tmp/my \\"weird\\" \\$HOME \\\`dir\\\` \\\\end" agy login --no-browser`,
    )
    expect(result).toContain("agy login --no-browser")
  })
})

describe("dashboardMenuOptions", () => {
  it("orders the six dashboard areas with live Status description and no raw home paths", () => {
    const options = dashboardMenuOptions({
      available: true,
      accountCount: 2,
      activeAccount: { id: "work", home: "/tmp/work-home", builtin: false, ownership: "plugin", currentDefault: false, accountEmail: "work@example.com" },
      defaultAccount: { id: "system", home: "/real/home", builtin: false, ownership: "plugin", currentDefault: true },
      login: { signedIn: true, message: "signed in", accountEmail: "work@example.com" },
    })
    expect(options.map((option) => option.value)).toEqual([
      "status",
      "accounts",
      "quota",
      "settings",
      "doctor",
      "migrate",
    ])
    expect(options.map((option) => option.title)).toEqual([
      "Status",
      "Accounts",
      "Quota",
      "Settings",
      "Doctor",
      "Migrate",
    ])
    expect(options[0]?.description).toContain("session: work@example.com (plugin)")
    expect(options[0]?.description).toContain("default: system (plugin)")
    expect(options[0]?.description).not.toContain("/tmp/work-home")
    expect(options[0]?.description).not.toContain("/real/home")
    expect(options[0]?.description).toContain("login: signed in")
    for (const area of DASHBOARD_AREAS) {
      if (area.id === "status") continue
      const option = options.find((entry) => entry.value === area.id)
      expect(option?.description).toBe(area.description)
    }
  })

  it("renders state unavailable in the Status option when status is unavailable", () => {
    const options = dashboardMenuOptions({ available: false })
    expect(options.find((option) => option.value === "status")?.description).toBe("state unavailable")
    expect(options).toHaveLength(6)
  })
})

describe("statusDescription", () => {
  it("returns state unavailable when available is false", () => {
    expect(statusDescription({ available: false })).toBe("state unavailable")
  })

  it("returns empty-state instructions when accountCount is 0", () => {
    const result = statusDescription({
      available: true,
      accountCount: 0,
    })
    expect(result).toContain("Add account...")
    expect(result.toLowerCase()).toContain("no account")
  })

  it("reports session account, global default, login state, and bench when present", () => {
    const result = statusDescription({
      available: true,
      accountCount: 2,
      activeAccount: { id: "work", home: "/tmp/work-home", builtin: false, ownership: "plugin", currentDefault: false },
      defaultAccount: { id: "system", home: "/real/home", builtin: false, ownership: "plugin", currentDefault: true },
      login: { signedIn: true, message: "signed in" },
      bench: { kind: "verification_required", message: "waiting for identity verification", appealUrl: "https://example.com/appeal" },
    })
    expect(result).toContain("session: work (plugin)")
    expect(result).toContain("default: system (plugin)")
    expect(result).not.toContain("/tmp/work-home")
    expect(result).not.toContain("/real/home")
    expect(result).toContain("login: signed in")
    expect(result).toContain("bench: verification_required: waiting for identity verification")
  })

  it("falls back to the default account as the session when no session account is bound", () => {
    const result = statusDescription({
      available: true,
      accountCount: 1,
      defaultAccount: { id: UUID_A, home: "/tmp/a-home", builtin: false, ownership: "plugin", currentDefault: true },
      login: { signedIn: false, message: "not signed in" },
    })
    expect(result).toContain("session: 550e8400 (plugin)")
    expect(result).toContain("default: 550e8400 (plugin)")
    expect(result).not.toContain("/tmp/a-home")
    expect(result).toContain("login: not signed in")
    expect(result).not.toContain("bench")
  })
})

describe("formatDoctorReport", () => {
  it("formats diagnostics, staleness timestamp, appeal URLs, and copy-only footer without raw home paths", () => {
    const output = formatDoctorReport(
      {
        agy: { path: "/usr/bin/agy", reachable: true, version: "1.6.0" },
        acp: { available: true, capabilities: ["tools", "forms"] },
        activeProfile: { id: "work", home: "/tmp/work-home", ownership: "plugin" },
        benches: [{ profileID: "work", record: { kind: "license_required", message: "license rejected", appealUrl: "https://example.com/appeal", recordedAt: new Date(now).toISOString() } }],
        config: {
          usable: true,
          diagnostics: [{ code: "legacy-key", key: "google_search", source: "user", path: "/tmp/cfg/antigravity.json", message: "obsolete native key", severity: "warning" }],
          ignoredKeys: [{ key: "foo", source: "project", path: "/tmp/proj/antigravity.json", reason: "user-only" }],
          provenance: {},
        },
        deid: {
          integration: false,
          mode: "partial",
          active: false,
          vaultDetected: false,
          vaultReadable: false,
          hooks: [],
          diagnostics: [],
          strict: {
            denyRulesArmed: false,
            mediaListSource: "off",
            mediaExtensionCount: 0,
            inboundScan: "off",
          },
        },
        migrationBackups: [],
        legacyArtifacts: ["/tmp/cfg/antigravity-logs"],
        compaction: {
          configured: "85%",
          bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 },
          diagnostic: "override clamped",
        },
        toolParts: { mode: "narration", narration: "summary" },
        expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [] },
        staleSessionMappings: [],
        renameWarnings: [],
        incidents: [{ scope: "runtime", message: "spawn warning", appealUrl: "https://example.com/incident" }],
      },
      now,
    )
    expect(output).toContain("Antigravity doctor")
    expect(output).toContain(new Date(now).toISOString())
    expect(output).toContain("static until refreshed")
    expect(output).toContain("agy: /usr/bin/agy")
    expect(output).toContain("reachable")
    expect(output).toContain("ACP: available (tools, forms)")
    expect(output).toContain("Active account: work (plugin)")
    expect(output).not.toContain("/tmp/work-home")
    expect(output).toContain("Bench on work: license_required")
    expect(output).toContain("https://example.com/appeal")
    expect(output).toContain("Config diagnostic: legacy-key")
    expect(output).toContain("(key: google_search)")
    expect(output).toContain("Ignored key: foo (project)")
    expect(output).toContain("Compaction: override clamped")
    expect(output).toContain("Legacy artifact: /tmp/cfg/antigravity-logs")
    expect(output).toContain("Incident (runtime): spawn warning")
    expect(output).toContain("https://example.com/incident")
    expect(output).toContain("copy-only")
    expect(output).toContain("Tool exposure: disabled")
  })

  it("states staleness even when no timestamp is provided", () => {
    const output = formatDoctorReport({
      agy: { path: "agy", reachable: false, error: "agy binary not found" },
      acp: { available: false, capabilities: [], error: "no ACP capability detected" },
      activeProfile: undefined,
      benches: [],
      config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
      deid: {
        integration: false,
        mode: "partial",
        active: false,
        vaultDetected: false,
        vaultReadable: false,
        hooks: [],
        diagnostics: [],
        strict: {
          denyRulesArmed: false,
          mediaListSource: "off",
          mediaExtensionCount: 0,
          inboundScan: "off",
        },
      },
      migrationBackups: [],
      legacyArtifacts: [],
      compaction: { configured: "85%", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
      toolParts: { mode: "narration", narration: "summary" },
      expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [] },
      staleSessionMappings: [],
      renameWarnings: [],
      incidents: [],
    })
    expect(output).toContain("Antigravity doctor")
    expect(output).toContain("static until refreshed")
    expect(output).toContain("not reachable")
    expect(output).toContain("copy-only")
  })
})

describe("paginateDoctorReport", () => {
  it("returns single-page reports unchanged with no page indicator", () => {
    const content = [
      "Antigravity doctor",
      "Snapshot is static until refreshed.",
      "",
      "agy: agy - reachable",
      "ACP: available",
    ].join("\n")
    const slice = paginateDoctorReport(content, 0, 14)
    expect(slice.text).toBe(content)
    expect(slice.page).toBe(0)
    expect(slice.pageCount).toBe(1)
    expect(slice.indicator).toBeUndefined()
  })

  it("splits long reports into pages while preserving title and staleness header on every page", () => {
    const content = [
      "Antigravity doctor",
      `Snapshot collected at ${new Date(now).toISOString()}; static until refreshed.`,
      "",
      "line 1",
      "line 2",
      "line 3",
      "line 4",
      "line 5",
    ].join("\n")

    const page1 = paginateDoctorReport(content, 0, 2)
    expect(page1.page).toBe(0)
    expect(page1.pageCount).toBe(3)
    expect(page1.indicator).toBe("Page 1 of 3 (lines 1-2 of 5)")
    expect(page1.text).toContain("Antigravity doctor")
    expect(page1.text).toContain("static until refreshed.")
    expect(page1.text).toContain("line 1\nline 2")
    expect(page1.text).not.toContain("line 5")

    const page3 = paginateDoctorReport(content, 99, 2)
    expect(page3.page).toBe(2)
    expect(page3.indicator).toBe("Page 3 of 3 (lines 5-5 of 5)")
    expect(page3.text).toContain("line 5")
    expect(page3.text).not.toContain("line 1")
  })
})

function makePanelHarness(overrides: {
  rpc?: Partial<Record<keyof RpcClient<typeof AntigravityDashboardRpc>, ReturnType<typeof vi.fn>>>
  currentSessionID?: string
  pendingAccountID?: string
  now?: () => number
  onQuotaUpdated?: DashboardContext["onQuotaUpdated"]
} = {}) {
  const rpc = {
    status: vi.fn(),
    accounts: vi.fn(),
    accountAddStart: vi.fn(),
    accountAddComplete: vi.fn(),
    accountAddCancel: vi.fn(),
    accountReauthStart: vi.fn(),
    accountReauthComplete: vi.fn(),
    accountLoginStatus: vi.fn(),
    accountSelect: vi.fn(),
    accountSetDefault: vi.fn(),
    accountDelete: vi.fn(),
    accountRetryAfterReview: vi.fn(),
    accountModels: vi.fn(),
    quotaGet: vi.fn(),
    settingsList: vi.fn(),
    settingsSave: vi.fn(),
    migrate: vi.fn(),
    doctor: vi.fn(),
    ...overrides.rpc,
  }
  const ui = {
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
  }
  let pending = overrides.pendingAccountID
  const pendingProfile = {
    get: vi.fn(() => pending),
    set: vi.fn((id: string | undefined) => { pending = id }),
  }
  const onStateChanged = vi.fn()
  const ctx: DashboardContext = {
    rpc: rpc as unknown as RpcClient<typeof AntigravityDashboardRpc>,
    ui: ui as unknown as DashboardContext["ui"],
    location: { directory: "/tmp/panels-test" },
    currentSessionID: overrides.currentSessionID,
    now: overrides.now,
    pendingProfile,
    onStateChanged,
    onQuotaUpdated: overrides.onQuotaUpdated,
  }
  return { ctx, rpc, ui, pendingProfile, onStateChanged }
}

function makeAccount(
  id: string,
  overrides: {
    home?: string
    builtin?: boolean
    ownership?: "builtin" | "plugin" | "user"
    currentDefault?: boolean
    bench?: { kind: "tos_disabled" | "verification_required" | "license_required"; message: string; appealUrl?: string }
    accountEmail?: string
  } = {},
) {
  return {
    id,
    home: overrides.home ?? `/tmp/${id}-home`,
    builtin: overrides.builtin ?? false,
    ownership: overrides.ownership ?? "plugin",
    currentDefault: overrides.currentDefault ?? false,
    ...(overrides.bench !== undefined ? { bench: overrides.bench } : {}),
    ...(overrides.accountEmail !== undefined ? { accountEmail: overrides.accountEmail } : {}),
  }
}

describe("showAddAccount (staging login flow)", () => {
  it("calls accountAddStart -> prompts code -> calls accountAddComplete and shows added toast", async () => {
    const { ctx, rpc, ui, onStateChanged } = makePanelHarness({
      rpc: {
        accountAddStart: vi.fn().mockResolvedValueOnce({
          ok: true,
          pendingID: "stage-1",
          url: "https://accounts.google.com/o/oauth2/auth?add=1",
          message: "open url",
        }),
        accountAddComplete: vi.fn().mockResolvedValueOnce({
          ok: true,
          accountID: UUID_A,
          action: "added",
          accountEmail: "alice@example.com",
          message: "added",
        }),
      },
    })
    ui.dialog.prompt.mockResolvedValueOnce("auth-code-1")

    await showAddAccount(ctx)

    expect(rpc.accountAddStart).toHaveBeenCalledWith({})
    expect(ui.dialog.alert).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining("https://accounts.google.com/o/oauth2/auth?add=1"),
    }))
    expect(rpc.accountAddComplete).toHaveBeenCalledWith({ pendingID: "stage-1", code: "auth-code-1" })
    expect(onStateChanged).toHaveBeenCalledTimes(1)
    expect(ui.toast.show).toHaveBeenCalledWith(expect.objectContaining({
      title: "Account added",
      message: expect.stringContaining("alice@example.com"),
      variant: "success",
    }))
  })

  it("distinguishes duplicate account refresh toast from newly added account", async () => {
    const { ctx, rpc, ui, onStateChanged } = makePanelHarness({
      rpc: {
        accountAddStart: vi.fn().mockResolvedValueOnce({
          ok: true,
          pendingID: "stage-2",
          url: "https://accounts.google.com/o/oauth2/auth?add=2",
          message: "open url",
        }),
        accountAddComplete: vi.fn().mockResolvedValueOnce({
          ok: true,
          accountID: UUID_A,
          action: "refreshed",
          accountEmail: "alice@example.com",
          message: "refreshed",
        }),
      },
    })
    ui.dialog.prompt.mockResolvedValueOnce("auth-code-2")

    await showAddAccount(ctx)

    expect(onStateChanged).toHaveBeenCalledTimes(1)
    expect(ui.toast.show).toHaveBeenCalledWith(expect.objectContaining({
      title: "Account refreshed",
      message: expect.stringContaining("alice@example.com"),
      variant: "success",
    }))
  })

  it("falls back to short UUID label when email is missing on add completion", async () => {
    const { ctx, rpc, ui } = makePanelHarness({
      rpc: {
        accountAddStart: vi.fn().mockResolvedValueOnce({
          ok: true,
          pendingID: "stage-3",
          url: "https://accounts.google.com/o/oauth2/auth?add=3",
          message: "open url",
        }),
        accountAddComplete: vi.fn().mockResolvedValueOnce({
          ok: true,
          accountID: UUID_A,
          action: "added",
          message: "added",
        }),
      },
    })
    ui.dialog.prompt.mockResolvedValueOnce("auth-code-3")

    await showAddAccount(ctx)

    expect(rpc.accountAddComplete).toHaveBeenCalledWith({ pendingID: "stage-3", code: "auth-code-3" })
    const lastToast = ui.toast.show.mock.calls.at(-1)?.[0] as { message?: string }
    expect(lastToast.message).toContain("550e8400")
    expect(lastToast.message).not.toContain(UUID_A)
  })

  it("surfaces failure alert without calling accountAddComplete when start fails or returns no URL", async () => {
    const { ctx, rpc, ui, onStateChanged } = makePanelHarness({
      rpc: {
        accountAddStart: vi.fn().mockResolvedValueOnce({
          ok: false,
          message: "failed to capture sign-in URL",
        }),
      },
    })

    await showAddAccount(ctx)

    expect(rpc.accountAddComplete).not.toHaveBeenCalled()
    expect(onStateChanged).not.toHaveBeenCalled()
    expect(ui.dialog.alert).toHaveBeenCalledWith(expect.objectContaining({
      title: "Add account failed",
      message: expect.stringContaining("failed to capture sign-in URL"),
    }))
  })

  it("calls accountAddCancel when the authorization code prompt is cancelled or empty", async () => {
    const { ctx, rpc, ui } = makePanelHarness({
      rpc: {
        accountAddStart: vi.fn()
          .mockResolvedValueOnce({
            ok: true,
            pendingID: "stage-cancel-1",
            url: "https://accounts.google.com/o/oauth2/auth?c=1",
            message: "open url",
          })
          .mockResolvedValueOnce({
            ok: true,
            pendingID: "stage-cancel-2",
            url: "https://accounts.google.com/o/oauth2/auth?c=2",
            message: "open url",
          }),
        accountAddCancel: vi.fn().mockResolvedValue({ ok: true }),
      },
    })
    ui.dialog.prompt.mockResolvedValueOnce(undefined).mockResolvedValueOnce("")

    expect(await showAddAccount(ctx)).toBeUndefined()
    expect(await showAddAccount(ctx)).toBeUndefined()
    expect(rpc.accountAddCancel).toHaveBeenNthCalledWith(1, { pendingID: "stage-cancel-1" })
    expect(rpc.accountAddCancel).toHaveBeenNthCalledWith(2, { pendingID: "stage-cancel-2" })
    expect(rpc.accountAddComplete).not.toHaveBeenCalled()
  })
})

describe("showReauth (single-stage + overwrite)", () => {
  it("runs single-stage re-auth and notifies state change on success", async () => {
    const { ctx, rpc, ui, onStateChanged } = makePanelHarness({
      rpc: {
        accountReauthStart: vi.fn().mockResolvedValueOnce({
          ok: true,
          message: "ready",
          url: "https://accounts.google.com/o/oauth2/auth?x=1",
        }),
        accountReauthComplete: vi.fn().mockResolvedValueOnce({
          ok: true,
          message: "signed in",
          accountEmail: "new@example.com",
        }),
      },
    })
    ui.dialog.prompt.mockResolvedValueOnce("auth-code")

    await showReauth(ctx, "work")

    expect(rpc.accountReauthStart).toHaveBeenCalledWith({ accountID: "work" })
    expect(rpc.accountReauthComplete).toHaveBeenCalledWith({ accountID: "work", code: "auth-code" })
    expect(ui.dialog.confirm).not.toHaveBeenCalled()
    expect(onStateChanged).toHaveBeenCalledTimes(1)
    expect(ui.toast.show).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }))
  })

  it("asks confirmation before overwriting an already-signed-in account and retries with force: true", async () => {
    const { ctx, rpc, ui, onStateChanged } = makePanelHarness({
      rpc: {
        accountReauthStart: vi.fn()
          .mockResolvedValueOnce({
            ok: true,
            message: "already signed in",
            alreadySignedIn: true,
            accountEmail: "old@example.com",
          })
          .mockResolvedValueOnce({
            ok: true,
            message: "ready",
            url: "https://accounts.google.com/o/oauth2/auth?overwrite=1",
          }),
        accountReauthComplete: vi.fn().mockResolvedValueOnce({
          ok: true,
          message: "signed in",
          accountEmail: "replacement@example.com",
        }),
      },
    })
    ui.dialog.confirm.mockResolvedValueOnce(true)
    ui.dialog.prompt.mockResolvedValueOnce("overwrite-code")

    await showReauth(ctx, "work")

    expect(rpc.accountReauthStart).toHaveBeenNthCalledWith(1, { accountID: "work" })
    expect(rpc.accountReauthStart).toHaveBeenNthCalledWith(2, { accountID: "work", force: true })
    expect(rpc.accountReauthComplete).toHaveBeenCalledWith({ accountID: "work", code: "overwrite-code" })
    expect(onStateChanged).toHaveBeenCalledTimes(1)
    const lastToast = ui.toast.show.mock.calls.at(-1)?.[0] as { message?: string; variant?: string }
    expect(lastToast.variant).toBe("success")
    expect(lastToast.message).toContain("replacement@example.com")
  })
})

describe("showAccounts (Accounts UI, no Create/Rename, zero-account empty state, default promotion)", () => {
  it("lists Accounts with Add account..., hides Create profile and Rename, and steps back on ESC", async () => {
    const { ctx, rpc, ui } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        accounts: vi.fn().mockResolvedValue({
          accounts: [
            makeAccount("system", { currentDefault: true, accountEmail: "def@example.com" }),
            makeAccount("work", {
              accountEmail: "work@example.com",
              bench: { kind: "verification_required", message: "verify identity", appealUrl: "https://example.com/appeal" },
            }),
          ],
        }),
      },
    })
    ui.dialog.select
      .mockResolvedValueOnce("work")
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)

    await showAccounts(ctx)

    expect(ui.dialog.select).toHaveBeenCalledTimes(3)
    expect(rpc.accounts).toHaveBeenCalledTimes(2)
    const firstList = ui.dialog.select.mock.calls[0]?.[0] as {
      title: string
      options: Array<{ title: string; value: string; description?: string }>
      actions?: Array<{ bind: string; title: string }>
    }
    expect(firstList.title).toBe("Accounts")
    expect(firstList.options.some((opt) => opt.title === "Add account...")).toBe(true)
    expect(firstList.options.some((opt) => opt.title.includes("Create profile"))).toBe(false)
    expect(firstList.actions?.some((a) => a.title.includes("Create profile"))).toBe(false)
    const workOption = firstList.options.find((opt) => opt.value === "work")
    expect(workOption?.title).toContain("benched")
    expect(workOption?.title).toContain("work@example.com")
    expect(workOption?.description).toContain("[plugin]")
    expect(workOption?.description).toContain("verification_required")
    expect(workOption?.description).not.toContain("/tmp/work-home")

    const actionMenu = ui.dialog.select.mock.calls[1]?.[0] as {
      title: string
      options: Array<{ title: string; value: string }>
    }
    expect(actionMenu.title).toBe("Account work@example.com")
    expect(actionMenu.options.map((o) => o.title)).toEqual([
      "Use for this session",
      "Set default",
      "Re-auth",
      "Retry after review",
      "Delete",
      "Back",
    ])
    expect(actionMenu.options.some((o) => o.value === "rename")).toBe(false)
  })

  it("hides Retry after review when account is not benched", async () => {
    const { ctx, rpc, ui } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        accounts: vi.fn().mockResolvedValue({
          accounts: [makeAccount("work", { accountEmail: "work@example.com" })],
        }),
      },
    })
    ui.dialog.select
      .mockResolvedValueOnce("work")
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)

    await showAccounts(ctx)

    const actionMenu = ui.dialog.select.mock.calls[1]?.[0] as {
      options: Array<{ title: string; value: string }>
    }
    expect(actionMenu.options.map((o) => o.value)).toEqual([
      "select",
      "set-default",
      "reauth",
      "delete",
      "back",
    ])
  })

  it("shows explicit empty state instructing user to select Add account... when 0 accounts exist", async () => {
    const { ctx, rpc, ui } = makePanelHarness({
      rpc: {
        accounts: vi.fn().mockResolvedValueOnce({ accounts: [] }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce(undefined)

    await showAccounts(ctx)

    const firstList = ui.dialog.select.mock.calls[0]?.[0] as {
      title: string
      options: Array<{ title: string; value: string; description?: string }>
    }
    expect(firstList.title).toBe("Accounts")
    expect(firstList.options).toHaveLength(1)
    expect(firstList.options[0]?.title).toBe("Add account...")
    expect(firstList.options[0]?.description).toContain("No Antigravity accounts configured")
    expect(firstList.options[0]?.description).toContain("Add account...")
  })

  it("shows toast naming newDefaultEmail when deleting the default account", async () => {
    const { ctx, rpc, ui, onStateChanged } = makePanelHarness({
      rpc: {
        accounts: vi.fn().mockResolvedValue({
          accounts: [
            makeAccount(UUID_A, { currentDefault: true, accountEmail: "first@example.com" }),
            makeAccount(UUID_B, { accountEmail: "second@example.com" }),
          ],
        }),
        accountDelete: vi.fn().mockResolvedValueOnce({
          deleted: true,
          clearedSessions: ["sess-1"],
          homeStatus: "removed",
          newDefaultAccountID: UUID_B,
          newDefaultEmail: "second@example.com",
        }),
      },
    })
    ui.dialog.select
      .mockResolvedValueOnce(UUID_A)
      .mockResolvedValueOnce("delete")
      .mockResolvedValueOnce(undefined)
    ui.dialog.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(true)

    await showAccounts(ctx)

    expect(rpc.accountDelete).toHaveBeenCalledWith({ accountID: UUID_A, deleteHome: true })
    expect(onStateChanged).toHaveBeenCalledTimes(1)
    const toast = ui.toast.show.mock.calls.at(-1)?.[0] as { message?: string; variant?: string }
    expect(toast.variant).toBe("success")
    expect(toast.message).toContain("second@example.com")
    // Raw home path is allowed in the second delete confirmation dialog.
    const secondConfirm = ui.dialog.confirm.mock.calls[1]?.[0] as { message?: string }
    expect(secondConfirm.message).toContain(`/tmp/${UUID_A}-home`)
  })

  it("falls back to short ID when newDefaultEmail is absent after deleting default", async () => {
    const { ctx, rpc, ui } = makePanelHarness({
      rpc: {
        accounts: vi.fn().mockResolvedValue({
          accounts: [
            makeAccount(UUID_A, { currentDefault: true, ownership: "user" }),
            makeAccount(UUID_B),
          ],
        }),
        accountDelete: vi.fn().mockResolvedValueOnce({
          deleted: true,
          clearedSessions: [],
          homeStatus: "not-owned",
          newDefaultAccountID: UUID_B,
        }),
      },
    })
    ui.dialog.select
      .mockResolvedValueOnce(UUID_A)
      .mockResolvedValueOnce("delete")
      .mockResolvedValueOnce(undefined)
    ui.dialog.confirm.mockResolvedValueOnce(true)

    await showAccounts(ctx)

    const toast = ui.toast.show.mock.calls.at(-1)?.[0] as { message?: string }
    expect(toast.message).toContain("6ba7b810")
    expect(toast.message).not.toContain(UUID_B)
  })

  it("notifies onStateChanged({ accountCount: 0 }) immediately when deleting the last account", async () => {
    const { ctx, rpc, ui, onStateChanged } = makePanelHarness({
      rpc: {
        accounts: vi.fn().mockResolvedValue({
          accounts: [makeAccount(UUID_A, { currentDefault: true, ownership: "plugin" })],
        }),
        accountDelete: vi.fn().mockResolvedValueOnce({
          deleted: true,
          clearedSessions: [],
          homeStatus: "retained",
        }),
      },
    })
    ui.dialog.select
      .mockResolvedValueOnce(UUID_A)
      .mockResolvedValueOnce("delete")
      .mockResolvedValueOnce(undefined)
    ui.dialog.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false)

    await showAccounts(ctx)

    expect(rpc.accountDelete).toHaveBeenCalledWith({ accountID: UUID_A, deleteHome: false })
    expect(onStateChanged).toHaveBeenCalledWith({ accountCount: 0 })
  })

  it("queues a pending account on Home without calling accountSelect, then clears it", async () => {
    const { ctx, rpc, ui, pendingProfile, onStateChanged } = makePanelHarness({
      currentSessionID: undefined,
      rpc: {
        accounts: vi.fn().mockResolvedValue({
          accounts: [
            makeAccount("system", { currentDefault: true }),
            makeAccount("work", { accountEmail: "work@example.com" }),
          ],
        }),
      },
    })
    ui.dialog.select
      .mockResolvedValueOnce("work")
      .mockResolvedValueOnce("select")
      .mockImplementationOnce(async (opts: { actions?: Array<{ bind: string; title: string; onTrigger: () => void }> }) => {
        opts.actions?.find((action) => action.title === "Clear pending account")?.onTrigger()
        return undefined
      })
      .mockResolvedValueOnce(undefined)

    await showAccounts(ctx)

    expect(rpc.accountSelect).not.toHaveBeenCalled()
    expect(pendingProfile.set).toHaveBeenNthCalledWith(1, "work")
    expect(pendingProfile.set).toHaveBeenNthCalledWith(2, undefined)
    expect(onStateChanged).toHaveBeenCalledTimes(2)
    expect(ui.dialog.clear).toHaveBeenCalledTimes(1)
  })

  it("refuses queuing a benched account on Home with stored message and appeal URL", async () => {
    const { ctx, rpc, ui, pendingProfile, onStateChanged } = makePanelHarness({
      currentSessionID: undefined,
      rpc: {
        accounts: vi.fn().mockResolvedValue({
          accounts: [
            makeAccount("system", { currentDefault: true }),
            makeAccount("work", {
              bench: { kind: "tos_disabled", message: "account suspended", appealUrl: "https://example.com/tos-appeal" },
            }),
          ],
        }),
      },
    })
    ui.dialog.select
      .mockResolvedValueOnce("work")
      .mockResolvedValueOnce("select")
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)

    await showAccounts(ctx)

    expect(rpc.accountSelect).not.toHaveBeenCalled()
    expect(pendingProfile.set).not.toHaveBeenCalled()
    expect(onStateChanged).not.toHaveBeenCalled()
    const alert = ui.dialog.alert.mock.calls[0]?.[0] as { title?: string; message?: string }
    expect(alert.title).toBe("Account selection refused")
    expect(alert.message).toContain("tos_disabled")
    expect(alert.message).toContain("account suspended")
    expect(alert.message).toContain("https://example.com/tos-appeal")
  })
})

describe("showStatus (view-only dialog, zero-account empty state, r/x/esc)", () => {
  it("displays explicit empty state instructing user to select Add account... when accountCount is 0", async () => {
    mockKeyboardHandlers.length = 0
    const { ctx, rpc, ui } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          accountCount: 0,
        }),
      },
    })
    let rendered = ""
    ui.dialog.show.mockImplementationOnce((render: () => unknown, onClose?: () => void) => {
      rendered = JSON.stringify(render())
      onClose?.()
    })

    await showStatus(ctx)

    expect(rpc.status).toHaveBeenCalledWith({ sessionID: "sess-1" })
    expect(rendered).toContain("No Antigravity accounts configured")
    expect(rendered).toContain("Add account...")
    expect(rendered).not.toContain("x retry after review")
  })

  it("displays accountEmail and refreshes on r with force: true without opening dialog.select", async () => {
    mockKeyboardHandlers.length = 0
    const { ctx, rpc, ui } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        status: vi.fn()
          .mockResolvedValueOnce({
            accountCount: 1,
            defaultAccount: makeAccount("system", { currentDefault: true }),
            login: { signedIn: true, message: "signed in", accountEmail: "me@example.com" },
          })
          .mockResolvedValueOnce({
            accountCount: 1,
            defaultAccount: makeAccount("system", { currentDefault: true }),
            login: { signedIn: true, message: "signed in (fresh)", accountEmail: "fresh@example.com" },
          }),
      },
    })

    const renderedTexts: string[] = []
    ui.dialog.show
      .mockImplementationOnce((render: () => unknown) => {
        mockKeyboardHandlers.length = 0
        renderedTexts.push(JSON.stringify(render()))
        mockKeyboardHandlers[0]!({ name: "r", preventDefault: vi.fn(), stopPropagation: vi.fn() })
      })
      .mockImplementationOnce((render: () => unknown, onClose?: () => void) => {
        renderedTexts.push(JSON.stringify(render()))
        onClose?.()
      })

    await showStatus(ctx)

    expect(ui.dialog.select).not.toHaveBeenCalled()
    expect(ui.dialog.set).toHaveBeenCalledWith({ size: "medium", centered: false })
    expect(renderedTexts[0]).toContain("me@example.com")
    expect(renderedTexts[0]).toContain("r refresh   esc close")
    expect(renderedTexts[1]).toContain("fresh@example.com")
    expect(rpc.status).toHaveBeenNthCalledWith(1, { sessionID: "sess-1" })
    expect(rpc.status).toHaveBeenNthCalledWith(2, { sessionID: "sess-1", force: true })
  })

  it("offers Retry after review via x when benched and notifies state change", async () => {
    mockKeyboardHandlers.length = 0
    const { ctx, rpc, ui, onStateChanged } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        status: vi.fn()
          .mockResolvedValueOnce({
            accountCount: 2,
            activeAccount: makeAccount("work"),
            defaultAccount: makeAccount("system", { currentDefault: true }),
            login: { signedIn: true, message: "ok" },
            bench: { kind: "verification_required", message: "verify" },
          })
          .mockResolvedValueOnce({
            accountCount: 2,
            activeAccount: makeAccount("work"),
            defaultAccount: makeAccount("system", { currentDefault: true }),
            login: { signedIn: true, message: "ok" },
          }),
        accountRetryAfterReview: vi.fn().mockResolvedValueOnce({ ok: true }),
      },
    })
    ui.dialog.show
      .mockImplementationOnce((render: () => unknown) => {
        mockKeyboardHandlers.length = 0
        expect(JSON.stringify(render())).toContain("x retry after review")
        mockKeyboardHandlers[0]!({ name: "x", preventDefault: vi.fn(), stopPropagation: vi.fn() })
      })
      .mockImplementationOnce((render: () => unknown, onClose?: () => void) => {
        expect(JSON.stringify(render())).not.toContain("x retry after review")
        onClose?.()
      })
    ui.dialog.confirm.mockResolvedValueOnce(true)

    await showStatus(ctx)

    expect(rpc.accountRetryAfterReview).toHaveBeenCalledWith({ accountID: "work" })
    expect(onStateChanged).toHaveBeenCalledTimes(1)
    expect(rpc.status).toHaveBeenNthCalledWith(2, { sessionID: "sess-1", force: true })
  })

  it("offers Retry after review via x when only defaultAccount is returned and benched", async () => {
    mockKeyboardHandlers.length = 0
    const { ctx, rpc, ui, onStateChanged } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        status: vi.fn()
          .mockResolvedValueOnce({
            accountCount: 1,
            defaultAccount: makeAccount("system", { currentDefault: true }),
            login: { signedIn: true, message: "ok" },
            bench: { kind: "tos_disabled", message: "suspended" },
          })
          .mockResolvedValueOnce({
            accountCount: 1,
            defaultAccount: makeAccount("system", { currentDefault: true }),
            login: { signedIn: true, message: "ok" },
          }),
        accountRetryAfterReview: vi.fn().mockResolvedValueOnce({ ok: true }),
      },
    })
    ui.dialog.show
      .mockImplementationOnce((render: () => unknown) => {
        mockKeyboardHandlers.length = 0
        expect(JSON.stringify(render())).toContain("x retry after review")
        mockKeyboardHandlers[0]!({ name: "x", preventDefault: vi.fn(), stopPropagation: vi.fn() })
      })
      .mockImplementationOnce((render: () => unknown, onClose?: () => void) => {
        expect(JSON.stringify(render())).not.toContain("x retry after review")
        onClose?.()
      })
    ui.dialog.confirm.mockResolvedValueOnce(true)

    await showStatus(ctx)

    expect(ui.dialog.confirm).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining("default account system"),
    }))
    expect(rpc.accountRetryAfterReview).toHaveBeenCalledWith({ accountID: "system" })
    expect(onStateChanged).toHaveBeenCalledTimes(1)
    expect(rpc.status).toHaveBeenNthCalledWith(2, { sessionID: "sess-1", force: true })
  })
})

describe("showQuota (view-only dialog with r/s/esc)", () => {
  it("renders view-only quota via dialog.show and refreshes on r without opening dialog.select", async () => {
    mockKeyboardHandlers.length = 0
    const { ctx, rpc, ui } = makePanelHarness({
      currentSessionID: "sess-1",
      now: () => now,
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          accountCount: 1,
          defaultAccount: makeAccount("system", { currentDefault: true, accountEmail: "me@example.com" }),
          login: { signedIn: true, message: "ok", accountEmail: "me@example.com" },
        }),
        quotaGet: vi.fn()
          .mockResolvedValueOnce({
            ok: true,
            accountID: "system",
            buckets: [{ label: "Weekly", group: "Gemini Models", window: "weekly", remainingPercent: 80 }],
            fetchedAt: now,
          })
          .mockResolvedValueOnce({
            ok: true,
            accountID: "system",
            buckets: [{ label: "Weekly", group: "Gemini Models", window: "weekly", remainingPercent: 75 }],
            fetchedAt: now + 1_000,
          }),
      },
    })

    const renderedTexts: string[] = []
    ui.dialog.show
      .mockImplementationOnce((render: () => unknown) => {
        mockKeyboardHandlers.length = 0
        renderedTexts.push(JSON.stringify(render()))
        mockKeyboardHandlers[0]!({ name: "r", preventDefault: vi.fn(), stopPropagation: vi.fn() })
      })
      .mockImplementationOnce((render: () => unknown, onClose?: () => void) => {
        renderedTexts.push(JSON.stringify(render()))
        onClose?.()
      })

    await showQuota(ctx)

    expect(ui.dialog.select).not.toHaveBeenCalled()
    expect(ui.dialog.clear).toHaveBeenCalledTimes(1)
    expect(ui.dialog.set).toHaveBeenCalledWith({ size: "medium", centered: false })
    expect(renderedTexts[0]).toContain("80.00%")
    expect(renderedTexts[0]).toContain("r refresh   s switch account   esc close")
    expect(renderedTexts[1]).toContain("75.00%")
    expect(rpc.quotaGet).toHaveBeenNthCalledWith(1, { accountID: "system", force: false })
    expect(rpc.quotaGet).toHaveBeenNthCalledWith(2, { accountID: "system", force: true })
  })

  it("switches account on s key without calling accountSelect", async () => {
    mockKeyboardHandlers.length = 0
    const { ctx, rpc, ui } = makePanelHarness({
      currentSessionID: "sess-1",
      now: () => now,
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          accountCount: 2,
          defaultAccount: makeAccount("system", { currentDefault: true }),
          login: { signedIn: true, message: "ok" },
        }),
        accounts: vi.fn().mockResolvedValueOnce({
          accounts: [makeAccount("system", { currentDefault: true }), makeAccount("work")],
        }),
        quotaGet: vi.fn()
          .mockResolvedValueOnce({ ok: true, accountID: "system", buckets: [], fetchedAt: now })
          .mockResolvedValueOnce({ ok: true, accountID: "work", buckets: [{ label: "5h", window: "5h", remainingPercent: 99 }], fetchedAt: now + 1_000 }),
      },
    })
    ui.dialog.show
      .mockImplementationOnce((render: () => unknown) => {
        mockKeyboardHandlers.length = 0
        render()
        mockKeyboardHandlers[0]!({ name: "s", preventDefault: vi.fn(), stopPropagation: vi.fn() })
      })
      .mockImplementationOnce((render: () => unknown, onClose?: () => void) => {
        expect(JSON.stringify(render())).toContain("99.00%")
        onClose?.()
      })
    ui.dialog.select.mockResolvedValueOnce("work")

    await showQuota(ctx)

    expect(rpc.accountSelect).not.toHaveBeenCalled()
    expect(rpc.quotaGet).toHaveBeenNthCalledWith(1, { accountID: "system", force: false })
    expect(rpc.quotaGet).toHaveBeenNthCalledWith(2, { accountID: "work", force: false })
  })

  it("emits onQuotaUpdated with accountID snapshots on ok responses and skips failures", async () => {
    mockKeyboardHandlers.length = 0
    const onQuotaUpdated = vi.fn()
    const { ctx, ui } = makePanelHarness({
      currentSessionID: "sess-1",
      now: () => now,
      onQuotaUpdated,
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          accountCount: 1,
          defaultAccount: makeAccount("system", { currentDefault: true }),
          login: { signedIn: true, message: "ok" },
        }),
        quotaGet: vi.fn()
          .mockResolvedValueOnce({
            ok: true,
            accountID: "system",
            buckets: [{ label: "1w", group: "Gemini Models", window: "weekly", remainingPercent: 80 }],
            fetchedAt: now,
          })
          .mockResolvedValueOnce({
            ok: false,
            accountID: "system",
            buckets: [],
            fetchedAt: now + 3_000,
            error: "boom",
          }),
      },
    })
    ui.dialog.show
      .mockImplementationOnce((render: () => unknown) => {
        mockKeyboardHandlers.length = 0
        render()
        mockKeyboardHandlers[0]!({ name: "r", preventDefault: vi.fn(), stopPropagation: vi.fn() })
      })
      .mockImplementationOnce((render: () => unknown, onClose?: () => void) => {
        render()
        onClose?.()
      })

    await showQuota(ctx)

    expect(onQuotaUpdated).toHaveBeenCalledTimes(1)
    expect(onQuotaUpdated).toHaveBeenCalledWith({
      accountID: "system",
      buckets: [{ label: "1w", group: "Gemini Models", window: "weekly", remainingPercent: 80 }],
      fetchedAt: now,
    })
  })

  it("alerts empty state without calling quotaGet when accountCount is 0", async () => {
    const { ctx, rpc, ui } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        status: vi.fn().mockResolvedValueOnce({ accountCount: 0 }),
      },
    })

    await showQuota(ctx)

    expect(rpc.quotaGet).not.toHaveBeenCalled()
    expect(ui.dialog.alert).toHaveBeenCalledWith(expect.objectContaining({
      title: "Quota",
      message: expect.stringContaining("Add account..."),
    }))
  })
})

describe("showQuickAccountPicker", () => {
  it("switches the active session account in a single step and notifies state change", async () => {
    const { ctx, rpc, ui, onStateChanged } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          accountCount: 2,
          activeAccount: makeAccount("system", { currentDefault: true }),
          defaultAccount: makeAccount("system", { currentDefault: true }),
          login: { signedIn: true, message: "ok" },
        }),
        accounts: vi.fn().mockResolvedValueOnce({
          accounts: [
            makeAccount("system", { currentDefault: true, accountEmail: "def@example.com" }),
            makeAccount("work", { accountEmail: "work@example.com" }),
          ],
        }),
        accountSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "system" }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work")

    await showQuickAccountPicker(ctx)

    expect(rpc.accountSelect).toHaveBeenCalledWith({ sessionID: "sess-1", accountID: "work" })
    expect(onStateChanged).toHaveBeenCalledTimes(1)
  })

  it("shows Add account... instead of Create profile... and clears pending account", async () => {
    const { ctx, rpc, ui, pendingProfile, onStateChanged } = makePanelHarness({
      currentSessionID: undefined,
      pendingAccountID: "work",
      rpc: {
        accounts: vi.fn().mockResolvedValue({
          accounts: [
            makeAccount("system", { currentDefault: true }),
            makeAccount("work"),
            makeAccount("bad", { bench: { kind: "license_required", message: "no license" } }),
          ],
        }),
      },
    })

    ui.dialog.select.mockResolvedValueOnce("bad")
    await showQuickAccountPicker(ctx)
    expect(pendingProfile.set).not.toHaveBeenCalled()
    expect(ui.dialog.alert).toHaveBeenCalledWith(expect.objectContaining({
      title: "Account selection refused",
    }))

    ui.dialog.select.mockImplementationOnce(async (opts: { options: Array<{ title: string; value: string }> }) => {
      expect(opts.options.some((o) => o.title === "Clear pending account")).toBe(true)
      expect(opts.options.some((o) => o.title === "Add account...")).toBe(true)
      expect(opts.options.some((o) => o.title.includes("Create profile"))).toBe(false)
      return "__clear_pending__"
    })
    await showQuickAccountPicker(ctx)
    expect(pendingProfile.set).toHaveBeenCalledWith(undefined)
    expect(onStateChanged).toHaveBeenCalledTimes(1)
  })
})

describe("showSettings (nested ESC + typed editors + multiline prompts)", () => {
  it("renders multiline free-text prompt descriptions without provenance", () => {
    const numberLines = formatSettingPromptDescription(
      view({
        valueType: "number",
        defaultValue: 600000,
        effective: 120000,
        provenance: "user",
        sourcePath: "/tmp/cfg/antigravity.json",
      }),
    ).split("\n")
    expect(numberLines).toEqual([
      "Default: 600000",
      "Current: 120000",
    ])

    const arrayLines = formatSettingPromptDescription(
      view({
        key: "acp_mcp_include",
        valueType: "string-array",
        defaultValue: [],
        effective: ["a"],
        provenance: "user",
        sourcePath: "/tmp/cfg/antigravity.json",
      }),
    ).split("\n")
    expect(arrayLines).toEqual([
      "Default: []",
      'Current: ["a"]',
      'Enter a JSON array (e.g. ["a","b"]) or comma-separated values.',
    ])
  })

  it("supports boolean, enum, optional enum, and string-array settings", async () => {
    const boolSetting = view({
      key: "acp_sandbox",
      valueType: "boolean",
      effective: true,
      defaultValue: false,
      applies: "turn",
    })
    const { ctx, rpc, ui } = makePanelHarness({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [boolSetting],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn().mockResolvedValueOnce({
          ok: true,
          value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] },
          config: {},
        }),
      },
    })

    ui.dialog.select
      .mockResolvedValueOnce(boolSetting.key)
      .mockResolvedValueOnce("false")
      .mockResolvedValueOnce(undefined)

    await showSettings(ctx)

    expect(rpc.settingsSave).toHaveBeenCalledWith({
      updates: { [boolSetting.key]: false },
      confirmRisky: false,
    })
  })

  it("returns to Settings list on ESC from edit and supports boolean select", async () => {
    const boolSetting = view({
      key: "acp_sandbox",
      valueType: "boolean",
      effective: true,
      defaultValue: false,
      applies: "turn",
    })
    const { ctx, rpc, ui } = makePanelHarness({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [boolSetting],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn().mockResolvedValueOnce({
          ok: true,
          value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] },
          config: {},
        }),
      },
    })

    ui.dialog.select
      .mockResolvedValueOnce(boolSetting.key)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(boolSetting.key)
      .mockResolvedValueOnce("false")
      .mockResolvedValueOnce(undefined)

    await showSettings(ctx)

    expect(ui.dialog.prompt).not.toHaveBeenCalled()
    const listCall = ui.dialog.select.mock.calls[0]?.[0] as {
      options: Array<{ title: string; value: string }>
      actions?: Array<{ bind: string; title: string; selection?: string }>
    }
    expect(listCall.options.map((o) => o.value)).toEqual([boolSetting.key])
    expect(listCall.actions?.map((a) => ({ bind: a.bind, title: a.title, selection: a.selection }))).toEqual([
      { bind: "escape", title: "Close", selection: "none" },
    ])
    const editorCall = ui.dialog.select.mock.calls[1]?.[0] as {
      current?: string
      options: Array<{ title: string; value: string }>
    }
    expect(editorCall.current).toBe("true")
    expect(editorCall.options.map((o) => o.value)).toEqual(["true", "false"])
    expect(rpc.settingsSave).toHaveBeenCalledTimes(1)
  })

  it("supports enum and optional enum with (unset) mapped to JSON-safe null", async () => {
    const optEnum = view({
      key: "acp_thought_level",
      valueType: "enum",
      enumValues: ["low", "medium", "high"],
      optional: true,
      effective: "medium",
      defaultValue: undefined,
      applies: "turn",
    })
    const { ctx, rpc, ui } = makePanelHarness({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [optEnum],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn()
          .mockResolvedValueOnce({ ok: true, value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] }, config: {} })
          .mockResolvedValueOnce({ ok: true, value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] }, config: {} }),
      },
    })

    ui.dialog.select
      .mockResolvedValueOnce("acp_thought_level")
      .mockResolvedValueOnce("high")
      .mockResolvedValueOnce("acp_thought_level")
      .mockResolvedValueOnce("__unset__")
      .mockResolvedValueOnce(undefined)

    await showSettings(ctx)

    const editorCall = ui.dialog.select.mock.calls[1]?.[0] as {
      options: Array<{ title: string; value: string }>
    }
    expect(editorCall.options.some((o) => o.title === "(unset)")).toBe(true)
    expect(rpc.settingsSave).toHaveBeenNthCalledWith(1, {
      updates: { acp_thought_level: "high" },
      confirmRisky: false,
    })
    expect(rpc.settingsSave).toHaveBeenNthCalledWith(2, {
      updates: { acp_thought_level: null },
      confirmRisky: false,
    })
  })

  it("parses JSON array and comma-separated string-array inputs without provenance in prompt", async () => {
    const arrSetting = view({
      key: "acp_mcp_include",
      valueType: "string-array",
      effective: ["a"],
      defaultValue: [],
      applies: "turn",
    })
    const { ctx, rpc, ui } = makePanelHarness({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [arrSetting],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn()
          .mockResolvedValueOnce({ ok: true, value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] }, config: {} })
          .mockResolvedValueOnce({ ok: true, value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] }, config: {} }),
      },
    })

    ui.dialog.select
      .mockResolvedValueOnce(arrSetting.key)
      .mockResolvedValueOnce(arrSetting.key)
      .mockResolvedValueOnce(undefined)
    ui.dialog.prompt
      .mockResolvedValueOnce('["alpha", "beta"]')
      .mockResolvedValueOnce("one, two,  three ")

    await showSettings(ctx)

    expect(rpc.settingsSave).toHaveBeenNthCalledWith(1, {
      updates: { [arrSetting.key]: ["alpha", "beta"] },
      confirmRisky: false,
    })
    expect(rpc.settingsSave).toHaveBeenNthCalledWith(2, {
      updates: { [arrSetting.key]: ["one", "two", "three"] },
      confirmRisky: false,
    })
    const promptCall = ui.dialog.prompt.mock.calls[0]?.[0] as { description?: string }
    expect(promptCall.description).not.toContain("provenance")
    expect(promptCall.description).not.toContain("/tmp/cfg")
  })

  it("confirms risky saves, writes nothing on cancel, and reports restart pending for spawn-time keys", async () => {
    const riskySetting = view({
      key: "acp_auto_approve",
      valueType: "boolean",
      effective: false,
      defaultValue: false,
      applies: "spawn",
      risk: "risky",
      reason: "Automatic tool approval removes per-turn consent",
    })
    const { ctx, rpc, ui, onStateChanged } = makePanelHarness({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [riskySetting],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn().mockResolvedValueOnce({
          ok: true,
          value: { path: "/tmp/cfg/antigravity.json", removedKeys: [], preservedUnknownKeys: [] },
          config: {},
        }),
      },
    })

    // First attempt: cancel confirmation -> writes nothing.
    ui.dialog.select
      .mockResolvedValueOnce("acp_auto_approve")
      .mockResolvedValueOnce("true")
      // Second attempt: confirm -> saves with confirmRisky: true and shows spawn-pending alert.
      .mockResolvedValueOnce("acp_auto_approve")
      .mockResolvedValueOnce("true")
      .mockResolvedValueOnce(undefined)
    ui.dialog.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true)

    await showSettings(ctx)

    const confirmCall = ui.dialog.confirm.mock.calls[0]?.[0] as { message?: string }
    expect(confirmCall.message).toContain("automatically approves every tool call")
    expect(rpc.settingsSave).toHaveBeenCalledTimes(1)
    expect(rpc.settingsSave).toHaveBeenCalledWith({
      updates: { acp_auto_approve: true },
      confirmRisky: true,
    })
    expect(onStateChanged).toHaveBeenCalledTimes(1)
    expect(ui.toast.show).toHaveBeenCalledWith(expect.objectContaining({
      title: "Save cancelled",
      variant: "info",
    }))
    expect(ui.dialog.alert).toHaveBeenCalledWith(expect.objectContaining({
      title: "Spawn-time setting pending",
      message: expect.stringContaining("stays pending"),
    }))
  })

  it("rejects invalid number and invalid JSON string-array inputs without saving", async () => {
    const numSetting = view({ key: "acp_idle_ms", valueType: "number", effective: 600000 })
    const arrSetting = view({ key: "acp_mcp_include", valueType: "string-array", effective: [] })
    const { ctx, rpc, ui } = makePanelHarness({
      rpc: {
        settingsList: vi.fn().mockResolvedValue({
          settings: [numSetting, arrSetting],
          diagnostics: [],
          ignoredKeys: [],
        }),
        settingsSave: vi.fn(),
      },
    })

    ui.dialog.select
      .mockResolvedValueOnce("acp_idle_ms")
      .mockResolvedValueOnce(arrSetting.key)
      .mockResolvedValueOnce(undefined)
    ui.dialog.prompt
      .mockResolvedValueOnce("not-a-number")
      .mockResolvedValueOnce('["ok", 42]')

    await showSettings(ctx)

    expect(rpc.settingsSave).not.toHaveBeenCalled()
    expect(ui.dialog.alert).toHaveBeenCalledWith(expect.objectContaining({ title: "Invalid number" }))
    expect(ui.dialog.alert).toHaveBeenCalledWith(expect.objectContaining({ title: "Invalid string list" }))
  })
})

describe("restored regression suites (panels)", () => {
  it("statusDescription omits the bench segment when no bench is reported", () => {
    const result = statusDescription({
      available: true,
      accountCount: 2,
      activeAccount: makeAccount("work"),
      defaultAccount: makeAccount("system", { currentDefault: true }),
      login: { signedIn: true, message: "signed in" },
    })
    expect(result).toContain("session: work")
    expect(result).not.toContain("bench")
  })

  it("formatDoctorReport renders the expose section when enabled with a bridge and an allowlist", () => {
    const output = formatDoctorReport(
      {
        agy: { path: "/usr/bin/agy", reachable: true },
        acp: { available: true, capabilities: [] },
        activeProfile: undefined,
        benches: [],
        config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
        deid: {
          integration: false,
          mode: "partial",
          active: false,
          vaultDetected: false,
          vaultReadable: false,
          hooks: [],
          diagnostics: [],
          strict: {
            denyRulesArmed: false,
            mediaListSource: "off",
            mediaExtensionCount: 0,
            inboundScan: "off",
          },
        },
        migrationBackups: [],
        legacyArtifacts: [],
        compaction: { configured: "85%", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
        toolParts: { mode: "narration", narration: "summary" },
        expose: { enabled: true, allowlist: ["gamepad-list"], bridgeInjected: true, capabilities: ["gamepad-list"] },
        staleSessionMappings: [],
        renameWarnings: [],
        incidents: [],
      },
      now,
    )
    expect(output).toContain("Tool exposure: enabled (bridge injected)")
    expect(output).toContain("capabilities: gamepad-list")
    expect(output).toContain("Allowlist: gamepad-list")
  })

  it("showReauth aborts on cancel when account is already signed in", async () => {
    const { ctx, rpc, ui, onStateChanged } = makePanelHarness({
      rpc: {
        accountReauthStart: vi.fn().mockResolvedValueOnce({
          ok: true,
          message: "already signed in",
          alreadySignedIn: true,
          accountEmail: "old@example.com",
        }),
      },
    })
    ui.dialog.confirm.mockResolvedValueOnce(false)

    await showReauth(ctx, "work")

    expect(ui.dialog.confirm).toHaveBeenCalledTimes(1)
    expect(rpc.accountReauthStart).toHaveBeenCalledTimes(1)
    expect(rpc.accountReauthComplete).not.toHaveBeenCalled()
    expect(onStateChanged).not.toHaveBeenCalled()
  })

  it("clears a matching pending account when that account is deleted", async () => {
    const { ctx, rpc, ui, pendingProfile, onStateChanged } = makePanelHarness({
      currentSessionID: undefined,
      pendingAccountID: "work",
      rpc: {
        accounts: vi.fn().mockResolvedValue({
          accounts: [makeAccount("system", { currentDefault: true }), makeAccount("work", { ownership: "user" })],
        }),
        accountDelete: vi.fn().mockResolvedValueOnce({ deleted: true, clearedSessions: [], homeStatus: "not-owned" }),
      },
    })
    ui.dialog.select
      .mockResolvedValueOnce("work")
      .mockResolvedValueOnce("delete")
      .mockResolvedValueOnce(undefined)
    ui.dialog.confirm.mockResolvedValueOnce(true)

    await showAccounts(ctx)

    expect(rpc.accountDelete).toHaveBeenCalledWith({ accountID: "work", deleteHome: false })
    expect(pendingProfile.set).toHaveBeenCalledWith(undefined)
    expect(onStateChanged).toHaveBeenCalledTimes(1)
  })

  it("showDoctor navigates pages via n/p, refreshes via r resetting to page 1, and exits on esc", async () => {
    const baseReport = {
      agy: { path: "agy", reachable: false, error: "agy binary not found" },
      acp: { available: false, capabilities: [], error: "no ACP capability detected" },
      activeProfile: undefined,
      benches: [],
      config: { usable: true, diagnostics: [], ignoredKeys: [], provenance: {} },
      deid: {
        integration: false,
        mode: "partial",
        active: false,
        vaultDetected: false,
        vaultReadable: false,
        hooks: [],
        diagnostics: [],
        strict: { denyRulesArmed: false, mediaListSource: "off", mediaExtensionCount: 0, inboundScan: "off" },
      },
      migrationBackups: [],
      compaction: { configured: "85%", bounds: { percentMin: 50, percentMax: 95, tokenFloor: 131072 } },
      toolParts: { mode: "narration", narration: "summary" },
      expose: { enabled: false, allowlist: [], bridgeInjected: false, capabilities: [] },
      staleSessionMappings: [],
      renameWarnings: [],
      incidents: [],
    }
    const longReport = (prefix: string) => ({
      ...baseReport,
      legacyArtifacts: Array.from({ length: 18 }, (_, i) => `${prefix}-artifact-${i + 1}`),
    })
    let tick = now
    const { ctx, rpc, ui } = makePanelHarness({
      now: () => tick,
      rpc: {
        doctor: vi.fn()
          .mockResolvedValueOnce(longReport("v1"))
          .mockResolvedValueOnce(longReport("v2")),
      },
    })
    const renders: string[] = []
    ui.dialog.show
      .mockImplementationOnce((render: () => unknown) => {
        mockKeyboardHandlers.length = 0
        renders.push(JSON.stringify(render()))
        mockKeyboardHandlers[0]!({ name: "n", preventDefault: vi.fn(), stopPropagation: vi.fn() })
      })
      .mockImplementationOnce((render: () => unknown) => {
        mockKeyboardHandlers.length = 0
        renders.push(JSON.stringify(render()))
        mockKeyboardHandlers[0]!({ name: "p", preventDefault: vi.fn(), stopPropagation: vi.fn() })
      })
      .mockImplementationOnce((render: () => unknown) => {
        mockKeyboardHandlers.length = 0
        renders.push(JSON.stringify(render()))
        tick = now + 5_000
        mockKeyboardHandlers[0]!({ name: "r", preventDefault: vi.fn(), stopPropagation: vi.fn() })
      })
      .mockImplementationOnce((render: () => unknown, onClose?: () => void) => {
        renders.push(JSON.stringify(render()))
        onClose?.()
      })

    await showDoctor(ctx)

    expect(rpc.doctor).toHaveBeenCalledTimes(2)
    expect(ui.dialog.select).not.toHaveBeenCalled()
    expect(renders[0]).toContain("Doctor (1/3)")
    expect(renders[0]).toContain("r refresh   n next   esc close")
    expect(renders[1]).toContain("Doctor (2/3)")
    expect(renders[1]).toContain("p prev")
    expect(renders[2]).toContain("Doctor (1/3)")
    expect(renders[3]).toContain("v2-artifact-1")
    expect(renders[3]).toContain(new Date(now + 5_000).toISOString())
  })
})
