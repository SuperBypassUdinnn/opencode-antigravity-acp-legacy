// Purpose: Typed contract for tool-exposure capability adapters and the typed
// error surface shared by the adapter, aggregator, and bridge.
// Data & Logic Flow: CapabilityAdapter describes one read-only capability
// (id, tool name, description, JSON-schema input, execute) as the registry
// seam for future capabilities; CapabilityError carries operation + phase only
// and never embeds daemon payloads in its message.
// Key Components: CapabilityAdapter, CapabilityError

export interface CapabilityAdapter {
  id: string
  toolName: string
  description: string
  inputSchema: Record<string, unknown>
  execute(input: Record<string, unknown>): Promise<{ text: string }>
}

export class CapabilityError extends Error {
  readonly operation: string
  readonly phase: string
  constructor(operation: string, phase: string) {
    super(`${operation} failed in phase ${phase}`)
    this.name = "CapabilityError"
    this.operation = operation
    this.phase = phase
  }
}
