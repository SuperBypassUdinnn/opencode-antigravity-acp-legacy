// Purpose: Unit tests for the v2 config schema and managedGeminiDir covering defaults, transport/MCP compaction/thought/narration config, max_profiles bounds, profiles validation, JSON schema parity, and managed Gemini dir resolution.
// Data & Logic Flow: Vitest suites assert AntigravityConfigSchema.parse({}) equals DEFAULT_CONFIG, validates key bounds and enums, verifies docs and JSON schema parity with the registry, and checks managedGeminiDir against XDG_DATA_HOME and the ~/.local/share fallback.
// Key Components: AntigravityConfigSchema, DEFAULT_CONFIG, SETTINGS, managedGeminiDir

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  AntigravityConfigSchema,
  DEFAULT_CONFIG,
  managedGeminiDir,
  SETTINGS,
} from "./schema";

describe("v2 schema defaults", () => {
  it("parse({}) yields every registry default", () => {
    expect(AntigravityConfigSchema.parse({})).toEqual(DEFAULT_CONFIG);
  });

  it("defaults match the v2 contract", () => {
    expect(DEFAULT_CONFIG.debug).toBe(false);
    expect(DEFAULT_CONFIG.agy_path).toBe("agy");
    expect(DEFAULT_CONFIG.acp_min_version).toBe("1.5.22");
    expect(DEFAULT_CONFIG.acp_sandbox).toBe(false);
    expect(DEFAULT_CONFIG.acp_idle_ms).toBe(600000);
    expect(DEFAULT_CONFIG.acp_permission_fallback).toBe("deny");
    expect(DEFAULT_CONFIG.acp_auto_approve).toBe(false);
    expect(DEFAULT_CONFIG.acp_mcp_scope).toBe("managed");
    expect(DEFAULT_CONFIG.acp_gemini_dir).toBe("");
    expect(DEFAULT_CONFIG.acp_mcp_include).toEqual([]);
    expect(DEFAULT_CONFIG.acp_mcp_exclude).toEqual([]);
    expect(DEFAULT_CONFIG.acp_max_concurrent_children).toBe(4);
    expect(DEFAULT_CONFIG.acp_thought_level).toBeUndefined();
    expect(DEFAULT_CONFIG.acp_tool_narration).toBe("summary");
    expect(DEFAULT_CONFIG.acp_aux_requests).toBe("agy");
    expect(DEFAULT_CONFIG.acp_compaction_strategy).toBe("in-place");
    expect(DEFAULT_CONFIG.acp_native_shell_guard).toBe(true);
    expect(DEFAULT_CONFIG.acp_native_shell_allowlist).toEqual([]);
    expect(DEFAULT_CONFIG.acp_footer_show_profile).toBe(true);
    expect(DEFAULT_CONFIG.acp_footer_show_email).toBe(true);
    expect(DEFAULT_CONFIG.acp_footer_show_quota).toBe(true);
    expect(DEFAULT_CONFIG).not.toHaveProperty("acp_auto_compact_override");
    expect(DEFAULT_CONFIG.profiles).toEqual({});
    expect(DEFAULT_CONFIG.default_profile).toBe("system");
    expect(DEFAULT_CONFIG.builtin_profile_name).toBe("system");
    expect(DEFAULT_CONFIG.max_profiles).toBe(5);
    expect(DEFAULT_CONFIG.config_version).toBe(2);
  });

  it("builds DEFAULT_CONFIG from the registry defaults", () => {
    for (const def of SETTINGS) {
      if (def.defaultValue === undefined) continue;
      expect(DEFAULT_CONFIG[def.key as keyof typeof DEFAULT_CONFIG]).toBe(
        def.defaultValue,
      );
    }
  });

  it("documents every registry key in DEFAULT_CONFIG except unset ones", () => {
    const expectedKeys = [...SETTINGS].filter((d) => d.defaultValue !== undefined);
    expect(Object.keys(DEFAULT_CONFIG).sort()).toEqual(
      expectedKeys.map((d) => d.key).sort(),
    );
  });
});

