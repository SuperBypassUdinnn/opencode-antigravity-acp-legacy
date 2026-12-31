# Batch D Design Spec: Uniform Profile Roots, User-Asset Mirroring, and Initial-Context Deduplication

- **Status:** draft (2026-12-31, pending user approval)
- **Date:** 2026-12-31
- **Parent design:** Follows Batch A (`2026-12-30-acp-batch-a-shared-conversations-and-profiles-design.md`, thin per-profile token roots plus shared conversations) and the Batch B/C roadmap
- **Base branch:** `main` after PR #86 (status RPC and Claude 5.5 window hotfix) is merged
- **Repository:** `opencode-antigravity-acp` only (`src/plugin/profiles/`, `src/plugin/acp/`, `src/plugin/config/`, docs)

---

## 1. Problem Statement and Verified Facts

Three issues were traced against `agy 1.6.5` and the current `main`.

1. **The built-in profile is not credential-isolated and uses a different root layout than named profiles.**
   - With the default `acp_mcp_scope: "managed"`, the built-in profile (`system`) spawns `agy acp --gemini-dir <XDG_DATA_HOME>/opencode/antigravity-acp/gemini` (`managedGeminiDir()`). Its agy state is therefore already separate from the stock `agy` install root.
   - `buildProfileRuntimeEnvironment` and `buildProfileEnvironment` exempt the built-in profile from `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` (`isDefaultHome`), and login/status/usage commands run with the real `HOME`. The built-in profile therefore authenticates with the stock `agy login` identity, not with a credential stored inside its own root.
   - Named profiles use a thin root `<profile.home>/.gemini` with file-token storage pinned, so their credentials live inside that root.
   - Result: two layouts, two credential models, and the built-in profile silently follows whatever account the stock `agy` CLI is signed in with.
2. **User customizations are invisible to plugin-managed roots.**
   - agy resolves global customizations from `<gemini root>/config/` (`skills.json`, `mcp_config.json`, `hooks.json`, `plugins/`). The managed root and every named root contain no `skills.json` and an empty `mcp_config.json`, so skills and MCP servers configured in the user's own gemini root never reach ACP sessions. A named-profile session lists only builtin and workspace skills.
   - Copying these files would go stale. The user requires realtime mapping: a change to a skill registry or MCP config in the original directory must be seen by agy without any plugin action.
3. **The workspace `AGENTS.md` can appear twice in the initial context.**
   - agy auto-loads `<cwd>/AGENTS.md` as a `<RULE[...]>` block, and OpenCode also sends the same file as an `Instructions from: <path>` block. `deduplicateWorkspaceRules` (`src/plugin/acp/prompt-policy.ts`, called from `src/plugin/acp/runtime.ts` before deid) is meant to drop the second copy, but a live session still carried both. The cause is not yet proven.

### Goals

- **D1:** One root layout and one credential model for every profile: a per-profile home with a `.gemini` root, file-token storage pinned, shared conversations linked.
- **D2:** Mirror selected user assets from the user's gemini root into every plugin-managed root through symlinks, so edits are visible immediately.
- **D3:** Make the `AGENTS.md` dedupe observable, prove why it misses, and fix only the proven causes.

### Non-Goals

