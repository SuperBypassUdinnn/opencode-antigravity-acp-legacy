// Purpose: Render custom TUI dialog content, view-only keyed info dialogs (Quota/Status), and footer badge elements as host-native OpenTUI elements.
// Data & Logic Flow: formatDoctorReport enters renderWideContent, Quota/Status view state enters renderInfoView (binding plain single-key shortcuts via useKeyboard), and formatted badge props enter renderProfileBadge, all returning JSX via the @opentui/solid jsx runtime.
// Key Components: renderWideContent, renderInfoView, resolveInfoKeyAction, renderProfileBadge
/** @jsxImportSource @opentui/solid */

import { useKeyboard } from "@opentui/solid"
import type { Plugin } from "@opencode/plugin/tui"

type BadgeColor = Plugin.Context["theme"]["text"]["muted"]

export interface InfoViewKeyEvent {
  readonly name: string
  readonly ctrl?: boolean
  readonly meta?: boolean
  readonly option?: boolean
  readonly super?: boolean
}

/** Pure key dispatcher for view-only info dialogs; ignores modified keys. */
export function resolveInfoKeyAction<Action extends string>(
  key: InfoViewKeyEvent,
  bindings: Readonly<Record<string, Action>>,
): Action | undefined {
  if (key.ctrl === true || key.meta === true || key.option === true || key.super === true) return undefined
  return Object.prototype.hasOwnProperty.call(bindings, key.name) ? bindings[key.name] : undefined
}

// Renders custom dialog content as an OpenTUI text element. OpenTUI rejects a
// bare string at the dialog root ("rendered bare text; wrap it in <text>"), so
// `dialog.show` content must be real JSX. The panels stay host-agnostic and
// pass this adapter for the doctor data view.
export function renderWideContent(content: string) {
  return (
    <box flexDirection="column" paddingLeft={2} paddingRight={2}>
      <text>{content}</text>
    </box>
  )
}

/** Renders a view-only dialog (no Search bar, no selectable list rows) with
 * plain single-key footer shortcuts and `esc` handled by the host modal layer. */
export function renderInfoView<Action extends string>(props: {
  readonly title: string
  readonly subtitle?: string
  readonly lines: readonly string[]
  readonly bindings: Readonly<Record<string, Action>>
  readonly footerHint: string
  readonly onAction: (action: Action) => void
}) {
  useKeyboard((key) => {
    const action = resolveInfoKeyAction(key, props.bindings)
    if (action === undefined) return
    key.preventDefault()
    key.stopPropagation()
    props.onAction(action)
  })
  return (
    <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingBottom={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text>{props.title}</text>
        <text>esc</text>
      </box>
      {props.subtitle !== undefined ? <text>{props.subtitle}</text> : null}
      <text>{props.lines.join("\n")}</text>
      <text>{props.footerHint}</text>
    </box>
  )
}

/** Renders the clickable active-account footer badge and optional clickable
 * quota segment using semantic theme colors. */
export function renderProfileBadge(props: {
  readonly text?: string
  readonly color?: BadgeColor
  readonly onClick?: () => void
  readonly quotaText?: string
  readonly quotaColor?: BadgeColor
  readonly separatorColor?: BadgeColor
  readonly onQuotaClick?: () => void
}) {
  const hasAccount = props.text !== undefined && props.text !== ""
  const hasQuota = props.quotaText !== undefined && props.quotaText !== ""
  if (hasAccount && hasQuota) {
    return (
      <box flexDirection="row" flexShrink={0}>
        <box flexShrink={0} onMouseUp={props.onClick}>
          <text fg={props.color}>{props.text}</text>
        </box>
        <text fg={props.separatorColor ?? props.color}>{" · "}</text>
        <box flexShrink={0} onMouseUp={props.onQuotaClick}>
          <text fg={props.quotaColor ?? props.color}>{props.quotaText}</text>
        </box>
      </box>
    )
  }
  if (hasAccount) {
    return (
      <box flexShrink={0} onMouseUp={props.onClick}>
        <text fg={props.color}>{props.text}</text>
      </box>
    )
  }
  if (hasQuota) {
    return (
      <box flexShrink={0} onMouseUp={props.onQuotaClick}>
        <text fg={props.quotaColor ?? props.color}>{`ag: ${props.quotaText}`}</text>
      </box>
    )
  }
  return null
}
