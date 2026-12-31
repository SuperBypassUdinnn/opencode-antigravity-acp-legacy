// Purpose: Unit tests for the v2 setting registry covering key count/coverage, defaults, profiles/max_profiles validation, compaction/thought-level validation, classification metadata, and docs/schema parity.
// Data & Logic Flow: Vitest suites assert SETTINGS has exactly 20 unique verified keys, DEFAULT_CONFIG matches defaults, AntigravityConfigSchema validates/invalidates inputs per key, and docs/SETTINGS.md plus assets/antigravity.schema.json contain every registry key and no obsolete native key.
// Key Components: SETTINGS, DEFAULT_CONFIG, AntigravityConfigSchema, settingDefinition

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  AntigravityConfigSchema,
  DEFAULT_CONFIG,
  SETTINGS,
  settingDefinition,
} from "./registry";
import { DEFAULT_STRICT_MEDIA_EXTENSIONS } from "../deid/strict-settings";

const REGISTRY_KEYS = [
  "config_version",
  "profiles",
  "default_profile",
  "builtin_profile_name",
  "max_profiles",
  "acp_aux_requests",
  "acp_compaction_strategy",
  "agy_path",
  "acp_min_version",
  "acp_sandbox",
  "acp_idle_ms",
  "acp_permission_fallback",
  "acp_auto_approve",
  "acp_mcp_scope",
  "acp_gemini_dir",
  "acp_home_mirror",
  "acp_mcp_include",
  "acp_mcp_exclude",
  "acp_max_concurrent_children",
  "acp_thought_level",
  "acp_tool_narration",
  "acp_deid_integration",
  "acp_deid_mode",
  "acp_deid_strict_media_extensions",
  "acp_deid_strict_deny_tools",
  "acp_tool_expose",
  "acp_tool_expose_allowlist",
  "acp_native_subagent_guard",
  "acp_native_subagent_allowlist",
  "acp_native_shell_guard",
  "acp_native_shell_allowlist",
  "acp_subagent_shadow_sessions",
  "acp_revert_checkpoints",
  "acp_revert_max_forks_per_process",
  "acp_revert_prune_on_recycle",
  "acp_footer_show_profile",
  "acp_footer_show_email",
  "acp_footer_show_quota",
  "debug",
] as const;

const OBSOLETE_NATIVE_KEYS = [
  "quota_fallback",
  "cli_first",
  "quiet_mode",
  "rotate_on_risk_signal",
  "sanitize_payload_scope",
  "compact_system_prompt",
  "compact_system_prompt_chars",
  "native_envelope",
  "toast_scope",
  "debug_tui",
  "log_dir",
  "keep_thinking",
  "thinking_warmup",
  "session_recovery",
  "auto_resume",
  "resume_text",
  "signature_cache",
  "empty_response_max_attempts",
  "empty_response_retry_delay_ms",
  "tool_id_recovery",
  "claude_tool_hardening",
  "claude_prompt_auto_caching",
  "proactive_token_refresh",
  "proactive_refresh_buffer_seconds",
  "proactive_refresh_check_interval_seconds",
  "max_rate_limit_wait_seconds",
  "account_selection_strategy",
  "pid_offset_enabled",
  "free_account_first",
  "free_tier_first",
  "switch_on_first_rate_limit",
  "scheduling_mode",
  "max_cache_first_wait_seconds",
  "failure_ttl_seconds",
  "default_retry_after_seconds",
  "max_backoff_seconds",
  "request_jitter_max_ms",
  "soft_quota_threshold_percent",
  "weekly_soft_quota_threshold_percent",
  "quota_refresh_interval_minutes",
  "quota_sweep_jitter_ms",
  "max_requests_per_account_per_hour",
  "soft_quota_cache_ttl_minutes",
  "health_score",
  "token_bucket",
  "auto_update",
  "acp_auto_compact_override",
];

const schemaPath = new URL("../../../assets/antigravity.schema.json", import.meta.url);
const docsPath = new URL("../../../docs/SETTINGS.md", import.meta.url);

