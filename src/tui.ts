// Purpose: /antigravity (alias /ag) TUI plugin registering dashboard/picker commands, reactive footer badges, pre-Turn-1 pending profile binding, fork /auth and /models hooks, and stock session.created fallback.
// Data & Logic Flow: AntigravityTuiPlugin.setup builds a shared pending-profile store and BadgeSnapshot signal, binds footer slot claims guarded by active route and ACP provider, wires experimental.providerUi when available (falling back to ctx.data.on("session.created")), and dispatches dashboard/picker flows in src/tui/panels.ts.
// Key Components: AntigravityTuiPlugin, BadgeSnapshot, formatProfileBadge, resolveBadgeColor, formatAuthEntryStatus, shouldRenderBadgeSlot

import type { Plugin } from "@opencode/plugin/tui"
import type { RpcClient } from "@opencode/client"
import type { JSX } from "@opentui/solid"
import { createComponent, createMemo, createSignal, Show } from "solid-js"
import { AntigravityDashboardRpc } from "./plugin/dashboard-rpc"
import {
  showDashboard,
  showProfiles,
  showQuickProfilePicker,
  type DashboardContext,
} from "./tui/panels"

/**
 * `/antigravity` (alias `/ag`) TUI plugin: the agy-only profile dashboard.
 *
 * Plugin id is `opencode-antigravity-acp`. Registers:
 * - `/antigravity` (alias `/ag`, launches dashboard immediately from autocomplete)
 * - `/ag-profile` (alias `/antigravity-profile`)
 * - route-guarded `home.footer.status` and `prompt.footer.status` badges
 *   visible only when `antigravity-acp` is the active model provider
 * - fork `ctx.experimental.providerUi` registration (`/auth`, `/models`, and
 *   deterministic pre-Turn-1 `onSessionCreated` binding) via structural
 *   feature detection so the plugin compiles against older `@opencode/plugin`
 *   definitions without casts
 * - stock OpenCode fallback via `ctx.data.on("session.created")`
 *
 * `accountEmail` stays strictly in memory for TUI display and is never logged
 * or persisted.
 */

const ACP_PROVIDER_ID = "antigravity-acp"
const PENDING_PROFILE_STORAGE_KEY = "antigravity.pendingProfile"
const DEFAULT_TERMINAL_WIDTH = 120

export const BADGE_EMAIL_MIN_WIDTH = 96

export interface BadgeSnapshot {
  readonly profileID: string
  readonly accountEmail?: string
  readonly pending: boolean
  readonly signedIn: boolean
  readonly benched: boolean
}

export type BadgeTone = "muted" | "base" | "warning" | "error"

export interface FormattedProfileBadge {
  readonly text: string
  readonly tone: BadgeTone
}

export interface ExperimentalProviderAuthStatus {
  readonly connected: boolean
  readonly summary?: string
  readonly attention?: "warning" | "error"
}

interface ExperimentalProviderUiRegistration {
  readonly providerID: string
  readonly auth?: {
    readonly id: string
    readonly name: string
    readonly category?: string
    readonly searchText?: string
    readonly status: () => ExperimentalProviderAuthStatus
    readonly run: () => void | Promise<void>
  }
  readonly modelPickerAction?: {
    readonly title: string
    readonly bind?: string
    readonly run: (input: {
      readonly providerID: string
      readonly modelID: string
    }) => void | Promise<void>
  }
  readonly filterModel?: (input: {
    readonly providerID: string
    readonly modelID: string
    readonly sessionID?: string
  }) => boolean
  readonly onSessionCreated?: (input: {
    readonly sessionID: string
    readonly model: { readonly providerID: string; readonly modelID: string }
  }) => void | Promise<void>
}

interface ExperimentalProviderUi {
  register(registration: ExperimentalProviderUiRegistration): () => void
}

interface PendingProfileStore {
  pendingProfileID?: string
}

/** Formats the active/pending profile badge text and semantic tone. Omits
 * `accountEmail` below 96 columns so surrounding footer controls never clip. */
export function formatProfileBadge(snapshot: BadgeSnapshot, width: number): FormattedProfileBadge {
  const showEmail =
    width >= BADGE_EMAIL_MIN_WIDTH &&
    snapshot.accountEmail !== undefined &&
    snapshot.accountEmail !== ""
  if (snapshot.benched) {
    return {
      text: `ag: ${snapshot.profileID} (benched)`,
      tone: "error",
    }
  }
  if (!snapshot.signedIn) {
    return {
      text: `ag: ${snapshot.profileID} (signed out)`,
      tone: "warning",
    }
  }
  if (snapshot.pending) {
    const suffix = showEmail ? ` (${snapshot.accountEmail}, next)` : " (next)"
    return {
      text: `ag: ${snapshot.profileID}${suffix}`,
      tone: "base",
    }
  }
  const suffix = showEmail ? ` (${snapshot.accountEmail})` : ""
  return {
    text: `ag: ${snapshot.profileID}${suffix}`,
    tone: "muted",
  }
}