describe("acp transport config", () => {
  it("defaults ACP transport keys", () => {
    const parsed = AntigravityConfigSchema.parse({});
    expect(parsed.agy_path).toBe("agy");
    expect(parsed.acp_min_version).toBe("1.5.22");
    expect(parsed.acp_sandbox).toBe(false);
    expect(parsed.acp_idle_ms).toBe(600000);
    expect(parsed.acp_permission_fallback).toBe("deny");
    expect(parsed.acp_auto_approve).toBe(false);
  });

  it("includes acp_auto_approve default in DEFAULT_CONFIG", () => {
    expect(DEFAULT_CONFIG).toHaveProperty("acp_auto_approve", false);
  });

  it("rejects a non-positive acp_idle_ms", () => {
    expect(() => AntigravityConfigSchema.parse({ acp_idle_ms: 0 })).toThrow();
    expect(() => AntigravityConfigSchema.parse({ acp_idle_ms: -1 })).toThrow();
    expect(() => AntigravityConfigSchema.parse({ acp_idle_ms: 1 })).not.toThrow();
  });
});

describe("acp mcp config", () => {
  it("defaults acp_mcp_scope to managed so agy conversation state persists", () => {
    const parsed = AntigravityConfigSchema.parse({});
    expect(parsed.acp_mcp_scope).toBe("managed");
    expect(DEFAULT_CONFIG).toHaveProperty("acp_mcp_scope", "managed");
  });

  it("defaults acp_mcp_include and acp_mcp_exclude to empty arrays", () => {
    const parsed = AntigravityConfigSchema.parse({});
    expect(parsed.acp_mcp_include).toEqual([]);
    expect(parsed.acp_mcp_exclude).toEqual([]);
    expect(DEFAULT_CONFIG).toHaveProperty("acp_mcp_include", []);
    expect(DEFAULT_CONFIG).toHaveProperty("acp_mcp_exclude", []);
  });

  it("accepts every scope member and rejects others", () => {
    for (const scope of ["managed", "isolated", "inherit", "custom"]) {
      expect(AntigravityConfigSchema.parse({ acp_mcp_scope: scope }).acp_mcp_scope).toBe(scope);
    }
    expect(() => AntigravityConfigSchema.parse({ acp_mcp_scope: "legacy" })).toThrow();
  });
});

describe("acp_thought_level config", () => {
  it("leaves acp_thought_level unset so the variant tier or agy's default applies", () => {
    const parsed = AntigravityConfigSchema.parse({});
    expect(parsed.acp_thought_level).toBeUndefined();
    expect(DEFAULT_CONFIG).not.toHaveProperty("acp_thought_level");
  });

  it("accepts every thought level member", () => {
    for (const level of ["low", "medium", "high", "xhigh"]) {
      expect(AntigravityConfigSchema.parse({ acp_thought_level: level }).acp_thought_level).toBe(level);
    }
  });

  it("rejects a thought level outside the enum", () => {
    expect(() => AntigravityConfigSchema.parse({ acp_thought_level: "maximum" })).toThrow();
  });
});

describe("acp_tool_narration config", () => {
  it("defaults acp_tool_narration to summary", () => {
    const parsed = AntigravityConfigSchema.parse({});
    expect(parsed.acp_tool_narration).toBe("summary");
    expect(DEFAULT_CONFIG).toHaveProperty("acp_tool_narration", "summary");
  });

  it("rejects an unknown acp_tool_narration value", () => {
    expect(() => AntigravityConfigSchema.parse({ acp_tool_narration: "verbose" })).toThrow();
  });
});

describe("acp_compaction_strategy config", () => {
  it("defaults acp_compaction_strategy to in-place", () => {
    const parsed = AntigravityConfigSchema.parse({});
    expect(parsed.acp_compaction_strategy).toBe("in-place");
    expect(DEFAULT_CONFIG).toHaveProperty("acp_compaction_strategy", "in-place");
  });

  it("accepts in-place and aux", () => {
    for (const strategy of ["in-place", "aux"]) {
      expect(
        AntigravityConfigSchema.parse({ acp_compaction_strategy: strategy }).acp_compaction_strategy,
      ).toBe(strategy);
    }
  });

  it("rejects an unknown acp_compaction_strategy value", () => {
    expect(() => AntigravityConfigSchema.parse({ acp_compaction_strategy: "primary" })).toThrow();
  });
});

