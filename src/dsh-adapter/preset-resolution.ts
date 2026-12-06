/**
 * Agent-preset resolution across upstream prerelease lines.
 *
 * Legacy rc.2 exports `resolveSessionPreset` and ships `code`; the 0.1.2 line
 * replaces the helper with a projection definition and renames that preset to `ptc`.
 * Keeping both compatibility decisions here prevents composition and channel
 * code from acquiring prerelease-specific branches. The deprecated-preset
 * read-side fallback (`PRESET_FALLBACKS`) lives here for the same reason: one
 * exact-first lookup serves startup, resume and `/preset` alike.
 */

import type { Context } from '@deepseek-ai/cordis'
import { PRESET_FALLBACKS } from '../preset-deprecation.js'

/** One roster entry, as returned by `agentPresets.list()`/`resolve()`. */
export interface AgentPresetInfo {
  readonly id: string
  readonly trust: 'system' | 'user'
  readonly name?: string
  readonly description?: string
  /** Present when the preset cannot compose a session (human-readable). */
  readonly broken?: string
}

/** The `ctx.agentPresets` service surface dsh-tui consumes. */
export interface AgentPresetsLike {
  readonly defaultId: string
  list(): Promise<readonly AgentPresetInfo[]>
  resolve(id?: string): Promise<AgentPresetInfo>
  mount(agentCtx: Context, id?: string): Promise<AgentPresetInfo>
  recompose(agentCtx: Context, id: string): Promise<AgentPresetInfo>
  /** Read one service from the agent's own scope chain (preset realms). */
  serviceFor?(agent: { ctx: Context }, key: string): unknown
}

/** The mounted preset roster, or undefined in a rosterless composition. */
export function rosterOf(ctx: Context): AgentPresetsLike | undefined {
  return ctx.get('agentPresets') as AgentPresetsLike | undefined
}

/** Resolve the durable preset projection: newest selection wins over header. */
export function resolveRecordedPreset(session: {
  header: { agentPreset?: string }
  events: readonly { type: string; data: unknown }[]
}): string | undefined {
  for (let index = session.events.length - 1; index >= 0; index -= 1) {
    const event = session.events[index]
    if (event?.type !== 'agent-preset/selected') continue
    if (event.data === null || typeof event.data !== 'object') continue
    const selected = (event.data as { agentPreset?: unknown }).agentPreset
    if (typeof selected === 'string') return selected
  }
  return session.header.agentPreset
}

/**
 * Resolve an exact roster id first, then bridge the official rename in either
 * direction and the deprecated-preset migration table. A successful list is
 * required before aliasing so roster I/O or a broken exact preset can never
 * be mistaken for an unknown id. Exact hits always win: 0.21 keeps running
 * `liangshen` while the roster still supplies it, and only a roster without
 * it falls back to `standard` (0.22, or an older/hand-built roster).
 */
export async function resolveCompatiblePreset(
  presets: AgentPresetsLike,
  requested?: string,
): Promise<AgentPresetInfo> {
  const fallback = fallbackPresetId(requested)
  if (fallback === undefined) return presets.resolve(requested)

  const roster = await presets.list()
  if (roster.some(preset => preset.id === requested)) return presets.resolve(requested)
  if (roster.some(preset => preset.id === fallback)) return presets.resolve(fallback)
  return presets.resolve(requested)
}

/** The compatible id to try when `requested` itself is missing from the roster. */
function fallbackPresetId(requested?: string): string | undefined {
  if (requested === undefined) return undefined
  if (requested === 'code') return 'ptc'
  if (requested === 'ptc') return 'code'
  return Object.hasOwn(PRESET_FALLBACKS, requested) ? PRESET_FALLBACKS[requested] : undefined
}

/**
 * The i18n dictionary id a roster preset's localized display text resolves
 * under. The 0.1.2 line renamed the official PTC preset `code` → `ptc`, but
 * the dictionary keys still use the legacy `code` id (`preset-name-code` /
 * `preset-desc-code`), so the `/preset` picker's display lookup must bridge
 * the roster id back. User-authored ids pass through untouched.
 */
export function presetDisplayId(id: string): string {
  return id === 'ptc' ? 'code' : id
}
