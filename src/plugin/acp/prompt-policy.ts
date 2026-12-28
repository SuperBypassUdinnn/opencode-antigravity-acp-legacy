// Purpose: Build a PromptPolicy trimming OpenCode-only keys, filtering reasoning parts, fingerprinting filtered contents for agy.
// Data & Logic Flow: trimSystemParts drops keyed instructions; filterReasoningParts drops thought parts; fingerprintContents hashes filtered content.
// Key Components: ACP_DROPPED_INSTRUCTION_KEYS, trimSystemParts, filterReasoningParts, fingerprintContents, createPromptPolicy.

import { createHash } from "node:crypto"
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
  "core/skill-guidance",
  "core/reference-guidance",
  "core/mcp-instructions",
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
