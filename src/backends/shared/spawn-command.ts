import { win32 } from 'node:path'

/** Windows runs a `.cmd`/`.bat` shim through `cmd.exe` (Node refuses to spawn one directly). */
export function spawnCommand(file: string, args: readonly string[]): { file: string; args: string[]; verbatim: boolean } {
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
