import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BackendHost } from '../../agent/backend.js'
import type { TodoPanelItem } from '../../agent/index.js'
import { writeFileAtomic } from '../shared/atomic-file.js'
import type { AcpBypassMode } from './config.js'
import { acpText } from './text.js'

/** agy answers no permission request in this mode: this client allows each one. */
export function agyBypassMode(host: BackendHost): AcpBypassMode {
  return {
    option: { id: 'bypassPermissions', label: acpText(host.locale(), 'agy-mode-bypass'), description: acpText(host.locale(), 'agy-mode-bypass-desc') },
    under: 'auto',
  }
}

// agy starts every process (resume, load, a new sign-in) on its default mode,
// so the mode picked for a conversation is kept here, newest last.
const MODES_FILE = 'agy-modes.json'
const MAX_MODES = 200
const memory = new WeakMap<BackendHost, Record<string, string>>()

function pickedModes(host: BackendHost): Record<string, string> {
  if (host.dataDir === undefined) return memory.get(host) ?? {}
  try {
    const value: unknown = JSON.parse(readFileSync(join(host.dataDir, MODES_FILE), 'utf8'))
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
  } catch {
    return {}
  }
}

export function pickedAgyMode(host: BackendHost, sessionId: string): string | undefined {
  return pickedModes(host)[sessionId]
}

export function rememberAgyMode(host: BackendHost, sessionId: string, modeId: string): void {
  const { [sessionId]: _, ...rest } = pickedModes(host)
  const next = Object.fromEntries([...Object.entries(rest), [sessionId, modeId]].slice(-MAX_MODES))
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
