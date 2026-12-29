/**
 * The `codex` executable and the environment its app-server runs in
 * (docs/codex-backend-design.md §5.1, §5.4).
 *
 * - Executable: `executableOverride` → `CODEX_EXECUTABLE` (taken as given, so
 *   a typo fails loudly) → `PATH` and cross-platform fallback user bin
 *   directories (npm/pnpm/yarn/bun/volta/fnm/nvm/mise/asdf/scoop/winget/choco/
 *   cargo/deno/`~/.local/bin`/native). On Windows npm/pnpm/volta/scoop/bun
 *   shims resolve to the native `codex.exe` so `cmd.exe` never reparses
 *   app-server arguments, and `readPackageVersion` avoids cold-start timeouts.
 * - Environment: normalized `process.env` minus what a parent Codex session
 *   exports to its shells (C0 V2) and minus the npm launcher's own markers.
 *   The user's own Codex settings (`CODEX_HOME`, `CODEX_API_KEY`,
 *   `CODEX_SQLITE_HOME`, certificates, `OPENAI_*`) pass through untouched.
 * - Windows: a temp folder of its own (`codexTemp`).
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { posix, win32 } from 'node:path'
import type { ExecutableSource } from '../../../agent/backend.js'
import {
  discoverExecutables,
  getEnvValue,
  getPathValue,
  hasPathKey,
  isScriptFile,
  locateExecutable,
  normalizeEnv,
  probeExecutableVersion,
  readPackageVersion,
  type ProbeVersionResult,
} from '../../shared/cli-discovery.js'
import { parseCodexVersion } from '../contract.js'

/** Where the executable came from (`/doctor`). */
export type CodexExecutableSource = 'env' | 'path'

export interface CodexExecutable {
  readonly path: string
  readonly source: CodexExecutableSource
  readonly installSource?: ExecutableSource
  readonly offPath?: boolean
  readonly diagnostic?: string
  readonly broken?: boolean
  readonly missing?: boolean
}

export interface ResolveCodexExecutableOptions {
  readonly executableOverride?: string
  readonly cwd?: string
}

/** Variables a parent Codex thread exports to its tool processes (V2). */
const SCRUBBED_EXACT: readonly string[] = [
  'CODEX_THREAD_ID',
  'CODEX_SESSION_ID',
  'CODEX_VERSION',
  'CODEX_CI',
  'CODEX_SANDBOX',
  'CODEX_SANDBOX_NETWORK_DISABLED',
  'CODEX_PERMISSION_PROFILE',
  'CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS',
  'CODEX_INTERNAL_ORIGINATOR_OVERRIDE',
  'CODEX_MANAGED_PACKAGE_ROOT',
]
const SCRUBBED_PREFIXES: readonly string[] = ['CODEX_MANAGED_BY_', 'CODEX_NETWORK_PROXY_']

/** Whether a variable is one the child must not inherit. */
export function scrubbedCodexVariable(name: string): boolean {
  const upper = name.toUpperCase()
  return SCRUBBED_EXACT.includes(upper) || SCRUBBED_PREFIXES.some(prefix => upper.startsWith(prefix))
}

/** The app-server child environment. */
export function buildCodexEnv(base: NodeJS.ProcessEnv = process.env, extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  const normalizedBase = normalizeEnv(base)
  const scrubbed: Record<string, string> = {}
  for (const [key, value] of Object.entries(normalizedBase)) {
    if (scrubbedCodexVariable(key)) continue
    scrubbed[key] = value
  }
  const merged = normalizeEnv(scrubbed, extra)
  if (process.platform === 'win32') {
    for (const key of Object.keys(merged)) if (/^te?mp$/iu.test(key)) delete merged[key]
    merged.TEMP = merged.TMP = codexTemp()
  }
  return merged
}

/**
 * Codex's Windows sandbox lets commands write to the temp folder, and to allow that it goes
 * through every file in it before the first edit of a session: minutes of silence where the
 * shared one has grown for years.
 */
function codexTemp(): string {
  const folder = win32.join(tmpdir(), 'dsh-codex')
  mkdirSync(folder, { recursive: true })
  return folder
}

