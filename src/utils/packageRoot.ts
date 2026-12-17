/**
 * Depth-independent package root resolution for `@deepseek-harness-tui/dsh-tui`.
 *
 * Modules run at different depths depending on the execution layout:
 * - source / `tsx`:          `src/...`
 * - compiled TypeScript:     `lib/types/...`
 * - bundled ESM runtime:     `lib/bundle/...` and `lib/bundle/chunks/...`
 *
 * Walking upward to the enclosing package manifest avoids hardcoded `../`
 * depth ladders that silently break when modules are bundled into shared chunks.
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_NAME = '@deepseek-harness-tui/dsh-tui'
const MAX_ASCENT = 6

/**
 * Locate the enclosing `@deepseek-harness-tui/dsh-tui` package root starting
 * from `fromUrl` (defaults to this module's URL). Returns `undefined` when no
 * matching `package.json` exists within {@link MAX_ASCENT} parent directories.
 */
export function findPackageRoot(fromUrl: string | URL = import.meta.url): string | undefined {
  let current = dirname(fileURLToPath(fromUrl))
  for (let depth = 0; depth <= MAX_ASCENT; depth++) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(current, 'package.json'), 'utf8'))
      if (
        parsed !== null
        && typeof parsed === 'object'
        && !Array.isArray(parsed)
        && (parsed as { name?: unknown }).name === PACKAGE_NAME
      ) {
        return current
      }
    } catch {
      // Missing or unreadable manifest at this level; keep ascending.
    }
    const parent = resolve(current, '..')
    if (parent === current) break
    current = parent
  }
  return undefined
}
