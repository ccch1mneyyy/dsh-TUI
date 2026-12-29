/**
 * Unified cross-platform CLI executable discovery (pure Node builtins, zero
 * external dependencies). Shared by `claude`, `codex`, `acp`, and downstream
 * headless hosts (`dsh-go` runtime `hub.js` / `login.js` / `dsh.js`).
 *
 * Design highlights:
 * - Zero child processes during discovery (`readdirSync` per directory with a
 *   short-TTL negative cache avoids Windows Defender stat storms).
 * - Never scans bare CWD; skips `*\Microsoft\WindowsApps`; filters Windows GUI
 *   PE executables (`Subsystem === 2`) and Electron desktop bundles
 *   (`resources/app.asar`, `Update.exe`) so scanning never launches a GUI window.
 * - Coordinates Windows `PATHEXT` (`.exe`/`.cmd`/`.bat`/`.ps1`, promoting `.ps1`
 *   to same-directory siblings first) and unwraps npm/pnpm/yarn/bun/scoop shims
 *   (`%~dp0`, `%dp0%`, `$basedir`, `$PSScriptRoot`, `.cjs`), never passing a raw
 *   extensionless POSIX sh-shim to Windows `CreateProcess`.
 * - Reads `package.json` versions directly from shims/symlinks/Volta metadata
 *   without spawning a subprocess whenever available.
 */
import { execFile } from 'node:child_process'
import { accessSync, closeSync, constants, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { posix, win32 } from 'node:path'
import type { ExecutableSource } from '../../agent/backend.js'
import { spawnCommand } from './spawn-command.js'

export type { ExecutableSource }

export interface BinDirEntry {
  readonly dir: string
  readonly source: ExecutableSource
}

export interface LocatedExecutable {
  readonly executablePath: string
  readonly realPath: string
  readonly source: ExecutableSource
  readonly offPath: boolean
  readonly isScript: boolean
  readonly shimTarget?: string
  readonly packageVersion?: string
}

export interface LocateExecutableOptions {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly cwd?: string
  readonly executableOverride?: string
  readonly envVar?: string
  readonly platform?: NodeJS.Platform
  readonly includeUserBinDirs?: boolean
  readonly skipGui?: boolean
  readonly resolveShims?: boolean
  readonly pathext?: string
}

export interface GetUserBinDirsOptions {
  readonly platform?: NodeJS.Platform
}

export interface ProbeVersionOptions {
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly timeoutMs?: number
  readonly maxOutputBytes?: number
  readonly parse?: (stdout: string, stderr: string) => string | undefined
  readonly useNodeForScripts?: boolean
}

export interface ProbeVersionResult {
  readonly version?: string
  readonly diagnostic?: string
  readonly failed?: boolean
  readonly timedOut?: boolean
  readonly exitCode?: number | null
  readonly errorCode?: string
}

/** Script suffixes recognized by shim unwrapping and Node script probing. */
export const SCRIPT_SUFFIXES = ['.js', '.mjs', '.cjs', '.tsx', '.ts', '.jsx'] as const

const RUNTIME_DECOYS = new Set([
  'node', 'node.exe',
  'bun', 'bun.exe',
  'deno', 'deno.exe',
  'pwsh', 'pwsh.exe',
  'powershell', 'powershell.exe',
  'cmd', 'cmd.exe',
  'sh', 'bash', 'env',
])

const SPAWNABLE_WIN_EXTS = ['.exe', '.cmd', '.bat', '.com', '.ps1'] as const
const DEFAULT_WIN_EXTS = ['.exe', '.cmd', '.bat', '.com', '.ps1'] as const
const SHIM_READ_LIMIT = 64 * 1024
const DIR_CACHE_TTL_MS = 2_000
const DIR_SETTLE_MS = 100
const GUI_CACHE_TTL_MS = 2_000
const DEFAULT_PROBE_TIMEOUT_MS = 10_000
const DEFAULT_PROBE_MAX_BUFFER = 256 * 1024

interface DirCacheEntry {
  readonly expiresAt: number
  /** Directory mtime when read, or null when missing/unreadable. */
  readonly mtimeMs: number | null
  /** Lowercased name -> actual entry name on win32; exact name -> name on POSIX; null when missing/unreadable. */
  readonly entries: ReadonlyMap<string, string> | null
}

interface GuiCacheEntry {
  readonly expiresAt: number
  readonly isGui: boolean
}

const dirCache = new Map<string, DirCacheEntry>()
const guiCache = new Map<string, GuiCacheEntry>()

/** Clear directory-listing negative caches and GUI-detection caches (call on `refresh=1`). */
export function invalidateScanCache(): void {
  dirCache.clear()
  guiCache.clear()
}

function pathModuleFor(platform: NodeJS.Platform): typeof win32 | typeof posix {
  return platform === 'win32' ? win32 : posix
}

function stripTrailingSeparators(raw: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    if (/^[a-zA-Z]:[\\/]+$/u.test(raw)) return `${raw.slice(0, 2)}\\`
    if (/^[\\/]+$/u.test(raw)) return '\\'
    return raw.replace(/[\\/]+$/u, '')
  }
  if (/^\/+$/u.test(raw)) return '/'
  return raw.replace(/\/+$/u, '')
}

function normKey(filePath: string, platform: NodeJS.Platform): string {
  const normalized = stripTrailingSeparators(pathModuleFor(platform).normalize(filePath), platform)
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** Whether `filePath` ends with a known JS/TS script suffix. */
export function isScriptFile(filePath: string): boolean {
  const lower = filePath.toLowerCase()
  return SCRIPT_SUFFIXES.some(suffix => lower.endsWith(suffix))
}

/** Whether `dir` is Windows' Store execution-alias directory (`*\Microsoft\WindowsApps`). */
export function isWindowsAppsDir(dir: string): boolean {
  return /(?:^|[\\/])microsoft[\\/]windowsapps(?:[\\/]|$)/iu.test(dir)
}

/**
 * Split a `PATH` string into clean directory entries:
 * - Strips surrounding double quotes on Windows (`"C:\Program Files\nodejs"`).
 * - Skips empty segments and bare CWD markers (`.` / `./` / `.\`).
 * - Strips non-root trailing slashes and deduplicates (case-insensitively on Windows).
 */
export function splitPathEnv(pathValue: string | undefined, platform: NodeJS.Platform = process.platform): string[] {
  if (pathValue === undefined || pathValue === '') return []
  const delimiter = platform === 'win32' ? ';' : ':'
  const seen = new Set<string>()
  const result: string[] = []
  for (const rawSegment of pathValue.split(delimiter)) {
    let segment = rawSegment.trim()
    if (platform === 'win32') {
      segment = segment.replace(/^"+|"+$/gu, '').trim()
    }
    if (segment === '' || segment === '.' || segment === './' || segment === '.\\') continue
    const cleaned = stripTrailingSeparators(segment, platform)
    if (cleaned === '' || cleaned === '.') continue
    const key = platform === 'win32' ? cleaned.toLowerCase() : cleaned
    if (seen.has(key)) continue
    seen.add(key)
    result.push(cleaned)
  }
  return result
}

/** Look up an env variable (case-insensitively on Windows, exact on POSIX). */
export function getEnvValue(
  env: Readonly<Record<string, string | undefined>> | undefined,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (env === undefined) return undefined
  if (platform !== 'win32') return env[name]
  const direct = env[name]
  if (direct !== undefined) return direct
  const target = name.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target && value !== undefined) return value
  }
  return undefined
}

/** Whether `env` explicitly carries a `PATH` (or `Path` on Windows) key with a string value. */
export function hasPathKey(
  env: Readonly<Record<string, string | undefined>> | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env === undefined) return false
  if (platform !== 'win32') return typeof env.PATH === 'string'
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === 'path' && typeof value === 'string') return true
  }
  return false
}

/** Read the effective `PATH` value (merging duplicate `Path`/`PATH` entries on Windows). */
export function getPathValue(
  env: Readonly<Record<string, string | undefined>> | undefined,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (env === undefined) return undefined
  if (platform !== 'win32') return typeof env.PATH === 'string' ? env.PATH : undefined
  const values: string[] = []
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === 'path' && typeof value === 'string') values.push(value)
  }
  if (values.length === 0) return undefined
  if (values.length === 1) return values[0]
  return splitPathEnv(values.join(';'), 'win32').join(';')
}