/** Probe `<executable> --version` (bounded, SIGKILL-protected) with structured diagnostics. */
export function probeCodexVersion(executable: string, env: NodeJS.ProcessEnv = process.env): Promise<ProbeVersionResult> {
  return probeExecutableVersion(executable, ['--version'], {
    timeoutMs: 10_000,
    env: buildCodexEnv(env),
    parse: stdout => parseCodexVersion(stdout),
  })
}

/** Run `<executable> --version` (bounded); the parsed version or undefined. */
export async function readCodexVersion(executable: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const probe = await probeCodexVersion(executable, env)
  return probe.version
}

/** The npm launcher's platform packages and target triples (its
 *  `bin/codex.js` maps the same way). */
const NPM_TARGETS: Readonly<Record<string, { readonly triple: string; readonly pkg: string }>> = {
  'linux-x64': { triple: 'x86_64-unknown-linux-musl', pkg: 'codex-linux-x64' },
  'linux-arm64': { triple: 'aarch64-unknown-linux-musl', pkg: 'codex-linux-arm64' },
  'darwin-x64': { triple: 'x86_64-apple-darwin', pkg: 'codex-darwin-x64' },
  'darwin-arm64': { triple: 'aarch64-apple-darwin', pkg: 'codex-darwin-arm64' },
  'win32-x64': { triple: 'x86_64-pc-windows-msvc', pkg: 'codex-win32-x64' },
  'win32-arm64': { triple: 'aarch64-pc-windows-msvc', pkg: 'codex-win32-arm64' },
}

function vendorBinaryFromPackageRoot(
  root: string,
  target: { readonly triple: string; readonly pkg: string },
  io: { readonly platform: string; readonly exists: (path: string) => boolean },
): string | undefined {
  const paths = io.platform === 'win32' ? win32 : posix
  const binary = io.platform === 'win32' ? 'codex.exe' : 'codex'
  const scope = paths.dirname(root)
  for (const vendor of [
    paths.join(root, 'node_modules', '@openai', target.pkg, 'vendor'),
    paths.join(scope, target.pkg, 'vendor'),
    paths.join(root, 'vendor'),
  ]) {
    for (const subdir of ['bin', 'codex']) {
      const candidate = paths.join(vendor, target.triple, subdir, binary)
      if (io.exists(candidate)) return candidate
    }
  }
  return undefined
}

/**
 * The native binary behind an npm / pnpm / bun / scoop `codex` shim
 * (`codex.cmd`, `codex.ps1`, the extensionless script, or `bin/codex.js`), or
 * undefined. A shim runs `node …/@openai/codex/bin/codex.js`, which locates
 * `vendor/<triple>/bin/codex[.exe]` (older packages use `codex/` instead of
 * `bin/`) of the platform package and spawns it; spawning that binary directly
 * avoids `cmd.exe` re-parsing the `-c key="value"` arguments. Pure over its
 * I/O seams (unit-tested with a fake tree).
 */
export function resolveNpmShim(shim: string, io: {
  readonly platform: string
  readonly arch: string
  readonly exists: (path: string) => boolean
  readonly read: (path: string) => string | undefined
}): string | undefined {
  const target = NPM_TARGETS[`${io.platform}-${io.arch}`]
  if (target === undefined) return undefined
  const paths = io.platform === 'win32' ? win32 : posix
  if (/@openai[\\/]codex[\\/]bin[\\/]codex\.js$/iu.test(shim)) {
    const directRoot = paths.dirname(paths.dirname(shim))
    return vendorBinaryFromPackageRoot(directRoot, target, io)
  }
  const text = io.read(shim)
  if (text === undefined || !/@openai[\\/]codex[\\/]bin[\\/]codex\.js/iu.test(text)) return undefined
  const shimDir = paths.dirname(shim)
  const sep = io.platform === 'win32' ? '\\' : '/'
  const shimDirWithSep = shimDir.endsWith(sep) ? shimDir : shimDir + sep
  const match = /["']([^"'\r\n]*@openai[\\/]codex[\\/]bin[\\/]codex\.js)["']|(\S*@openai[\\/]codex[\\/]bin[\\/]codex\.js)/iu.exec(text)
  const launcher = (match?.[1] ?? match?.[2])
    ?.replace(/%~?dp0%?/giu, () => shimDirWithSep)
    .replace(/\$\{?basedir\}?|\$\{?PSScriptRoot\}?/giu, () => shimDir)
  const roots = [
    ...(launcher === undefined ? [] : [paths.dirname(paths.dirname(paths.resolve(shimDir, launcher)))]),
    paths.join(shimDir, 'node_modules', '@openai', 'codex'),
  ]
  for (const root of roots) {
    const candidate = vendorBinaryFromPackageRoot(root, target, io)
    if (candidate !== undefined) return candidate
  }
  return undefined
}

