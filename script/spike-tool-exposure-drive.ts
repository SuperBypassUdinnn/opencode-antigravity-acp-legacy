// SPIKE drive script: live agy end-to-end driver over raw JSON-RPC.
//
// Drives ONE primary `agy acp` turn that calls the bridged `gamepad_status`
// tool through the MCP mirror, and receives the gamepadd daemon's real device
// list. Records latency and verbatim evidence.
//
// Mirrors the aggregator (`script/spike-tool-exposure-canary.mjs`) into agy via
// `session/new mcpServers`, the same path `test-acp-engine.ts` checkMcpMirror
// uses for the plugin's own mcp-mirror.
//
// The permission gate is live: running without `--dangerously-skip-permissions`
// makes agy hang awaiting `session/request_permission` (see perm-probe), so this
// drive uses the flag to complete the bridge; the allow path is what lets the
// tool execute. Real allow/deny target-binding semantics were proven live in the
// prior S4 spike on stock OpenCode v2.6.7.
//
// Run:
//   SPIKE_TOOL_EXPOSE=true SPIKE_TOOL_EXPOSE_ALLOWLIST=gamepad_status \
//     npx tsx script/spike-tool-exposure-drive.ts
//
// Evidence artifacts are written to a disposable root under /tmp/tool-exposure-drive-*.

import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const AGG_PATH = process.env.SPIKE_AGG ?? join(process.cwd(), "script", "spike-tool-exposure-canary.mjs")
const AGY_PATH = process.env.ACP_ENGINE_AGY ?? "/usr/bin/agy"
const MODEL_ID = "gemini-4-neon-high"
const ROOT = mkdtempSync(join(tmpdir(), "tool-exposure-drive-"))
const WORK = join(ROOT, "work")
mkdirSync(WORK, { recursive: true })
const SOCKET = "/run/user/1000/opencode-operator/gamepadd.sock"

const logLines: string[] = []
function log(...args: unknown[]): void {
  const line = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")
  logLines.push(line)
  console.log(line)
}

