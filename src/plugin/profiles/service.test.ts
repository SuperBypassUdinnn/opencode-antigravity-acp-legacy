// Purpose: Unit tests for src/plugin/profiles/service.ts covering ProfileService list/create/setDefault/resolveForSession/bindSession/deleteProfile with locked config writes.
// Data & Logic Flow: vitest suites build a fixture with loadConfigState/writeUserConfig stubs and assert profile lifecycle behavior, id validation, max_profiles limits, stale binding removal, and home ownership.
// Key Components: ProfileService, ProfileServiceDeps, ProfileInfo, createFixture

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfigState } from "../config/loader";
import { writeUserConfig } from "../config/writer";
import { DEFAULT_CONFIG, type AntigravityConfig } from "../config/schema";
import type { PluginPaths } from "../paths";
import { createSessionProfileStore } from "./store";
import { createProfileHealthStore, type BenchRecord } from "./health";
import { builtinProfileHome, ensureBuiltinProfileHome } from "./home";
import { isDefaultHomeProfile, ProfileService, type ProfileServiceDeps } from "./service";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots) {
    rmSync(root, { recursive: true, force: true });
  }
  roots.length = 0;
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ag-service-test-"));
  roots.push(root);
  return root;
}

interface Fixture {
  root: string;
  paths: PluginPaths;
  env: NodeJS.ProcessEnv;
  realHome: string;
  sessionBindings: ReturnType<typeof createSessionProfileStore>;
  diagnostics: string[];
  activity: { hasLiveRuntime: ReturnType<typeof vi.fn>; hasLiveTurn: ReturnType<typeof vi.fn> };
  writeConfig: (config: AntigravityConfig) => void;
  newService: (
    overrides?: Partial<
      Pick<
        ProfileServiceDeps,
        | "parentSessionID"
        | "healthStore"
        | "disposeProfileStack"
        | "activity"
        | "writeUserConfig"
        | "updateOwnerMarker"
        | "managedGeminiRoot"
        | "migrationRename"
      >
    >,
  ) => ProfileService;
}

function createFixture(): Fixture {
  const root = makeRoot();
  const realHome = join(root, "home");
  const configDir = join(root, "config");
  const stateDir = join(root, "state");
  mkdirSync(realHome, { recursive: true });
  // OPENCODE_CONFIG_DIR makes the loader's user config path match the path the
  // service writes through writeUserConfig.
  const env = { HOME: realHome, OPENCODE_CONFIG_DIR: configDir } as NodeJS.ProcessEnv;

  const paths: PluginPaths = {
    configDir,
    stateDir,
    backupsDir: join(stateDir, "legacy-backups"),
    profilesDir: join(stateDir, "profiles"),
    sharedConversationsDir: join(stateDir, "shared", "conversations"),
    userConfigPath: join(configDir, "antigravity.json"),
  };

  let stored: AntigravityConfig = { ...DEFAULT_CONFIG };
  const configPath = join(configDir, "antigravity.json");
  const writeConfig = (config: AntigravityConfig): void => {
    stored = config;
    mkdirSync(configDir, { recursive: true });
    writeFileSync(configPath, JSON.stringify(config), "utf-8");
  };

  const storage: Map<string, unknown> = new Map();
  const sessionBindings = createSessionProfileStore({
    get: async (key: string) => storage.get(key),
    set: async (key: string, value: unknown) => {
      storage.set(key, value);
    },
    remove: async (key: string) => {
      storage.delete(key);
    },
  });

  const diagnostics: string[] = [];
  const activity = {
    hasLiveRuntime: vi.fn(() => false),
    hasLiveTurn: vi.fn(() => false),
  };

  const newService = (
    overrides?: Partial<
      Pick<
        ProfileServiceDeps,
        | "parentSessionID"
        | "healthStore"
        | "disposeProfileStack"
        | "activity"
        | "writeUserConfig"
        | "updateOwnerMarker"
        | "managedGeminiRoot"
        | "migrationRename"
      >
    >,
  ): ProfileService =>
    new ProfileService({
      paths,
      realHome,
      loadState: (directory: string) => loadConfigState(directory, env),
      writeUserConfig: (input) =>
        writeUserConfig({
          ...input,
          directory: configDir,
          env,
          updates: input.updates,
        }),
      sessionBindings,
      managedGeminiRoot: () => join(stateDir, "legacy-managed-gemini"),
      activity,
      onDiagnostic: (message: string) => {
        diagnostics.push(message);
      },
      ...overrides,
    } as ProfileServiceDeps);

  return { root, paths, env, realHome, sessionBindings, diagnostics, activity, writeConfig, newService };
}

function readConfigFile(path: string): AntigravityConfig {
  return JSON.parse(readFileSync(path, "utf-8")) as AntigravityConfig;
}

