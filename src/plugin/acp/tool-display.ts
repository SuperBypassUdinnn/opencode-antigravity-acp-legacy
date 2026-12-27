// Purpose: Translate agy tool names/kinds into canonical OpenCode display specs with redacted input; select native or narration mode.
// Data & Logic Flow: mapToolForDisplay consults AGY_TO_NATIVE/KIND_TO_NATIVE; redactInput maps allowlisted aliases to canonical keys; extractTextContent handles flat and nested content; selectToolDisplay picks native when available.
// Key Components: NativeInputField, NativeToolSpec, TodoStatus, ToolEventSpec, ToolDisplayMode, mapToolForDisplay, redactInput, extractTextContent, selectToolDisplay.

/**
 * Tool display adapter: the pure L2 mapping table that translates agy tool
 * names and kinds into native OpenCode display names and input fields, plus
 * the native-vs-narration display-mode selection.
 *
 * The table is pure and display-only: it never mutates requests, never
 * forwards OpenCode tool definitions to agy, never executes tools, and never
 * performs I/O. The host API shape (`ToolPartCapability`) is structurally
 * typed here so this module never imports the gateway and keeps loading on
 * cores without the display-only tool-part API.
 */

import { isAbsolute, relative } from "node:path"
import type { AcpToolCallObservation } from "./ports"
import type { AcpToolNarrationMode } from "./dialect"
import type { ToolPartGateway } from "./ports"

/**
 * Native OpenCode display spec for one agy tool. `name` is the canonical TUI
 * display name rendered in the tool part; `inputFields` map allowlisted agy
 * rawInput keys onto the canonical keys the renderers read (everything else is
 * redacted).
 */
export interface NativeInputField {
  readonly key: string
  readonly aliases: readonly string[]
}

export interface NativeToolSpec {
  readonly name: string
  readonly inputFields: readonly NativeInputField[]
  /** The tool emits a diff extracted from content blocks (edit family). */
  readonly diff?: boolean
  /** The tool is a todo list whose statuses are normalized. */
  readonly todo?: boolean
}

export type TodoStatus = "pending" | "in_progress" | "completed"

const field = (key: string, ...aliases: string[]): NativeInputField => ({ key, aliases })

const shellSpec: NativeToolSpec = { name: "shell", inputFields: [field("command", "CommandLine")] }
const readSpec: NativeToolSpec = { name: "read", inputFields: [field("path", "Path")] }
const writeSpec: NativeToolSpec = {
  name: "write",
  inputFields: [field("path", "Path"), field("content", "Content")],
}
const editSpec: NativeToolSpec = {
  name: "edit",
  inputFields: [
    field("path", "Path"),
    field("old_str", "OldStr", "oldText"),
    field("new_str", "NewStr", "newText"),
  ],
  diff: true,
}
const grepSpec: NativeToolSpec = {
  name: "grep",
  inputFields: [field("pattern", "Pattern", "Query"), field("path", "Path")],
}
const globSpec: NativeToolSpec = {
  name: "glob",
  inputFields: [field("pattern", "Pattern"), field("path", "Path")],
}
const websearchSpec: NativeToolSpec = { name: "websearch", inputFields: [field("query", "Query")] }
const webfetchSpec: NativeToolSpec = { name: "webfetch", inputFields: [field("url", "Url", "URL")] }
const subagentSpec: NativeToolSpec = {
  name: "subagent",
  inputFields: [
    field("description", "Description", "Role"),
    field("agent", "Agent", "SubagentType", "TypeName"),
    field("model", "Model"),
    field("prompt", "Prompt"),
  ],
}
const manageSubagentsSpec: NativeToolSpec = {
  name: "manage_subagents",
  inputFields: [
    field("action", "Action"),
    field("agent_name", "AgentName"),
    field("prompt", "Prompt"),
  ],
}
const todoSpec: NativeToolSpec = { name: "todowrite", inputFields: [field("todos", "Todos")], todo: true }

/**
 * Pure mapping table: agy tool name -> canonical native display spec. Mapped
 * names emit the canonical OpenCode display name and canonical input keys.
 * Unmapped names keep their own name with all input redacted, so they can
 * never collide with a native tool they do not implement (collision avoidance).
 */
