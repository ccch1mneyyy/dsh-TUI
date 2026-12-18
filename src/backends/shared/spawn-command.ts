import { existsSync, statSync } from 'node:fs'
import { win32 } from 'node:path'

function isExistingFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

/**
 * Windows runs `.cmd`/`.bat` shims through `cmd.exe` (Node refuses to spawn
 * them directly) and `.ps1` shims either via a same-directory `.cmd`/`.bat`/`.exe`
 * sibling or `powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File`.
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
