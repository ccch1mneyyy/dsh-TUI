import type { TodoPanelItem } from '../../agent/index.js'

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
