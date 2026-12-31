// Purpose: Single source of truth for the v2 configuration Zod schema, per-key defaults, channel/risk/scope metadata, and DEFAULT_CONFIG, exported for schema, docs, and asset generation.
// Data & Logic Flow: AntigravityConfigSchema assembles per-key Zod schemas; SETTINGS defines each key's schema, default, channel, scope, risk, and description; DEFAULT_CONFIG is built from defaultValue entries and settingDefinition looks up keys by name.
// Key Components: AntigravityConfigSchema, AntigravityConfig, SettingKey, SETTINGS, DEFAULT_CONFIG, settingDefinition

/**
 * Setting registry for the v2 configuration schema.
 *
 * The registry is the single source for the Zod schema, defaults, risk
 * metadata, user-only flags, provenance descriptions, generated
 * assets/antigravity.schema.json, dashboard rows, and documentation tables
 * (spec Section 4.1). Every entry is verified against agy by S2 or a
 * subsequent probe, so status is "verified" everywhere; since is "1.5.22"
 * for acp_min_version and "1.6.0" for every other live-verified agy control.
 */

import { z } from "zod";
import { DEFAULT_STRICT_MEDIA_EXTENSIONS } from "../deid/strict-settings";

type SettingChannel =
  | "spawn-flag"
  | "spawn-env"
  | "managed-settings"
  | "acp-config"
  | "dashboard";

type SettingApplies = "spawn" | "turn" | "dashboard";

type SettingStatus = "verified" | "candidate" | "excluded";

type SettingScope = "user" | "both";

type SettingRisk = "normal" | "risky";

// ---------------------------------------------------------------------------
// Per-key Zod schemas (single source of the Zod types)
// ---------------------------------------------------------------------------

const PROFILE_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const profileIdSchema = z
  .string()
  .regex(PROFILE_ID_REGEX, {
    message: `profile id must match ${PROFILE_ID_REGEX.source}`,
  })
  .refine((id) => id !== "default", {
    message: "default is a reserved profile id",
  });

const builtinProfileNameSchema = z
  .string()
  .regex(PROFILE_ID_REGEX, {
    message: `profile id must match ${PROFILE_ID_REGEX.source}`,
  })
  .refine((id) => id !== "default", {
    message: "default is a reserved profile id",
  })
  .default("system");

const profilesSchema = z
  .record(profileIdSchema, z.object({ home: z.string() }))
  .refine((record) => !Object.keys(record).includes("default"), {
    message: "default is a reserved profile id",
  })
  .default({});

const configVersionSchema = z.literal(2).default(2);
const defaultProfileSchema = z.string().default("system");
const maxProfilesSchema = z.number().int().min(1).max(10).default(5);
const acpAuxRequestsSchema = z.enum(["agy", "skip"]).default("agy");
const acpCompactionStrategySchema = z.enum(["in-place", "aux"]).default("in-place");