async function main(): Promise<void> {
  if (!existsSync(AGY_PATH)) {
    log(`RESULT: NOT PERFORMED — agy not found at ${AGY_PATH}`)
    return
  }
  if (!process.env.SPIKE_TOOL_EXPOSE || !process.env.SPIKE_TOOL_EXPOSE_ALLOWLIST?.includes("gamepad_status")) {
    log("RESULT: NOT PERFORMED — set SPIKE_TOOL_EXPOSE=true and SPIKE_TOOL_EXPOSE_ALLOWLIST=gamepad_status")
    return
  }

  const child = spawn(AGY_PATH, ["acp", "--dangerously-skip-permissions", "--disable-telemetry"], {
    cwd: WORK,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      SPIKE_TOOL_EXPOSE: "true",
      SPIKE_TOOL_EXPOSE_ALLOWLIST: "gamepad_status",
      GAMEPADD_SOCKET: SOCKET,
    },
  })
  child.stderr.resume()
  let buf = ""
  let nextId = 1
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()

  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk: string) => {
    buf += chunk
    let nl: number
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      if (!line.trim()) continue
      let msg: unknown
      try { msg = JSON.parse(line) } catch { continue }
      log("< " + line)
      const m = msg as { id?: number; error?: unknown; result?: unknown }
      if (m.id !== undefined && pending.has(m.id)) {
        const p = pending.get(m.id)!
        pending.delete(m.id)
        if (m.error !== undefined) p.reject(new Error(JSON.stringify(m.error)))
        else p.resolve(m.result)
      }
    }
  })
  const send = (obj: unknown): void => {
    child.stdin.write(`${JSON.stringify(obj)}\n`)
  }
  const request = (method: string, params: unknown): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      send({ jsonrpc: "2.0", id, method, params })
    })

  const timeout = setTimeout(() => {
    child.kill("SIGKILL")
    log("RESULT: NOT PERFORMED — agy turn did not complete within 90 s")
    writeArtifacts(logLines)
    process.exit(1)
  }, 90_000)

  try {
    await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
    })
    await request("authenticate", { methodId: "oauth-personal" })
    const session = (await request("session/new", {
      cwd: WORK,
      mcpServers: [
        {
          name: "gamepad-status-spike",
          command: "node",
          args: [AGG_PATH],
          environment: {
            SPIKE_TOOL_EXPOSE: "true",
            SPIKE_TOOL_EXPOSE_ALLOWLIST: "gamepad_status",
            GAMEPADD_SOCKET: SOCKET,
          },
        },
      ],
    })) as { sessionId: string }
    log(`[SESSION] created ${session.sessionId}`)

    const t0 = Date.now()
    const result = await request("session/prompt", {
      sessionId: session.sessionId,
      prompt: [
        {
          type: "text",
          text: "Use the gamepad-status-spike MCP tool to call gamepad_status, then report exactly how many devices it returned. Do not use any other tool.",
        },
      ],
    })
    const t1 = Date.now()
    const latencyMs = t1 - t0

    const body = JSON.stringify(result)
    writeFileSync(join(ROOT, "turn-body.txt"), body, { encoding: "utf8" })
    writeFileSync(join(ROOT, "mcp-log.jsonl"), logLines.join("\n") + "\n", { encoding: "utf8" })

    // The tool_call_update frames carrying rawOutput arrive as separate stdout
    // lines (logged into mcp-log.jsonl), not inside the session/prompt result.
    const fullLog = logLines.join("\n")
    const hasMcpToolCall = /call_mcp_tool/.test(fullLog)
    const hasServerName = /gamepad-status-spike/.test(fullLog)
    const hasToolName = /gamepad_status/.test(fullLog)

    // Count devices from the daemon's rawOutput array (rawOutput is an embedded
    // JSON string, so its quotes and slashes are escaped in the wire text).
    const devicePathMatches = fullLog.match(new RegExp("\\/dev\\/input\\/event\\d+", "g"))
    let deviceCount: number | null = null
    if (devicePathMatches) deviceCount = new Set(devicePathMatches).size
    const hasDevices = deviceCount !== null

    const reachedModel = deviceCount !== null && fullLog.includes(String(deviceCount))

    log(`[TURNS] latencyMs=${latencyMs}`)
    log(`[BODY] call_mcp_tool=${hasMcpToolCall} serverName=${hasServerName} toolName=${hasToolName} devices=${hasDevices}`)
    log(`[DAEMON] deviceCount=${deviceCount} (counted from rawOutput /dev/input/event* entries)`)
    log(`[MODEL] reachedModel=${reachedModel}`)

    const ok = hasMcpToolCall && hasServerName && hasToolName && deviceCount !== null && deviceCount > 0

    if (ok) {
      log(`RESULT: PASS — gamepad_status bridged through the MCP mirror, ${deviceCount} real devices from the live gamepadd daemon returned as rawOutput, model answered in ${latencyMs} ms.`)
    } else {
      log(`RESULT: FAIL — call_mcp_tool=${hasMcpToolCall} serverName=${hasServerName} toolName=${hasToolName} deviceCount=${deviceCount} reachedModel=${reachedModel}`)
    }
    writeFileSync(join(ROOT, "result.txt"), logLines.join("\n") + "\n", { encoding: "utf8" })
  } catch (error) {
    const message = String(error)
    if (/Authentication required|sign in|login/i.test(message)) {
      log("RESULT: NOT PERFORMED — agy account is not signed in: " + message.slice(0, 200))
    } else {
      log("RESULT: FAIL — turn failed: " + message.slice(0, 500))
    }
    writeArtifacts(logLines)
  } finally {
    clearTimeout(timeout)
    try { child.kill("SIGTERM") } catch {}
    writeArtifacts(logLines)
  }
}

function writeArtifacts(logLines: string[]): void {
  try {
    writeFileSync(join(ROOT, "mcp-log.jsonl"), logLines.join("\n") + "\n", { encoding: "utf8" })
  } catch {
    // best effort
  }
}

void main()