const AGY_TO_NATIVE: Record<string, NativeToolSpec> = {
  // Shell / command family
  run_command: shellSpec,
  shell: shellSpec,
  // Read family
  read_file: readSpec,
  read: readSpec,
  // Write family
  write_file: writeSpec,
  write: writeSpec,
  // Edit family: diffs extracted from content blocks
  edit_file: editSpec,
  str_replace_editor: editSpec,
  edit: editSpec,
  // Grep family
  grep: grepSpec,
  // Glob family
  glob: globSpec,
  // Web family
  web_search: websearchSpec,
  websearch: websearchSpec,
  webfetch: webfetchSpec,
  fetch: webfetchSpec,
  fetch_page: webfetchSpec,
  // Subagent family
  invoke_subagent: subagentSpec,
  manage_subagents: manageSubagentsSpec,
  // Todo family: status normalization
  todo: todoSpec,
  todowrite: todoSpec,
}

/** Kind-only fallback for names the table does not record. */
const KIND_TO_NATIVE: Record<string, NativeToolSpec> = {
  shell: { name: "shell", inputFields: [] },
  web_search: { name: "websearch", inputFields: [] },
  websearch: { name: "websearch", inputFields: [] },
}

/**
 * Translate an agy tool name (optionally qualified by its ACP kind) into a
 * canonical native display spec. Pure: no side effects, no request mutation.
 */
export function mapToolForDisplay(name: string, kind?: string): NativeToolSpec {
  const byName = AGY_TO_NATIVE[name]
  if (byName !== undefined) return byName
  if (kind !== undefined) {
    const byKind = KIND_TO_NATIVE[kind]
    if (byKind !== undefined) return byKind
  }
  return { name, inputFields: [] }
}

/**
 * Keep only the allowlisted input fields, mapping each raw key (canonical
 * lowercase key or accepted agy alias) to the canonical key read by the TUI
 * renderer. Everything else is redacted.
 */
