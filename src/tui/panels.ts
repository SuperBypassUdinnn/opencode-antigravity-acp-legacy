// Purpose: Dashboard panel helpers and action flows for the /antigravity TUI that run pure logic over an injected context and call v3 dashboard RPC methods only.
// Data & Logic Flow: each panel action (status, accounts, add account, re-auth, quick picker, quota, settings, doctor, migrate) reads rpc/ui/location from the context, invokes AntigravityDashboardRpc v3 methods, and renders results through host dialogs and toasts.
// Key Components: DashboardContext, FooterQuotaBucket, FooterQuotaSnapshot, DashboardArea, DASHBOARD_AREAS, formatAccountShortID, showDashboard, showStatus, showAccounts, showAddAccount, showQuickAccountPicker, showReauth, showQuota, showSettings, showDoctor, showMigrate, quotaRows, formatSettingProvenance, formatSettingPromptDescription, paginateDoctorReport

/**
 * Dashboard panel helpers and action flows for the `/antigravity` TUI (Config v3).
 *
 * Everything here is pure over an injected context `{ rpc; ui; location;
 * currentSessionID?; now?; pendingProfile?; onStateChanged?; onQuotaUpdated? }`: host dialogs
 * and toasts plus the text view adapter in `./view`, no web UI, no client-side
 * credential or token storage.
 * Every panel action calls dashboard RPC methods only and never imports native
 * account modules.
 */

import type { AntigravityDashboardRpc } from "../plugin/dashboard-rpc"
import type { RpcClient } from "@opencode/client"
import type { UI } from "@opencode/plugin/tui/context"
import type { ConfigDiagnostic, LoadedConfig } from "../plugin/config/loader"
import type { DoctorReport } from "../plugin/doctor"
import type { BackupInfo } from "../plugin/config/writer"
import type { SettingView } from "../plugin/settings-service"
import { pickCompatibleFallbackModel } from "../plugin/profiles/model-catalog"

export type DashboardArea = "status" | "accounts" | "quota" | "settings" | "doctor" | "migrate"

/** Six dashboard areas in display order. */
export const DASHBOARD_AREAS: ReadonlyArray<{ id: DashboardArea; label: string; description: string }> = [
  { id: "status", label: "Status", description: "Session account, default account, runtime, login, and bench state" },
  { id: "accounts", label: "Accounts", description: "Add, select, set default, re-auth, retry after review, and delete accounts" },
  { id: "quota", label: "Quota", description: "On-demand agy usage with a 60-second cache and manual refresh" },
  { id: "settings", label: "Settings", description: "Editable registry keys with provenance, validation, and risky-save confirmation" },
  { id: "doctor", label: "Doctor", description: "Plugin diagnostics with copy-only commands and links to Settings/Migrate" },
  { id: "migrate", label: "Migrate", description: "Rewrite user config as v3 with backup and removed-key report" },
]

interface DashboardModelApi {
  current?(): { readonly providerID: string; readonly modelID: string; readonly variant?: string } | undefined
  set?(
    model: { readonly providerID: string; readonly modelID: string; readonly variant?: string },
    options?: { readonly recent?: boolean },
  ): boolean
}

export interface FooterQuotaBucket {
  readonly window?: string
  readonly group?: string
  readonly remainingPercent?: number
  readonly resetsAt?: string
}

export interface FooterQuotaSnapshot {
  readonly accountID: string
  readonly buckets: readonly FooterQuotaBucket[]
  readonly fetchedAt: number
}

/** The narrow injected context every dashboard action runs over. */
export interface DashboardContext {
  rpc: RpcClient<typeof AntigravityDashboardRpc>
  ui: Pick<UI, "dialog" | "toast"> & { model?: DashboardModelApi }
  location: { directory: string }
  currentSessionID?: string
  now?: () => number
  pendingProfile?: {
    get(): string | undefined
    set(id: string | undefined): void
  }
  onStateChanged?: (info?: { readonly accountCount?: number }) => void
  onQuotaUpdated?: (snapshot: FooterQuotaSnapshot) => void
}

const ACP_PROVIDER_ID = "antigravity-acp"
const QUOTA_CACHE_TTL_MS = 60_000
const CLEAR_PENDING_VALUE = "__clear_pending__"
const ADD_ACCOUNT_VALUE = "__add_account__"
const UNSET_SENTINEL = "__unset__"
const ACCOUNT_ADD_BIND = "ctrl+g"
const ACCOUNT_CLEAR_PENDING_BIND = "ctrl+y"
const DIALOG_CLOSE_BIND = "escape"
const UUIDV4_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const NO_ACCOUNT_EMPTY_MESSAGE = "No Antigravity accounts configured. Select Add account... to sign in."

type AccountEntry = Awaited<ReturnType<DashboardContext["rpc"]["accounts"]>>["accounts"][number]

/** Returns the first 8 characters for lowercase UUIDv4 IDs, or the full ID for legacy slugs. */
export function formatAccountShortID(accountID: string): string {
  return UUIDV4_ID_REGEX.test(accountID) ? accountID.slice(0, 8) : accountID
}

function formatAccountDisplayLabel(account: { id: string; accountEmail?: string }): string {
  if (account.accountEmail !== undefined && account.accountEmail !== "") {
    return account.accountEmail
  }
  return formatAccountShortID(account.id)
}

export function formatQuotaCacheState(fetchedAt: number, now: number): { fresh: boolean; ageSeconds: number; label: string } {
  const ageMs = now - fetchedAt
  const ageSeconds = Math.max(0, Math.floor(ageMs / 1_000))
  const fresh = ageMs < QUOTA_CACHE_TTL_MS
  const label = fresh
    ? `quota cache fresh (${ageSeconds} second(s) old, valid for ${QUOTA_CACHE_TTL_MS / 1_000} seconds)`
    : `quota cache stale (${ageSeconds} second(s) old, older than the ${QUOTA_CACHE_TTL_MS / 1_000}-second cache); refresh manually`
  return { fresh, ageSeconds, label }
}

/** Local short reset stamp, e.g. `resets 28 Dec 06:29`. Pass `timeZone` for a
 * deterministic stamp in tests; the default is the system local zone. */
export function formatResetStamp(iso: string | undefined, opts: { timeZone?: string } = {}): string {
  if (iso === undefined || iso === "") return "reset time unknown"
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return `resets at ${iso}`
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: opts.timeZone,
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
  const parts: Record<string, string> = {}
  for (const part of formatter.formatToParts(date)) parts[part.type] = part.value
  return `resets ${parts.day} ${parts.month} ${parts.hour}:${parts.minute}`
}

/** Compact remaining countdown until `iso` relative to `now`, e.g. `(2d 13h 35m)`. */
function formatResetCountdown(iso: string | undefined, now: number): string {
  if (iso === undefined || iso === "") return ""
  const target = new Date(iso).getTime()
  if (Number.isNaN(target)) return ""
  const diffMs = target - now
  if (diffMs <= 0) return " (ready)"
  const totalMinutes = Math.floor(diffMs / 60_000)
  const days = Math.floor(totalMinutes / (24 * 60))
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return ` (${days}d ${hours}h ${minutes}m)`
  if (hours > 0) return ` (${hours}h ${minutes}m)`
  return ` (${minutes}m)`
}

/** Quota popup rows mirroring the `agy usage` shape: one line per model group
 * (Gemini Models, Claude and GPT models) separated by a blank line and its 1w/5h
 * tiers with two-decimal remaining percent and optional countdown. */
