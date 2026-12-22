import type { Context } from '@deepseek-ai/cordis'
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse } from 'yaml'
import { packagedPresetRoot } from './packaged-presets.js'
import { PRESET_PATCH_MODULE } from '../preset-patch.js'

/** Upstream presets copied into the roster by id; liangshen ships in this package. */
const UPSTREAM_PRESET_IDS: readonly string[] = ['standard', 'ptc', 'minimal', 'cordis']
const BUNDLED_PRESET_IDS: ReadonlySet<string> = new Set([...UPSTREAM_PRESET_IDS, 'liangshen'])
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

interface DeclarativePresets {
  readonly defaultId?: string
  register(definition: PresetDefinition): Promise<() => Promise<void>>
}

export interface RegisterBundledPresetsOptions {
  /** Bundled preset id to register and await first before returning. */
  readonly priorityId?: string
  /** Register the remaining bundled presets in parallel in the background. */
  readonly deferRest?: boolean
}

interface PendingBundledState {
  readonly registered: Set<string>
  readonly ready: Promise<void>
}

const pendingBundledByRegistry = new WeakMap<object, PendingBundledState>()

function unwrapService(service: unknown): object | undefined {
  if (service === null || (typeof service !== 'object' && typeof service !== 'function')) return undefined
  const original = (service as Record<PropertyKey, unknown>)[CORDIS_ORIGINAL]
  return original !== null && (typeof original === 'object' || typeof original === 'function')
    ? (original as object)
    : (service as object)
}

function canonicalBundledId(id: string | undefined): string | undefined {
  if (id === undefined) return undefined
  if (id === 'code') return 'ptc'
  return BUNDLED_PRESET_IDS.has(id) ? id : undefined
}

/**
 * Wait for background bundled preset registration on `ctx`'s roster when
 * `targetId` was not already eagerly mounted as the startup priority preset.
 */
export async function awaitBundledPresetsReady(ctx: Context, targetId?: string): Promise<void> {
  const key = unwrapService(ctx.get('agentPresets'))
  if (key === undefined) return
  const pending = pendingBundledByRegistry.get(key)
  if (pending === undefined) return
  const canonical = canonicalBundledId(targetId)
  if (canonical !== undefined && pending.registered.has(canonical)) return
  await pending.ready
}

interface PresetLoader {
  entries(): Iterable<{ disabled: boolean; options: { name?: string; config?: unknown } }>
}

function declarativePresets(ctx: Context): DeclarativePresets | undefined {
  const service: unknown = ctx.get('agentPresets')
  return service !== null && typeof service === 'object'
    && 'register' in service && typeof service.register === 'function'
    ? service as DeclarativePresets
    : undefined
}

/** Preserve the Loader's expressions; only the owning plugin may evaluate them. */
function readPresetPatch(path: string): PresetDefinition {
  const patches: unknown = parse(readFileSync(path, 'utf8'), {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => ({ __jsExpr: value }) }],
  })
  if (Array.isArray(patches) && patches.length === 1) {
    const row = patches[0]?.insert?.[0]
    if (row?.name === '@deepseek-ai/dsh-agent-preset'
      && typeof row.config?.id === 'string' && Array.isArray(row.config.plugins)) {
      return row.config as PresetDefinition
    }
  }
  throw new Error(`dsh-tui: invalid upstream preset declaration: ${path}`)
}

type RowConfigs = ReadonlyMap<string, unknown>

/** Preset id → row id → replacement config, from preset-patch rows (src/preset-patch.ts). */
function presetPatches(ctx: Context, loader: PresetLoader | undefined): Map<string, Map<string, unknown>> {
  const patches = new Map<string, Map<string, unknown>>()
  for (const entry of loader?.entries() ?? []) {
    if (entry.options.name !== PRESET_PATCH_MODULE || entry.disabled) continue
    const config = entry.options.config as { preset?: unknown; config?: unknown } | undefined
    const rows = config?.config
    if (typeof config?.preset !== 'string' || rows === null || typeof rows !== 'object' || Array.isArray(rows)) {
      ctx.logger.warn('dsh-tui: ignoring a preset-patch row without `preset` and a `config` map')
      continue
    }
    const target = patches.get(config.preset) ?? new Map<string, unknown>()
    for (const [id, value] of Object.entries(rows)) target.set(id, value)
    patches.set(config.preset, target)
  }
  return patches
}

/** Copy an entry list with the named rows' `config` replaced, nested groups included. */
function withRowConfigs<T>(rows: readonly T[], configs: RowConfigs, matched: Set<string>): T[] {
  return rows.map((row) => {
    const entry = row as { id?: unknown; group?: unknown; config?: unknown }
    if (typeof entry.id === 'string' && configs.has(entry.id)) {
      matched.add(entry.id)
      return { ...row, config: configs.get(entry.id) }
    }
    if (entry.group === true && Array.isArray(entry.config)) return { ...row, config: withRowConfigs(entry.config, configs, matched) }
    return row
  })
}

function patchDefinition(ctx: Context, definition: PresetDefinition, configs: RowConfigs | undefined): PresetDefinition {
  if (configs === undefined) return definition
  const matched = new Set<string>()
  const plugins = withRowConfigs(definition.plugins, configs, matched)
  for (const id of configs.keys()) {
    if (!matched.has(id)) ctx.logger.warn(`dsh-tui: preset-patch row "${id}" not found in preset "${definition.id}"`)
  }
  return { ...definition, plugins }
}

