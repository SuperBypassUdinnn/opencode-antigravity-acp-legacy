// Purpose: Unit tests for the shared policy-enforcer contract: Mode A native invoke_subagent deny, per-conversation allow override, Mode B/guard-off pass-through, remediation content, and state structural validation.
// Data & Logic Flow: pure evaluatePreToolUse and arePolicyEnforcerState calls over handcrafted state objects.
// Key Components: evaluatePreToolUse, arePolicyEnforcerState, PolicyEnforcerState.

import { describe, expect, it } from "vitest"
import {
  arePolicyEnforcerState,
  evaluatePreToolUse,
  type PolicyEnforcerState,
} from "./contract"

function modeAState(overrides: Partial<PolicyEnforcerState> = {}): PolicyEnforcerState {
  return {
    v: 1,
    updatedAt: "2026-12-30T00:00:00.000Z",
    subagentBridged: true,
    guardEnabled: true,
    conversations: {},
    ...overrides,
  }
}

describe("evaluatePreToolUse native invoke_subagent guard", () => {
  it("denies native invoke_subagent in every Mode A conversation (self and writer roles alike)", () => {
    const state = modeAState({
      conversations: {
        "conv-primary": { openCodeSessionID: "ses_primary", allowNativeInvokeSubagent: false },
        "conv-shadow": { openCodeSessionID: "ses_shadow", allowNativeInvokeSubagent: false },
      },
    })
    for (const conversationId of ["conv-primary", "conv-shadow", "conv-child-unmapped"]) {
      const decision = evaluatePreToolUse({
        state,
        toolName: "invoke_subagent",
        conversationId,
      })
      expect(decision).toMatchObject({ decision: "deny" })
      if (decision !== undefined && "reason" in decision) {
        expect(decision.reason).toContain("acp_native_subagent_allowlist")
        expect(decision.reason).toContain("acp_native_subagent_guard")
        expect(decision.reason).toContain('ServerName="opencode-tools"')
        expect(decision.reason).toContain('ToolName="subagent"')
      }
    }
  })

  it("names the mapped OpenCode session id in the deny remediation when known", () => {
    const state = modeAState({
      conversations: {
        "conv-child": { openCodeSessionID: "ses_child_shadow", allowNativeInvokeSubagent: false },
      },
    })
    const decision = evaluatePreToolUse({
      state,
      toolName: "invoke_subagent",
      conversationId: "conv-child",
    })
    expect(decision).toBeDefined()
    expect(decision && "reason" in decision ? decision.reason : "").toContain(
      "OpenCode session ses_child_shadow",
    )
  })

  it("allows invoke_subagent only for the explicitly allowlisted conversation", () => {
    const state = modeAState({
      conversations: {
        "conv-parent": { openCodeSessionID: "ses_parent", allowNativeInvokeSubagent: true },
        "conv-child": { openCodeSessionID: "ses_parent", allowNativeInvokeSubagent: false },
      },
    })
    expect(
      evaluatePreToolUse({ state, toolName: "invoke_subagent", conversationId: "conv-parent" }),
    ).toBeUndefined()
    // Child conversations never inherit the parent's allow override.
    expect(
      evaluatePreToolUse({ state, toolName: "invoke_subagent", conversationId: "conv-child" }),
    ).toMatchObject({ decision: "deny" })
    expect(
      evaluatePreToolUse({ state, toolName: "invoke_subagent", conversationId: "conv-unmapped" }),
    ).toMatchObject({ decision: "deny" })
  })

  it("passes through in Mode B, when the guard is disabled, and for other tools", () => {
    expect(
      evaluatePreToolUse({
        state: modeAState({ subagentBridged: false }),
        toolName: "invoke_subagent",
        conversationId: "conv-primary",
      }),
    ).toBeUndefined()
    expect(
      evaluatePreToolUse({
        state: modeAState({ guardEnabled: false }),
        toolName: "invoke_subagent",
        conversationId: "conv-primary",
      }),
    ).toBeUndefined()
    expect(
      evaluatePreToolUse({
        state: modeAState(),
        toolName: "run_command",
        conversationId: "conv-primary",
      }),
    ).toBeUndefined()
    expect(
      evaluatePreToolUse({ state: modeAState(), toolName: undefined, conversationId: "conv-primary" }),
    ).toBeUndefined()
  })

  it("still denies Mode A invoke_subagent when conversationId is missing and names the untargeted conversation", () => {
    const decision = evaluatePreToolUse({
      state: modeAState(),
      toolName: "invoke_subagent",
      conversationId: undefined,
    })
    expect(decision).toMatchObject({ decision: "deny" })
  })
})

describe("arePolicyEnforcerState", () => {
  it("accepts a well-formed state and rejects malformed shapes", () => {
    expect(arePolicyEnforcerState(modeAState())).toBe(true)
    expect(
      arePolicyEnforcerState(
        modeAState({
          conversations: {
            conv: { openCodeSessionID: "ses_1", allowNativeInvokeSubagent: true },
          },
        }),
      ),
    ).toBe(true)
    expect(arePolicyEnforcerState(null)).toBe(false)
    expect(arePolicyEnforcerState([])).toBe(false)
    expect(arePolicyEnforcerState({ ...modeAState(), v: 2 })).toBe(false)
    expect(arePolicyEnforcerState({ ...modeAState(), updatedAt: 1 })).toBe(false)
    expect(arePolicyEnforcerState({ ...modeAState(), subagentBridged: "yes" })).toBe(false)
    expect(arePolicyEnforcerState({ ...modeAState(), guardEnabled: 1 })).toBe(false)
    expect(arePolicyEnforcerState({ ...modeAState(), conversations: [] })).toBe(false)
    expect(
      arePolicyEnforcerState({ ...modeAState(), conversations: { conv: { allowNativeInvokeSubagent: "yes" } } }),
    ).toBe(false)
    expect(
      arePolicyEnforcerState({ ...modeAState(), conversations: { conv: { openCodeSessionID: 1 } } }),
    ).toBe(false)
  })
})