export function quotaRows(
  buckets: Array<{ label: string; group?: string; window?: string; remainingPercent?: number; resetsAt?: string }> | undefined,
  opts: { timeZone?: string; now?: number } = {},
): string[] {
  if (buckets === undefined) return ["Quota has not been loaded yet."]
  if (buckets.length === 0) return ["No quota buckets reported by agy usage."]
  const rows: string[] = []
  let lastGroup: string | undefined
  for (const bucket of buckets) {
    if (bucket.group !== lastGroup) {
      if (bucket.group !== undefined && bucket.group !== "") {
        if (lastGroup !== undefined) rows.push("")
        rows.push(bucket.group)
      }
      lastGroup = bucket.group
    }
    const tier = bucket.window === "weekly" ? "1w" : bucket.window === "5h" ? "5h" : bucket.label
    const remaining = bucket.remainingPercent === undefined ? "unknown" : `${bucket.remainingPercent.toFixed(2)}%`
    const missingReset = bucket.resetsAt === undefined || bucket.resetsAt === ""
    const reset = missingReset
      ? bucket.remainingPercent === 100
        ? "timer not started"
        : "reset time unknown"
      : `${formatResetStamp(bucket.resetsAt, opts)}${opts.now !== undefined ? formatResetCountdown(bucket.resetsAt, opts.now) : ""}`
    rows.push(`  ${tier}: ${remaining} remaining, ${reset}`)
  }
  return rows
}

export function formatSettingProvenance(view: SettingView): string {
  const parts: string[] = []
  if (view.provenance === "default") {
    parts.push("provenance: default (schema default)")
  } else if (view.provenance === "user") {
    parts.push(`provenance: user (${view.sourcePath ?? "user config"})`)
  } else {
    parts.push(`provenance: project (${view.sourcePath ?? "project config"}) - read-only`)
  }
  if (view.validation === "invalid-fallback") {
    parts.push(`validation: invalid-fallback (${view.validationMessage ?? "invalid value"})`)
  }
  if (view.restartPending) {
    parts.push("restart pending: applies on the next agy spawn")
  }
  if (!view.editable) {
    parts.push("not editable through the dashboard")
  }
  if (view.risk === "risky") {
    parts.push(`risk: ${view.reason ?? view.key}`)
  }
  return parts.join("; ")
}

export function buildManualLoginInstructions(accountID: string, home: string): string {
  return [
    `Account ${accountID} is not signed in.`,
    `  HOME="${shellDoubleQuote(home)}" agy login --no-browser`,
    "After signing in, open Status and choose Retry after review, or poll account login status, to recheck whether the account is signed in.",
  ].join("\n")
}

/** Escape a value for safe interpolation inside a double-quoted shell word.
 * Double quote, backslash, dollar, and backtick are backslash-escaped so a
 * hostile account home cannot break out of the `HOME="..."` command. */
function shellDoubleQuote(value: string): string {
  return value.replace(/[\\"$`]/g, (ch) => `\\${ch}`)
}

function formatSettingValue(value: unknown): string {
  if (value === undefined || value === null) return String(value)
  if (typeof value === "object") return JSON.stringify(value)
  return String(value)
}

export function formatSettingPromptDescription(view: SettingView): string {
  const lines: string[] = [
    `Default: ${formatSettingValue(view.defaultValue)}`,
    `Current: ${formatSettingValue(view.effective)}`,
  ]
  if (view.valueType === "string-array") {
    lines.push('Enter a JSON array (e.g. ["a","b"]) or comma-separated values.')
  }
  if (view.validation === "invalid-fallback") {
    lines.push(`Validation: invalid-fallback (${view.validationMessage ?? "invalid value"})`)
  }
  if (view.restartPending) {
    lines.push("Restart pending: applies on the next agy spawn.")
  }
  return lines.join("\n")
}

function formatAccountDescription(account: AccountEntry): string {
  const parts: string[] = [`[${account.ownership}]`]
  const shortID = formatAccountShortID(account.id)
  if (account.accountEmail !== undefined && account.accountEmail !== "") {
    parts.push(shortID)
  }
  if (account.bench !== undefined) {
    parts.push(`benched: ${account.bench.kind}`)
  }
  return parts.join(" · ")
}

function formatBenchRefusal(label: string, bench: NonNullable<AccountEntry["bench"]>): string {
  const appeal = bench.appealUrl !== undefined && bench.appealUrl !== "" ? ` appeal: ${bench.appealUrl}` : ""
  return `Account ${label} is benched (${bench.kind}): ${bench.message}${appeal}`
}

function parseStringArrayInput(input: string): { ok: true; value: string[] } | { ok: false; error: string } {
  const trimmed = input.trim()
  if (trimmed === "") return { ok: true, value: [] }
  if (trimmed.startsWith("[")) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch (error) {
      return { ok: false, error: `invalid JSON array: ${error instanceof Error ? error.message : String(error)}` }
    }
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
      return { ok: false, error: "expected a JSON array of strings" }
    }
    return { ok: true, value: parsed }
  }
  return {
    ok: true,
    value: trimmed
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  }
}

interface WideContentDialog<Content> {
  show(render: () => Content, onClose?: () => void): void
  set(options: Parameters<UI["dialog"]["set"]>[0]): void
}

async function alertFailure(ui: DashboardContext["ui"], title: string, error: unknown): Promise<void> {
  await ui.dialog.alert({ title, message: String(error ?? "an unexpected error occurred") })
}

async function confirmAction(
  ui: DashboardContext["ui"],
  title: string,
  message: string,
  labels: { confirm: string; cancel: string },
): Promise<boolean> {
  const confirmed = await ui.dialog.confirm({ title, message, label: labels })
  return confirmed === true
}

type DashboardStatusPayload = Awaited<ReturnType<DashboardContext["rpc"]["status"]>>

export type DashboardStatus =
  | { available: false }
  | ({ available: true } & DashboardStatusPayload)

/** Formats live dashboard state for the Status option description without raw home paths. */
export function statusDescription(status: DashboardStatus): string {
  if (!status.available) return "state unavailable"
  if (status.accountCount === 0 || status.defaultAccount === undefined) {
    return "no account configured; open Accounts and select Add account..."
  }
  const session = status.activeAccount ?? status.defaultAccount
  const sessionLabel = formatAccountDisplayLabel(session)
  const defaultLabel = formatAccountDisplayLabel(status.defaultAccount)
  const login = status.login
  const emailSuffix =
    login?.accountEmail !== undefined &&
    login.accountEmail !== "" &&
    login.accountEmail !== sessionLabel
      ? ` (${login.accountEmail})`
      : ""
  const parts: string[] = [
    `session: ${sessionLabel} (${session.ownership})`,
    `default: ${defaultLabel} (${status.defaultAccount.ownership})`,
    `login: ${login?.signedIn ? "signed in" : "not signed in"}${emailSuffix}`,
  ]
  if (status.bench !== undefined && status.activeAccount !== undefined) {
    parts.push(`bench: ${status.bench.kind}: ${status.bench.message}`)
  }
  return parts.join("; ")
}

/** Builds the menu options: the six areas in contracted order. */
export function dashboardMenuOptions(status: DashboardStatus): { title: string; value: string; description: string }[] {
  return DASHBOARD_AREAS.map((area) => ({
    title: area.label,
    value: area.id,
    description: area.id === "status" ? statusDescription(status) : area.description,
  }))
}

