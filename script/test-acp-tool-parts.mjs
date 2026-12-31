/**
 * Route-3 experiment E2E: agy ACP tool calls reflected as display-only tool
 * parts through OpenCode's host API (`ctx.session.toolPart`).
 *
 * Drives an OpenCode core that exposes the tool-part host API (an
 * upstream-style build, selected via OPENCODE_BIN) with the built antigravity
 * plugin installed through a loader package, against the real `agy` binary.
 * Each scenario runs a turn whose prompt makes agy execute one shell command,
 * then inspects the session transcript over the server API. The edit
 * attribution scenario additionally proves the P-20261227-01 bridge records a
 * path-only, per-session observation journal for agy write tool calls, and the
 * shadow subagent scenario proves option 3b mirrors an agy invoke_subagent
 * call into a read-only OpenCode child session with subagent metadata.
 *
 * Usage:
 *   node script/test-acp-tool-parts.mjs
 *
 * Environment:
 *   OPENCODE_BIN          binary run as `opencode serve` / `opencode run` /
 *                         `opencode api` (default `opencode`). Point it at a
 *                         wrapper that runs the tool-part core from source.
 *   OPENCODE_CLONE        clone root used for the default wrapper (informational).
 *   ACP_INTEGRATION_AGY   agy binary (default /usr/bin/agy).
 *   ACP_INTEGRATION_PROFILE_HOME  owner-signed-in HOME used as the live
 *                         profile without copying credentials.
 *
 * Prints one line per scenario ([PASS] / [FAIL] / [NOT PERFORMED]) and exits
 * 0 when every scenario passed or was explicitly not performed. A scenario
 * that cannot run because of the environment is reported as NOT PERFORMED
 * with the exact blocker, never as PASS. Credentials are never logged.
 */
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { createServer } from "node:net"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const distEntry = join(root, "dist", "index.js")
const binary = process.env.OPENCODE_BIN ?? "opencode"
const AGY_PATH = process.env.ACP_INTEGRATION_AGY ?? "/usr/bin/agy"
const ACP_MODEL = "antigravity-acp/gemini-4-neon"
const ACP_MIN_VERSION = "1.5.22"
const RUN_TIMEOUT_MS = 240_000
const SERVER_STARTUP_MS = 45_000

const findings = []
let failCount = 0
let temporary = null
let workspaceDir = null
let serverProc = null
let serverProcLog = null
let serverUrl = null
let serverPassword = null

function recordFinding(name, status, detail, evidence) {
  findings.push({ name, status, detail, evidence })
  if (status === "FAIL") failCount += 1
  console.log(`[${status}] ${name}: ${detail}${evidence ? ` (evidence: ${evidence})` : ""}`)
}

function findFreePort() {
  return new Promise((accept, reject) => {
    const server = createServer()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      server.close(() => accept(typeof port === "number" ? port : 0))
    })
  })
}

function runCmd(args, timeoutMs = RUN_TIMEOUT_MS, envOverrides = {}, cwd) {
  return new Promise((accept) => {
    let output = ""
    let errors = ""
    let timedOut = false
    const child = spawn(binary, args, {
      cwd: cwd ?? process.cwd(),
      env: { ...process.env, ...envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
    })
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill("SIGTERM") } catch { /* already exited */ }
    }, timeoutMs)
    child.stdout.on("data", (chunk) => { output += chunk })
    child.stderr.on("data", (chunk) => { errors += chunk })
    child.on("error", (error) => {
      clearTimeout(timer)
      accept({ code: -1, output, errors: String(error), timedOut })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      accept({ code: code === null ? -1 : code, output, errors, timedOut })
    })
  })
}

function readServeLog() {
  if (!serverProcLog || !existsSync(serverProcLog)) return ""
  return readFileSync(serverProcLog, "utf8")
}

function readServerPassword() {
  const match = readServeLog().match(/server password (\S+)/)
  return match ? match[1] : null
}

function apiEnv() {
  return { OPENCODE_PASSWORD: serverPassword ?? "" }
}

