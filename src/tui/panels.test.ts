// Purpose: Unit tests for src/tui/panels.ts covering the six dashboard areas, quota cache contract, setting provenance formatting, and manual login instruction quoting.
// Data & Logic Flow: vitest suites import pure exports from ./panels and assert DASHBOARD_AREAS order/labels, formatQuotaCacheState freshness, formatResetStamp stamps, quotaRows grouping, formatSettingProvenance segments, and login instruction quoting/escaping.
// Key Components: DASHBOARD_AREAS, formatQuotaCacheState, formatResetStamp, quotaRows, formatSettingProvenance, buildManualLoginInstructions, dashboardMenuOptions, statusDescription

/**
 * Panel helper tests (Task 14, Step 1).
 *
 * Covers the six dashboard areas with their exact labels and order, the
 * 60-second quota cache contract, setting provenance formatting, and manual
 * login instruction quoting. These tests import only pure exports from
 * panels.ts: no host dialogs, no RPC, no credentials.
 */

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
  formatDoctorReport,
  formatQuotaCacheState,
  formatResetStamp,
  formatSettingPromptDescription,
  formatSettingProvenance,
  paginateDoctorReport,
  quotaRows,
  showLogin,
  showProfiles,
  showQuickProfilePicker,
  showQuota,
  showSettings,
  showStatus,
  statusDescription,
} from "./panels"

