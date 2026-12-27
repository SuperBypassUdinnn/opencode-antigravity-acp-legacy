// Purpose: Deid activation gate: integration flag plus vault detection, then
// provision the hooks bundle and build the host engine fail-closed.
// Data & Logic Flow: createDeidActivation returns null when integration is off
// or detectVault finds no vault; throws DeidActivationError when shim
// resolution, gemini root resolution, or provisioning fail; in strict mode it
// bakes the resolved media/deny lists into the hooks bundle and composes the
// inbound restore-and-scan transform with cross-chunk hold-back.
// Key Components: createDeidActivation, DeidActivation

import { join } from "node:path"

import { createHostEngine, detectVault, type DeidHostEngine } from "./engine-host"
import { resolveGeminiRoot, provisionHooksBundle, resolveShimJsPath } from "./provision"
import { transformOutboundContents, transformOutboundSystemPrompt } from "./outbound"
import { createChunkRestorer, transformInboundUpdate, transformInboundUpdateWith } from "./inbound"
import { createDeidScanner } from "./scan"
import { DEFAULT_STRICT_MEDIA_EXTENSIONS, resolveStrictMediaList } from "./strict-settings"
import { createStrictWatch } from "./strict-watch"
import type { DeidEngine } from "./transform"
import type { DeidCapabilities } from "./contract"
import type { AcpUpdate } from "../acp/types"
import type { GeminiContent } from "../acp/session-map"

export interface DeidActivation {
  transformOutbound(systemPrompt: string | undefined, contents: GeminiContent[]): {
    systemPrompt: string | undefined
    contents: GeminiContent[]
  }
  transformInbound(update: AcpUpdate): AcpUpdate
  postTurn(): void
  capabilities(): DeidCapabilities
}

export function createDeidActivation(opts: {
  integrationEnabled: boolean
  mode: "partial" | "strict"
  profileHome: string
  explicitGeminiDir: string
  mcpScope: string
  hostStateFile: string
  shimJsPath?: string
  strict?: {
    mediaExtensions?: readonly string[]
    denyTools?: readonly string[]
  }
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
}): DeidActivation | null {
  if (!opts.integrationEnabled) {
    return null
  }
  const vaultPath = detectVault()
  if (vaultPath === null) {
    return null
  }
  // Fail-closed: any provisioning failure throws before the stack is usable and
  // leaves no partial bundle state that later reads as active.
  const shimJsPath = opts.shimJsPath ?? resolveShimJsPath(import.meta.url)
  const geminiRoot = resolveGeminiRoot({
    explicitGeminiDir: opts.explicitGeminiDir,
    mcpScope: opts.mcpScope,
  })
  const dataDir = join(geminiRoot, "antigravity-cli", "plugin_data", "deid-adapter")
  const isStrict = opts.mode === "strict"
  const strictMedia = isStrict
    ? resolveStrictMediaList(opts.strict?.mediaExtensions ?? DEFAULT_STRICT_MEDIA_EXTENSIONS)
    : { list: [] as readonly string[], source: "off" as const }
  const strictDenyTools = isStrict ? [...(opts.strict?.denyTools ?? [])] : []
  const provisioned = provisionHooksBundle({
    geminiRoot,
    shimJsPath,
    vaultPath,
    dataDir,
    mediaExtensions: strictMedia.list,
    denyTools: strictDenyTools,
  })
  const watch = isStrict
    ? createStrictWatch({
        heartbeatPath: provisioned.heartbeatPath,
        onDiagnostic: (message) => opts.onDiagnostic?.("warn", message),
      })
    : null
  const shimStateFiles = [join(dataDir, "state.jsonl")]
  const host: DeidHostEngine = createHostEngine({
    vaultPath,
    hostStateFile: opts.hostStateFile,
    shimStateFiles,
  })

  function transformOutbound(
    systemPrompt: string | undefined,
    contents: GeminiContent[],
  ): { systemPrompt: string | undefined; contents: GeminiContent[] } {
    host.mergeShimStates()
    const engine = host.engine()
    const maskedSystem =
      systemPrompt === undefined ? undefined : transformOutboundSystemPrompt(engine, systemPrompt)
    const maskedContents = transformOutboundContents(engine, contents)
    return { systemPrompt: maskedSystem, contents: maskedContents }
  }

  let scanFailureReported = false
  function reportScanFailure(): void {
    if (scanFailureReported) return
    scanFailureReported = true
    opts.onDiagnostic?.(
      "warn",
      "deid strict: inbound scanner failed; degraded to restore-only for this session",
    )
  }

  let cachedEngine: DeidEngine | null = null
  let cachedScanner: ReturnType<typeof createDeidScanner> | null = null
  function getScanner(): ReturnType<typeof createDeidScanner> {
    const engine = host.engine()
    if (cachedScanner === null || cachedEngine !== engine) {
      cachedEngine = engine
      cachedScanner = createDeidScanner(engine, host.customPrefixes, reportScanFailure)
    }
    return cachedScanner
  }

  const chunkRestorers = new Map<string, ReturnType<typeof createChunkRestorer>>()
  function getChunkRestorer(sessionId: string, kind: string): ReturnType<typeof createChunkRestorer> {
    const key = `${sessionId}\0${kind}`
    let restorer = chunkRestorers.get(key)
    if (restorer === undefined) {
      restorer = createChunkRestorer((text) => getScanner().restoreAndScan(text))
      chunkRestorers.set(key, restorer)
    }
    return restorer
  }

  function transformInbound(update: AcpUpdate): AcpUpdate {
    if (!isStrict) {
      return transformInboundUpdate(host.engine(), update)
    }
    const kind = String(update.update["sessionUpdate"] ?? "")
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      return transformInboundUpdateWith(update, (text) => getChunkRestorer(update.sessionId, kind).push(text))
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      watch?.toolCallSeen()
      return transformInboundUpdateWith(update, (text) => getScanner().restoreAndScan(text))
    }
    return update
  }

  function postTurn(): void {
    if (watch === null) {
      return
    }
    chunkRestorers.clear()
    watch.postTurn()
  }

  function capabilities(): DeidCapabilities {
    if (isStrict) {
      return {
        outboundMask: true,
        inboundDisplay: true,
        toolArgRestore: true,
        toolResultMask: true,
        mode: "strict",
        denyRulesArmed: true,
        inboundScanActive: true,
      }
    }
    return {
      outboundMask: true,
      inboundDisplay: true,
      toolArgRestore: true,
      toolResultMask: true,
      mode: "partial",
      denyRulesArmed: false,
      inboundScanActive: false,
    }
  }

  return { transformOutbound, transformInbound, postTurn, capabilities }
}