describe("setting registry key count and coverage", () => {
  it("has exactly 39 verified v2 keys with unique names", () => {
    expect(SETTINGS).toHaveLength(39);
    expect(new Set(SETTINGS.map((def) => def.key)).size).toBe(39);
    for (const def of SETTINGS) {
      expect(def.status).toBe("verified");
    }
  });

  it("covers exactly the v2 key list", () => {
    const keys = [...SETTINGS.map((def) => def.key)].sort();
    expect(keys).toEqual([...REGISTRY_KEYS].sort());
  });

  it("exposes every registry key via settingDefinition and nothing else", () => {
    for (const key of REGISTRY_KEYS) {
      const def = settingDefinition(key);
      expect(def).toBeDefined();
      expect(def?.key).toBe(key);
    }
    expect(settingDefinition("quiet_mode")).toBeUndefined();
    expect(settingDefinition("cli_first")).toBeUndefined();
    expect(settingDefinition("nonexistent_key")).toBeUndefined();
  });
});

describe("setting defaults", () => {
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
    expect(DEFAULT_CONFIG.acp_home_mirror).toEqual(["config/skills.json", "config/mcp_config.json"]);
    expect(DEFAULT_CONFIG.acp_mcp_include).toEqual([]);
    expect(DEFAULT_CONFIG.acp_mcp_exclude).toEqual([]);
    expect(DEFAULT_CONFIG.acp_max_concurrent_children).toBe(4);
    expect(DEFAULT_CONFIG.acp_tool_narration).toBe("summary");
    expect(DEFAULT_CONFIG.acp_deid_integration).toBe(true);
    expect(DEFAULT_CONFIG.acp_deid_mode).toBe("partial");
    expect(DEFAULT_CONFIG.acp_deid_strict_media_extensions).toEqual(
      DEFAULT_STRICT_MEDIA_EXTENSIONS,
    );
    expect(DEFAULT_CONFIG.acp_deid_strict_media_extensions).not.toBe(
      DEFAULT_STRICT_MEDIA_EXTENSIONS,
    );
    expect(DEFAULT_CONFIG.acp_deid_strict_deny_tools).toEqual([]);
    expect(DEFAULT_CONFIG.acp_tool_expose).toBe(false);
    expect(DEFAULT_CONFIG.acp_tool_expose_allowlist).toEqual([]);
    expect(DEFAULT_CONFIG.acp_native_subagent_guard).toBe(true);
    expect(DEFAULT_CONFIG.acp_native_subagent_allowlist).toEqual([]);
    expect(DEFAULT_CONFIG.acp_native_shell_guard).toBe(true);
    expect(DEFAULT_CONFIG.acp_native_shell_allowlist).toEqual([]);
    expect(DEFAULT_CONFIG.acp_aux_requests).toBe("agy");
    expect(DEFAULT_CONFIG.acp_compaction_strategy).toBe("in-place");
    expect(DEFAULT_CONFIG).not.toHaveProperty("acp_auto_compact_override");
    expect(DEFAULT_CONFIG.profiles).toEqual({});
    expect(DEFAULT_CONFIG.default_profile).toBe("system");
    expect(DEFAULT_CONFIG.builtin_profile_name).toBe("system");
    expect(DEFAULT_CONFIG.max_profiles).toBe(5);
    expect(DEFAULT_CONFIG.config_version).toBe(2);
    // acp_thought_level is unset, not present
    expect(DEFAULT_CONFIG).not.toHaveProperty("acp_thought_level");
  });

  it("schema round-trips the registry defaults", () => {
    expect(AntigravityConfigSchema.parse({})).toEqual(DEFAULT_CONFIG);
  });

  it("builds DEFAULT_CONFIG from registry defaultValue", () => {
    for (const def of SETTINGS) {
      if (def.defaultValue === undefined) continue;
      expect(DEFAULT_CONFIG[def.key as keyof typeof DEFAULT_CONFIG]).toBe(
        def.defaultValue,
      );
    }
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
    expect(parsed.profiles).toEqual({
      "my-profile": { home: "/x" },
      a: { home: "/y" },
    });
  });

  it("rejects profile ids outside the id regex", () => {
    expect(() =>
      AntigravityConfigSchema.parse({ profiles: { "Bad Id": { home: "/x" } } }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({ profiles: { "PROFILE": { home: "/x" } } }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({ profiles: { "has.dot": { home: "/x" } } }),
    ).toThrow();
    const tooLong = "a".repeat(33);
    expect(() =>
      AntigravityConfigSchema.parse({ profiles: { [tooLong]: { home: "/x" } } }),
    ).toThrow();
  });

  it("accepts profile ids at the regex bounds", () => {
    expect(() =>
      AntigravityConfigSchema.parse({ profiles: { a: { home: "/x" } } }),
    ).not.toThrow();
    const maxLen = "a".repeat(32);
    expect(() =>
      AntigravityConfigSchema.parse({ profiles: { [maxLen]: { home: "/x" } } }),
    ).not.toThrow();
  });
});

