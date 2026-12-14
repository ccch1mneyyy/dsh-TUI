import type { CostReport, UsageDelta } from '../../agent/events.js'

const record = (value: unknown): Record<string, unknown> | undefined => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined

export const tokenCount = (value: unknown): number | undefined => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

/** ACP usage_update reports a cumulative session amount, never a delta. */
export function acpCost(value: unknown): CostReport | undefined {
  const cost = record(value)
  if (typeof cost?.amount !== 'number' || !Number.isFinite(cost.amount) || typeof cost.currency !== 'string') return undefined
  return { amount: cost.amount, currency: cost.currency, source: 'backend' }
}

/** Preserve the existing optional prompt-usage extension without guessing counts. */
export function acpPromptUsage(value: unknown): UsageDelta | undefined {
  const raw = record(value)
  if (raw === undefined) return undefined
  const usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } = {}
  const keys = [['inputTokens', 'input'], ['outputTokens', 'output'], ['cachedReadTokens', 'cacheRead'], ['cachedWriteTokens', 'cacheWrite']] as const
  for (const [wire, field] of keys) {
    const count = tokenCount(raw[wire])
    if (count !== undefined) usage[field] = count
  }
  return Object.keys(usage).length === 0 ? undefined : usage
}