/** Opens the looping dashboard menu (six areas plus footer Close keybind). */
export async function showDashboard(ctx: DashboardContext): Promise<void> {
  const { ui, rpc, currentSessionID } = ctx
  while (true) {
    let status: DashboardStatus
    try {
      status = { available: true, ...(await rpc.status({ sessionID: currentSessionID })) }
    } catch (error) {
      await alertFailure(ui, "Fetch dashboard state failed", error)
      status = { available: false }
    }
    const choice = await ui.dialog.select({
      title: "Antigravity account dashboard",
      options: dashboardMenuOptions(status),
      actions: [
        {
          bind: DIALOG_CLOSE_BIND,
          title: "Close",
          selection: "none",
          onTrigger: () => {
            ui.dialog.clear()
          },
        },
      ],
    })
    if (choice === undefined) return
    switch (choice) {
      case "status":
        await showStatus(ctx)
        break
      case "accounts":
        await showAccounts(ctx)
        break
      case "quota":
        await showQuota(ctx)
        break
      case "settings":
        await showSettings(ctx)
        break
      case "doctor":
        await showDoctor(ctx)
        break
      case "migrate":
        await showMigrate(ctx)
        break
    }
  }
}

/** Status: session account, global default, runtime, login, and bench state
 * (or explicit zero-account empty state) inside a view-only info dialog. */
export async function showStatus(ctx: DashboardContext): Promise<void> {
  const { rpc, ui, currentSessionID } = ctx
  let force = false

  while (true) {
    let result: DashboardStatusPayload
    try {
      result = force
        ? await rpc.status({ sessionID: currentSessionID, force: true })
        : await rpc.status({ sessionID: currentSessionID })
    } catch (error) {
      await alertFailure(ui, "Status failed", error)
      return
    }
    force = false

    const lines: string[] = []
    let canRetry = false
    let retryAccount: AccountEntry | undefined

    if (result.accountCount === 0 || result.defaultAccount === undefined) {
      lines.push(NO_ACCOUNT_EMPTY_MESSAGE)
      lines.push("Runtime: ACP via agy (opencode-antigravity-acp)")
    } else {
      lines.push(`Global default: ${formatAccountDisplayLabel(result.defaultAccount)} (${result.defaultAccount.ownership})`)
      if (result.activeAccount !== undefined) {
        lines.push(`Session account: ${formatAccountDisplayLabel(result.activeAccount)} (${result.activeAccount.ownership})${result.activeAccount.currentDefault ? " (default)" : ""}`)
      } else if (currentSessionID === undefined) {
        const pendingID = ctx.pendingProfile?.get()
        if (pendingID !== undefined) {
          lines.push(`Pending account (next session): ${formatAccountShortID(pendingID)}`)
        }
      }
      const login = result.login
      const accountSuffix = login?.accountEmail !== undefined && login.accountEmail !== ""
        ? ` as ${login.accountEmail}`
        : ""
      const loginMessage = login?.message ? ` - ${login.message}` : ""
      lines.push(`Login: ${login?.signedIn ? "signed in" : "not signed in"}${accountSuffix}${loginMessage}`)
      if (result.bench !== undefined) {
        lines.push(`Bench: ${result.bench.kind}: ${result.bench.message}${result.bench.appealUrl ? ` appeal: ${result.bench.appealUrl}` : ""}`)
      }
      lines.push("Runtime: ACP via agy (opencode-antigravity-acp)")
      retryAccount = result.activeAccount ?? result.defaultAccount
      canRetry = result.bench !== undefined && retryAccount !== undefined
    }

    const bindings: Record<string, "refresh" | "retry"> = canRetry
      ? { r: "refresh", x: "retry" }
      : { r: "refresh" }
    const footerHint = canRetry
      ? "r refresh   x retry after review   esc close"
      : "r refresh   esc close"

    const { renderInfoView } = await import("./view")
    const action = await showKeyedInfoDialog<"refresh" | "retry">(
      ui.dialog,
      (onAction) =>
        renderInfoView({
          title: "Antigravity status",
          lines,
          bindings,
          footerHint,
          onAction,
        }),
      { size: "medium", centered: false },
    )

    if (action === "refresh") {
      force = true
      continue
    }
    if (action === "retry" && canRetry && result.bench !== undefined && retryAccount !== undefined) {
      const label = formatAccountDisplayLabel(retryAccount)
      const kindLabel = result.activeAccount !== undefined ? "session" : "default"
      const confirmed = await ui.dialog.confirm({
        title: "Retry after review",
        message: `The ${kindLabel} account ${label} is benched (${result.bench.kind}). Clearing the bench requires an explicit retry after review. Retry now?`,
        label: { confirm: "Retry", cancel: "Later" },
      })
      if (confirmed === true) {
        try {
          await rpc.accountRetryAfterReview({ accountID: retryAccount.id })
          ctx.onStateChanged?.()
          await ui.toast.show({
            title: "Bench cleared",
            message: `Retry after review completed for account ${label}; the next turn starts fresh.`,
            variant: "success",
          })
          force = true
        } catch (error) {
          await alertFailure(ui, "Retry after review failed", error)
        }
      }
      continue
    }
    return
  }
}

async function clearPendingAccount(ctx: DashboardContext): Promise<void> {
  ctx.pendingProfile?.set(undefined)
  ctx.onStateChanged?.()
  await ctx.ui.toast.show({
    title: "Pending account cleared",
    message: "Next Antigravity session will use the default account.",
    variant: "info",
  })
}

/** Add account flow: calls accountAddStart, shows sign-in URL, prompts code,
 * calls accountAddComplete, and distinguishes added vs refreshed accounts. */
export async function showAddAccount(ctx: DashboardContext): Promise<string | undefined> {
  const { rpc, ui } = ctx

  await ui.toast.show({
    title: "Adding account",
    message: "Starting sign-in...",
    variant: "info",
  })

  let started
  try {
    started = await rpc.accountAddStart({})
  } catch (error) {
    await alertFailure(ui, "Add account failed", error)
    return undefined
  }
  if (!started.ok || started.pendingID === undefined || started.url === undefined || started.url === "") {
    const manual = started.manualCommand !== undefined && started.manualCommand !== ""
      ? `\n\nManual fallback:\n  ${started.manualCommand}`
      : ""
    await ui.dialog.alert({
      title: "Add account failed",
      message: `${started.message ?? "login did not produce a sign-in URL"}${manual}`,
    })
    return undefined
  }

  await ui.dialog.alert({
    title: "Add Antigravity account",
    message: `Open this sign-in URL in a browser:\n\n${started.url}\n\nThen paste the authorization code below.`,
  })
  const code = await ui.dialog.prompt({
    title: "Paste authorization code",
    description: "Paste the code from the sign-in page.",
  })
  if (code === undefined || code === "") {
    try {
      await rpc.accountAddCancel?.({ pendingID: started.pendingID })
    } catch {
      // Best-effort cancellation: TTL cleanup also reclaims abandoned staging homes.
    }
    return undefined
  }

  let result
  try {
    result = await rpc.accountAddComplete({ pendingID: started.pendingID, code })
  } catch (error) {
    await alertFailure(ui, "Add account failed", error)
    return undefined
  }
  if (!result.ok) {
    const manual = result.manualCommand !== undefined && result.manualCommand !== ""
      ? `\n\nManual fallback:\n  ${result.manualCommand}`
      : ""
    await ui.dialog.alert({
      title: "Add account failed",
      message: `${result.message ?? "login did not complete"}${manual}`,
    })
    return undefined
  }

  ctx.onStateChanged?.()
  const label = result.accountEmail !== undefined && result.accountEmail !== ""
    ? result.accountEmail
    : result.accountID !== undefined
      ? formatAccountShortID(result.accountID)
      : "account"
  if (result.action === "refreshed") {
    await ui.toast.show({
      title: "Account refreshed",
      message: `Refreshed existing account ${label} without changing its sessions or state.`,
      variant: "success",
    })
  } else {
    await ui.toast.show({
      title: "Account added",
      message: `Added account ${label}.`,
      variant: "success",
    })
  }
  return result.accountID
}