/**
 * Normalize and merge environment records safely across platforms:
 * - On Windows, deduplicates keys case-insensitively (eliminating duplicate
 *   `Path`/`PATH` collisions that break `CreateProcess` PATH lookups) and
 *   normalizes `Path`/`PATH` to canonical `PATH`.
 * - Honors `undefined` values in `overrides` as explicit unsets (Proxy-safe for
 *   dynamic env overlays such as `dsh-go`'s `acp-env.js`).
 */
export function normalizeEnv(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  overrides?: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  if (platform !== 'win32') {
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(baseEnv)) {
      if (value !== undefined) out[key] = value
    }
    if (overrides !== undefined) {
      for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete out[key]
        else out[key] = value
      }
    }
    return out
  }

  const byLower = new Map<string, { key: string; value: string }>()
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    const lower = key.toLowerCase()
    if (lower === 'path') {
      const prev = byLower.get('path')
      const merged = prev === undefined
        ? value
        : splitPathEnv(`${prev.value};${value}`, 'win32').join(';')
      byLower.set('path', { key: 'PATH', value: merged })
    } else {
      byLower.set(lower, { key, value })
    }
  }
  if (overrides !== undefined) {
    let sawOverridePath = false
    for (const [key, value] of Object.entries(overrides)) {
      const lower = key.toLowerCase()
      if (value === undefined) {
        byLower.delete(lower)
        if (lower === 'path') sawOverridePath = false
        continue
      }
      if (lower === 'path') {
        const prev = sawOverridePath ? byLower.get('path') : undefined
        const merged = prev === undefined
          ? value
          : splitPathEnv(`${prev.value};${value}`, 'win32').join(';')
        byLower.set('path', { key: 'PATH', value: merged })
        sawOverridePath = true
      } else {
        byLower.set(lower, { key, value })
      }
    }
  }
  const out: Record<string, string> = {}
  for (const { key, value } of byLower.values()) out[key] = value
  return out
}

/**
 * Merge two override layers while preserving explicit `undefined` unsets
 * (used when combining `host.env` and ACP `spec.env` before spawning).
 */
export function mergeEnvOverrides(
  base: Readonly<Record<string, string | undefined>> | undefined,
  overrides: Readonly<Record<string, string | undefined>> | undefined,
  platform: NodeJS.Platform = process.platform,
): Record<string, string | undefined> | undefined {
  if (base === undefined) return overrides === undefined ? undefined : { ...overrides }
  if (overrides === undefined) return { ...base }
  if (platform !== 'win32') return { ...base, ...overrides }
  const byLower = new Map<string, { key: string; value: string | undefined }>()
  for (const [key, value] of Object.entries(base)) {
    const lower = key.toLowerCase()
    byLower.set(lower, { key: lower === 'path' ? 'PATH' : key, value })
  }
  for (const [key, value] of Object.entries(overrides)) {
    const lower = key.toLowerCase()
    byLower.set(lower, { key: lower === 'path' ? 'PATH' : key, value })
  }
  const out: Record<string, string | undefined> = {}
  for (const { key, value } of byLower.values()) out[key] = value
  return out
}

/** Parse leading `v?major(.minor(.patch)?)` for numeric semver sorting. */
export function parseSemverTuple(name: string): readonly [number, number, number] | undefined {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/u.exec(name.trim())
  if (match === null) return undefined
  return [Number(match[1]), Number(match[2] ?? '0'), Number(match[3] ?? '0')]
}

/** Sort version directory names in descending numeric semver order (`v22` > `v20` > `v9`). */
export function compareSemverDesc(a: string, b: string): number {
  const pa = parseSemverTuple(a)
  const pb = parseSemverTuple(b)
  if (pa !== undefined && pb !== undefined) {
    if (pa[0] !== pb[0]) return pb[0] - pa[0]
    if (pa[1] !== pb[1]) return pb[1] - pa[1]
    if (pa[2] !== pb[2]) return pb[2] - pa[2]
  } else if (pa !== undefined) {
    return -1
  } else if (pb !== undefined) {
    return 1
  }
  return b.localeCompare(a)
}

function listSubdirsSemverDesc(parentDir: string): string[] {
  let names: string[]
  try {
    names = readdirSync(parentDir)
  } catch {
    return []
  }
  return names
    .filter(name => parseSemverTuple(name) !== undefined)
    .sort(compareSemverDesc)
}

function resolveHomeDir(env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform): string {
  const first = platform === 'win32'
    ? getEnvValue(env, 'USERPROFILE', platform)
    : getEnvValue(env, 'HOME', platform)
  const second = platform === 'win32'
    ? getEnvValue(env, 'HOME', platform)
    : getEnvValue(env, 'USERPROFILE', platform)
  for (const candidate of [first, second]) {
    if (candidate !== undefined && candidate.trim() !== '') return candidate.trim()
  }
  return homedir()
}

