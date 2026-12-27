// Purpose: Process-wide indirection between the aisdk fetch closures and the
// currently registered profile router, so a plugin reload never strands an
// in-flight turn on the disposed manager.
// Data & Logic Flow: setup registers its router fetch and receives a
// generation token; aisdk closures call activeFetch, which always delegates to
// the newest registered fetch. A cleanup clears the registration only when it
// still owns the newest generation, so an old cleanup that runs after a newer
// setup cannot drop the live router. Session continuity across a reload comes
// from the persisted session bindings and ACP session-map records, which the
// next manager replays; no state is carried in this module beyond the current
// fetch reference.
// Key Components: setActiveRouter, clearActiveRouter, activeFetch,
// DISPOSED_MESSAGE

export const DISPOSED_MESSAGE = "Antigravity plugin has been disposed"

export type AcpFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

let current: AcpFetch | undefined
let generation = 0

/**
 * Registers the fetch of the active plugin generation and returns the
 * generation token its cleanup must present to unregister.
 */
export function setActiveRouter(fetch: AcpFetch): number {
  current = fetch
  generation += 1
  return generation
}

/**
 * Unregisters the fetch when the calling generation is still the newest one.
 * A stale cleanup (old generation, newer setup already registered) is a no-op.
 */
export function clearActiveRouter(token: number): void {
  if (token !== generation) return
  current = undefined
}

/**
 * The newest registered ACP fetch. Throws the disposed diagnostic when no
 * generation is registered (before setup or after final teardown), so the
 * failure is honest instead of silently routing nowhere.
 */
export function activeFetch(): AcpFetch {
  if (current === undefined) {
    throw new Error(DISPOSED_MESSAGE)
  }
  return current
}
