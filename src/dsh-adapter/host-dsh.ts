/**
 * Loads the installed dsh's modules and builds the entry's single Cordis root.
 * Host modules come from the `dsh` on PATH by realpath, imported by file URL;
 * `@deepseek-ai/*` is `import type` here only (contract: ./host-contract.ts).
 * Never writes to stdout: before the mount host warnings go to stderr, the
 * composition takes the caller's sink.
 */
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, posix, win32 } from 'node:path'
import { pathToFileURL } from 'node:url'
import { inspect } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type * as AppBoot from '@deepseek-ai/dsh-app-boot'
import type * as HomePaths from '@deepseek-ai/dsh-home-paths'
import type * as Cmdline from '@deepseek-ai/dsh-cmdline'
import type * as HttpProxy from '@deepseek-ai/dsh-http-proxy'
import type * as LaunchEnvironment from '@deepseek-ai/dsh-launch-environment'
import { compareVersions, parseUpstreamVersion } from './contract.js'
import { HOST_MODULES, HOST_PACKAGE } from './host-contract.js'
import { activeVitePlusPackage } from './vite-plus-install.js'
import { LITE_PROFILE_EXCLUDED_BUNDLES, liteProfilePlan } from './lite-profile.js'
import { PROCESS_SHUTDOWN_TIMEOUT_MS, type ProcessExitSeam } from './process-exit.js'

/** The diagnostic prefix the host's own boot uses. */
const BIN_NAME = 'dsh'
/** Cordis fiber state "active" (dsh-app-boot FIBER_ACTIVE). */
const FIBER_ACTIVE = 2
/** Cordis proxy target symbol (matches host-access.ts without importing cordis). */
const CORDIS_ORIGINAL = Symbol.for('cordis.original')
/** Default time-slice budget during initial profile composition (#2197). */
const COMPOSE_SLICE_BUDGET_MS = 18
/** Default wave size for initial root-include entry creation (#2197). */
const COMPOSE_INITIAL_WAVE_SIZE = 8
/** Auto-detachment window for the one-shot initial HMR guard (#2196). */
const INITIAL_HMR_GUARD_TIMEOUT_MS = 5000
/** On-disk cache schema version for `findHostDsh`. */
const HOST_DSH_CACHE_VERSION = 1

type Warn = (line: string) => void

/** Picking from the real module type fails the build when the contract names an undeclared export. */
type ContractExports<K extends (typeof HOST_MODULES)[number]['key']> = Extract<(typeof HOST_MODULES)[number], { key: K }>['exports'][number]

type AppBootModule = Pick<typeof AppBoot, ContractExports<'appBoot'>>
/** `@deepseek-ai/dsh/profile-boot`, declared locally: the host CLI is not a dependency. */
interface ProfileBootModule {
  prepareProfile(name: string, userLayer?: boolean, fromDefaultProfile?: string): AppBoot.Profile
  /** Added in 0.2.2-rc.2; older hosts keep their existing attribution. */
  userAgentProfile?(name: string): string
  readonly INSTALL_ANCHOR: string
  readonly PROFILE_ROOT_FILENAME: 'cordis.yml'
}
type HomePathsModule = Pick<typeof HomePaths, ContractExports<'homePaths'>>
type CmdlineModule = Pick<typeof Cmdline, ContractExports<'cmdline'>>
type HttpProxyModule = Pick<typeof HttpProxy, ContractExports<'httpProxy'>>
type LaunchEnvironmentModule = Pick<typeof LaunchEnvironment, ContractExports<'launchEnvironment'>>
type AppReadyService = NonNullable<Cmdline.CmdlineHost['ready']>

const APP_BOOT = HOST_MODULES.find(spec => spec.key === 'appBoot')!.specifier

export interface HostDsh {
  readonly packageDir: string
  /** Reported, not gated on: the exports are. */
  readonly version: string
  readonly Context: new () => Context
  readonly appBoot: AppBootModule
  readonly Loader: unknown
  readonly homePaths: HomePathsModule
  readonly launchEnvironmentKey: string
  readonly cmdline: CmdlineModule
  readonly profileBoot: ProfileBootModule
  readonly httpProxy: HttpProxyModule
}

/** Where the host came from, or why there is none (shown to the user). */
export type HostDshLocation =
  | { readonly packageDir: string; readonly via: 'link' | 'shim' | 'beside' | 'volta' | 'vite-plus' }
  | { readonly reason: string }

/** `findHostDsh`'s reason when PATH has no `dsh` at all. */
export const NO_DSH_ON_PATH = 'no dsh on PATH'

function windowsDshNames(env: NodeJS.ProcessEnv): Set<string> {
  const names = new Set<string>()
  for (const entry of (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';')) {
    const extension = entry.trim().toLowerCase()
    if (/^\.[a-z0-9]+$/u.test(extension)) names.add('dsh' + extension)
  }
  // Also recognize the PowerShell and extensionless shims published by npm.
  names.add('dsh.ps1')
  names.add('dsh')
  return names
}

interface HostDshCacheEntry {
  readonly version: typeof HOST_DSH_CACHE_VERSION
  readonly platform: NodeJS.Platform
  readonly pathHash: string
  readonly dirIndex: number
  readonly dirMtimes: readonly (number | null)[]
  readonly candidatePath: string
  readonly candidateMtimeMs: number
  readonly manifestMtimeMs: number
  readonly packageDir: string
  readonly via: 'link' | 'shim' | 'beside'
}

function hostDshCachePath(env: NodeJS.ProcessEnv): string | undefined {
  if (env.DSH_TUI_DISABLE_HOST_CACHE === '1') return undefined
  const home = env.HOME ?? env.USERPROFILE ?? (env === process.env ? homedir() : undefined)
  if (home === undefined || home === '') return undefined
  return join(home, '.dsh-tui', 'host-dsh-cache.json')
}

function hostPathHash(rawPath: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const pathext = platform === 'win32' ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD') : ''
  return createHash('sha256').update(platform).update('\0').update(rawPath).update('\0').update(pathext).digest('hex')
}

function statMtimeMs(path: string): number | null {
  try {
    return statSync(path).mtimeMs
  } catch {
    return null
  }
}

