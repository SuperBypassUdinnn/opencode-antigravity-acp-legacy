// Purpose: Render custom TUI dialog content and footer badge elements as host-native OpenTUI elements.
// Data & Logic Flow: formatDoctorReport enters renderWideContent and formatted badge props enter renderProfileBadge, both returning JSX via the @opentui/solid jsx runtime.
// Key Components: renderWideContent, renderProfileBadge
/** @jsxImportSource @opentui/solid */

import type { Plugin } from "@opencode/plugin/tui"

type BadgeColor = Plugin.Context["theme"]["text"]["muted"]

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

/** Renders the clickable active-profile footer badge using a semantic theme color. */
export function renderProfileBadge(props: {
  readonly text: string
  readonly color: BadgeColor
  readonly onClick: () => void
}) {
  return (
    <box flexShrink={0} onMouseUp={props.onClick}>
      <text fg={props.color}>{props.text}</text>
    </box>
  )
}
