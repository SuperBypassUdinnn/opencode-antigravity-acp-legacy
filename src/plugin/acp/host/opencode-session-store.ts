// Purpose: Implements SessionStore over OpencodeStorage, namespacing ACP session records under acp/session/<namespace>/<keyID> with legacy unkeyed-record migration.
// Data & Logic Flow: save, load, and readRecord key by keyID under the namespace prefix; load falls back to the legacy unkeyed path, re-saves keyed, removes the legacy path; invalid versions are ignored.
// Key Components: createOpencodeSessionStore, OpencodeStorage, AcpSessionRecord, decodeRecord, legacy migration, ACP_SESSION_STORAGE_PREFIX.

import type { AcpCheckpoint, AcpSessionRecord, SessionStore } from "../ports"

/**
 * Storage key prefix for persisted ACP session records, scoped by namespace so
 * each profile stores its records under `acp/session/<namespace>/`.
 */
const ACP_SESSION_STORAGE_PREFIX = "acp/session/"

export interface OpencodeStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

function decodeCheckpoints(raw: unknown): AcpCheckpoint[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const checkpoints: AcpCheckpoint[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const cp = item as Partial<AcpCheckpoint>
    if (typeof cp.agySessionID !== "string" || !Array.isArray(cp.fingerprints)) continue
    checkpoints.push({
      agySessionID: cp.agySessionID,
      fingerprints: cp.fingerprints.filter((entry): entry is string => typeof entry === "string"),
      ...(cp.fingerprintVersion === 1 || cp.fingerprintVersion === 2
        ? { fingerprintVersion: cp.fingerprintVersion }
        : {}),
    })
  }
  return checkpoints.length > 0 ? checkpoints : undefined
}

function decodePendingPruneSessionIDs(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const ids = raw.filter((id): id is string => typeof id === "string" && id.length > 0)
  return ids.length > 0 ? ids : undefined
}

/** Decode a stored record, re-keying it to `keyID` and recording `openCodeSessionID`. */
function decodeRecord(
  raw: unknown,
  keyID: string,
  openCodeSessionID?: string,
): AcpSessionRecord | undefined {
  const record = raw as Partial<AcpSessionRecord>
  if (record.v !== 1) return undefined
  if (typeof record.agySessionID !== "string") return undefined
  const checkpoints = decodeCheckpoints(record.checkpoints)
  const pendingPruneSessionIDs = decodePendingPruneSessionIDs(record.pendingPruneSessionIDs)
  return {
    v: 1,
    keyID: record.keyID ?? keyID,
    openCodeSessionID: openCodeSessionID ?? (record.openCodeSessionID ?? keyID),
    agySessionID: record.agySessionID,
    modelID: record.modelID ?? "",
    fingerprints: Array.isArray(record.fingerprints) ? record.fingerprints : [],
    ...(record.fingerprintVersion === 1 || record.fingerprintVersion === 2
      ? { fingerprintVersion: record.fingerprintVersion }
      : {}),
    ...(checkpoints !== undefined ? { checkpoints } : {}),
    ...(pendingPruneSessionIDs !== undefined ? { pendingPruneSessionIDs } : {}),
    mcpServers: Array.isArray(record.mcpServers) ? record.mcpServers : [],
    mcpSignature: record.mcpSignature ?? "",
    updatedAt: record.updatedAt ?? new Date(0).toISOString(),
  }
}

/** Extract the OpenCode session id from a primary key id, e.g. `primary:ses_1` -> `ses_1`. */
function primaryOpenCodeSessionID(keyID: string): string | undefined {
  return keyID.startsWith("primary:") ? keyID.slice("primary:".length) : undefined
}

// Read a single record from storage, re-keying it to `recordKeyID` and
// recording `openCodeSessionID`. Returns undefined when absent or invalid.
async function readRecord(
  storage: OpencodeStorage,
  prefix: string,
  keyID: string,
  recordKeyID?: string,
  openCodeSessionID?: string,
): Promise<AcpSessionRecord | undefined> {
  const raw = await storage.get(`${prefix}${keyID}`)
  if (!raw || typeof raw !== "object") return undefined
  return decodeRecord(raw, recordKeyID ?? keyID, openCodeSessionID)
}

export function createOpencodeSessionStore(storage: OpencodeStorage, namespace: string = "default"): SessionStore {
  const prefix = `${ACP_SESSION_STORAGE_PREFIX}${namespace}/`
  return {
    async load(keyID) {
      const keyed = await readRecord(storage, prefix, keyID)
      if (keyed !== undefined) return keyed
      // N-1: migrate legacy records persisted at the old unkeyed path
      // `acp/session/<namespace>/<openCodeSessionID>` for primary keys. A
      // legacy record is re-saved under its key id and the legacy path is
      // removed, so existing sessions are not stranded, lost, or duplicated.
      const legacySessionID = primaryOpenCodeSessionID(keyID)
      if (legacySessionID !== undefined) {
        const migrated = await readRecord(storage, prefix, legacySessionID, keyID, legacySessionID)
        if (migrated !== undefined) {
          try {
            await storage.set(`${prefix}${keyID}`, migrated)
          } catch {
            // Ignore: the legacy record remains loadable next time.
          }
          try {
            await storage.remove(`${prefix}${legacySessionID}`)
          } catch {
            // Ignore: best-effort cleanup of the legacy path.
          }
          return migrated
        }
      }
      return undefined
    },
    async save(record) {
      await storage.set(`${prefix}${record.keyID}`, record)
    },
    async remove(keyID) {
      await storage.remove(`${prefix}${keyID}`)
    },
  }
}