function readCachedHostDsh(
  cachePath: string,
  dirs: readonly string[],
  pathHash: string,
  platform: NodeJS.Platform,
): Extract<HostDshLocation, { readonly packageDir: string }> | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(cachePath, 'utf8'))
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object') return undefined
  const entry = parsed as Partial<HostDshCacheEntry>
  if (
    entry.version !== HOST_DSH_CACHE_VERSION
    || entry.platform !== platform
    || entry.pathHash !== pathHash
    || typeof entry.dirIndex !== 'number'
    || !Number.isInteger(entry.dirIndex)
    || entry.dirIndex < 0
    || entry.dirIndex >= dirs.length
    || !Array.isArray(entry.dirMtimes)
    || entry.dirMtimes.length !== entry.dirIndex + 1
    || typeof entry.candidatePath !== 'string'
    || typeof entry.candidateMtimeMs !== 'number'
    || typeof entry.manifestMtimeMs !== 'number'
    || typeof entry.packageDir !== 'string'
    || (entry.via !== 'link' && entry.via !== 'shim' && entry.via !== 'beside')
  ) {
    return undefined
  }
  for (let index = 0; index <= entry.dirIndex; index += 1) {
    const dir = dirs[index]
    const expected = entry.dirMtimes[index]
    if (dir === undefined || dir === '') {
      if (expected !== null) return undefined
      continue
    }
    if (statMtimeMs(dir) !== expected) return undefined
  }
  if (statMtimeMs(entry.candidatePath) !== entry.candidateMtimeMs) return undefined
  if (statMtimeMs(join(entry.packageDir, 'package.json')) !== entry.manifestMtimeMs) return undefined
  if (!isHostPackage(entry.packageDir)) return undefined
  return { packageDir: entry.packageDir, via: entry.via }
}

function writeCachedHostDsh(
  cachePath: string,
  dirs: readonly string[],
  dirIndex: number,
  pathHash: string,
  platform: NodeJS.Platform,
  candidatePath: string,
  found: Extract<HostDshLocation, { readonly packageDir: string }>,
): void {
  if (found.via !== 'link' && found.via !== 'shim' && found.via !== 'beside') return
  const candidateMtimeMs = statMtimeMs(candidatePath)
  const manifestMtimeMs = statMtimeMs(join(found.packageDir, 'package.json'))
  if (candidateMtimeMs === null || manifestMtimeMs === null) return
  const dirMtimes: (number | null)[] = []
  for (let index = 0; index <= dirIndex; index += 1) {
    const dir = dirs[index]
    dirMtimes.push(dir === undefined || dir === '' ? null : statMtimeMs(dir))
  }
  const payload: HostDshCacheEntry = {
    version: HOST_DSH_CACHE_VERSION,
    platform,
    pathHash,
    dirIndex,
    dirMtimes,
    candidatePath,
    candidateMtimeMs,
    manifestMtimeMs,
    packageDir: found.packageDir,
    via: found.via,
  }
  const tmpPath = `${cachePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    mkdirSync(dirname(cachePath), { recursive: true })
    writeFileSync(tmpPath, JSON.stringify(payload) + '\n', 'utf8')
    renameSync(tmpPath, cachePath)
  } catch {
    try { unlinkSync(tmpPath) } catch { /* ignore cleanup failure */ }
  }
}

/**
 * Find the installed host package from the first `dsh` on PATH, following
 * what a launch would run: a link (npm on Unix) by its realpath, an npm /
 * pnpm / yarn launcher script (sh, `.cmd`, `.ps1`) by the script path it
 * starts, a volta shim through volta's package image, or a Vite+ dispatcher
 * through its active-install metadata. A launcher that
 * cannot be followed is no host: the reason says what was found.
 */
export function findHostDsh(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): HostDshLocation {
  const rawPath = env.PATH ?? env.Path ?? ''
  const dirs = rawPath.split(delimiter)
  const cachePath = hostDshCachePath(env)
  const pathHash = cachePath === undefined ? '' : hostPathHash(rawPath, env, platform)
  if (cachePath !== undefined) {
    const cached = readCachedHostDsh(cachePath, dirs, pathHash, platform)
    if (cached !== undefined) return cached
  }
  const names = platform === 'win32' ? windowsDshNames(env) : ['dsh']
  for (let dirIndex = 0; dirIndex < dirs.length; dirIndex += 1) {
    const dir = dirs[dirIndex]!
    if (dir === '') continue
    for (const name of names) {
      const candidate = join(dir, name)
      if (!existsSync(candidate)) continue
      // npm's Windows shims sit beside the global node_modules.
      if (platform === 'win32' && ['dsh.cmd', 'dsh.ps1', 'dsh'].includes(name)) {
        const beside = join(dir, 'node_modules', '@deepseek-ai', 'dsh')
        if (isHostPackage(beside)) {
          const found: Extract<HostDshLocation, { readonly packageDir: string }> = { packageDir: beside, via: 'beside' }
          if (cachePath !== undefined) writeCachedHostDsh(cachePath, dirs, dirIndex, pathHash, platform, candidate, found)
          return found
        }
      }
      // The first `dsh` on PATH is the one a launch would run: it is the host
      // or there is none.
      let real: string
      try {
        real = realpathSync(candidate)
      } catch (error) {
        return { reason: `${candidate} cannot be resolved (${error instanceof Error ? error.message : String(error)})` }
      }
      const linked = hostPackageAbove(real)
      if (linked !== undefined) {
        const found: Extract<HostDshLocation, { readonly packageDir: string }> = { packageDir: linked, via: 'link' }
        if (cachePath !== undefined) writeCachedHostDsh(cachePath, dirs, dirIndex, pathHash, platform, candidate, found)
        return found
      }
      const resolved = followLauncher(candidate, real, env, platform)
      if ('packageDir' in resolved && cachePath !== undefined) {
        writeCachedHostDsh(cachePath, dirs, dirIndex, pathHash, platform, candidate, resolved)
      }
      return resolved
    }
  }
  return { reason: NO_DSH_ON_PATH }
}

function hostPackageAbove(path: string): string | undefined {
  for (let up = dirname(path); ; up = dirname(up)) {
    if (isHostPackage(up)) return up
    if (dirname(up) === up) return undefined
  }
}

/** The largest launcher script read (npm / pnpm shims are well under 2 KiB). */
const LAUNCHER_SCRIPT_MAX = 64 * 1024

/**
 * A `dsh` that is not a link into the package: a launcher script (read the
 * script path it starts) or a volta shim (volta's package image).
 */
function followLauncher(candidate: string, real: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): HostDshLocation {
  if (/^volta-shim(?:\.exe)?$/iu.test(basename(real))) {
    const { image, packageDir } = voltaImagePackage(env, HOST_PACKAGE)
    if (packageDir !== undefined) return { packageDir, via: 'volta' }
    return { reason: `${candidate} is a volta shim and volta's image has no ${HOST_PACKAGE} under ${image}` }
  }
  const vitePlus = followVitePlus(candidate, real, env, platform)
  if (vitePlus !== undefined) return { packageDir: vitePlus, via: 'vite-plus' }
  let text: string | undefined
  try {
    text = readLauncherText(real)
    if (text === undefined) {
      return { reason: `${candidate} is neither a link into ${HOST_PACKAGE} nor a launcher script` }
    }
  } catch (error) {
    return { reason: `${candidate} cannot be read (${error instanceof Error ? error.message : String(error)})` }
  }
  let volta2Image: string | undefined
  if (isVolta2SelfShim(text, candidate, platform)) {
    const volta2 = voltaImagePackage(env, HOST_PACKAGE)
    if (volta2.packageDir !== undefined) return { packageDir: volta2.packageDir, via: 'volta' }
    volta2Image = volta2.image
  }
  const base = dirname(real)
  for (const script of launcherScriptPaths(text)) {
    const path = resolveLauncherPath(script, base, platform)
    if (path === undefined || !existsSync(path)) continue
    let target: string
    try {
      target = realpathSync(path)
    } catch {
      continue
    }
    const packageDir = hostPackageAbove(target)
    if (packageDir !== undefined) return { packageDir, via: 'shim' }
  }
  if (volta2Image !== undefined) {
    return { reason: `${candidate} is a Volta 2 shim and Volta's image has no ${HOST_PACKAGE} under ${volta2Image}; the launcher starts no ${HOST_PACKAGE} script found on disk` }
  }
  return { reason: `${candidate} is a launcher script that starts no ${HOST_PACKAGE} script found on disk` }
}