const now = 1_700_000_000_000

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
  it("has six areas in the contracted order with exact labels", () => {
    expect(DASHBOARD_AREAS).toHaveLength(6)
    expect(DASHBOARD_AREAS.map((area) => area.id)).toEqual([
      "status",
      "profiles",
      "quota",
      "settings",
      "doctor",
      "migrate",
    ])
    expect(DASHBOARD_AREAS.map((area) => area.label)).toEqual([
      "Status",
      "Profiles",
      "Quota",
      "Settings",
      "Doctor",
      "Migrate",
    ])
    for (const area of DASHBOARD_AREAS) {
      expect(typeof area.description).toBe("string")
      expect(area.description.length).toBeGreaterThan(0)
    }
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
    const result = buildManualLoginInstructions("default", "/tmp/home")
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
  it("orders the six dashboard areas with live Status description and no trailing Close row", () => {
    const options = dashboardMenuOptions({
      available: true,
      activeProfile: { id: "work", home: "/tmp/work-home", builtin: false, ownership: "plugin", currentDefault: false },
      defaultProfile: { id: "default", home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true },
      login: { signedIn: true, message: "signed in" },
    })
    expect(options.map((option) => option.value)).toEqual([
      "status",
      "profiles",
      "quota",
      "settings",
      "doctor",
      "migrate",
    ])
    expect(options.map((option) => option.title)).toEqual([
      "Status",
      "Profiles",
      "Quota",
      "Settings",
      "Doctor",
      "Migrate",
    ])
    expect(options[0]?.description).toContain("session: work (plugin)")
    expect(options[0]?.description).toContain("default: default (builtin)")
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

  it("reports the session profile, global default, login state, and bench when present", () => {
    const result = statusDescription({
      available: true,
      activeProfile: { id: "work", home: "/tmp/work-home", builtin: false, ownership: "plugin", currentDefault: false },
      defaultProfile: { id: "default", home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true },
      login: { signedIn: true, message: "signed in" },
      bench: { kind: "verification_required", message: "waiting for identity verification", appealUrl: "https://example.com/appeal" },
    })
    expect(result).toContain("session: work (plugin)")
    expect(result).toContain("default: default (builtin)")
    expect(result).not.toContain("/tmp/work-home")
    expect(result).not.toContain("/real/home")
    expect(result).toContain("login: signed in")
    expect(result).toContain("bench: verification_required — waiting for identity verification")
  })

  it("falls back to the default profile as the session when no session profile is bound", () => {
    const result = statusDescription({
      available: true,
      defaultProfile: { id: "default", home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true },
      login: { signedIn: false, message: "not signed in" },
    })
    expect(result).toContain("session: default (builtin)")
    expect(result).toContain("default: default (builtin)")
    expect(result).not.toContain("/real/home")
    expect(result).toContain("login: not signed in")
    expect(result).not.toContain("bench")
  })

  it("omits the bench segment when no bench is reported", () => {
    const result = statusDescription({
      available: true,
      activeProfile: { id: "work", home: "/tmp/work-home", builtin: false, ownership: "plugin", currentDefault: false },
      defaultProfile: { id: "default", home: "/real/home", builtin: true, ownership: "builtin", currentDefault: true },
      login: { signedIn: true, message: "signed in" },
    })
    expect(result).toContain("session: work")
    expect(result).not.toContain("bench")
  })
})

describe("formatDoctorReport", () => {
  it("formats diagnostics, staleness timestamp, appeal URLs, and copy-only footer without dead-end wording", () => {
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
    expect(output).toContain("Active profile: work (plugin)")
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
    expect(output).not.toContain("Capabilities:")
    expect(output).not.toContain("Use Settings or Migrate from the dashboard menu")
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

  it("renders the expose section when enabled with a bridge and an allowlist", () => {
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
})

describe("paginateDoctorReport", () => {
  it("returns single-page reports unchanged with no page indicator", () => {
    const content = [
      "Antigravity doctor",
      "Snapshot is static until refreshed.",
      "",
      "agy: agy — reachable",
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
    expect(page1.text).toContain("Page 1 of 3 (lines 1-2 of 5)")

    const page3 = paginateDoctorReport(content, 99, 2)
    expect(page3.page).toBe(2)
    expect(page3.indicator).toBe("Page 3 of 3 (lines 5-5 of 5)")
    expect(page3.text).toContain("Antigravity doctor")
    expect(page3.text).toContain("static until refreshed.")
    expect(page3.text).toContain("line 5")
    expect(page3.text).not.toContain("line 1")
  })
})

function makePanelHarness(overrides: {
  rpc?: Partial<Record<keyof RpcClient<typeof AntigravityDashboardRpc>, ReturnType<typeof vi.fn>>>
  currentSessionID?: string
  pendingProfileID?: string
  now?: () => number
  onQuotaUpdated?: DashboardContext["onQuotaUpdated"]
} = {}) {
  const rpc = {
    status: vi.fn(),
    profiles: vi.fn(),
    profileCreate: vi.fn(),
    profileSelect: vi.fn(),
    profileSetDefault: vi.fn(),
    profileDelete: vi.fn(),
    profileRetryAfterReview: vi.fn(),
    profileLoginStart: vi.fn(),
    profileLoginComplete: vi.fn(),
    profileLoginStatus: vi.fn(),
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
  let pending = overrides.pendingProfileID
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

function makeProfile(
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
    home: overrides.home ?? (id === "default" ? "/real/home" : `/tmp/${id}-home`),
    builtin: overrides.builtin ?? id === "default",
    ownership: overrides.ownership ?? (id === "default" ? "builtin" : "plugin"),
    currentDefault: overrides.currentDefault ?? id === "default",
    ...(overrides.bench !== undefined ? { bench: overrides.bench } : {}),
    ...(overrides.accountEmail !== undefined ? { accountEmail: overrides.accountEmail } : {}),
  }
}

describe("showLogin (single-stage + overwrite)", () => {
  it("runs single-stage login and notifies state change on success", async () => {
    const { ctx, rpc, ui, onStateChanged } = makePanelHarness({
      rpc: {
        profileLoginStart: vi.fn().mockResolvedValueOnce({
          ok: true,
          message: "ready",
          url: "https://accounts.google.com/o/oauth2/auth?x=1",
        }),
        profileLoginComplete: vi.fn().mockResolvedValueOnce({
          ok: true,
          message: "signed in",
          accountEmail: "new@example.com",
        }),
      },
    })
    ui.dialog.prompt.mockResolvedValueOnce("auth-code")

    await showLogin(ctx, "work")

    expect(rpc.profileLoginStart).toHaveBeenCalledWith({ profileID: "work" })
    expect(rpc.profileLoginComplete).toHaveBeenCalledWith({ profileID: "work", code: "auth-code" })
    expect(ui.dialog.confirm).not.toHaveBeenCalled()
    expect(onStateChanged).toHaveBeenCalledTimes(1)
    expect(ui.toast.show).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }))
  })

  it("asks confirmation before overwriting an already-signed-in profile and aborts on cancel", async () => {
    const { ctx, rpc, ui, onStateChanged } = makePanelHarness({
      rpc: {
        profileLoginStart: vi.fn().mockResolvedValueOnce({
          ok: true,
          message: "already signed in",
          alreadySignedIn: true,
          accountEmail: "old@example.com",
        }),
      },
    })
    ui.dialog.confirm.mockResolvedValueOnce(false)

    await showLogin(ctx, "work")

    expect(ui.dialog.confirm).toHaveBeenCalledTimes(1)
    const confirmOpts = ui.dialog.confirm.mock.calls[0]?.[0] as { message?: string }
    expect(confirmOpts.message).toContain("work")
    expect(confirmOpts.message).toContain("old@example.com")
    expect(rpc.profileLoginStart).toHaveBeenCalledTimes(1)
    expect(rpc.profileLoginComplete).not.toHaveBeenCalled()
    expect(onStateChanged).not.toHaveBeenCalled()
  })

  it("retries login with force: true when user confirms overwrite", async () => {
    const { ctx, rpc, ui, onStateChanged } = makePanelHarness({
      rpc: {
        profileLoginStart: vi.fn()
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
        profileLoginComplete: vi.fn().mockResolvedValueOnce({
          ok: true,
          message: "signed in",
          accountEmail: "replacement@example.com",
        }),
      },
    })
    ui.dialog.confirm.mockResolvedValueOnce(true)
    ui.dialog.prompt.mockResolvedValueOnce("overwrite-code")

    await showLogin(ctx, "work")

    expect(rpc.profileLoginStart).toHaveBeenNthCalledWith(1, { profileID: "work" })
    expect(rpc.profileLoginStart).toHaveBeenNthCalledWith(2, { profileID: "work", force: true })
    expect(rpc.profileLoginComplete).toHaveBeenCalledWith({ profileID: "work", code: "overwrite-code" })
    expect(onStateChanged).toHaveBeenCalledTimes(1)
    const lastToast = ui.toast.show.mock.calls.at(-1)?.[0] as { message?: string; variant?: string }
    expect(lastToast.variant).toBe("success")
    expect(lastToast.message).toContain("replacement@example.com")
  })
})

describe("showProfiles (nested ESC, email/bench, Home pending)", () => {
  it("steps back from Profile Actions to Profiles list on ESC, and exits on second ESC", async () => {
    const { ctx, rpc, ui } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        profiles: vi.fn().mockResolvedValue({
          profiles: [
            makeProfile("default", { accountEmail: "def@example.com" }),
            makeProfile("work", {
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

    await showProfiles(ctx)

    expect(ui.dialog.select).toHaveBeenCalledTimes(3)
    expect(rpc.profiles).toHaveBeenCalledTimes(2)
    const firstList = ui.dialog.select.mock.calls[0]?.[0] as {
      title: string
      options: Array<{ title: string; value: string; description?: string }>
    }
    const workOption = firstList.options.find((opt) => opt.value === "work")
    expect(workOption?.title).toContain("benched")
    expect(workOption?.description).toContain("[plugin]")
    expect(workOption?.description).toContain("work@example.com")
    expect(workOption?.description).toContain("verification_required")
    expect(workOption?.description).not.toContain("/tmp/work-home")
    const defOption = firstList.options.find((opt) => opt.value === "default")
    expect(defOption?.description).toContain("[builtin]")
    expect(defOption?.description).not.toContain("/real/home")
    const actionMenu = ui.dialog.select.mock.calls[1]?.[0] as { title: string }
    expect(actionMenu.title).toBe("Profile work")
    const secondList = ui.dialog.select.mock.calls[2]?.[0] as { title: string }
    expect(secondList.title).toBe("Profiles")
  })

  it("queues a pending profile on Home without calling profileSelect, then clears it", async () => {
    const { ctx, rpc, ui, pendingProfile, onStateChanged } = makePanelHarness({
      currentSessionID: undefined,
      rpc: {
        profiles: vi.fn().mockResolvedValue({
          profiles: [makeProfile("default"), makeProfile("work", { accountEmail: "work@example.com" })],
        }),
      },
    })
    ui.dialog.select
      .mockResolvedValueOnce("work")
      .mockResolvedValueOnce("select")
      .mockImplementationOnce(async (opts: { actions?: Array<{ bind: string; title: string; onTrigger: () => void }> }) => {
        opts.actions?.find((action) => action.title === "Clear pending profile")?.onTrigger()
        return undefined
      })
      .mockResolvedValueOnce(undefined)

    await showProfiles(ctx)

    expect(rpc.profileSelect).not.toHaveBeenCalled()
    expect(pendingProfile.set).toHaveBeenNthCalledWith(1, "work")
    expect(pendingProfile.set).toHaveBeenNthCalledWith(2, undefined)
    expect(onStateChanged).toHaveBeenCalledTimes(2)
    expect(ui.dialog.clear).toHaveBeenCalledTimes(1)
    const secondList = ui.dialog.select.mock.calls[2]?.[0] as {
      options: Array<{ title: string; value: string }>
      actions?: Array<{ bind: string; title: string; selection?: string }>
    }
    expect(secondList.options.map((opt) => opt.value)).toEqual(["default", "work"])
    expect(secondList.actions?.map((a) => ({ bind: a.bind, title: a.title, selection: a.selection }))).toEqual([
      { bind: "ctrl+g", title: "Create profile", selection: "none" },
      { bind: "ctrl+y", title: "Clear pending profile", selection: "none" },
      { bind: "escape", title: "Close", selection: "none" },
    ])
    const workOpt = secondList.options.find((opt) => opt.value === "work")
    expect(workOpt?.title).toContain("next")
  })

  it("refuses queuing a benched profile on Home with stored message and appeal URL", async () => {
    const { ctx, rpc, ui, pendingProfile, onStateChanged } = makePanelHarness({
      currentSessionID: undefined,
      rpc: {
        profiles: vi.fn().mockResolvedValue({
          profiles: [
            makeProfile("default"),
            makeProfile("work", {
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

    await showProfiles(ctx)

    expect(rpc.profileSelect).not.toHaveBeenCalled()
    expect(pendingProfile.set).not.toHaveBeenCalled()
    expect(onStateChanged).not.toHaveBeenCalled()
    const alert = ui.dialog.alert.mock.calls[0]?.[0] as { title?: string; message?: string }
    expect(alert.title).toBe("Profile selection refused")
    expect(alert.message).toContain("tos_disabled")
    expect(alert.message).toContain("account suspended")
    expect(alert.message).toContain("https://example.com/tos-appeal")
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
          defaultProfile: makeProfile("default"),
          login: { signedIn: true, message: "ok" },
        }),
        quotaGet: vi.fn()
          .mockResolvedValueOnce({
            ok: true,
            profileID: "default",
            buckets: [{ label: "Weekly", group: "Gemini Models", window: "weekly", remainingPercent: 80 }],
            fetchedAt: now,
          })
          .mockResolvedValueOnce({
            ok: true,
            profileID: "default",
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
    expect(ui.dialog.alert).not.toHaveBeenCalled()
    expect(ui.dialog.confirm).not.toHaveBeenCalled()
    expect(ui.dialog.clear).toHaveBeenCalledTimes(1)
    expect(ui.dialog.set).toHaveBeenCalledWith({ size: "medium", centered: false })
    expect(renderedTexts[0]).toContain("80.00%")
    expect(renderedTexts[0]).toContain("r refresh   s switch profile   esc close")
    expect(renderedTexts[1]).toContain("75.00%")
    expect(rpc.quotaGet).toHaveBeenNthCalledWith(1, { profileID: "default", force: false })
    expect(rpc.quotaGet).toHaveBeenNthCalledWith(2, { profileID: "default", force: true })
  })

  it("switches profile on s key without calling profileSelect", async () => {
    mockKeyboardHandlers.length = 0
    const { ctx, rpc, ui } = makePanelHarness({
      currentSessionID: "sess-1",
      now: () => now,
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          defaultProfile: makeProfile("default"),
          login: { signedIn: true, message: "ok" },
        }),
        profiles: vi.fn().mockResolvedValueOnce({
          profiles: [makeProfile("default"), makeProfile("work")],
        }),
        quotaGet: vi.fn()
          .mockResolvedValueOnce({ ok: true, profileID: "default", buckets: [], fetchedAt: now })
          .mockResolvedValueOnce({ ok: true, profileID: "work", buckets: [{ label: "5h", window: "5h", remainingPercent: 99 }], fetchedAt: now + 1_000 }),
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

    expect(rpc.profileSelect).not.toHaveBeenCalled()
    expect(rpc.quotaGet).toHaveBeenNthCalledWith(1, { profileID: "default", force: false })
    expect(rpc.quotaGet).toHaveBeenNthCalledWith(2, { profileID: "work", force: false })
  })

  it("emits onQuotaUpdated with fresh snapshots on ok responses and skips it on failures", async () => {
    mockKeyboardHandlers.length = 0
    const onQuotaUpdated = vi.fn()
    const { ctx, ui } = makePanelHarness({
      currentSessionID: "sess-1",
      now: () => now,
      onQuotaUpdated,
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          defaultProfile: makeProfile("default"),
          login: { signedIn: true, message: "ok" },
        }),
        quotaGet: vi.fn()
          .mockResolvedValueOnce({
            ok: true,
            profileID: "default",
            buckets: [{ label: "1w", group: "Gemini Models", window: "weekly", remainingPercent: 80 }],
            fetchedAt: now,
          })
          .mockResolvedValueOnce({
            ok: true,
            profileID: "default",
            buckets: [{ label: "1w", group: "Gemini Models", window: "weekly", remainingPercent: 72 }],
            fetchedAt: now + 2_000,
          })
          .mockResolvedValueOnce({
            ok: false,
            profileID: "default",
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

    expect(onQuotaUpdated).toHaveBeenCalledTimes(2)
    expect(onQuotaUpdated).toHaveBeenNthCalledWith(1, {
      profileID: "default",
      buckets: [{ label: "1w", group: "Gemini Models", window: "weekly", remainingPercent: 80 }],
      fetchedAt: now,
    })
    expect(onQuotaUpdated).toHaveBeenNthCalledWith(2, {
      profileID: "default",
      buckets: [{ label: "1w", group: "Gemini Models", window: "weekly", remainingPercent: 72 }],
      fetchedAt: now + 2_000,
    })
  })
})

describe("showSettings (nested ESC + typed editors)", () => {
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

    // Open boolean key, cancel (ESC) -> back to list, open again, select "false" -> saves, then ESC exits.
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
    expect(rpc.settingsSave).toHaveBeenCalledWith({
      updates: { [boolSetting.key]: false },
      confirmRisky: false,
    })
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
    expect(editorCall.options.map((o) => o.title)).toContain("low")
    expect(editorCall.options.map((o) => o.title)).toContain("high")
    expect(rpc.settingsSave).toHaveBeenNthCalledWith(1, {
      updates: { acp_thought_level: "high" },
      confirmRisky: false,
    })
    expect(rpc.settingsSave).toHaveBeenNthCalledWith(2, {
      updates: { acp_thought_level: null },
      confirmRisky: false,
    })
    const secondPayload = rpc.settingsSave.mock.calls[1]?.[0]
    expect(JSON.parse(JSON.stringify(secondPayload))).toEqual({
      updates: { acp_thought_level: null },
      confirmRisky: false,
    })
  })

  it("parses JSON array and comma-separated string-array inputs", async () => {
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
    const lines = (promptCall.description ?? "").split("\n")
    expect(lines[0]).toBe("Default: []")
    expect(lines[1]).toBe('Current: ["a"]')
    expect(lines[2]).toBe('Enter a JSON array (e.g. ["a","b"]) or comma-separated values.')
    expect(promptCall.description).not.toContain("provenance")
    expect(promptCall.description).not.toContain("/tmp/cfg")
  })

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

    const warningLines = formatSettingPromptDescription(
      view({
        valueType: "string",
        key: "agy_path",
        defaultValue: "agy",
        effective: "agy",
        validation: "invalid-fallback",
        validationMessage: "must be string",
        restartPending: true,
        provenance: "user",
        sourcePath: "/tmp/cfg/antigravity.json",
      }),
    ).split("\n")
    expect(warningLines).toEqual([
      "Default: agy",
      "Current: agy",
      "Validation: invalid-fallback (must be string)",
      "Restart pending: applies on the next agy spawn.",
    ])
  })
})

describe("showStatus (view-only dialog with r/x/esc)", () => {
  it("displays accountEmail and refreshes on r with force: true without opening dialog.select", async () => {
    mockKeyboardHandlers.length = 0
    const { ctx, rpc, ui } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        status: vi.fn()
          .mockResolvedValueOnce({
            defaultProfile: makeProfile("default"),
            login: { signedIn: true, message: "signed in", accountEmail: "me@example.com" },
          })
          .mockResolvedValueOnce({
            defaultProfile: makeProfile("default"),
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
})

describe("showQuickProfilePicker", () => {
  it("switches the active session profile in a single step and notifies state change", async () => {
    const { ctx, rpc, ui, onStateChanged } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        status: vi.fn().mockResolvedValueOnce({
          activeProfile: makeProfile("default"),
          defaultProfile: makeProfile("default"),
          login: { signedIn: true, message: "ok" },
        }),
        profiles: vi.fn().mockResolvedValueOnce({
          profiles: [
            makeProfile("default", { accountEmail: "def@example.com" }),
            makeProfile("work", { accountEmail: "work@example.com" }),
          ],
        }),
        profileSelect: vi.fn().mockResolvedValueOnce({ ok: true, previous: "default" }),
      },
    })
    ui.dialog.select.mockResolvedValueOnce("work")

    await showQuickProfilePicker(ctx)

    expect(rpc.profileSelect).toHaveBeenCalledWith({ sessionID: "sess-1", profileID: "work" })
    expect(onStateChanged).toHaveBeenCalledTimes(1)
  })

  it("refuses benched profiles on Home and offers Clear pending profile when pending is set", async () => {
    const { ctx, rpc, ui, pendingProfile, onStateChanged } = makePanelHarness({
      currentSessionID: undefined,
      pendingProfileID: "work",
      rpc: {
        profiles: vi.fn().mockResolvedValue({
          profiles: [
            makeProfile("default"),
            makeProfile("work"),
            makeProfile("bad", { bench: { kind: "license_required", message: "no license" } }),
          ],
        }),
      },
    })

    // First attempt: benched profile refused.
    ui.dialog.select.mockResolvedValueOnce("bad")
    await showQuickProfilePicker(ctx)
    expect(pendingProfile.set).not.toHaveBeenCalled()
    expect(ui.dialog.alert).toHaveBeenCalledWith(expect.objectContaining({
      title: "Profile selection refused",
    }))

    // Second attempt: clear pending profile.
    ui.dialog.select.mockImplementationOnce(async (opts: { options: Array<{ title: string; value: string }> }) => {
      expect(opts.options.some((o) => o.title === "Clear pending profile")).toBe(true)
      expect(opts.options.some((o) => o.title === "Create profile...")).toBe(true)
      return "__clear_pending__"
    })
    await showQuickProfilePicker(ctx)
    expect(pendingProfile.set).toHaveBeenCalledWith(undefined)
    expect(onStateChanged).toHaveBeenCalledTimes(1)
  })
})

describe("additional edge cases", () => {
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

  it("clears a matching pending profile when that profile is deleted", async () => {
    const { ctx, rpc, ui, pendingProfile, onStateChanged } = makePanelHarness({
      currentSessionID: undefined,
      pendingProfileID: "work",
      rpc: {
        profiles: vi.fn().mockResolvedValue({
          profiles: [makeProfile("default"), makeProfile("work", { ownership: "user" })],
        }),
        profileDelete: vi.fn().mockResolvedValueOnce({ deleted: true, clearedSessions: [], homeStatus: "not-owned" }),
      },
    })
    ui.dialog.select
      .mockResolvedValueOnce("work")
      .mockResolvedValueOnce("delete")
      .mockResolvedValueOnce(undefined)
    ui.dialog.confirm.mockResolvedValueOnce(true)

    await showProfiles(ctx)

    expect(rpc.profileDelete).toHaveBeenCalledWith({ profileID: "work", deleteHome: false })
    expect(pendingProfile.set).toHaveBeenCalledWith(undefined)
    expect(onStateChanged).toHaveBeenCalledTimes(1)
  })

  it("showStatus offers Retry after review via x when benched and notifies state change", async () => {
    mockKeyboardHandlers.length = 0
    const { ctx, rpc, ui, onStateChanged } = makePanelHarness({
      currentSessionID: "sess-1",
      rpc: {
        status: vi.fn()
          .mockResolvedValueOnce({
            activeProfile: makeProfile("work"),
            defaultProfile: makeProfile("default"),
            login: { signedIn: true, message: "ok" },
            bench: { kind: "verification_required", message: "verify" },
          })
          .mockResolvedValueOnce({
            activeProfile: makeProfile("work"),
            defaultProfile: makeProfile("default"),
            login: { signedIn: true, message: "ok" },
          }),
        profileRetryAfterReview: vi.fn().mockResolvedValueOnce({ ok: true }),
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

    expect(rpc.profileRetryAfterReview).toHaveBeenCalledWith({ profileID: "work" })
    expect(onStateChanged).toHaveBeenCalledTimes(1)
    expect(rpc.status).toHaveBeenNthCalledWith(2, { sessionID: "sess-1", force: true })
  })
})
