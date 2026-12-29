/**
 * Agent-preset read-side migration.
 *
 * Removed packaged presets listed in `PRESET_FALLBACKS` fall back to their
 * replacement at resolution time (startup, resume, `/preset`, fork/rewind,
 * background dispatch) without rewriting session logs. This module is the
 * single source of truth for that table and for the process-wide one-time
 * notice that tells the user a removed preset fell back.
 *
 * The notice queue is process-wide on purpose. `composePreset()` runs in the
 * adapter layer where a TUI is not necessarily mounted yet, and stderr is not
 * visible once the TUI owns the terminal; the Chat screen drains the queue on
 * mount and on session/preset changes and surfaces it through `notify`.
 *
 * This module sits at the src root (next to `presetPrefs.ts`) because both the
 * adapter and the Chat screen consume its values; UI layers may only take
 * types from `src/dsh-adapter/` (`verify:boundary`).
 */

import { t } from './i18n.js'

/** Removed preset id → replacement id. The single source of truth for migration. */
export const PRESET_FALLBACKS: Readonly<Record<string, string>> = {
  liangshen: 'standard',
}

/** One removed-preset fallback hit, paired with what the roster actually resolved. */
export interface PresetFallbackHit {
  readonly id: string
  readonly resolved: string
}

/**
 * The one-time message for a removed preset. Passing the concrete `resolved`
 * id reports that fallback; omitting it uses the generic copy for paths that
 * only save the replacement as the future default (a locked session).
 */
export function presetRemovedMessage(id: string | undefined, resolved?: string): string | undefined {
  if (id === undefined || !Object.hasOwn(PRESET_FALLBACKS, id)) return undefined
  if (resolved === id) return undefined
  if (resolved !== undefined) {
    return t('preset-removed-fallback-notice', { id, resolved })
  }
  return t('preset-removed-notice', { id, replacement: PRESET_FALLBACKS[id] })
}

/** Hits waiting to be announced in the TUI, oldest first. */
const pending: PresetFallbackHit[] = []

/** Removed ids already announced (or claimed by an explicit switch). */
const shown = new Set<string>()

/**
 * Which requested/resolved pair names a removed preset that fell back. An
 * exact roster hit (a user copy keeping the same id) is not a fallback.
 */
function fallbackId(requested: string | undefined, resolved: string | undefined): string | undefined {
  if (requested === undefined || resolved === undefined) return undefined
  if (requested === resolved || !Object.hasOwn(PRESET_FALLBACKS, requested)) return undefined
  return requested
}

/**
 * Record a removed-preset fallback for the TUI to announce. At most one entry
 * per preset id, and none after it was already announced in this process.
 */
export function queuePresetFallbackNotice(requested: string | undefined, resolved: string | undefined): void {
  const id = fallbackId(requested, resolved)
  if (id === undefined || shown.has(id) || pending.some(entry => entry.id === id)) return
  pending.push({ id, resolved: resolved! })
}

/**
 * Take every queued notice and mark it announced, so a later compose/resume
 * in the same process does not repeat it.
 */
export function takePresetFallbackNotices(): readonly PresetFallbackHit[] {
  const notices = pending.splice(0, pending.length)
  for (const hit of notices) shown.add(hit.id)
  return notices
}

/**
 * Claim one notice for immediate display (an explicit `/preset <removed>`).
 * A notice already waiting in the queue is consumed rather than shown twice;
 * undefined means the id is not a removed fallback or was announced earlier
 * in this process.
 */
export function noticePresetFallbackNow(
  requested: string | undefined,
  resolved: string | undefined,
): PresetFallbackHit | undefined {
  const id = fallbackId(requested, resolved)
  if (id === undefined) return undefined
  const index = pending.findIndex(entry => entry.id === id)
  if (index !== -1) pending.splice(index, 1)
  if (shown.has(id)) return undefined
  shown.add(id)
  return { id, resolved: resolved! }
}

/** Clear process-wide queue state (for isolated verification scripts). */
export function resetPresetFallbackNotices(): void {
  pending.splice(0, pending.length)
  shown.clear()
}
