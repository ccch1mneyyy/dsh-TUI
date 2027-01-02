/**
 * The channel's composition roots, as the structural gates read them:
 * `src/dsh-adapter/channel.ts` (the entry: core + DSH extensions),
 * `channel/projections.ts` (host stores), `channel/core/compose.ts`
 * (the backend-neutral core) and
 * `channel/extensions.ts` (the DSH-specific wiring). A gate that checks
 * "the root composes X / does not retain Y" reads their concatenation.
 */
import { readdirSync, readFileSync } from 'node:fs'

export const COMPOSITION_ROOTS = Object.freeze([
  'dsh-adapter/channel.ts',
  'dsh-adapter/channel/projections.ts',
  'dsh-adapter/channel/core/compose.ts',
  'dsh-adapter/channel/extensions.ts',
])

/** The concatenated source of every composition root. */
export function compositionSource() {
  return COMPOSITION_ROOTS
    .map(path => readFileSync(new URL(`../../src/${path}`, import.meta.url), 'utf8'))
    .join('\n')
}

/**
 * The composition roots plus every module of the channel core
 * (`channel/core/*.ts`), for negative checks ("the composition never
 * mutates raw state", "never resolves command ownership itself"), since
 * composition code also lives in the core modules. Positive "the root
 * composes X" checks read {@link compositionSource}.
 */
export function compositionAndCoreSource() {
  const coreDir = new URL('../../src/dsh-adapter/channel/core/', import.meta.url)
  const core = readdirSync(coreDir)
    .filter(name => name.endsWith('.ts'))
    .sort()
    .map(name => readFileSync(new URL(name, coreDir), 'utf8'))
  return [compositionSource(), ...core].join('\n')
}
