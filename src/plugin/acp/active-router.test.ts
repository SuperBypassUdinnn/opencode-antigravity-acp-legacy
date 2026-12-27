// Purpose: Tests for the process-wide aisdk fetch indirection (active-router).
// Data & Logic Flow: registers fetches across simulated plugin generations and
// asserts delegation always targets the newest registration, stale cleanups
// are no-ops, and an empty registry throws the disposed diagnostic.
// Key Components: setActiveRouter, clearActiveRouter, activeFetch

import { describe, expect, it } from "vitest"

import { activeFetch, clearActiveRouter, setActiveRouter } from "./active-router"

const fetchA = async () => new Response("a")
const fetchB = async () => new Response("b")

describe("active router indirection", () => {
  it("delegates to the newest registered fetch", () => {
    const genA = setActiveRouter(fetchA)
    const genB = setActiveRouter(fetchB)
    expect(genB).toBe(genA + 1)
    expect(activeFetch()).toBe(fetchB)
    clearActiveRouter(genB)
  })

  it("a stale cleanup does not clear a newer registration", () => {
    const genA = setActiveRouter(fetchA)
    setActiveRouter(fetchB)
    clearActiveRouter(genA)
    expect(activeFetch()).toBe(fetchB)
    clearActiveRouter(genA + 1)
    expect(() => activeFetch()).toThrow(/disposed/)
  })

  it("clearing the active generation leaves no router and throws the disposed diagnostic", () => {
    const gen = setActiveRouter(fetchA)
    clearActiveRouter(gen)
    expect(() => activeFetch()).toThrow(/disposed/)
  })
})