describe("acp_native_shell_guard config", () => {
  it("defaults acp_native_shell_guard to true and acp_native_shell_allowlist to []", () => {
    const parsed = AntigravityConfigSchema.parse({});
    expect(parsed.acp_native_shell_guard).toBe(true);
    expect(parsed.acp_native_shell_allowlist).toEqual([]);
  });

  it("accepts explicit guard false and non-empty session ids", () => {
    const parsed = AntigravityConfigSchema.parse({
      acp_native_shell_guard: false,
      acp_native_shell_allowlist: ["ses_1", "ses_2"],
    });
    expect(parsed.acp_native_shell_guard).toBe(false);
    expect(parsed.acp_native_shell_allowlist).toEqual(["ses_1", "ses_2"]);
  });

  it("rejects non-boolean guard, non-string allowlist, and empty session id strings", () => {
    expect(() =>
      AntigravityConfigSchema.parse({ acp_native_shell_guard: "yes" as unknown as boolean }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({ acp_native_shell_allowlist: "ses_1" as unknown as string[] }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({ acp_native_shell_allowlist: [1] as unknown as string[] }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({ acp_native_shell_allowlist: [""] }),
    ).toThrow();
  });
});

describe("max_profiles bounds", () => {
  it("accepts max_profiles 1 and 10", () => {
    expect(() => AntigravityConfigSchema.parse({ max_profiles: 1 })).not.toThrow();
    expect(() => AntigravityConfigSchema.parse({ max_profiles: 10 })).not.toThrow();
  });

  it("rejects max_profiles 0 and 11", () => {
    expect(() => AntigravityConfigSchema.parse({ max_profiles: 0 })).toThrow();
    expect(() => AntigravityConfigSchema.parse({ max_profiles: 11 })).toThrow();
  });
});

describe("profiles validation", () => {
  it("rejects the reserved default profile id in profiles", () => {
    expect(() =>
      AntigravityConfigSchema.parse({ profiles: { default: { home: "/x" } } }),
    ).toThrow();
  });

  it("accepts valid profile ids", () => {
    const parsed = AntigravityConfigSchema.parse({
      profiles: { "my-profile": { home: "/x" }, a: { home: "/y" } },
    });
    expect(parsed.profiles).toEqual({ "my-profile": { home: "/x" }, a: { home: "/y" } });
  });

  it("rejects profile ids outside the id regex", () => {
    expect(() =>
      AntigravityConfigSchema.parse({ profiles: { "Bad Id": { home: "/x" } } }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({ profiles: { "PROFILE": { home: "/x" } } }),
    ).toThrow();
  });
});

describe("JSON schema parity", () => {
  it("documents every configuration key in the JSON schema", () => {
    const schemaPath = new URL("../../../assets/antigravity.schema.json", import.meta.url);
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      properties?: Record<string, unknown>;
    };

    // The asset is generated from the zod schema by `npm run build:schema`, so
    // a key present in one and absent from the other means the published
    // `$schema` is stale and editors reject or do not complete that key.
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual(
      Object.keys(AntigravityConfigSchema.shape).sort(),
    );
  });

  it("documents registry defaults and descriptions in the JSON schema", () => {
    const schemaPath = new URL("../../../assets/antigravity.schema.json", import.meta.url);
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      properties?: Record<string, { type?: string; default?: unknown; description?: string }>;
    };

    for (const def of SETTINGS) {
      const prop = schema.properties?.[def.key];
      expect(prop).toBeDefined();
      expect(typeof prop?.description).toBe("string");
      expect(prop?.description?.length ?? 0).toBeGreaterThan(0);
      if (def.defaultValue !== undefined) {
        expect(prop?.default).toEqual(def.defaultValue);
      }
    }
  });
});

describe("managedGeminiDir", () => {
  it("resolves XDG_DATA_HOME/opencode/antigravity-acp/gemini", () => {
    const expected = join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "opencode", "antigravity-acp", "gemini");
    expect(managedGeminiDir()).toBe(expected);
  });

  it("falls back to ~/.local/share/opencode/antigravity-acp/gemini", () => {
    const previous = process.env.XDG_DATA_HOME;
    delete process.env.XDG_DATA_HOME;
    try {
      const expected = join(homedir(), ".local", "share", "opencode", "antigravity-acp", "gemini");
      expect(managedGeminiDir()).toBe(expected);
    } finally {
      process.env.XDG_DATA_HOME = previous;
    }
  });
});
