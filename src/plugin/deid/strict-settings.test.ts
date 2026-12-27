// Purpose: Unit tests for strict deid settings resolution and extension list normalization.
// Data & Logic Flow: vitest cases import constants and helpers from strict-settings.ts and verify default resolution, empty-list disable, replacement semantics, and trim/lowercase/dedupe normalization.
// Key Components: DEFAULT_STRICT_MEDIA_EXTENSIONS, resolveStrictMediaList, normalizeExtensionList

import { describe, expect, it } from "vitest"
import {
  BUILTIN_EXFIL_TOOL_NAMES,
  DEFAULT_STRICT_MEDIA_EXTENSIONS,
  normalizeExtensionList,
  resolveStrictMediaList,
} from "./strict-settings"

describe("strict-settings", () => {
  it("resolves the built-in default list", () => {
    expect(DEFAULT_STRICT_MEDIA_EXTENSIONS).toEqual([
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
    ])
    expect(BUILTIN_EXFIL_TOOL_NAMES).toEqual([
      "web_search",
      "web_fetch",
      "browser_open",
    ])
    const resolved = resolveStrictMediaList([...DEFAULT_STRICT_MEDIA_EXTENSIONS])
    expect(resolved).toEqual({
      list: DEFAULT_STRICT_MEDIA_EXTENSIONS,
      source: "default",
    })
    expect(resolved.list).toBe(DEFAULT_STRICT_MEDIA_EXTENSIONS)
  })

  it("an empty configured list disables media deny", () => {
    expect(resolveStrictMediaList([])).toEqual({
      list: [],
      source: "off",
    })
  })

  it("a configured list replaces the default with source setting", () => {
    const custom = ["png", "pdf"]
    expect(resolveStrictMediaList(custom)).toEqual({
      list: custom,
      source: "setting",
    })
  })

  it("normalizeExtensionList trims lowercases and dedupes", () => {
    expect(
      normalizeExtensionList(["  PNG ", "", "jpg", "   ", "png", "JPG", "WebP"]),
    ).toEqual(["png", "jpg", "webp"])
  })
})