describe("builtin_profile_name validation", () => {
  it("rejects the reserved default profile id", () => {
    expect(() => AntigravityConfigSchema.parse({ builtin_profile_name: "default" })).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({ default_profile: "default", builtin_profile_name: "default" }),
    ).toThrow();
  });

  it("accepts valid built-in profile ids", () => {
    expect(AntigravityConfigSchema.parse({ builtin_profile_name: "system" }).builtin_profile_name).toBe(
      "system",
    );
    expect(
      AntigravityConfigSchema.parse({ builtin_profile_name: "my-main" }).builtin_profile_name,
    ).toBe("my-main");
    expect(AntigravityConfigSchema.parse({ builtin_profile_name: "a" }).builtin_profile_name).toBe(
      "a",
    );
  });

  it("rejects ids outside the profile id regex", () => {
    expect(() => AntigravityConfigSchema.parse({ builtin_profile_name: "Bad Id" })).toThrow();
    expect(() => AntigravityConfigSchema.parse({ builtin_profile_name: "PROFILE" })).toThrow();
    expect(() => AntigravityConfigSchema.parse({ builtin_profile_name: "has.dot" })).toThrow();
    const tooLong = "a".repeat(33);
    expect(() => AntigravityConfigSchema.parse({ builtin_profile_name: tooLong })).toThrow();
  });

  it("accepts ids at the regex bounds", () => {
    expect(() => AntigravityConfigSchema.parse({ builtin_profile_name: "a" })).not.toThrow();
    const maxLen = "a".repeat(32);
    expect(() => AntigravityConfigSchema.parse({ builtin_profile_name: maxLen })).not.toThrow();
  });

  it("rejects non-string values", () => {
    expect(() => AntigravityConfigSchema.parse({ builtin_profile_name: 1 as unknown as string })).toThrow();
    expect(() => AntigravityConfigSchema.parse({ builtin_profile_name: null as unknown as string })).toThrow();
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

describe("acp_thought_level", () => {
  it("is unset by default", () => {
    expect(AntigravityConfigSchema.parse({}).acp_thought_level).toBeUndefined();
    expect(DEFAULT_CONFIG).not.toHaveProperty("acp_thought_level");
  });
  it.each(["low", "medium", "high", "xhigh"])("accepts %s", (value) => {
    expect(AntigravityConfigSchema.parse({ acp_thought_level: value }).acp_thought_level).toBe(value);
  });
  it("rejects thought levels outside the enum", () => {
    expect(() => AntigravityConfigSchema.parse({ acp_thought_level: "maximum" })).toThrow();
  });
});

describe("acp_compaction_strategy", () => {
  it("defaults to in-place", () => {
    expect(AntigravityConfigSchema.parse({}).acp_compaction_strategy).toBe("in-place");
    expect(DEFAULT_CONFIG.acp_compaction_strategy).toBe("in-place");
  });
  it.each(["in-place", "aux"])("accepts %s", (value) => {
    expect(
      AntigravityConfigSchema.parse({ acp_compaction_strategy: value }).acp_compaction_strategy,
    ).toBe(value);
  });
  it("rejects values outside in-place|aux", () => {
    expect(() => AntigravityConfigSchema.parse({ acp_compaction_strategy: "warm" })).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({ acp_compaction_strategy: 1 as unknown as string }),
    ).toThrow();
  });
});

describe("acp_deid settings", () => {
  it("defaults acp_deid_integration to true and acp_deid_mode to partial", () => {
    const parsed = AntigravityConfigSchema.parse({});
    expect(parsed.acp_deid_integration).toBe(true);
    expect(parsed.acp_deid_mode).toBe("partial");
  });
  it("rejects acp_deid_mode values outside partial|strict", () => {
    expect(() => AntigravityConfigSchema.parse({ acp_deid_mode: "relaxed" })).toThrow();
    expect(() => AntigravityConfigSchema.parse({ acp_deid_mode: 1 as unknown as string })).toThrow();
  });
  it("accepts explicit acp_deid_integration=false and acp_deid_mode=strict", () => {
    const parsed = AntigravityConfigSchema.parse({
      acp_deid_integration: false,
      acp_deid_mode: "strict",
    });
    expect(parsed.acp_deid_integration).toBe(false);
    expect(parsed.acp_deid_mode).toBe("strict");
  });
  it("defaults acp_deid_strict_media_extensions to DEFAULT_STRICT_MEDIA_EXTENSIONS copy and acp_deid_strict_deny_tools to []", () => {
    const parsed = AntigravityConfigSchema.parse({});
    expect(parsed.acp_deid_strict_media_extensions).toEqual(
      DEFAULT_STRICT_MEDIA_EXTENSIONS,
    );
    expect(parsed.acp_deid_strict_deny_tools).toEqual([]);
  });
  it("rejects non-array values for strict deid lists", () => {
    expect(() =>
      AntigravityConfigSchema.parse({
        acp_deid_strict_media_extensions: "png" as unknown as string[],
      }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({
        acp_deid_strict_media_extensions: [1] as unknown as string[],
      }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({
        acp_deid_strict_deny_tools: "web_fetch" as unknown as string[],
      }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({
        acp_deid_strict_deny_tools: [1] as unknown as string[],
      }),
    ).toThrow();
  });
  it("accepts explicit empty arrays for strict deid lists", () => {
    const parsed = AntigravityConfigSchema.parse({
      acp_deid_strict_media_extensions: [],
      acp_deid_strict_deny_tools: [],
    });
    expect(parsed.acp_deid_strict_media_extensions).toEqual([]);
    expect(parsed.acp_deid_strict_deny_tools).toEqual([]);
  });
});

describe("acp_tool_expose settings", () => {
  it("defaults acp_tool_expose to false and acp_tool_expose_allowlist to []", () => {
    const parsed = AntigravityConfigSchema.parse({});
    expect(parsed.acp_tool_expose).toBe(false);
    expect(parsed.acp_tool_expose_allowlist).toEqual([]);
  });
  it("rejects acp_tool_expose non-boolean values", () => {
    expect(() => AntigravityConfigSchema.parse({ acp_tool_expose: "yes" as unknown as boolean })).toThrow();
    expect(() => AntigravityConfigSchema.parse({ acp_tool_expose: 1 as unknown as boolean })).toThrow();
  });
  it("rejects acp_tool_expose_allowlist non-string-list values", () => {
    expect(() => AntigravityConfigSchema.parse({ acp_tool_expose_allowlist: "read" as unknown as string[] })).toThrow();
    expect(() => AntigravityConfigSchema.parse({ acp_tool_expose_allowlist: [1] as unknown as string[] })).toThrow();
  });
  it("accepts explicit acp_tool_expose=true and a non-empty allowlist", () => {
    const parsed = AntigravityConfigSchema.parse({
      acp_tool_expose: true,
      acp_tool_expose_allowlist: ["read", "write"],
    });
    expect(parsed.acp_tool_expose).toBe(true);
    expect(parsed.acp_tool_expose_allowlist).toEqual(["read", "write"]);
  });
});

describe("acp_native_subagent_guard settings", () => {
  it("defaults acp_native_subagent_guard to true and acp_native_subagent_allowlist to []", () => {
    const parsed = AntigravityConfigSchema.parse({});
    expect(parsed.acp_native_subagent_guard).toBe(true);
    expect(parsed.acp_native_subagent_allowlist).toEqual([]);
  });
  it("rejects non-boolean guard and non-string-list allowlist values", () => {
    expect(() =>
      AntigravityConfigSchema.parse({ acp_native_subagent_guard: "yes" as unknown as boolean }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({ acp_native_subagent_allowlist: "ses_1" as unknown as string[] }),
    ).toThrow();
    expect(() =>
      AntigravityConfigSchema.parse({ acp_native_subagent_allowlist: [1] as unknown as string[] }),
    ).toThrow();
  });
  it("accepts explicit guard false and allowlisted session ids", () => {
    const parsed = AntigravityConfigSchema.parse({
      acp_native_subagent_guard: false,
      acp_native_subagent_allowlist: ["ses_1", "ses_2"],
    });
    expect(parsed.acp_native_subagent_guard).toBe(false);
    expect(parsed.acp_native_subagent_allowlist).toEqual(["ses_1", "ses_2"]);
  });
});

describe("acp_native_shell_guard settings", () => {
  it("defaults acp_native_shell_guard to true and acp_native_shell_allowlist to []", () => {
    const parsed = AntigravityConfigSchema.parse({});
    expect(parsed.acp_native_shell_guard).toBe(true);
    expect(parsed.acp_native_shell_allowlist).toEqual([]);
    expect(settingDefinition("acp_native_shell_guard")).toMatchObject({
      defaultValue: true,
      scope: "both",
      channel: "acp-config",
      applies: "turn",
    });
    expect(settingDefinition("acp_native_shell_allowlist")).toMatchObject({
      defaultValue: [],
      scope: "both",
      channel: "acp-config",
      applies: "turn",
    });
  });
  it("rejects non-boolean guard, non-string-list allowlist, and empty session ids", () => {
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
  it("accepts explicit guard false and allowlisted session ids", () => {
    const parsed = AntigravityConfigSchema.parse({
      acp_native_shell_guard: false,
      acp_native_shell_allowlist: ["ses_1", "ses_2"],
    });
    expect(parsed.acp_native_shell_guard).toBe(false);
    expect(parsed.acp_native_shell_allowlist).toEqual(["ses_1", "ses_2"]);
  });
});

describe("footer display settings", () => {
  const footerKeys = [
    "acp_footer_show_profile",
    "acp_footer_show_email",
    "acp_footer_show_quota",
  ] as const;

  it("defaults all footer visibility toggles to true with live dashboard metadata", () => {
    const parsed = AntigravityConfigSchema.parse({});
    for (const key of footerKeys) {
      expect(parsed[key]).toBe(true);
      expect(settingDefinition(key)).toMatchObject({
        defaultValue: true,
        scope: "both",
        channel: "dashboard",
        applies: "dashboard",
        status: "verified",
        since: "1.6.4",
      });
    }
  });

  it("rejects non-boolean values and accepts explicit false individually", () => {
    for (const key of footerKeys) {
      expect(() =>
        AntigravityConfigSchema.parse({ [key]: "yes" as unknown as boolean }),
      ).toThrow();
      const parsed = AntigravityConfigSchema.parse({ [key]: false });
      expect(parsed[key]).toBe(false);
      for (const other of footerKeys) {
        if (other !== key) expect(parsed[other]).toBe(true);
      }
    }
  });
});

describe("classification metadata", () => {
  it("classifies profiles, default_profile, builtin_profile_name, max_profiles as user-only dashboard keys", () => {
    for (const key of ["profiles", "default_profile", "builtin_profile_name", "max_profiles"]) {
      expect(settingDefinition(key)?.scope).toBe("user");
      expect(settingDefinition(key)?.channel).toBe("dashboard");
      expect(settingDefinition(key)?.applies).toBe("dashboard");
    }
  });
  it("classifies acp_home_mirror as a user-only spawn-flag key", () => {
    expect(settingDefinition("acp_home_mirror")).toMatchObject({
      scope: "user",
      channel: "spawn-flag",
      applies: "spawn",
      defaultValue: ["config/skills.json", "config/mcp_config.json"],
    });
  });
  it("marks risky values with concrete risk metadata", () => {
    const autoApprove = settingDefinition("acp_auto_approve");
    expect(autoApprove?.risk).toBe("risky");
    expect(typeof autoApprove?.reason).toBe("string");
    expect(autoApprove?.reason?.length ?? 0).toBeGreaterThan(0);
    const permissionFallback = settingDefinition("acp_permission_fallback");
    expect(permissionFallback?.risk).toBe("risky");
    expect(typeof permissionFallback?.reason).toBe("string");
    expect(permissionFallback?.reason?.length ?? 0).toBeGreaterThan(0);
  });
  it("assigns a since value to every key", () => {
    for (const def of SETTINGS) {
      expect(typeof def.since).toBe("string");
      expect(def.since?.length ?? 0).toBeGreaterThan(0);
    }
    expect(settingDefinition("acp_min_version")?.since).toBe("1.5.22");
  });
});

describe("generated settings docs and schema", () => {
  it("docs/SETTINGS.md contains every registry key and no obsolete native key", () => {
    const content = readFileSync(docsPath, "utf8");
    for (const key of REGISTRY_KEYS) {
      expect(content).toContain(`\`${key}\``);
    }
    for (const key of OBSOLETE_NATIVE_KEYS) {
      expect(content).not.toContain(key);
    }
  });

  it("assets/antigravity.schema.json contains every registry key and no obsolete native key", () => {
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      properties?: Record<string, unknown>;
    };
    const keys = Object.keys(schema.properties ?? {});
    for (const key of REGISTRY_KEYS) {
      expect(keys).toContain(key);
    }
    for (const key of OBSOLETE_NATIVE_KEYS) {
      expect(keys).not.toContain(key);
    }
  });
});
