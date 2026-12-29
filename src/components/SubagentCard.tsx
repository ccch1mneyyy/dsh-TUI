import React, { useState } from 'react'
import { Box, Text, useTerminalSize, useAnimationFrame } from '../ui.js'
import type { SubagentState } from '../dsh-adapter/subagents.js'
import { t } from '../i18n.js'
import { jobOutputRows } from './Chat/JobCard.js'
import { isMinimalUiMode } from '../minimalUiMode.js'
import type { ClickEvent } from '../ink/events/click-event.js'
import { stringWidth } from '../ink/stringWidth.js'
import { truncateWidth } from '../trajectory/format.js'
import type { TeamMemberStatus } from './teamRoster.js'
import { formatCumulativeTokens } from './subagentTokens.js'

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60}s`
}

/** Cells the panel metadata row loses before its text: the dashboard's
 *  one-cell inset on each side, the card's `paddingLeft` and the row's own
 *  three-cell indent. */
const PANEL_META_INSET = 6

export interface SubagentCardProps {
  subagent: SubagentState
  focused?: boolean
  onClick?(event: ClickEvent): void
  variant?: 'default' | 'panel'
  /** Agent Teams: the row is this teammate — its name replaces the
   *  description and its member state replaces the run status. */
  teamMember?: { readonly name: string; readonly status: TeamMemberStatus }
  /** Historical cumulative backfill (`subagentControl.requestTokens`):
   *  absent = the binding serves no persistence; the card keeps its `—`. */
  onRequestTokens?(agentId: string): void
  /** False while an enabled panel is mounted but hidden: the card must not
   *  trigger on-demand historical reads before the user opens the view. */
  visible?: boolean
}

/** Status glyph and color of a team member (`·`-style in minimal UI). */
export function teamStatusGlyph(status: TeamMemberStatus, minimalUi: boolean): { readonly glyph: string; readonly color?: 'warning' | 'subtle' | 'error' | 'accent' } {
  switch (status) {
    case 'running': return minimalUi ? { glyph: '·' } : { glyph: '🟡', color: 'warning' }
    case 'idle': return minimalUi ? { glyph: '○' } : { glyph: '🔵', color: 'accent' }
    case 'active': return minimalUi ? { glyph: '◇' } : { glyph: '🟣', color: 'accent' }
    case 'provisioning': return minimalUi ? { glyph: '…' } : { glyph: '⚪', color: 'subtle' }
    case 'failed': return minimalUi ? { glyph: '×' } : { glyph: '🔴', color: 'error' }
  }
}

export function SubagentCard({ subagent, focused, onClick, variant = 'default', teamMember, onRequestTokens, visible = true }: SubagentCardProps): React.ReactNode {
  const panelMode = variant === 'panel'
  const running = teamMember !== undefined
    ? teamMember.status === 'running'
    : subagent.status === 'running' || subagent.status === 'starting'
  const [clockRef] = useAnimationFrame(running ? 1000 : null)
  // Unknown rows have no completion time, so they do not get a fabricated duration.
  const elapsed = running
    ? Date.now() - subagent.startedAt
    : subagent.completedAt !== undefined ? subagent.completedAt - subagent.startedAt : undefined
  // Prefer backend-reported totals; fall back to the locally observed records.
  const toolsCount = subagent.reportedToolUses ?? subagent.toolCalls.length
  const shownDuration = subagent.reportedDurationMs ?? elapsed
  // 累计来自宿主 tokenUsage 投影；宿主计量缺失显示 —，只有通用后端回退 last。
  const tokenReading = formatCumulativeTokens(subagent)
  // A restored row may carry totals the live feed never replayed — workflow
  // and team children fold back completed/failed/cancelled, not `unknown`.
  // Ask once per agent while the reading is missing: the projection dedupes
  // by agent+scope and a miss is final, so a card never spins on its reading.
  const tokenRequestedFor = React.useRef<string | undefined>(undefined)
  React.useEffect(() => {
    if (!visible || onRequestTokens === undefined) return
    if (subagent.cumulativeTokens !== undefined) return
    if (tokenRequestedFor.current === subagent.agentId) return
    tokenRequestedFor.current = subagent.agentId
    onRequestTokens(subagent.agentId)
  }, [visible, subagent.agentId, subagent.cumulativeTokens, onRequestTokens])
  // Mouse affordance: clickable cards tint on hover; the keyboard-focused
  // card keeps its brand-color header (no double highlight).
  const [hovered, setHovered] = useState(false)
  const liveLine = running ? subagent.output[subagent.output.length - 1] : undefined
  const minimalUi = isMinimalUiMode()
  const teamGlyph = teamMember === undefined ? undefined : teamStatusGlyph(teamMember.status, minimalUi)
  const glyph = teamGlyph !== undefined ? teamGlyph.glyph
    : running ? (minimalUi ? '·' : '🟡')
    : subagent.status === 'unknown' ? (minimalUi ? '·' : '⚪')
    : subagent.status === 'failed' || subagent.status === 'cancelled' ? (minimalUi ? '×' : '🔴')
    : (minimalUi ? '✓' : '🟢')
  const glyphColor = teamGlyph !== undefined ? teamGlyph.color
    : minimalUi ? undefined
    : running ? 'warning' as const
    : subagent.status === 'unknown' ? 'subtle' as const
    : subagent.status === 'failed' || subagent.status === 'cancelled' ? 'error' as const
    : 'success' as const
  const hoverTint = onClick !== undefined && hovered && !focused
  // Keep the description on one row; narrower panels progressively drop metadata.
  const { columns } = useTerminalSize()
  const previewRows = panelMode && running
    ? jobOutputRows(subagent.output.map(text => ({ text })), Math.max(1, columns - 5), 2)
    : []
  const metaParts: string[] = []
  if (columns >= 56) metaParts.push(subagent.model ?? subagent.provider ?? 'default')
  if (shownDuration !== undefined) metaParts.push(formatDuration(shownDuration))
  if (columns >= 44) metaParts.push(`${tokenReading ?? '—'} tok`)
  if (columns >= 34 && (!panelMode || toolsCount > 0)) metaParts.push(`${toolsCount} tools`)
  const meta = metaParts.join(' · ')
  // Panel rows hide the meta line above, so the reading rides this line
  // instead. A split sidebar is narrower than the chat column (a 120-column
  // terminal leaves it ~38 columns at the default ratio), so the reading does
  // not inherit the transcript's 44-column gate. A real reading is kept while
  // the model shortens or drops; the missing-reading dash goes first.
  const panelModel = subagent.model ?? subagent.provider ?? ''
  const panelReading = `${tokenReading ?? '—'} tok`
  const panelTail = [
    subagent.effort,
    shownDuration === undefined ? undefined : formatDuration(shownDuration),
    panelReading,
  ].filter((part): part is string => part !== undefined && part !== '')
  // The row is a one-line contract, so it must fit the panel box rather than
  // wrap. That box is the panel column minus the dashboard's one-cell side
  // inset, the card's `paddingLeft` and this row's three-cell indent.
  const panelBox = columns - PANEL_META_INSET
  const joinParts = (parts: ReadonlyArray<string | undefined>): string =>
    parts.filter((part): part is string => part !== undefined && part !== '').join(' · ')
  // The model takes whatever cells a fixed tail leaves; under four cells a
  // name reads as noise, so the caller gives up a segment instead.
  const withPanelModel = (tail: ReadonlyArray<string | undefined>): string | undefined => {
    const rest = tail.filter((part): part is string => part !== undefined && part !== '')
    const restText = joinParts(rest)
    const modelBudget = panelBox - stringWidth(restText) - (restText === '' ? 0 : 3)
    if (modelBudget < 4) return undefined
    return joinParts([truncateWidth(panelModel, modelBudget), ...rest])
  }
  // Give segments up in a fixed order until the row fits. A `—` slot holds
  // no number, so it yields before the model, effort or elapsed it sits
  // beside; a real reading is kept while the model shortens, then effort
  // goes, then the model as a whole.
  const fitPanelRow = (): string => {
    const full = joinParts([panelModel, ...panelTail])
    if (stringWidth(full) <= panelBox) return full
    const facts = panelTail.slice(0, -1)
    if (tokenReading === undefined) {
      const kept = joinParts([panelModel, ...facts])
      if (stringWidth(kept) <= panelBox) return kept
      const shortenedModel = withPanelModel(facts)
      if (shortenedModel !== undefined) return shortenedModel
      const withoutEffort = withPanelModel(facts.slice(1))
      if (withoutEffort !== undefined) return withoutEffort
      return truncateWidth(kept, panelBox)
    }
    const shortenedModel = withPanelModel([...facts, panelReading])
    if (shortenedModel !== undefined) return shortenedModel
    const withoutEffort = withPanelModel([facts[1], panelReading])
    if (withoutEffort !== undefined) return withoutEffort
    const withoutModel = joinParts([facts[1], panelReading])
    if (stringWidth(withoutModel) <= panelBox) return withoutModel
    // Last resort: anything wider would wrap and split the `tok` unit.
    return truncateWidth(full, panelBox)
  }
  const panelMeta = fitPanelRow()
  return <Box
    ref={clockRef}
    flexDirection="column"
    paddingLeft={1}
    marginBottom={panelMode ? 0 : 1}
    onClick={onClick}
    onMouseEnter={onClick !== undefined ? () => setHovered(true) : undefined}
    onMouseLeave={onClick !== undefined ? () => setHovered(false) : undefined}
    backgroundColor={hoverTint ? 'userMessageBackgroundHover' : undefined}
  >
    <Box flexDirection="row">
      <Box flexShrink={0} marginRight={1}>
        <Text color={glyphColor}>{glyph}</Text>
      </Box>
      <Box flexGrow={1} flexShrink={1} overflow="hidden">
        <Text bold color={focused ? 'accent' : undefined} wrap="truncate-end">{teamMember !== undefined ? teamMember.name : panelMode ? subagent.description : `${t('subagent-card-prefix')}${subagent.description}`}</Text>
      </Box>
      {teamMember === undefined && subagent.name !== undefined && subagent.name !== '' && (
        <Box flexShrink={1} overflow="hidden" marginLeft={1}>
          <Text dimColor wrap="truncate-end">{subagent.name}</Text>
        </Box>
      )}
      {teamMember !== undefined && (
        <Box flexShrink={0} marginLeft={1}>
          <Text color={focused ? 'accent' : teamGlyph?.color} dimColor={teamMember.status === 'provisioning'}>{t(`team-status-${teamMember.status}`)}</Text>
        </Box>
      )}
      {teamMember === undefined && subagent.mode === 'continuable' && (
        <Box flexShrink={0} marginLeft={1}>
          <Text color={focused ? 'accent' : 'warning'}>{t('subagent-mode-continuable')}</Text>
        </Box>
      )}
      {teamMember === undefined && subagent.mode === 'one-shot' && (
        <Box flexShrink={0} marginLeft={1}>
          <Text dimColor>{t('subagent-mode-one-shot')}</Text>
        </Box>
      )}
      {!panelMode && meta !== '' && (
        <Box flexShrink={0} marginLeft={1}>
          <Text dimColor wrap="truncate-end">{meta}</Text>
        </Box>
      )}
    </Box>
    {panelMode && panelMeta !== '' && <Box paddingLeft={3}><Text dimColor wrap="wrap">{panelMeta}</Text></Box>}
    {panelMode
      ? previewRows.map(row => <Text key={row.key} dimColor wrap="truncate">{`  ${row.text}`}</Text>)
      : liveLine !== undefined && <Text dimColor wrap="truncate">{`  │ ${liveLine}`}</Text>}
  </Box>
}
