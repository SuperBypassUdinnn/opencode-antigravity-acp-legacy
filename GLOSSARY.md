# opencode-antigravity-acp

The domain glossary for opencode-antigravity-acp. It holds the shared
vocabulary used across code, documentation, and discussion to name the same
concepts.

## Language

**ACP (Agent Client Protocol)**: The JSON-RPC protocol between OpenCode and an
external agent runtime; this plugin speaks it to `agy acp` over stdio.
_Avoid_ "the transport protocol" in prose; ACP is the name.

**agy**: Google's official Antigravity CLI binary; owns credentials, the model
loop, and the built-in tools. _Avoid_ "the CLI" or "Antigravity" when the
binary is meant.

**Antigravity**: Google's product surface that `agy` signs in to. _Avoid_ using
it for the binary or for this plugin.

**Profile**: A named account scope with its own `$HOME`, credentials, and
isolated `agy acp` children. _Avoid_ "account" for the profile concept.

**Bench**: A persisted health state that blocks a profile from serving
requests until an explicit `retry after review`. _Avoid_ "ban" or "disable".

**Auxiliary session**: An isolated agy session for `title`, `compaction`, or
`generate` that never executes tools. _Avoid_ "side session".

**Session map**: The plugin-side record binding an OpenCode session to an agy
session and its delivered prefix fingerprints. _Avoid_ "cache" for this
record.

**Tool part**: A transcript record rendering one tool call with name, input,
status, and output. _Avoid_ "tool card" interchangeably in documentation.

**Narration**: The text fallback that renders agy tool calls as `[tool]` lines
when the host lacks display-only tool parts. _Avoid_ "logging" for it.

**MCP mirror**: The copy of OpenCode MCP server configuration passed into agy
sessions. _Avoid_ "bridge" for the mirror; bridge is reserved for a future
tool-exposure path.

**Capability adapter**: An object exposing one read-only capability
(`id`, `toolName`, `description`, `inputSchema`, `execute`) to the tool-exposure
aggregator. _Avoid_ "tool" for the adapter itself; the tool is the MCP surface
the adapter is registered as.

**Aggregator**: The stdio MCP server (`runAggregator`) that registers the
allowlisted capability adapters as MCP tools and answers `tools/call` over
newline-delimited JSON-RPC, converting adapter failures into protocol error
results.

**Bridge entry**: The `AcpMcpServer` descriptor (`buildBridgeEntry`) that points
OpenCode's MCP catalog at the aggregator over stdio with
`ACP_TOOL_EXPOSE_ALLOWLIST` baked into the server environment.

**Tool exposure**: The opt-in MCP-tool bridge (`acp_tool_expose` /
`acp_tool_expose_allowlist`) surfacing plugin capabilities as MCP tools;
default off, empty allowlist exposes nothing.
