import { readFileSync, statSync } from 'node:fs'
import { win32 } from 'node:path'

const MAX_SHIM_BYTES = 8192
const NPM_SHIM_ENTRY = /(?:^|[&\s])(?:"%_prog%"|"%(?:~dp0|dp0%)\\?node\.exe"|node)\s+"(%(?:~dp0|dp0%)\\?[^"\r\n]+\.(?:[cm]?js))"\s+%\*\s*$/imu
const SHIM_SET_VAR = /^\s*@?SET\s+"?([A-Za-z_][A-Za-z0-9_]*)=/gimu
const STANDARD_NPM_SHIM_VARS = new Set(['dp0', '_prog', 'pathext'])
const NODE_EXECUTABLE_NAME = /^node(?:\.exe)?$/iu

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

/**
 * On Windows, resolve the Node executable that a standard npm `.cmd` shim
 * would invoke: prefer a sibling `%dp0%\node.exe` when present (matching npm's
 * own shim logic), otherwise accept `process.execPath` only when it is itself
 * Node (so non-Node embedders fall back safely to `cmd.exe`).
 */
export function resolveNpmShimNode(cmdPath: string, execPath = process.execPath): string | undefined {
  if (process.platform !== 'win32') return undefined
  try {
    const siblingNode = win32.join(win32.dirname(win32.normalize(cmdPath)), 'node.exe')
    if (statSync(siblingNode).isFile()) return siblingNode
  } catch {
    // No sibling node.exe; fall through to execPath check.
  }
  return NODE_EXECUTABLE_NAME.test(win32.basename(execPath)) ? execPath : undefined
}

/**
 * On Windows, resolve a standard npm `.cmd` shim directly to its underlying JS
 * entry script so callers can spawn Node directly and bypass `cmd.exe`
 * argument mangling and stdin EOF issues. Returns `undefined` for non-Windows,
 * non-`.cmd` paths, custom shims that set extra env vars (such as `NODE_PATH`),
 * or missing targets so `spawnCommand` falls back cleanly.
 */
export function resolveNpmShimEntry(cmdPath: string): string | undefined {
  if (process.platform !== 'win32' || !/\.cmd$/iu.test(cmdPath)) return undefined
  try {
    const stat = statSync(cmdPath)
    if (!stat.isFile() || stat.size > MAX_SHIM_BYTES) return undefined
    const source = readFileSync(cmdPath, 'utf8')
    for (const match of source.matchAll(SHIM_SET_VAR)) {
      if (!STANDARD_NPM_SHIM_VARS.has(match[1]!.toLowerCase())) return undefined
    }
    const matched = NPM_SHIM_ENTRY.exec(source)
    if (matched === null) return undefined
    const rawTarget = matched[1]!
    const rel = rawTarget.replace(/^%(?:~dp0|dp0%)[\\/]?/iu, '')
    if (rel === '' || rel.includes('%')) return undefined
    const entry = win32.resolve(win32.dirname(win32.normalize(cmdPath)), rel)
    return statSync(entry).isFile() ? entry : undefined
  } catch {
    return undefined
  }
}

/**
 * Windows runs `.cmd`/`.bat` shims through `cmd.exe` (Node refuses to spawn
 * them directly) — except standard npm `.cmd` shims whose JS entry resolves
 * directly to Node — and `.ps1` shims either via a same-directory
 * `.cmd`/`.bat`/`.exe` sibling or
 * `powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File`.
 */
export function spawnCommand(file: string, args: readonly string[]): { file: string; args: string[]; verbatim: boolean } {
  if (process.platform === 'win32' && /\.ps1$/iu.test(file)) {
    const stem = file.slice(0, -4)
    for (const ext of ['.cmd', '.bat'] as const) {
      const sibling = `${stem}${ext}`
      if (isExistingFile(sibling)) return spawnCommand(sibling, args)
    }
    const exeSibling = `${stem}.exe`
    if (isExistingFile(exeSibling)) return { file: exeSibling, args: [...args], verbatim: false }
    return {
      file: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', win32.normalize(file), ...args],
      verbatim: false,
    }
  }
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(file)) {
    const entry = resolveNpmShimEntry(file)
    const nodeExec = entry === undefined ? undefined : resolveNpmShimNode(file)
    if (entry !== undefined && nodeExec !== undefined) {
      return { file: nodeExec, args: [entry, ...args], verbatim: false }
    }
    // cross-spawn@7's escaping (MIT, André Cruz and contributors): backslashes and quotes for the
    // agent's own argv parsing, then carets for cmd.exe, twice for an npm `.bin` shim that re-parses `%*`.
    const meta = /([()\][%!^"`<>&|;, *?])/g
    const shim = win32.normalize(file)
    const twice = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/iu.test(shim)
    const quote = (value: string): string => {
      const quoted = `"${value.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"').replace(/(?=(\\+?)?)\1$/, '$1$1')}"`.replace(meta, '^$1')
      return twice ? quoted.replace(meta, '^$1') : quoted
    }
    const line = [shim.replace(meta, '^$1'), ...args.map(quote)].join(' ')
    return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true }
  }
  return { file, args: [...args], verbatim: false }
}