/** Resolve native codex binary from a Volta shim without reading the `.exe` binary itself. */
function resolveVoltaCodexBinary(shimPath: string): string | undefined {
  const target = NPM_TARGETS[`${process.platform}-${process.arch}`]
  if (target === undefined) return undefined
  const paths = process.platform === 'win32' ? win32 : posix
  const binDir = paths.dirname(shimPath)
  if (paths.basename(binDir).toLowerCase() !== 'bin') return undefined
  const voltaRoot = paths.dirname(binDir)
  const metaPath = paths.join(voltaRoot, 'tools', 'user', 'bins', 'codex.json')
  if (!existsSync(metaPath)) return undefined
  let pkgName: string | undefined
  try {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { package?: unknown }
    if (typeof meta?.package === 'string' && meta.package.trim() !== '') pkgName = meta.package.trim()
  } catch {
    return undefined
  }
  if (pkgName === undefined) return undefined
  const parts = pkgName.split('/')
  const roots = [
    paths.join(voltaRoot, 'tools', 'image', 'packages', ...parts, 'lib', 'node_modules', ...parts),
    paths.join(voltaRoot, 'tools', 'image', 'packages', pkgName, 'lib', 'node_modules', ...parts),
    paths.join(voltaRoot, 'tools', 'image', 'packages', ...parts, 'node_modules', ...parts),
    paths.join(voltaRoot, 'tools', 'image', 'packages', pkgName, 'node_modules', ...parts),
    paths.join(voltaRoot, 'tools', 'image', 'packages', ...parts),
  ]
  for (const root of roots) {
    const found = vendorBinaryFromPackageRoot(root, target, { platform: process.platform, exists: existsSync })
    if (found !== undefined) return found
  }
  return undefined
}

const SHIM_READ_LIMIT = 64 * 1024

/** Read at most the leading 64 KiB of a candidate shim so native binaries are never loaded whole. */
function readShimHead(file: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const buffer = Buffer.allocUnsafe(SHIM_READ_LIMIT)
    const bytesRead = readSync(fd, buffer, 0, SHIM_READ_LIMIT, 0)
    return buffer.toString('utf8', 0, bytesRead)
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
  }
}

/** The binary to spawn for a resolved path: an npm/pnpm/volta shim's native binary
 *  when one is found, else the path itself. Never reads `.exe` binaries. */
export function spawnablePath(path: string): string {
  if (/\.exe$/iu.test(path)) {
    return resolveVoltaCodexBinary(path) ?? path
  }
  if (process.platform !== 'win32' && !/\.(?:cmd|bat|ps1|js)$/iu.test(path)) {
    return resolveVoltaCodexBinary(path) ?? path
  }
  const native = resolveNpmShim(path, {
    platform: process.platform,
    arch: process.arch,
    exists: existsSync,
    read: readShimHead,
  })
  return native ?? path
}

function effectiveCodexEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  if (hasPathKey(env)) return normalizeEnv(env)
  const processPath = getPathValue(process.env)
  return processPath === undefined ? normalizeEnv(env) : normalizeEnv(env, { PATH: processPath })
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim()
  return process.platform === 'win32' ? trimmed.replace(/^"+|"+$/gu, '').trim() : trimmed
}

function isFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

/** Resolve the executable and its version; returns a broken record when a binary
 *  is present on disk (or explicitly configured) yet fails its version probe. */
