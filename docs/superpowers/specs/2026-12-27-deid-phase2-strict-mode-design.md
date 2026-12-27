# deid Phase 2: strict mode Design

- Date: 2026-12-27
- Status: implemented — phase 2 strict mode delivered 2026-12-27; final review cleanup applied
- Repository: opencode-antigravity-acp
- Supersedes: the phase-2 placeholder in `src/plugin/deid/activation.ts` (the `acp_deid_mode=strict` throws a diagnostic today)
- Related: `docs/superpowers/specs/2026-12-25-agy-neutral-plugin-contract-design.md` (sections 4.2, 5, 6, 7; phase 1 delivered 2026-12-26), `docs/superpowers/plans/2026-12-26-deid-phase1-acp-middleware-and-hooks-adapter.md`, `docs/analysis/2026-12-25-agy-hooks-plugin-spike.md`

## 1. Purpose and success criteria

Phase 1 ships deid on `antigravity-acp/*` in `partial` mode: the ACP middleware
masks outbound prompts and restores inbound display output, and the agy hooks
adapter restores tool arguments and masks text tool results inside agy. Phase 2
delivers `strict` mode, replacing the activation diagnostic with a layered
enforcement design that does not trust fail-open agy hooks:

1. `acp_deid_mode=strict` activates fail-closed: vault detected, hooks adapter
   provisioned, host engine built; any provisioning failure throws
   `DeidActivationError` and the turn fails before reaching agy. Without a
   detected vault, activation returns `null` (inactive) and doctor reports
   `deid: acp_deid_mode=strict requires a detected vault`.
2. Static deny rules inside agy (shim) reject media-path tool calls and
   exfil-shaped tool calls even when the vault or engine is unavailable to the
   hook invocation.
3. A host-side inbound scan masks raw secret material in model output before it
   reaches the OpenCode transcript, closing the residual `afterToolResult`
   fail-open leak path.
4. A mid-session hook failure emits a diagnostic through the plugin
   `onDiagnostic` log sink and increments heartbeat counters visible in doctor;
   the session continues on the remaining layers.
5. Doctor reports the strict posture fields approved in the plan (deny armed
   flag, media list source/count, inbound scan status) plus heartbeat records.
6. A live acceptance check (`deid-strict`) exercises masking, media deny, and
   scan masking against real agy.
7. `partial` mode behavior is unchanged and remains the default.

## 2. Grounding facts (phase 1 evidence)

- agy hook failure is fail-open (crash, timeout, malformed JSON; verified live
  2026-12-25). Any guarantee that must hold cannot rely on a hook succeeding.
- `PreToolUse` overwrite performs a shallow top-level merge; MCP arguments must
  be replaced as a whole top-level object. Deny with a reason is live-verified.
- `PostToolUse` `overwriteResult` replaces the whole result string before the
  next model call (live verified, agy 1.6.3).
- Binary and media content does not travel through the result string (agy sends
  a summary such as `Showing binary file of type image/png (MediaResolution=high)`
  and delivers the image as media), so text-result masking cannot cover media.
- The shim records a counter-only heartbeat in `PLUGIN_DATA`; doctor reads it.
- Settings registry: `acp_deid_integration` (boolean, default on) and
  `acp_deid_mode` (`partial` | `strict`, default `partial`) exist; `strict`
  currently throws the phase-2 diagnostic in `createDeidActivation`.
- Inbound display restore exists (`src/plugin/deid/inbound.ts`) with a chunk
  restorer that buffers marker prefixes across SSE chunk boundaries
  (`MAX_HOLD_BACK` 48) for the display kinds `agent_message_chunk`,
  `agent_thought_chunk`, `tool_call`, `tool_call_update`.
- Full ephemeral detection building blocks exist in the vendored core: vault
  value matchers, allocated placeholder shapes (`secret-state`), built-in
  secret patterns and vault custom prefixes (`secrets.ts`).
- The provisioned hook command already bakes an absolute `DEID_VAULT_PATH`
  (and shim state path) into the shim invocation; inline env assignment in the
  command string reaches the shim.

## 3. Design

### 3.1 Activation (fail-closed)

`createDeidActivation` drops the `mode === "strict"` throw. Strict activates
through the same path as partial (vault detection, shim resolution, gemini root
resolution, hooks bundle provisioning, host engine build) and additionally
requires the strict capability set: `outboundMask`, `inboundDisplay`,
`toolArgRestore`, `toolResultMask`, deny rules armed, and the inbound scanner
active. Any provisioning failure throws `DeidActivationError`; the turn fails
closed with an explicit diagnostic (existing posture, unchanged). When no vault
is detected, strict activation returns `null` and doctor reports the missing
vault. `capabilities()` reports the strict set so doctor and the runtime can
surface uncovered requirements. Partial mode code paths are untouched.

### 3.2 Static deny rules in the shim (inside agy)

