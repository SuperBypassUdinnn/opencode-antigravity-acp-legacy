// Purpose: Process-wide indirection between the aisdk fetch closures and the
// currently registered profile router, so a plugin reload never strands an
// in-flight turn on the disposed manager.
// Data & Logic Flow: setup registers its router fetch and receives a
// generation token; aisdk closures call activeFetch, which always delegates to
// the newest registered fetch. A cleanup clears the registration only when it
// still owns the newest generation, so an old cleanup that runs after a newer
// setup cannot drop the live router. The registry lives on globalThis because
// a plugin reload may re-evaluate the module graph (fresh require.cache), and a
// module-local registry would strand closures bound to the previous module
// instance. Session continuity across a reload comes from the persisted
// session bindings and ACP session-map records, which the next manager
// replays; no state is carried beyond the shared fetch reference.
// Key Components: setActiveRouter, clearActiveRouter, activeFetch,
// DISPOSED_MESSAGE

export const DISPOSED_MESSAGE = "Antigravity plugin has been disposed"

export type AcpFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

interface RouterRegistry {
  fetch: AcpFetch | undefined
  generation: number
}

declare global {
  // Shared through globalThis so every evaluation of this module (the host
  // deletes require.cache entries on plugin reload) sees one registry.
  // oxlint-disable-next-line no-var
  var __opencodeAntigravityAcpActiveRouter: RouterRegistry | undefined
}

function registry(): RouterRegistry {
  globalThis.__opencodeAntigravityAcpActiveRouter ??= { fetch: undefined, generation: 0 }
  return globalThis.__opencodeAntigravityAcpActiveRouter
}

/**
 * Registers the fetch of the active plugin generation and returns the
 * generation token its cleanup must present to unregister.
 */
export function setActiveRouter(fetch: AcpFetch): number {
  const reg = registry()
  reg.fetch = fetch
  reg.generation += 1
  return reg.generation
}

/**
 * Unregisters the fetch when the calling generation is still the newest one.
 * A stale cleanup (old generation, newer setup already registered) is a no-op.
 */
export function clearActiveRouter(token: number): void {
  const reg = registry()
  if (token !== reg.generation) return
  reg.fetch = undefined
}

/**
 * The newest registered ACP fetch. Throws the disposed diagnostic when no
 * generation is registered (before setup or after final teardown), so the
 * failure is honest instead of silently routing nowhere.
 */
export function activeFetch(): AcpFetch {
  const fetch = registry().fetch
  if (fetch === undefined) {
    throw new Error(DISPOSED_MESSAGE)
  }
  return fetch
}