function readNpmrcPrefix(home: string, platform: NodeJS.Platform): string | undefined {
  if (home === '') return undefined
  const p = pathModuleFor(platform)
  const npmrc = p.join(home, '.npmrc')
  let content: string
  try {
    content = readFileSync(npmrc, 'utf8')
  } catch {
    return undefined
  }
  let prefix: string | undefined
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue
    const match = /^prefix\s*=\s*(.+)$/iu.exec(line)
    if (match === null) continue
    let val = (match[1] ?? '').trim().replace(/^["']|["']$/gu, '').trim()
    if (val === '') continue
    if (val === '~') val = home
    else if (val.startsWith('~/') || val.startsWith('~\\')) val = p.join(home, val.slice(2))
    prefix = val
  }
  return prefix
}

function resolvePosixNvmDefault(nvmDir: string, versions: readonly string[]): string | undefined {
  const aliasFile = (rel: string): string | undefined => {
    try {
      const value = readFileSync(posix.join(nvmDir, 'alias', rel), 'utf8').trim()
      return value === '' ? undefined : value
    } catch {
      return undefined
    }
  }
  let target = aliasFile('default')
  const seen = new Set<string>()
  for (let hop = 0; hop < 10 && target !== undefined; hop++) {
    if (seen.has(target)) break
    seen.add(target)
    if (target === 'none' || target === 'system') return undefined
    if (target === 'node' || target === 'stable') {
      const latest = versions[0]
      return latest === undefined ? undefined : posix.join(nvmDir, 'versions', 'node', latest, 'bin')
    }
    if (target === 'lts/*') {
      try {
        const ltsNames = readdirSync(posix.join(nvmDir, 'alias', 'lts')).filter(n => !n.startsWith('.')).sort()
        const latestLts = ltsNames.at(-1)
        if (latestLts !== undefined) {
          target = aliasFile(posix.join('lts', latestLts))
          continue
        }
      } catch {
        // Fall through to partial version matching
      }
      break
    }
    const exact = versions.find(v => v === target || v === `v${target}`)
    if (exact !== undefined) return posix.join(nvmDir, 'versions', 'node', exact, 'bin')
    const nested = aliasFile(target)
    if (nested !== undefined) {
      target = nested
      continue
    }
    const cleanPrefix = target.replace(/^v/u, '')
    if (/^\d+(?:\.\d+){0,2}$/u.test(cleanPrefix)) {
      const matched = versions.find(v => {
        const stripped = v.replace(/^v/u, '')
        return stripped === cleanPrefix || stripped.startsWith(`${cleanPrefix}.`)
      })
      if (matched !== undefined) return posix.join(nvmDir, 'versions', 'node', matched, 'bin')
    }
    break
  }
  return undefined
}

/**
 * Enumerate cross-platform user and package-manager CLI bin directories in
 * priority order, tagged with their {@link ExecutableSource}.
 */
export function getUserBinDirs(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: GetUserBinDirsOptions = {},
): BinDirEntry[] {
  const platform = options.platform ?? process.platform
  const p = pathModuleFor(platform)
  const home = resolveHomeDir(env, platform)
  const seen = new Set<string>()
  const entries: BinDirEntry[] = []

  const push = (dir: string | undefined, source: ExecutableSource): void => {
    if (dir === undefined) return
    const trimmed = dir.trim()
    if (trimmed === '') return
    const cleaned = stripTrailingSeparators(p.normalize(trimmed), platform)
    if (cleaned === '' || cleaned === '.') return
    if (platform === 'win32' && isWindowsAppsDir(cleaned)) return
    const key = platform === 'win32' ? cleaned.toLowerCase() : cleaned
    if (seen.has(key)) return
    seen.add(key)
    entries.push({ dir: cleaned, source })
  }

  const npmrcPrefix = readNpmrcPrefix(home, platform)

  if (platform === 'win32') {
    const appData = getEnvValue(env, 'APPDATA', 'win32') || (home !== '' ? p.join(home, 'AppData', 'Roaming') : undefined)
    const localAppData = getEnvValue(env, 'LOCALAPPDATA', 'win32') || (home !== '' ? p.join(home, 'AppData', 'Local') : undefined)
    const programData = getEnvValue(env, 'ProgramData', 'win32')
    const programFiles = getEnvValue(env, 'ProgramFiles', 'win32')

    // Local user bin (Claude native installer, pipx, uv, etc.)
    if (home !== '') push(p.join(home, '.local', 'bin'), 'local-bin')

    // npm
    const npmConfigPrefix = getEnvValue(env, 'NPM_CONFIG_PREFIX', 'win32')
    if (npmConfigPrefix !== undefined && npmConfigPrefix !== '') push(npmConfigPrefix, 'npm')
    if (npmrcPrefix !== undefined) push(npmrcPrefix, 'npm')
    if (appData !== undefined) push(p.join(appData, 'npm'), 'npm')

    // pnpm
    const pnpmHome = getEnvValue(env, 'PNPM_HOME', 'win32')
    if (pnpmHome !== undefined && pnpmHome !== '') {
      push(pnpmHome, 'pnpm')
      push(p.join(pnpmHome, 'bin'), 'pnpm')
    }
    if (localAppData !== undefined) {
      push(p.join(localAppData, 'pnpm'), 'pnpm')
      push(p.join(localAppData, 'pnpm', 'bin'), 'pnpm')
    }

    // yarn
    if (home !== '') push(p.join(home, '.yarn', 'bin'), 'yarn')
    if (localAppData !== undefined) push(p.join(localAppData, 'Yarn', 'bin'), 'yarn')

    // bun
    const bunInstall = getEnvValue(env, 'BUN_INSTALL', 'win32')
    if (bunInstall !== undefined && bunInstall !== '') push(p.join(bunInstall, 'bin'), 'bun')
    if (home !== '') push(p.join(home, '.bun', 'bin'), 'bun')

    // volta
    const voltaHome = getEnvValue(env, 'VOLTA_HOME', 'win32')
    if (voltaHome !== undefined && voltaHome !== '') push(p.join(voltaHome, 'bin'), 'volta')
    if (localAppData !== undefined) push(p.join(localAppData, 'Volta', 'bin'), 'volta')
    if (home !== '') push(p.join(home, '.volta', 'bin'), 'volta')

    // fnm: multishell -> aliases\default -> node-versions\*\installation (semver desc)
    const fnmMultishell = getEnvValue(env, 'FNM_MULTISHELL_PATH', 'win32')
    if (fnmMultishell !== undefined && fnmMultishell !== '') push(fnmMultishell, 'fnm')
    const fnmRoots = [
      getEnvValue(env, 'FNM_DIR', 'win32'),
      appData !== undefined ? p.join(appData, 'fnm') : undefined,
      localAppData !== undefined ? p.join(localAppData, 'fnm') : undefined,
      home !== '' ? p.join(home, '.fnm') : undefined,
    ]
    for (const root of fnmRoots) {
      if (root === undefined || root === '') continue
      push(p.join(root, 'aliases', 'default'), 'fnm')
      const versionsDir = p.join(root, 'node-versions')
      for (const ver of listSubdirsSemverDesc(versionsDir)) {
        push(p.join(versionsDir, ver, 'installation'), 'fnm')
      }
    }

    // nvm-windows: NVM_SYMLINK -> NVM_HOME\* / %APPDATA%\nvm\* (semver desc)
    const nvmSymlink = getEnvValue(env, 'NVM_SYMLINK', 'win32')
    if (nvmSymlink !== undefined && nvmSymlink !== '') push(nvmSymlink, 'nvm')
    const nvmRoots = [
      getEnvValue(env, 'NVM_HOME', 'win32'),
      appData !== undefined ? p.join(appData, 'nvm') : undefined,
      localAppData !== undefined ? p.join(localAppData, 'nvm') : undefined,
    ]
    for (const root of nvmRoots) {
      if (root === undefined || root === '') continue
      for (const ver of listSubdirsSemverDesc(root)) {
        push(p.join(root, ver), 'nvm')
      }
    }

    // mise & asdf
    const miseDataDir = getEnvValue(env, 'MISE_DATA_DIR', 'win32')
    if (miseDataDir !== undefined && miseDataDir !== '') push(p.join(miseDataDir, 'shims'), 'mise')
    if (localAppData !== undefined) push(p.join(localAppData, 'mise', 'shims'), 'mise')
    if (home !== '') push(p.join(home, '.local', 'share', 'mise', 'shims'), 'mise')
    const asdfDataDir = getEnvValue(env, 'ASDF_DATA_DIR', 'win32')
    if (asdfDataDir !== undefined && asdfDataDir !== '') push(p.join(asdfDataDir, 'shims'), 'asdf')
    if (home !== '') push(p.join(home, '.asdf', 'shims'), 'asdf')

    // Scoop
    const scoop = getEnvValue(env, 'SCOOP', 'win32')
    if (scoop !== undefined && scoop !== '') push(p.join(scoop, 'shims'), 'scoop')
    if (home !== '') push(p.join(home, 'scoop', 'shims'), 'scoop')
    const scoopGlobal = getEnvValue(env, 'SCOOP_GLOBAL', 'win32')
    if (scoopGlobal !== undefined && scoopGlobal !== '') push(p.join(scoopGlobal, 'shims'), 'scoop')

    // WinGet Links
    if (localAppData !== undefined) push(p.join(localAppData, 'Microsoft', 'WinGet', 'Links'), 'winget')

    // Chocolatey
    const chocoInstall = getEnvValue(env, 'ChocolateyInstall', 'win32')
    if (chocoInstall !== undefined && chocoInstall !== '') push(p.join(chocoInstall, 'bin'), 'choco')
    if (programData !== undefined && programData !== '') push(p.join(programData, 'chocolatey', 'bin'), 'choco')

    // Cargo & Deno
    const cargoHome = getEnvValue(env, 'CARGO_HOME', 'win32')
    if (cargoHome !== undefined && cargoHome !== '') push(p.join(cargoHome, 'bin'), 'cargo')
    if (home !== '') push(p.join(home, '.cargo', 'bin'), 'cargo')
    const denoInstall = getEnvValue(env, 'DENO_INSTALL', 'win32')
    if (denoInstall !== undefined && denoInstall !== '') push(p.join(denoInstall, 'bin'), 'deno')
    if (home !== '') push(p.join(home, '.deno', 'bin'), 'deno')

    // Tool-specific native install dirs
    if (localAppData !== undefined) {
      push(p.join(localAppData, 'Programs', 'claude'), 'native')
      push(p.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin'), 'native')
      push(p.join(localAppData, 'Programs', 'agy', 'bin'), 'native')
    }
    if (home !== '') {
      push(p.join(home, '.gemini', 'bin'), 'native')
      push(p.join(home, '.opencode', 'bin'), 'native')
      push(p.join(home, '.pi', 'agent', 'bin'), 'native')
    }

    // Standard Node.js machine installation
    if (programFiles !== undefined && programFiles !== '') {
      push(p.join(programFiles, 'nodejs'), 'other')
    } else if (getEnvValue(env, 'SystemRoot', 'win32') !== undefined || env === process.env) {
      push('C:\\Program Files\\nodejs', 'other')
    }
    return entries
  }

  // ── POSIX (macOS / Linux) ────────────────────────────────────────────────
  if (home !== '') push(p.join(home, '.local', 'bin'), 'local-bin')

  // bun
  const bunInstall = getEnvValue(env, 'BUN_INSTALL', platform)
  if (bunInstall !== undefined && bunInstall !== '') push(p.join(bunInstall, 'bin'), 'bun')
  if (home !== '') push(p.join(home, '.bun', 'bin'), 'bun')

  // volta
  const voltaHome = getEnvValue(env, 'VOLTA_HOME', platform)
  if (voltaHome !== undefined && voltaHome !== '') push(p.join(voltaHome, 'bin'), 'volta')
  if (home !== '') push(p.join(home, '.volta', 'bin'), 'volta')

  // pnpm
  const pnpmHome = getEnvValue(env, 'PNPM_HOME', platform)
  if (pnpmHome !== undefined && pnpmHome !== '') {
    push(pnpmHome, 'pnpm')
    push(p.join(pnpmHome, 'bin'), 'pnpm')
  }
  if (home !== '') {
    if (platform === 'darwin') push(p.join(home, 'Library', 'pnpm'), 'pnpm')
    push(p.join(home, '.local', 'share', 'pnpm'), 'pnpm')
  }

  // npm
  const npmConfigPrefix = getEnvValue(env, 'NPM_CONFIG_PREFIX', platform)
  if (npmConfigPrefix !== undefined && npmConfigPrefix !== '') push(p.join(npmConfigPrefix, 'bin'), 'npm')
  if (npmrcPrefix !== undefined) push(p.join(npmrcPrefix, 'bin'), 'npm')
  if (home !== '') {
    push(p.join(home, '.npm-global', 'bin'), 'npm')
    push(p.join(home, '.npm', 'bin'), 'npm')
  }

  // yarn
  if (home !== '') push(p.join(home, '.yarn', 'bin'), 'yarn')

  // nvm: alias/default chain first -> versions/node/*/bin (semver desc)
  const nvmDir = getEnvValue(env, 'NVM_DIR', platform) || (home !== '' ? p.join(home, '.nvm') : undefined)
  if (nvmDir !== undefined && nvmDir !== '') {
    const versions = listSubdirsSemverDesc(p.join(nvmDir, 'versions', 'node'))
    const defaultBin = resolvePosixNvmDefault(nvmDir, versions)
    if (defaultBin !== undefined) push(defaultBin, 'nvm')
    for (const ver of versions) {
      push(p.join(nvmDir, 'versions', 'node', ver, 'bin'), 'nvm')
    }
  }

  // fnm: multishell -> aliases/default/bin -> node-versions/*/installation/bin (semver desc)
  const fnmMultishell = getEnvValue(env, 'FNM_MULTISHELL_PATH', platform)
  if (fnmMultishell !== undefined && fnmMultishell !== '') {
    push(fnmMultishell.endsWith('/bin') ? fnmMultishell : p.join(fnmMultishell, 'bin'), 'fnm')
  }
  const fnmRoots = [
    getEnvValue(env, 'FNM_DIR', platform),
    home !== '' ? p.join(home, '.local', 'share', 'fnm') : undefined,
    platform === 'darwin' && home !== '' ? p.join(home, 'Library', 'Application Support', 'fnm') : undefined,
    home !== '' ? p.join(home, '.fnm') : undefined,
  ]
  for (const root of fnmRoots) {
    if (root === undefined || root === '') continue
    push(p.join(root, 'aliases', 'default', 'bin'), 'fnm')
    const versionsDir = p.join(root, 'node-versions')
    for (const ver of listSubdirsSemverDesc(versionsDir)) {
      push(p.join(versionsDir, ver, 'installation', 'bin'), 'fnm')
    }
  }

  // mise: shims + installs/node/*/bin (semver desc)
  const miseRoots = [
    getEnvValue(env, 'MISE_DATA_DIR', platform),
    home !== '' ? p.join(home, '.local', 'share', 'mise') : undefined,
  ]
  for (const root of miseRoots) {
    if (root === undefined || root === '') continue
    push(p.join(root, 'shims'), 'mise')
    const nodeInstalls = p.join(root, 'installs', 'node')
    for (const ver of listSubdirsSemverDesc(nodeInstalls)) {
      push(p.join(nodeInstalls, ver, 'bin'), 'mise')
    }
  }

  // asdf
  const asdfDataDir = getEnvValue(env, 'ASDF_DATA_DIR', platform)
  if (asdfDataDir !== undefined && asdfDataDir !== '') push(p.join(asdfDataDir, 'shims'), 'asdf')
  if (home !== '') push(p.join(home, '.asdf', 'shims'), 'asdf')

  // cargo & deno
  const cargoHome = getEnvValue(env, 'CARGO_HOME', platform)
  if (cargoHome !== undefined && cargoHome !== '') push(p.join(cargoHome, 'bin'), 'cargo')
  if (home !== '') push(p.join(home, '.cargo', 'bin'), 'cargo')
  const denoInstall = getEnvValue(env, 'DENO_INSTALL', platform)
  if (denoInstall !== undefined && denoInstall !== '') push(p.join(denoInstall, 'bin'), 'deno')
  if (home !== '') push(p.join(home, '.deno', 'bin'), 'deno')

  // Tool-specific native dirs
  if (home !== '') {
    push(p.join(home, '.gemini', 'bin'), 'native')
    push(p.join(home, '.opencode', 'bin'), 'native')
    push(p.join(home, '.pi', 'agent', 'bin'), 'native')
  }

  // Homebrew & /usr/local/bin
  if (platform === 'darwin') push('/opt/homebrew/bin', 'homebrew')
  else push('/home/linuxbrew/.linuxbrew/bin', 'homebrew')
  push('/usr/local/bin', 'other')

  return entries
}

/** Read at most the leading 64 KiB of a text shim; returns undefined for binary files (containing NUL bytes). */
function readShimText(filePath: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const buffer = Buffer.allocUnsafe(SHIM_READ_LIMIT)
    const bytesRead = readSync(fd, buffer, 0, SHIM_READ_LIMIT, 0)
    if (bytesRead <= 0) return undefined
    const slice = buffer.subarray(0, bytesRead)
    if (slice.includes(0)) return undefined
    return slice.toString('utf8')
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
  }
}

function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function isRunnableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(filePath).isFile()) return false
    if (platform !== 'win32') accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function safeRealPath(filePath: string, platform: NodeJS.Platform): string {
  try {
    return realpathSync.native(filePath)
  } catch {
    return pathModuleFor(platform).normalize(filePath)
  }
}

