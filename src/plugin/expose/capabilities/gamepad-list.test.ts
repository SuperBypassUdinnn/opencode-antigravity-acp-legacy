// Purpose: unit tests for gamepad-list adapter: fixture device list, connect-timeout, single-attempt spawn failure.
// Data & Logic Flow: startFixtureSocket serves tmp JSONL socket; socketPath overridden; spawn mocked for single-attempt discovery.
// Key Components: createGamepadListAdapter, CapabilityError, startFixtureSocket
//
// Full detail: unit tests for the gamepad-list capability adapter: a fixture
// JSONL Unix socket returns the device list, connect timeout throws
// CapabilityError, and the daemon-absent spawn path is attempted exactly once
// then errors content-free. Hermetic: tmp fixture socket speaking the spike's
// JSONL framing only, no real gamepadd socket, no real user environment.
// Data & Logic Flow: startFixtureSocket serves a tmp Unix socket that answers
// one JSONL request per connection ({v, id, method, params} in, {id, ok,
// result|error} out); createGamepadListAdapter is given an overridden
// socketPath; spawn from node:child_process is mocked to assert single-attempt
// discovery and fast failure without spawning real processes.

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { EventEmitter } from "node:events"
import { createServer } from "node:net"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { spawn } from "node:child_process"

import { CapabilityError } from "./types"
import { createGamepadListAdapter } from "./gamepad-list"

const spawnSpy = vi.mocked(spawn)

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return { ...actual, spawn: vi.fn() }
})

const createdDirs: string[] = []

function startFixtureSocket(
  reply: (envelope: { id: unknown; method: string; params: unknown }) => { ok?: boolean; result?: unknown; error?: unknown },
): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "expose-gamepad-list-"))
  createdDirs.push(dir)
  const socketPath = join(dir, "gamepadd.sock")
  const received: { id: unknown; method: string; params: unknown }[] = []
  const server = createServer((socket) => {
    let buf = ""
    socket.setEncoding("utf8")
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8")
      const nl = buf.indexOf("\n")
      if (nl === -1) return
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      let envelope: unknown
      try {
        envelope = JSON.parse(line)
      } catch {
        return
      }
      if (envelope && typeof envelope === "object") {
        received.push(envelope as { id: unknown; method: string; params: unknown })
      }
      const response = reply(envelope as { id: unknown; method: string; params: unknown })
      socket.write(JSON.stringify({ v: 1, id: (envelope as { id?: unknown }).id, ...response }) + "\n")
      socket.end()
    })
  })
  return new Promise<string>((resolve) => {
    server.listen(socketPath, 0, () => resolve(socketPath))
  })
}

beforeEach(() => {
  spawnSpy.mockReset()
  process.env.GAMEPAD_PLUGIN_DIR = mkdtempSync(join(tmpdir(), "expose-gamepad-dir-"))
  createdDirs.push(process.env.GAMEPAD_PLUGIN_DIR ?? "")
})

afterEach(() => {
  for (const dir of createdDirs) {
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
  createdDirs.length = 0
  delete process.env.GAMEPAD_PLUGIN_DIR
  vi.useRealTimers()
})

function fakeProc(errorAfterMs: number | null): ReturnType<typeof spawn> {
  const proc = new EventEmitter() as unknown as ReturnType<typeof spawn>
  proc.unref = vi.fn()
  proc.kill = vi.fn()
  if (errorAfterMs !== null) {
    setTimeout(() => proc.emit("error", new Error("spawn failed")), errorAfterMs)
  }
  return proc
}

it("returns the device list as text over a fixture JSONL socket", async () => {
  const received: unknown[] = []
  const socketPath = await startFixtureSocket((envelope) => {
    received.push(envelope)
    return {
      ok: true,
      result: [{ path: "/dev/input/js0", name: "TestPad", vendor: 111, product: 222 }],
    }
  })

  const adapter = createGamepadListAdapter({ socketPath })
  const result = await adapter.execute({})

  expect(result.text).toBe(JSON.stringify([{ path: "/dev/input/js0", name: "TestPad", vendor: 111, product: 222 }], null, 2))
  expect(received).toHaveLength(1)
  expect(received[0]).toMatchObject({ method: "gamepad.list" })
  expect(typeof (received[0] as { id?: unknown }).id).toBe("number")
})

it("daemon error response yields a content-free CapabilityError in the call phase", async () => {
  const socketPath = await startFixtureSocket(() => ({ ok: false, error: { code: 13, message: "daemon boom" } }))

  const adapter = createGamepadListAdapter({ socketPath })
  let err: unknown
  try {
    await adapter.execute({})
  } catch (e) {
    err = e
  }
  expect(err).toBeInstanceOf(CapabilityError)
  if (!(err instanceof CapabilityError)) throw new Error("unreachable: expected a CapabilityError")
  expect(err.operation).toBe("gamepad.list")
  expect(err.phase).toBe("call")
  expect(err.message).toBe("gamepad.list failed in phase call")
  expect(err.message).not.toContain("daemon boom")
})

it("connect timeout throws CapabilityError in the connect phase", async () => {
  spawnSpy.mockImplementation(() => fakeProc(null))
  const socketPath = join(process.env.GAMEPAD_PLUGIN_DIR ?? tmpdir(), "never-appears.sock")
  const start = Date.now()

  const promise = createGamepadListAdapter({ socketPath }).execute({})
  let err: unknown
  try {
    await promise
  } catch (e) {
    err = e
  }
  const elapsed = Date.now() - start
  expect(err).toBeInstanceOf(CapabilityError)
  if (!(err instanceof CapabilityError)) throw new Error("unreachable: expected a CapabilityError")
  expect(err.operation).toBe("gamepad.list")
  expect(err.phase).toBe("connect")
  // Bounded by the 2 s connect timeout (50 ms poll granularity adds at most
  // one interval on top).
  expect(elapsed).toBeGreaterThanOrEqual(1900)
  expect(elapsed).toBeLessThan(10000)
  expect(spawnSpy).toHaveBeenCalledTimes(1)
})

it("daemon-absent spawn path is attempted once then errors content-free", async () => {
  spawnSpy.mockImplementation(() => fakeProc(0))
  const socketPath = join(process.env.GAMEPAD_PLUGIN_DIR ?? tmpdir(), "no-socket.sock")

  const adapter = createGamepadListAdapter({ socketPath })
  let err: unknown
  try {
    await adapter.execute({})
  } catch (e) {
    err = e
  }
  expect(err).toBeInstanceOf(CapabilityError)
  if (!(err instanceof CapabilityError)) throw new Error("unreachable: expected a CapabilityError")
  expect(err.operation).toBe("gamepad.list")
  expect(err.phase).toBe("connect")
  expect(err.message).toBe("gamepad.list failed in phase connect")
  expect(spawnSpy).toHaveBeenCalledTimes(1)
  const call = spawnSpy.mock.calls[0]
  if (call === undefined) throw new Error("expected one spawn call")
  const [binary, args, opts] = call
  expect(binary).toBe("python3")
  expect(args).toEqual(["-m", "daemon.gamepadd"])
  expect(opts).toMatchObject({ cwd: process.env.GAMEPAD_PLUGIN_DIR, stdio: "ignore" })
})
