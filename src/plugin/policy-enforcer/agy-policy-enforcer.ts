// Purpose: Executable policy-enforcer PreToolUse hook for agy: argv[2] is the baked state.json path, stdin is the hook payload, stdout is a decision JSON object or {}.
// Data & Logic Flow: reads and validates the per-gemini-root state, parses stdin, reads conversationId, evaluates the shared policy rules, and prints the deny/overwrite decision; missing/corrupt state or any hook error logs synchronously to policy.log (size-capped) and prints {} with exit 0.
// Key Components: main.

import { readFileSync } from "node:fs"
import {
  arePolicyEnforcerState,
  evaluatePreToolUse,
  isPlainRecord,
  type PolicyEnforcerState,
} from "./contract"
import {
  appendPolicyEnforcerLog,
  policyEnforcerLogPathForState,
} from "./state"

interface ParsedPayload {
  readonly toolName: string | undefined
  readonly conversationId: string | undefined
}

function failOpen(logPath: string, entry: {
  event: string
  error?: string
  conversationId?: string
  toolName?: string
}): { stdout: string; exitCode: number } {
  appendPolicyEnforcerLog(logPath, entry)
  return { stdout: "{}", exitCode: 0 }
}

function parsePayload(stdin: string): ParsedPayload | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdin)
  } catch {
    return undefined
  }
  if (!isPlainRecord(parsed)) return undefined
  const toolCall = isPlainRecord(parsed.toolCall) ? parsed.toolCall : undefined
  const toolName =
    typeof toolCall?.name === "string" && toolCall.name.length > 0
      ? toolCall.name
      : undefined
  const conversationId =
    typeof parsed.conversationId === "string" && parsed.conversationId.length > 0
      ? parsed.conversationId
      : undefined
  return { toolName, conversationId }
}

export function main(argv: string[], stdin: string): { stdout: string; exitCode: number } {
  const statePath = argv[2]
  if (statePath === undefined || statePath.length === 0) {
    return { stdout: "{}", exitCode: 0 }
  }
  const logPath = policyEnforcerLogPathForState(statePath)
  let rawState: string
  try {
    rawState = readFileSync(statePath, "utf8")
  } catch (error) {
    return failOpen(logPath, {
      event: "state-unreadable",
      error: error instanceof Error ? error.message : String(error),
    })
  }
  let stateValue: unknown
  try {
    stateValue = JSON.parse(rawState)
  } catch (error) {
    return failOpen(logPath, {
      event: "state-corrupt",
      error: error instanceof Error ? error.message : String(error),
    })
  }
  if (!arePolicyEnforcerState(stateValue)) {
    return failOpen(logPath, {
      event: "state-invalid",
      error: "policy-enforcer state failed structural validation",
    })
  }
  const state: PolicyEnforcerState = stateValue
  const payload = parsePayload(stdin)
  if (payload === undefined) {
    return failOpen(logPath, {
      event: "invalid-stdin",
      error: "PreToolUse stdin is not a JSON object",
    })
  }
  try {
    const decision = evaluatePreToolUse({
      state,
      toolName: payload.toolName,
      conversationId: payload.conversationId,
    })
    if (decision === undefined) return { stdout: "{}", exitCode: 0 }
    return { stdout: JSON.stringify(decision), exitCode: 0 }
  } catch (error) {
    return failOpen(logPath, {
      event: "hook-error",
      error: error instanceof Error ? error.message : String(error),
      ...(payload.conversationId !== undefined ? { conversationId: payload.conversationId } : {}),
      ...(payload.toolName !== undefined ? { toolName: payload.toolName } : {}),
    })
  }
}

if (import.meta.main) {
  try {
    let stdin = ""
    try {
      stdin = readFileSync(0, "utf8")
    } catch {
      // Unreadable stdin is treated as malformed payload and handled fail-open by main.
    }
    const result = main(process.argv, stdin)
    process.stdout.write(result.stdout)
    process.exitCode = result.exitCode
  } catch {
    // Any unexpected entrypoint error still prints the fail-open decision.
    process.stdout.write("{}")
    process.exitCode = 0
  }
}
