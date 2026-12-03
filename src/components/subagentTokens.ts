/**
 * Token readings shared by every subagent display surface.
 *
 * Two different questions, deliberately not conflated:
 * - cumulative — the whole child session across all its runs, from the host
 *   tokenUsage projection (SubagentState.cumulativeTokens);
 * - last request — the last settled request's sample (SubagentState.tokens),
 *   which is all a Claude/Codex child ever reports.
 *
 * Missing data resolves to undefined so callers render a dash and never a
 * fabricated 0: a real request always reports at least one token.
 */

import type { SubagentTokenTotals, SubagentTokenUsage } from '../adapter/ports/channel-view.js'
import { formatTokens } from '../terminal-utils/format.js'

/** The token fields any surface may carry (SubagentState and SubagentRow). */
export interface SubagentTokenSource {
  readonly tokens?: SubagentTokenUsage
  readonly cumulativeTokens?: SubagentTokenTotals
}

/** 最近一次请求的合计：tokens.total，缺省按未缓存输入 + 输出；无数据 → undefined。 */
export function lastRequestTotal(tokens: SubagentTokenUsage | undefined): number | undefined {
  if (tokens === undefined) return undefined
  const total = tokens.total ?? (((tokens.input ?? 0) + (tokens.output ?? 0)) || undefined)
  return total !== undefined && total > 0 ? total : undefined
}

/** 累计合计：优先宿主累计，回退最近一次请求（通用后端只有后者）。 */
export function cumulativeTokenTotal(source: SubagentTokenSource): number | undefined {
  const cumulative = source.cumulativeTokens?.total
  if (cumulative !== undefined && cumulative > 0) return cumulative
  return lastRequestTotal(source.tokens)
}

/** 卡片/面板/Agent View 的紧凑累计（例 10.8m）；undefined = 调用方显示 —。 */
export function formatCumulativeTokens(source: SubagentTokenSource): string | undefined {
  const total = cumulativeTokenTotal(source)
  return total === undefined ? undefined : formatTokens(total)
}

/** 最近一次请求的未缓存输入/输出（详情用精确整数，不压缩）。 */
export function lastRequestTokens(tokens: SubagentTokenUsage | undefined): { input?: number; output?: number; total?: number } | undefined {
  if (tokens === undefined) return undefined
  const total = lastRequestTotal(tokens)
  if (tokens.input === undefined && tokens.output === undefined && total === undefined) return undefined
  return { input: tokens.input, output: tokens.output, total }
}
