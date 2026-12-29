/**
 * Persistent user-configured custom ACP backend definitions at
 * `~/.dsh-tui/acp-backends.json` (`{ version: 1, backends: [...] }`).
 *
 * Strict validation and fail-closed reads:
 * - Every entry id must pass `BACKEND_ID_PATTERN` and never collide with
 *   `BUILTIN_BACKEND_IDS` or `ACP_BUILTIN_PRESET_IDS`.
 * - Every string field rejects NUL bytes (`\0`); non-string `env` values are
 *   filtered out while NUL bytes in keys/values reject the entry.
 * - Missing file reads as an empty list; corrupted JSON or unsupported schema
 *   versions log a warning and fail closed (returning `[]` on read and refusing
 *   to clobber the file on save/remove).
 * - Writes use a same-directory temp file (`0o600`) + atomic rename with
 *   Windows `EPERM`/`EBUSY` backoff retry.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import {
  ACP_BUILTIN_PRESET_IDS,
  type CustomAcpBackendEntry,
  type CustomAcpBackendInput,
  type CustomAcpSaveResult,
} from './adapter/ports/acp-backends.js'
import { isBackendIdSyntax } from './agent/backend-manifest.js'
import { BUILTIN_BACKEND_IDS } from './kernelPrefs.js'
import { logForDebugging } from './utils/debug.js'
import { DATA_DIR } from './utils/paths.js'

export const ACP_BACKENDS_SCHEMA_VERSION = 1 as const

const RESERVED_CUSTOM_ACP_IDS: ReadonlySet<string> = new Set<string>([
  ...BUILTIN_BACKEND_IDS,
  ...ACP_BUILTIN_PRESET_IDS,
])

const FORBIDDEN_ENV_KEYS: ReadonlySet<string> = new Set<string>([
  '__proto__',
  'prototype',
  'constructor',
])

/** Default storage path under the TUI data directory (`~/.dsh-tui/acp-backends.json`). */
export function acpBackendsFilePath(dataDir: string = DATA_DIR): string {
  return join(dataDir, 'acp-backends.json')
}

/** Whether `id` is owned by a built-in kernel or built-in ACP preset. */
export function isReservedCustomAcpId(id: string): boolean {
  return RESERVED_CUSTOM_ACP_IDS.has(id)
}