The shim gains a static deny layer evaluated in `PreToolUse` before the
restore/overwrite logic. Two rule families, compiled into the shim:

- **Media path deny** (engine-independent): a tool call whose path-typed
  argument ends (case insensitive) with an extension in the active media deny
  list is denied with a reason that directs the model to text-based
  alternatives. It applies to built-ins with path arguments (`read_file`,
  write/save style tools); shell commands that redirect into a media path are a
  documented residual (section 5). The deny decision must not require the
  vault: when the engine build fails, the shim still evaluates this family and
  the force-deny list, records the engine failure in the heartbeat, and skips
  only value-dependent matching.
- **Exfil deny** (engine-dependent): a built-in network/search/browser tool
  whose arguments, after restore, contain a vault value (`engine.findValueSpans`,
  a pure non-mutating check) or an unrestorable placeholder shape is denied
  with a reason. The default rule set names the known built-ins (pinned against
  the agy 1.6.x binary strings and native tool capture: `search_web` and
  `read_url_content`, plus OpenCode-style aliases `web_search`, `web_fetch`,
  `browser_open`, `read_url`, and `open_url`) and is not user-disableable.
  When the engine is unavailable this family is skipped; the host-side inbound
  scan remains the backstop for that window.

The active configuration (media extension list, force-deny additions) reaches
the shim through the provisioned hook command environment (`DEID_MEDIA_DENY`,
`DEID_DENY_TOOLS`), baked at provisioning time; changing the settings takes
effect at the next provisioning (next session), consistent with
`DEID_VAULT_PATH` handling.

### 3.3 New settings keys

- `acp_deid_strict_media_extensions` (string list): unset uses the built-in
  default list; a set value replaces the default list; an empty list disables
  media deny. Built-in default: images (`png`, `jpg`, `jpeg`, `gif`, `webp`,
  `bmp`, `svg`, `heic`) and binaries (`so`, `dylib`, `dll`, `exe`, `bin`,
  `wasm`, `pdf`, `zip`, `7z`, `gz`, `tar`).
- `acp_deid_strict_deny_tools` (string list): tool names (built-in agy or MCP)
  that are always denied in strict mode, added on top of the built-in exfil
  rules. Built-in rules cannot be disabled.

Both keys follow the same user/project precedence as the existing `acp_deid_*`
keys, are validated as string lists in the registry, and regenerate
`assets/antigravity.schema.json` for schema parity. Only relevant in strict
mode; `partial` ignores them.

### 3.4 Inbound scan defense-in-depth (host-side)

A host-side scanner runs in the ACP middleware's `transformInbound`, after the
existing restore pass, on the same display kinds and fields the restorer
rewrites. Because it runs in the plugin process, its failure semantics are
ours to define (unlike agy hooks):

- **Order and exclusion**: restore runs first (the local UI stays readable);
  the scan then masks only spans the restore did not produce in the same pass.
  Values deliberately restored for display are never re-masked.
- **Depth (full ephemeral detection)**: raw vault values, placeholder shapes
  that did not restore, built-in secret patterns, and vault custom prefixes.
  Model-generated example keys matching the pattern families are masked; that
  false-positive trade-off is part of the strict contract.
- **Replacement form**: matches are replaced with a fixed, non-placeholder
  marker (`[REDACTED:deid]`). The marker is never placeholder-shaped, so the
  next outbound re-mask pass cannot classify it as an unrestorable shape
  (which would fail the turn), and it is idempotent under re-masking.
- **Chunking**: the scanner buffers placeholder-marker prefixes across chunk
  boundaries with the same hold-back discipline as the SSE frame restorer, so a
  placeholder split across two updates is still matched. Raw vault values or
  credential patterns split across two stream chunks are not buffered and
  remain a documented residual gap (`README.md`).
- **Failure semantics**: a scanner failure degrades to restore-only behavior,
  emits a once-per-session `warn` diagnostic through `onDiagnostic` (written to
  the plugin diagnostic log sink), and exposes the corresponding shim heartbeat
  error counters in doctor; text is never fabricated. Runtime degradation is not
  stored as a separate doctor field or injected as inline tool content.

### 3.5 Mid-session failure semantics (strict)

- Shim heartbeat errors or a silent hook (no events) emit a `warn` diagnostic
  through `onDiagnostic` once per occurrence; heartbeat `pre`/`post`/`deny`/
  `error` counters are visible in doctor. Diagnostics go to the plugin log
  sink, not inline tool content; the session continues. Static deny rules and
  the host-side inbound scan remain active as backstops.
- A vault change that makes previously restored text unrestorable fails the
  turn with an explicit error (existing contract, unchanged).

### 3.6 Doctor

The existing `deid` doctor section is extended per the approved plan task 9
contract, keeping its pagination:

- `deid.mode` (`partial` | `strict`), `deid.integration`, `deid.active`
  (`integration && vaultDetected && mode === "partial"`), and vault detection /
  readability flags;
- `deid.strict` as the narrowed strict posture object: `denyRulesArmed`
  (armed only when `integration && vaultDetected && mode === "strict"`),
  `mediaListSource` (`default` | `setting` | `off`), `mediaExtensionCount`, and
  `inboundScan` (`active` | `off`);
- `deid.hooks[]` with optional `geminiRoot` (omitted when no persistent root
  resolves), `provisioned`, and the existing heartbeat records;
- `deid.diagnostics`, including the strict-without-vault diagnostic.

The delivered contract intentionally omits per-family rule counts or sources,
the full media list, a runtime `"degraded"` scan state, and residual-gap prose
inside doctor; those remain documented in `docs/ARCHITECTURE.md` and
`README.md`.

### 3.7 Live acceptance (`deid-strict`)

A new check in `script/test-acp-engine.ts` follows the existing NOT PERFORMED
discipline. Against real agy with a throwaway profile and a canary-only vault
(`DEID_VAULT_PATH` baked by provisioning):

1. a text file containing a canary value is read: the tool result reaches the
   transcript masked (post-tool masking);
2. a tool call targeting a media-extension path is denied with a reason;
3. the model echoing the canary value reaches the transcript masked by the
   inbound scan.

Built-in exfil tool names are pinned against the agy 1.6.x binary and the
native tool-declaration capture (`search_web`, `read_url_content`, plus
OpenCode-style aliases); the live check currently exercises media-path deny
with `read_file`, while exfil-deny behavior is covered by unit tests.

The check reports NOT PERFORMED with the blocker when `agy`, a signed-in
profile, or a vault is unavailable; it never uses real credential material.

### 3.8 Hermetic testing strategy

- **Registry**: defaults, list validation, replace semantics, empty-list
  disables, schema parity for both new keys.
- **Shim core**: media deny (case-insensitive extension match, path arguments,
  non-path tools untouched, deny without a loadable engine), exfil deny
  (post-restore value or shape in arguments denies; clean arguments pass),
  baked list handling, heartbeat unchanged.
- **Inbound scanner**: restore-first with restored-span exclusion, pattern
  masking including cross-chunk buffering, marker shape never
  placeholder-shaped, failure degradation with once-per-session diagnostic,
  and no behavior change in partial mode (scanner off).
- **Activation**: strict activates through provisioning; provisioning failure
  throws; partial unchanged; capability reporting extended.
- **Runtime wiring and doctor**: strict propagation, doctor fields, invariant
  guardrails (strict never silently downgrades to partial; the scanner never
  fabricates text; the marker is never placeholder-shaped).

### 3.9 Documentation

`docs/ARCHITECTURE.md` deid sections extended (strict mode, deny rules,
scanner), `docs/SETTINGS.md` documents the two new keys,
`assets/antigravity.schema.json` regenerated, and the phase-1 contract spec's
status line updated to point at this spec.

## 4. Decisions (owner, 2026-12-27)

| Decision | Choice |
| --- | --- |
| Media/binary policy | Deny by path extension in the shim; non-file media stays a documented gap in README |
| Deny layering | Static rules in the shim plus the host-side inbound scan as backstop; no reliance on hook success |
| Inbound scan depth | Full ephemeral detection (vault values, shapes, built-in patterns); false positives accepted |
| Mid-session hook failure | `onDiagnostic` warn log entry plus heartbeat doctor visibility, session continues |
| Media list surface | Built-in default plus plugin setting; replace semantics; empty list disables |
| Force-deny surface | Additive `acp_deid_strict_deny_tools`; built-in rules non-disableable |
| Spec home | This separate spec; phase-1 spec only updates its status line |
| Live acceptance | New `deid-strict` engine check with canary vault |
| Doctor surface | Extend the existing deid section with the narrowed strict posture contract |

## 5. Non-goals

- Media from non-file sources (clipboard, generated images) remains a
  documented masking gap pending upstream support.
- Shell commands redirecting into media paths are not covered by the path deny
  (residual, documented in `README.md`; not machine-enforced in doctor).
- No change to `partial` mode behavior; the default mode stays `partial`.
- No host-side (fork) AISDK cache invalidation changes; the scanner lives in
  the plugin process.
- Deny rules do not attempt to sandbox agy generally; they close deid-specific
  exfil and media paths only.

## 6. Risks

- Full ephemeral detection masks model-generated example keys (accepted
  contract trade-off; visible, reversible by the user disabling strict).
- Built-in tool names for the exfil deny were pinned against agy 1.6.x binary
  strings and the native declaration capture; an agy rename silently disarms an
  entry (doctor shows the armed flag, media list source, and media count, not
  per-name coverage).
- Settings baked at provisioning apply on the next session; the spec documents
  this delay rather than adding a hot-reload path.

