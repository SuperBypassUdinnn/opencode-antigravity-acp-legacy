#!/usr/bin/env node
// SPIKE (throwaway evidence code, not production): MCP aggregator server over
// stdio exposing ONE read-only daemon-backed capability.
//
// Capability: gamepad_status -> the gamepadd daemon's read-only `gamepad.list`
// operation (enumerate physical input devices). No captures, no pointer/keyboard
// injection, no display seizure. The daemon is NOT imported from the gamepad
// plugin; this aggregator talks to it over the same JSONL-over-Unix-socket
// protocol the plugin uses (lib/rpc.ts + daemon/protocol.py), starting the
// daemon via its normal mechanism when the socket is missing and shutting it
// down on exit.
//
// The screenshot plugin was considered first for the canary but has NO daemon
// (it shells out to spectacle/flameshot/shot2.py directly), so it cannot
// satisfy the "REAL daemon-backed" requirement. gamepadd is a real daemon.
//
// Settings stubs (schema + defaults only; full activation/gating machinery is
// post-spike production work, per the spike brief):
//   acp_tool_expose            boolean, default false
//   acp_tool_expose_allowlist  string list, default empty
//
// Run:  SPIKE_TOOL_EXPOSE=true SPIKE_TOOL_EXPOSE_ALLOWLIST=gamepad_status \
//       node script/spike-tool-exposure-canary.mjs

import { createConnection } from "node:net"
import { spawn } from "node:child_process"
import { homedir } from "node:os"
import { join } from "node:path"
import { existsSync } from "node:fs"

const TOOL_NAME = "gamepad_status"
const DAEMON_METHOD = "gamepad.list"

// --- Settings stubs (read from env, defaults applied) -----------------------
const SETTINGS = {
  acp_tool_expose: process.env.SPIKE_TOOL_EXPOSE === "true",
  acp_tool_expose_allowlist: (process.env.SPIKE_TOOL_EXPOSE_ALLOWLIST ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
}

function isExposed() {
  return SETTINGS.acp_tool_expose && SETTINGS.acp_tool_expose_allowlist.includes(TOOL_NAME)
}

// --- Daemon location -------------------------------------------------------
// Mirror the gamepad plugin's own defaults: the daemon is `python3 -m
// daemon.gamepadd` run from the gamepad plugin dir, listening on
// $XDG_RUNTIME_DIR/opencode-operator/gamepadd.sock (mode 0600).
const GAMEPAD_DIR = process.env.SPIKE_GAMEPAD_DIR ?? join(homedir(), ".config/opencode/plugins/gamepad")
const SOCKET_PATH =
  process.env.GAMEPADD_SOCKET ?? join(process.env.XDG_RUNTIME_DIR ?? "/tmp", "opencode-operator", "gamepadd.sock")

let daemonProc = null

async function ensureDaemon() {
  if (existsSync(SOCKET_PATH)) return
  daemonProc = spawn("python3", ["-m", "daemon.gamepadd"], {
    cwd: GAMEPAD_DIR,
    stdio: "ignore",
    detached: false,
  })
  daemonProc.unref()
  const start = Date.now()
  while (Date.now() - start < 5000) {
    if (existsSync(SOCKET_PATH)) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`gamepadd socket did not appear at ${SOCKET_PATH} within 5000 ms`)
}

function shutdownDaemon() {
  try {
    if (daemonProc) daemonProc.kill()
  } catch {
    // best effort
  }
  daemonProc = null
}

process.on("SIGTERM", shutdownDaemon)
process.on("SIGINT", shutdownDaemon)
process.on("exit", shutdownDaemon)

// --- JSONL-over-Unix-socket client (one request per connection) ------------
function callDaemon(method, params, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      settled = true
      reject(new Error(`daemon ${method} timed out after ${timeoutMs} ms`))
    }, timeoutMs)
    const cleanup = () => {
      clearTimeout(timer)
    }
    const sock = createConnection(SOCKET_PATH)
    const reqId = 1
    sock.on("connect", () => {
      const line = JSON.stringify({ v: 1, id: reqId, method, params }) + "\n"
      sock.write(line)
    })
    let buf = ""
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8")
      const nl = buf.indexOf("\n")
      if (nl === -1) return
      const line = buf.slice(0, nl)
      try {
        const envelope = JSON.parse(line)
        if (envelope.id === reqId && !settled) {
          settled = true
          cleanup()
          sock.destroy()
          if (envelope.ok === true) resolve(envelope.result)
          else
            reject(
              new Error(
                `daemon ${method}: ${envelope.error?.code ?? "DAEMON_ERROR"} ${envelope.error?.message ?? ""}`,
              ),
            )
        }
      } catch {
        // malformed frame: ignore
      }
    })
    sock.on("error", (err) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    })
  })
}

// --- MCP stdio server ------------------------------------------------------
let buf = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buf += typeof chunk === "string" ? chunk : String(chunk)
  let idx
  while ((idx = buf.indexOf("\n")) !== -1) {
    handle(buf.slice(0, idx))
    buf = buf.slice(idx + 1)
  }
})
process.stdin.on("end", () => process.exit(0))

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n")
}

function handle(line) {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  const id = msg && msg.id
  const method = msg && msg.method
  const params = msg && msg.params ? msg.params : {}

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "gamepad-status-spike", version: "0.1.0" },
      },
    })
  } else if (method === "initialized") {
    // notification, no reply
  } else if (method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        tools: isExposed()
          ? [
              {
                name: TOOL_NAME,
                description:
                  "Read-only gamepad daemon status: enumerate physical input devices (gamepad.list). " +
                  "Returns each device's path, name, vendor, product, and capabilities. No capture, no " +
                  "pointer or keyboard injection, no display seizure.",
                inputSchema: { type: "object", properties: {}, additionalProperties: false },
              },
            ]
          : [],
      },
    })
  } else if (method === "tools/call") {
    const name = params && params.name
    const args = params && params.arguments ? params.arguments : {}
    if (name === TOOL_NAME) {
      if (!isExposed()) {
        send({ jsonrpc: "2.0", id, error: { code: -32600, message: "tool not exposed (acp_tool_expose / allowlist)" } })
        return
      }
      ensureDaemon()
        .then(() => callDaemon(DAEMON_METHOD, { include_virtual: false }))
        .then((result) => {
          send({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] },
          })
        })
        .catch((err) => {
          send({ jsonrpc: "2.0", id, error: { code: -32603, message: err.message } })
        })
    } else {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } })
    }
  } else if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } })
  }
}