const agyPathSchema = z.string().default("agy");
const acpMinVersionSchema = z.string().default("1.5.22");
const acpSandboxSchema = z.boolean().default(false);
const acpIdleMsSchema = z.number().int().min(1).default(600000);
const acpPermissionFallbackSchema = z.enum(["deny", "allow"]).default("deny");
const acpAutoApproveSchema = z.boolean().default(false);
const acpMcpScopeSchema = z.enum(["managed", "isolated", "inherit", "custom"]).default("managed");
const acpGeminiDirSchema = z.string().default("");
const acpHomeMirrorSchema = z.array(z.string()).default(["config/skills.json", "config/mcp_config.json"]);
const acpMcpIncludeSchema = z.array(z.string()).default([]);
const acpMcpExcludeSchema = z.array(z.string()).default([]);
const acpMaxConcurrentChildrenSchema = z.number().int().min(1).default(4);
const acpThoughtLevelSchema = z.enum(["low", "medium", "high", "xhigh"]).optional();
const acpToolNarrationSchema = z.enum(["summary", "full", "off"]).default("summary");
const acpDeidIntegrationSchema = z.boolean().default(true);
const acpSubagentShadowSessionsSchema = z.boolean().default(true);
const acpRevertCheckpointsSchema = z.number().int().min(0).max(20).default(5);
const acpRevertMaxForksPerProcessSchema = z.number().int().min(5).max(100).default(24);
const acpRevertPruneOnRecycleSchema = z.boolean().default(false);
const acpFooterShowProfileSchema = z.boolean().default(true);
const acpFooterShowEmailSchema = z.boolean().default(true);
const acpFooterShowQuotaSchema = z.boolean().default(true);
const acpDeidModeSchema = z.enum(["partial", "strict"]).default("partial");
const acpDeidStrictMediaExtensionsSchema = z.array(z.string()).default([...DEFAULT_STRICT_MEDIA_EXTENSIONS]);
const acpDeidStrictDenyToolsSchema = z.array(z.string()).default([]);
const acpToolExposeSchema = z.boolean().default(false);
const acpToolExposeAllowlistSchema = z.array(z.string()).default([]);
const acpNativeSubagentGuardSchema = z.boolean().default(true);
const acpNativeSubagentAllowlistSchema = z.array(z.string()).default([]);
const acpNativeShellGuardSchema = z.boolean().default(true);
const acpNativeShellAllowlistSchema = z.array(z.string().min(1)).default([]);
const debugSchema = z.boolean().default(false);

// ---------------------------------------------------------------------------
// Schema, type, and key type
// ---------------------------------------------------------------------------

export const AntigravityConfigSchema = z.object({
  config_version: configVersionSchema,
  profiles: profilesSchema,
  default_profile: defaultProfileSchema,
  builtin_profile_name: builtinProfileNameSchema,
  max_profiles: maxProfilesSchema,
  acp_aux_requests: acpAuxRequestsSchema,
  acp_compaction_strategy: acpCompactionStrategySchema,
  agy_path: agyPathSchema,
  acp_min_version: acpMinVersionSchema,
  acp_sandbox: acpSandboxSchema,
  acp_idle_ms: acpIdleMsSchema,
  acp_permission_fallback: acpPermissionFallbackSchema,
  acp_auto_approve: acpAutoApproveSchema,
  acp_mcp_scope: acpMcpScopeSchema,
  acp_gemini_dir: acpGeminiDirSchema,
  acp_home_mirror: acpHomeMirrorSchema,
  acp_mcp_include: acpMcpIncludeSchema,
  acp_mcp_exclude: acpMcpExcludeSchema,
  acp_max_concurrent_children: acpMaxConcurrentChildrenSchema,
  acp_thought_level: acpThoughtLevelSchema,
  acp_tool_narration: acpToolNarrationSchema,
  acp_deid_integration: acpDeidIntegrationSchema,
  acp_deid_mode: acpDeidModeSchema,
  acp_deid_strict_media_extensions: acpDeidStrictMediaExtensionsSchema,
  acp_deid_strict_deny_tools: acpDeidStrictDenyToolsSchema,
  acp_tool_expose: acpToolExposeSchema,
  acp_tool_expose_allowlist: acpToolExposeAllowlistSchema,
  acp_native_subagent_guard: acpNativeSubagentGuardSchema,
  acp_native_subagent_allowlist: acpNativeSubagentAllowlistSchema,
  acp_native_shell_guard: acpNativeShellGuardSchema,
  acp_native_shell_allowlist: acpNativeShellAllowlistSchema,
  acp_subagent_shadow_sessions: acpSubagentShadowSessionsSchema,
  acp_revert_checkpoints: acpRevertCheckpointsSchema,
  acp_revert_max_forks_per_process: acpRevertMaxForksPerProcessSchema,
  acp_revert_prune_on_recycle: acpRevertPruneOnRecycleSchema,
  acp_footer_show_profile: acpFooterShowProfileSchema,
  acp_footer_show_email: acpFooterShowEmailSchema,
  acp_footer_show_quota: acpFooterShowQuotaSchema,
  debug: debugSchema,
});

