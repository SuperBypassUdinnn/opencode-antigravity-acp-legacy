// Purpose: Unit tests for src/tui/view.tsx covering OpenTUI JSX element shapes and view-only quota key dispatch.
// Data & Logic Flow: vitest mocks the @opentui/solid runtime and jsx-dev-runtime, calls renderWideContent/renderQuotaView/resolveQuotaKeyAction, and asserts element structure and r/s key handling.
// Key Components: renderWideContent, renderQuotaView, resolveQuotaKeyAction

import { beforeEach, describe, expect, it, vi } from "vitest"

type KeyHandler = (key: {
  name: string
  ctrl?: boolean
  meta?: boolean
  option?: boolean
  super?: boolean
  preventDefault: () => void
  stopPropagation: () => void
}) => void

const keyboardHandlers: KeyHandler[] = []

vi.mock("@opentui/solid", () => ({
  useKeyboard: (handler: KeyHandler) => {
    keyboardHandlers.push(handler)
  },
}))

vi.mock("@opentui/solid/jsx-dev-runtime", () => ({
  jsxDEV: (type: string, props: Record<string, unknown>) => ({ type, props }),
  Fragment: (props: { children?: unknown }) => props.children,
}))

import { renderInfoView, renderWideContent, resolveInfoKeyAction } from "./view"

beforeEach(() => {
  keyboardHandlers.length = 0
})

describe("renderWideContent", () => {
  it("wraps content in a text element instead of returning a bare string", () => {
    const node = renderWideContent("line 1\nline 2") as unknown as {
      type: string
      props: { children: { type: string; props: { children: string } } }
    }

    expect(typeof node).toBe("object")
    expect(node.type).toBe("box")
    expect(node.props.children.type).toBe("text")
    expect(node.props.children.props.children).toBe("line 1\nline 2")
  })
})

describe("renderInfoView", () => {
  it("dispatches bound plain keys and ignores modified or unbound keys", () => {
    const bindings = { r: "refresh", s: "switch" } as const
    expect(resolveInfoKeyAction({ name: "r" }, bindings)).toBe("refresh")
    expect(resolveInfoKeyAction({ name: "s" }, bindings)).toBe("switch")
    expect(resolveInfoKeyAction({ name: "r", ctrl: true }, bindings)).toBeUndefined()
    expect(resolveInfoKeyAction({ name: "s", meta: true }, bindings)).toBeUndefined()
    expect(resolveInfoKeyAction({ name: "x" }, bindings)).toBeUndefined()

    const actions: string[] = []
    const node = renderInfoView({
      title: "Quota — default",
      subtitle: "quota cache fresh",
      lines: ["Gemini Models", "  1w: 30.16% remaining"],
      bindings,
      footerHint: "r refresh   s switch profile   esc close",
      onAction: (action) => actions.push(action),
    }) as unknown as { type: string; props: { paddingBottom?: number } }

    expect(node.type).toBe("box")
    expect(node.props.paddingBottom).toBe(1)
    expect(keyboardHandlers).toHaveLength(1)
    const preventDefault = vi.fn()
    const stopPropagation = vi.fn()
    keyboardHandlers[0]!({ name: "r", preventDefault, stopPropagation })
    keyboardHandlers[0]!({ name: "s", preventDefault, stopPropagation })
    expect(actions).toEqual(["refresh", "switch"])
    expect(preventDefault).toHaveBeenCalledTimes(2)
    expect(stopPropagation).toHaveBeenCalledTimes(2)
  })
})