/**
 * Check PE Optional Header `Subsystem === 2 (IMAGE_SUBSYSTEM_WINDOWS_GUI)`.
 * Non-PE files (e.g., text shims named `.exe`) return `false` safely without throwing.
 */
function isPeGuiSubsystem(filePath: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const dos = Buffer.allocUnsafe(64)
    if (readSync(fd, dos, 0, 64, 0) < 64) return false
    // Must start with DOS header magic 'MZ'.
    if (dos[0] !== 0x4d || dos[1] !== 0x5a) return false
    const peOffset = dos.readUInt32LE(0x3c)
    if (peOffset < 64 || peOffset > 1024 * 1024) return false
    const pe = Buffer.allocUnsafe(120)
    if (readSync(fd, pe, 0, 120, peOffset) < 94) return false
    // PE signature 'PE\0\0'
    if (pe[0] !== 0x50 || pe[1] !== 0x45 || pe[2] !== 0x00 || pe[3] !== 0x00) return false
    const sizeOfOptionalHeader = pe.readUInt16LE(20)
    if (sizeOfOptionalHeader < 70) return false
    const magic = pe.readUInt16LE(24)
    // Both PE32 (0x010b) and PE32+ (0x020b) place Subsystem at OptionalHeader + 68 (pe offset 92).
    if (magic !== 0x010b && magic !== 0x020b) return false
    const subsystem = pe.readUInt16LE(92)
    return subsystem === 2
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
  }
}

/**
 * Detect desktop GUI executables (Claude Desktop, OpenCode Desktop, Electron
 * bundles, Windows `IMAGE_SUBSYSTEM_WINDOWS_GUI` PE binaries) so CLI scanning
 * skips them instead of popping up a desktop window during `--version` probes.
 */
export function isGuiExecutable(filePath: string, options: { readonly platform?: NodeJS.Platform } = {}): boolean {
  const platform = options.platform ?? process.platform
  const cacheKey = `${platform}:${normKey(filePath, platform)}`
  const now = Date.now()
  const cached = guiCache.get(cacheKey)
  if (cached !== undefined && now < cached.expiresAt) return cached.isGui

  const result = computeIsGuiExecutable(filePath, platform)
  guiCache.set(cacheKey, { expiresAt: now + GUI_CACHE_TTL_MS, isGui: result })
  return result
}