export type AntigravityConfig = z.infer<typeof AntigravityConfigSchema>;

export type SettingKey = keyof AntigravityConfig;

// ---------------------------------------------------------------------------
// Registry entries
// ---------------------------------------------------------------------------

interface SettingDefinition {
  key: SettingKey;
  schema: z.ZodType;
  defaultValue: unknown;
  channel: SettingChannel;
  applies: SettingApplies;
  status: SettingStatus;
  since?: string;
  scope: SettingScope;
  risk?: SettingRisk;
  description: string;
  reason?: string;
}

export const SETTINGS: readonly SettingDefinition[] = [
  {
    key: "config_version",
    schema: configVersionSchema,
    defaultValue: 2,
    channel: "dashboard",
    applies: "dashboard",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "Config file format version. Literal 2; absence marks legacy input, not an error by itself. Written by explicit save or migration only; not editable as a dashboard setting.",
  },
  {
    key: "profiles",
    schema: profilesSchema,
    defaultValue: {},
    channel: "dashboard",
    applies: "dashboard",
    status: "verified",
    since: "1.6.0",
    scope: "user",
    description: "Named profile map of profile id to { home: string }. Profile ids match ^[a-z0-9][a-z0-9_-]{0,31}$; default is reserved. User-config only.",
  },
  {
    key: "default_profile",
    schema: defaultProfileSchema,
    defaultValue: "system",
    channel: "dashboard",
    applies: "dashboard",
    status: "verified",
    since: "1.6.0",
    scope: "user",
    description: "Profile id used for new or unmapped sessions. Must be the built-in profile id (builtin_profile_name, \"system\" by default) or an existing named profile id; \"default\" remains a reserved legacy alias. User-config only.",
  },
  {
    key: "builtin_profile_name",
    schema: builtinProfileNameSchema,
    defaultValue: "system",
    channel: "dashboard",
    applies: "dashboard",
    status: "verified",
    since: "1.6.0",
    scope: "user",
    description: "Id of the built-in profile used when default_profile is unset. Matches ^[a-z0-9][a-z0-9_-]{0,31}$; \"default\" is reserved so legacy default_profile values keep aliasing to the built-in profile. User-config only.",
  },
  {
    key: "max_profiles",
    schema: maxProfilesSchema,
    defaultValue: 5,
    channel: "dashboard",
    applies: "dashboard",
    status: "verified",
    since: "1.6.0",
    scope: "user",
    description: "Upper bound on named profiles. Integer from 1 to 10; counts named profiles only, excluding the built-in default. User-config only.",
  },
  {
    key: "acp_aux_requests",
    schema: acpAuxRequestsSchema,
    defaultValue: "agy",
    channel: "acp-config",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "How auxiliary OpenCode requests (title, compaction, generate) are handled: agy routes them through isolated agy ACP sessions; skip fails them locally without spawning agy.",
  },
  {
    key: "acp_compaction_strategy",
    schema: acpCompactionStrategySchema,
    defaultValue: "in-place",
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.4",
    scope: "both",
    description: "Where eligible compaction requests run: in-place reuses the warm loaded primary agy session with three-layer tool-free gating and automatic aux fallback; aux always uses the isolated auxiliary child. Ignored when acp_aux_requests is skip.",
  },
  {
    key: "agy_path",
    schema: agyPathSchema,
    defaultValue: "agy",
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "Executable name or path of the agy binary used for all agy subprocesses.",
  },
  {
    key: "acp_min_version",
    schema: acpMinVersionSchema,
    defaultValue: "1.5.22",
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.5.22",
    scope: "both",
    description: "Minimum agy protocol version accepted by the presence probe; models are hidden when agy reports an older version.",
  },
  {
    key: "acp_sandbox",
    schema: acpSandboxSchema,
    defaultValue: false,
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "Pass --sandbox to agy: run tools in a sandbox with terminal restrictions enabled.",
  },
  {
    key: "acp_idle_ms",
    schema: acpIdleMsSchema,
    defaultValue: 600000,
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "Idle timeout in milliseconds before the ACP transport session is closed. Positive integer.",
  },
  {
    key: "acp_permission_fallback",
    schema: acpPermissionFallbackSchema,
    defaultValue: "deny",
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    risk: "risky",
    reason: "Setting allow proceeds with tool execution when user intent cannot be determined, granting tools implicitly without consent.",
    description: "Default permission decision when the ACP transport cannot determine the user's intent: deny blocks, allow proceeds. Risky when allow.",
  },
  {
    key: "acp_auto_approve",
    schema: acpAutoApproveSchema,
    defaultValue: false,
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    risk: "risky",
    reason: "Setting true lets agy run arbitrary workspace commands (read, write, execute) without asking the user; enable only for trusted models in disposable or isolated workspaces.",
    description: "Opt-in tool execution for the ACP transport: agy is spawned with --dangerously-skip-permissions. Risky when true.",
  },
  {
    key: "acp_mcp_scope",
    schema: acpMcpScopeSchema,
    defaultValue: "managed",
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "Scope of the agy child's Gemini root: managed (persistent shared directory), isolated (temporary per connection), inherit (the user's own root), or custom (acp_gemini_dir).",
  },
  {
    key: "acp_gemini_dir",
    schema: acpGeminiDirSchema,
    defaultValue: "",
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "Gemini/agy settings directory used when acp_mcp_scope is custom, passed to agy acp --gemini-dir unchanged. On agy 1.6.4 with file-token storage pinned, --gemini-dir redirects credential lookup as well as state, isolating named profiles without rewriting HOME; login/quota commands still use the profile HOME.",
  },
  {
    key: "acp_home_mirror",
    schema: acpHomeMirrorSchema,
    defaultValue: ["config/skills.json", "config/mcp_config.json"],
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.6.4",
    scope: "user",
    description: "Relative paths mirrored via symlink from the real user .gemini directory into each derived profile root so edits take effect immediately; writes by agy through a mirrored link modify the original user file. Empty array disables mirroring; credential and state paths are always rejected. User-config only.",
  },
  {
    key: "acp_mcp_include",
    schema: acpMcpIncludeSchema,
    defaultValue: [],
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "MCP server names included when mirroring OpenCode MCP servers into agy sessions. An empty list includes every enabled server.",
  },
  {
    key: "acp_mcp_exclude",
    schema: acpMcpExcludeSchema,
    defaultValue: [],
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "MCP server names excluded from the mirrored catalog. Exclude always wins over include.",
  },
  {
    key: "acp_max_concurrent_children",
    schema: acpMaxConcurrentChildrenSchema,
    defaultValue: 4,
    channel: "spawn-flag",
    applies: "spawn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "Maximum concurrent agy acp child processes across all host locations. Requests beyond the cap wait FIFO; they are never failed fast.",
  },
  {
    key: "acp_thought_level",
    schema: acpThoughtLevelSchema,
    defaultValue: undefined,
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "Reasoning effort applied to an agy ACP session when the request carries no variant tier: low, medium, high, or xhigh. Unset leaves agy's default.",
  },
  {
    key: "acp_tool_narration",
    schema: acpToolNarrationSchema,
    defaultValue: "summary",
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "How agy tool calls are narrated into the transcript: summary (one line per call), full (per status change), or off. Fallback while native tool parts are unavailable.",
  },
  {
    key: "acp_deid_integration",
    schema: acpDeidIntegrationSchema,
    defaultValue: true,
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.3",
    scope: "both",
    description: "Deid integration: auto-activates when a deid vault is detected. Task 7 activation wiring reads this key; set false to skip deid activation entirely.",
  },
  {
    key: "acp_deid_mode",
    schema: acpDeidModeSchema,
    defaultValue: "partial",
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.3",
    scope: "both",
    description: "Deid delivery mode: partial (best-effort, default) or strict. strict enables fail-closed activation with static shim deny rules and host-side inbound scanning; the hooks adapter requires a persistent gemini root (managed default via acp_mcp_scope managed, or custom acp_gemini_dir).",
  },
  {
    key: "acp_deid_strict_media_extensions",
    schema: acpDeidStrictMediaExtensionsSchema,
    defaultValue: [...DEFAULT_STRICT_MEDIA_EXTENSIONS],
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.3",
    scope: "both",
    description: "Strict-mode media deny list (deid): file extensions (case-insensitive) whose path-argument tool calls are denied inside agy. Defaults to the built-in list; a set value replaces it; an empty list disables media deny. Only read in acp_deid_mode=strict; baked into the shim env at provisioning.",
  },
  {
    key: "acp_deid_strict_deny_tools",
    schema: acpDeidStrictDenyToolsSchema,
    defaultValue: [],
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.3",
    scope: "both",
    description: "Strict-mode force-deny list (deid): agy built-in or MCP tool names always denied in strict mode, added on top of the built-in exfil rules. Built-in rules cannot be disabled. Baked into the shim env at provisioning.",
  },
  {
    key: "acp_tool_expose",
    schema: acpToolExposeSchema,
    defaultValue: false,
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.3",
    scope: "both",
    description: "Opt-in bridge of allowlisted OpenCode-owned tools and capabilities as MCP tools for agy. Default off; empty allowlist exposes nothing. Entries support exact names, <namespace>:* wildcards, and presets (preset:coding, preset:gui, preset:v1); a non-overridable built-in denylist always blocks core built-in and loop tools. Calls are permission-gated through the existing gateway. Auxiliary sessions never see bridged tools.",
  },
  {
    key: "acp_tool_expose_allowlist",
    schema: acpToolExposeAllowlistSchema,
    defaultValue: [],
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.3",
    scope: "both",
    description: "Allowlist of OpenCode-owned tool and capability entries bridged as MCP tools for agy when acp_tool_expose is on. Supports exact tool ids/names, <namespace>:* wildcards, and presets (preset:coding, preset:gui, preset:v1). A non-overridable built-in denylist always blocks core built-in and loop tools (read, write, edit, patch, grep, glob, question, todowrite, execute, file_diff, cancel). Empty allowlist exposes nothing; uninstalled entries are ignored silently. Calls are permission-gated through the existing gateway. Auxiliary sessions never see bridged tools.",
  },
  {
    key: "acp_native_subagent_guard",
    schema: acpNativeSubagentGuardSchema,
    defaultValue: true,
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.4",
    scope: "both",
    description: "Deny agy native invoke_subagent through the policy-enforcer PreToolUse hook while Mode A is active (acp_tool_expose on and OpenCode subagent bridged). Default true; set false to disable the guard. Mode B is always pass-through.",
  },
  {
    key: "acp_native_subagent_allowlist",
    schema: acpNativeSubagentAllowlistSchema,
    defaultValue: [],
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.4",
    scope: "both",
    description: "OpenCode session IDs permitted to call agy native invoke_subagent in Mode A despite acp_native_subagent_guard. The exemption applies only to the conversation mapped to the listed OpenCode session and is never inherited by bridged child or shadow conversations.",
  },
  {
    key: "acp_native_shell_guard",
    schema: acpNativeShellGuardSchema,
    defaultValue: true,
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.4",
    scope: "both",
    description: "Deny agy native run_command through the policy-enforcer PreToolUse hook while Mode A shell bridge is active (acp_tool_expose on and shell bridged). Default true; set false to disable the guard.",
  },
  {
    key: "acp_native_shell_allowlist",
    schema: acpNativeShellAllowlistSchema,
    defaultValue: [],
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.4",
    scope: "both",
    description: "OpenCode session IDs permitted to call agy native run_command despite acp_native_shell_guard. The exemption applies only to the conversation mapped to the listed OpenCode session and is never inherited by bridged child or shadow conversations.",
  },
  {
    key: "acp_subagent_shadow_sessions",
    schema: acpSubagentShadowSessionsSchema,
    defaultValue: true,
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.4",
    scope: "both",
    description: "Mirror agy invoke_subagent tool calls into read-only shadow OpenCode child sessions (metadata source subagent) and correlate the child conversation id and final report through the provisioned subagent-reporter hook bundle. Set false to disable shadow sessions and reporter provisioning.",
  },
  {
    key: "acp_revert_checkpoints",
    schema: acpRevertCheckpointsSchema,
    defaultValue: 5,
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.4",
    scope: "both",
    description: "Maximum frozen user-turn agy session checkpoints retained per primary session via proactive session/fork so reverts keep full context occupancy without replayFresh. Set 0 to disable proactive checkpointing and rely on replayFresh only.",
  },
  {
    key: "acp_revert_max_forks_per_process",
    schema: acpRevertMaxForksPerProcessSchema,
    defaultValue: 24,
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.4",
    scope: "both",
    description: "Recycle the idle primary agy acp child once this many proactive session/fork calls have been issued on that process, bounding agy 1.6.4 SQLite FD and RSS retention across forks.",
  },
  {
    key: "acp_revert_prune_on_recycle",
    schema: acpRevertPruneOnRecycleSchema,
    defaultValue: false,
    channel: "acp-config",
    applies: "turn",
    status: "verified",
    since: "1.6.4",
    scope: "both",
    description: "Opt-in cleanup: after closing or recycling the idle primary agy child, unlink conversation .db/-wal/-shm files for expired or abandoned revert checkpoints. Fail-open; disabled by default to stay strictly inside ACP RPC boundaries.",
  },
  {
    key: "acp_footer_show_profile",
    schema: acpFooterShowProfileSchema,
    defaultValue: true,
    channel: "dashboard",
    applies: "dashboard",
    status: "verified",
    since: "1.6.4",
    scope: "both",
    description: "Show the active or pending profile id in the OpenCode footer badge. Applies live without restarting agy.",
  },
  {
    key: "acp_footer_show_email",
    schema: acpFooterShowEmailSchema,
    defaultValue: true,
    channel: "dashboard",
    applies: "dashboard",
    status: "verified",
    since: "1.6.4",
    scope: "both",
    description: "Show the signed-in account email in the OpenCode footer badge when terminal width is at least 96 columns. Applies live without restarting agy.",
  },
  {
    key: "acp_footer_show_quota",
    schema: acpFooterShowQuotaSchema,
    defaultValue: true,
    channel: "dashboard",
    applies: "dashboard",
    status: "verified",
    since: "1.6.4",
    scope: "both",
    description: "Show active-model-group quota remaining percentages (5h and 1w) in the OpenCode footer when terminal width is at least 72 columns. Applies live without restarting agy.",
  },
  {
    key: "debug",
    schema: debugSchema,
    defaultValue: false,
    channel: "dashboard",
    applies: "dashboard",
    status: "verified",
    since: "1.6.0",
    scope: "both",
    description: "Enable debug logging to plugin-owned state. No secrets are logged.",
  },
] as const;

// ---------------------------------------------------------------------------
// Derived defaults and lookup
// ---------------------------------------------------------------------------

export const DEFAULT_CONFIG: AntigravityConfig = Object.fromEntries(
  SETTINGS.flatMap((def) =>
    def.defaultValue === undefined ? [] : [[def.key, def.defaultValue]],
  ),
) as unknown as AntigravityConfig;

export function settingDefinition(key: string): SettingDefinition | undefined {
  return SETTINGS.find((def) => def.key === (key as SettingKey));
}
