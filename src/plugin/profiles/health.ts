// Purpose: Persistent per-profile health store that benches a profile until explicit retry after review, backed by the OpenCode session store.
// Data & Logic Flow: createProfileHealthStore serializes read-modify-write cycles under profile/health, versions the payload, falls back to empty on malformed data, and ProfileHealthService clears benches plus session records on retryAfterReview.
// Key Components: BenchRecord, ProfileHealthStore, ProfileHealthService, createProfileHealthStore, HEALTH_KEY, HEALTH_VERSION

/**
 * Persistent per-profile health state: notice benches that stop a profile from
 * being used until an explicit retry after review.
 *
 * One versioned map is stored under the `profile/health` key of the OpenCode
 * session store. Writes are serialized per store instance so concurrent
 * read-modify-write cycles cannot clobber each other. A malformed stored value
 * falls back to an empty store.
 *
 * Benches persist across restarts and are cleared only by an explicit
 * `clearBench` (triggered by `retryAfterReview`). They are never cleared by a
 * plugin restart, a successful status probe, or clock passage. No full user
 * prompt and no raw identity is stored -- only the bench record.
 */

import type { OpencodeStorage } from "../acp/host/opencode-session-store"
import { createOpencodeSessionStore, createSharedAwareSessionStore } from "../acp/host/opencode-session-store"
import type { ProfileRuntimeManager } from "./runtime-manager"
import type { SessionProfileStore } from "./store"
import { sessionKeyId } from "../acp/ports"

type BenchKind = "tos_disabled" | "verification_required" | "license_required"

export interface BenchRecord {
  kind: BenchKind
  message: string
  appealUrl?: string
  recordedAt: string
}

export interface ProfileHealthStore {
  getBench(profileID: string): Promise<BenchRecord | undefined>
  bench(
    profileID: string,
    record: Omit<BenchRecord, "recordedAt"> & { recordedAt?: string },
  ): Promise<BenchRecord>
  clearBench(profileID: string): Promise<void>
  renameBench(
    fromID: string,
    toID: string,
    extraFromAliases?: readonly string[],
  ): Promise<boolean>
}

const HEALTH_KEY = "profile/health"
const HEALTH_VERSION = 1

interface HealthPayload {
  v: number
  benches: Record<string, BenchRecord>
}

function parseHealth(raw: unknown): Record<string, BenchRecord> {
  if (raw === null || typeof raw !== "object") {
    return {}
  }
  const record = raw as { v?: unknown; benches?: unknown }
  if (record.v !== HEALTH_VERSION) {
    return {}
  }
  const benches = record.benches
  if (benches === null || typeof benches !== "object" || Array.isArray(benches)) {
    return {}
  }
  const result: Record<string, BenchRecord> = {}
  for (const [profileID, value] of Object.entries(benches as Record<string, unknown>)) {
    if (value !== null && typeof value === "object" && typeof (value as { kind?: unknown }).kind === "string") {
      result[profileID] = value as BenchRecord
    }
  }
  return result
}

/**
 * Create a persistent health store backed by the OpenCode session store.
 */
