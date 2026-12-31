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

**Profile**: A named account scope with its own home directory owning isolated
credentials and state under `.gemini`, plus isolated `agy acp` children. ACP
runtime children keep the real user `HOME` for child shells and isolate via
`--gemini-dir <profile home>/.gemini`; login/quota commands run with
`HOME=<profile home>`. _Avoid_ "account" for the profile concept.

**Built-in profile (`system`)**: The default built-in profile named by
`builtin_profile_name` (default `"system"`, renameable, undeletable, exempt
from `max_profiles`). Under the default `acp_mcp_scope: "managed"` with empty
`acp_gemini_dir`, it uses a plugin-owned home (`<profilesDir>/builtin/home`,
mode `0700`, v2 owner marker) with pinned file-token storage and
`--gemini-dir <builtinHome>/.gemini`, matching named profiles. Escape hatches
(`inherit`, `isolated`, `custom`, explicit `acp_gemini_dir`) or a failed legacy
migration fall back to legacy real-HOME mode (`legacyMode: true`). The legacy
id `"default"` is reserved (`RESERVED_LEGACY_PROFILE_ID`) and transparently
aliased to the current built-in profile at read time. _Avoid_ calling it
`"default (builtin)"`.

**Profile root**: The derived `<profile.home>/.gemini` directory passed via
`--gemini-dir` for both named profiles and non-legacy built-in profiles,
isolating per-profile credentials, `conversation_summaries.db`, `aux/`, and hook
state while keeping the real user `HOME` for child shells.

**Home mirror**: Idempotent symlinks created by `ensureHomeMirror` inside each
derived profile root for entries listed in `acp_home_mirror` (default
`config/skills.json` and `config/mcp_config.json`), pointing to the real user
`.gemini` files so edits take effect immediately while credential and state
paths stay deny-listed. Writes by `agy` through a mirrored link modify the
user's original file.

**Shared conversations**: The plugin-managed directory
(`$XDG_STATE_HOME/opencode-antigravity-acp/shared/conversations`) symlinked into
each eligible profile's `<geminiRoot>/antigravity-cli/conversations` so
switching profiles continues the same `agy` session via `session/load` while
credentials, `conversation_summaries.db`, `aux/`, and hook state remain isolated
per profile. _Avoid_ storing credentials or summaries in this directory.

**Drift resync**: Staying on `delta` for the same `agy` session when a forward
turn has minor non-user/model/tool-part serialization drift earlier in the
transcript while the user-turn spine (`isForwardTurnWithIntactUserSpine`) stays
intact, resynchronizing stored fingerprints on commit instead of resetting with
`replayFresh`.

**Bench**: A persisted health state that blocks a profile from serving
requests until an explicit `retry after review`. _Avoid_ "ban" or "disable".

**Auxiliary session**: An isolated agy session for `title`, `generate`, or
fallback/override `compaction` that never executes tools. _Avoid_ "side session".

**Compaction strategy**: The `acp_compaction_strategy` setting controlling
where eligible compaction requests run: `"in-place"` (default) reuses the warm
loaded primary `agy` session with three-layer tool-free gating and automatic
fallback to an isolated auxiliary session; `"aux"` always uses the isolated
auxiliary session. `acp_aux_requests = "skip"` rejects all compaction requests
locally regardless of strategy.

**In-place compaction**: Running an eligible `compaction` turn directly on the
warm loaded primary `agy` session so Gemini prompt caching and internal
tool-output history stay intact. Tracked as `PendingInPlaceCompaction` until
the next primary turn commits a new `<conversation-checkpoint>` or rolls back.
Guarded by `IN_PLACE_NO_TOOLS_NOTE`, deny-all permission/elicitation replies,
and a `tool_call` tripwire.

**Reverse-fork snapshot**: A frozen copy of an active `agy` session captured
via `session/fork` while keeping the original warm session active so Gemini
prompt cache reads are not reset. Used both for revert checkpoints and as the
`preSnapshotID` rollback point before an in-place compaction prompt. _Avoid_
calling the snapshot the active branch.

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
`acp_tool_expose_allowlist`) surfacing OpenCode tools and plugin capabilities as
MCP tools; default off, empty allowlist exposes nothing.

**Mode A**: The dynamic overlay state when the tool-exposure bridge is active
and OpenCode's `subagent` tool is exposed; subagent work routes through
`call_mcp_tool` on `opencode-tools` and the native subagent guard is active.
_Avoid_ using "exposed mode" for it.

**Mode B**: The default overlay state when the bridge is inactive or `subagent`
is not exposed; native `invoke_subagent` is permitted for bounded read-only use
and the native subagent guard is pass-through.

**Policy enforcer**: The shared agy hook bundle under
`<geminiRoot>/config/plugins/policy-enforcer/` plus plugin-written per-gemini-root
state and log (`antigravity-cli/plugin_data/policy-enforcer/`), evaluating
deterministic `PreToolUse` policy; currently the Mode A native subagent guard.

**Native subagent guard**: The policy-enforcer rule controlled by
`acp_native_subagent_guard` and `acp_native_subagent_allowlist` that denies agy
native `invoke_subagent` in every Mode A conversation with remediation to the
bridged `opencode-tools` `subagent` tool, except for an allowlisted mapped
conversation (never inherited by children).
