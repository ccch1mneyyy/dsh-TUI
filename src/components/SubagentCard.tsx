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

export function SubagentCard({ subagent, focused, onClick, variant = 'default', teamMember, onRequestTokens }: SubagentCardProps): React.ReactNode {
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
    if (subagent.cumulativeTokens !== undefined) return
    if (tokenRequestedFor.current === subagent.agentId) return
    tokenRequestedFor.current = subagent.agentId
    onRequestTokens?.(subagent.agentId)
  }, [subagent.agentId, subagent.cumulativeTokens, onRequestTokens])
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
  // not inherit the transcript's 44-column gate; the model is the metadata
  // that gives way first. Duration and reading fit down to the panel floor,
  // and a missing reading still shows `—` rather than vanishing.
  const panelModel = subagent.model ?? subagent.provider ?? ''
  const panelTail = [
    subagent.effort,
    shownDuration === undefined ? undefined : formatDuration(shownDuration),
    `${tokenReading ?? '—'} tok`,
  ].filter(part => part !== undefined && part !== '')
  const panelRow = [panelModel, ...panelTail].filter(part => part !== '').join(' · ')
  // The row is a one-line contract, so it must fit the panel box rather than
  // wrap. That box is the panel column minus the dashboard's one-cell side
  // inset, the card's `paddingLeft` and this row's three-cell indent; effort,
  // duration and the reading are reserved, and only the model is shortened to
  // reclaim exactly the cells the assembled row overflows by.
  const panelOverflow = stringWidth(panelRow) - (columns - PANEL_META_INSET)
  // Shaving one or two cells off a model name makes it unreadable without
  // buying enough room, so the reading yields instead; a longer model is worth
  // shortening because it keeps the reading on the row.
  const panelModelBudget = stringWidth(panelModel) - panelOverflow
  const shortenModel = panelOverflow > 2 && panelModelBudget >= 4
  const panelWithoutReading = [panelModel, ...panelTail.slice(0, -1)].filter(part => part !== '').join(' · ')
  const panelMeta = panelOverflow <= 0
    ? panelRow
    : shortenModel
      ? [truncateWidth(panelModel, panelModelBudget), ...panelTail].filter(part => part !== '').join(' · ')
      : stringWidth(panelWithoutReading) <= columns - PANEL_META_INSET
        ? panelWithoutReading
        : [truncateWidth(panelModel, Math.max(4, panelModelBudget)), ...panelTail].filter(part => part !== '').join(' · ')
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
