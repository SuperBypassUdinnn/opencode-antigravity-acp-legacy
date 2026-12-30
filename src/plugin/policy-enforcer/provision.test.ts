// Purpose: Unit tests for policy-enforcer hook provisioning: bundle layout, baked state-path hook command, idempotence, and missing hook entry error.
// Data & Logic Flow: temp gemini roots assert plugin.json/hooks.json content and directory/file modes; repeated provisioning must be byte-identical.
// Key Components: provisionPolicyEnforcer, resolvePolicyEnforcerJsPath, policyEnforcerPaths.

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { provisionPolicyEnforcer, resolvePolicyEnforcerJsPath } from "./provision"
import { policyEnforcerPaths } from "./state"

describe("resolvePolicyEnforcerJsPath", () => {
  it("finds the compiled hook entry from a repo path and returns undefined outside it", () => {
    const entry = resolvePolicyEnforcerJsPath(import.meta.url)
    if (entry !== undefined) {
      expect(entry).toContain(join("dist", "src", "plugin", "policy-enforcer"))
    }
    expect(resolvePolicyEnforcerJsPath("file:///nonexistent/deep/path.js")).toBeUndefined()
  })
})

describe("provisionPolicyEnforcer", () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "policy-enforcer-provision-"))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it("writes plugin.json and hooks.json with baked hook entry and state path, 0700 dirs, 0600 files", () => {
    const hookJsPath = join(root, "fake-dist", "agy-policy-enforcer.js")
    mkdirSync(dirname(hookJsPath), { recursive: true })
    writeFileSync(hookJsPath, "export {}\n")
    const paths = provisionPolicyEnforcer({ geminiRoot: root, hookJsPath })
    expect(statSync(paths.pluginDir).mode & 0o777).toBe(0o700)
    expect(statSync(paths.dataDir).mode & 0o777).toBe(0o700)
    const pluginJsonPath = join(paths.pluginDir, "plugin.json")
    const hooksJsonPath = join(paths.pluginDir, "hooks.json")
    expect(statSync(pluginJsonPath).mode & 0o777).toBe(0o600)
    expect(statSync(hooksJsonPath).mode & 0o777).toBe(0o600)
    const pluginJson = JSON.parse(readFileSync(pluginJsonPath, "utf8")) as { name: string }
    expect(pluginJson.name).toBe("policy-enforcer")
    const hooks = JSON.parse(readFileSync(hooksJsonPath, "utf8")) as {
      "policy-enforcer": {
        PreToolUse: Array<{
          matcher: string
          hooks: Array<{ type: string; command: string; timeout: number }>
        }>
      }
    }
    const pre = hooks["policy-enforcer"].PreToolUse[0]!
    expect(pre.matcher).toBe("*")
    expect(pre.hooks[0]!.type).toBe("command")
    expect(pre.hooks[0]!.timeout).toBe(25)
    expect(pre.hooks[0]!.command).toBe(
      `node '${hookJsPath}' '${paths.statePath}'`,
    )
    expect(existsSync(paths.dataDir)).toBe(true)
  })

  it("is idempotent: byte-identical re-provisioning does not rewrite", () => {
    const hookJsPath = join(root, "fake-dist", "agy-policy-enforcer.js")
    mkdirSync(dirname(hookJsPath), { recursive: true })
    writeFileSync(hookJsPath, "export {}\n")
    const first = provisionPolicyEnforcer({ geminiRoot: root, hookJsPath })
    const hooksPath = join(first.pluginDir, "hooks.json")
    const before = readFileSync(hooksPath, "utf8")
    const mtimeBefore = statSync(hooksPath).mtimeMs
    provisionPolicyEnforcer({ geminiRoot: root, hookJsPath })
    expect(readFileSync(hooksPath, "utf8")).toBe(before)
    expect(statSync(hooksPath).mtimeMs).toBe(mtimeBefore)
  })

  it("escapes a single quote in the state path inside the shell command", () => {
    const hookJsPath = join(root, "fake-dist", "agy-policy-enforcer.js")
    mkdirSync(dirname(hookJsPath), { recursive: true })
    writeFileSync(hookJsPath, "export {}\n")
    const tricky = join(root, "quote'root")
    const paths = provisionPolicyEnforcer({ geminiRoot: tricky, hookJsPath })
    const hooks = JSON.parse(readFileSync(join(paths.pluginDir, "hooks.json"), "utf8")) as {
      "policy-enforcer": { PreToolUse: Array<{ hooks: Array<{ command: string }> }> }
    }
    expect(hooks["policy-enforcer"].PreToolUse[0]!.hooks[0]!.command).toContain(
      `'${paths.statePath.replace(/'/g, "'\\''")}'`,
    )
    expect(policyEnforcerPaths(tricky).statePath).toBe(paths.statePath)
  })

  it("fails closed with a clear error when the hook entry is missing", () => {
    expect(() =>
      provisionPolicyEnforcer({ geminiRoot: root, fromUrl: "file:///nonexistent/deep/path.js" }),
    ).toThrow(/hook entry missing/)
  })
})

describe("provisionPolicyEnforcer with the real dist entry", () => {
  it("provisions from resolvePolicyEnforcerJsPath when the build exists", () => {
    const entry = resolvePolicyEnforcerJsPath(import.meta.url)
    if (entry === undefined) return
    const root = mkdtempSync(join(tmpdir(), "policy-enforcer-dist-"))
    try {
      const paths = provisionPolicyEnforcer({ geminiRoot: root })
      expect(existsSync(join(paths.pluginDir, "hooks.json"))).toBe(true)
      expect(paths.statePath).toContain("policy-enforcer")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