function isVolta2SelfShim(text: string, candidate: string, platform: NodeJS.Platform): boolean {
  if (!/^dsh(?:\.cmd)?$/iu.test(basename(candidate))) return false
  const invocation = platform === 'win32'
    ? /^\s*@?volta\s+run\s+%~n0(?:\s|$)/imu
    : /^\s*volta\s+run\s+["']?\$\(basename\s+\$0\)["']?(?:\s|$)/mu
  return invocation.test(text)
}

function voltaImagePackage(env: NodeJS.ProcessEnv, packageName: string): { image: string; packageDir?: string } {
  const volta = env.VOLTA_HOME ?? join(env.HOME ?? env.USERPROFILE ?? '', '.volta')
  const image = join(volta, 'tools', 'image', 'packages', packageName)
  for (const packageDir of [join(image, 'lib', 'node_modules', packageName), join(image, 'node_modules', packageName)]) {
    if (isHostPackage(packageDir)) return { image, packageDir }
  }
  return { image }
}

/** Read a regular launcher within its text budget, even if it grows during discovery. */
function readLauncherText(path: string): string | undefined {
  const info = statSync(path)
  if (!info.isFile() || info.size > LAUNCHER_SCRIPT_MAX) return undefined
  // One extra byte detects growth after stat without increasing the read
  // budget to the size of a replacement file.
  const bytes = Buffer.allocUnsafe(info.size + 1)
  const fd = openSync(path, 'r')
  try {
    let length = 0
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null)
      if (count === 0) break
      length += count
    }
    if (length !== info.size || bytes.subarray(0, Math.min(length, 4096)).includes(0)) return undefined
    return bytes.toString('utf8', 0, length)
  } finally {
    closeSync(fd)
  }
}

/** Vite+ dispatches the same binary by name; follow its two active registries,
 * not a directory scan that could choose an obsolete copy of the same version.
 */
function followVitePlus(candidate: string, real: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const trampolineRoot = vitePlusTrampolineRoot(candidate)
  try {
    const bin = dirname(candidate)
    const root = trampolineRoot ?? (platform === 'win32'
      ? (basename(bin) === 'bin' ? dirname(bin) : undefined)
      : vitePlusUnixRoot(candidate, env))
    if (root === undefined) return undefined
    if (trampolineRoot === undefined) {
      const own = statSync(real, { bigint: true })
      // POSIX symlinks and older hardlinks must identify this root's vp.
      const dispatcher = ['vp', 'vp.exe'].some(name => {
        for (const path of [join(root, 'current', 'bin', name), join(root, 'bin', name)]) {
          try {
            if (realpathSync(path) === real) return true
            const vp = statSync(path, { bigint: true })
            if (own.ino !== 0n && own.ino === vp.ino && own.dev === vp.dev) return true
          } catch { /* This layout need not provide both dispatcher names. */ }
        }
        return false
      })
      if (!dispatcher) return undefined
    }
    return activeVitePlusPackage(root)
  } catch {
    return undefined
  }
}

/** Vite+ gives a pinned home and a previous single-root install precedence
 * over the explicit split layout. Split overrides are valid only as a trio.
 */
function vitePlusUnixRoot(candidate: string, env: NodeJS.ProcessEnv): string | undefined {
  const bin = dirname(candidate)
  const legacy = env.HOME && join(env.HOME, '.vite-plus')
  const pinned = env.VP_HOME && isAbsolute(env.VP_HOME)
    ? env.VP_HOME
    : legacy && existsSync(join(legacy, 'current')) ? legacy : undefined
  if (pinned !== undefined) {
    return isAbsolute(pinned) && realpathSync(join(pinned, 'bin')) === realpathSync(bin) ? pinned : undefined
  }
  const { VP_BIN_DIR, VP_DATA_DIR, VP_CACHE_DIR } = env
  // Runtime ignores an incomplete or relative group and tries the default
  // layout. A valid explicit group still selects its own bin and data pair.
  if (VP_BIN_DIR && VP_DATA_DIR && VP_CACHE_DIR
    && isAbsolute(VP_BIN_DIR) && isAbsolute(VP_DATA_DIR) && isAbsolute(VP_CACHE_DIR)) {
    return realpathSync(VP_BIN_DIR) === realpathSync(bin) ? VP_DATA_DIR : undefined
  }
  return basename(bin) === 'bin' ? dirname(bin) : undefined
}