/** Maps badge tone strictly to semantic theme tokens (no raw theme.hue). */
export function resolveBadgeColor(
  theme: Plugin.Context["theme"],
  tone: BadgeTone,
): Plugin.Context["theme"]["text"]["muted"] {
  switch (tone) {
    case "error":
      return theme.text.feedback.error.base
    case "warning":
      return theme.text.feedback.warning.base
    case "base":
      return theme.text.base
    case "muted":
      return theme.text.muted
  }
}

/** Formats the `/auth` integration entry status from the in-memory badge snapshot. */
export function formatAuthEntryStatus(
  snapshot: BadgeSnapshot | undefined,
): ExperimentalProviderAuthStatus {
  if (snapshot === undefined) {
    return { connected: false, summary: "loading..." }
  }
  if (snapshot.benched) {
    return {
      connected: false,
      summary: `${snapshot.profileID} · benched`,
      attention: "error",
    }
  }
  if (!snapshot.signedIn) {
    return {
      connected: false,
      summary: `${snapshot.profileID} · signed out`,
      attention: "warning",
    }
  }
  const detail =
    snapshot.accountEmail !== undefined && snapshot.accountEmail !== ""
      ? snapshot.accountEmail
      : "signed in"
  return {
    connected: true,
    summary: `${snapshot.profileID} · ${detail}`,
  }
}

/** Ensures Home renders only `home.footer.status`, Session renders only
 * `prompt.footer.status`, and non-ACP models hide the badge completely. */
export function shouldRenderBadgeSlot(
  expectedRoute: "home" | "session",
  routeType: string | undefined,
  providerID: string | undefined,
): boolean {
  return routeType === expectedRoute && providerID === ACP_PROVIDER_ID
}

/** Feature-detects `ctx.experimental?.providerUi` without widening types via
 * unsafe casts so older published `@opencode/plugin` definitions compile cleanly. */
function getExperimentalProviderUi(ctx: Plugin.Context): ExperimentalProviderUi | undefined {
  if (!("experimental" in ctx)) return undefined
  const experimental = ctx.experimental
  if (experimental === null || typeof experimental !== "object" || !("providerUi" in experimental)) {
    return undefined
  }
  const providerUi = experimental.providerUi
  if (providerUi === null || typeof providerUi !== "object" || !("register" in providerUi)) {
    return undefined
  }
  const register = providerUi.register
  if (typeof register !== "function") return undefined
  return {
    register: (registration) => {
      const dispose: unknown = register.call(providerUi, registration)
      if (typeof dispose === "function") {
        return () => {
          dispose()
        }
      }
      return () => {
        // Host returned no disposer.
      }
    },
  }
}

function createPendingProfileAccessor(ctx: Plugin.Context): {
  get(): string | undefined
  set(id: string | undefined): void
} {
  if (typeof ctx.storage?.memory === "function") {
    const [store, update] = ctx.storage.memory<PendingProfileStore>(
      PENDING_PROFILE_STORAGE_KEY,
      { initial: {} },
    )
    return {
      get: () => store.pendingProfileID,
      set: (id) => {
        update((draft) => {
          draft.pendingProfileID = id
        })
      },
    }
  }
  const fallback: PendingProfileStore = {}
  return {
    get: () => fallback.pendingProfileID,
    set: (id) => {
      fallback.pendingProfileID = id
    },
  }
}