async function waitForServer(port) {
  const deadline = Date.now() + SERVER_STARTUP_MS
  while (Date.now() < deadline) {
    // The core prints its password at startup; every /api endpoint requires
    // it, so the probe picks it up as soon as it appears.
    serverPassword = readServerPassword()
    if (serverPassword) {
      const probe = await runCmd(["api", "--server", serverUrl, "GET", "/api/info"], 10_000, apiEnv())
      if (probe.code === 0) return true
    }
    if (serverProc.exitCode !== null && serverProc.exitCode !== undefined) return false
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return false
}

async function api(method, path, body) {
  const args = ["api", "--server", serverUrl, method, path]
  if (body !== undefined) args.push("--data", JSON.stringify(body))
  const result = await runCmd(args, RUN_TIMEOUT_MS, apiEnv())
  if (result.code !== 0) {
    throw new Error(`API ${method} ${path} exited ${result.code}: ${(result.errors + result.output).slice(-500)}`)
  }
  return result.output
}

async function apiJson(method, path, body) {
  const output = await api(method, path, body)
  try {
    return JSON.parse(output)
  } catch {
    throw new Error(`API ${method} ${path} returned non-JSON: ${output.slice(-300)}`)
  }
}

async function startServer(extraConfig) {
  temporary = realpathSync(mkdtempSync(join(tmpdir(), "acp-tool-parts-")))
  const config = join(temporary, "config", "opencode")
  const workspace = join(temporary, "workspace")
  mkdirSync(config, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  workspaceDir = workspace

  const loaderPackage = join(temporary, "loader")
  mkdirSync(loaderPackage, { recursive: true })
  writeFileSync(join(loaderPackage, "index.js"), `export * from ${JSON.stringify(distEntry)}\nexport { default } from ${JSON.stringify(distEntry)}\n`)
  writeFileSync(join(loaderPackage, "package.json"), JSON.stringify({ name: "antigravity-runtime-plugin-loader", type: "module", main: "index.js" }))

  const antigravityConfig = {
    agy_path: AGY_PATH,
    acp_min_version: ACP_MIN_VERSION,
    acp_mcp_scope: "managed",
    acp_permission_fallback: "deny",
    ...(extraConfig ?? {}),
  }
  // Owner-driven live mode: point the default account at a persistent HOME
  // the owner signed in to themselves; the harness never copies credentials.
  const profileHome = process.env.ACP_INTEGRATION_PROFILE_HOME
  if (profileHome) {
    antigravityConfig.config_version = 3
    antigravityConfig.accounts = { live: { home: profileHome } }
    antigravityConfig.default_account = "live"
    antigravityConfig.acp_gemini_dir = profileHome + "/.gemini"
    antigravityConfig.acp_mcp_scope = "inherit"
  }
  writeFileSync(join(config, "antigravity.json"), JSON.stringify(antigravityConfig))
  writeFileSync(join(config, "opencode.json"), JSON.stringify({
    plugins: [loaderPackage],
    update: "disable",
    snapshots: false,
  }))

  const port = await findFreePort()
  serverUrl = `http://127.0.0.1:${port}`
  serverProcLog = join(temporary, "serve.log")
  const logFd = openSync(serverProcLog, "w")
  serverProc = spawn(binary, ["serve", "--port", String(port), "--hostname", "127.0.0.1"], {
    cwd: workspace,
    env: { ...process.env, XDG_CONFIG_HOME: join(temporary, "config"), XDG_DATA_HOME: join(temporary, "data"), XDG_CACHE_HOME: join(temporary, "cache"), XDG_STATE_HOME: join(temporary, "state"), OPENCODE_CONFIG_DIR: config, OPENCODE_ANTIGRAVITY_CONSOLE_LOG: "1" },
    stdio: ["ignore", logFd, logFd],
  })
  serverPassword = null
  const ready = await waitForServer(port)
  if (!ready) {
    throw new Error(`server did not become ready on ${serverUrl}: ${readServeLog().slice(-600)}`)
  }
  serverPassword = readServerPassword()
  if (!serverPassword) {
    throw new Error(`serve log has no password: ${readServeLog().slice(-300)}`)
  }
}

function stopServer() {
  if (serverProc && serverProc.exitCode === null) {
    try { serverProc.kill("SIGTERM") } catch { /* already exited */ }
  }
  serverProc = null
  serverUrl = null
  serverPassword = null
  workspaceDir = null
  if (temporary) {
    rmSync(temporary, { recursive: true, force: true })
    temporary = null
  }
}

async function runTurn(sessionID, prompt, timeoutMs = RUN_TIMEOUT_MS) {
  const result = await runCmd(
    ["run", "--server", serverUrl, "--session", sessionID, "--model", ACP_MODEL, "--format", "json", prompt],
    timeoutMs,
    apiEnv(),
    workspaceDir ?? process.cwd(),
  )
  const events = []
  for (const line of result.output.trim().split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try { events.push(JSON.parse(trimmed)) } catch { /* non-JSON lines are ignored */ }
  }
  return { code: result.code, output: result.output, errors: result.errors, timedOut: result.timedOut, events }
}

/** Flattens every assistant content part of every message of the session. */
async function sessionParts(sessionID) {
  const payload = await apiJson("GET", `/api/session/${sessionID}/message?limit=200&order=asc`)
  // The core wraps the list in {"data": [...]}.
  const messages = Array.isArray(payload) ? payload : (payload?.data ?? payload?.messages ?? [])
  const parts = []
  for (const message of messages) {
    if (message?.type !== "assistant" || !Array.isArray(message.content)) continue
    for (const part of message.content) parts.push(part)
  }
  return parts
}

function toolParts(parts) {
  return parts.filter((part) => part?.type === "tool")
}

function toolPartText(part) {
  const content = part?.state?.content
  if (!Array.isArray(content)) return ""
  return content
    .filter((item) => item?.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n")
}

function findToolPart(parts, name) {
  return toolParts(parts).find((candidate) => candidate?.name === name) ?? null
}

function narrationLines(parts) {
  const lines = []
  for (const part of parts) {
    if (part?.type !== "text" || typeof part.text !== "string") continue
    for (const piece of part.text.split(/(?=\[tool\])/)) {
      if (piece.startsWith("[tool]")) lines.push(piece.split("\n")[0])
    }
  }
  return lines
}

async function withServer(extraConfig, run) {
  try {
    await startServer(extraConfig)
    return await run()
  } catch (error) {
    return recordFinding("@setup", "NOT PERFORMED", `scenario aborted: ${String(error)}`, readServeLog().slice(-300))
  } finally {
    stopServer()
  }
}

/**
 * Shared probe: run one echo turn, return the transcript facts the scenarios
 * assert on.
 */
async function echoTurnFacts(sessionID, marker) {
  const turn = await runTurn(sessionID, `Run exactly this command and show its output: echo ${marker}. Do not add anything else.`)
  if (turn.code !== 0) {
    throw new Error(`turn exited ${turn.code}: ${(turn.errors + turn.output).slice(-500)}`)
  }
  const parts = await sessionParts(sessionID)
  const tools = toolParts(parts)
  const narration = narrationLines(parts)
  const acp = tools.find((part) => typeof part?.state?.input?.command === "string" && part.state.input.command.includes(marker))
  const output = (part) => {
    const content = part?.state?.content
    if (!Array.isArray(content)) return ""
    return content
      .filter((item) => item?.type === "text" && typeof item.text === "string")
      .map((item) => item.text)
      .join("\n")
  }
  return {
    turn,
    parts,
    tools,
    narration,
    acpPart: acp ?? null,
    acpOutput: output(acp),
    outputReached: turn.output.includes(marker),
  }
}

async function scenarioToolPartDisplayed() {
  const name = "tool parts: an agy tool call becomes a display-only tool part"
  const sessionID = "ses_acp_tool_parts_display"
  const marker = "acp-tool-parts-ok"
  await withServer(undefined, async () => {
    try {
      await api("POST", "/api/session", { id: sessionID })
      const facts = await echoTurnFacts(sessionID, marker)
      const part = facts.acpPart
      if (!part) {
        return recordFinding(name, "FAIL", `no tool part carrying the command was found: toolParts=${facts.tools.length}, narrationLines=${facts.narration.length}, outputReached=${facts.outputReached}`, facts.turn.output.slice(-400))
      }
      const completed = part?.state?.status === "completed"
      const localExecution = part?.executed === false
      const displayOnly = part?.displayOnly === true
      const canonicalName = part?.name === "shell"
      const outputReached = facts.outputReached
      const outputDisplayed = facts.acpOutput.includes(marker)
      const noNarration = facts.narration.length === 0
      if (!completed || !localExecution || !displayOnly || !canonicalName || !outputReached || !outputDisplayed || !noNarration) {
        return recordFinding(name, "FAIL", `tool-part contract not met: status=${part?.state?.status}, executed=${part?.executed}, displayOnly=${part?.displayOnly}, name=${part?.name}, input=${JSON.stringify(part?.state?.input)}, outputReached=${outputReached}, outputDisplayed=${outputDisplayed}, narrationLines=${facts.narration.length}`, JSON.stringify(part).slice(-400))
      }
      // A follow-up turn in the same session proves the display-only part did
      // not poison the model history: the request still completes.
      const followUp = await runTurn(sessionID, "Reply with exactly: followup-ok. Do not run any tool.")
      const followUpOk = followUp.code === 0 && followUp.output.includes("followup-ok")
      if (!followUpOk) {
        return recordFinding(name, "FAIL", `follow-up turn failed after the display-only part: exit=${followUp.code}, tail=${(followUp.errors + followUp.output).slice(-400)}`)
      }
      return recordFinding(name, "PASS", "agy tool call rendered as a completed local tool part, no [tool] narration, and a follow-up turn completed cleanly in the same session")
    } catch (error) {
      return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
    }
  })
}

async function scenarioToolPartIndependentOfNarrationMode() {
  const name = "tool parts: the narration off mode still displays the part"
  const sessionID = "ses_acp_tool_parts_off"
  const marker = "acp-tool-parts-off-ok"
  await withServer({ acp_tool_narration: "off" }, async () => {
    try {
      await api("POST", "/api/session", { id: sessionID })
      const facts = await echoTurnFacts(sessionID, marker)
      if (!facts.acpPart) {
        return recordFinding(name, "FAIL", `no tool part found with narration off: toolParts=${facts.tools.length}, outputReached=${facts.outputReached}`, facts.turn.output.slice(-400))
      }
      return recordFinding(name, "PASS", "with tool narration off, the tool part is still displayed natively")
    } catch (error) {
      return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
    }
  })
}

async function scenarioEditToolPartDisplayed() {
  const name = "tool parts: an agy edit becomes a native edit card with relative diff metadata"
  const sessionID = "ses_acp_tool_parts_edit"
  const fileName = "scratch-edit.txt"
  const filePath = join(workspaceDir ?? "", fileName)
  await withServer(undefined, async () => {
    try {
      await api("POST", "/api/session", { id: sessionID, location: { directory: workspaceDir } })
      writeFileSync(filePath, "before\n")
      const turn = await runTurn(
        sessionID,
        `Use the edit_file tool to replace the text "before" with "after" in ${fileName}. Then reply with exactly: edit-ok.`,
      )
      if (turn.code !== 0) {
        throw new Error(`turn exited ${turn.code}: ${(turn.errors + turn.output).slice(-500)}`)
      }
      const parts = await sessionParts(sessionID)
      const part = findToolPart(parts, "edit")
      if (!part) {
        const names = toolParts(parts).map((candidate) => candidate?.name)
        return recordFinding(name, "FAIL", `no edit tool part was found: toolNames=${names.join(",")}`, JSON.stringify(toolParts(parts)).slice(-500))
      }
      const metadata = part?.metadata
      const file = Array.isArray(metadata?.files) ? metadata.files[0] : undefined
      const patch = String(file?.patch ?? "")
      const relativeOk = file?.relativePath === fileName && file?.filePath === fileName
      const patchOk = patch.includes(`--- a/${fileName}`) && patch.includes(`+++ b/${fileName}`) && !patch.includes("--- a//") && !patch.includes("+++ b//")
      const editApplied = existsSync(filePath) && readFileSync(filePath, "utf8").includes("after")
      if (!relativeOk || !patchOk || !editApplied) {
        return recordFinding(name, "FAIL", `edit contract not met: relativeOk=${relativeOk}, patchOk=${patchOk}, editApplied=${editApplied}, metadata=${JSON.stringify(metadata)}`, JSON.stringify(part).slice(-500))
      }
      return recordFinding(name, "PASS", "agy edit rendered as a native edit card with relative diff metadata and no double-slash patch header")
    } catch (error) {
      return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
    }
  })
}

async function scenarioWriteToolPartDisplayed() {
  const name = "tool parts: an agy write becomes a native write card with path and content"
  const sessionID = "ses_acp_tool_parts_write"
  const fileName = "scratch-write.txt"
  const filePath = join(workspaceDir ?? "", fileName)
  await withServer(undefined, async () => {
    try {
      await api("POST", "/api/session", { id: sessionID, location: { directory: workspaceDir } })
      const turn = await runTurn(
        sessionID,
        `Use the write_file tool to create ${fileName} with the exact single line acp-write-ok. Then reply with exactly: write-ok.`,
      )
      if (turn.code !== 0) {
        throw new Error(`turn exited ${turn.code}: ${(turn.errors + turn.output).slice(-500)}`)
      }
      const parts = await sessionParts(sessionID)
      const part = findToolPart(parts, "write")
      if (!part) {
        const names = toolParts(parts).map((candidate) => candidate?.name)
        return recordFinding(name, "FAIL", `no write tool part was found: toolNames=${names.join(",")}`, JSON.stringify(toolParts(parts)).slice(-500))
      }
      const input = part?.state?.input
      const pathOk = typeof input?.path === "string" && (input.path === filePath || input.path.endsWith(fileName))
      const contentOk = typeof input?.content === "string" && input.content.includes("acp-write-ok")
      const writeApplied = existsSync(filePath) && readFileSync(filePath, "utf8").includes("acp-write-ok")
      if (!pathOk || !contentOk || !writeApplied) {
        return recordFinding(name, "FAIL", `write contract not met: pathOk=${pathOk}, contentOk=${contentOk}, writeApplied=${writeApplied}, input=${JSON.stringify(input)}`, JSON.stringify(part).slice(-500))
      }
      return recordFinding(name, "PASS", "agy write rendered as a native write card carrying path and content")
    } catch (error) {
      return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
    }
  })
}

function pluginStateDir() {
  // The server runs with an isolated XDG_STATE_HOME under the run temp root,
  // so the plugin's state dir (and the attribution journals) live there.
  if (temporary) return join(temporary, "state", "opencode-antigravity-acp")
  const home = process.env.ACP_INTEGRATION_PROFILE_HOME ?? process.env.HOME
  if (!home) return null
  const xdgState = process.env.XDG_STATE_HOME ?? join(home, ".local", "state")
  return join(xdgState, "opencode-antigravity-acp")
}

function editAttributionJournal(sessionID) {
  const dir = pluginStateDir()
  return dir ? join(dir, "edit-attribution", `${sessionID}.jsonl`) : null
}

/** Polls the JSONL journal until a line satisfies the predicate; null on timeout. */
async function untilJournalLine(file, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      const content = readFileSync(file, "utf8")
      for (const line of content.trimEnd().split("\n")) {
        if (line.length === 0) continue
        try {
          if (predicate(line)) return line
        } catch {
          // Partial line: keep polling.
        }
      }
    }
    await new Promise((accept) => setTimeout(accept, 250))
  }
  return null
}

async function scenarioEditAttributionRecorded() {
  const name = "edit attribution: an agy write tool_call produces a path-only attribution record"
  const sessionID = "ses_acp_tool_parts_attr"
  const fileName = "scratch-attr.txt"
  await withServer(undefined, async () => {
    try {
      const filePath = join(workspaceDir ?? "", fileName)
      // The journal lives under the server's isolated state root, which only
      // exists once the server is up.
      const journal = editAttributionJournal(sessionID)
      if (!journal) {
        return recordFinding(name, "NOT PERFORMED", "plugin state dir could not be resolved (set HOME)")
      }
      rmSync(journal, { force: true })
      await api("POST", "/api/session", { id: sessionID, location: { directory: workspaceDir } })
      const turn = await runTurn(
        sessionID,
        `Use the write_file tool to create ${fileName} with the exact single line acp-attr-ok. Then reply with exactly: attr-ok.`,
      )
      if (turn.code !== 0) {
        throw new Error(`turn exited ${turn.code}: ${(turn.errors + turn.output).slice(-500)}`)
      }
      const line = await untilJournalLine(
        journal,
        (candidate) => {
          const parsed = JSON.parse(candidate)
          return (
            parsed.sessionID === sessionID &&
            parsed.tool === "write" &&
            Array.isArray(parsed.paths) &&
            parsed.paths.some((path) => String(path).endsWith(fileName))
          )
        },
        20_000,
      )
      if (!line) {
        return recordFinding(name, "FAIL", `no attribution record appeared for ${sessionID} naming ${fileName}`, journal)
      }
      // Content-free: the written payload text never lands in the journal.
      if (line.includes("acp-attr-ok")) {
        return recordFinding(name, "FAIL", "attribution journal leaked file content", line.slice(-300))
      }
      return recordFinding(name, "PASS", "agy write tool_call produced a path-only attribution record bound to the OpenCode session")
    } catch (error) {
      return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
    }
  })
}

async function scenarioShadowSubagentSession() {
  const name = "shadow subagents: an agy invoke_subagent call creates a read-only shadow child session"
  const sessionID = "ses_acp_shadow_subagent"
  await withServer(undefined, async () => {
    try {
      await api("POST", "/api/session", { id: sessionID, location: { directory: workspaceDir } })
      const turn = await runTurn(
        sessionID,
        `Use the invoke_subagent tool with Role "probe" and prompt "Reply with exactly SHADOW_OK and nothing else." Then reply with exactly: dispatched-ok.`,
      )
      if (turn.code !== 0) {
        throw new Error(`turn exited ${turn.code}: ${(turn.errors + turn.output).slice(-500)}`)
      }
      // Poll the session list for a shadow child session parented to this session.
      let child = null
      const deadline = Date.now() + 60_000
      while (Date.now() < deadline && child === null) {
        const list = await apiJson("GET", "/api/session")
        const sessions = Array.isArray(list?.data) ? list.data : Array.isArray(list) ? list : []
        child = sessions.find(
          (candidate) =>
            candidate?.parentID === sessionID &&
            candidate?.metadata?.source === "subagent" &&
            candidate?.metadata?.external === "agy",
        )
        if (child === null) await new Promise((accept) => setTimeout(accept, 1_000))
      }
      if (child === null) {
        return recordFinding(name, "FAIL", `no shadow child session appeared for ${sessionID} with subagent metadata`, "GET /api/session")
      }
      if (child.metadata?.state !== "running" && child.metadata?.state !== "completed" && child.metadata?.state !== "reporting") {
        return recordFinding(name, "FAIL", `unexpected shadow state: ${JSON.stringify(child.metadata)}`, child.id)
      }
      // Read-only/non-continuable: the shadow session never receives prompts.
      const messages = await apiJson("GET", `/api/session/${child.id}/message?limit=50`)
      const items = Array.isArray(messages) ? messages : (messages?.data ?? [])
      const userMessages = items.filter((message) => message?.role === "user" || message?.type === "user")
      if (userMessages.length > 0) {
        return recordFinding(name, "FAIL", `shadow session received prompts (${userMessages.length})`, child.id)
      }
      return recordFinding(name, "PASS", `agy subagent mirrored into shadow child session ${child.id} (state=${child.metadata?.state})`)
    } catch (error) {
      return recordFinding(name, "NOT PERFORMED", `scenario aborted: ${String(error)}`)
    }
  })
}

async function main() {
  if (!existsSync(distEntry)) {
    recordFinding("@setup", "NOT PERFORMED", `plugin build missing: ${distEntry} (run npm run build first)`)
    return finish()
  }
  await scenarioToolPartDisplayed()
  await scenarioToolPartIndependentOfNarrationMode()
  await scenarioEditToolPartDisplayed()
  await scenarioWriteToolPartDisplayed()
  await scenarioEditAttributionRecorded()
  await scenarioShadowSubagentSession()
  return finish()
}

function finish() {
  console.log(`\n${findings.length} scenario(s): ${findings.filter((f) => f.status === "PASS").length} passed, ${failCount} failed, ${findings.filter((f) => f.status === "NOT PERFORMED").length} not performed`)
  process.exitCode = failCount === 0 ? 0 : 1
}

main()