function formatModelRef(modelID: string, variant?: string): string {
  return variant !== undefined && variant !== "" ? `${modelID}#${variant}` : modelID
}

async function checkAndApplyModelFallback(ctx: DashboardContext, accountID: string, label: string): Promise<void> {
  const { rpc, ui } = ctx
  const current = ui.model?.current?.()
  if (current?.providerID !== ACP_PROVIDER_ID) return
  if (typeof rpc.accountModels !== "function") return

  let res: Awaited<ReturnType<typeof rpc.accountModels>>
  try {
    res = await rpc.accountModels({ accountID })
  } catch (error) {
    // Fail open: never block or fail an account switch because model probing failed.
    void error
    return
  }
  if (!res || !res.ok || !res.available || res.wireModelIds.length === 0) return

  const supportedModels = res.wireModelIds.map((modelId) => ({ modelId, name: modelId }))
  const check = pickCompatibleFallbackModel({
    currentModelID: current.modelID,
    currentVariant: current.variant,
    supportedModels,
  })
  if (check.compatible || check.fallback === undefined) return

  const fromRef = formatModelRef(current.modelID, current.variant)
  const toRef = formatModelRef(check.fallback.modelID, check.fallback.variant)
  const setModel = ui.model?.set
  if (typeof setModel === "function") {
    const applied = setModel.call(
      ui.model,
      {
        providerID: ACP_PROVIDER_ID,
        modelID: check.fallback.modelID,
        ...(check.fallback.variant !== undefined ? { variant: check.fallback.variant } : {}),
      },
      { recent: true },
    )
    if (applied) {
      await ui.toast.show({
        title: "Model switched",
        message: `Switched model from ${fromRef} to ${toRef} because account ${label} does not support ${current.modelID}.`,
        variant: "info",
      })
      return
    }
  }

  await ui.toast.show({
    title: "Model incompatible with account",
    message: `Account ${label} does not support ${fromRef}. Switch manually to ${toRef}.`,
    variant: "warning",
  })
}

async function selectAccountForTarget(ctx: DashboardContext, account: AccountEntry): Promise<void> {
  const { rpc, ui, currentSessionID } = ctx
  const label = formatAccountDisplayLabel(account)
  if (currentSessionID === undefined) {
    if (account.bench !== undefined) {
      await ui.dialog.alert({
        title: "Account selection refused",
        message: formatBenchRefusal(label, account.bench),
      })
      return
    }
    if (ctx.pendingProfile !== undefined) {
      ctx.pendingProfile.set(account.id)
      ctx.onStateChanged?.()
      await ui.toast.show({
        title: "Pending account",
        message: `Account ${label} selected for the next Antigravity session.`,
        variant: "success",
      })
      await checkAndApplyModelFallback(ctx, account.id, label)
      return
    }
    await ui.dialog.alert({
      title: "Account selection refused",
      message: "No active session is bound to this dashboard view, so no session account can be selected. Open the dashboard from a session, or set a default instead.",
    })
    return
  }

  let result
  try {
    result = await rpc.accountSelect({ sessionID: currentSessionID, accountID: account.id })
  } catch (error) {
    await alertFailure(ui, "Account selection failed", error)
    return
  }
  if ("ok" in result && result.ok === true) {
    ctx.onStateChanged?.()
    if (result.unchanged === true) {
      await ui.toast.show({
        title: "Account unchanged",
        message: `Session already uses account ${label}.`,
        variant: "info",
      })
    } else if (result.continuedConversation === true) {
      await ui.toast.show({
        title: "Account selected",
        message: `Session now uses account ${label}. Conversation continues on the shared agy session (prompt cache starts fresh on the new account).`,
        variant: "info",
      })
    } else if (result.hadStoredSession === true) {
      await ui.toast.show({
        title: "Account selected",
        message: `Session now uses account ${label}. The next turn starts a fresh agy session and replays the OpenCode transcript; old agy-internal state and prompt cache do not carry over.`,
        variant: "info",
      })
    } else {
      await ui.toast.show({
        title: "Account selected",
        message: `Session now uses account ${label}.`,
        variant: "success",
      })
    }
    await checkAndApplyModelFallback(ctx, account.id, label)
    return
  }
  await ui.dialog.alert({
    title: "Account selection refused",
    message: `${result.code}: ${result.message}`,
  })
}

/** Deletes an account: confirmation, optional plugin-owned home deletion
 * (showing the raw home path only here), RPC call, immediate zero-account
 * notification, and default-promotion toast when applicable. */
async function deleteAccountAction(
  ctx: DashboardContext,
  account: AccountEntry,
  remainingCount: number,
): Promise<boolean> {
  const { rpc, ui } = ctx
  const label = formatAccountDisplayLabel(account)
  const confirmed = await confirmAction(
    ui,
    `Delete account ${label}`,
    `Remove account ${label} from the configuration?`,
    { confirm: "Delete", cancel: "Cancel" },
  )
  if (!confirmed) return false

  let deleteHome = false
  if (account.ownership === "plugin") {
    deleteHome = await confirmAction(
      ui,
      "Delete account home",
      `Account ${label} is plugin-owned at ${account.home}. Delete the home directory too? This cannot be undone.`,
      { confirm: "Delete home", cancel: "Keep home" },
    )
  }

  try {
    const result = await rpc.accountDelete({ accountID: account.id, deleteHome })
    if (ctx.pendingProfile?.get() === account.id) {
      ctx.pendingProfile.set(undefined)
    }
    ctx.onStateChanged?.(remainingCount === 0 ? { accountCount: 0 } : undefined)
    const promotedNote = result.newDefaultAccountID !== undefined
      ? ` New default: ${
          result.newDefaultEmail !== undefined && result.newDefaultEmail !== ""
            ? result.newDefaultEmail
            : formatAccountShortID(result.newDefaultAccountID)
        }.`
      : ""
    await ui.toast.show({
      title: "Account deleted",
      message: `Account ${label} deleted (home: ${result.homeStatus}, cleared sessions: ${result.clearedSessions.length}).${promotedNote}`,
      variant: "success",
    })
    return true
  } catch (error) {
    await alertFailure(ui, "Delete failed", error)
    return false
  }
}

/** Accounts: nested loops (Accounts list <-> Account actions) with Add account...
 * primary action, no Create profile or Rename actions, and explicit empty state. */
