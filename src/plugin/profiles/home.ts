// Purpose: Profile HOME validation, ownership markers, and home removal for opencode-antigravity-acp named profiles.
// Data & Logic Flow: prepareNamedProfileHome creates plugin-owned managed homes or accepts user-owned custom homes; validateCustomHome rejects reserved/system/symlink/duplicate/nested paths; removeProfileHome deletes only plugin-owned marked homes.
// Key Components: prepareNamedProfileHome, validateCustomHome, inspectProfileOwnership, removeProfileHome, PreparedProfileHomeResult, OWNER_MARKER_FILENAME

/**
 * Profile HOME validation, ownership markers, and home removal for the
 * opencode-antigravity-acp plugin.
 *
 * Named profiles run with an isolated $HOME. The plugin only owns a home
 * directory it created itself, evidenced by `.opencode-antigravity-acp-owner.json`
 * containing `{ version: 1, profileId }` (legacy) or
 * `{ version: 2, storageId, profileId }` (current). New plugin-owned managed
 * homes are allocated under a stable UUID storage directory
 * `<paths.profilesDir>/<storageId>/home` decoupled from the mutable profile id.
 * Pre-existing custom directories are accepted as user-owned and are never
 * marked or removed by the plugin.
 *
 * `realpath` is used only for validation. Symlinks are never followed while
 * removing a home, and no file contents are ever copied.
 */

import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import type { Stats } from "node:fs"
import { join } from "node:path"

import type { PluginPaths } from "../paths"

export const BUILTIN_STORAGE_ID = "builtin"
export const MANAGED_MIGRATION_MARKER = ".migrated-from-managed"
const OWNER_MARKER_FILENAME = ".opencode-antigravity-acp-owner.json"
const OWNER_MARKER_VERSION_V1 = 1
const OWNER_MARKER_VERSION_V2 = 2

// Directories reserved by the operating system; never usable as a profile home.
const SYSTEM_DIRS = ["/usr", "/etc", "/var", "/bin", "/boot", "/proc", "/sys", "/dev"]

export interface PreparedProfileHome {
  home: string
  ownership: "plugin" | "user"
  created: boolean
}

type PrepareHomeErrorCode =
  | "invalid-path"
  | "reserved-path"
  | "system-path"
  | "symlink-path"
  | "duplicate-path"
  | "nested-path"

interface PrepareProfileHomeOk {
  ok: true
  value: PreparedProfileHome
}

interface PrepareProfileHomeError {
  ok: false
  code: PrepareHomeErrorCode
  message: string
}

export type PrepareProfileHomeResult = PrepareProfileHomeOk | PrepareProfileHomeError

interface ValidationResult {
  ok: true
  canonical: string
}

interface ValidationError {
  ok: false
  code: PrepareHomeErrorCode
  message: string
}

type ValidationOutcome = ValidationResult | ValidationError

interface OwnerMarker {
  version: number
  storageId?: string
  profileId: string
}

/**
 * Return the plugin-managed home directory for the built-in profile.
 */
export function builtinProfileHome(paths: PluginPaths): string {
  return join(paths.profilesDir, BUILTIN_STORAGE_ID, "home")
}

/**
 * Ensure the built-in profile home directory exists (mode 0700) with a v2
 * plugin owner marker (mode 0600) when no marker is present. Existing markers
 * are left untouched so renames and repeat calls remain idempotent.
 */
export function ensureBuiltinProfileHome(input: {
  paths: PluginPaths
  profileID: string
}): PreparedProfileHome {
  const storageDir = join(input.paths.profilesDir, BUILTIN_STORAGE_ID)
  const home = builtinProfileHome(input.paths)
  let created = false
  if (!existsSync(home)) {
    mkdirSync(home, { recursive: true, mode: 0o700 })
    created = true
  }
  chmodSync(storageDir, 0o700)
  chmodSync(home, 0o700)
  const markerPath = join(home, OWNER_MARKER_FILENAME)
  if (!existsSync(markerPath)) {
    writeMarker(home, BUILTIN_STORAGE_ID, input.profileID)
  }
  return { home, ownership: "plugin", created }
}