/**
 * 0.1.7 removed directory discovery. Consume the official bundle definitions
 * through its registry, without copying or reimplementing their tool sets.
 * Web/profile declarations own their seats even while still activating.
 * Returns false on the legacy directory-backed roster or while absent. An
 * absent service is watched through Cordis so a late registry is not missed.
 *
 * When `options.deferRest` is true, only `options.priorityId` (or the roster
 * default) is awaited synchronously so startup can open its session right away;
 * the remaining bundled presets register in parallel in the background and
 * share a Cordis teardown effect plus a barrier (`awaitBundledPresetsReady`).
 */
export async function registerBundledPresets(ctx: Context, options?: RegisterBundledPresetsOptions): Promise<boolean> {
  if (ctx.get('agentPresets') === undefined) {
    ctx.inject(['agentPresets'], async (ready) => {
      await registerBundledPresets(ready, options)
    })
    return false
  }
  const registry = declarativePresets(ctx)
  if (registry === undefined) return false
  const declared = new Set<string>()
  const loader = ctx.get('loader') as PresetLoader | undefined
  for (const entry of loader?.entries() ?? []) {
    if (entry.disabled || entry.options.name !== '@deepseek-ai/dsh-agent-preset') continue
    const config: unknown = entry.options.config
    if (config !== null && typeof config === 'object' && 'id' in config && typeof config.id === 'string') {
      declared.add(config.id)
    }
  }
  const patches = presetPatches(ctx, loader)
  const require = createRequire(ctx.baseUrl ?? import.meta.url)

  const registerOne = async (id: string): Promise<() => Promise<void>> => {
    if (id === 'liangshen') {
      const root = join(packagedPresetRoot(), 'liangshen')
      const metadata: Pick<PresetDefinition, 'name' | 'description' | 'order'> = parse(readFileSync(join(root, 'preset.yml'), 'utf8'))
      return await declarativePresets(ctx)!.register({
        id: 'liangshen',
        name: metadata.name,
        description: metadata.description,
        order: metadata.order,
        plugins: [{
          id: 'liangshen-plugins',
          name: '@deepseek-ai/cordis-plugin-include',
          config: {
            path: pathToFileURL(join(root, 'agent.cordis.yml')).href,
            patches: [...patches.get('liangshen') ?? []].map(([rowId, config]) => ({ id: rowId, config })),
          },
        }],
      })
    }
    const path = require.resolve(`@deepseek-ai/dsh-web-app/presets/${id}.patch.yml`)
    const owner = ctx.extend({ baseUrl: pathToFileURL(path).href })
    return await declarativePresets(owner)!.register(patchDefinition(ctx, readPresetPatch(path), patches.get(id)))
  }

  const allIds = [...UPSTREAM_PRESET_IDS, 'liangshen'].filter(id => !declared.has(id))

  if (options?.deferRest !== true) {
    for (const id of allIds) {
      const dispose = await registerOne(id)
      ctx.effect(() => dispose)
    }
  } else {
    const requestedPriority = canonicalBundledId(options.priorityId ?? registry.defaultId ?? 'standard')
    const priorityId = requestedPriority !== undefined && allIds.includes(requestedPriority) ? requestedPriority : undefined
    const restIds = priorityId === undefined ? allIds : allIds.filter(id => id !== priorityId)
    const registered = new Set<string>(declared)

    if (priorityId !== undefined) {
      const dispose = await registerOne(priorityId)
      ctx.effect(() => dispose)
      registered.add(priorityId)
    }

    if (restIds.length > 0) {
      let disposed = false
      const backgroundDisposers: Array<() => Promise<void>> = []
      const registryKey = unwrapService(ctx.get('agentPresets'))
      const ready = Promise.all(restIds.map(async id => {
        if (disposed) return
        try {
          const dispose = await registerOne(id)
          if (disposed) {
            await dispose().catch(() => undefined)
            return
          }
          backgroundDisposers.push(dispose)
          registered.add(id)
        } catch (error) {
          ctx.logger.warn(`dsh-tui: background registration of bundled preset "${id}" failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      })).then(() => {
        if (registryKey !== undefined && pendingBundledByRegistry.get(registryKey) === state) {
          pendingBundledByRegistry.delete(registryKey)
        }
      })
      const state: PendingBundledState = { registered, ready }
      if (registryKey !== undefined) pendingBundledByRegistry.set(registryKey, state)
      ctx.effect(() => async () => {
        disposed = true
        if (registryKey !== undefined && pendingBundledByRegistry.get(registryKey) === state) {
          pendingBundledByRegistry.delete(registryKey)
        }
        await ready
        const toDispose = backgroundDisposers.splice(0)
        for (const dispose of toDispose) await dispose()
      })
    }
  }

  // A typo in `preset` would otherwise be a silent no-op (row ids warn inside
  // patchDefinition). Profile-declared presets are the profile's own seats.
  for (const preset of patches.keys()) {
    if (preset === 'liangshen' || UPSTREAM_PRESET_IDS.includes(preset) || declared.has(preset)) continue
    ctx.logger.warn(`dsh-tui: preset-patch row names a preset dsh-tui does not register: "${preset}"`)
  }
  return true
}