export async function showAccounts(ctx: DashboardContext): Promise<void> {
  const { rpc, ui, currentSessionID } = ctx

  while (true) {
    let accounts: AccountEntry[]
    try {
      accounts = (await rpc.accounts({})).accounts
    } catch (error) {
      await alertFailure(ui, "Accounts failed", error)
      return
    }

    const pendingID = currentSessionID === undefined ? ctx.pendingProfile?.get() : undefined
    const options: Array<{ title: string; value: string; description?: string }> = accounts.map((account) => {
      const label = formatAccountDisplayLabel(account)
      const tags: string[] = []
      if (account.currentDefault) tags.push("- default")
      if (pendingID === account.id) tags.push("- next")
      if (account.bench !== undefined) tags.push("[benched]")
      return {
        title: tags.length > 0 ? `${label} ${tags.join(" ")}` : label,
        value: account.id,
        description: formatAccountDescription(account),
      }
    })
    options.push({
      title: "Add account...",
      value: ADD_ACCOUNT_VALUE,
      description: accounts.length === 0 ? NO_ACCOUNT_EMPTY_MESSAGE : "Sign in to add or refresh an Antigravity account",
    })

    let triggered: "add" | "clear-pending" | undefined
    const actions: Array<{
      bind: string
      title: string
      selection: "none"
      onTrigger: () => void
    }> = [
      {
        bind: ACCOUNT_ADD_BIND,
        title: "Add account",
        selection: "none",
        onTrigger: () => {
          triggered = "add"
          ui.dialog.clear()
        },
      },
    ]
    if (currentSessionID === undefined && pendingID !== undefined) {
      actions.push({
        bind: ACCOUNT_CLEAR_PENDING_BIND,
        title: "Clear pending account",
        selection: "none",
        onTrigger: () => {
          triggered = "clear-pending"
          ui.dialog.clear()
        },
      })
    }
    actions.push({
      bind: DIALOG_CLOSE_BIND,
      title: "Close",
      selection: "none",
      onTrigger: () => {
        ui.dialog.clear()
      },
    })

    const choice = await ui.dialog.select({ title: "Accounts", options, actions })
    if (triggered === "clear-pending") {
      await clearPendingAccount(ctx)
      continue
    }
    if (triggered === "add" || choice === ADD_ACCOUNT_VALUE) {
      await showAddAccount(ctx)
      continue
    }
    if (choice === undefined) return

    const account = accounts.find((entry) => entry.id === choice)
    if (account === undefined) continue
    const label = formatAccountDisplayLabel(account)

    while (true) {
      const actionOptions: Array<{ title: string; value: string; description?: string }> = [
        {
          title: "Use for this session",
          value: "select",
          description: currentSessionID === undefined && ctx.pendingProfile !== undefined
            ? "Queue for the next Antigravity session"
            : undefined,
        },
        { title: "Set default", value: "set-default" },
        { title: "Re-auth", value: "reauth" },
      ]
      if (account.bench !== undefined) {
        actionOptions.push({ title: "Retry after review", value: "retry" })
      }
      actionOptions.push(
        { title: "Delete", value: "delete" },
        { title: "Back", value: "back" },
      )

      const action = await ui.dialog.select({
        title: `Account ${label}`,
        options: actionOptions,
      })
      if (action === undefined || action === "back" || action === "cancel") break

      switch (action) {
        case "select":
          await selectAccountForTarget(ctx, account)
          break
        case "set-default": {
          try {
            await rpc.accountSetDefault({ accountID: account.id })
            ctx.onStateChanged?.()
            await ui.toast.show({
              title: "Default account",
              message: `Account ${label} is now the default.`,
              variant: "success",
            })
          } catch (error) {
            await alertFailure(ui, "Set default failed", error)
          }
          break
        }
        case "reauth":
          await showReauth(ctx, account.id, label)
          break
        case "retry": {
          try {
            await rpc.accountRetryAfterReview({ accountID: account.id })
            ctx.onStateChanged?.()
            await ui.toast.show({
              title: "Retry after review",
              message: `Retry after review completed for account ${label}.`,
              variant: "success",
            })
          } catch (error) {
            await alertFailure(ui, "Retry after review failed", error)
          }
          break
        }
        case "delete": {
          const deleted = await deleteAccountAction(ctx, account, Math.max(0, accounts.length - 1))
          if (!deleted) continue
          break
        }
      }
      break
    }
  }
}

/** Single-step quick account picker invoked from the footer badge,
 * `/ag account`, `/ag-profile`, and `/models`. */
export async function showQuickAccountPicker(ctx: DashboardContext): Promise<void> {
  const { rpc, ui, currentSessionID } = ctx
  let accounts: AccountEntry[]
  try {
    accounts = (await rpc.accounts({})).accounts
  } catch (error) {
    await alertFailure(ui, "Accounts failed", error)
    return
  }

  let activeAccountID: string | undefined
  if (currentSessionID !== undefined && accounts.length > 0) {
    try {
      const status = await rpc.status({ sessionID: currentSessionID })
      activeAccountID = (status.activeAccount ?? status.defaultAccount)?.id
    } catch (error) {
      await alertFailure(ui, "Status failed", error)
    }
  }

  const pendingID = currentSessionID === undefined ? ctx.pendingProfile?.get() : undefined
  const options: Array<{ title: string; value: string; description?: string }> = accounts.map((account) => {
    const label = formatAccountDisplayLabel(account)
    const tags: string[] = []
    if (currentSessionID !== undefined && account.id === activeAccountID) tags.push("- current")
    if (account.currentDefault) tags.push("- default")
    if (currentSessionID === undefined && account.id === pendingID) tags.push("- next")
    if (account.bench !== undefined) tags.push("[benched]")
    return {
      title: tags.length > 0 ? `${label} ${tags.join(" ")}` : label,
      value: account.id,
      description: formatAccountDescription(account),
    }
  })

  if (currentSessionID === undefined && pendingID !== undefined) {
    options.push({
      title: "Clear pending account",
      value: CLEAR_PENDING_VALUE,
      description: `Stop queuing account ${formatAccountShortID(pendingID)} for the next session`,
    })
  }
  options.push({
    title: "Add account...",
    value: ADD_ACCOUNT_VALUE,
    description: accounts.length === 0 ? NO_ACCOUNT_EMPTY_MESSAGE : "Sign in to add or refresh an Antigravity account",
  })

  const choice = await ui.dialog.select({
    title: "Switch Antigravity account",
    options,
    current: currentSessionID !== undefined ? activeAccountID : pendingID,
  })
  if (choice === undefined) return
  if (choice === CLEAR_PENDING_VALUE) {
    await clearPendingAccount(ctx)
    return
  }
  if (choice === ADD_ACCOUNT_VALUE) {
    await showAddAccount(ctx)
    return
  }

  const account = accounts.find((entry) => entry.id === choice)
  if (account === undefined) return
  await selectAccountForTarget(ctx, account)
}