export type ManagedMigrationResult =
  | { status: "migrated"; from: string; to: string }
  | { status: "already-present" }
  | { status: "no-legacy-root" }
  | { status: "fallback-legacy"; from: string; errorCode?: string; message: string }

export function errnoCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err && typeof err.code === "string") {
    return err.code
  }
  return undefined
}

/**
 * Move the legacy managed gemini root once into `<builtinHome>/.gemini`.
 * Never copies credentials and never deletes data it did not move. Any rename
 * failure (such as EXDEV, EACCES, or EPERM) leaves the legacy root untouched
 * and returns `"fallback-legacy"` so the caller can stay in legacy mode.
 */
export function migrateLegacyManagedRoot(input: {
  builtinHome: string
  legacyRoot: string
  rename?: typeof renameSync
  onDiagnostic?: (level: "warn" | "debug", message: string, fields?: Record<string, unknown>) => void
}): ManagedMigrationResult {
  const targetGeminiDir = join(input.builtinHome, ".gemini")
  if (existsSync(targetGeminiDir)) {
    return { status: "already-present" }
  }
  if (!existsSync(input.legacyRoot)) {
    return { status: "no-legacy-root" }
  }

  const rename = input.rename ?? renameSync
  try {
    mkdirSync(input.builtinHome, { recursive: true, mode: 0o700 })
    rename(input.legacyRoot, targetGeminiDir)
  } catch (err) {
    const errorCode = errnoCode(err)
    const message = err instanceof Error ? err.message : String(err)
    input.onDiagnostic?.("warn", "Failed to migrate legacy managed gemini root; staying in legacy mode", {
      from: input.legacyRoot,
      to: targetGeminiDir,
      ...(errorCode !== undefined ? { errorCode } : {}),
      error: message,
    })
    return {
      status: "fallback-legacy",
      from: input.legacyRoot,
      ...(errorCode !== undefined ? { errorCode } : {}),
      message,
    }
  }

  try {
    const markerPath = join(targetGeminiDir, MANAGED_MIGRATION_MARKER)
    writeFileSync(
      markerPath,
      JSON.stringify({ from: input.legacyRoot, migratedAt: new Date().toISOString() }),
      "utf8",
    )
    chmodSync(markerPath, 0o600)
  } catch (err) {
    input.onDiagnostic?.("warn", "Legacy managed gemini root migrated, but writing migration marker failed", {
      to: targetGeminiDir,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  input.onDiagnostic?.("debug", "Migrated legacy managed gemini root to built-in profile home", {
    from: input.legacyRoot,
    to: targetGeminiDir,
  })
  return { status: "migrated", from: input.legacyRoot, to: targetGeminiDir }
}

/**
 * Validate and prepare a named profile home.
 *
 * Without `configuredHome` a managed home is created under
 * `paths.profilesDir/<storageId>/home` where `storageId` is a stable UUID
 * decoupled from the mutable `profileID`, and marked as plugin-owned with a
 * version 2 owner marker. With a custom absolute path the directory is
 * accepted as user-owned when it already exists, or created without a marker
 * when it does not.
 */
export async function prepareNamedProfileHome(input: {
  profileID: string
  configuredHome?: string
  paths: PluginPaths
  realHome: string
  existingProfiles: Readonly<Record<string, { home: string }>>
}): Promise<PrepareProfileHomeResult> {
  const { profileID, configuredHome, paths, realHome, existingProfiles } = input

  if (configuredHome === undefined || configuredHome === "") {
    const storageId = randomUUID()
    const storageDir = join(paths.profilesDir, storageId)
    const home = join(storageDir, "home")
    let created = false
    if (!existsSync(home)) {
      mkdirSync(home, { recursive: true, mode: 0o700 })
      chmodSync(storageDir, 0o700)
      chmodSync(home, 0o700)
      writeMarker(home, storageId, profileID)
      created = true
    } else if (!markerMatches(home, profileID)) {
      // A pre-existing managed-path directory without our marker stays user-owned.
      return { ok: true, value: { home, ownership: "user", created: false } }
    }
    return { ok: true, value: { home, ownership: "plugin", created } }
  }

  const validation = validateCustomHome(configuredHome, realHome, existingProfiles)
  if (!validation.ok) {
    return validation
  }

  const home = validation.canonical
  if (!existsSync(home)) {
    mkdirSync(home, { recursive: true, mode: 0o700 })
    return { ok: true, value: { home, ownership: "user", created: true } }
  }
  return { ok: true, value: { home, ownership: "user", created: false } }
}

/**
 * Validate a custom absolute profile home without creating anything.
 */
function validateCustomHome(
  configuredHome: string,
  realHome: string,
  existingProfiles: Readonly<Record<string, { home: string }>>,
): ValidationOutcome {
  if (!configuredHome.startsWith("/")) {
    return { ok: false, code: "invalid-path", message: `profile home must be absolute: ${configuredHome}` }
  }

  if (configuredHome === "/") {
    return { ok: false, code: "reserved-path", message: `the filesystem root is reserved: ${configuredHome}` }
  }

  const canonical = canonicalizeAbsolute(configuredHome)

  for (const systemDir of SYSTEM_DIRS) {
    if (canonical === systemDir || canonical.startsWith(systemDir + "/")) {
      return { ok: false, code: "system-path", message: `${canonical} is a system directory` }
    }
  }

  if (canonical === realHome || realHome.startsWith(canonical + "/")) {
    return { ok: false, code: "reserved-path", message: `${canonical} is the real HOME or one of its ancestors` }
  }

  if (existsSync(configuredHome) && lstatSync(configuredHome).isSymbolicLink()) {
    return { ok: false, code: "symlink-path", message: `profile home must not be a symlink: ${configuredHome}` }
  }

  for (const existing of Object.values(existingProfiles)) {
    const other = existing.home
    if (other === canonical || other === configuredHome) {
      return { ok: false, code: "duplicate-path", message: `${canonical} is already used by another profile` }
    }
    if (canonical.startsWith(other + "/") || other.startsWith(canonical + "/")) {
      return { ok: false, code: "nested-path", message: `${canonical} is nested with another profile home` }
    }
  }

  return { ok: true, canonical }
}

/**
 * Canonicalize an absolute path through its nearest existing prefix only.
 * Existing components are resolved with `realpath` (validation only); missing
 * components are appended literally and never followed.
 */
function canonicalizeAbsolute(candidate: string): string {
  const parts = candidate.split("/")
  let resolved = "/"
  let i = 1
  for (; i < parts.length; i++) {
    const part = parts[i]
    if (part === undefined) {
      break
    }
    const next = join(resolved, part)
    let existing = false
    try {
      existing = existsSync(next)
    } catch {
      existing = false
    }
    if (!existing) {
      break
    }
    try {
      resolved = realpathSync(next)
    } catch {
      resolved = next
    }
  }
  for (; i < parts.length; i++) {
    const part = parts[i]
    if (part === undefined) {
      break
    }
    resolved = join(resolved, part)
  }
  return resolved
}

function isPluginMarkerVersion(version: unknown): boolean {
  return version === OWNER_MARKER_VERSION_V1 || version === OWNER_MARKER_VERSION_V2
}

function markerMatches(home: string, profileID: string): boolean {
  const marker = readOwnerMarker(home)
  return (
    marker !== undefined &&
    isPluginMarkerVersion(marker.version) &&
    marker.profileId === profileID
  )
}

function writeMarker(home: string, storageId: string, profileID: string): void {
  const markerPath = join(home, OWNER_MARKER_FILENAME)
  writeFileSync(
    markerPath,
    JSON.stringify({ version: OWNER_MARKER_VERSION_V2, storageId, profileId: profileID }),
    "utf8",
  )
  chmodSync(markerPath, 0o600)
}

function readOwnerMarker(home: string): OwnerMarker | undefined {
  const markerPath = join(home, OWNER_MARKER_FILENAME)
  if (!existsSync(markerPath)) {
    return undefined
  }
  let raw: string
  try {
    raw = readFileSync(markerPath, "utf8")
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== "object") {
    return undefined
  }
  const record = parsed as { version?: unknown; storageId?: unknown; profileId?: unknown }
  if (typeof record.version !== "number" || typeof record.profileId !== "string") {
    return undefined
  }
  if (record.version === OWNER_MARKER_VERSION_V2) {
    if (typeof record.storageId !== "string" || record.storageId.length === 0) {
      return undefined
    }
    return { version: record.version, storageId: record.storageId, profileId: record.profileId }
  }
  const marker: OwnerMarker = { version: record.version, profileId: record.profileId }
  if (typeof record.storageId === "string") {
    marker.storageId = record.storageId
  }
  return marker
}

/**
 * Atomically update the profile id recorded in a plugin owner marker, for both
 * legacy v1 (`{ version: 1, profileId }`) and v2 (`{ version: 2, storageId,
 * profileId }`) markers. The physical directory path is left untouched so
 * renaming a profile never moves its home on disk.
 *
 * Throws with a structured error code (`ERR_OWNER_MARKER_MISSING`,
 * `ERR_OWNER_MARKER_VERSION`, `ERR_OWNER_MARKER_MISMATCH`) when the home has no
 * valid plugin marker, carries an unknown marker version, or the marker's
 * profile id does not match `oldProfileID`, so user-owned directories are never
 * corrupted.
 */
export function updateOwnerMarkerProfileId(
  home: string,
  oldProfileID: string,
  newProfileID: string,
): void {
  const marker = readOwnerMarker(home)
  if (marker === undefined) {
    throw new Error(
      `ERR_OWNER_MARKER_MISSING: no plugin owner marker at ${home}; refusing to update profile id`,
    )
  }
  if (!isPluginMarkerVersion(marker.version)) {
    throw new Error(
      `ERR_OWNER_MARKER_VERSION: unknown owner marker version ${marker.version} at ${home}`,
    )
  }
  if (marker.profileId !== oldProfileID) {
    throw new Error(
      `ERR_OWNER_MARKER_MISMATCH: owner marker at ${home} is for profile "${marker.profileId}", not "${oldProfileID}"`,
    )
  }

  const next: { version: number; storageId?: string; profileId: string } = {
    version: marker.version,
    profileId: newProfileID,
  }
  if (marker.version === OWNER_MARKER_VERSION_V2 && typeof marker.storageId === "string") {
    next.storageId = marker.storageId
  }

  const markerPath = join(home, OWNER_MARKER_FILENAME)
  const tmpPath = join(home, `.${OWNER_MARKER_FILENAME}.tmp-${randomUUID()}`)
  writeFileSync(tmpPath, JSON.stringify(next), "utf8")
  chmodSync(tmpPath, 0o600)
  renameSync(tmpPath, markerPath)
}

/**
 * Inspect the ownership of a profile home without following symlinks.
 */
export async function inspectProfileOwnership(home: string, profileID: string): Promise<"plugin" | "user" | "invalid"> {
  let stat: Stats
  try {
    stat = lstatSync(home)
  } catch {
    return "invalid"
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return "invalid"
  }
  return markerMatches(home, profileID) ? "plugin" : "user"
}

/**
 * Remove a profile home only when the plugin owns it through a matching marker.
 * Symlinked paths are never followed and nothing outside the directory is
 * deleted.
 */
export async function removeProfileHome(home: string, profileID: string): Promise<"removed" | "retained" | "not-owned"> {
  let stat: Stats
  try {
    stat = lstatSync(home)
  } catch {
    return "retained"
  }
  if (stat.isSymbolicLink()) {
    return "not-owned"
  }
  if (!stat.isDirectory()) {
    return "retained"
  }

  const marker = readOwnerMarker(home)
  if (marker === undefined) {
    return "retained"
  }
  if (!isPluginMarkerVersion(marker.version) || marker.profileId !== profileID) {
    return "not-owned"
  }

  rmSync(home, { recursive: true, force: true })
  return "removed"
}