export function redactInput(
  input: Record<string, unknown> | undefined,
  fields: readonly NativeInputField[],
): Record<string, unknown> | undefined {
  if (!input) return undefined
  const out: Record<string, unknown> = {}
  for (const field of fields) {
    const source = [field.key, ...field.aliases].find((candidate) =>
      Object.prototype.hasOwnProperty.call(input, candidate),
    )
    if (source !== undefined) out[field.key] = input[source]
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function isTextType(type: string | undefined): boolean {
  return type === undefined || type === "text"
}

/**
 * Extract text chunks from tool content, supporting both flat `{ type: "text",
 * text }` blocks and agy's nested `{ type: "content", content: { type: "text",
 * text } }` shape. Non-text blocks are skipped.
 */
export function extractTextContent(
  content: AcpToolCallObservation["content"] | undefined,
): string[] {
  if (!content) return []
  const texts: string[] = []
  for (const chunk of content) {
    if (!chunk || typeof chunk !== "object") continue
    if (isTextType(chunk.type) && typeof chunk.text === "string") {
      texts.push(chunk.text)
      continue
    }
    const inner = chunk.content
    if (inner && typeof inner === "object" && isTextType(inner.type) && typeof inner.text === "string") {
      texts.push(inner.text)
    }
  }
  return texts
}

/** Extract diff text from content blocks (edit family). */
export function extractDiffs(content: AcpToolCallObservation["content"] | undefined): string[] | undefined {
  const texts = extractTextContent(content)
  return texts.length > 0 ? texts : undefined
}

export interface ToolDiffFile {
  type: "add" | "update"
  relativePath: string
  filePath: string
  patch: string
  additions: number
  deletions: number
}

export interface ToolDiffMetadata {
  files: ToolDiffFile[]
}

export interface BuildDiffMetadataOptions {
  /** Absolute workspace root used to relativize display paths. */
  readonly workspaceRoot?: string
}

/** Relativizes a display path against the workspace root, keeping it absolute when it escapes the root. */
function displayPath(path: string, workspaceRoot: string | undefined): string {
  if (!workspaceRoot || !isAbsolute(path)) return path
  const relativePath = relative(workspaceRoot, path)
  return relativePath.length > 0 && !relativePath.startsWith("..") ? relativePath : path
}

function splitDiffLines(text: string): string[] {
  if (text.length === 0) return []
  const normalized = text.endsWith("\n") ? text.slice(0, -1) : text
  return normalized.length === 0 ? [] : normalized.split("\n")
}

/**
 * Build TUI `parseApplyPatchFiles`-compatible metadata from ACP diff content
 * blocks (`{ type: "diff", path, oldText?, newText? }`). The path comes from
 * the diff block, falling back to the raw input's `path` field (spec 5.2 #2).
 * Returns `undefined` when no usable diff block is present so nothing is
 * fabricated.
 */
export function buildDiffMetadata(
  observation: AcpToolCallObservation,
  options?: BuildDiffMetadataOptions,
): ToolDiffMetadata | undefined {
  const content = observation.content
  if (!content || content.length === 0) return undefined
  const rawPath = observation.rawInput?.path ?? observation.rawInput?.Path
  const fallbackPath = typeof rawPath === "string" ? rawPath : undefined
  const files: ToolDiffFile[] = []
  for (const chunk of content) {
    if (!chunk || chunk.type !== "diff") continue
    const rawPathFromChunk = typeof chunk.path === "string" && chunk.path.length > 0 ? chunk.path : fallbackPath
    if (!rawPathFromChunk) continue
    const path = displayPath(rawPathFromChunk, options?.workspaceRoot)
    const hasOld = typeof chunk.oldText === "string"
    const hasNew = typeof chunk.newText === "string"
    if (!hasOld && !hasNew) continue
    const oldLines = hasOld ? splitDiffLines(chunk.oldText as string) : []
    const newLines = hasNew ? splitDiffLines(chunk.newText as string) : []
    const body = [...oldLines.map((line) => `-${line}`), ...newLines.map((line) => `+${line}`)]
    if (!hasOld) {
      const header = [`--- /dev/null`, `+++ b/${path}`, `@@ -0,0 +${newLines.length === 0 ? 0 : 1},${newLines.length} @@`]
      files.push({
        type: "add",
        relativePath: path,
        filePath: path,
        patch: [...header, ...body].join("\n"),
        additions: newLines.length,
        deletions: 0,
      })
      continue
    }
    const header = [
      `--- a/${path}`,
      `+++ b/${path}`,
      `@@ -${oldLines.length === 0 ? 0 : 1},${oldLines.length} +${newLines.length === 0 ? 0 : 1},${newLines.length} @@`,
    ]
    files.push({
      type: "update",
      relativePath: path,
      filePath: path,
      patch: [...header, ...body].join("\n"),
      additions: newLines.length,
      deletions: oldLines.length,
    })
  }
  return files.length > 0 ? { files } : undefined
}

/** Normalize a todo status to pending / in_progress / completed. */
export function normalizeTodoStatus(status: string | undefined): TodoStatus | undefined {
  if (!status) return undefined
  const lowered = status.toLowerCase()
  if (lowered === "completed" || lowered === "done" || lowered === "finished") return "completed"
  if (lowered === "in_progress" || lowered === "in-progress" || lowered === "started" || lowered === "running") return "in_progress"
  return "pending"
}

/**
 * The metadata a tool event may carry: tool name, status, redacted input, and
 * (for diff tools) extracted diffs. Nothing else enters the transcript.
 */
export interface ToolEventSpec {
  name: string
  status: string
  input?: Record<string, unknown>
  diffs?: string[]
}

export function toolEventMetadata(observation: AcpToolCallObservation): ToolEventSpec {
  const nameRaw = observation.name ?? observation.title ?? "tool"
  const spec = mapToolForDisplay(nameRaw)
  const status = observation.status ?? "in_progress"
  const result: ToolEventSpec = { name: spec.name, status }
  const input = redactInput(observation.rawInput, spec.inputFields)
  if (input !== undefined) result.input = input
  if (spec.diff) {
    const diffs = extractDiffs(observation.content)
    if (diffs !== undefined) result.diffs = diffs
  }
  return result
}

/** The host capability shape, structurally typed. */
export interface ToolPartCapability {
  start: (input: unknown) => Promise<boolean>
  complete: (input: unknown) => Promise<boolean>
  fail: (input: unknown) => Promise<boolean>
}

export type ToolDisplayMode =
  | { kind: "native"; gateway: ToolPartGateway }
  | { kind: "narration"; narration: AcpToolNarrationMode }

/**
 * Select the tool display mode. When the host exposes the display-only
 * tool-part capability, native mode wins and text narration is forced off;
 * otherwise narration mode applies, controlled by `acp_tool_narration`.
 * Callers obtain `capability` from `detectToolPartAPI`, which already guards
 * against `__proto__` and non-function capability shapes.
 */
export function selectToolDisplay(input: {
  /** Already shape-validated by `detectToolPartAPI`; only presence matters here. */
  capability: unknown
  gateway: ToolPartGateway
  narration: AcpToolNarrationMode
}): ToolDisplayMode {
  return input.capability !== undefined
    ? { kind: "native", gateway: input.gateway }
    : { kind: "narration", narration: input.narration }
}
