// Purpose: invariant guardrails pinning tool-exposure invariants I1-I6.
// Data & Logic Flow: release-invariants-style source scans plus vitest assertions on registry defaults, AUX_PERMISSIONS_DENY, and a bounded never-responding fixture socket.
// Key Components: invariants.test.ts, registry.ts, aux-guard.ts, runtime.ts, expose/**, gamepad-list.ts

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { createServer } from "node:net"
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { spawn } from "node:child_process"
import { tmpdir } from "node:os"

import { DEFAULT_CONFIG, settingDefinition } from "../config/registry"
import { AUX_PERMISSIONS_DENY } from "../acp/aux-guard"
import { CapabilityError } from "./capabilities/types"
import { createGamepadListAdapter } from "./capabilities/gamepad-list"

const srcRoot = join(process.cwd(), "src")
const exposeDir = join(srcRoot, "plugin", "expose")
const readFile = (p: string): string => readFileSync(p, "utf8")

const exposeSourceTexts = (): string[] =>
  (readdirSync(exposeDir, { recursive: true }) as string[])
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => readFile(join(exposeDir, f)))

const runtimeText = readFile(join(srcRoot, "plugin", "acp", "runtime.ts"))

const forbiddenSymbols = ["ctx.tool.transform", "tool.execute.before", "ctx.aisdk", "providerStream", "onStreamPart"]

const denyList: readonly string[] = [
  "command(*)",
  "read_file(*)",
  "write_file(*)",
  "read_url(*)",
  "execute_url(*)",
  "mcp(*)",
]

describe("I3: registry defaults for tool exposure keys", () => {
  it("acp_tool_expose defaults to false", () => {
    const def = settingDefinition("acp_tool_expose")
    expect(def).toBeDefined()
    expect(def?.defaultValue).toBe(false)
  })

  it("acp_tool_expose_allowlist defaults to []", () => {
    const def = settingDefinition("acp_tool_expose_allowlist")
    expect(def).toBeDefined()
    expect(def?.defaultValue).toEqual([])
  })

  it("DEFAULT_CONFIG carries the false/[] defaults", () => {
    expect(DEFAULT_CONFIG.acp_tool_expose).toBe(false)
    expect(DEFAULT_CONFIG.acp_tool_expose_allowlist).toEqual([])
  })
})

describe("I4: permission gateway is the only permission mechanism", () => {
  it("runtime.ts handles session/request_permission through the permission gateway", () => {
    expect(runtimeText).toContain("session/request_permission")
    expect(runtimeText).toContain("this.permission.request")
    expect(runtimeText).toContain("waitForPermission")
  })

  it("expose/** contains no session/request_permission handling", () => {
    for (const text of exposeSourceTexts()) {
      expect(text).not.toContain("session/request_permission")
    }
  })
})

describe("I1/I2: expose/ has no native inference surface", () => {
  it("expose/** sources register no transform or provider-stream symbols", () => {
    for (const text of exposeSourceTexts()) {
      for (const symbol of forbiddenSymbols) {
        expect(text).not.toContain(symbol)
      }
    }
  })
})

describe("I5: AUX_PERMISSIONS_DENY covers mcp(*)", () => {
  it("the deny list contains mcp(*)", () => {
    expect(AUX_PERMISSIONS_DENY).toContain("mcp(*)")
  })

  it("the deny list shape is unchanged", () => {
    expect(AUX_PERMISSIONS_DENY).toEqual(denyList)
  })
})

const dirs: string[] = []
const servers: Array<ReturnType<typeof createServer>> = []

function startNeverRespondingSocket(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "expose-invariant-"))
  dirs.push(dir)
  const socketPath = join(dir, "gamepadd.sock")
  const server = createServer((socket) => {
    socket.unref()
    socket.on("data", () => {
      // deliberately never responds: the adapter call timeout must fire
    })
  })
  servers.push(server)
  return new Promise<string>((resolve) => {
    server.listen(socketPath, 0, () => resolve(socketPath))
  })
}

const spawnSpy = vi.mocked(spawn)

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return { ...actual, spawn: vi.fn() }
})

describe("I6: aggregator error path never hangs", () => {
  beforeEach(() => {
    spawnSpy.mockReset()
  })

  afterEach(() => {
    for (const server of servers) server.close()
    servers.length = 0
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs.length = 0
    vi.useRealTimers()
  })

it("a never-responding fixture socket rejects with CapabilityError within the bound", { timeout: 15000 }, async () => {
    const socketPath = await startNeverRespondingSocket()
    const adapter = createGamepadListAdapter({ socketPath })
    const start = Date.now()
    let err: unknown
    try {
      await adapter.execute({})
    } catch (e) {
      err = e
    }
    const elapsed = Date.now() - start
    expect(err).toBeInstanceOf(CapabilityError)
    if (!(err instanceof CapabilityError)) throw new Error("unreachable: expected a CapabilityError")
    expect(err.operation).toBe("gamepad.list")
    expect(err.phase).toBe("call")
    expect(spawnSpy).not.toHaveBeenCalled()
    expect(elapsed).toBeGreaterThanOrEqual(9000)
    // Upper bound sits just under the 15s vitest window so a slow runner's
    // scheduling overhead cannot flake the assertion while staying bounded.
    expect(elapsed).toBeLessThan(14000)
  })
})
