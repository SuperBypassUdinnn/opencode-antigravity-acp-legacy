// Purpose: Tests the shadow subagent session bridge: creation on invoke_subagent start, terminal state updates, bounded events correlation, parent notice, and degradation without hook evidence or host APIs.
// Data & Logic Flow: record() is fire-and-forget; tests use small poll windows and await settle helpers.
// Key Components: createOpencodeShadowSubagentBridge, detectShadowSessionAPI, readSubagentEvents.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { AcpToolCallObservation } from "../ports"
import {
  createOpencodeShadowSubagentBridge,
  detectShadowSessionAPI,
  readSubagentEvents,
  type ShadowSessionHostAPI,
  type SubagentHookEvent,
} from "./opencode-shadow-subagent"

function invokeObservation(overrides: Partial<AcpToolCallObservation> = {}): AcpToolCallObservation {
  return {
    toolCallId: "call_sub",
    name: "invoke_subagent",
    status: "in_progress",
    rawInput: { Role: "alpha", TypeName: "self", Model: "inherit", Prompt: "secret prompt text" },
    ...overrides,
  }
}

interface SessionRecord {
  parentID?: string
  title?: string
  metadata?: Record<string, unknown>
  updates: Array<Record<string, unknown> | undefined>
  synthetics: Array<{ sessionID: string; text: string; metadata?: Record<string, unknown> }>
}

function recordingSessionApi(): { api: ShadowSessionHostAPI; sessions: SessionRecord[] } {
  const sessions: SessionRecord[] = []
  let counter = 0
  return {
    sessions,
    api: {
      create: async (input) => {
        counter += 1
        sessions.push({ parentID: input.parentID, title: input.title, metadata: input.metadata, updates: [], synthetics: [] })
        return { id: `ses_shadow_${counter}` }
      },
      update: async (input) => {
        const record = sessions.find((candidate) => candidate !== undefined)
        sessions[sessions.length - 1]!.updates.push(input.metadata)
        void record
        return true
      },
      synthetic: async (input) => {
        sessions[sessions.length - 1]!.synthetics.push({ sessionID: input.sessionID, text: input.text, metadata: input.metadata })
        return true
      },
    },
  }
}

async function settle(ms = 30): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

describe("detectShadowSessionAPI", () => {
  it("requires create and passes optional update and synthetic through", () => {
    expect(detectShadowSessionAPI(undefined)).toBeUndefined()
    expect(detectShadowSessionAPI({})).toBeUndefined()
    expect(detectShadowSessionAPI({ create: async () => ({ id: "s" }) })).toBeDefined()
    expect(
      detectShadowSessionAPI({
        create: async () => ({ id: "s" }),
        update: async () => true,
        synthetic: async () => true,
      }),
    ).toMatchObject({ update: expect.any(Function), synthetic: expect.any(Function) })
  })
})

describe("readSubagentEvents", () => {
  it("returns an empty array for absent files and skips malformed lines", async () => {
    expect(await readSubagentEvents(undefined)).toEqual([])
    expect(await readSubagentEvents(join(tmpdir(), "does-not-exist-events.jsonl"))).toEqual([])
    const file = join(mkdtempSync(join(tmpdir(), "shadow-events-")), "events.jsonl")
    writeFileSync(file, '{"kind":"post"}\nnot-json\n')
    expect(await readSubagentEvents(file)).toEqual([{ kind: "post" }])
    rmSync(file, { force: true })
  })
})