function hasNullByte(value: string): boolean {
  return value.includes('\0')
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateStringArray(
  value: unknown,
  field: string,
  required: boolean,
): { readonly ok: true; readonly items: readonly string[] | undefined } | { readonly ok: false; readonly error: string } {
  if (value === undefined) {
    return { ok: true, items: required ? [] : undefined }
  }
  if (!Array.isArray(value)) {
    return { ok: false, error: `${field} must be an array of strings` }
  }
  const items: string[] = []
  for (let i = 0; i < value.length; i++) {
    const item: unknown = value[i]
    if (typeof item !== 'string') {
      return { ok: false, error: `${field}[${i}] must be a string` }
    }
    if (hasNullByte(item)) {
      return { ok: false, error: `${field}[${i}] must not contain NUL bytes` }
    }
    items.push(item)
  }
  return { ok: true, items }
}

/** Validate and normalize one custom ACP backend definition. Pure. */
export function validateCustomAcpBackend(input: unknown): CustomAcpSaveResult {
  if (!isPlainRecord(input)) {
    return { ok: false, error: 'Custom ACP backend entry must be an object' }
  }

  if (typeof input.id !== 'string' || hasNullByte(input.id)) {
    return { ok: false, error: 'id must be a string without NUL bytes' }
  }
  const id = input.id.trim()
  if (!isBackendIdSyntax(id)) {
    return {
      ok: false,
      error: `Invalid backend id "${id}" (use lowercase letters, digits, and dashes, max 32 chars)`,
    }
  }
  if (isReservedCustomAcpId(id)) {
    return { ok: false, error: `Backend id "${id}" is reserved for a built-in kernel or ACP preset` }
  }

  if (typeof input.label !== 'string' || hasNullByte(input.label)) {
    return { ok: false, error: 'label must be a non-empty string without NUL bytes' }
  }
  const label = input.label.trim()
  if (label === '') {
    return { ok: false, error: 'label must not be empty' }
  }

  let shortLabel: string | undefined
  if (input.shortLabel !== undefined) {
    if (typeof input.shortLabel !== 'string' || hasNullByte(input.shortLabel)) {
      return { ok: false, error: 'shortLabel must be a string without NUL bytes' }
    }
    const trimmed = input.shortLabel.trim()
    if (trimmed !== '') shortLabel = trimmed
  }

  if (typeof input.command !== 'string' || hasNullByte(input.command)) {
    return { ok: false, error: 'command must be a non-empty string without NUL bytes' }
  }
  const command = input.command.trim()
  if (command === '') {
    return { ok: false, error: 'command must not be empty' }
  }

  const parsedArgs = validateStringArray(input.args, 'args', true)
  if (!parsedArgs.ok) return parsedArgs
  const args = parsedArgs.items ?? []

  let env: Record<string, string> | undefined
  if (input.env !== undefined) {
    if (!isPlainRecord(input.env)) {
      return { ok: false, error: 'env must be an object mapping variable names to strings' }
    }
    const cleanEnv: Record<string, string> = {}
    let count = 0
    for (const [key, value] of Object.entries(input.env)) {
      if (hasNullByte(key)) {
        return { ok: false, error: 'env keys must not contain NUL bytes' }
      }
      if (key === '' || key.includes('=') || FORBIDDEN_ENV_KEYS.has(key)) {
        return { ok: false, error: `Invalid env key "${key}"` }
      }
      if (typeof value !== 'string') {
        // Filter non-string env values from untrusted/hand-edited JSON.
        continue
      }
      if (hasNullByte(value)) {
        return { ok: false, error: `env.${key} must not contain NUL bytes` }
      }
      cleanEnv[key] = value
      count += 1
    }
    if (count > 0) env = cleanEnv
  }

  let cwd: string | undefined
  if (input.cwd !== undefined) {
    if (typeof input.cwd !== 'string' || hasNullByte(input.cwd)) {
      return { ok: false, error: 'cwd must be a string without NUL bytes' }
    }
    const trimmed = input.cwd.trim()
    if (trimmed !== '') cwd = trimmed
  }

  let versionArgs: readonly string[] | undefined
  if (input.versionArgs !== undefined) {
    const parsedVersionArgs = validateStringArray(input.versionArgs, 'versionArgs', false)
    if (!parsedVersionArgs.ok) return parsedVersionArgs
    if (parsedVersionArgs.items !== undefined && parsedVersionArgs.items.length > 0) {
      versionArgs = parsedVersionArgs.items
    }
  }

  let hint: string | undefined
  if (input.hint !== undefined) {
    if (typeof input.hint !== 'string' || hasNullByte(input.hint)) {
      return { ok: false, error: 'hint must be a string without NUL bytes' }
    }
    const trimmed = input.hint.trim()
    if (trimmed !== '') hint = trimmed
  }

  const entry: CustomAcpBackendEntry = {
    id,
    label,
    ...(shortLabel === undefined ? {} : { shortLabel }),
    command,
    args,
    ...(env === undefined ? {} : { env }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(versionArgs === undefined ? {} : { versionArgs }),
    ...(hint === undefined ? {} : { hint }),
  }
  return { ok: true, entry }
}

type StoreLoadResult =
  | { readonly status: 'missing'; readonly entries: readonly CustomAcpBackendEntry[]; readonly warnings: readonly string[] }
  | { readonly status: 'ok'; readonly entries: readonly CustomAcpBackendEntry[]; readonly warnings: readonly string[] }
  | { readonly status: 'corrupt'; readonly error: string; readonly entries: readonly CustomAcpBackendEntry[] }

function loadStoreFile(file: string): StoreLoadResult {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    const code = typeof error === 'object' && error !== null ? String((error as NodeJS.ErrnoException).code) : ''
    if (code === 'ENOENT') {
      return { status: 'missing', entries: [], warnings: [] }
    }
    const detail = error instanceof Error ? error.message : String(error)
    return { status: 'corrupt', error: `failed to read custom ACP config (${detail})`, entries: [] }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { status: 'corrupt', error: `corrupt JSON in custom ACP config (${detail})`, entries: [] }
  }

  if (
    !isPlainRecord(parsed)
    || parsed.version !== ACP_BACKENDS_SCHEMA_VERSION
    || !Array.isArray(parsed.backends)
  ) {
    return {
      status: 'corrupt',
      error: `invalid custom ACP config schema (expected { version: ${ACP_BACKENDS_SCHEMA_VERSION}, backends: [...] })`,
      entries: [],
    }
  }

  const entries: CustomAcpBackendEntry[] = []
  const seen = new Set<string>()
  const warnings: string[] = []
  for (let i = 0; i < parsed.backends.length; i++) {
    const validated = validateCustomAcpBackend(parsed.backends[i])
    if (!validated.ok) {
      warnings.push(`dsh-tui: ignored invalid custom ACP backend[${i}]: ${validated.error}`)
      continue
    }
    if (seen.has(validated.entry.id)) {
      warnings.push(`dsh-tui: ignored duplicate custom ACP backend id "${validated.entry.id}"`)
      continue
    }
    seen.add(validated.entry.id)
    entries.push(validated.entry)
  }
  return { status: 'ok', entries, warnings }
}

/**
 * Read validated custom ACP backend entries. Missing files return `[]`;
 * corrupted JSON or unsupported schemas log a warning and fail closed (`[]`).
 */
export function readCustomAcpBackends(
  file: string = acpBackendsFilePath(),
  warn: (message: string) => void = logForDebugging,
): readonly CustomAcpBackendEntry[] {
  const loaded = loadStoreFile(file)
  if (loaded.status === 'corrupt') {
    warn(`dsh-tui: ${loaded.error}`)
    return []
  }
  for (const warning of loaded.warnings) warn(warning)
  return loaded.entries
}

/** Read only the validated custom ACP backend ids (used by Stage 1 entry routing). */
export function readCustomAcpBackendIds(
  file: string = acpBackendsFilePath(),
  warn: (message: string) => void = logForDebugging,
): readonly string[] {
  return readCustomAcpBackends(file, warn).map(entry => entry.id)
}

/** Makes every temp file name unique within this process. */
let temporarySequence = 0
/** Wait cell for the Windows rename retry below. */
const waitCell = new Int32Array(new SharedArrayBuffer(4))

/**
 * Rename the temp file over the target. Windows can refuse with transient
 * EPERM/EBUSY while another process reads the file, so retry with exponential
 * backoff before propagating the error.
 */
function renameIntoPlace(temporary: string, target: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(temporary, target)
      return
    } catch (error) {
      const code = typeof error === 'object' && error !== null ? String((error as NodeJS.ErrnoException).code) : ''
      if (process.platform !== 'win32' || attempt >= 7 || (code !== 'EPERM' && code !== 'EBUSY')) throw error
      Atomics.wait(waitCell, 0, 0, 2 ** attempt)
    }
  }
}