/** Windows installs a COPY of vp-shim.exe, with a versioned sidecar naming
 * the data root. Prove both the sidecar's bin and the copied program bytes;
 * a marker next to an unrelated executable must not select a host.
 */
function vitePlusTrampolineRoot(candidate: string): string | undefined {
  if (!/\.exe$/iu.test(candidate)) return undefined
  try {
    const pointer = candidate.slice(0, -4) + '.shim'
    const info = statSync(pointer)
    if (!info.isFile() || info.size > LAUNCHER_SCRIPT_MAX) return undefined
    const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(pointer)).trim()
    const [header, ...lines] = text.split(/\r?\n/u)
    if (header !== 'vite-plus-shim-v1') return undefined
    const fields = new Map<string, string>()
    for (const line of lines) {
      const at = line.indexOf('=')
      const key = line.slice(0, at)
      if (at < 1 || fields.has(key) || !['layout', 'data', 'cache', 'bin'].includes(key)) return undefined
      fields.set(key, line.slice(at + 1))
    }
    const data = fields.get('data')
    // Older Vite+ sidecars name only data and cache; their bin is the executable's directory.
    const candidateBin = realpathSync(dirname(candidate))
    const bin = fields.get('bin') ?? candidateBin
    const cache = fields.get('cache')
    const layout = fields.get('layout')
    if (data === undefined || cache === undefined
      || !isAbsolute(data) || !isAbsolute(bin) || !isAbsolute(cache)
      || (layout !== 'single-root' && layout !== 'split')) return undefined
    if (realpathSync(bin) !== candidateBin) return undefined
    if (layout === 'single-root' && (candidateBin !== realpathSync(join(data, 'bin'))
      || realpathSync(cache) !== realpathSync(join(data, 'cache')))) return undefined
    const original = join(data, 'current', 'bin', 'vp-shim.exe')
    const copyInfo = statSync(candidate)
    const originalInfo = statSync(original)
    if (!copyInfo.isFile() || !originalInfo.isFile() || copyInfo.size !== originalInfo.size
      || copyInfo.size > LAUNCHER_SCRIPT_MAX || !statSync(join(data, 'current', 'bin', 'vp.exe')).isFile()) return undefined
    if (!readFileSync(candidate).equals(readFileSync(original))) return undefined
    return realpathSync(data)
  } catch {
    return undefined
  }
}

/**
 * The script paths a launcher starts: quoted or bare tokens ending in
 * `.js` / `.mjs` / `.cjs` (npm and pnpm cmd-shim, `.cmd` and `.ps1` shims,
 * a hand-written `exec node …/bin.js` wrapper).
 */
export function launcherScriptPaths(text: string): string[] {
  const found: string[] = []
  const token = /"([^"\r\n]+?\.[cm]?js)"|'([^'\r\n]+?\.[cm]?js)'|((?:[^\s"'`;|&<>()]+?)\.[cm]?js)(?=[\s"';|&)]|$)/gmu
  for (const match of text.matchAll(token)) {
    const path = match[1] ?? match[2] ?? match[3]
    if (path !== undefined && !found.includes(path)) found.push(path)
  }
  return found
}

/** Expand a launcher's own-directory variables and resolve with `platform`'s path rules. */
export function resolveLauncherPath(script: string, base: string, platform: NodeJS.Platform): string | undefined {
  let path = script
    .replace(/^\$\{?basedir\}?/u, base)
    .replace(/^\$\(dirname\s+"?\$0"?\)/u, base)
    .replace(/^%~dp0%?/iu, base + '\\')
    .replace(/^%dp0%/iu, base)
    .replace(/^\$PSScriptRoot/iu, base)
  // Anything else still holding a variable is not a path this can follow.
  if (/[$%]/u.test(path)) return undefined
  if (platform !== 'win32') path = path.replaceAll('\\', '/')
  return (platform === 'win32' ? win32 : posix).resolve(base, path)
}

function isHostPackage(dir: string): boolean {
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    return typeof manifest === 'object' && manifest !== null && (manifest as { name?: unknown }).name === HOST_PACKAGE
  } catch {
    return false
  }
}

/**
 * The capability probe: throws naming what is missing (no host, a module that
 * does not import, an export the entry needs); the caller falls back.
 */
export async function loadHostDsh(packageDir: string | undefined = undefined): Promise<HostDsh> {
  if (packageDir === undefined) {
    const found = findHostDsh()
    if (!('packageDir' in found)) throw new Error(found.reason)
    packageDir = found.packageDir
  }
  let version = 'unknown'
  try {
    const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as { version?: unknown }
    if (typeof manifest.version === 'string') version = manifest.version
  } catch {
  }
  const hostRequire = createRequire(join(packageDir, 'package.json'))
  const importFrom = async (require: NodeJS.Require, specifier: string): Promise<unknown> => {
    try {
      return await import(pathToFileURL(require.resolve(specifier)).href)
    } catch (error) {
      throw new Error(`dsh ${version} at ${packageDir}: ${specifier} does not load (${error instanceof Error ? error.message.split('\n')[0] : String(error)})`, { cause: error })
    }
  }
  // The Loader and the home paths are app-boot's own dependencies (the
  // Loader's builtins must be the instance app-boot mounts includes with).
  let appBootRequire: NodeJS.Require
  try {
    appBootRequire = createRequire(hostRequire.resolve(APP_BOOT))
  } catch (error) {
    throw new Error(`dsh ${version} at ${packageDir}: ${APP_BOOT} does not resolve (${error instanceof Error ? error.message.split('\n')[0] : String(error)})`, { cause: error })
  }
  const loaded = await Promise.all(HOST_MODULES.map(spec => importFrom(spec.via === 'app-boot' ? appBootRequire : hostRequire, spec.specifier)))
  const modules = new Map<string, unknown>(HOST_MODULES.map((spec, index) => [spec.key, loaded[index]]))
  for (const spec of HOST_MODULES) {
    const module = modules.get(spec.key) as Record<string, unknown> | undefined
    for (const name of spec.exports) {
      if (module?.[name] === undefined) throw new Error(`dsh ${version} at ${packageDir} lacks ${spec.specifier.replace(/^@deepseek-ai\//u, '')}.${name}`)
    }
  }
  const module = <T>(key: (typeof HOST_MODULES)[number]['key']): T => modules.get(key) as T
  return {
    packageDir,
    version,
    Context: module<{ Context: HostDsh['Context'] }>('cordis').Context,
    appBoot: module<AppBootModule>('appBoot'),
    Loader: module<{ default: unknown }>('loader').default,
    homePaths: module<HomePathsModule>('homePaths'),
    launchEnvironmentKey: module<LaunchEnvironmentModule>('launchEnvironment').DSH_LAUNCH_ENVIRONMENT_KEY,
    cmdline: module<CmdlineModule>('cmdline'),
    profileBoot: module<ProfileBootModule>('profileBoot'),
    httpProxy: module<HttpProxyModule>('httpProxy'),
  }
}

