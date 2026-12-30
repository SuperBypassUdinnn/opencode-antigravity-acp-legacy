// Purpose: Build a PromptPolicy trimming OpenCode-only keys, deduplicating cwd AGENTS.md, filtering reasoning parts, fingerprinting filtered contents for agy.
// Data & Logic Flow: trimSystemParts drops keyed instructions; deduplicateWorkspaceRules drops cwd AGENTS.md blocks already auto-loaded by agy; filterReasoningParts drops thought parts; fingerprintContents hashes filtered content.
// Key Components: ACP_DROPPED_INSTRUCTION_KEYS, trimSystemParts, deduplicateWorkspaceRules, filterReasoningParts, fingerprintContents, createPromptPolicy.

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import type { AcpSystemPart, PromptPolicy } from "./ports"
import { contentFingerprint, hasSerializablePart, type GeminiContent, type GeminiPart } from "./session-map"

/**
 * OpenCode instruction keys that agy cannot use and that are dropped from the
 * agy system prompt. The list is a fixed allowlist of keys observed in real
 * context dumps (spec 9.2): a key is added only after it is observed, and
 * anything not on the list is kept so user instructions are never lost by a
 * heuristic.
 */
export const ACP_DROPPED_INSTRUCTION_KEYS: string[] = [
  "core/codemode",
  "core/codemode-file",
  "core/codemode-agents",
  "core/skill-guidance",
  "core/reference-guidance",
  "core/mcp-guidance",
  "core/mcp-instructions",
  "core/date",
  "core/environment",
]

/**
 * Drop parts whose key is on the OpenCode-only drop list, keep every other
 * part in order, and append the agy overlay as a keyless part when an overlay
 * is supplied.
 */
export function trimSystemParts(parts: AcpSystemPart[], overlay?: string): AcpSystemPart[] {
  const trimmed = parts.filter(
    (part) => part.key === undefined || !ACP_DROPPED_INSTRUCTION_KEYS.includes(part.key),
  )
  if (overlay !== undefined) {
    trimmed.push({ text: overlay })
  }
  return trimmed
}

const INSTRUCTIONS_HEADER_PREFIX = "Instructions from: "

function readRuleFileFromDisk(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, "utf8")
  } catch {
    // Missing or unreadable workspace AGENTS.md fails closed: keep OpenCode's copy.
    return undefined
  }
}

/**
 * Strip an exact `Instructions from: <dir>/AGENTS.md` block from OpenCode's
 * system prompt when the same file is auto-loaded by agy itself via `<RULE[...]>`.
 * Requires a clean block boundary (`\n\n` or end-of-text) after `content.trimEnd()`
 * so a shrunken disk file never strips a prefix off a longer modified block.
 * Fails closed when the file is unreadable or its contents differ from disk, so
 * updated or non-workspace instructions (such as global AGENTS.md) are kept.
 */
export function deduplicateWorkspaceRules(
  systemPrompt: string,
  workspaceDirs: readonly string[],
  readRuleFile: (filePath: string) => string | undefined = readRuleFileFromDisk,
): string {
  if (!systemPrompt.includes(INSTRUCTIONS_HEADER_PREFIX) || workspaceDirs.length === 0) {
    return systemPrompt
  }
  const seen = new Set<string>()
  let result = systemPrompt
  for (const dir of workspaceDirs) {
    if (!dir) continue
    const candidate = resolve(dir, "AGENTS.md")
    if (seen.has(candidate)) continue
    seen.add(candidate)

    const header = `${INSTRUCTIONS_HEADER_PREFIX}${candidate}\n`
    if (!result.includes(header)) continue
    const diskContent = readRuleFile(candidate)
    if (diskContent === undefined || diskContent.length === 0) continue

    const trimmed = diskContent.trimEnd()
    if (!trimmed) continue
    const needle = `${header}${trimmed}`
    let searchFrom = 0
    while (searchFrom <= result.length - needle.length) {
      const start = result.indexOf(needle, searchFrom)
      if (start < 0) break

      const afterTrimmed = start + needle.length
      let end = afterTrimmed
      // Consume trailing newlines belonging to the file/separator; only match
      // when followed by EOF or a blank-line boundary (`\n\n`).
      while (end < result.length && result[end] === "\n") {
        end++
      }
      const isCleanBoundary =
        afterTrimmed === result.length || end === result.length || end - afterTrimmed >= 2
      if (!isCleanBoundary) {
        searchFrom = start + 1
        continue
      }
      const before = result.slice(0, start)
      const after = result.slice(end)
      if (before.length === 0) {
        result = after
      } else if (after.length === 0) {
        result = before.trimEnd()
      } else {
        result = `${before.trimEnd()}\n\n${after}`
      }
      break
    }
  }
  return result
}

function isNonTextContentPart(part: GeminiPart): boolean {
  return typeof part.text !== "string" && hasSerializablePart(part)
}

/**
 * Drop every reasoning part (`thought === true`) and any text/metadata-only
 * part carrying a non-empty `thoughtSignature`. Non-text content parts
 * (`functionCall`, `functionResponse`, `inlineData`, `fileData`, and other
 * serializable non-text shapes) that carry a Gemini 3 replay `thoughtSignature`
 * (such as `skip_thought_signature_validator`) are preserved with
 * `thoughtSignature` stripped so historical tool calls and media survive
 * handoff without leaking signature noise into fingerprints (spec D7, 10).
 * Returns the contents unchanged when nothing was modified.
 */
export function filterReasoningParts(contents: GeminiContent[]): GeminiContent[] {
  let changed = false
  const filtered = contents.map((content) => {
    const parts: GeminiPart[] = []
    for (const part of content.parts) {
      if (part.thought === true) {
        changed = true
        continue
      }
      if ((part.thoughtSignature ?? "").length > 0) {
        changed = true
        if (isNonTextContentPart(part)) {
          const { thoughtSignature: _sig, thought: _thought, ...rest } = part
          parts.push(rest)
        }
        continue
      }
      parts.push(part)
    }
    return { ...content, parts }
  })
  return changed ? filtered : contents
}

/**
 * Hash the reasoning-filtered contents with SHA-256 over each content's
 * fingerprint, and return the hex digest. Reasoning differences do not change
 * the fingerprint (spec 7.3, 10).
 */
export function fingerprintContents(contents: GeminiContent[]): string {
  const hash = createHash("sha256")
  for (const content of filterReasoningParts(contents)) {
    // A content whose parts were all filtered out (e.g. a reasoning-only
    // model message) contributes nothing to the fingerprint.
    if (content.parts.every((part) => !hasSerializablePart(part))) {
      continue
    }
    // `contentFingerprint` is the single source of truth for the per-content
    // hash shape; `fingerprintContents` only adds the reasoning filter and the
    // empty-content skip before delegating to it.
    hash.update(contentFingerprint(content))
  }
  return hash.digest("hex")
}

/**
 * Build a `PromptPolicy`: `systemParts` trims with the configured overlay,
 * `filterContents` removes reasoning parts, and `fingerprint` hashes the
 * filtered contents.
 */
export function createPromptPolicy(options?: { overlay?: string }): PromptPolicy {
  const overlay = options?.overlay
  return {
    systemParts: (parts) => trimSystemParts(parts, overlay),
    filterContents: filterReasoningParts,
    fingerprint: fingerprintContents,
  }
}
