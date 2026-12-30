// Purpose: Shadow external child sessions for agy subagents (option 3b): correlate invoke_subagent ACP tool calls with the reporter hook journal and mirror them into read-only OpenCode child sessions with standard subagent metadata.
// Data & Logic Flow: record(observation, meta) dispatches by display name and status: a non-terminal invoke_subagent call creates a shadow child session (metadata source subagent, state running); a terminal call updates the state, then a bounded poller reads the reporter events journal for the child conversation id and the child's final send_message report, attaching the childID to the shadow metadata and posting the report into the read-only shadow session only (never queuing a synthetic wakeup into the parent session, since agy already delivers subagent completion notices directly). Every failure is a diagnostic; nothing throws; without hook evidence the shadow session degrades to start plus parent-tool completion with no fabricated output.
// Key Components: ShadowSessionHostAPI, SubagentHookEventReader, createOpencodeShadowSubagentBridge.

import { readFile } from "node:fs/promises"
import type { AcpToolCallObservation, SubagentSessionBridge } from "../ports"
import { mapToolForDisplay } from "../tool-display"

/**
 * Minimal host surface the bridge needs, structurally typed and
 * feature-detected by the caller so the plugin keeps loading on cores without
 * these APIs (mirrors the toolPart/form detection pattern).
 */
export interface ShadowSessionHostAPI {
  create(input: {
    parentID: string
    title?: string
    metadata?: Record<string, unknown>
  }): Promise<{ id: string }>
  update?(input: { sessionID: string; metadata?: Record<string, unknown> }): Promise<unknown>
  synthetic?(input: {
    sessionID: string
    text: string
    description?: string
    metadata?: Record<string, unknown>
    delivery?: string
    resume?: boolean
  }): Promise<unknown>
}

/** One parsed line of the reporter events journal. */
export interface SubagentHookEvent {
  v?: number
  kind?: string
  toolCallId?: string
  toolName?: string
  role?: string
  typeName?: string
  model?: string
  childConversationId?: string
  conversationId?: string
  recipient?: string
  message?: string
}

/** Reads and parses the events journal; tolerates absent files and partial lines. */
export async function readSubagentEvents(file: string | undefined): Promise<SubagentHookEvent[]> {
  if (file === undefined || file.length === 0) return []
  let content = ""
  try {
    content = await readFile(file, "utf8")
  } catch {
    return []
  }
  const events: SubagentHookEvent[] = []
  for (const line of content.split("\n")) {
    if (line.length === 0) continue
    try {
      const parsed = JSON.parse(line) as unknown
      if (parsed !== null && typeof parsed === "object") events.push(parsed as SubagentHookEvent)
    } catch {
      // Partial or malformed line: skip.
    }
  }
  return events
}

/** ACP statuses that settle a tool call. */
const TERMINAL_STATUSES = new Set(["completed", "failed", "error", "cancelled", "canceled"])

/**
 * Feature detection: returns the minimal host session surface the bridge
 * needs (`create` mandatory; `update`/`synthetic` optional accelerators),
 * otherwise undefined so the bridge stays disabled on older cores.
 */
export function detectShadowSessionAPI(session: unknown): ShadowSessionHostAPI | undefined {
  if (!session || typeof session !== "object") return undefined
  const candidate = session as {
    create?: unknown
    update?: unknown
    synthetic?: unknown
  }
  if (typeof candidate.create !== "function") return undefined
  const api: ShadowSessionHostAPI = {
    create: candidate.create as ShadowSessionHostAPI["create"],
  }
  if (typeof candidate.update === "function") {
    api.update = candidate.update as NonNullable<ShadowSessionHostAPI["update"]>
  }
  if (typeof candidate.synthetic === "function") {
    api.synthetic = candidate.synthetic as NonNullable<ShadowSessionHostAPI["synthetic"]>
  }
  return api
}

function statusOf(observation: AcpToolCallObservation): string {
  return (observation.status ?? "in_progress").toLowerCase()
}

function isTerminal(status: string): boolean {
  return TERMINAL_STATUSES.has(status)
}