export interface HostRoot {
  readonly ctx: Context
  /**
   * Select the final kernel after the Loader is available and third-party
   * backends have been assembled. This must happen before the runtime applies
   * and before the root composes its profile.
   */
  selectKernel(dsh: boolean): Promise<void>
  /**
   * The dsh-tui profile (DSH kernel) or the light profile (./lite-profile.ts).
   * Rejects with the Loader's or the audit's error; the tree stays up.
   * `stopping`: a root dispose is waiting, so skip audit and readiness.
   */
  compose(warn: Warn, stopping?: () => boolean): Promise<void>
  /**
   * Remove the fail-loud handlers (DSH kernel; a no-op otherwise) once the
   * TUI's process guard is up: it alone owns a fatal error, and fail-loud
   * would exit before the funnel restored the terminal.
   */
  readonly uninstallFailLoud: () => void
  /** The host's DSH runtime version (`unknown` when it reports none). */
  readonly kernelVersion: string
}

export interface PrepareHostRootOptions {
  readonly profile: string
  /** `ctx.cmdlineArgs`. */
  readonly args: readonly string[]
  /** Routes `ctx.appExit(code)` to the TUI's exit funnel; the bounded `shutdown` when unfilled or refused. */
  readonly exitSeam?: ProcessExitSeam
}

/** Install only package resolution for a child command, without composing or
 * rewriting its profile. Even loadProfileDirectory can migrate the manifest,
 * so use the resolver's supported synthetic profile instead. */
export async function prepareHostModuleResolution(host: HostDsh, profileDir: string): Promise<Context> {
  const profile: AppBoot.Profile = {
    name: basename(profileDir),
    dir: profileDir,
    layers: [],
    patchPath: join(profileDir, 'cordis.patch.yml'),
    patches: [],
    skippedBundles: [],
  }
  const resolution = await host.appBoot.createRuntimeResolution({
    installAnchor: host.profileBoot.INSTALL_ANCHOR,
    profile,
  })
  const ctx = new host.Context()
  try {
    await ctx.plugin(host.appBoot.PluginPackages as never, { resolution } as never)
    return ctx
  } catch (error) {
    await ctx.fiber.dispose().catch(() => undefined)
    throw error
  }
}

/**
 * Build the entry's root from the host's `cordis` and install the host's
 * module resolution on it before any TUI module is imported, so the TUI and
 * the DSH plugins resolve shared packages (react, schemastery, the
 * `@deepseek-ai/*` peers) the same way. Both kernels: otherwise the peers
 * resolve only through `$DSH_HOME/profiles/node_modules`, which a fresh
 * install may not have. The DSH kernel also gets the rest of `runProfile`'s prepare.
 */
/** Whether the loaded kernel predates `minimum` (unparseable counts as current). */
function kernelBefore(host: HostDsh, minimum: string): boolean {
  let version: string | undefined
  try {
    version = host.appBoot.getDshRuntimeVersion()
  } catch {
    version = undefined
  }
  const installed = parseUpstreamVersion(version)
  const floor = parseUpstreamVersion(minimum)
  return installed !== undefined && floor !== undefined && compareVersions(installed, floor) < 0
}

interface EntryGroupLike {
  data: unknown[]
  ctx: { logger: { error(error: unknown): void } }
  create(options: unknown): Promise<unknown>
  update(config: unknown[]): Promise<void>
}

interface IncludeInstanceLike {
  root?: EntryGroupLike
  import(name: string, getOuterStack?: () => string[]): Promise<unknown>
}

type IncludeConstructorLike = new (...args: unknown[]) => IncludeInstanceLike

interface LoaderWithBuiltins {
  builtins?: Record<string, unknown>
}

function unwrapCordisService<T extends object>(value: T): T {
  const original = (value as Record<PropertyKey, unknown>)[CORDIS_ORIGINAL]
  return original !== null && (typeof original === 'object' || typeof original === 'function')
    ? (original as T)
    : value
}

/**
 * Snapshot the small profile config files watched by `dsh-hmr`. Missing files
 * are recorded as `null`; any unexpected read failure returns `undefined` so
 * the guard fails open and lets HMR run normally.
 * @internal
 */
