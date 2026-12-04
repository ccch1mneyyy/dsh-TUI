import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { UPSTREAM_HOST_PACKAGE } from './contract.js'

/** Resolve only the package currently registered to the Vite+ dsh dispatcher. */
export function activeVitePlusPackage(root: string): string | undefined {
  try {
    const bin = readVitePlusJson(join(root, 'bins', 'dsh.json'))
    if (bin?.name !== 'dsh' || bin.package !== UPSTREAM_HOST_PACKAGE || (bin.source !== undefined && bin.source !== 'vp')
      || typeof bin.version !== 'string' || bin.version === '') return undefined
    const metadata = readVitePlusJson(join(root, 'packages', '@deepseek-ai', 'dsh.json'))
    if (metadata?.name !== UPSTREAM_HOST_PACKAGE || metadata.version !== bin.version
      || !Array.isArray(metadata.bins) || !metadata.bins.includes('dsh')) return undefined
    // Official metadata defaults to an empty legacy installId; newer records
    // use a v4 UUID (nested), with #UUID retained for older flat installations.
    const id = metadata.installId === undefined ? '' : metadata.installId
    if (typeof id !== 'string' || (id !== '' && !/^#?[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu.test(id))) return undefined
    const prefix = id.startsWith('#')
      ? join(root, 'packages', '@deepseek-ai', 'dsh' + id)
      : join(root, 'packages', '@deepseek-ai', 'dsh', id)
    const unix = join(prefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh')
    // Match Vite+'s order: an existing Unix layout wins over Windows layout.
    const dir = realpathSync(existsSync(unix) ? unix : join(prefix, 'node_modules', '@deepseek-ai', 'dsh'))
    if (!insideVitePlus(realpathSync(root), dir)) return undefined
    const manifest = readVitePlusJson(join(dir, 'package.json'))
    if (manifest?.name !== UPSTREAM_HOST_PACKAGE || manifest.version !== bin.version) return undefined
    const bins = manifest.bin
    const script = typeof bins === 'string' ? bins
      : bins !== null && typeof bins === 'object' ? (bins as Record<string, unknown>).dsh : undefined
    if (typeof script !== 'string' || isAbsolute(script)) return undefined
    const executable = realpathSync(join(dir, script))
    if (!insideVitePlus(dir, executable) || !statSync(executable).isFile()) return undefined
    return dir
  } catch {
    // Partial and stale registrations do not establish ownership.
    return undefined
  }
}

function insideVitePlus(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

function readVitePlusJson(path: string): Record<string, unknown> | undefined {
  try {
    const stat = statSync(path)
    if (!stat.isFile() || stat.size > 64 * 1024) return undefined
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

/** A running/explicit package may belong to a different installation than PATH. */
export function isActiveVitePlusPackage(dir: string): boolean {
  for (let root = dirname(dir); dirname(root) !== root; root = dirname(root)) {
    if (!existsSync(join(root, 'bins', 'dsh.json')) || activeVitePlusPackage(root) !== dir) continue
    for (const name of ['vp', 'vp.exe']) {
      for (const file of [join(root, 'current', 'bin', name), join(root, 'bin', name)]) {
        try {
          if (statSync(file).isFile()) return true
        } catch { /* This installation need not provide both dispatcher locations. */ }
      }
    }
  }
  return false
}