/** Re-auth: single-stage sign-in inside an existing account's own home. */
export async function showReauth(ctx: DashboardContext, accountID: string, displayLabel?: string): Promise<void> {
  const { rpc, ui } = ctx
  const label = displayLabel ?? formatAccountShortID(accountID)

  await ui.toast.show({
    title: "Re-authenticating",
    message: `Starting sign-in for account ${label}...`,
    variant: "info",
  })

  let started
  try {
    started = await rpc.accountReauthStart({ accountID })
  } catch (error) {
    await alertFailure(ui, `Re-auth failed for ${label}`, error)
    return
  }
  if (started.alreadySignedIn === true) {
    const emailPart = started.accountEmail !== undefined && started.accountEmail !== ""
      ? ` as ${started.accountEmail}`
      : ""
    const overwrite = await confirmAction(
      ui,
      `Overwrite credentials for ${label}?`,
      `Account ${label} is already signed in${emailPart}. Sign in again to overwrite existing credentials?`,
      { confirm: "Overwrite", cancel: "Cancel" },
    )
    if (!overwrite) return
    try {
      started = await rpc.accountReauthStart({ accountID, force: true })
    } catch (error) {
      await alertFailure(ui, `Re-auth failed for ${label}`, error)
      return
    }
  }
  if (started.url === undefined || started.url === "") {
    const manual = started.manualCommand ?? buildManualLoginInstructions(label, "")
    await ui.dialog.alert({
      title: `Re-auth failed for ${label}`,
      message: `${started.message ?? "login did not produce a sign-in URL"}\n\nManual fallback:\n  ${manual}`,
    })
    await recheckLoginStatus(ctx, accountID, label)
    return
  }

  await ui.dialog.alert({
    title: `Re-auth account ${label}`,
    message: `Open this sign-in URL in a browser:\n\n${started.url}\n\nThen paste the authorization code below.`,
  })
  const code = await ui.dialog.prompt({
    title: `Paste authorization code for ${label}`,
    description: "Paste the code from the sign-in page.",
  })
  if (code === undefined || code === "") return

  let result
  try {
    result = await rpc.accountReauthComplete({ accountID, code })
  } catch (error) {
    await alertFailure(ui, `Re-auth failed for ${label}`, error)
    await recheckLoginStatus(ctx, accountID, label)
    return
  }
  if (result.ok === true || result.alreadySignedIn === true) {
    ctx.onStateChanged?.()
    const emailPart = result.accountEmail !== undefined && result.accountEmail !== ""
      ? ` as ${result.accountEmail}`
      : ""
    await ui.toast.show({
      title: "Signed in",
      message: `Signed in to account ${label}${emailPart}.`,
      variant: "success",
    })
    return
  }
  const manual = result.manualCommand ?? buildManualLoginInstructions(label, "")
  await ui.dialog.alert({
    title: `Re-auth failed for ${label}`,
    message: `${result.message ?? "login did not complete"}\n\nManual fallback:\n  ${manual}`,
  })
  await recheckLoginStatus(ctx, accountID, label)
}

async function recheckLoginStatus(ctx: DashboardContext, accountID: string, label: string): Promise<void> {
  const { rpc, ui } = ctx
  const recheck = await ui.dialog.confirm({
    title: "Recheck login status",
    message: `Recheck whether account ${label} is now signed in?`,
    label: { confirm: "Recheck", cancel: "Cancel" },
  })
  if (recheck !== true) return
  try {
    const status = await rpc.accountLoginStatus({ accountID })
    ctx.onStateChanged?.()
    const emailPart = status.accountEmail !== undefined && status.accountEmail !== ""
      ? ` as ${status.accountEmail}`
      : ""
    await ui.dialog.alert({
      title: "Login status",
      message: `${status.signedIn ? "signed in" : "not signed in"}${emailPart} - ${status.message}`,
    })
  } catch (error) {
    await alertFailure(ui, "Login status failed", error)
  }
}

/** Quota: view-only dialog displaying cache freshness and bucket rows. */
export async function showQuota(ctx: DashboardContext): Promise<void> {
  const { rpc, ui, currentSessionID, now } = ctx
  let accountID: string
  let accountLabel: string
  try {
    const status = await rpc.status({ sessionID: currentSessionID })
    const target = status.activeAccount ?? status.defaultAccount
    if (status.accountCount === 0 || target === undefined) {
      await ui.dialog.alert({ title: "Quota", message: NO_ACCOUNT_EMPTY_MESSAGE })
      return
    }
    accountID = target.id
    accountLabel = formatAccountDisplayLabel(target)
  } catch (error) {
    await alertFailure(ui, "Quota failed", error)
    return
  }

  let force = false
  while (true) {
    await ui.toast.show({
      title: "Quota",
      message: force ? "Fetching fresh quota..." : "Reading cached quota...",
      variant: "info",
    })
    let result
    try {
      result = await rpc.quotaGet({ accountID, force })
    } catch (error) {
      await alertFailure(ui, "Quota failed", error)
      return
    }
    force = false

    const currentNow = now ? now() : Date.now()
    if (result.ok) {
      ctx.onQuotaUpdated?.({
        accountID,
        buckets: result.buckets,
        fetchedAt: result.fetchedAt,
      })
    }
    const state = formatQuotaCacheState(result.fetchedAt, currentNow)
    const rows = result.ok ? quotaRows(result.buckets, { now: currentNow }) : [`Error: ${result.error}`]
    const { renderInfoView } = await import("./view")
    const action = await showKeyedInfoDialog<"refresh" | "switch">(
      ui.dialog,
      (onAction) =>
        renderInfoView({
          title: `Quota - ${accountLabel}`,
          subtitle: state.label,
          lines: rows,
          bindings: { r: "refresh", s: "switch" },
          footerHint: "r refresh   s switch account   esc close",
          onAction,
        }),
      { size: "medium", centered: false },
    )

    if (action === "refresh") {
      force = true
      continue
    }
    if (action === "switch") {
      const outcome = await switchAccountForQuota(ctx, accountID)
      if (outcome.kind === "switched") {
        accountID = outcome.accountID
        accountLabel = outcome.label
      } else if (outcome.kind === "no-other-accounts") {
        await ui.toast.show({
          title: "Quota",
          message: "No other accounts are configured.",
          variant: "info",
        })
      }
      continue
    }
    return
  }
}

async function showKeyedInfoDialog<Action extends string, Content = unknown>(
  dialog: WideContentDialog<Content> & { clear(): void },
  render: (onAction: (action: Action) => void) => Content,
  options: { size?: "medium" | "large" | "xlarge"; centered?: boolean } = {},
): Promise<Action | "close"> {
  const { size = "medium", centered = false } = options
  let closed = false
  let settled = false
  let resolveAction!: (action: Action | "close") => void
  const wait = new Promise<Action | "close">((resolve) => {
    resolveAction = resolve
  })
  const done = (action: Action | "close"): void => {
    if (settled) return
    settled = true
    resolveAction(action)
  }
  dialog.show(
    () =>
      render((action) => {
        done(action)
        dialog.clear()
      }),
    () => {
      closed = true
      done("close")
    },
  )
  if (!closed) {
    dialog.set({ size, centered })
  }
  return wait
}

type QuotaSwitchOutcome =
  | { kind: "switched"; accountID: string; label: string }
  | { kind: "cancelled" }
  | { kind: "no-other-accounts" }

async function switchAccountForQuota(
  ctx: DashboardContext,
  currentAccountID: string,
): Promise<QuotaSwitchOutcome> {
  const { rpc, ui } = ctx
  let accounts: AccountEntry[]
  try {
    accounts = (await rpc.accounts({})).accounts
  } catch (error) {
    await alertFailure(ui, "Accounts failed", error)
    return { kind: "no-other-accounts" }
  }
  const otherAccounts = accounts.filter((account) => account.id !== currentAccountID)
  if (otherAccounts.length === 0) return { kind: "no-other-accounts" }
  const choice = await ui.dialog.select({
    title: "Switch account",
    options: otherAccounts.map((account) => ({
      title: formatAccountDisplayLabel(account),
      value: account.id,
      description: formatAccountDescription(account),
    })),
  })
  if (choice === undefined) return { kind: "cancelled" }
  const picked = otherAccounts.find((account) => account.id === choice)
  return {
    kind: "switched",
    accountID: choice,
    label: picked !== undefined ? formatAccountDisplayLabel(picked) : formatAccountShortID(choice),
  }
}

type SettingEditInput =
  | { kind: "cancel" }
  | { kind: "invalid" }
  | { kind: "value"; value: unknown }