export type CustomAcpWriteResult =
  | { readonly ok: true; readonly entries: readonly CustomAcpBackendEntry[] }
  | { readonly ok: false; readonly error: string }

/** Validate all entries (rejecting duplicates) and write the store atomically. */
export function writeCustomAcpBackends(
  inputs: readonly CustomAcpBackendInput[],
  file: string = acpBackendsFilePath(),
  warn: (message: string) => void = logForDebugging,
): CustomAcpWriteResult {
  const validated: CustomAcpBackendEntry[] = []
  const seen = new Set<string>()
  for (let i = 0; i < inputs.length; i++) {
    const result = validateCustomAcpBackend(inputs[i])
    if (!result.ok) {
      return { ok: false, error: `Entry[${i}]: ${result.error}` }
    }
    if (seen.has(result.entry.id)) {
      return { ok: false, error: `Duplicate custom ACP backend id "${result.entry.id}"` }
    }
    seen.add(result.entry.id)
    validated.push(result.entry)
  }

  const temporary = join(dirname(file), `.${basename(file)}.${process.pid}.${Date.now()}.${temporarySequence++}.tmp`)
  try {
    mkdirSync(dirname(file), { recursive: true })
    const payload = `${JSON.stringify({ version: ACP_BACKENDS_SCHEMA_VERSION, backends: validated }, null, 2)}\n`
    writeFileSync(temporary, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    renameIntoPlace(temporary, file)
    return { ok: true, entries: validated }
  } catch (error) {
    try {
      rmSync(temporary, { force: true })
    } catch {
      // Leave the existing target intact.
    }
    const detail = error instanceof Error ? error.message : String(error)
    warn(`dsh-tui: custom ACP config write failed (${detail})`)
    return { ok: false, error: `Failed to write custom ACP config: ${detail}` }
  }
}

/** Add or update one custom ACP backend entry in the store atomically. */
export function saveCustomAcpBackend(
  input: CustomAcpBackendInput,
  file: string = acpBackendsFilePath(),
  warn: (message: string) => void = logForDebugging,
): CustomAcpSaveResult {
  const validated = validateCustomAcpBackend(input)
  if (!validated.ok) return validated

  const loaded = loadStoreFile(file)
  if (loaded.status === 'corrupt') {
    warn(`dsh-tui: refusing to overwrite ${loaded.error}`)
    return { ok: false, error: loaded.error }
  }
  for (const warning of loaded.warnings) warn(warning)

  const existingIndex = loaded.entries.findIndex(item => item.id === validated.entry.id)
  const next = existingIndex >= 0
    ? loaded.entries.map((item, idx) => (idx === existingIndex ? validated.entry : item))
    : [...loaded.entries, validated.entry]

  const written = writeCustomAcpBackends(next, file, warn)
  if (!written.ok) return written
  return { ok: true, entry: validated.entry }
}

/** Remove one custom ACP backend entry by id. Returns true only if removed and written. */
export function removeCustomAcpBackend(
  id: string,
  file: string = acpBackendsFilePath(),
  warn: (message: string) => void = logForDebugging,
): boolean {
  const normalizedId = typeof id === 'string' ? id.trim() : ''
  if (normalizedId === '') return false

  const loaded = loadStoreFile(file)
  if (loaded.status === 'corrupt') {
    warn(`dsh-tui: refusing to modify ${loaded.error}`)
    return false
  }
  if (loaded.status === 'missing') return false
  for (const warning of loaded.warnings) warn(warning)

  const next = loaded.entries.filter(item => item.id !== normalizedId)
  if (next.length === loaded.entries.length) return false

  const written = writeCustomAcpBackends(next, file, warn)
  return written.ok
}
