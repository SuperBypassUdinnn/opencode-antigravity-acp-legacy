// Purpose: Compact dynamic agy system overlay: available tools, MCP access, question handling, and the hybrid subagent routing policy (bridged vs non-bridged).
// Data & Logic Flow: buildAgyOverlay selects Mode A (subagent bridged via opencode-tools) or Mode B (non-bridged) and emits bounded text; AGY_OVERLAY_TEXT is the Mode B default.
// Key Components: AgyOverlayOptions, buildAgyOverlay, AGY_OVERLAY_TEXT.

/**
 * Compact system text appended to the agy system prompt after OpenCode-only
 * guidance is trimmed. Every variant stays under 1,200 tokens so per-turn
 * prompt overhead remains small (spec 5, spec 9.2).
 *
 * The builder emits two modes:
 * - Mode A (`subagentBridged: true`): delegate subagent work to OpenCode's
 *   `subagent` tool through the `opencode-tools` MCP bridge, explaining the
 *   async receipt and `<background-result kind="subagent">` completion.
 * - Mode B (default): prohibit SDD controller orchestration, writer or
 *   implementer subagents, mode switching, and raw host conversation control,
 *   while permitting `invoke_subagent` narrowly for bounded read-only work
 *   (broad codebase research and parallel two-axis code-review).
 */
export interface AgyOverlayOptions {
  /** Retained per Spec 5 signature; only `subagentBridged` switches Mode A vs Mode B. */
  readonly bridgeActive?: boolean
  readonly subagentBridged?: boolean
  readonly exposedToolSummary?: readonly string[]
}

const MAX_SUMMARY_ENTRIES = 8
const MAX_SUMMARY_ENTRY_CHARS = 80

const COMMON_TOOL_LINES = [
  "Available tools:",
  "- read_file: read a file from the workspace (always pass StartLine/EndLine when reading logs or large files; both are 1-indexed inclusive line numbers, so EndLine >= StartLine, not a line count).",
  "- write_file: write or edit a file in the workspace.",
  "- run_command: run a shell command in the workspace (wrap tests with test-gate; redirect verbose checks/builds to /tmp/opencode/<name>.log and print only exit code, line count, and compact error/summary lines).",
  "- call_mcp_tool: call an OpenCode MCP server. Pass ServerName (the MCP",
  "  server name) and ToolName (the MCP tool name) in the call arguments.",
  "- ask_question: ask the user a question.",
  "",
  "Workspace habits:",
  "- Read memory/INDEX.md at session start when working inside the workspace.",
  "- When invoking the skill tool, pass the `id` field (not `name`).",
  "- Keep output Clean Text: no decorative emojis and avoid em dashes.",
  "",
  "Questions arrive either as an OpenCode form presented by the host or as",
  "numbered text questions. Answer each question in the form it is given.",
]

function formatExposedSummary(tokens: readonly string[] | undefined): string | undefined {
  if (tokens === undefined || tokens.length === 0) return undefined
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const raw of tokens) {
    const trimmed = raw.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    normalized.push(trimmed)
  }
  if (normalized.length === 0) return undefined
  const shown = normalized.slice(0, MAX_SUMMARY_ENTRIES).map((entry) =>
    entry.length > MAX_SUMMARY_ENTRY_CHARS
      ? `${entry.slice(0, MAX_SUMMARY_ENTRY_CHARS - 1)}…`
      : entry,
  )
  const omitted = normalized.length - shown.length
  const suffix = omitted > 0 ? ` (+${omitted} more)` : ""
  return `Exposed opencode-tools: ${shown.join(", ")}${suffix}.`
}

function buildModeAOverlay(options: AgyOverlayOptions): string {
  const summary = formatExposedSummary(options.exposedToolSummary)
  return [
    "You are an ACP model hosted by OpenCode through the antigravity-acp provider.",
    'Delegate all subagent work (SDD implementation, code review, research) by default through call_mcp_tool with ServerName="opencode-tools", ToolName="subagent", and Arguments { agent, description, prompt, sessionID? }.',
    'The subagent call returns immediately with status running and sessionID; completion arrives as <background-result kind="subagent"> on a subsequent turn. Never sleep, poll, or duplicate the child\'s work; continue non-overlapping work or end the response.',
    "Use invoke_subagent only when explicitly requested by the user; do not switch OpenCode modes or directly control the OpenCode conversation flow.",
    ...(summary !== undefined ? ["", summary] : []),
    "",
    ...COMMON_TOOL_LINES,
  ].join("\n")
}

function buildModeBOverlay(): string {
  return [
    "You are an ACP model hosted by OpenCode through the antigravity-acp provider.",
    "You are a worker, not an SDD controller: OpenCode drives the session. Do not attempt SDD controller orchestration, do not spawn writer or implementer subagents, and do not switch OpenCode modes or directly control the OpenCode conversation flow.",
    "Permit invoke_subagent only for bounded read-only work: broad codebase research and parallel two-axis code-review (Standards + Spec).",
    "",
    ...COMMON_TOOL_LINES,
  ].join("\n")
}

export function buildAgyOverlay(options?: AgyOverlayOptions): string {
  const effective = options ?? {}
  return effective.subagentBridged === true ? buildModeAOverlay(effective) : buildModeBOverlay()
}

export const AGY_OVERLAY_TEXT: string = buildAgyOverlay({
  bridgeActive: false,
  subagentBridged: false,
})