async function promptSettingValue(ui: DashboardContext["ui"], view: SettingView): Promise<SettingEditInput> {
  const title = `Set ${view.key}`
  const promptDescription = formatSettingPromptDescription(view)

  if (view.valueType === "boolean") {
    const selected = await ui.dialog.select({
      title,
      current: view.effective === true ? "true" : "false",
      options: [
        { title: "true", value: "true", description: view.effective === true ? "current" : undefined },
        { title: "false", value: "false", description: view.effective === false ? "current" : undefined },
      ],
    })
    if (selected === undefined) return { kind: "cancel" }
    return { kind: "value", value: selected === "true" }
  }

  if (view.valueType === "enum") {
    const options: Array<{ title: string; value: string; description?: string }> = []
    if (view.optional === true) {
      options.push({
        title: "(unset)",
        value: UNSET_SENTINEL,
        description: view.effective === undefined ? "current" : "Clear value and use default behavior",
      })
    }
    for (const option of view.enumValues ?? []) {
      options.push({
        title: option,
        value: option,
        description: view.effective === option ? "current" : undefined,
      })
    }
    const current = view.effective === undefined && view.optional === true
      ? UNSET_SENTINEL
      : typeof view.effective === "string"
        ? view.effective
        : undefined
    const selected = await ui.dialog.select({ title, current, options })
    if (selected === undefined) return { kind: "cancel" }
    return { kind: "value", value: selected === UNSET_SENTINEL ? null : selected }
  }

  if (view.valueType === "number") {
    const input = await ui.dialog.prompt({
      title,
      description: promptDescription,
      value: String(view.effective ?? ""),
    })
    if (input === undefined) return { kind: "cancel" }
    const trimmed = input.trim()
    const num = trimmed === "" ? Number.NaN : Number(trimmed)
    if (!Number.isFinite(num)) {
      await ui.dialog.alert({
        title: "Invalid number",
        message: `Expected a finite number for ${view.key}, got "${input}".`,
      })
      return { kind: "invalid" }
    }
    return { kind: "value", value: num }
  }

  if (view.valueType === "string-array") {
    const input = await ui.dialog.prompt({
      title,
      description: promptDescription,
      value: Array.isArray(view.effective) ? view.effective.join(", ") : formatSettingValue(view.effective ?? ""),
    })
    if (input === undefined) return { kind: "cancel" }
    const parsed = parseStringArrayInput(input)
    if (!parsed.ok) {
      await ui.dialog.alert({
        title: "Invalid string list",
        message: `Could not parse ${view.key}: ${parsed.error}.`,
      })
      return { kind: "invalid" }
    }
    return { kind: "value", value: parsed.value }
  }

  const input = await ui.dialog.prompt({
    title,
    description: promptDescription,
    value: String(view.effective ?? ""),
  })
  if (input === undefined) return { kind: "cancel" }
  return { kind: "value", value: input }
}

/** Settings editor: looping list <-> typed key editor. */
export async function showSettings(ctx: DashboardContext): Promise<void> {
  const { rpc, ui } = ctx

  while (true) {
    let settings: SettingView[] = []
    let diagnostics: ConfigDiagnostic[] = []
    let ignoredKeys: LoadedConfig["ignoredKeys"] = []
    try {
      const result = await rpc.settingsList({}) as {
        settings: SettingView[]
        diagnostics: ConfigDiagnostic[]
        ignoredKeys: LoadedConfig["ignoredKeys"]
      }
      settings = result.settings
      diagnostics = result.diagnostics
      ignoredKeys = result.ignoredKeys
    } catch (error) {
      await alertFailure(ui, "Settings failed", error)
      return
    }

    const editable = settings.filter((view) => view.editable)
    if (editable.length === 0) {
      const lines: string[] = ["No settings are editable through the dashboard."]
      for (const diagnostic of diagnostics) {
        lines.push(`Diagnostic: ${diagnostic.code}: ${diagnostic.message}`)
      }
      for (const ignored of ignoredKeys) {
        lines.push(`Ignored: ${ignored.key} (${ignored.source}): ${ignored.reason}`)
      }
      await ui.dialog.alert({ title: "Settings", message: lines.join("\n") })
      return
    }

    const choice = await ui.dialog.select({
      title: "Settings",
      options: editable.map((view) => ({
        title: view.key,
        value: view.key,
        description: formatSettingProvenance(view),
      })),
      actions: [
        {
          bind: DIALOG_CLOSE_BIND,
          title: "Close",
          selection: "none",
          onTrigger: () => {
            ui.dialog.clear()
          },
        },
      ],
    })
    if (choice === undefined) return

    const view = settings.find((v) => v.key === choice)
    if (view === undefined) continue

    const edit = await promptSettingValue(ui, view)
    if (edit.kind !== "value") continue
    const parsed = edit.value

    const riskyUpdate =
      view.risk === "risky" &&
      ((view.key === "acp_auto_approve" && parsed === true) || (view.key === "acp_permission_fallback" && parsed === "allow"))

    if (riskyUpdate) {
      const consequence =
        view.key === "acp_auto_approve"
          ? "Enabling acp_auto_approve automatically approves every tool call without per-turn consent; tools can read files, run commands, and access the network without asking you first."
          : "Setting acp_permission_fallback to allow silently permits actions that would otherwise require approval."
      const confirmed = await ui.dialog.confirm({
        title: `Confirm risky change to ${view.key}`,
        message: `Security consequence: ${consequence}\n\nSave ${view.key} = ${formatSettingValue(parsed)} anyway?`,
        label: { confirm: "Save", cancel: "Cancel" },
      })
      if (confirmed !== true) {
        await ui.toast.show({ title: "Save cancelled", message: `No changes were written for ${view.key}.`, variant: "info" })
        continue
      }
    }

    let result
    try {
      result = await rpc.settingsSave({ updates: { [view.key]: parsed }, confirmRisky: riskyUpdate })
    } catch (error) {
      await alertFailure(ui, "Save failed", error)
      continue
    }
    if (!result.ok) {
      await ui.dialog.alert({ title: "Save failed", message: `${result.code ?? "error"}: ${result.message ?? "save failed"}` })
      continue
    }
    const value = result.value
    if (value === undefined) {
      await ui.dialog.alert({ title: "Save failed", message: "save returned no result" })
      continue
    }
    ctx.onStateChanged?.()
    await ui.toast.show({ title: "Settings saved", message: `Saved ${view.key} to ${value.path}.`, variant: "success" })
    if (view.applies === "spawn") {
      await ui.dialog.alert({
        title: "Spawn-time setting pending",
        message: `${view.key} is a spawn-time setting; the saved value stays pending until the account runtime is recreated.`,
      })
    }
  }
}