function computeIsGuiExecutable(filePath: string, platform: NodeJS.Platform): boolean {
  if (platform === 'darwin') {
    if (!/\.app\/Contents\/MacOS\/[^/]+$/iu.test(filePath)) return false
    const contentsDir = posix.dirname(posix.dirname(filePath))
    if (existsSync(posix.join(contentsDir, 'Resources', 'app.asar'))) return true
    try {
      const plist = readFileSync(posix.join(contentsDir, 'Info.plist'), 'utf8')
      if (/<key>CFBundlePackageType<\/key>\s*<string>APPL<\/string>/u.test(plist)) return true
    } catch {
      // Unreadable Info.plist — conservatively treat .app/Contents/MacOS/<bin> as GUI if Electron framework exists.
      if (existsSync(posix.join(contentsDir, 'Frameworks', 'Electron Framework.framework'))) return true
    }
    return false
  }

  if (platform !== 'win32') return false

  const dir = win32.dirname(filePath)
  const base = win32.basename(filePath).toLowerCase()

  // Electron / Squirrel desktop markers (Claude Desktop, OpenCode Desktop, etc.)
  if (existsSync(win32.join(dir, 'resources', 'app.asar'))) return true
  if (existsSync(win32.join(dir, '..', 'Update.exe')) && existsSync(win32.join(dir, 'resources'))) return true
  if (base === 'claude.exe' && (existsSync(win32.join(dir, 'Update.exe')) || /[\\/]AnthropicClaude(?:[\\/]|$)/iu.test(dir))) {
    return true
  }

  if (/\.(?:cmd|bat)$/iu.test(base)) {
    const text = readShimText(filePath)
    if (text === undefined) return false
    if (/ELECTRON_RUN_AS_NODE\s*=\s*1/iu.test(text)) return false
    const expanded = expandShimPlaceholders(text, dir, '\\')
    for (const match of expanded.match(/"[^"\r\n]*?\.exe"|'[^'\r\n]*?\.exe'|[^\s"']*?\.exe/giu) ?? []) {
      const candidate = match.replace(/^["']|["']$/gu, '').trim()
      if (!win32.isAbsolute(candidate)) continue
      const candidateBase = win32.basename(candidate).toLowerCase()
      if (RUNTIME_DECOYS.has(candidateBase)) continue
      if (isRegularFile(candidate) && computeIsGuiExecutable(candidate, 'win32')) return true
    }
    return false
  }

  if (/\.exe$/iu.test(base)) {
    return isPeGuiSubsystem(filePath)
  }

  return false
}

function expandShimPlaceholders(text: string, dir: string, sep: string): string {
  const withSep = dir.endsWith(sep) ? dir : dir + sep
  return text
    .replace(/%~dp0%?/giu, () => withSep)
    .replace(/%dp0%/giu, () => withSep)
    .replace(/\$\{?basedir\}?/gu, () => dir)
    .replace(/\$\{?PSScriptRoot\}?/giu, () => dir)
}

/**
 * Unwrap an npm / pnpm / yarn / bun / scoop shim (`sh`, `.cmd`, `.bat`, `.ps1`)
 * to its underlying script (`.js`/`.mjs`/`.cjs`/`.tsx`/`.ts`/`.jsx`) or native
 * executable target, ignoring runtime decoys (`node.exe`, `bun.exe`, etc.).
 */
export function parseShimTarget(
  shimPath: string,
  options: { readonly platform?: NodeJS.Platform } = {},
): string | undefined {
  const platform = options.platform ?? process.platform
  const p = pathModuleFor(platform)
  const sep = platform === 'win32' ? '\\' : '/'
  const text = readShimText(shimPath)
  if (text === undefined) return undefined

  const dir = p.dirname(shimPath)
  const selfKey = normKey(shimPath, platform)
  const expanded = expandShimPlaceholders(text, dir, sep)

  const checkCandidate = (raw: string, predicate: (normalized: string) => boolean): string | undefined => {
    const cleaned = raw.replace(/^["']|["']$/gu, '').trim()
    if (cleaned === '' || !p.isAbsolute(cleaned)) return undefined
    const normalized = p.normalize(cleaned)
    if (normKey(normalized, platform) === selfKey) return undefined
    if (!predicate(normalized)) return undefined
    if (!isRegularFile(normalized)) return undefined
    return normalized
  }

  // Handle PowerShell Join-Path idioms (both quoted and unquoted $PSScriptRoot, e.g. Scoop .ps1 shims).
  const joinPathCandidates: string[] = []
  for (const match of text.matchAll(/Join-Path\s+(?:"\$\{?PSScriptRoot\}?"|'\$\{?PSScriptRoot\}?'|\$\{?PSScriptRoot\}?)\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"']+))/giu)) {
    const relPart = match[1] ?? match[2] ?? match[3]
    if (relPart !== undefined) {
      joinPathCandidates.push(p.resolve(dir, relPart))
    }
  }
  for (const match of expanded.matchAll(/Join-Path\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"']+))\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"']+))/giu)) {
    const basePart = match[1] ?? match[2] ?? match[3]
    const relPart = match[4] ?? match[5] ?? match[6]
    if (basePart !== undefined && relPart !== undefined) {
      joinPathCandidates.push(p.resolve(basePart, relPart))
    }
  }

  const firstMatch = (pattern: RegExp, predicate: (normalized: string) => boolean): string | undefined => {
    for (const candidate of joinPathCandidates) {
      const checked = checkCandidate(candidate, predicate)
      if (checked !== undefined) return checked
    }
    for (const match of expanded.match(pattern) ?? []) {
      const checked = checkCandidate(match, predicate)
      if (checked !== undefined) return checked
    }
    return undefined
  }

  // 1. Prefer script entries (.js / .mjs / .cjs / .tsx / .ts / .jsx) over runtime executables.
  const script = firstMatch(
    /"[^"\r\n]*?\.[\w]+(?![\w.])"|'[^'\r\n]*?\.[\w]+(?![\w.])'|[^\s"']*?\.[\w]+(?![\w.])/giu,
    candidate => isScriptFile(candidate),
  )
  if (script !== undefined) return script

  // 2. Native binary targets (.exe), rejecting runtime decoys (node.exe, bun.exe, etc.).
  const exe = firstMatch(
    /"[^"\r\n]*?\.exe"|'[^'\r\n]*?\.exe'|[^\s"']*?\.exe/giu,
    candidate => !RUNTIME_DECOYS.has(p.basename(candidate).toLowerCase()),
  )
  if (exe !== undefined) return exe

  // 3. Nested .cmd / .bat targets (e.g. Scoop shims forwarding to another .cmd).
  if (platform === 'win32') {
    const batch = firstMatch(
      /"[^"\r\n]*?\.(?:cmd|bat)"|'[^'\r\n]*?\.(?:cmd|bat)'|[^\s"']*?\.(?:cmd|bat)/giu,
      candidate => !RUNTIME_DECOYS.has(p.basename(candidate).toLowerCase()),
    )
    if (batch !== undefined) return batch
  }

  // 4. Extensionless POSIX exec target (`exec "$basedir/claude-real" "$@"`).
  for (const match of expanded.matchAll(/\bexec\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"']+))/gu)) {
    const raw = match[1] ?? match[2] ?? match[3]
    if (raw === undefined) continue
    const checked = checkCandidate(raw, candidate => !RUNTIME_DECOYS.has(p.basename(candidate).toLowerCase()))
    if (checked !== undefined) return checked
  }

  return undefined
}

function readPackageJsonVersion(pkgJsonPath: string, requireBin = false): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { version?: unknown; bin?: unknown }
    if (requireBin) {
      const hasBin = (typeof parsed?.bin === 'string' && parsed.bin.trim() !== '')
        || (typeof parsed?.bin === 'object' && parsed.bin !== null && !Array.isArray(parsed.bin) && Object.keys(parsed.bin).length > 0)
      if (!hasBin) return undefined
    }
    if (typeof parsed?.version !== 'string') return undefined
    const trimmed = parsed.version.trim()
    return /^\d+\.\d+\.\d+(?:[-+][\w.]+)?$/u.test(trimmed) ? trimmed : undefined
  } catch {
    return undefined
  }
}

function findEnclosingPackageVersion(entryFile: string, platform: NodeJS.Platform, maxLevels = 4): string | undefined {
  const p = pathModuleFor(platform)
  const tmpNorm = normKey(tmpdir(), platform)
  const homeNorm = platform === process.platform ? normKey(homedir(), platform) : undefined
  const inManagedTree = /[\\/](?:node_modules|vendor)[\\/]/iu.test(entryFile)
    || /[\\/]tools[\\/]image[\\/]packages[\\/]/iu.test(entryFile)
  let dir = p.dirname(entryFile)
  for (let level = 0; level < maxLevels; level++) {
    const dirKey = normKey(dir, platform)
    if (dirKey === tmpNorm || (homeNorm !== undefined && dirKey === homeNorm)) break
    const base = p.basename(dir).toLowerCase()
    if (base === 'node_modules' || base === '') break
    const pkgPath = p.join(dir, 'package.json')
    const version = readPackageJsonVersion(pkgPath, !inManagedTree)
    if (version !== undefined) return version
    const parent = p.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

function readVoltaPackageVersion(launcherPath: string, platform: NodeJS.Platform): string | undefined {
  const p = pathModuleFor(platform)
  const binDir = p.dirname(launcherPath)
  if (p.basename(binDir).toLowerCase() !== 'bin') return undefined
  const voltaRoot = p.dirname(binDir)
  const cmdName = p.basename(launcherPath).replace(/\.(?:exe|cmd|bat|ps1)$/iu, '')
  if (cmdName === '') return undefined
  const binMetaPath = p.join(voltaRoot, 'tools', 'user', 'bins', `${cmdName}.json`)
  let pkgName: string | undefined
  try {
    const meta = JSON.parse(readFileSync(binMetaPath, 'utf8')) as { package?: unknown }
    if (typeof meta?.package === 'string' && meta.package.trim() !== '') pkgName = meta.package.trim()
  } catch {
    return undefined
  }
  if (pkgName === undefined) return undefined
  const pkgParts = pkgName.split('/')
  const candidates = [
    p.join(voltaRoot, 'tools', 'image', 'packages', ...pkgParts, 'package.json'),
    p.join(voltaRoot, 'tools', 'image', 'packages', pkgName, 'package.json'),
    p.join(voltaRoot, 'tools', 'image', 'packages', ...pkgParts, 'lib', 'node_modules', ...pkgParts, 'package.json'),
    p.join(voltaRoot, 'tools', 'image', 'packages', pkgName, 'lib', 'node_modules', ...pkgParts, 'package.json'),
    p.join(voltaRoot, 'tools', 'image', 'packages', ...pkgParts, 'node_modules', ...pkgParts, 'package.json'),
    p.join(voltaRoot, 'tools', 'image', 'packages', pkgName, 'node_modules', ...pkgParts, 'package.json'),
  ]
  for (const candidate of candidates) {
    const version = readPackageJsonVersion(candidate)
    if (version !== undefined) return version
  }
  return undefined
}

/**
 * Extract the installed CLI's semver directly from its `package.json` (or Volta
 * bin metadata) without spawning a child process. Returns `undefined` when the
 * launcher is a standalone native binary with no enclosing package manifest.
 */
export function readPackageVersion(
  launcherPath: string,
  options: { readonly platform?: NodeJS.Platform } = {},
): string | undefined {
  const platform = options.platform ?? process.platform

  // 1. Shim target (.cmd / .bat / .ps1 / sh wrapper -> package script or vendor binary)
  const target = parseShimTarget(launcherPath, { platform })
  if (target !== undefined) {
    const direct = findEnclosingPackageVersion(target, platform)
    if (direct !== undefined) return direct
    const realTarget = safeRealPath(target, platform)
    if (realTarget !== target) {
      const fromRealTarget = findEnclosingPackageVersion(realTarget, platform)
      if (fromRealTarget !== undefined) return fromRealTarget
    }
  }

  // 2. Symlink launcher (POSIX npm / pnpm / yarn / bun / Homebrew bin symlinks)
  const realLauncher = safeRealPath(launcherPath, platform)
  if (normKey(realLauncher, platform) !== normKey(launcherPath, platform)) {
    const fromReal = findEnclosingPackageVersion(realLauncher, platform)
    if (fromReal !== undefined) return fromReal
  }

  // 3. Volta shims (<VOLTA_HOME>/bin/<cmd>[.exe])
  const voltaVersion = readVoltaPackageVersion(launcherPath, platform)
  if (voltaVersion !== undefined) return voltaVersion

  // 4. Native binary inside an npm vendor tree (e.g. `@openai/codex-win32-x64/vendor/<triple>/bin/codex.exe`)
  if (/vendor[\\/][^\\/]+[\\/](?:bin|codex)[\\/][^\\/]+$/iu.test(realLauncher)) {
    const fromVendor = findEnclosingPackageVersion(realLauncher, platform, 6)
    if (fromVendor !== undefined) return fromVendor
  }

  // 5. Direct script entry (.js / .mjs / .cjs / ...)
  if (isScriptFile(launcherPath)) {
    return findEnclosingPackageVersion(launcherPath, platform)
  }

  return undefined
}

/** Infer the installation source tag for an executable path. */
export function inferExecutableSource(
  filePath: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: { readonly platform?: NodeJS.Platform; readonly fallback?: ExecutableSource } = {},
): ExecutableSource {
  const platform = options.platform ?? process.platform
  const p = pathModuleFor(platform)
  const dirKey = normKey(p.dirname(filePath), platform)

  for (const entry of getUserBinDirs(env, { platform })) {
    const entryKey = normKey(entry.dir, platform)
    if (dirKey === entryKey) return entry.source
  }

  // Pattern-based fallback when env vars aren't populated or path is inside a known tree.
  const norm = filePath.replace(/\\/gu, '/')
  if (/\/AppData\/Roaming\/npm(?:\/|$)|\/\.npm(?:-global)?\//iu.test(norm)) return 'npm'
  if (/\/(?:Library\/)?pnpm(?:\/|$)|\/\.local\/share\/pnpm(?:\/|$)/iu.test(norm)) return 'pnpm'
  if (/\/\.?yarn\/bin(?:\/|$)/iu.test(norm)) return 'yarn'
  if (/\/\.bun\/bin(?:\/|$)/iu.test(norm)) return 'bun'
  if (/\/\.?volta\/bin(?:\/|$)/iu.test(norm)) return 'volta'
  if (/\/\.?fnm\//iu.test(norm)) return 'fnm'
  if (/\/(?:\.?nvm|nvm4w)\//iu.test(norm)) return 'nvm'
  if (/\/mise\/(?:shims|installs)(?:\/|$)/iu.test(norm)) return 'mise'
  if (/\/\.asdf\/shims(?:\/|$)/iu.test(norm)) return 'asdf'
  if (/\/scoop\/shims(?:\/|$)/iu.test(norm)) return 'scoop'
  if (/\/Microsoft\/WinGet\/(?:Links|Packages)(?:\/|$)/iu.test(norm)) return 'winget'
  if (/\/chocolatey\/bin(?:\/|$)/iu.test(norm)) return 'choco'
  if (/^\/opt\/homebrew\/bin(?:\/|$)|^\/home\/linuxbrew\/\.linuxbrew\/bin(?:\/|$)/u.test(norm)) return 'homebrew'
  if (/\/\.cargo\/bin(?:\/|$)/iu.test(norm)) return 'cargo'
  if (/\/\.deno\/bin(?:\/|$)/iu.test(norm)) return 'deno'
  if (/\/\.local\/bin(?:\/|$)/iu.test(norm)) return 'local-bin'
  if (/\/Programs\/(?:claude|OpenAI\/Codex|agy)(?:\/|$)|\/\.(?:gemini|opencode|pi)\//iu.test(norm)) return 'native'

  return options.fallback ?? 'other'
}

function readDirCached(dir: string, platform: NodeJS.Platform): ReadonlyMap<string, string> | null {
  const key = `${platform}:${normKey(dir, platform)}`
  const now = Date.now()
  let currentMtimeMs: number | null = null
  try {
    currentMtimeMs = statSync(dir).mtimeMs
  } catch {
    currentMtimeMs = null
  }
  const cached = dirCache.get(key)
  if (cached !== undefined && now < cached.expiresAt) {
    if (currentMtimeMs === null && cached.mtimeMs === null) return cached.entries
    if (
      currentMtimeMs !== null
      && cached.mtimeMs === currentMtimeMs
      && now - currentMtimeMs >= DIR_SETTLE_MS
    ) {
      return cached.entries
    }
  }

  let entries: Map<string, string> | null
  if (currentMtimeMs === null) {
    entries = null
  } else {
    try {
      const names = readdirSync(dir)
      entries = new Map<string, string>()
      for (const name of names) {
        entries.set(platform === 'win32' ? name.toLowerCase() : name, name)
      }
    } catch {
      entries = null
    }
  }
  dirCache.set(key, { expiresAt: now + DIR_CACHE_TTL_MS, mtimeMs: currentMtimeMs, entries })
  return entries
}

function orderedWindowsExts(pathextRaw: string | undefined): string[] {
  const allowed = new Set<string>(SPAWNABLE_WIN_EXTS)
  const ordered: string[] = []
  const seen = new Set<string>()
  if (pathextRaw !== undefined && pathextRaw.trim() !== '') {
    for (const raw of pathextRaw.split(';')) {
      const cleaned = raw.trim().toLowerCase()
      if (cleaned === '') continue
      const ext = cleaned.startsWith('.') ? cleaned : `.${cleaned}`
      if (!allowed.has(ext) || seen.has(ext)) continue
      seen.add(ext)
      ordered.push(ext)
    }
  }
  for (const ext of DEFAULT_WIN_EXTS) {
    if (!seen.has(ext)) {
      seen.add(ext)
      ordered.push(ext)
    }
  }
  return ordered
}

function cleanCommandInput(raw: string, platform: NodeJS.Platform): string {
  const trimmed = raw.trim()
  return platform === 'win32' ? trimmed.replace(/^"+|"+$/gu, '').trim() : trimmed
}

function buildLocated(
  executablePath: string,
  source: ExecutableSource,
  offPath: boolean,
  platform: NodeJS.Platform,
  resolveShims: boolean,
  explicitShimTarget?: string,
): LocatedExecutable {
  const realPath = safeRealPath(executablePath, platform)
  const shimTarget = explicitShimTarget ?? (resolveShims ? parseShimTarget(executablePath, { platform }) : undefined)
  const packageVersion = readPackageVersion(executablePath, { platform })
    ?? (shimTarget !== undefined ? readPackageVersion(shimTarget, { platform }) : undefined)
  return {
    executablePath,
    realPath,
    source,
    offPath,
    isScript: isScriptFile(executablePath),
    ...(shimTarget === undefined ? {} : { shimTarget }),
    ...(packageVersion === undefined ? {} : { packageVersion }),
  }
}

function resolveExplicitCandidate(
  rawPath: string,
  source: ExecutableSource,
  options: {
    readonly platform: NodeJS.Platform
    readonly cwd?: string
    readonly resolveShims: boolean
    readonly skipGui: boolean
    readonly allowExtensionlessVerbatim: boolean
    readonly winExts: readonly string[]
  },
): LocatedExecutable | undefined {
  const { platform, cwd, resolveShims, skipGui, allowExtensionlessVerbatim, winExts } = options
  const p = pathModuleFor(platform)
  const cleaned = cleanCommandInput(rawPath, platform)
  if (cleaned === '') return undefined

  const resolved = p.isAbsolute(cleaned)
    ? p.normalize(cleaned)
    : cwd !== undefined && cwd !== ''
      ? p.resolve(cwd, cleaned)
      : p.resolve(cleaned)

  if (platform !== 'win32') {
    if (!isRunnableFile(resolved, platform)) return undefined
    if (skipGui && isGuiExecutable(resolved, { platform })) return undefined
    return buildLocated(resolved, source, false, platform, resolveShims)
  }

  // Windows explicit path: check exact file, else complete with PATHEXT extensions.
  const hasKnownExt = /\.(?:exe|cmd|bat|com|ps1|js|mjs|cjs|ts|tsx|jsx)$/iu.test(resolved)
  if (isRegularFile(resolved)) {
    const isExtensionlessShebang = !hasKnownExt && (readShimText(resolved)?.startsWith('#!') ?? false)
    if (!hasKnownExt && (!allowExtensionlessVerbatim || isExtensionlessShebang)) {
      // Never hand a raw extensionless POSIX sh-shim to CreateProcess on Windows; prefer sibling or shim target.
      const nonPs1 = winExts.filter(ext => ext !== '.ps1')
      const ps1 = winExts.includes('.ps1') ? ['.ps1'] : []
      for (const ext of [...nonPs1, ...ps1]) {
        const sibling = `${resolved}${ext}`
        if (isRegularFile(sibling) && (!skipGui || !isGuiExecutable(sibling, { platform }))) {
          return buildLocated(sibling, source, false, platform, resolveShims)
        }
      }
      const target = resolveShims ? parseShimTarget(resolved, { platform }) : undefined
      if (target !== undefined && (!skipGui || !isGuiExecutable(target, { platform }))) {
        return buildLocated(target, source, false, platform, resolveShims, target)
      }
      if (!allowExtensionlessVerbatim) return undefined
    }
    if (skipGui && isGuiExecutable(resolved, { platform })) return undefined
    return buildLocated(resolved, source, false, platform, resolveShims)
  }

  if (!hasKnownExt) {
    // Try PATHEXT extensions, preferring non-.ps1 siblings if .ps1 appears early in PATHEXT.
    const nonPs1 = winExts.filter(ext => ext !== '.ps1')
    const ps1 = winExts.includes('.ps1') ? ['.ps1'] : []
    for (const ext of [...nonPs1, ...ps1]) {
      const candidate = `${resolved}${ext}`
      if (!isRegularFile(candidate)) continue
      if (skipGui && isGuiExecutable(candidate, { platform })) continue
      return buildLocated(candidate, source, false, platform, resolveShims)
    }
  }
  return undefined
}

/**
 * Discover every candidate executable matching `command` across:
 * 1. `options.executableOverride` (exclusive — never falls back when missing)
 * 2. `options.envVar` (when set and present on disk)
 * 3. Explicit path in `command`
 * 4. `PATH` directories (respecting `PATHEXT` on Windows, skipping `WindowsApps` & GUI apps)
 * 5. Cross-platform `getUserBinDirs(env)` fallback directories (`offPath: true`)
 *
 * Pure filesystem scan (zero child processes).
 */
export function discoverExecutables(command: string, options: LocateExecutableOptions = {}): LocatedExecutable[] {
  const platform = options.platform ?? process.platform
  const p = pathModuleFor(platform)
  const env = options.env ?? process.env
  const skipGui = options.skipGui !== false
  const resolveShims = options.resolveShims !== false
  const includeUserBinDirs = options.includeUserBinDirs !== false
  const winExts = platform === 'win32'
    ? orderedWindowsExts(options.pathext ?? getEnvValue(env, 'PATHEXT', 'win32'))
    : []

  // 1. Explicit executableOverride takes exclusive precedence.
  if (options.executableOverride !== undefined && options.executableOverride.trim() !== '') {
    const found = resolveExplicitCandidate(options.executableOverride, 'override', {
      platform,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      resolveShims,
      skipGui: false,
      allowExtensionlessVerbatim: true,
      winExts,
    })
    return found === undefined ? [] : [found]
  }

  // 2. Configured environment variable (e.g. a backend-specific *_EXECUTABLE override).
  if (options.envVar !== undefined && options.envVar !== '') {
    const configured = getEnvValue(env, options.envVar, platform)
    if (configured !== undefined && configured.trim() !== '') {
      const found = resolveExplicitCandidate(configured, 'env', {
        platform,
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        resolveShims,
        skipGui: false,
        allowExtensionlessVerbatim: true,
        winExts,
      })
      if (found !== undefined) return [found]
    }
  }

  const cleanedCommand = cleanCommandInput(command, platform)
  if (cleanedCommand === '') return []

  // 3. Explicit path in command (contains separator or drive prefix).
  if (p.isAbsolute(cleanedCommand) || cleanedCommand.includes('/') || (platform === 'win32' && cleanedCommand.includes('\\'))) {
    const inferred = inferExecutableSource(cleanedCommand, env, { platform, fallback: 'other' })
    const found = resolveExplicitCandidate(cleanedCommand, inferred, {
      platform,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      resolveShims,
      skipGui,
      allowExtensionlessVerbatim: false,
      winExts,
    })
    return found === undefined ? [] : [found]
  }

  const results: LocatedExecutable[] = []
  const seenReal = new Set<string>()
  const addLocated = (item: LocatedExecutable): void => {
    const key = normKey(item.realPath, platform)
    if (seenReal.has(key)) return
    seenReal.add(key)
    results.push(item)
  }

  const scanDirectory = (dir: string, defaultSource: ExecutableSource, offPath: boolean): void => {
    if (platform === 'win32' && isWindowsAppsDir(dir)) return
    const entries = readDirCached(dir, platform)
    if (entries === null) return

    if (platform !== 'win32') {
      const actualName = entries.get(cleanedCommand)
      if (actualName === undefined) return
      const fullPath = p.join(dir, actualName)
      if (!isRunnableFile(fullPath, platform)) return
      if (skipGui && isGuiExecutable(fullPath, { platform })) return
      const source = offPath ? defaultSource : inferExecutableSource(fullPath, env, { platform, fallback: defaultSource })
      addLocated(buildLocated(fullPath, source, offPath, platform, resolveShims))
      return
    }

    const lowerCommand = cleanedCommand.toLowerCase()
    const hasExplicitExt = /\.(?:exe|cmd|bat|com|ps1)$/iu.test(lowerCommand)
    if (hasExplicitExt) {
      const actualName = entries.get(lowerCommand)
      if (actualName === undefined) return
      const fullPath = p.join(dir, actualName)
      if (!isRegularFile(fullPath)) return
      if (skipGui && isGuiExecutable(fullPath, { platform })) return
      const source = offPath ? defaultSource : inferExecutableSource(fullPath, env, { platform, fallback: defaultSource })
      addLocated(buildLocated(fullPath, source, offPath, platform, resolveShims))
      return
    }

    // Coordinate PATHEXT order, ensuring .ps1 promotes non-GUI same-dir siblings (.exe/.cmd/.bat) first.
    const emitWithExt = (ext: string): void => {
      const actualName = entries.get(`${lowerCommand}${ext}`)
      if (actualName === undefined) return
      const fullPath = p.join(dir, actualName)
      if (!isRegularFile(fullPath)) return
      if (skipGui && isGuiExecutable(fullPath, { platform })) return
      const source = offPath ? defaultSource : inferExecutableSource(fullPath, env, { platform, fallback: defaultSource })
      addLocated(buildLocated(fullPath, source, offPath, platform, resolveShims))
    }

    const emittedExts = new Set<string>()
    for (const ext of winExts) {
      if (ext === '.ps1') {
        for (const siblingExt of ['.exe', '.cmd', '.bat'] as const) {
          if (!emittedExts.has(siblingExt)) {
            emittedExts.add(siblingExt)
            emitWithExt(siblingExt)
          }
        }
      }
      if (!emittedExts.has(ext)) {
        emittedExts.add(ext)
        emitWithExt(ext)
      }
    }

    // Extensionless POSIX sh-shim on Windows: never return raw; only emit unwrapped spawnable target.
    const bareName = entries.get(lowerCommand)
    if (bareName !== undefined && resolveShims) {
      const barePath = p.join(dir, bareName)
      if (isRegularFile(barePath)) {
        const target = parseShimTarget(barePath, { platform })
        if (target !== undefined && (!skipGui || !isGuiExecutable(target, { platform }))) {
          const source = offPath ? defaultSource : inferExecutableSource(barePath, env, { platform, fallback: defaultSource })
          const pkgVer = readPackageVersion(barePath, { platform }) ?? readPackageVersion(target, { platform })
          const item: LocatedExecutable = {
            executablePath: target,
            realPath: safeRealPath(target, platform),
            source,
            offPath,
            isScript: isScriptFile(target),
            shimTarget: target,
            ...(pkgVer === undefined ? {} : { packageVersion: pkgVer }),
          }
          addLocated(item)
        }
      }
    }
  }

  // 4. Scan PATH directories first.
  const scannedDirs = new Set<string>()
  const pathValue = getPathValue(env, platform)
  const rawPathDirs = splitPathEnv(pathValue, platform)
  for (const rawDir of rawPathDirs) {
    let resolvedDir = rawDir
    if (!p.isAbsolute(rawDir)) {
      if (options.cwd === undefined || options.cwd === '') continue
      resolvedDir = p.resolve(options.cwd, rawDir)
    }
    const dirKey = normKey(resolvedDir, platform)
    if (scannedDirs.has(dirKey)) continue
    scannedDirs.add(dirKey)
    scanDirectory(resolvedDir, 'path', false)
  }

  // 5. Scan fallback user bin directories (marked `offPath: true`).
  if (includeUserBinDirs) {
    for (const { dir, source } of getUserBinDirs(env, { platform })) {
      const dirKey = normKey(dir, platform)
      if (scannedDirs.has(dirKey)) continue
      scannedDirs.add(dirKey)
      scanDirectory(dir, source, true)
    }
  }

  return results
}

/** Zero-subprocess fast lookup returning the highest-priority executable for `command`. */
export function locateExecutable(command: string, options: LocateExecutableOptions = {}): LocatedExecutable | undefined {
  return discoverExecutables(command, options)[0]
}

/** Alias for {@link locateExecutable} matching the cross-repo discovery contract. */
export const discoverExecutable = locateExecutable

function firstDiagnosticLine(text: string): string | undefined {
  for (const raw of text.split(/\r?\n/u)) {
    const trimmed = raw.trim()
    if (trimmed !== '') return trimmed.slice(0, 200)
  }
  return undefined
}

/**
 * Bounded, SIGKILL-protected executable version probe (`windowsHide: true`,
 * bounded stdout/stderr buffer, structured diagnostic on failure/timeout).
 */
export function probeExecutableVersion(
  executable: string,
  args: readonly string[],
  options: ProbeVersionOptions = {},
): Promise<ProbeVersionResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const maxBuffer = options.maxOutputBytes ?? DEFAULT_PROBE_MAX_BUFFER
  const parse = options.parse ?? ((stdout: string): string | undefined => /\d+\.\d+\.\d+(?:[-+][\w.]+)?/u.exec(stdout)?.[0])
  const script = options.useNodeForScripts === true && isScriptFile(executable)
  const launch = script
    ? { file: process.execPath, args: [executable, ...args], verbatim: false }
    : spawnCommand(executable, args)
  const env = options.env === undefined ? undefined : normalizeEnv(options.env)

  return new Promise(resolve => {
    try {
      execFile(launch.file, launch.args, {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(env === undefined ? {} : { env }),
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer,
        windowsHide: true,
        windowsVerbatimArguments: launch.verbatim,
      }, (error, stdout, stderr) => {
        const outText = String(stdout ?? '')
        const errText = String(stderr ?? '')
        if (error !== null) {
          const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null; code?: string | number }
          const timedOut = (err.killed === true && err.signal === 'SIGKILL') || err.code === 'ETIMEDOUT'
          const errorCode = typeof err.code === 'string' ? err.code : undefined
          const exitCode = typeof err.code === 'number' ? err.code : null
          let diagnostic: string
          if (timedOut) {
            diagnostic = `Version check timed out after ${Math.round(timeoutMs / 1000)}s`
          } else if (errorCode === 'ENOENT') {
            diagnostic = 'Executable or runtime not found (ENOENT)'
          } else if (errorCode === 'EACCES') {
            diagnostic = 'Permission denied executing binary (EACCES)'
          } else if (errorCode === 'ENOEXEC') {
            diagnostic = 'File is not a runnable executable (ENOEXEC)'
          } else {
            const detail = firstDiagnosticLine(errText) ?? firstDiagnosticLine(outText) ?? firstDiagnosticLine(err.message)
            diagnostic = exitCode !== null && detail !== undefined
              ? `Exit code ${exitCode}: ${detail}`
              : detail ?? `Probe failed (${String(err.code ?? err.signal ?? 'error')})`
          }
          resolve({
            failed: true,
            diagnostic,
            ...(timedOut ? { timedOut: true } : {}),
            exitCode,
            ...(errorCode === undefined ? {} : { errorCode }),
          })
          return
        }
        const version = parse(outText, errText)
        if (version !== undefined) {
          resolve({ version, exitCode: 0 })
        } else {
          resolve({ exitCode: 0, diagnostic: 'Command exited without reporting a recognizable version' })
        }
      })
    } catch (error) {
      const err = error as NodeJS.ErrnoException
      resolve({
        failed: true,
        diagnostic: firstDiagnosticLine(err instanceof Error ? err.message : String(error)) ?? 'Failed to spawn process',
        ...(typeof err?.code === 'string' ? { errorCode: err.code } : {}),
      })
    }
  })
}
