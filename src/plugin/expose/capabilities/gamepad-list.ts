// Purpose: gamepad-list adapter: JSONL socket client; spawns daemon when missing; bounded timeouts.
// Data & Logic Flow: execute ensures the socket, sends one JSONL request, returns device text; failures throw content-free CapabilityError.
// Key Components: createGamepadListAdapter, defaultSocketPath, ensureSocket, callJsonl, CAPABILITIES
//
// Full detail: gamepad-list capability adapter: a JSONL client over the gamepadd
// Unix socket that enumerates physical input devices (gamepad.list), spawning
// the daemon when the socket is missing, with bounded connect/call timeouts
// and a typed, payload-free error surface. createGamepadListAdapter builds the
// CapabilityAdapter; execute ensures the socket exists (spawning
// `python3 -m daemon.gamepadd` from the gamepad plugin dir when missing,
// bounded by the connect timeout), then sends one JSONL request per connection
// ({v, id, method, params}), validates the response id, and returns the device
// list as text; any socket/spawn/call failure throws CapabilityError(operation,
// phase) with a content-free message.

// SPIKE PROTOCOL REFERENCE (binding): script/spike-tool-exposure-canary.mjs on
// branch spike/tool-exposure-canary (5573b37): JSONL-over-Unix-socket, one
// request per connection, request { v, id, method, params }, response { id,
// ok, result | error }; method `gamepad.list`; socket
// $XDG_RUNTIME_DIR/opencode-operator/gamepadd.sock falling back to
// /run/user/<uid>/opencode-operator/gamepadd.sock; spawn `python3 -m
// daemon.gamepadd` with cwd ~/.config/opencode/plugins/gamepad when the socket
// is missing.

import { createConnection } from "node:net"
import { homedir } from "node:os"
import { join } from "node:path"
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"

import type { CapabilityAdapter } from "./types"
import { CapabilityError } from "./types"

const METHOD = "gamepad.list"
const CONNECT_TIMEOUT_MS = 2000
const CALL_TIMEOUT_MS = 10_000
const POLL_INTERVAL_MS = 50

function defaultSocketPath(): string {
  const runtimeDir = process.env.XDG_RUNTIME_DIR
  const uid = typeof process.getuid === "function" ? process.getuid() : 0
  const base = runtimeDir ?? `/run/user/${uid}`
  return join(base, "opencode-operator", "gamepadd.sock")
}

function defaultGamepadDir(): string {
  return process.env.GAMEPAD_PLUGIN_DIR ?? join(homedir(), ".config/opencode/plugins/gamepad")
}

function defaultSpawnCommand(): string {
  return "python3 -m daemon.gamepadd"
}

function parseSpawnCommand(command: string): [string, string[]] {
  const parts = command.trim().split(/\s+/).filter((part) => part.length > 0)
  return [parts[0] ?? "python3", parts.slice(1)]
}

async function ensureSocket(socketPath: string, spawnCommand: string | undefined): Promise<void> {
  if (existsSync(socketPath)) return
  const [binary, args] = parseSpawnCommand(spawnCommand ?? defaultSpawnCommand())
  let proc: ReturnType<typeof spawn>
  try {
    proc = spawn(binary, args, { cwd: defaultGamepadDir(), stdio: "ignore" })
  } catch {
    throw new CapabilityError(METHOD, "connect")
  }
  proc.unref()
  let spawnFailed = false
  const onSpawnError = () => {
    spawnFailed = true
  }
  proc.on("error", onSpawnError)
  const deadline = Date.now() + CONNECT_TIMEOUT_MS
  while (Date.now() < deadline && !spawnFailed) {
    if (existsSync(socketPath)) return
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  proc.kill()
  throw new CapabilityError(METHOD, "connect")
}

let nextRequestId = 0

function callJsonl(socketPath: string, method: string, params: unknown, callTimeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let settled = false
    const id = ++nextRequestId
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new CapabilityError(method, "call"))
    }, callTimeoutMs)
    const sock = createConnection(socketPath)
    let connected = false
    sock.on("connect", () => {
      connected = true
      sock.write(JSON.stringify({ v: 1, id, method, params }) + "\n")
    })
    let buf = ""
    sock.on("data", (chunk) => {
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
      if (envelope === null || typeof envelope !== "object" || (envelope as { id?: unknown }).id !== id) return
      if (settled) return
      settled = true
      clearTimeout(timer)
      sock.destroy()
      if ((envelope as { ok?: unknown }).ok === true) resolve((envelope as { result?: unknown }).result)
      else reject(new CapabilityError(method, "call"))
    })
    sock.on("error", () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new CapabilityError(method, connected ? "call" : "connect"))
    })
  })
}

export function createGamepadListAdapter(opts: { socketPath?: string; spawnCommand?: string } = {}): CapabilityAdapter {
  const socketPath = opts.socketPath ?? defaultSocketPath()
  const spawnCommand = opts.spawnCommand
  return {
    id: "gamepad-list",
    toolName: "gamepad-list",
    description:
      "Read-only gamepad daemon status: enumerate physical input devices via the gamepad.list JSONL operation over a Unix socket. " +
      "No capture, no pointer or keyboard injection, no display seizure.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async (): Promise<{ text: string }> => {
      await ensureSocket(socketPath, spawnCommand)
      const result = await callJsonl(socketPath, METHOD, {}, CALL_TIMEOUT_MS)
      return { text: JSON.stringify(result, null, 2) }
    },
  }
}

export const CAPABILITIES: Record<string, () => CapabilityAdapter> = {
  "gamepad-list": () => createGamepadListAdapter(),
}