describe("ProfileService.list", () => {
  it("lists only the builtin system profile with its derived home when no named profiles exist", async () => {
    const f = createFixture();
    const service = f.newService();

    const infos = await service.list();

    expect(infos).toEqual([
      {
        id: "system",
        home: builtinProfileHome(f.paths),
        builtin: true,
        ownership: "builtin",
        currentDefault: true,
      },
    ]);
    expect(statSync(builtinProfileHome(f.paths)).mode & 0o777).toBe(0o700);
    const marker = JSON.parse(
      readFileSync(join(builtinProfileHome(f.paths), ".opencode-antigravity-acp-owner.json"), "utf8"),
    );
    expect(marker).toEqual({ version: 2, storageId: "builtin", profileId: "system" });
  });

  it("lists named profiles with ownership and current default flags", async () => {
    const f = createFixture();
    const alphaHome = join(f.paths.profilesDir, "alpha", "home");
    const betaHome = join(f.paths.profilesDir, "beta", "home");
    mkdirSync(alphaHome, { recursive: true });
    mkdirSync(betaHome, { recursive: true });
    writeFileSync(
      join(alphaHome, ".opencode-antigravity-acp-owner.json"),
      JSON.stringify({ version: 1, profileId: "alpha" }),
      "utf8",
    );

    f.writeConfig({
      ...DEFAULT_CONFIG,
      default_profile: "default",
      profiles: {
        alpha: { home: alphaHome },
        beta: { home: betaHome },
      },
    });

    const service = f.newService();
    const infos = await service.list();

    expect(infos).toEqual([
      { id: "system", home: builtinProfileHome(f.paths), builtin: true, ownership: "builtin", currentDefault: true },
      { id: "alpha", home: alphaHome, builtin: false, ownership: "plugin", currentDefault: false },
      { id: "beta", home: betaHome, builtin: false, ownership: "user", currentDefault: false },
    ]);
  });

  it.each([
    { label: "inherit", overrides: { acp_mcp_scope: "inherit" as const, acp_gemini_dir: "" } },
    { label: "isolated", overrides: { acp_mcp_scope: "isolated" as const, acp_gemini_dir: "" } },
    { label: "custom", overrides: { acp_mcp_scope: "custom" as const, acp_gemini_dir: "" } },
    { label: "explicit gemini dir", overrides: { acp_mcp_scope: "managed" as const, acp_gemini_dir: "/tmp/custom-gemini" } },
  ])("falls back to realHome with legacyMode for escape hatch: $label", async ({ overrides }) => {
    const f = createFixture();
    f.writeConfig({ ...DEFAULT_CONFIG, ...overrides });
    const service = f.newService();

    const infos = await service.list();
    expect(infos).toEqual([
      {
        id: "system",
        home: f.realHome,
        builtin: true,
        ownership: "builtin",
        legacyMode: true,
        currentDefault: true,
      },
    ]);
  });
});

describe("isDefaultHomeProfile", () => {
  it("returns true only for legacy built-in profiles", () => {
    expect(isDefaultHomeProfile({ builtin: true, legacyMode: true })).toBe(true);
    expect(isDefaultHomeProfile({ builtin: true, legacyMode: false })).toBe(false);
    expect(isDefaultHomeProfile({ builtin: true })).toBe(false);
    expect(isDefaultHomeProfile({ builtin: false, legacyMode: true })).toBe(false);
    expect(isDefaultHomeProfile({ builtin: false })).toBe(false);
  });
});

describe("ProfileService legacy managed root migration", () => {
  it("migrates legacy managed root once and emits a re-login diagnostic", async () => {
    const f = createFixture();
    const legacyRoot = join(f.root, "legacy-managed");
    mkdirSync(legacyRoot, { recursive: true });
    writeFileSync(join(legacyRoot, "data.txt"), "kept", "utf8");
    const service = f.newService({ managedGeminiRoot: () => legacyRoot });

    const first = await service.list();
    const second = await service.list();

    expect(first[0]?.home).toBe(builtinProfileHome(f.paths));
    expect(first[0]?.legacyMode).toBeUndefined();
    expect(second[0]?.home).toBe(builtinProfileHome(f.paths));
    expect(existsSync(legacyRoot)).toBe(false);
    expect(readFileSync(join(builtinProfileHome(f.paths), ".gemini", "data.txt"), "utf8")).toBe("kept");
    expect(f.diagnostics.some((m) => m.includes("Profiles -> Login"))).toBe(true);
  });

  it("caches fallback-legacy and resolves built-in to realHome with legacyMode when rename fails", async () => {
    const f = createFixture();
    const legacyRoot = join(f.root, "legacy-managed");
    mkdirSync(legacyRoot, { recursive: true });
    const rename = vi.fn(() => {
      const err = new Error("cross-device link") as NodeJS.ErrnoException;
      err.code = "EXDEV";
      throw err;
    });
    const service = f.newService({
      managedGeminiRoot: () => legacyRoot,
      migrationRename: rename,
    });

    const first = await service.list();
    const second = await service.resolveForSession("ses-1");

    expect(rename).toHaveBeenCalledTimes(1);
    expect(first[0]).toMatchObject({ home: f.realHome, legacyMode: true });
    expect(second).toMatchObject({ home: f.realHome, legacyMode: true });
    expect(f.diagnostics.some((m) => m.includes("legacy mode"))).toBe(true);
  });
});

