/** Launcher markers only; ACP agents own their transcripts and configuration. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BackendHost, BackendSessionPrefs } from '../../agent/backend.js'
import { writeFileAtomic } from '../shared/atomic-file.js'

interface Prefs {
  readonly lastSession?: string
  readonly lastUsed?: Readonly<Record<string, number>>
}

export function acpSessionPrefs(host: BackendHost): BackendSessionPrefs {
  let memory: Prefs = {}
  const read = (): Prefs => {
    if (host.dataDir === undefined) return memory
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(host.dataDir, 'prefs.json'), 'utf8'))
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      const value = parsed as Record<string, unknown>
      const lastUsed = value.lastUsed
      return {
        ...(typeof value.lastSession === 'string' && value.lastSession !== '' ? { lastSession: value.lastSession } : {}),
        ...(lastUsed !== null && typeof lastUsed === 'object' && !Array.isArray(lastUsed)
          ? { lastUsed: Object.fromEntries(Object.entries(lastUsed).filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]))) }
          : {}),
      }
    } catch {
      return {}
    }
  }
  const save = (next: Prefs): void => {
    if (host.dataDir === undefined) {
      memory = next
      return
    }
    try {
      writeFileAtomic(host.dataDir, 'prefs.json', `${JSON.stringify(next, null, 2)}\n`)
    } catch (error) {
      host.debug(`acp: prefs write failed (${error instanceof Error ? error.message : String(error)})`)
    }
  }
  return {
    lastSession: () => read().lastSession,
    setLastSession: sessionId => { save({ ...read(), lastSession: sessionId }) },
    touch(sessionId) {
      const current = read()
      const entries: [string, number][] = [[sessionId, Date.now()], ...Object.entries(current.lastUsed ?? {}).filter(([id]) => id !== sessionId)]
      const lastUsed = Object.fromEntries(entries.sort((a, b) => b[1] - a[1]).slice(0, 200))
      save({ ...current, lastUsed })
    },
    forget(sessionId) {
      const current = read()
      const lastUsed = { ...current.lastUsed }
      delete lastUsed[sessionId]
      save({ ...(current.lastSession === sessionId ? {} : { lastSession: current.lastSession }), lastUsed })
    },
  }
}
