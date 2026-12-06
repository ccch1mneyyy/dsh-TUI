/**
 * Agent-preset deprecation and read-side migration.
 *
 * 0.21 marks `liangshen` deprecated while the roster still supplies it: an
 * exact hit keeps running the preset unchanged. 0.22 removes the packaged
 * asset and the managed user copy, at which point the same resolution path
 * falls back to `standard` without rewriting session logs.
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

/**
 * Read-side fallback for presets that no longer exist. Kept after 0.22: it is
 * the single source of truth for the migration table.
 */
export const PRESET_FALLBACKS: Readonly<Record<string, string>> = {
  liangshen: 'standard',
}

/** One deprecated preset's removal metadata. */
export interface PresetDeprecation {
  readonly removeIn: string
  readonly replacement: string
}

/** 0.21-only deprecation metadata; removed together with the notices in 0.22. */
export const DEPRECATED_PRESETS: Readonly<Record<string, PresetDeprecation>> = {
  liangshen: { removeIn: '0.22.0', replacement: 'standard' },
}

/** Deprecated-preset metadata, safe against prototype keys from a user input. */
export function presetDeprecation(id: string | undefined): PresetDeprecation | undefined {
  return id !== undefined && Object.hasOwn(DEPRECATED_PRESETS, id) ? DEPRECATED_PRESETS[id] : undefined
}

/** The one-time migration message for a deprecated preset id. */
export function presetDeprecationMessage(id: string | undefined): string | undefined {
  const deprecation = presetDeprecation(id)
  return deprecation === undefined
    ? undefined
    : t('preset-deprecated-notice', {
      removeIn: deprecation.removeIn,
      replacement: deprecation.replacement,
    })
}

/** Ids waiting to be announced in the TUI, oldest first. */
const pending: string[] = []

/** Deprecated ids already announced (or claimed by an explicit switch). */
const shown = new Set<string>()

/**
 * Which requested/resolved pair names a deprecated preset. `requested` leads:
 * an explicit selection reports what the person asked for. `resolved` is the
 * backstop for a profile that makes a deprecated preset the roster default,
 * where `requested` is undefined.
 */
function deprecatedPresetId(requested: string | undefined, resolved: string | undefined): string | undefined {
  if (presetDeprecation(requested) !== undefined) return requested
  if (presetDeprecation(resolved) !== undefined) return resolved
  return undefined
}

/**
 * Record a deprecated preset hit for the TUI to announce. At most one entry
 * per preset id, and none after it was already announced in this process.
 */
export function queuePresetDeprecationNotice(requested: string | undefined, resolved: string | undefined): void {
  const id = deprecatedPresetId(requested, resolved)
  if (id === undefined || shown.has(id) || pending.includes(id)) return
  pending.push(id)
}

/**
 * Take every queued notice and mark it announced, so a later compose/resume
 * in the same process does not repeat it.
 */
export function takePresetDeprecationNotices(): readonly string[] {
  const notices = pending.splice(0, pending.length)
  for (const id of notices) shown.add(id)
  return notices
}

/**
 * Claim one notice for immediate display (an explicit `/preset <deprecated>`
 * switch). A notice already waiting in the queue is consumed rather than
 * shown twice; undefined means it was announced earlier in this process.
 */
export function noticePresetDeprecationNow(requested: string | undefined, resolved: string | undefined): string | undefined {
  const id = deprecatedPresetId(requested, resolved)
  if (id === undefined) return undefined
  const index = pending.indexOf(id)
  if (index !== -1) pending.splice(index, 1)
  if (shown.has(id)) return undefined
  shown.add(id)
  return id
}