describe("ProfileService.create", () => {
  it("creates a managed plugin-owned home under a UUID storage dir with a v2 owner marker", async () => {
    const f = createFixture();
    const service = f.newService();

    const info = await service.create({ id: "alpha" });

    const storageId = basename(dirname(info.home));
    expect(storageId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(storageId).not.toBe("alpha");
    expect(info.home).toBe(join(f.paths.profilesDir, storageId, "home"));

    expect(info).toMatchObject({
      id: "alpha",
      builtin: false,
      ownership: "plugin",
      currentDefault: false,
    });
    expect(existsSync(info.home)).toBe(true);
    expect((statSync(info.home).mode & 0o777)).toBe(0o700);

    const marker = JSON.parse(readFileSync(join(info.home, ".opencode-antigravity-acp-owner.json"), "utf8"));
    expect(marker.version).toBe(2);
    expect(marker.storageId).toBe(storageId);
    expect(marker.profileId).toBe("alpha");
    expect((statSync(join(info.home, ".opencode-antigravity-acp-owner.json")).mode & 0o777)).toBe(0o600);

    const config = readConfigFile(f.paths.userConfigPath);
    expect(config.config_version).toBe(2);
    expect(config.profiles).toEqual({ alpha: { home: info.home } });
    expect(config.default_profile).toBe("system");
    expect(config.builtin_profile_name).toBe("system");
  });

  it("accepts a pre-existing custom absolute directory as user-owned without a marker", async () => {
    const f = createFixture();
    const customHome = join(f.root, "custom-home");
    mkdirSync(customHome, { recursive: true });
    const service = f.newService();

    const info = await service.create({ id: "alpha", home: customHome });

    expect(info).toEqual({
      id: "alpha",
      home: customHome,
      builtin: false,
      ownership: "user",
      currentDefault: false,
    });
    expect(existsSync(join(customHome, ".opencode-antigravity-acp-owner.json"))).toBe(false);
    expect(readConfigFile(f.paths.userConfigPath).profiles).toEqual({ alpha: { home: customHome } });
  });

  it.each([
    "default",
    "BadId",
    "has space",
    "has/slash",
    "a".repeat(33),
  ])("rejects a reserved or invalid id: %s", async (id) => {
    const f = createFixture();
    const service = f.newService();

    await expect(service.create({ id })).rejects.toThrow();
    // Validation fails before any config write, so no config file exists yet.
    expect(existsSync(f.paths.userConfigPath)).toBe(false);
  });

  it("accepts an id starting with a digit, per the profile id regex", async () => {
    const f = createFixture();
    const service = f.newService();

    const info = await service.create({ id: "123start" });
    expect(info.id).toBe("123start");
    expect(readConfigFile(f.paths.userConfigPath).profiles).toEqual({
      "123start": { home: info.home },
    });
  });

  it("rejects a duplicate id", async () => {
    const f = createFixture();
    const service = f.newService();

    await service.create({ id: "alpha" });
    await expect(service.create({ id: "alpha" })).rejects.toThrow(/already exists/);
  });

  it("counts named profiles only against max_profiles", async () => {
    const f = createFixture();
    const service = f.newService();

    for (const id of ["alpha", "beta", "gamma", "delta", "epsilon"]) {
      await service.create({ id });
    }
    await expect(service.create({ id: "zeta" })).rejects.toThrow(/limit|maximum/i);
  });

  it("respects a lower max_profiles from config", async () => {
    const f = createFixture();
    f.writeConfig({ ...DEFAULT_CONFIG, max_profiles: 2 });
    const service = f.newService();

    await service.create({ id: "alpha" });
    await service.create({ id: "beta" });
    await expect(service.create({ id: "gamma" })).rejects.toThrow(/limit|maximum/i);
  });
});

describe("ProfileService.setDefault", () => {
  it("rejects a missing id", async () => {
    const f = createFixture();
    const service = f.newService();

    await expect(service.setDefault("nope")).rejects.toThrow(/not found/);
    await expect(service.setDefault("default")).resolves.toBeUndefined();
  });

  it("persists default_profile and flips the currentDefault flag", async () => {
    const f = createFixture();
    const service = f.newService();
    await service.create({ id: "alpha" });

    await service.setDefault("alpha");

    const infos = await service.list();
    expect(infos.find((info) => info.id === "alpha")?.currentDefault).toBe(true);
    expect(infos.find((info) => info.id === "system")?.currentDefault).toBe(false);
    expect(readConfigFile(f.paths.userConfigPath).default_profile).toBe("alpha");
  });

  it("setDefault to legacy default aliases to the built-in system profile", async () => {
    const f = createFixture();
    const service = f.newService();
    await service.create({ id: "alpha" });
    await service.setDefault("alpha");

    await service.setDefault("default");

    const infos = await service.list();
    expect(infos.find((info) => info.id === "system")?.currentDefault).toBe(true);
    expect(infos.find((info) => info.id === "alpha")?.currentDefault).toBe(false);
    expect(readConfigFile(f.paths.userConfigPath).default_profile).toBe("default");
  });
});

describe("ProfileService.resolveForSession", () => {
  it("binds the current default to a new session", async () => {
    const f = createFixture();
    const service = f.newService();

    const info = await service.resolveForSession("session-1");

    expect(info).toEqual({
      id: "system",
      home: builtinProfileHome(f.paths),
      builtin: true,
      ownership: "builtin",
      currentDefault: true,
    });
    expect(await f.sessionBindings.bindings()).toEqual({ "session-1": "system" });
  });

  it("keeps an existing binding after the default changes", async () => {
    const f = createFixture();
    const service = f.newService();
    await service.create({ id: "alpha" });
    await service.setDefault("alpha");

    const first = await service.resolveForSession("session-1");
    expect(first.id).toBe("alpha");

    await service.setDefault("default");
    const second = await service.resolveForSession("session-1");
    expect(second.id).toBe("alpha");
    expect(await f.sessionBindings.bindings()).toEqual({ "session-1": "alpha" });

    const third = await service.resolveForSession("session-2");
    expect(third.id).toBe("system");
    expect(await f.sessionBindings.bindings()).toEqual({ "session-1": "alpha", "session-2": "system" });
  });

  it("removes a stale binding, binds the current default, and calls onDiagnostic", async () => {
    const f = createFixture();
    const service = f.newService();
    await service.create({ id: "alpha" });
    await service.bindSession("session-1", "alpha");
    expect(await f.sessionBindings.bindings()).toEqual({ "session-1": "alpha" });

    f.writeConfig({ ...DEFAULT_CONFIG, default_profile: "default" });

    const info = await service.resolveForSession("session-1");
    expect(info.id).toBe("system");
    expect(info.home).toBe(builtinProfileHome(f.paths));
    expect(await f.sessionBindings.bindings()).toEqual({ "session-1": "system" });
    expect(f.diagnostics).toHaveLength(1);
    expect(f.diagnostics[0]).toContain("session-1");
    expect(f.diagnostics[0]).toContain("alpha");
  });

  it("legacy default session binding resolves to the built-in system profile", async () => {
    const f = createFixture();
    const service = f.newService();
    await service.bindSession("session-1", "default");

    const info = await service.resolveForSession("session-1");
    expect(info.id).toBe("system");
    expect(info.builtin).toBe(true);
    expect(await f.sessionBindings.bindings()).toEqual({ "session-1": "default" });
  });

  it("inherits parent named profile for direct child and persists binding", async () => {
    const f = createFixture();
    const parents = new Map<string, string>([["child", "parent"]]);
    const service = f.newService({
      parentSessionID: async (sessionID) => parents.get(sessionID),
    });
    await service.create({ id: "alpha" });
    await service.bindSession("parent", "alpha");

    const info = await service.resolveForSession("child");

    expect(info.id).toBe("alpha");
    expect(await f.sessionBindings.bindings()).toEqual({ parent: "alpha", child: "alpha" });
  });

  it("inherits grandparent profile when intermediate parent is unbound", async () => {
    const f = createFixture();
    const parents = new Map<string, string>([
      ["grandchild", "parent"],
      ["parent", "grandparent"],
    ]);
    const service = f.newService({
      parentSessionID: async (sessionID) => parents.get(sessionID),
    });
    await service.create({ id: "alpha" });
    await service.bindSession("grandparent", "alpha");

    const info = await service.resolveForSession("grandchild");

    expect(info.id).toBe("alpha");
    expect(await f.sessionBindings.bindings()).toEqual({
      grandparent: "alpha",
      grandchild: "alpha",
    });
  });

  it("terminates safely on parent cycle and falls back to default_profile", async () => {
    const f = createFixture();
    const parents = new Map<string, string>([
      ["a", "b"],
      ["b", "a"],
    ]);
    const service = f.newService({
      parentSessionID: async (sessionID) => parents.get(sessionID),
    });

    const info = await service.resolveForSession("a");

    expect(info.id).toBe("system");
    expect(await f.sessionBindings.bindings()).toEqual({ a: "system" });
  });

  it("terminates cleanly when ancestor depth exceeds 8 and inherits at depth 8", async () => {
    const f = createFixture();
    const parents = new Map<string, string>();
    for (let i = 0; i < 9; i += 1) {
      parents.set(`s${i}`, `s${i + 1}`);
    }
    const service = f.newService({
      parentSessionID: async (sessionID) => parents.get(sessionID),
    });
    await service.create({ id: "alpha" });
    await service.bindSession("s9", "alpha");

    // s0 -> ... -> s9 is 9 hops (> 8): falls back to default_profile.
    const tooDeep = await service.resolveForSession("s0");
    expect(tooDeep.id).toBe("system");
    expect(await f.sessionBindings.get("s0")).toBe("system");

    // s1 -> ... -> s9 is 8 hops (== 8): inherits alpha.
    const atLimit = await service.resolveForSession("s1");
    expect(atLimit.id).toBe("alpha");
    expect(await f.sessionBindings.get("s1")).toBe("alpha");
  });

  it("falls back to default_profile when nearest bound ancestor profile was deleted", async () => {
    const f = createFixture();
    const parents = new Map<string, string>([
      ["child", "parent"],
      ["parent", "grandparent"],
    ]);
    const service = f.newService({
      parentSessionID: async (sessionID) => parents.get(sessionID),
    });
    await service.create({ id: "alpha" });
    await service.create({ id: "beta" });
    await service.bindSession("parent", "alpha");
    await service.bindSession("grandparent", "beta");

    // Remove alpha from config so parent's binding is stale/deleted.
    const betaHome = (await service.list()).find((p) => p.id === "beta")!.home;
    f.writeConfig({ ...DEFAULT_CONFIG, default_profile: "default", profiles: { beta: { home: betaHome } } });

    const info = await service.resolveForSession("child");

    expect(info.id).toBe("system");
    expect(await f.sessionBindings.get("child")).toBe("system");
  });

  it("fails open to default_profile when parentSessionID throws", async () => {
    const f = createFixture();
    const service = f.newService({
      parentSessionID: async () => {
        throw new Error("session store unavailable");
      },
    });

    const info = await service.resolveForSession("child");

    expect(info.id).toBe("system");
    expect(await f.sessionBindings.get("child")).toBe("system");
  });
});

describe("ProfileService.bindSession", () => {
  it("binds a session and returns the previous binding", async () => {
    const f = createFixture();
    const service = f.newService();
    await service.create({ id: "alpha" });

    const first = await service.bindSession("session-1", "alpha");
    expect(first).toEqual({});
    const second = await service.bindSession("session-1", "default");
    expect(second).toEqual({ previous: "alpha" });
    expect(await f.sessionBindings.bindings()).toEqual({ "session-1": "default" });
  });

  it("rejects a missing profile", async () => {
    const f = createFixture();
    const service = f.newService();

    await expect(service.bindSession("session-1", "nope")).rejects.toThrow(/not found/);
  });
});

describe("ProfileService.deleteProfile", () => {
  it("rejects the builtin system profile", async () => {
    const f = createFixture();
    const service = f.newService();

    await expect(service.deleteProfile("system", { deleteHome: true })).rejects.toThrow(
      /cannot be deleted/i,
    );
    await expect(service.deleteProfile("default", { deleteHome: true })).rejects.toThrow(
      /cannot be deleted/i,
    );
  });

  it("rejects the current default_profile", async () => {
    const f = createFixture();
    const service = f.newService();
    await service.create({ id: "alpha" });
    await service.setDefault("alpha");

    await expect(service.deleteProfile("alpha", { deleteHome: true })).rejects.toThrow(
      /default_profile/i,
    );
  });

  it("rejects a profile with a live runtime or a live turn", async () => {
    const f = createFixture();
    const service = f.newService();
    await service.create({ id: "alpha" });

    f.activity.hasLiveRuntime.mockReturnValueOnce(true);
    await expect(service.deleteProfile("alpha", { deleteHome: true })).rejects.toThrow(/live/i);

    f.activity.hasLiveTurn.mockReturnValueOnce(true);
    await expect(service.deleteProfile("alpha", { deleteHome: true })).rejects.toThrow(/live/i);
  });

  it("deletes a named profile, clears dormant bindings only after deletion, and removes a plugin-owned home", async () => {
    const f = createFixture();
    const service = f.newService();
    const info = await service.create({ id: "alpha" });
    await service.bindSession("session-1", "alpha");
    await service.bindSession("session-2", "alpha");
    await service.bindSession("session-3", "default");

    const result = await service.deleteProfile("alpha", { deleteHome: true });

    expect(result).toEqual({
      deleted: true,
      clearedSessions: ["session-1", "session-2"],
      homeStatus: "removed",
    });
    expect(existsSync(info.home)).toBe(false);
    const config = readConfigFile(f.paths.userConfigPath);
    expect(config.profiles).toEqual({});
    expect(config.default_profile).toBe("system");
    // bindSession stores the raw profile id passed ("default" alias preserved).
    expect(await f.sessionBindings.bindings()).toEqual({ "session-3": "default" });
  });

  it("retains the home when deleteHome is false", async () => {
    const f = createFixture();
    const service = f.newService();
    const info = await service.create({ id: "alpha" });

    const result = await service.deleteProfile("alpha", { deleteHome: false });

    expect(result.homeStatus).toBe("retained");
    expect(existsSync(info.home)).toBe(true);
  });

  it("reports a user-owned home as not-owned and retains it", async () => {
    const f = createFixture();
    const service = f.newService();
    const customHome = join(f.root, "custom-home");
    mkdirSync(customHome, { recursive: true });
    const info = await service.create({ id: "alpha", home: customHome });
    expect(info.ownership).toBe("user");

    const result = await service.deleteProfile("alpha", { deleteHome: true });

    expect(result.homeStatus).toBe("not-owned");
    expect(existsSync(customHome)).toBe(true);
  });

  it("only changes default_profile through an explicit setDefault", async () => {
    const f = createFixture();
    const service = f.newService();
    await service.create({ id: "alpha" });

    await service.deleteProfile("alpha", { deleteHome: true });
    expect(readConfigFile(f.paths.userConfigPath).default_profile).toBe("system");
  });
});

function makeRenameFixture(): {
  f: ReturnType<typeof createFixture>;
  service: ProfileService;
  healthStore: ReturnType<typeof createProfileHealthStore>;
  storage: Map<string, unknown>;
  disposedStacks: string[];
  activity: { hasLiveRuntime: ReturnType<typeof vi.fn>; hasLiveTurn: ReturnType<typeof vi.fn> };
} {
  const f = createFixture();
  const storage: Map<string, unknown> = new Map();
  const healthStore = createProfileHealthStore({
    get: async (key: string) => storage.get(key),
    set: async (key: string, value: unknown) => {
      storage.set(key, value);
    },
    remove: async (key: string) => {
      storage.delete(key);
    },
  });
  const disposedStacks: string[] = [];
  const activity = {
    hasLiveRuntime: vi.fn(() => false),
    hasLiveTurn: vi.fn(() => false),
  };
  const service = f.newService({
    healthStore,
    disposeProfileStack: async (profileID: string) => {
      disposedStacks.push(profileID);
    },
    activity,
  });
  return { f, service, healthStore, storage, disposedStacks, activity };
}

const benchRecord = (overrides: Partial<BenchRecord> = {}): BenchRecord => ({
  kind: "tos_disabled",
  message: "account disabled",
  appealUrl: "https://antigravity.google.com/appeal",
  recordedAt: new Date().toISOString(),
  ...overrides,
});

describe("ProfileService.renameProfile", () => {
  it("renames a named profile, moving the config key without moving home", async () => {
    const { f, service, disposedStacks } = makeRenameFixture();
    const alphaHome = join(f.paths.profilesDir, "alpha-storage", "home");
    mkdirSync(alphaHome, { recursive: true });
    writeFileSync(join(alphaHome, ".opencode-antigravity-acp-owner.json"), JSON.stringify({ version: 2, storageId: "alpha-storage", profileId: "pro-old" }), "utf8");

    f.writeConfig({
      ...DEFAULT_CONFIG,
      default_profile: "system",
      profiles: { "pro-old": { home: alphaHome } },
    });

    await service.bindSession("ses-1", "pro-old");
    await service.bindSession("ses-2", "system");

    const result = await service.renameProfile({ fromID: "pro-old", toID: "pro" });

    expect(result.unchanged).toBe(false);
    expect(result.previousID).toBe("pro-old");
    expect(result.profile).toMatchObject({
      id: "pro",
      home: alphaHome,
      builtin: false,
      ownership: "plugin",
      currentDefault: false,
    });
    expect(result.updatedSessions).toEqual(["ses-1"]);

    const config = readConfigFile(f.paths.userConfigPath);
    expect(config.profiles).toEqual({ pro: { home: alphaHome } });
    expect(config.default_profile).toBe("system");
    // Home directory was not moved.
    expect(existsSync(alphaHome)).toBe(true);
    const marker = JSON.parse(readFileSync(join(alphaHome, ".opencode-antigravity-acp-owner.json"), "utf8"));
    expect(marker.profileId).toBe("pro");
    // Idle stack was not disposed (none live), no disposals recorded.
    expect(disposedStacks).toEqual([]);
    // Session binding migrated.
    expect(await f.sessionBindings.bindings()).toEqual({ "ses-1": "pro", "ses-2": "system" });
  });

  it("renames a named profile that is the default_profile, updating default_profile", async () => {
    const { f, service } = makeRenameFixture();
    const alphaHome = join(f.paths.profilesDir, "alpha-storage", "home");
    mkdirSync(alphaHome, { recursive: true });
    writeFileSync(join(alphaHome, ".opencode-antigravity-acp-owner.json"), JSON.stringify({ version: 1, profileId: "alpha" }), "utf8");

    f.writeConfig({
      ...DEFAULT_CONFIG,
      default_profile: "alpha",
      profiles: { alpha: { home: alphaHome } },
    });

    const result = await service.renameProfile({ fromID: "alpha", toID: "omega" });

    expect(result.unchanged).toBe(false);
    expect(result.profile).toMatchObject({
      id: "omega",
      home: alphaHome,
      builtin: false,
      ownership: "plugin",
      currentDefault: true,
    });
    expect(readConfigFile(f.paths.userConfigPath).default_profile).toBe("omega");
    expect(readConfigFile(f.paths.userConfigPath).profiles).toEqual({ omega: { home: alphaHome } });
  });

  it("renames the built-in system profile to work-local", async () => {
    const { f, service, storage, disposedStacks } = makeRenameFixture();
    f.writeConfig({ ...DEFAULT_CONFIG, default_profile: "system" });

    await service.bindSession("ses-1", "default");
    await healthStoreBench(storage, "system", benchRecord({ message: "system bench" }));

    const result = await service.renameProfile({ fromID: "system", toID: "work-local" });

    expect(result.unchanged).toBe(false);
    expect(result.previousID).toBe("system");
    expect(result.profile).toMatchObject({ id: "work-local", builtin: true, ownership: "builtin", currentDefault: true });
    expect(result.updatedSessions).toEqual(["ses-1"]);

    const config = readConfigFile(f.paths.userConfigPath);
    expect(config.builtin_profile_name).toBe("work-local");
    expect(config.default_profile).toBe("work-local");
    expect(config.profiles).toEqual({});

    // Session binding migrated from legacy "default" to work-local.
    expect(await f.sessionBindings.bindings()).toEqual({ "ses-1": "work-local" });
    // Health bench migrated from "system" to work-local.
    const store = createProfileHealthStore({
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => { storage.set(key, value); },
      remove: async (key: string) => { storage.delete(key); },
    });
    expect((await store.getBench("work-local"))?.message).toBe("system bench");
    expect(await store.getBench("system")).toBeUndefined();
    expect(await store.getBench("default")).toBeUndefined();
    expect(disposedStacks).toEqual([]);
  });

  it("renames the built-in via legacy default alias to work-local", async () => {
    const { f, service, storage, disposedStacks } = makeRenameFixture();
    f.writeConfig({ ...DEFAULT_CONFIG, default_profile: "default" });

    await service.bindSession("ses-1", "default");
    await healthStoreBench(storage, "default", benchRecord({ message: "legacy default bench" }));

    const result = await service.renameProfile({ fromID: "default", toID: "work-local" });

    expect(result.unchanged).toBe(false);
    expect(result.previousID).toBe("system");
    expect(result.profile).toMatchObject({ id: "work-local", builtin: true, ownership: "builtin", currentDefault: true });

    const config = readConfigFile(f.paths.userConfigPath);
    expect(config.builtin_profile_name).toBe("work-local");
    expect(config.default_profile).toBe("work-local");

    // Session binding migrated from legacy "default" to work-local.
    expect(await f.sessionBindings.bindings()).toEqual({ "ses-1": "work-local" });
    // Health bench migrated from legacy "default" to work-local and cleared.
    const store = createProfileHealthStore({
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => { storage.set(key, value); },
      remove: async (key: string) => { storage.delete(key); },
    });
    expect((await store.getBench("work-local"))?.message).toBe("legacy default bench");
    expect(await store.getBench("default")).toBeUndefined();
    expect(await store.getBench("system")).toBeUndefined();
    expect(disposedStacks).toEqual([]);
  });

  it("disposes the idle runtime stack before mutating config", async () => {
    const { f, service, disposedStacks, activity } = makeRenameFixture();
    const alphaHome = join(f.paths.profilesDir, "alpha-storage", "home");
    mkdirSync(alphaHome, { recursive: true });
    writeFileSync(join(alphaHome, ".opencode-antigravity-acp-owner.json"), JSON.stringify({ version: 2, storageId: "alpha-storage", profileId: "pro-old" }), "utf8");

    f.writeConfig({
      ...DEFAULT_CONFIG,
      default_profile: "system",
      profiles: { "pro-old": { home: alphaHome } },
    });

    // Simulate a live (but idle) runtime on pro-old.
    activity.hasLiveRuntime.mockReturnValueOnce(true);
    activity.hasLiveTurn.mockReturnValueOnce(false);

    const result = await service.renameProfile({ fromID: "pro-old", toID: "pro" });

    expect(result.unchanged).toBe(false);
    expect(disposedStacks).toEqual(["pro-old"]);
  });

  it("returns unchanged: true when fromID equals toID", async () => {
    const { f, service } = makeRenameFixture();
    const alphaHome = join(f.paths.profilesDir, "alpha-storage", "home");
    mkdirSync(alphaHome, { recursive: true });
    writeFileSync(join(alphaHome, ".opencode-antigravity-acp-owner.json"), JSON.stringify({ version: 2, storageId: "alpha-storage", profileId: "pro-old" }), "utf8");

    f.writeConfig({
      ...DEFAULT_CONFIG,
      default_profile: "system",
      profiles: { "pro-old": { home: alphaHome } },
    });

    const result = await service.renameProfile({ fromID: "pro-old", toID: "pro-old" });

    expect(result.unchanged).toBe(true);
    expect(result.previousID).toBe("pro-old");
    expect(result.profile).toMatchObject({ id: "pro-old", builtin: false });
    expect(result.updatedSessions).toEqual([]);
    expect(readConfigFile(f.paths.userConfigPath).profiles).toEqual({ "pro-old": { home: alphaHome } });
  });

  it.each([
    ["pro", "default"],
    ["pro", "system"],
  ])("rejects renaming to reserved id: toID=%s", async (fromID, toID) => {
    const { f, service } = makeRenameFixture();
    f.writeConfig({ ...DEFAULT_CONFIG, profiles: { [fromID]: { home: join(f.root, "h") } } });
    mkdirSync(join(f.root, "h"), { recursive: true });

    await expect(service.renameProfile({ fromID, toID })).rejects.toThrow();
    expect(readConfigFile(f.paths.userConfigPath).profiles).toEqual({ [fromID]: { home: join(f.root, "h") } });
  });

  it("rejects renaming to a duplicate target id", async () => {
    const { f, service } = makeRenameFixture();
    const alphaHome = join(f.paths.profilesDir, "alpha-storage", "home");
    const betaHome = join(f.paths.profilesDir, "beta-storage", "home");
    mkdirSync(alphaHome, { recursive: true });
    mkdirSync(betaHome, { recursive: true });
    writeFileSync(join(alphaHome, ".opencode-antigravity-acp-owner.json"), JSON.stringify({ version: 2, storageId: "alpha-storage", profileId: "pro-old" }), "utf8");
    writeFileSync(join(betaHome, ".opencode-antigravity-acp-owner.json"), JSON.stringify({ version: 2, storageId: "beta-storage", profileId: "pro" }), "utf8");

    f.writeConfig({
      ...DEFAULT_CONFIG,
      profiles: { "pro-old": { home: alphaHome }, pro: { home: betaHome } },
    });

    await expect(service.renameProfile({ fromID: "pro-old", toID: "pro" })).rejects.toThrow(/already exists/);
    expect(readConfigFile(f.paths.userConfigPath).profiles).toEqual({
      "pro-old": { home: alphaHome },
      pro: { home: betaHome },
    });
  });

  it("rejects an invalid regex toID", async () => {
    const { f, service } = makeRenameFixture();
    f.writeConfig({ ...DEFAULT_CONFIG, profiles: { "pro-old": { home: join(f.root, "h") } } });
    mkdirSync(join(f.root, "h"), { recursive: true });

    await expect(service.renameProfile({ fromID: "pro-old", toID: "Bad Id" })).rejects.toThrow(/invalid profile id/);
  });

  it("rejects an unknown fromID", async () => {
    const { f, service } = makeRenameFixture();
    f.writeConfig({ ...DEFAULT_CONFIG });

    await expect(service.renameProfile({ fromID: "nope", toID: "pro" })).rejects.toThrow(/not found/);
  });

  it("renaming via legacy default alias targets the built-in system profile", async () => {
    const { f, service } = makeRenameFixture();
    f.writeConfig({ ...DEFAULT_CONFIG, default_profile: "default" });

    const result = await service.renameProfile({ fromID: "default", toID: "work-local" });

    expect(result.unchanged).toBe(false);
    expect(result.previousID).toBe("system");
    expect(result.profile).toMatchObject({ id: "work-local", builtin: true, currentDefault: true });
    expect(readConfigFile(f.paths.userConfigPath).builtin_profile_name).toBe("work-local");
    expect(readConfigFile(f.paths.userConfigPath).default_profile).toBe("work-local");
  });

  it("rejects renaming while a live turn is in progress", async () => {
    const { f, service, activity } = makeRenameFixture();
    f.writeConfig({ ...DEFAULT_CONFIG, profiles: { alpha: { home: join(f.root, "h") } } });
    mkdirSync(join(f.root, "h"), { recursive: true });

    activity.hasLiveTurn.mockReturnValueOnce(true);

    await expect(service.renameProfile({ fromID: "alpha", toID: "omega" })).rejects.toThrow(
      /has an active turn; wait for the turn to finish before renaming/,
    );
  });

  it("rejects renaming the built-in while a legacy default live turn is in progress", async () => {
    const { f, service, activity } = makeRenameFixture();
    f.writeConfig({ ...DEFAULT_CONFIG });

    // hasLiveTurn("system") -> false, hasLiveTurn("default") -> true
    activity.hasLiveTurn.mockReturnValueOnce(false);
    activity.hasLiveTurn.mockReturnValueOnce(true);

    await expect(service.renameProfile({ fromID: "default", toID: "work-local" })).rejects.toThrow(
      /has an active turn; wait for the turn to finish before renaming/,
    );
  });

  it("disposes both built-in and legacy default idle stacks when renaming the built-in profile", async () => {
    const { f, service, disposedStacks, activity } = makeRenameFixture();
    f.writeConfig({ ...DEFAULT_CONFIG });

    activity.hasLiveRuntime.mockImplementation((id: string) => id === "system" || id === "default");

    const result = await service.renameProfile({ fromID: "system", toID: "work-local" });

    expect(result.unchanged).toBe(false);
    expect(disposedStacks).toEqual(["system", "default"]);
  });

  it("leaves config, bindings, and benches untouched when owner marker update fails before config write", async () => {
    const { f, healthStore, storage } = makeRenameFixture();
    const alphaHome = join(f.paths.profilesDir, "alpha-storage", "home");
    mkdirSync(alphaHome, { recursive: true });
    const markerPath = join(alphaHome, ".opencode-antigravity-acp-owner.json");
    writeFileSync(markerPath, JSON.stringify({ version: 2, storageId: "alpha-storage", profileId: "pro-old" }), "utf8");

    f.writeConfig({
      ...DEFAULT_CONFIG,
      default_profile: "pro-old",
      profiles: { "pro-old": { home: alphaHome } },
    });

    const writeUserConfigSpy = vi.fn(async () => {
      throw new Error("writeUserConfig should not be called");
    });
    const service = f.newService({
      healthStore,
      writeUserConfig: writeUserConfigSpy,
      updateOwnerMarker: () => {
        throw new Error("ERR_OWNER_MARKER_MISMATCH: simulated marker failure");
      },
    });

    await service.bindSession("ses-1", "pro-old");
    await healthStoreBench(storage, "pro-old", benchRecord({ message: "old bench" }));

    await expect(service.renameProfile({ fromID: "pro-old", toID: "pro" })).rejects.toThrow(
      /ERR_OWNER_MARKER_MISMATCH/,
    );

    expect(writeUserConfigSpy).not.toHaveBeenCalled();
    expect(readConfigFile(f.paths.userConfigPath).profiles).toEqual({ "pro-old": { home: alphaHome } });
    expect(readConfigFile(f.paths.userConfigPath).default_profile).toBe("pro-old");
    expect(JSON.parse(readFileSync(markerPath, "utf8")).profileId).toBe("pro-old");
    expect(await f.sessionBindings.bindings()).toEqual({ "ses-1": "pro-old" });
    expect((await healthStore.getBench("pro-old"))?.message).toBe("old bench");
    expect(await healthStore.getBench("pro")).toBeUndefined();
  });

  it("updates and rolls back the built-in v2 owner marker on rename and config write failure", async () => {
    const f = createFixture();
    const prepared = ensureBuiltinProfileHome({ paths: f.paths, profileID: "system" });
    const markerPath = join(prepared.home, ".opencode-antigravity-acp-owner.json");
    f.writeConfig({ ...DEFAULT_CONFIG, default_profile: "system" });

    const okService = f.newService();
    await okService.renameProfile({ fromID: "system", toID: "work-local" });
    expect(JSON.parse(readFileSync(markerPath, "utf8"))).toEqual({
      version: 2,
      storageId: "builtin",
      profileId: "work-local",
    });

    const failingService = f.newService({
      writeUserConfig: async () => {
        throw new Error("simulated builtin config write failure");
      },
    });
    await expect(failingService.renameProfile({ fromID: "work-local", toID: "office" })).rejects.toThrow(
      /simulated builtin config write failure/,
    );
    expect(JSON.parse(readFileSync(markerPath, "utf8"))).toEqual({
      version: 2,
      storageId: "builtin",
      profileId: "work-local",
    });
  });

  it("rolls back the owner marker if writeUserConfig fails during named profile rename", async () => {
    const { f, healthStore, storage } = makeRenameFixture();
    const alphaHome = join(f.paths.profilesDir, "alpha-storage", "home");
    mkdirSync(alphaHome, { recursive: true });
    const markerPath = join(alphaHome, ".opencode-antigravity-acp-owner.json");
    writeFileSync(markerPath, JSON.stringify({ version: 2, storageId: "alpha-storage", profileId: "pro-old" }), "utf8");

    f.writeConfig({
      ...DEFAULT_CONFIG,
      default_profile: "pro-old",
      profiles: { "pro-old": { home: alphaHome } },
    });

    const service = f.newService({
      healthStore,
      writeUserConfig: async () => {
        throw new Error("simulated config write failure");
      },
    });

    await service.bindSession("ses-1", "pro-old");
    await healthStoreBench(storage, "pro-old", benchRecord({ message: "old bench" }));

    await expect(service.renameProfile({ fromID: "pro-old", toID: "pro" })).rejects.toThrow(
      /simulated config write failure/,
    );

    expect(readConfigFile(f.paths.userConfigPath).profiles).toEqual({ "pro-old": { home: alphaHome } });
    expect(readConfigFile(f.paths.userConfigPath).default_profile).toBe("pro-old");
    expect(JSON.parse(readFileSync(markerPath, "utf8")).profileId).toBe("pro-old");
    expect(await f.sessionBindings.bindings()).toEqual({ "ses-1": "pro-old" });
    expect((await healthStore.getBench("pro-old"))?.message).toBe("old bench");
    expect(await healthStore.getBench("pro")).toBeUndefined();
  });
});

async function healthStoreBench(storage: Map<string, unknown>, profileID: string, record: BenchRecord): Promise<void> {
  const store = createProfileHealthStore({
    get: async (key: string) => storage.get(key),
    set: async (key: string, value: unknown) => { storage.set(key, value); },
    remove: async (key: string) => { storage.delete(key); },
  });
  await store.bench(profileID, record);
}
