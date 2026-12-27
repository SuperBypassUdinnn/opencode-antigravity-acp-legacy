// Purpose: Pure strict-mode deid settings resolution: default media extension list, built-in exfil tool names, source resolution, and extension list normalization.
// Data & Logic Flow: exports immutable default lists and pure helpers with no I/O; consumed by the config registry, shim policy layer, hooks provisioning, activation, and doctor.
// Key Components: DEFAULT_STRICT_MEDIA_EXTENSIONS, BUILTIN_EXFIL_TOOL_NAMES, StrictMediaSource, resolveStrictMediaList, normalizeExtensionList

export const DEFAULT_STRICT_MEDIA_EXTENSIONS: readonly string[] = [
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "svg",
  "heic",
  "so",
  "dylib",
  "dll",
  "exe",
  "bin",
  "wasm",
  "pdf",
  "zip",
  "7z",
  "gz",
  "tar",
]

// Built-in exfil tool names; verify against live agy tool declarations when pinning.
export const BUILTIN_EXFIL_TOOL_NAMES: readonly string[] = [
  "web_search",
  "web_fetch",
  "browser_open",
]

export type StrictMediaSource = "default" | "setting" | "off"

export function resolveStrictMediaList(
  configured: readonly string[],
): { list: readonly string[]; source: StrictMediaSource } {
  if (configured.length === 0) {
    return { list: [], source: "off" }
  }
  const matchesDefault =
    configured.length === DEFAULT_STRICT_MEDIA_EXTENSIONS.length &&
    configured.every((item, index) => item === DEFAULT_STRICT_MEDIA_EXTENSIONS[index])
  if (matchesDefault) {
    return { list: DEFAULT_STRICT_MEDIA_EXTENSIONS, source: "default" }
  }
  return { list: configured, source: "setting" }
}

export function normalizeExtensionList(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of values) {
    const normalized = raw.trim().toLowerCase()
    if (normalized.length === 0 || seen.has(normalized)) {
      continue
    }
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}