export function createProfileHealthStore(storage: OpencodeStorage): ProfileHealthStore {
  let writeChain: Promise<unknown> = Promise.resolve()

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = writeChain.then(fn)
    writeChain = next.catch(() => undefined)
    return next
  }

  async function readBenches(): Promise<Record<string, BenchRecord>> {
    const raw = await storage.get(HEALTH_KEY)
    return parseHealth(raw)
  }

  async function writeBenches(benches: Record<string, BenchRecord>): Promise<void> {
    await storage.set(HEALTH_KEY, { v: HEALTH_VERSION, benches })
  }

  return {
    async getBench(profileID: string): Promise<BenchRecord | undefined> {
      const benches = await readBenches()
      return benches[profileID]
    },

    async bench(
      profileID: string,
      record: Omit<BenchRecord, "recordedAt"> & { recordedAt?: string },
    ): Promise<BenchRecord> {
      return serialize(async () => {
        const benches = await readBenches()
        const full: BenchRecord = {
          ...record,
          recordedAt: record.recordedAt ?? new Date().toISOString(),
        }
        benches[profileID] = full
        await writeBenches(benches)
        return full
      })
    },

    async clearBench(profileID: string): Promise<void> {
      return serialize(async () => {
        const benches = await readBenches()
        delete benches[profileID]
        await writeBenches(benches)
      })
    },

    async renameBench(
      fromID: string,
      toID: string,
      extraFromAliases: readonly string[] = [],
    ): Promise<boolean> {
      return serialize(async () => {
        const benches = await readBenches()
        const candidateKeys = [fromID, ...extraFromAliases]

        // Prefer fromID when both it and an alias carry a bench record.
        let sourceKey: string | undefined
        for (const key of candidateKeys) {
          if (Object.prototype.hasOwnProperty.call(benches, key)) {
            sourceKey = key
            break
          }
        }
        if (sourceKey === undefined) {
          return false
        }

        if (sourceKey === toID) {
          let removedStale = false
          for (const key of candidateKeys) {
            if (key !== toID && Object.prototype.hasOwnProperty.call(benches, key)) {
              delete benches[key]
              removedStale = true
            }
          }
          if (!removedStale) {
            return false
          }
          await writeBenches(benches)
          return true
        }

        const record = benches[sourceKey]
        if (record === undefined) {
          return false
        }
        for (const key of candidateKeys) {
          if (key !== toID && Object.prototype.hasOwnProperty.call(benches, key)) {
            delete benches[key]
          }
        }
        // Migrating an active bench takes precedence over any orphaned entry at
        // toID so renaming a benched profile never silently clears its bench.
        benches[toID] = { ...record }
        await writeBenches(benches)
        return true
      })
    },
  }
}

/**
 * The observable surface of the profile health service: read a profile's bench
 * and clear it on an explicit retry after review.
 */
export interface ProfileHealthService {
  get(profileID: string): Promise<BenchRecord | undefined>
  retryAfterReview(profileID: string): Promise<void>
}

interface ProfileHealthServiceDeps {
  store: ProfileHealthStore
  manager: ProfileRuntimeManager
  sessionBindings: SessionProfileStore
  storage: OpencodeStorage
}

/**
 * Health service layered on the store and the profile runtime manager.
 *
 * `retryAfterReview` clears the bench, disposes that profile's runtime stack,
 * and clears its stored session records so the next turn starts fresh. Other
 * profiles are untouched.
 */
export class ProfileHealthService implements ProfileHealthService {
  constructor(private readonly deps: ProfileHealthServiceDeps) {}

  async get(profileID: string): Promise<BenchRecord | undefined> {
    return this.deps.store.getBench(profileID)
  }

  async retryAfterReview(profileID: string): Promise<void> {
    await this.deps.store.clearBench(profileID)

    // Capture whether this profile uses shared conversations and which sessions
    // are bound to it before clearProfile disposes the stack and removes its
    // bindings.
    const sharedPrimary = this.deps.manager.usesSharedConversations(profileID)
    const bindings = await this.deps.sessionBindings.bindings()
    const sessionsForProfile = Object.entries(bindings)
      .filter(([, bound]) => bound === profileID)
      .map(([sessionID]) => sessionID)

    // Dispose only this profile's stack and clear its session bindings.
    await this.deps.manager.clearProfile(profileID)

    const primaryStore = createSharedAwareSessionStore({
      storage: this.deps.storage,
      profileNamespace: profileID,
      sharedPrimary,
    })
    const profileStore = createOpencodeSessionStore(this.deps.storage, profileID)
    const auxKinds: ("title" | "compaction" | "generate")[] = ["title", "compaction", "generate"]
    for (const sessionID of sessionsForProfile) {
      for (const kind of auxKinds) {
        const auxKey = sessionKeyId({ kind: "aux", openCodeSessionID: sessionID, requestKind: kind })
        await profileStore.remove(auxKey).catch(() => undefined)
      }
      // Re-check the current binding before deleting a primary record so a
      // session already rebound to a different healthy profile keeps its
      // shared conversation intact.
      let current: string | undefined
      let bindingCheckOk = true
      try {
        current = await this.deps.sessionBindings.get(sessionID)
      } catch {
        bindingCheckOk = false
      }
      if (bindingCheckOk && (current === undefined || current === profileID)) {
        const primaryKey = sessionKeyId({ kind: "primary", openCodeSessionID: sessionID })
        await primaryStore.remove(primaryKey).catch(() => undefined)
      }
    }
  }
}