export function snapshotProfileConfigFiles(paths: readonly string[]): string | undefined {
  const contents: (string | null)[] = []
  for (const path of paths) {
    try {
      contents.push(readFileSync(path, 'utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        contents.push(null)
        continue
      }
      return undefined
    }
  }
  return JSON.stringify(contents)
}

/**
 * Guard the one-shot post-`appReady` `reconcileProfile()` triggered by
 * `dsh-hmr`'s `ignoreInitial: false` + uninitialized `lastInputs` (#2196).
 * When the watched files are byte-identical to what composition just mounted,
 * skip the redundant second `recomposeProfile`/`createRuntimeResolution` while
 * letting upstream commit `lastInputs`; any real edit or explicit `requiredIds`
 * delegates straight to the original method, and the guard auto-detaches once
 * triggered or after `timeoutMs`.
 * @internal
 */
export function installInitialHmrGuard(
  ctx: Pick<Context, 'get'> & { effect?(callback: () => () => void, label?: string): unknown },
  initialSnapshot: string,
  readSnapshot: () => string | undefined,
  timeoutMs = INITIAL_HMR_GUARD_TIMEOUT_MS,
): () => void {
  const rawHmr = ctx.get('hmr' as never) as unknown
  if (rawHmr === null || (typeof rawHmr !== 'object' && typeof rawHmr !== 'function')) return () => undefined
  const hmr = unwrapCordisService(rawHmr as Record<string, unknown>) as {
    reconcileProfile?: (options?: { readonly requiredIds?: readonly string[] }) => Promise<unknown>
  }
  if (typeof hmr.reconcileProfile !== 'function') return () => undefined
  const original = hmr.reconcileProfile
  const hadOwn = Object.prototype.hasOwnProperty.call(hmr, 'reconcileProfile')
  let armed = true
  let timer: ReturnType<typeof setTimeout> | undefined
  const restore = (): void => {
    if (!armed) return
    armed = false
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (hmr.reconcileProfile === guarded) {
      if (hadOwn) hmr.reconcileProfile = original
      else delete hmr.reconcileProfile
    }
  }
  const guarded = async function (
    this: unknown,
    options?: { readonly requiredIds?: readonly string[] },
  ): Promise<unknown> {
    restore()
    if (options?.requiredIds !== undefined && options.requiredIds.length > 0) {
      return await original.call(this, options)
    }
    const currentSnapshot = readSnapshot()
    if (currentSnapshot !== undefined && currentSnapshot === initialSnapshot) {
      return { warnings: [], pending: [] }
    }
    return await original.call(this, options)
  }
  hmr.reconcileProfile = guarded
  timer = setTimeout(restore, timeoutMs)
  timer.unref?.()
  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => restore, 'dsh-tui initial hmr guard')
    } catch {
      // Standalone/mock contexts without a fiber rely on the one-shot call or timer.
    }
  }
  return restore
}

/**
 * Intercept `loader.builtins.include` during initial profile composition so
 * `EntryGroup.update()` dispatches in bounded waves and `Include.import()`
 * yields to the event loop once a CPU time-slice budget is exceeded (#2197).
 * Restores the unwrapped `include` builtin immediately on cleanup so runtime
 * HMR pays zero wrapper overhead.
 * @internal
 */
export function installTimeSlicedInclude(
  loader: LoaderWithBuiltins | undefined,
  options: {
    readonly budgetMs?: number
    readonly waveSize?: number
    readonly stopping?: () => boolean
    readonly onYield?: () => void
  } = {},
): () => void {
  const builtins = loader?.builtins
  if (builtins === undefined) return () => undefined
  const budgetMs = options.budgetMs ?? COMPOSE_SLICE_BUDGET_MS
  const waveSize = Math.max(1, options.waveSize ?? COMPOSE_INITIAL_WAVE_SIZE)
  const stopping = options.stopping ?? (() => false)
  const onYield = options.onYield
  const state = { active: true, sliceStart: performance.now() }

  const yieldSlice = (): Promise<void> => new Promise(resolve => {
    onYield?.()
    setImmediate(() => {
      state.sliceStart = performance.now()
      resolve()
    })
  })
  const maybeYield = (): Promise<void> | undefined => {
    if (!state.active || stopping()) return undefined
    if (performance.now() - state.sliceStart < budgetMs) return undefined
    return yieldSlice()
  }

  const wrapInclude = (BaseInclude: IncludeConstructorLike): IncludeConstructorLike => class TimeSlicedInclude extends BaseInclude {
    constructor(...args: unknown[]) {
      super(...args)
      const root = this.root
      if (root === undefined || typeof root.update !== 'function') return
      const originalUpdate = root.update.bind(root)
      root.update = async (config: unknown[]) => {
        // Only wave-chunk the initial empty -> N composition; later updates (HMR) run unmodified.
        if (!state.active || stopping() || !Array.isArray(config) || root.data.length > 0 || config.length <= waveSize) {
          return await originalUpdate(config)
        }
        delete (root as { update?: unknown }).update
        root.data = config
        const tasks: Promise<unknown>[] = []
        for (let offset = 0; offset < config.length; offset += waveSize) {
          if (stopping()) break
          if (offset > 0) await yieldSlice()
          if (stopping()) break
          const wave = config.slice(offset, offset + waveSize)
          for (const item of wave) {
            if (stopping()) break
            tasks.push(root.create(item).catch(error => {
              root.ctx.logger.error(error)
            }))
          }
        }
        await Promise.all(tasks)
      }
    }

    override async import(name: string, getOuterStack?: () => string[]): Promise<unknown> {
      const pre = maybeYield()
      if (pre !== undefined) await pre
      const loaded = await super.import(name, getOuterStack)
      const post = maybeYield()
      if (post !== undefined) await post
      return loaded
    }
  }

  const hadOriginal = Object.prototype.hasOwnProperty.call(builtins, 'include')
  const originalDescriptor = hadOriginal ? Object.getOwnPropertyDescriptor(builtins, 'include') : undefined
  let rawInclude: unknown = builtins.include
  let wrappedInclude: unknown = typeof rawInclude === 'function' ? wrapInclude(rawInclude as IncludeConstructorLike) : rawInclude
  let restored = false

  Object.defineProperty(builtins, 'include', {
    configurable: true,
    enumerable: true,
    get() {
      return state.active ? wrappedInclude : rawInclude
    },
    set(value: unknown) {
      rawInclude = value
      wrappedInclude = state.active && typeof value === 'function'
        ? wrapInclude(value as IncludeConstructorLike)
        : value
    },
  })

  return () => {
    if (restored) return
    restored = true
    state.active = false
    if (rawInclude !== undefined) {
      Object.defineProperty(builtins, 'include', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: rawInclude,
      })
    } else if (originalDescriptor !== undefined) {
      Object.defineProperty(builtins, 'include', originalDescriptor)
    } else {
      delete builtins.include
    }
  }
}