export const AntigravityTuiPlugin = {
  id: "opencode-antigravity-acp",
  setup(ctx) {
    const rpc: RpcClient<typeof AntigravityDashboardRpc> = ctx.client.rpc(AntigravityDashboardRpc)
    const location = ctx.location === undefined ? { directory: "" } : { directory: ctx.location.directory }
    const pendingProfile = createPendingProfileAccessor(ctx)

    const currentSessionID = () => {
      const route = ctx.ui.router.current()
      return route.type === "session" ? route.sessionID : undefined
    }

    const activeProviderID = () => ctx.ui.model?.current?.()?.providerID

    const [terminalWidth, setTerminalWidth] = createSignal(
      ctx.renderer?.width ?? DEFAULT_TERMINAL_WIDTH,
    )
    if (ctx.renderer !== undefined && typeof ctx.renderer.on === "function") {
      ctx.renderer.on("resize", (nextWidth: number) => {
        setTerminalWidth(nextWidth)
      })
    }

    const [badge, setBadge] = createSignal<BadgeSnapshot | undefined>(undefined)
    const [allowedModelIdsByProfile, setAllowedModelIdsByProfile] = createSignal<
      Readonly<Record<string, ReadonlySet<string>>>
    >({})
    const modelFetchInFlight = new Set<string>()
    const modelFetchAttempted = new Set<string>()
    let badgeForSessionID: string | undefined
    let refreshSeq = 0
    let inFlight = false
    let scheduled = false
    let scheduledAllowNonAcp = false
    let lastRefreshKey: string | undefined

    const fetchProfileModels = async (profileID: string, opts: { force?: boolean } = {}): Promise<void> => {
      if (typeof rpc.profileModels !== "function") return
      if (!opts.force && (modelFetchInFlight.has(profileID) || modelFetchAttempted.has(profileID))) return
      modelFetchInFlight.add(profileID)
      modelFetchAttempted.add(profileID)
      try {
        const res = opts.force
          ? await rpc.profileModels({ profileID, force: true })
          : await rpc.profileModels({ profileID })
        if (res?.ok && res.available && res.models.length > 0) {
          const allowed = new Set(res.models.map((model) => model.modelId))
          setAllowedModelIdsByProfile((prev) => ({ ...prev, [profileID]: allowed }))
        } else {
          setAllowedModelIdsByProfile((prev) => {
            if (!(profileID in prev)) return prev
            const next = { ...prev }
            delete next[profileID]
            return next
          })
        }
      } catch (error) {
        // Fail open on transient RPC errors; never block startup or hide models.
        void error
      } finally {
        modelFetchInFlight.delete(profileID)
      }
    }

    const refreshBadge = async (opts: { force?: boolean; allowNonAcp?: boolean } = {}): Promise<void> => {
      const { force = false, allowNonAcp = false } = opts
      if (!allowNonAcp && activeProviderID() !== ACP_PROVIDER_ID) return
      const seq = ++refreshSeq
      inFlight = true
      const sessionID = currentSessionID()
      const pendingID = sessionID === undefined ? pendingProfile.get() : undefined
      lastRefreshKey = `${sessionID ?? "home"}:${pendingID ?? ""}:${ACP_PROVIDER_ID}`

      try {
        if (pendingID !== undefined) {
          const [profilesRes, loginRes] = await Promise.all([
            rpc.profiles({}),
            force
              ? rpc.profileLoginStatus({ profileID: pendingID, force: true })
              : rpc.profileLoginStatus({ profileID: pendingID }),
          ])
          if (seq !== refreshSeq) return
          const entry = profilesRes.profiles.find((p) => p.id === pendingID)
          if (entry !== undefined) {
            badgeForSessionID = undefined
            setBadge({
              profileID: entry.id,
              ...(loginRes.accountEmail !== undefined ? { accountEmail: loginRes.accountEmail } : {}),
              pending: true,
              signedIn: loginRes.signedIn,
              benched: entry.bench !== undefined,
            })
            void fetchProfileModels(entry.id)
            return
          }
          pendingProfile.set(undefined)
        }

        const status = force
          ? await rpc.status({ sessionID, force: true })
          : await rpc.status({ sessionID })
        if (seq !== refreshSeq) return
        const profile = status.activeProfile ?? status.defaultProfile
        badgeForSessionID = sessionID
        setBadge({
          profileID: profile.id,
          ...(status.login.accountEmail !== undefined ? { accountEmail: status.login.accountEmail } : {}),
          pending: false,
          signedIn: status.login.signedIn,
          benched: status.bench !== undefined,
        })
        void fetchProfileModels(profile.id)
      } catch (error) {
        // Keep the previous snapshot on transient RPC failure; never log accountEmail.
        if (seq !== refreshSeq) return
        void error
      } finally {
        if (seq === refreshSeq) inFlight = false
      }
    }

    const scheduleRefresh = (opts: { allowNonAcp?: boolean } = {}) => {
      if (opts.allowNonAcp === true) scheduledAllowNonAcp = true
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        const allowNonAcp = scheduledAllowNonAcp
        scheduled = false
        scheduledAllowNonAcp = false
        void refreshBadge({ allowNonAcp })
      })
    }

    const makeDashboardContext = (): DashboardContext => ({
      rpc,
      ui: ctx.ui,
      location,
      currentSessionID: currentSessionID(),
      pendingProfile: {
        get: () => pendingProfile.get(),
        set: (id) => {
          pendingProfile.set(id)
          if (id !== undefined) {
            void fetchProfileModels(id)
          }
          void refreshBadge({ allowNonAcp: true })
        },
      },
      onStateChanged: () => {
        modelFetchAttempted.clear()
        void refreshBadge({ allowNonAcp: true })
      },
    })

    const resolveBadgeView = (expectedRoute: "home" | "session") => {
      const route = ctx.ui.router.current()
      const providerID = activeProviderID()
      if (!shouldRenderBadgeSlot(expectedRoute, route.type, providerID)) return undefined
      const sessionID = route.type === "session" ? route.sessionID : undefined
      const pendingID = sessionID === undefined ? pendingProfile.get() : undefined
      const key = `${sessionID ?? "home"}:${pendingID ?? ""}:${providerID}`
      if (key !== lastRefreshKey) {
        lastRefreshKey = key
        scheduleRefresh()
      }
      const snapshot = badge()
      if (snapshot === undefined) return undefined
      const formatted = formatProfileBadge(snapshot, terminalWidth())
      return {
        text: formatted.text,
        color: resolveBadgeColor(ctx.theme, formatted.tone),
      }
    }

    const renderBadgeSlot = (
      expectedRoute: "home" | "session",
      badgeRenderer: () => typeof import("./tui/view").renderProfileBadge | undefined,
    ): JSX.Element => {
      type BadgeView = {
        readonly text: string
        readonly color: Plugin.Context["theme"]["text"]["muted"]
        readonly renderBadge: typeof import("./tui/view").renderProfileBadge
      }
      const current = createMemo<BadgeView | undefined>(
        () => {
          const view = resolveBadgeView(expectedRoute)
          const renderBadge = badgeRenderer()
          if (view === undefined || renderBadge === undefined) return undefined
          return { text: view.text, color: view.color, renderBadge }
        },
        undefined,
        { equals: (a, b) => a?.text === b?.text && a?.color === b?.color && a?.renderBadge === b?.renderBadge },
      )
      const showBadge: (props: {
        readonly when: BadgeView | undefined
        readonly keyed: true
        readonly children: (item: BadgeView) => JSX.Element
      }) => JSX.Element = Show
      return createComponent(showBadge, {
        get when() {
          return current()
        },
        keyed: true,
        children: (item) =>
          item.renderBadge({
            text: item.text,
            color: item.color,
            onClick: () => {
              void showQuickProfilePicker(makeDashboardContext())
            },
          }),
      })
    }

    if (typeof ctx.ui.slot === "function") {
      // Load `./tui/view` lazily so plain Node consumers importing the TUI
      // entrypoint without optional peer `@opentui/solid` do not fail at link time.
      const [badgeRenderer, setBadgeRenderer] = createSignal<
        typeof import("./tui/view").renderProfileBadge | undefined
      >(undefined)
      void import("./tui/view").then(
        (view) => {
          setBadgeRenderer(() => view.renderProfileBadge)
        },
        () => {
          // Host lacks optional peer `@opentui/solid`; leave footer badge slots empty.
        },
      )
      ctx.ui.slot({
        append: "prompt.footer.status",
        render: () => renderBadgeSlot("session", badgeRenderer),
      })
      ctx.ui.slot({
        append: "home.footer.status",
        render: () => renderBadgeSlot("home", badgeRenderer),
      })
    }

    const providerUi = getExperimentalProviderUi(ctx)
    if (activeProviderID() === ACP_PROVIDER_ID || providerUi !== undefined) {
      void refreshBadge({ allowNonAcp: providerUi !== undefined })
    }

    if (typeof ctx.data?.on === "function") {
      ctx.data.on("session.model.selected", (event) => {
        if (event.data.sessionID !== currentSessionID()) return
        if (event.data.model.providerID !== ACP_PROVIDER_ID) return
        scheduleRefresh()
      })
      ctx.data.on("session.idle", (event) => {
        if (event.data.sessionID !== currentSessionID()) return
        scheduleRefresh()
      })
      ctx.data.on("session.execution.failed", (event) => {
        if (event.data.sessionID !== currentSessionID()) return
        scheduleRefresh()
      })
    }

    if (providerUi !== undefined) {
      providerUi.register({
        providerID: ACP_PROVIDER_ID,
        auth: {
          id: ACP_PROVIDER_ID,
          name: "Antigravity (ACP)",
          category: "Popular",
          searchText: "antigravity agy gemini google acp profile",
          status: () => {
            const snapshot = badge()
            if (snapshot === undefined && !inFlight) {
              scheduleRefresh({ allowNonAcp: true })
            }
            return formatAuthEntryStatus(snapshot)
          },
          run: async () => {
            await showProfiles(makeDashboardContext())
          },
        },
        modelPickerAction: {
          title: "switch profile",
          run: async () => {
            await showQuickProfilePicker(makeDashboardContext())
          },
        },
        filterModel: ({ providerID, modelID, sessionID }) => {
          if (providerID !== ACP_PROVIDER_ID) return true
          const snapshot = badge()
          let targetProfileID: string | undefined
          if (sessionID !== undefined) {
            // Never leak another session's or Home pending profile's filter.
            if (badgeForSessionID !== sessionID) return true
            targetProfileID = snapshot?.profileID
          } else {
            const route = ctx.ui.router.current()
            if (route.type === "home") {
              targetProfileID = pendingProfile.get() ?? snapshot?.profileID
            } else if (route.type === "session") {
              if (badgeForSessionID !== route.sessionID) return true
              targetProfileID = snapshot?.profileID
            } else {
              targetProfileID = snapshot?.profileID
            }
          }
          if (targetProfileID === undefined) return true
          const allowed = allowedModelIdsByProfile()[targetProfileID]
          if (allowed === undefined) {
            if (!modelFetchAttempted.has(targetProfileID) && !modelFetchInFlight.has(targetProfileID)) {
              void fetchProfileModels(targetProfileID)
            }
            return true
          }
          return allowed.has(modelID)
        },
        onSessionCreated: async (input) => {
          const pending = pendingProfile.get()
          if (pending === undefined) return
          if (input.model.providerID !== ACP_PROVIDER_ID) return
          const res = await rpc.profileSelect({ sessionID: input.sessionID, profileID: pending })
          if (res.ok) {
            pendingProfile.set(undefined)
            void refreshBadge({ allowNonAcp: true })
            return
          }
          if (res.code === "profile-not-found") {
            pendingProfile.set(undefined)
            void refreshBadge({ allowNonAcp: true })
          }
          throw new Error(res.message)
        },
      })
    } else if (typeof ctx.data?.on === "function") {
      ctx.data.on("session.created", (event) => {
        if (event.data.parentID !== undefined) return
        const pending = pendingProfile.get()
        if (pending === undefined) return
        const eventProviderID = event.data.model?.providerID ?? activeProviderID()
        if (eventProviderID !== ACP_PROVIDER_ID) return
        const sessionID = event.data.sessionID
        void (async () => {
          try {
            const res = await rpc.profileSelect({ sessionID, profileID: pending })
            if (res.ok) {
              pendingProfile.set(undefined)
              void refreshBadge({ allowNonAcp: true })
              if (res.hadStoredSession === true) {
                ctx.ui.toast.show({
                  title: "Profile binding delayed",
                  message: `Turn 1 started before profile ${pending} finished binding; the next turn will run on profile ${pending}.`,
                  variant: "info",
                })
              }
              return
            }
            if (res.code === "profile-not-found") {
              pendingProfile.set(undefined)
              void refreshBadge({ allowNonAcp: true })
            }
            ctx.ui.toast.show({
              title: "Profile binding failed",
              message: res.message,
              variant: "error",
            })
          } catch (error) {
            ctx.ui.toast.show({
              title: "Profile binding failed",
              message: error instanceof Error ? error.message : String(error),
              variant: "error",
            })
          }
        })()
      })
    }

    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "antigravity.dashboard",
          title: "Antigravity profile dashboard",
          group: "Antigravity",
          palette: true,
          slash: { name: "antigravity", aliases: ["ag"] },
          run: async (input) => {
            if (input?.trim().toLowerCase() === "profile") {
              await showQuickProfilePicker(makeDashboardContext())
              return
            }
            await showDashboard(makeDashboardContext())
          },
        },
        {
          id: "antigravity.profile.switch",
          title: "Switch Antigravity profile",
          group: "Antigravity",
          palette: true,
          slash: { name: "ag-profile", aliases: ["antigravity-profile"] },
          run: async () => {
            await showQuickProfilePicker(makeDashboardContext())
          },
        },
      ],
    }))
  },
} satisfies Plugin.Definition

export default AntigravityTuiPlugin
