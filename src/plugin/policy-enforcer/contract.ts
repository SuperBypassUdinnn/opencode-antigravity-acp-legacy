// Purpose: Shared policy-enforcer contract: state schema/validation and the PreToolUse evaluator for the Mode A native invoke_subagent guard.
// Data & Logic Flow: PolicyEnforcerState is written per gemini root by the plugin; evaluatePreToolUse denies invoke_subagent while Mode A guard is active unless the conversation has an explicit allow override, returning a remediation naming the config keys and session id.
// Key Components: POLICY_ENFORCER_PLUGIN_NAME, POLICY_ENFORCER_STATE_VERSION, PolicyEnforcerState, arePolicyEnforcerState, evaluatePreToolUse.

export const POLICY_ENFORCER_PLUGIN_NAME = "policy-enforcer"
export const POLICY_ENFORCER_STATE_VERSION = 1
const NATIVE_SUBAGENT_TOOL_NAME = "invoke_subagent"
const NATIVE_SUBAGENT_GUARD_CONFIG_KEY = "acp_native_subagent_guard"
const NATIVE_SUBAGENT_ALLOWLIST_CONFIG_KEY = "acp_native_subagent_allowlist"
const SUBAGENT_REMEDIATION_CALL =
  'call_mcp_tool(ServerName="opencode-tools", ToolName="subagent", Arguments={ agent, description, prompt, sessionID? })'
const NATIVE_RUN_COMMAND_TOOL_NAME = "run_command"
const NATIVE_SHELL_GUARD_CONFIG_KEY = "acp_native_shell_guard"
const NATIVE_SHELL_ALLOWLIST_CONFIG_KEY = "acp_native_shell_allowlist"
const NATIVE_SHELL_BRIDGE_CALL =
  'call_mcp_tool(ServerName="opencode-tools", ToolName="shell", Arguments={ command, description, workdir?, timeout? })'

export interface PolicyConversationState {
  readonly openCodeSessionID?: string
  readonly allowNativeInvokeSubagent?: boolean
  readonly allowNativeRunCommand?: boolean
}

export interface PolicyEnforcerState {
  readonly v: typeof POLICY_ENFORCER_STATE_VERSION
  readonly updatedAt: string
  readonly subagentBridged: boolean
  readonly guardEnabled: boolean
  readonly shellBridged?: boolean
  readonly shellGuardEnabled?: boolean
  readonly conversations: Readonly<Record<string, PolicyConversationState>>
}

export type PolicyPreToolUseDecision =
  | { readonly decision: "deny"; readonly reason: string }
  | { readonly overwrite: Record<string, unknown> }

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string"
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean"
}

/**
 * Structural validation for the plugin-written state file. Any mismatch
 * fails open in the hook: the caller logs the corrupt state and returns {}.
 */
export function arePolicyEnforcerState(value: unknown): value is PolicyEnforcerState {
  if (!isPlainRecord(value)) return false
  if (value.v !== POLICY_ENFORCER_STATE_VERSION) return false
  if (typeof value.updatedAt !== "string") return false
  if (typeof value.subagentBridged !== "boolean") return false
  if (typeof value.guardEnabled !== "boolean") return false
  if (!isPlainRecord(value.conversations)) return false
  if (!isOptionalBoolean(value.shellBridged)) return false
  if (!isOptionalBoolean(value.shellGuardEnabled)) return false
  for (const entry of Object.values(value.conversations)) {
    if (!isPlainRecord(entry)) return false
    if (!isOptionalString(entry.openCodeSessionID)) return false
    if (!isOptionalBoolean(entry.allowNativeInvokeSubagent)) return false
    if (!isOptionalBoolean(entry.allowNativeRunCommand)) return false
  }
  return true
}

function denyNativeSubagent(
  conversationId: string | undefined,
  override: PolicyConversationState | undefined,
): PolicyPreToolUseDecision {
  const target =
    override?.openCodeSessionID !== undefined
      ? `OpenCode session ${override.openCodeSessionID}`
      : conversationId !== undefined
        ? `conversation ${conversationId}`
        : "this conversation"
  const reason = [
    `Native ${NATIVE_SUBAGENT_TOOL_NAME} is disabled while OpenCode's subagent tool is bridged in Mode A.`,
    `Use ${SUBAGENT_REMEDIATION_CALL} instead.`,
    `To permit native ${NATIVE_SUBAGENT_TOOL_NAME} for ${target}, add its OpenCode session id to ${NATIVE_SUBAGENT_ALLOWLIST_CONFIG_KEY} (guard toggle: ${NATIVE_SUBAGENT_GUARD_CONFIG_KEY}).`,
  ].join(" ")
  return { decision: "deny", reason }
}

function denyNativeRunCommand(
  conversationId: string | undefined,
  override: PolicyConversationState | undefined,
): PolicyPreToolUseDecision {
  const target =
    override?.openCodeSessionID !== undefined
      ? `OpenCode session ${override.openCodeSessionID}`
      : conversationId !== undefined
        ? `conversation ${conversationId}`
        : "this conversation"
  const reason = [
    `Native ${NATIVE_RUN_COMMAND_TOOL_NAME} is disabled while OpenCode's shell tool is bridged in Mode A.`,
    `Use ${NATIVE_SHELL_BRIDGE_CALL} instead so commands appear in OpenCode's Shell tab and can be interrupted individually.`,
    `To permit native ${NATIVE_RUN_COMMAND_TOOL_NAME} for ${target}, add its OpenCode session id to ${NATIVE_SHELL_ALLOWLIST_CONFIG_KEY} (guard toggle: ${NATIVE_SHELL_GUARD_CONFIG_KEY}).`,
  ].join(" ")
  return { decision: "deny", reason }
}

/**
 * Evaluate the shared policy-enforcer rules against one PreToolUse call.
 * Rules run in deterministic order:
 * 1. Mode A native invoke_subagent guard (active only when guardEnabled and
 *    subagentBridged are both true; explicit per-conversation allow wins).
 * 2. Mode A native run_command guard (active only when shellGuardEnabled and
 *    shellBridged are both true; explicit per-conversation allow wins).
 */
export function evaluatePreToolUse(input: {
  readonly state: PolicyEnforcerState
  readonly toolName: string | undefined
  readonly conversationId: string | undefined
}): PolicyPreToolUseDecision | undefined {
  const { state, toolName, conversationId } = input
  const override =
    conversationId !== undefined ? state.conversations[conversationId] : undefined
  if (toolName === NATIVE_SUBAGENT_TOOL_NAME) {
    if (state.guardEnabled && state.subagentBridged && override?.allowNativeInvokeSubagent !== true) {
      return denyNativeSubagent(conversationId, override)
    }
    return undefined
  }
  if (toolName === NATIVE_RUN_COMMAND_TOOL_NAME) {
    if (state.shellGuardEnabled === true && state.shellBridged === true && override?.allowNativeRunCommand !== true) {
      return denyNativeRunCommand(conversationId, override)
    }
    return undefined
  }
  return undefined
}