function rawString(rawInput: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = rawInput?.[key]
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

interface ShadowEntry {
  parentSessionID: string
  shadowSessionID: string
  agent: string
  settled: boolean
}

export interface ShadowSubagentBridgeOptions {
  /** Feature-detected host session API; undefined disables the bridge entirely. */
  sessionApi?: ShadowSessionHostAPI
  /** Master kill switch (acp_subagent_shadow_sessions). */
  enabled?: boolean
  /** Resolves the reporter events journal for the parent OpenCode session. */
  eventsPathFor?: (openCodeSessionID: string) => Promise<string | undefined>
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
  /** Bounded correlation window after the parent tool call settles. */
  pollWindowMs?: number
  pollIntervalMs?: number
}

const DEFAULT_POLL_WINDOW_MS = 90_000
const DEFAULT_POLL_INTERVAL_MS = 1_000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * OpenCode adapter of the `SubagentSessionBridge` port (option 3b).
 *
 * Shadow child sessions are read-only and non-continuable by construction:
 * the bridge never prompts them, and execution stays owned by agy. The
 * bridge is additive to display and narration and never throws.
 */
export function createOpencodeShadowSubagentBridge(
  options: ShadowSubagentBridgeOptions,
): SubagentSessionBridge {
  const {
    sessionApi,
    enabled = true,
    eventsPathFor,
    onDiagnostic = () => {},
    pollWindowMs = DEFAULT_POLL_WINDOW_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  } = options
  const diagnostics = (message: string, fields: Record<string, unknown>): void => {
    onDiagnostic("debug", message, fields)
  }
  const shadows = new Map<string, ShadowEntry>()
  const active = enabled && sessionApi !== undefined

  async function updateMetadata(
    entry: ShadowEntry,
    patch: { state?: string; childID?: string },
  ): Promise<void> {
    if (sessionApi?.update === undefined) return
    const metadata: Record<string, unknown> = {
      source: "subagent",
      external: "agy",
      readOnly: true,
    }
    if (patch.state !== undefined) metadata.state = patch.state
    if (patch.childID !== undefined) metadata.childID = patch.childID
    metadata.agent = entry.agent
    try {
      await sessionApi.update({ sessionID: entry.shadowSessionID, metadata })
    } catch (error) {
      diagnostics("ACP: shadow subagent metadata update failed", {
        shadowSessionID: entry.shadowSessionID,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async function postSynthetic(
    sessionID: string,
    text: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    if (sessionApi?.synthetic === undefined) return
    try {
      await sessionApi.synthetic({ sessionID, text, metadata, delivery: "queue", resume: false })
    } catch (error) {
      diagnostics("ACP: shadow subagent notice failed", {
        sessionID,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /**
   * Bounded best-effort correlation after the parent tool call settles: attach
   * the child conversation id and, when the child reports back, post the report
   * into the shadow session and a compact notice line into the parent. Without
   * hook evidence the shadow session simply stays settled with no childID.
   */
  async function correlate(toolCallId: string, entry: ShadowEntry, failed: boolean): Promise<void> {
    if (failed || eventsPathFor === undefined) return
    const eventsPath = await eventsPathFor(entry.parentSessionID).catch(() => undefined)
    if (eventsPath === undefined) return
    const deadline = Date.now() + pollWindowMs
    let childID: string | undefined
    let report: string | undefined
    while (Date.now() < deadline && (childID === undefined || report === undefined)) {
      const events = await readSubagentEvents(eventsPath).catch(() => [])
      if (childID === undefined) {
        const post = events.find(
          (event) => event.kind === "post" && event.toolCallId === toolCallId && event.childConversationId !== undefined,
        )
        if (post?.childConversationId !== undefined) {
          childID = post.childConversationId
          await updateMetadata(entry, { state: "reporting", childID })
        }
      }
      if (childID !== undefined && report === undefined) {
        const message = events.find(
          (event) => event.toolName === "send_message" && event.conversationId === childID && event.message !== undefined,
        )
        if (message?.message !== undefined) report = message.message
      }
      if (childID === undefined || report === undefined) await sleep(pollIntervalMs)
    }
    if (childID === undefined) {
      diagnostics("ACP: no subagent hook evidence within the correlation window", {
        parentSessionID: entry.parentSessionID,
        toolCallId,
      })
      return
    }
    if (report !== undefined) {
      await postSynthetic(entry.shadowSessionID, report, {
        source: "subagent",
        agent: entry.agent,
        state: "completed",
        childID,
      })
    }
    // Do NOT post a queued synthetic notice into entry.parentSessionID: agy
    // already delivers its own completion notice to the parent session, and
    // OpenCode drains queued inbox items as new parent turns after idle/cancel,
    // causing duplicate turns and unnecessary quota burn.
  }

  async function handleStart(
    toolCallId: string,
    observation: AcpToolCallObservation,
    parentSessionID: string,
  ): Promise<void> {
    if (shadows.has(toolCallId)) return
    const typeName = rawString(observation.rawInput, "TypeName") ?? "self"
    const role = rawString(observation.rawInput, "Role")
    const title = clip(role !== undefined ? `${typeName} subagent: ${role}` : `${typeName} subagent`, 80)
    try {
      const created = await sessionApi!.create({
        parentID: parentSessionID,
        title,
        metadata: { source: "subagent", agent: typeName, state: "running", external: "agy", readOnly: true },
      })
      shadows.set(toolCallId, {
        parentSessionID,
        shadowSessionID: created.id,
        agent: typeName,
        settled: false,
      })
    } catch (error) {
      diagnostics("ACP: shadow subagent session creation failed", {
        parentSessionID,
        toolCallId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async function handleTerminal(
    toolCallId: string,
    observation: AcpToolCallObservation,
    parentSessionID: string,
    failed: boolean,
  ): Promise<void> {
    let entry = shadows.get(toolCallId)
    if (entry === undefined) {
      // A first observation can already be terminal; make sure the shadow
      // session exists before settling it (mirrors the tool-part gateway).
      await handleStart(toolCallId, observation, parentSessionID)
      entry = shadows.get(toolCallId)
      if (entry === undefined) return
    }
    if (entry.settled) return
    entry.settled = true
    const state = failed ? "failed" : "completed"
    await updateMetadata(entry, { state })
    try {
      await correlate(toolCallId, entry, failed)
    } finally {
      shadows.delete(toolCallId)
    }
  }

  return {
    record(observation, meta) {
      if (!active) return
      const parentSessionID = meta.openCodeSessionID
      if (parentSessionID.length === 0) return
      const name = observation.name ?? observation.title
      const spec = mapToolForDisplay(name ?? "")
      if (spec.name !== "subagent") return
      const toolCallId = observation.toolCallId
      if (toolCallId.length === 0) return
      const status = statusOf(observation)
      if (isTerminal(status)) {
        void handleTerminal(toolCallId, observation, parentSessionID, status !== "completed").catch((error: unknown) => {
          diagnostics("ACP: shadow subagent settle failed", {
            parentSessionID,
            toolCallId,
            error: error instanceof Error ? error.message : String(error),
          })
        })
        return
      }
      void handleStart(toolCallId, observation, parentSessionID).catch((error: unknown) => {
        diagnostics("ACP: shadow subagent start failed", {
          parentSessionID,
          toolCallId,
          error: error instanceof Error ? error.message : String(error),
        })
      })
    },
  }
}