export async function resolveCodexExecutable(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveCodexExecutableOptions = {},
): Promise<(CodexExecutable & { readonly version: string | undefined }) | undefined> {
  const effective = effectiveCodexEnv(env)

  // 1. Explicit host override takes exclusive precedence.
  const rawOverride = options.executableOverride?.trim()
  if (rawOverride !== undefined && rawOverride !== '') {
    const cleanedOverride = stripQuotes(rawOverride)
    const located = locateExecutable('codex', {
      env: effective,
      executableOverride: cleanedOverride,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      skipGui: false,
    })
    if (located === undefined) {
      return {
        path: cleanedOverride,
        source: 'env',
        installSource: 'override',
        offPath: false,
        version: undefined,
        broken: true,
        missing: true,
        diagnostic: `Configured executable not found: ${cleanedOverride}`,
      }
    }
    const target = spawnablePath(located.executablePath)
    const probe = await probeCodexVersion(target, effective)
    return {
      path: target,
      source: 'env',
      installSource: 'override',
      offPath: false,
      version: probe.version,
      ...(probe.version === undefined ? { broken: true, ...(probe.diagnostic === undefined ? {} : { diagnostic: probe.diagnostic }) } : {}),
    }
  }

  // 2. Explicit CODEX_EXECUTABLE env var (taken as given, fails loudly).
  const rawConfigured = getEnvValue(effective, 'CODEX_EXECUTABLE')
  if (rawConfigured !== undefined && rawConfigured.trim() !== '') {
    const configured = stripQuotes(rawConfigured)
    const target = spawnablePath(configured)
    const exists = isFile(target)
    const probe = await probeCodexVersion(target, effective)
    return {
      path: target,
      source: 'env',
      installSource: 'env',
      offPath: false,
      version: probe.version,
      ...(probe.version === undefined ? {
        broken: true,
        ...(exists ? {} : { missing: true }),
        ...(probe.diagnostic === undefined ? {} : { diagnostic: probe.diagnostic }),
      } : {}),
    }
  }

  // 3. Unified discovery across PATH + all cross-platform fallback user bin dirs.
  const discovered = discoverExecutables('codex', {
    env: effective,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  })
  const seenTargets = new Set<string>()
  let firstBroken: (CodexExecutable & { readonly version: undefined }) | undefined

  for (const located of discovered) {
    const candidate = spawnablePath(located.executablePath)
    if (process.platform === 'win32' && isScriptFile(candidate)) {
      firstBroken ??= {
        path: candidate,
        source: 'path',
        installSource: located.source,
        offPath: located.offPath,
        version: undefined,
        broken: true,
        diagnostic: 'Codex npm shim has no native Windows binary on disk',
      }
      continue
    }
    const targetKey = process.platform === 'win32' ? candidate.toLowerCase() : candidate
    if (seenTargets.has(targetKey)) continue
    seenTargets.add(targetKey)

    // Fast path: read package.json / Volta metadata without spawning a subprocess
    // (avoids Windows Defender cold-start timeout false negatives).
    // On Windows, only trust the fast path when `candidate` is a resolved native
    // executable (not a fallback `.cmd`/`.bat`/`.ps1` wrapper whose optional
    // platform package `codex.exe` is missing, and not an un-unwrapped Volta shim).
    const canUsePackageFastPath = process.platform !== 'win32'
      || (!/\.(?:cmd|bat|ps1)$/iu.test(candidate)
        && (candidate !== located.executablePath || /vendor[\\/][^\\/]+[\\/](?:bin|codex)[\\/]/iu.test(candidate)))
    if (canUsePackageFastPath) {
      const rawPkgVersion = located.packageVersion
        ?? readPackageVersion(located.executablePath)
        ?? readPackageVersion(candidate)
      const pkgVersion = rawPkgVersion === undefined ? undefined : parseCodexVersion(rawPkgVersion)
      if (pkgVersion !== undefined && isFile(candidate)) {
        return {
          path: candidate,
          source: 'path',
          installSource: located.source,
          offPath: located.offPath,
          version: pkgVersion,
        }
      }
    }

    const probe = await probeCodexVersion(candidate, effective)
    if (probe.version !== undefined) {
      return {
        path: candidate,
        source: 'path',
        installSource: located.source,
        offPath: located.offPath,
        version: probe.version,
      }
    }
    firstBroken ??= {
      path: candidate,
      source: 'path',
      installSource: located.source,
      offPath: located.offPath,
      version: undefined,
      broken: true,
      diagnostic: probe.diagnostic ?? 'codex --version failed',
    }
  }

  return firstBroken
}