describe("createOpencodeShadowSubagentBridge", () => {
  let eventsFile: string
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "shadow-bridge-"))
    eventsFile = join(dir, "events.jsonl")
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function writeEvents(events: SubagentHookEvent[]): void {
    writeFileSync(eventsFile, events.map((event) => `${JSON.stringify(event)}\n`).join(""))
  }

  function bridge(overrides: {
    sessionApi?: ShadowSessionHostAPI
    enabled?: boolean
    events?: string
    pollWindowMs?: number
  } = {}) {
    const recorded = recordingSessionApi()
    const instance = createOpencodeShadowSubagentBridge({
      sessionApi: "sessionApi" in overrides ? overrides.sessionApi : recorded.api,
      enabled: overrides.enabled,
      eventsPathFor: async () => overrides.events ?? eventsFile,
      onDiagnostic: () => {},
      pollWindowMs: overrides.pollWindowMs ?? 400,
      pollIntervalMs: 10,
    })
    return { instance, sessions: recorded.sessions }
  }

  it("creates a shadow child session on start with standard subagent metadata and no prompt text", async () => {
    const { instance, sessions } = bridge()
    instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })
    await settle()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.parentID).toBe("ses_parent")
    expect(sessions[0]!.title).toBe("self subagent: alpha")
    expect(sessions[0]!.metadata).toMatchObject({ source: "subagent", agent: "self", state: "running", external: "agy", readOnly: true })
    // Repeat observations are idempotent.
    instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })
    await settle()
    expect(sessions).toHaveLength(1)
  })

  it("settles the shadow session on completion and correlates child evidence and the report", async () => {
    const { instance, sessions } = bridge({ pollWindowMs: 1500 })
    instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })
    await settle()
    // Evidence lands after the parent tool call settles (probe: ACP completion
    // precedes the child finishing).
    setTimeout(() => {
      writeEvents([
        { v: 1, kind: "post", toolCallId: "call_sub", toolName: "invoke_subagent", childConversationId: "26a57d9b-f73b-4b0a-9be0-00b19c43996f" },
        { v: 1, kind: "post", toolCallId: "call_other", toolName: "send_message", conversationId: "26a57d9b-f73b-4b0a-9be0-00b19c43996f", recipient: "root", message: "SUBAGENT_OK report" },
      ])
    }, 40)
    instance.record(invokeObservation({ status: "completed" }), { openCodeSessionID: "ses_parent" })
    await settle(400)
    const shadow = sessions[0]!
    expect(shadow.updates.some((metadata) => metadata?.state === "reporting" && metadata?.childID === "26a57d9b-f73b-4b0a-9be0-00b19c43996f")).toBe(true)
    const report = shadow.synthetics.find((notice) => notice.sessionID === "ses_shadow_1")
    expect(report?.text).toBe("SUBAGENT_OK report")
    // Parent must NOT receive a queued synthetic wakeup (prevents duplicate turns / quota burn).
    expect(shadow.synthetics.find((candidate) => candidate.sessionID === "ses_parent")).toBeUndefined()
  }, 5_000)

  it("degrades without hook evidence: completed metadata, no synthetic, no fabrication", async () => {
    const { instance, sessions } = bridge({ pollWindowMs: 60 })
    instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })
    await settle()
    instance.record(invokeObservation({ status: "completed" }), { openCodeSessionID: "ses_parent" })
    await settle(200)
    const shadow = sessions[0]!
    expect(shadow.updates.some((metadata) => metadata?.state === "completed")).toBe(true)
    expect(shadow.synthetics).toHaveLength(0)
    expect(existsSync(eventsFile)).toBe(false)
  }, 5_000)

  it("marks failures without correlation", async () => {
    const { instance, sessions } = bridge()
    instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })
    await settle()
    instance.record(invokeObservation({ status: "failed" }), { openCodeSessionID: "ses_parent" })
    await settle(80)
    expect(sessions[0]!.updates.some((metadata) => metadata?.state === "failed" && metadata?.readOnly === true)).toBe(true)
    expect(sessions[0]!.updates.some((metadata) => metadata?.source === "subagent" && metadata?.external === "agy")).toBe(true)
    expect(sessions[0]!.synthetics).toHaveLength(0)
  })

  it("creates and settles the shadow session when the first observation is already terminal", async () => {
    const { instance, sessions } = bridge({ pollWindowMs: 60 })
    instance.record(invokeObservation({ status: "completed" }), { openCodeSessionID: "ses_parent" })
    await settle(200)
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.updates.some((metadata) => metadata?.state === "completed")).toBe(true)
  }, 5_000)

  it("ignores non-subagent tools and empty sessions", async () => {
    const { instance, sessions } = bridge()
    instance.record(invokeObservation({ name: "run_command", rawInput: { CommandLine: "echo hi" } }), { openCodeSessionID: "ses_parent" })
    instance.record(invokeObservation(), { openCodeSessionID: "" })
    await settle()
    expect(sessions).toHaveLength(0)
  })

  it("stays silent when disabled or without a session API", async () => {
    const disabled = bridge({ enabled: false })
    disabled.instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })
    await settle()
    expect(disabled.sessions).toHaveLength(0)

    const noApi = bridge({ sessionApi: undefined })
    noApi.instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })
    await settle()
    expect(noApi.sessions).toHaveLength(0)
  })

  it("survives host API failures without throwing", async () => {
    const failing: ShadowSessionHostAPI = {
      create: async () => {
        throw new Error("create boom")
      },
    }
    const { instance } = bridge({ sessionApi: failing })
    expect(() => instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })).not.toThrow()
    await settle()
  })

  it("caps the shadow title length", async () => {
    const { instance, sessions } = bridge()
    instance.record(
      invokeObservation({ rawInput: { Role: "r".repeat(200), TypeName: "self" } }),
      { openCodeSessionID: "ses_parent" },
    )
    await settle()
    expect((sessions[0]!.title ?? "").length).toBeLessThanOrEqual(80)
  })
})

describe("shadow bridge with update and synthetic absent", () => {
  it("creates the session and skips metadata and notices without throwing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shadow-minimal-"))
    const eventsFile = join(dir, "events.jsonl")
    const created: Array<string | undefined> = []
    const api: ShadowSessionHostAPI = {
      create: async (input) => {
        created.push(input.parentID)
        return { id: "ses_shadow_min" }
      },
    }
    const instance = createOpencodeShadowSubagentBridge({
      sessionApi: api,
      eventsPathFor: async () => eventsFile,
      pollWindowMs: 50,
      pollIntervalMs: 5,
    })
    instance.record(invokeObservation(), { openCodeSessionID: "ses_parent" })
    await settle()
    instance.record(invokeObservation({ status: "completed" }), { openCodeSessionID: "ses_parent" })
    await settle(150)
    expect(created).toEqual(["ses_parent"])
    rmSync(dir, { recursive: true, force: true })
  }, 5_000)
})