export async function prepareHostRoot(host: HostDsh, options: PrepareHostRootOptions): Promise<HostRoot> {
  const { appBoot, profileBoot } = host
  // bin.js: the `.env` layers fill unset variables before anything reads them
  // (the dsh-tui row's `!!js process.env.DSH_TUI_*` included).
  const environment = appBoot.loadLayeredEnv(BIN_NAME)
  // 1–2. composeProfile (no `--patch` overlays from the launcher).
  const profile = profileBoot.prepareProfile(options.profile, true, undefined)
  const resolution = await appBoot.createRuntimeResolution({ installAnchor: profileBoot.INSTALL_ANCHOR, profile })
  // 0.2.3+ composeProfile reports bundle rows whose declared package the
  // resolution could not select; older hosts have no such report.
  const reportBundlePluginWarnings = (appBoot as { reportBundlePluginWarnings?: (binName: string, resolution: unknown) => void }).reportBundlePluginWarnings
  if (typeof reportBundlePluginWarnings === 'function') reportBundlePluginWarnings(BIN_NAME, resolution)
  const rootConfig = join(profile.dir, profileBoot.PROFILE_ROOT_FILENAME)
  // Build the neutral Loader root first: discovery needs its resolver before
  // the final kernel can decide whether DSH-only preparation is appropriate.
  const ctx = new host.Context()
  // 4. boot() prelude, both kernels: the light profile's patch expressions read
  // `dshHomePath` and resolve bare package names against `baseUrl`.
  ;(ctx as Context & { baseUrl?: string }).baseUrl = pathToFileURL(dirname(rootConfig)).href + '/'
  ctx.provide('dshHomePath', host.homePaths.dshHomePath)
  // 0.2.3+ boot() also provides the category path resolver to `!!js` configs.
  const dshPath = (host.homePaths as { dshPath?: unknown }).dshPath
  if (typeof dshPath === 'function') ctx.provide('dshPath', dshPath)
  // `boot` registered this hook until 0.2.1: a live profile reload's failures
  // were swallowed instead of escaping into the TUI. 0.2.2 dropped it when the
  // waterfall became `(resolvedConfig, next)` and started awaiting the restart
  // itself; registering the old three-argument handler there would pass `next`
  // as `noSave` and leave the restart unawaited.
  if (kernelBefore(host, '0.2.2-rc.1')) {
    ctx.on('internal/update' as never, ((_config: unknown, _noSave: unknown, next: () => unknown) => {
      Promise.resolve(next()).catch((error: unknown) => { ctx.logger.error(error) })
    }) as never, { global: true, prepend: true } as never)
  }
  await ctx.plugin(host.Loader as never, undefined as never)
  const shutdown = createProcessShutdown(() => ctx.fiber.dispose())
  const appReady = createAppReady()
  let uninstallFailLoud = (): void => undefined
  // `startedBundles` names what is really composed.
  // `overlays` (parsed patches, up to 0.2.2) became `overlayPaths` (files
  // read on every composition, 0.2.3+); the launcher passes none, so both stay
  // empty and each host line reads the key it knows.
  const legacyOverlays = { overlays: [] as const }
  const profileContextFor = (startedBundles: readonly string[]): AppBoot.ProfileContext => ({
    ...legacyOverlays,
    name: options.profile,
    dir: profile.dir,
    patchPath: profile.patchPath,
    installAnchor: profileBoot.INSTALL_ANCHOR,
    startedBundles: [...startedBundles],
    cwd: process.cwd(),
    home: host.homePaths.resolveDshHome(),
    overlayPaths: [],
    telemetryDisabledEnv: process.env.DSH_TELEMETRY_DISABLED,
  })
  let profileContext: AppBoot.ProfileContext | undefined
  let kernelSelected = false
  try {
    // 6. The resolution hijack (both kernels), before any TUI module loads.
    await ctx.plugin(appBoot.PluginPackages as never, { resolution } as never)
  } catch (error) {
    // The caller falls back to another launch path in this same process:
    // leave nothing of this root behind (runProfile disposes on failure too).
    await ctx.fiber.dispose().catch(() => undefined)
    throw error
  }
  const selectKernel = async (dsh: boolean): Promise<void> => {
    if (kernelSelected) throw new Error('dsh-tui: the host kernel was already selected')
    // A light profile needs none of runProfile's DSH-only services. The entry
    // uses the same final answer for its slot and for this composition mode.
    try {
      if (dsh) {
        if (typeof profileBoot.userAgentProfile === 'function') {
          process.env.DSH_USER_AGENT_SUFFIX = `dsh-profile/${profileBoot.userAgentProfile(options.profile)}`
        }
        const disposeProxy = await host.httpProxy.installProxyFromEnvironment(environment, message => { process.stderr.write(`${BIN_NAME}: ${message}\n`) })
        if (disposeProxy !== undefined) ctx.effect(() => () => { void Promise.resolve(disposeProxy()).catch(() => undefined) }, 'dsh-tui host proxy')
        // 5. runProfile: fail-loud (removable here, unlike runProfile's).
        uninstallFailLoud = appBoot.installFailLoud(BIN_NAME, process, async () => { await ctx.fiber.dispose() })
        profileContext = profileContextFor(profile.layers.map(layer => layer.packageName))
        ctx.provide('profileContext', profileContext)
        ctx.provide(host.launchEnvironmentKey, environment)
        // 7. App arguments and the exit / readiness seams.
        host.cmdline.provideCmdline(ctx, {
          args: options.args,
          exit: code => {
            const answer = options.exitSeam?.request?.({ kind: 'code', code }) ?? 'refused'
            if (answer === 'refused') void shutdown(code)
          },
          ready: appReady.service,
        })
      }
      kernelSelected = true
    } catch (error) {
      uninstallFailLoud()
      await ctx.fiber.dispose().catch(() => undefined)
      throw error
    }
  }
  const mountAndAudit = async (
    patches: ReturnType<typeof appBoot.readProfilePatches>,
    warn: Warn,
    stopping: () => boolean,
    hmrGuard?: { readonly initialSnapshot: string; readonly readSnapshot: () => string | undefined },
  ): Promise<void> => {
    // boot(): warnings and errors logged while the tree starts, for the startup report.
    const startupLogs: unknown[] = []
    const diagnostics = new host.Context() as Context & { logger: { exporter(exporter: unknown): unknown } }
    diagnostics.logger = (ctx as Context & { logger: { exporter(exporter: unknown): unknown } }).logger
    diagnostics.logger.exporter({
      levels: { default: 2 },
      export: ({ ts, name, type, args }: { ts: unknown; name: unknown; type: unknown; args: unknown }) => {
        if (type === 'warn' || type === 'error') startupLogs.push({ ts, name, type, args })
      },
    })
    const restoreInclude = installTimeSlicedInclude(ctx.get('loader' as never) as LoaderWithBuiltins | undefined, { stopping })
    try {
      await appBoot.mountRootInclude(ctx, rootConfig, patches, undefined, BIN_NAME)
      const loader = (): { await(): Promise<unknown> } | undefined => ctx.get('loader' as never) as { await(): Promise<unknown> } | undefined
      await loader()?.await()
      // Disposed or about to be: no audit, and no readiness (HMR would start
      // its profile refresh on a dying tree).
      if (loader() === undefined || stopping()) return
      await appBoot.auditStartupEntries(ctx, BIN_NAME, warn)
      if (ctx.fiber.state === FIBER_ACTIVE && loader() !== undefined && !stopping()) {
        if (hmrGuard !== undefined) {
          installInitialHmrGuard(ctx, hmrGuard.initialSnapshot, hmrGuard.readSnapshot)
        }
        appReady.commit()
      }
    } catch (error) {
      // Unlike bin.js, a report is saved for every failure (the screen
      // stays up and shows its path).
      if (error instanceof appBoot.StartupError) {
        Object.defineProperty(error, 'startup', { value: { configurationPath: rootConfig, messages: startupLogs }, enumerable: false, configurable: true, writable: true })
      }
      const logPath = await writeStartupReport(error, {
        home: host.homePaths.resolveDshHome(),
        version: hostVersion(host),
        profile: options.profile,
        ...(error instanceof appBoot.StartupError ? {} : { configurationPath: rootConfig, messages: startupLogs }),
      })
      throw new HostComposeError(error, logPath)
    } finally {
      restoreInclude()
      await diagnostics.fiber.dispose().catch(() => undefined)
    }
  }
  return {
    ctx,
    selectKernel,
    uninstallFailLoud: () => { uninstallFailLoud() },
    kernelVersion: hostVersion(host),
    async compose(warn, stopping = () => false) {
      if (!kernelSelected) throw new Error('dsh-tui: select the host kernel before composing its profile')
      if (profileContext !== undefined) {
        const watchedPaths = [
          join(profile.dir, 'package.json'),
          profile.patchPath,
          join(profileContext.home, 'cordis.patch.yml'),
          rootConfig,
        ]
        const initialSnapshot = snapshotProfileConfigFiles(watchedPaths)
        const hmrGuard = initialSnapshot === undefined
          ? undefined
          : { initialSnapshot, readSnapshot: () => snapshotProfileConfigFiles(watchedPaths) }
        await mountAndAudit(appBoot.readProfilePatches(BIN_NAME, profileContext, profile), warn, stopping, hmrGuard)
        return
      }
      const plan = liteProfilePlan(profile)
      if (!plan.trimmed) {
        // Nothing to trim: composing the layers is the full composition, and
        // not fatal (the screen is mounted; failing would cost every plugin).
        warn(`dsh-tui: light profile: ${options.profile} lists none of ${LITE_PROFILE_EXCLUDED_BUNDLES.join(', ')}; composing it whole but the dsh-tui row\n`)
      } else {
        warn(`dsh-tui: light profile: ${plan.excluded.join(', ')} left out of ${profile.layers.length} bundles; disabled ${plan.disableRows.map(row => row.id).join(', ')} (their injected services come from the excluded bundles)\n`)
      }
      // The trimmed layers' patches, then the disable rows applied last (a
      // static disable in cordis.patch.yml would also hit the DSH kernel).
      const patches = appBoot.readProfilePatches(BIN_NAME, profileContextFor(plan.layers.map(layer => layer.packageName)), { ...profile, layers: [...plan.layers] })
      patches.push(...plan.disableRows)
      await mountAndAudit(patches, warn, stopping)
    },
  }
}