/** Formats a doctor report for the custom dialog surface without raw home paths. */
export function formatDoctorReport(report: DoctorReport, collectedAt?: number): string {
  const lines: string[] = [
    "Antigravity doctor",
    collectedAt === undefined
      ? "Snapshot is static until refreshed."
      : `Snapshot collected at ${new Date(collectedAt).toISOString()}; static until refreshed.`,
    "",
  ]
  lines.push(`agy: ${report.agy.path} - ${report.agy.reachable ? "reachable" : "not reachable"}${report.agy.error ? ` (${report.agy.error})` : ""}`)
  lines.push(`ACP: ${report.acp.available ? "available" : "not available"}${report.acp.capabilities.length > 0 ? ` (${report.acp.capabilities.join(", ")})` : ""}${report.acp.error ? ` (${report.acp.error})` : ""}`)
  if (report.activeProfile !== undefined) {
    lines.push(`Active account: ${formatAccountShortID(report.activeProfile.id)} (${report.activeProfile.ownership})`)
  }
  for (const { profileID, record } of report.benches) {
    lines.push(`Bench on ${formatAccountShortID(profileID)}: ${record.kind}: ${record.message}${record.appealUrl ? ` appeal: ${record.appealUrl}` : ""}`)
  }
  for (const diagnostic of report.config.diagnostics) {
    lines.push(`Config diagnostic: ${diagnostic.code}: ${diagnostic.message}${diagnostic.key ? ` (key: ${diagnostic.key})` : ""}`)
  }
  for (const ignored of report.config.ignoredKeys) {
    lines.push(`Ignored key: ${ignored.key} (${ignored.source}): ${ignored.reason}`)
  }
  if (report.compaction.diagnostic !== undefined) {
    lines.push(`Compaction: ${report.compaction.diagnostic}`)
  }
  for (const artifact of report.legacyArtifacts) {
    lines.push(`Legacy artifact: ${artifact}`)
  }
  for (const incident of report.incidents) {
    lines.push(`Incident (${incident.scope}): ${incident.message}${incident.appealUrl ? ` appeal: ${incident.appealUrl}` : ""}`)
  }
  const expose = report.expose
  lines.push(`Tool exposure: ${expose.enabled ? "enabled" : "disabled"}${expose.bridgeInjected ? " (bridge injected)" : ""}${expose.capabilities.length > 0 ? ` capabilities: ${expose.capabilities.join(", ")}` : ""}`)
  if (expose.allowlist.length > 0) {
    lines.push(`Allowlist: ${expose.allowlist.join(", ")}`)
  }
  lines.push("")
  lines.push("All commands above are copy-only: run them manually. Doctor never repairs state silently.")
  return lines.join("\n")
}

const DEFAULT_DOCTOR_PAGE_SIZE = 10

export interface PaginatedDoctorReport {
  readonly text: string
  readonly page: number
  readonly pageCount: number
  readonly startLine: number
  readonly endLine: number
  readonly totalLines: number
  readonly indicator?: string
}

export function paginateDoctorReport(
  content: string,
  page: number,
  pageSize = DEFAULT_DOCTOR_PAGE_SIZE,
): PaginatedDoctorReport {
  const safePageSize = Math.max(1, Math.floor(pageSize))
  const allLines = content.split("\n")
  const hasHeader = allLines.length >= 3 && allLines[2] === ""
  const header = hasHeader ? allLines.slice(0, 2) : []
  const bodyLines = hasHeader ? allLines.slice(3) : allLines
  const totalLines = bodyLines.length
  const pageCount = Math.max(1, Math.ceil(totalLines / safePageSize))
  const clampedPage = Math.max(0, Math.min(page, pageCount - 1))
  if (pageCount === 1) {
    return {
      text: content,
      page: 0,
      pageCount: 1,
      startLine: 1,
      endLine: totalLines,
      totalLines,
    }
  }
  const startIndex = clampedPage * safePageSize
  const endIndex = Math.min(startIndex + safePageSize, totalLines)
  const indicator = `Page ${clampedPage + 1} of ${pageCount} (lines ${startIndex + 1}-${endIndex} of ${totalLines})`
  const slice = bodyLines.slice(startIndex, endIndex)
  const sections = hasHeader
    ? [...header, "", ...slice, "", indicator]
    : [...slice, "", indicator]
  return {
    text: sections.join("\n"),
    page: clampedPage,
    pageCount,
    startLine: startIndex + 1,
    endLine: endIndex,
    totalLines,
    indicator,
  }
}

/** Doctor: view-only diagnostics rendered via `renderInfoView` + `showKeyedInfoDialog`. */
export async function showDoctor(ctx: DashboardContext, options: { pageSize?: number } = {}): Promise<void> {
  const { rpc, ui, now } = ctx
  const pageSize = options.pageSize ?? DEFAULT_DOCTOR_PAGE_SIZE
  let content = ""
  let page = 0
  let needsLoad = true

  while (true) {
    if (needsLoad) {
      await ui.toast.show({
        title: "Doctor",
        message: "Collecting diagnostics...",
        variant: "info",
      })
      let report: DoctorReport
      try {
        report = (await rpc.doctor({})) as DoctorReport
      } catch (error) {
        await alertFailure(ui, "Doctor failed", error)
        return
      }
      content = formatDoctorReport(report, now ? now() : Date.now())
      page = 0
      needsLoad = false
    }

    const slice = paginateDoctorReport(content, page, pageSize)
    page = slice.page
    const bindings: Record<string, "refresh" | "prev" | "next"> = { r: "refresh" }
    const hints: string[] = ["r refresh"]
    if (slice.pageCount > 1 && slice.page > 0) {
      bindings.p = "prev"
      hints.push("p prev")
    }
    if (slice.pageCount > 1 && slice.page < slice.pageCount - 1) {
      bindings.n = "next"
      hints.push("n next")
    }
    hints.push("esc close")

    const title = slice.pageCount > 1 ? `Doctor (${slice.page + 1}/${slice.pageCount})` : "Doctor"
    const { renderInfoView } = await import("./view")
    const action = await showKeyedInfoDialog<"refresh" | "prev" | "next">(
      ui.dialog,
      (onAction) =>
        renderInfoView({
          title,
          lines: slice.text.split("\n"),
          bindings,
          footerHint: hints.join("   "),
          onAction,
        }),
      { size: "medium", centered: false },
    )
    if (action === "refresh") {
      needsLoad = true
      continue
    }
    if (action === "prev" && slice.page > 0) {
      page = slice.page - 1
      continue
    }
    if (action === "next" && slice.page < slice.pageCount - 1) {
      page = slice.page + 1
      continue
    }
    return
  }
}

/** Migrate: explicit confirmation, then reports backup path, removed keys,
 * and preserved unknown keys. */
export async function showMigrate(ctx: DashboardContext): Promise<void> {
  const { rpc, ui } = ctx
  const confirmed = await ui.dialog.confirm({
    title: "Migrate user config to v3",
    message: "This will rewrite the user config as v3: create a backup, remove obsolete keys, and preserve unknown keys. Project config is never edited. Continue?",
    label: { confirm: "Migrate", cancel: "Cancel" },
  })
  if (confirmed !== true) {
    await ui.toast.show({ title: "Migration cancelled", message: "No changes were written.", variant: "info" })
    return
  }

  let result
  try {
    result = await rpc.migrate({})
  } catch (error) {
    await alertFailure(ui, "Migrate failed", error)
    return
  }
  if (!result.ok) {
    await ui.dialog.alert({ title: "Migration failed", message: `${result.code ?? "error"}: ${result.message ?? "migration failed"}` })
    return
  }
  const value = result.value as { path: string; removedKeys: string[]; preservedUnknownKeys: string[]; backup?: BackupInfo } | undefined
  if (value === undefined) {
    await ui.dialog.alert({ title: "Migration failed", message: "migration returned no result" })
    return
  }
  const lines: string[] = [`Migration complete: ${value.path}`]
  if (value.backup !== undefined) {
    lines.push(`Backup: ${value.backup.path}`)
  }
  if (value.removedKeys.length > 0) {
    lines.push(`Removed: ${value.removedKeys.join(", ")}`)
  }
  if (value.preservedUnknownKeys.length > 0) {
    lines.push(`Preserved unknown keys: ${value.preservedUnknownKeys.join(", ")}`)
  }
  await ui.dialog.alert({ title: "Migration complete", message: lines.join("\n") })
}