- Sharing `conversation_summaries.db`, `brain/`, `annotations/`, `aux/`, logs, caches, or tokens between profiles. These stay per-profile (concurrent SQLite writers and per-account state).
- Mirroring `GEMINI.md`, `settings.json`, `config/config.json`, or `config/projects/` by default.
- Changing agy-side behavior (hot reload of `skills.json` inside a running session is agy's concern and is only observed, see section 6).
- Credential copying of any kind. The built-in profile signs in once inside its own root.

---

## 2. Decisions Recorded From the Design Interview

1. Isolate the built-in profile through a home under plugin state, driven by `--gemini-dir`, exactly like named profiles. The built-in profile signs in again once.
2. Mirroring must be realtime: symlinks to the original paths, never copies.
3. Every profile, built-in and named, uses the same layout and the same mirror mechanism ("shared home" model: thin per-profile roots plus a shared layer).
4. Skills and MCP servers are the default mirror targets. Anything else is opt-in through a setting.
5. The `AGENTS.md` duplicate is handled investigation-first: add miss-reason logging, write a test per reason, then fix what is proven.
6. Batch D starts from `main` after PR #86 merges.

---

## 3. D1: Uniform Profile Roots

### 3.1 Built-in profile home

- Add `builtinProfileHome(paths)` returning `<paths.profilesDir>/<builtin-storage-name>/home`, where the storage name is the constant `builtin` (the built-in profile id is renameable, so the directory name must not embed it). The directory is created `0700`, with a v2-style owner marker so `removeProfileHome` semantics stay uniform (the built-in profile is still undeletable).
- The root is `<home>/.gemini`. `ProfileInfo.home` for the built-in profile becomes this path (today it is the real `HOME`).

### 3.2 Scope resolution

- When `acp_gemini_dir` is empty and `acp_mcp_scope` is `managed` (the default), the built-in profile resolves like a named profile: `mcpScope: "custom"`, `geminiDir: <home>/.gemini`, `ensureGeminiDir: true`. No downstream consumer (subagent reporter, deid, policy-enforcer, prune) needs to know about the change because they already handle `custom`.
- `inherit`, `isolated`, and explicit `custom` (or a non-empty `acp_gemini_dir`) keep today's behavior for the built-in profile, with no mirror and no pinning. This is the documented escape hatch.
- `isEligibleForSharedConversations` no longer special-cases the built-in profile under `managed`; eligibility becomes: empty `acp_gemini_dir` and resolved scope `custom` through derivation.

### 3.3 Credential model

- Remove the `isDefaultHome` exemption from the ACP runtime and login/auth/quota environments when the built-in profile is resolved through the derived root. Both `buildProfileRuntimeEnvironment` and `buildProfileEnvironment` pin `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`.
- Login, status, usage and model-list commands for the built-in profile run with `HOME=<builtin home>` (agy has no `--gemini-dir` flag outside `agy acp`), so credentials land in `<builtin home>/.gemini/antigravity-cli/`, the same directory the ACP child reads.
- Runtime children keep the real `HOME` (Batch 3 contract); only `--gemini-dir` and the file-token pin redirect credentials.

### 3.4 One-time state migration from the legacy managed root

- On first resolution, if `<builtin home>/.gemini` is absent and `managedGeminiDir()` exists, move it with `renameSync` (same filesystem), write a `.migrated-from-managed` marker, and leave a note in diagnostics. A cross-device or permission failure keeps the legacy root for that run: the built-in profile then runs in legacy mode (no pin, no mirror) and logs a warning. Migration never copies credentials and never deletes data it did not move.
- The shared conversations symlink inside the moved root keeps working because its target is the shared directory, not the managed root.
- After migration the built-in profile has no token in the new root. The dashboard shows it as signed out until `agy login` is run for it (Profiles -> Login), which writes under `<builtin home>`. The migration toast and `CHANGELOG.md` state this explicitly.

### 3.5 Acceptance

- A fresh install, a legacy upgrade, and a named profile produce the same directory shape (home, `.gemini`, shared conversations symlink, pinned file-token env).
- `agy login --status` under `HOME=<builtin home>` is independent of the stock login. Signing out of the stock `agy` does not affect the built-in profile and vice versa.
- Existing sessions bound to the built-in profile keep resuming: the primary session store is keyed by profile id and shared conversations are unchanged.

---

## 4. D2: User-Asset Mirror (Realtime Symlinks)

### 4.1 Setting

Add `acp_home_mirror` (`string[]`, default `["config/skills.json", "config/mcp_config.json"]`, `channel: "spawn-flag"`, `applies: "spawn"`, `scope: "user"`, `since` set at implementation time). Each entry is a path relative to the gemini root. The source is `<user gemini root>/<entry>`, where the user gemini root is `<REAL_HOME>/.gemini`; the target is `<profile root>/<entry>`. An empty list disables mirroring. The registry key count grows by one relative to the base branch, and `docs/SETTINGS.md` must stay in parity.

### 4.2 Entry validation

- Reject absolute paths, `..` segments, empty segments, and any entry equal to or under a fixed deny list: `antigravity-cli/`, `antigravity-oauth-token*`, `google_accounts.json`, `state.json`, `installation_id`, `trustedFolders.json`, `config/config.json`, and `config/projects`. The deny list protects credentials and per-profile state even if a user lists them.
- Invalid entries are skipped with one warning each; they never fail stack creation.

### 4.3 Module and algorithm

New `src/plugin/profiles/home-mirror.ts` exporting `ensureHomeMirror({ geminiRoot, userGeminiRoot, entries, onDiagnostic })`, fail-open and idempotent, called from `createStack` for every derived root immediately before the shared-conversations link (same eligibility: empty `acp_gemini_dir`, derived custom root). For each valid entry it inspects the target with `lstatSync` (never follows links):

| Target state | Action |
|---|---|
| Absent | Create parent directories (`0700`), then `symlinkSync(source, target)` (file or directory form chosen from the source; a missing source creates a dangling link so a later-created file appears immediately) |
| Symlink resolving to `source` | No-op |
| Symlink pointing elsewhere | Leave untouched, warn (foreign link) |
| Empty regular file | Replace with the symlink (agy creates an empty `mcp_config.json` on first run) |
| Non-empty regular file or directory | Rename to `<name>.pre-mirror-backup` (numeric suffix on collision), then link; warn with both paths |

The link is created from the real source path in one hop, so editing the original file by any editor (in place or atomic rename) is visible on the next agy read. The reconcile runs at every stack creation, which also repairs a link that agy replaced with a regular file by an atomic rewrite.

### 4.4 Semantics and limits

- New entries listed in the setting, and newly created source files, appear without any plugin action once reconciled. Brand-new plugin directories under `config/plugins/` are picked up at the next stack creation (explicit entries, one link per directory); content edits inside a linked directory are immediate.
- Whether a running agy session re-reads `skills.json` or `mcp_config.json` mid-session is agy behavior; a new session always sees the current files. The live check in section 6 records the observed behavior.
- Writes by agy through a mirrored link modify the user's original file. This matches stock behavior and is documented.
- MCP name collisions: the OpenCode-mirrored MCP servers reach agy through the ACP session `mcpServers` list and the generated `mcp/` schema directory, while mirrored `mcp_config.json` servers are agy-native. A server present in both (for example the same stdio server) may be listed twice. Users resolve this with `acp_mcp_exclude` or by trimming the mirrored file. Whether agy tolerates duplicate names is a live verification item (section 6), not an assumption.

---

## 5. D3: Initial-Context Deduplication of `AGENTS.md`

### 5.1 Known behavior

`deduplicateWorkspaceRules(systemPrompt, [sessionCwd])` strips an exact `Instructions from: <sessionCwd>/AGENTS.md` block only when the header matches exactly, the disk file is readable and non-empty, the block text equals `trimEnd()` of the disk content, and a clean blank-line or end-of-text boundary follows. Every other case silently keeps the copy.

### 5.2 Instrumentation first

- Add `analyzeWorkspaceRuleDedupe` returning, per directory, one of: `stripped`, `no-header-prefix`, `no-workspace-dir`, `header-not-found`, `unreadable-or-empty`, `content-mismatch` (with the first differing offset and both lengths), `boundary-rejected`, plus the candidate path. `deduplicateWorkspaceRules` delegates to it, so its signature and return value stay unchanged.
- `runtime.ts` logs the reason at `debug` through `createLogger`, including `sessionCwd`, whether it came from `input.cwd` or the host fallback, and the candidate path. Prompt text is never logged.
- One unit test per reason (table-driven), plus a regression test for each cause proven in 5.3.

### 5.3 Proof, then fix

- Reproduce with the real prompt shape of a live session (captured through the new debug reason, not synthesized).
- Candidate causes to confirm or reject, in order: `sessionCwd` differs from the project directory in the OpenCode header; header path differs by symlink or normalization; disk content differs by line endings, BOM, or trailing whitespace; single-newline block separator rejected by the boundary rule; the duplicate enters through a path that does not call the dedupe (for example a replay or fork prompt).
- Only proven causes are fixed. Global instruction blocks (outside the workspace) stay untouched because agy does not auto-load them. No fuzzy matching: a block is removed only when it is provably the same file content.

---

## 6. Verification Plan

### Automated (per task)

- `home-mirror.test.ts`: every table row in 4.3, deny-list and invalid-entry rejection, idempotency, dangling source, atomic-rewrite repair, symlink-never-followed.
- `home.test.ts` / `runtime-manager.test.ts`: built-in profile derives a custom root under `managed`, stays legacy under `inherit`, `isolated`, and explicit `acp_gemini_dir`; the pin is applied to runtime and auth environments; migration moves, marks, and fails open.
- `dotfiles.test.ts`: `isDefaultHome` pin behavior for the derived built-in profile.
- `prompt-policy.test.ts`: one case per dedupe reason.
- Registry parity (`docs/SETTINGS.md`), documentation drift gate, `npm run typecheck`, `npm run typecheck:scripts`, source hygiene, and `env -u AGY_CLI_FORCE_FILE_TOKEN_STORAGE python3 scripts/verify_pipeline.py --no-cache`.

### Live (owner-driven, report NOT PERFORMED with blocker otherwise)

1. Upgrade run: the built-in profile appears signed out, login under its own home succeeds, and the stock `agy` identity is unchanged.
2. A named-profile session lists the mirrored skills; adding a skill directory under the registered skills path appears in a new session without plugin action.
3. Editing `skills.json` or `mcp_config.json` during a live session: record whether agy sees it mid-session or only on the next session.
4. Duplicate MCP names across mirrored and OpenCode-mirrored servers: record agy's behavior.
5. A live session payload where the dedupe reason log explains the previous duplicate, and the fix removes it.

---

## 7. Risks and Mitigations

| Risk | Mitigation |
|---|---|
| Built-in profile loses its login after the upgrade | Explicit toast and changelog entry; the dashboard shows signed out with the login action; the legacy path is retained behind `inherit`/`custom` scopes |
| Migration rename fails or races a running child | Rename only when the root is absent; on failure run legacy mode for that process and warn; never copy or delete |
| Mirrored hooks or rules inflate the context or run unexpected commands | Defaults mirror only skills and MCP; `GEMINI.md` and hooks are opt-in per entry |
| agy replaces a mirror link with a regular file | Reconcile at every stack creation repairs it and backs up non-empty content |
| Duplicate MCP server names | Documented exclusion path and a live verification item |

## 8. Task Outline (to be expanded in the implementation plan)

1. D1a: `builtinProfileHome`, derived scope resolution, and environment pinning (TDD).
2. D1b: legacy managed-root migration and signed-out dashboard state (TDD).
3. D2: `acp_home_mirror` registry key, `home-mirror.ts`, and `createStack` wiring (TDD).
4. D3: dedupe analysis, logging, per-reason tests, then the proven fix.
5. Docs (`ARCHITECTURE.md`, `SETTINGS.md`, `CHANGELOG.md`, `GLOSSARY.md` terms such as "profile root" and "home mirror") and the verification pipeline.

Task 1 precedes Task 2 and Task 3; Task 4 is independent and may run in parallel with Tasks 1-3.