/** A composition failure, with the startup report saved for it. */
export class HostComposeError extends Error {
  readonly logPath: string | undefined
  constructor(readonly original: unknown, logPath: string | undefined) {
    super(original instanceof Error ? original.message : String(original), { cause: original })
    this.name = 'HostComposeError'
    this.logPath = logPath
  }
}

function hostVersion(host: HostDsh): string {
  try {
    return host.appBoot.getDshRuntimeVersion()
  } catch {
    return host.version
  }
}

/**
 * dsh `bin.js` reportStartupFailure (0.2.2-rc.1), the file half only: the
 * screen is up, so never stderr. Undefined when it could not be written.
 */
async function writeStartupReport(error: unknown, context: {
  readonly home: string
  readonly version: string
  readonly profile: string
  /** For a non-audit failure: what boot() would have attached to one. */
  readonly configurationPath?: string
  readonly messages?: readonly unknown[]
}): Promise<string | undefined> {
  const now = new Date().toISOString()
  const report = 'WARNING: Raw diagnostics may contain configuration or credential values from plugin errors. Review before sharing.\n\n' + inspect({
    timestamp: now,
    dshVersion: context.version,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    profile: context.profile,
    ...(context.configurationPath === undefined ? {} : { startup: { configurationPath: context.configurationPath, messages: context.messages ?? [] } }),
    error,
  }, {
    depth: null,
    maxArrayLength: null,
    maxStringLength: null,
    showHidden: true,
    customInspect: false,
    getters: false,
    colors: false,
  }) + '\n'
  const logDir = join(context.home, 'logs')
  const logPath = join(logDir, `startup-${now.replaceAll(':', '-')}-${randomUUID()}.log`)
  try {
    await mkdir(logDir, { recursive: true, mode: 0o700 })
    await writeFile(logPath, report, { flag: 'wx', mode: 0o600 })
  } catch {
    return undefined
  }
  return logPath
}

/** dsh `profile-boot` createAppReady (0.2.2-rc.1). */
function createAppReady(): { readonly service: AppReadyService; commit(): void } {
  let ready = false
  const listeners = new Set<() => void>()
  return {
    service: {
      onReady(listener) {
        if (ready) {
          listener()
          return () => undefined
        }
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    commit() {
      if (ready) return
      ready = true
      for (const listener of [...listeners]) listener()
      listeners.clear()
    },
  }
}

/** dsh `process-shutdown` createProcessShutdown (0.2.2-rc.1), the `shutdown` half only. */
function createProcessShutdown(dispose: () => Promise<unknown>, timeoutMs = PROCESS_SHUTDOWN_TIMEOUT_MS): (code: number) => Promise<void> {
  let pending: Promise<void> | undefined
  let settled = false
  return code => {
    if (pending !== undefined) return pending
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      process.exit(code)
    }, timeoutMs)
    pending = Promise.resolve().then(dispose).then(() => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      process.exitCode = code
    }, () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      process.exit(code)
    })
    return pending
  }
}
