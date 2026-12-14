import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BackendHost } from '../../agent/backend.js'
import type { TodoPanelItem } from '../../agent/index.js'
import { writeFileAtomic } from '../shared/atomic-file.js'
import type { AcpBypassMode, AcpPickedSettings } from './config.js'
import { acpText } from './text.js'

/** agy answers no permission request in this mode: this client allows each one. */
export function agyBypassMode(host: BackendHost): AcpBypassMode {
  return {
    option: { id: 'bypassPermissions', label: acpText(host.locale(), 'agy-mode-bypass'), description: acpText(host.locale(), 'agy-mode-bypass-desc') },
    under: 'auto',
  }
}

// Keep explicit choices for a conversation across process changes, newest last.
const MODES_FILE = 'agy-modes.json'
const MAX_MODES = 200
const memory = new WeakMap<BackendHost, Record<string, AcpPickedSettings>>()

function pickedSettings(host: BackendHost): Record<string, AcpPickedSettings> {
  if (host.dataDir === undefined) return memory.get(host) ?? {}
  try {
    const value: unknown = JSON.parse(readFileSync(join(host.dataDir, MODES_FILE), 'utf8'))
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value).flatMap(([id, raw]) => {
      if (typeof raw === 'string') return [[id, { mode: raw }]]
      const fields = record(raw)
      if (fields === undefined) return []
      const picked: AcpPickedSettings = {
        ...(typeof fields.mode === 'string' ? { mode: fields.mode } : {}),
        ...(typeof fields.model === 'string' ? { model: fields.model } : {}),
        ...(typeof fields.effort === 'string' ? { effort: fields.effort } : {}),
      }
      return Object.keys(picked).length === 0 ? [] : [[id, picked]]
    }))
  } catch {
    return {}
  }
}

export function pickedAgySettings(host: BackendHost, sessionId: string): AcpPickedSettings | undefined {
  return pickedSettings(host)[sessionId]
}

export function rememberAgySettings(host: BackendHost, sessionId: string, settings: AcpPickedSettings): void {
  const { [sessionId]: previous, ...rest } = pickedSettings(host)
  const next = Object.fromEntries([...Object.entries(rest), [sessionId, { ...previous, ...settings }]].slice(-MAX_MODES))
  if (host.dataDir === undefined) memory.set(host, next)
  else writeFileAtomic(host.dataDir, MODES_FILE, `${JSON.stringify(next, null, 2)}\n`)
}

const record = (value: unknown): Record<string, unknown> | undefined => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined

/** update_steps replaces the whole list; an incomplete payload leaves it alone. */
export function agyTodoItems(input: unknown): readonly TodoPanelItem[] | undefined {
  const steps = record(input)?.steps
  if (!Array.isArray(steps)) return undefined
  const items: TodoPanelItem[] = []
  for (const value of steps) {
    const step = record(value)
    const status = step?.status
    if (typeof step?.title !== 'string' || (status !== 'pending' && status !== 'in_progress' && status !== 'completed')) return undefined
    items.push({ content: step.title, status })
  }
  return items
}
