// Purpose: Provision the shared policy-enforcer hook bundle (plugin.json + PreToolUse hooks.json) under a persistent gemini root, baking the state.json path as the hook argument.
// Data & Logic Flow: resolvePolicyEnforcerJsPath walks import.meta.url ancestors to the compiled dist entry; provisionPolicyEnforcer creates config/plugins/policy-enforcer and the plugin_data dir at mode 0700, writes plugin.json and hooks.json byte-identically when changed, and returns the paths.
// Key Components: resolvePolicyEnforcerJsPath, provisionPolicyEnforcer.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { POLICY_ENFORCER_PLUGIN_NAME } from "./contract"
import { policyEnforcerPaths, type PolicyEnforcerPaths } from "./state"

const HOOK_REL = join(
  "dist",
  "src",
  "plugin",
  "policy-enforcer",
  "agy-policy-enforcer.js",
)

/** Locates the compiled hook entry the same way the other bundles resolve dist scripts. */
export function resolvePolicyEnforcerJsPath(fromUrl: string): string | undefined {
  let dir = dirname(fileURLToPath(fromUrl))
  for (;;) {
    const candidate = join(dir, HOOK_REL)
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

function hooksJson(statePath: string, hookJsPath: string): string {
  const command = `node ${shellSingleQuote(hookJsPath)} ${shellSingleQuote(statePath)}`
  return (
    JSON.stringify(
      {
        [POLICY_ENFORCER_PLUGIN_NAME]: {
          PreToolUse: [
            {
              matcher: "*",
              hooks: [{ type: "command", command, timeout: 25 }],
            },
          ],
        },
      },
      null,
      2,
    ) + "\n"
  )
}

const PLUGIN_JSON =
  JSON.stringify({ name: POLICY_ENFORCER_PLUGIN_NAME }, null, 2) + "\n"

export interface ProvisionPolicyEnforcerInput {
  geminiRoot: string
  hookJsPath?: string
  /** Overrides the module URL the default hook resolution walks up from (tests). */
  fromUrl?: string
}

/**
 * Provisions the policy-enforcer bundle under the gemini root. Idempotent:
 * files are rewritten only when their content differs. Fails closed with an
 * Error when the hook entry is missing (run npm run build).
 */
export function provisionPolicyEnforcer(
  input: ProvisionPolicyEnforcerInput,
): PolicyEnforcerPaths {
  const hookJsPath =
    input.hookJsPath ?? resolvePolicyEnforcerJsPath(input.fromUrl ?? import.meta.url)
  if (hookJsPath === undefined) {
    throw new Error(
      "policy-enforcer provisioning failed: hook entry missing; run npm run build",
    )
  }
  const paths = policyEnforcerPaths(input.geminiRoot)
  const nextHooksJson = hooksJson(paths.statePath, hookJsPath)

  mkdirSync(paths.pluginDir, { recursive: true, mode: 0o700 })
  chmodSync(paths.pluginDir, 0o700)
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 })
  chmodSync(paths.dataDir, 0o700)

  const pluginJsonPath = join(paths.pluginDir, "plugin.json")
  const hooksJsonPath = join(paths.pluginDir, "hooks.json")
  if (!existsSync(pluginJsonPath) || readFileSync(pluginJsonPath, "utf8") !== PLUGIN_JSON) {
    writeFileSync(pluginJsonPath, PLUGIN_JSON, { encoding: "utf8", mode: 0o600 })
  }
  if (!existsSync(hooksJsonPath) || readFileSync(hooksJsonPath, "utf8") !== nextHooksJson) {
    writeFileSync(hooksJsonPath, nextHooksJson, { encoding: "utf8", mode: 0o600 })
  }
  return paths
}
