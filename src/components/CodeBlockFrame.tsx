import React from 'react'
import chalk from 'chalk'
import type { Tokens } from 'marked'
import { Box, NoSelect, Text } from '../ui.js'
import { useTerminalSize } from '../ink/hooks/use-terminal-size.js'
import { colorize } from '../ink/colorize.js'
import type { Color, TextDecoration } from '../ink/styles.js'
import { getActiveTheme, getTheme } from '../theme.js'
import { useTheme } from './design-system/ThemeProvider.js'
import { codeLanguageTag, formatCodeBody, formatToken } from '../terminal-utils/markdown.js'
import { getCodeFrameStyle, subscribeCodeFrameStyle } from '../tuiDisplayPrefs.js'
import type { CliHighlight } from '../terminal-utils/cliHighlight.js'

/**
 * A fenced code block rendered as a light frame:
 *
 *     ┌─ ts ─────────────────
 *     │   const answer = await agent.run()
 *     │   return answer
 *
 * The top edge carries only the corner, the language label and a subtle
 * divider; every body row gets the rail and one column of padding. No
 * right wall or bottom edge, so a block costs no extra rows.
 *
 * Two engines draw the same frame:
 *
 * - typed (default): one ink-text leaf. The header row and the per-row
 *   rail are Text decoration, so a block adds no Yoga nodes and streams
 *   like a plain ANSI string.
 * - hybrid (DSH_TUI_CODE_FRAME=hybrid): header and rail as NoSelect boxes
 *   around the body Text (~7 Yoga nodes per block). Kept as a fallback
 *   that can be switched on without a code change.
 *
 * Header and rail are excluded from selection, the body is selectable.
 * Below a net body width of 8 the block falls back to the plain ANSI
 * fence, where a frame would only squeeze the code.
 */

/** Same viewport slack MarkdownTable/MermaidDiagram keep for gutters and
 *  message insets: the content column is the terminal width minus this. */
const SAFETY_MARGIN = 4
/** Content column width that earns the full-width dash header. */
const WIDE_HEADER_MIN_COLUMNS = 56
/** Below this NET body width the frame falls back to the ANSI fence. */
const MIN_NET_BODY_WIDTH = 8
/** Rail column + the single padding column. */
const FRAME_OVERHEAD = 2
/** Keep hard-line insets selectable; soft-wrap padding is decoration. */
const BODY_DECORATION: TextDecoration = {
  prefix: { text: ' ', width: 1, continuationNoSelect: 1 },
}

/**
 * Which frame engine renders code fences. `typed` is the default;
 * `DSH_TUI_CODE_FRAME=hybrid` selects the component layout.
 */
export function codeFrameEngine(): 'typed' | 'hybrid' {
  return process.env.DSH_TUI_CODE_FRAME === 'hybrid' ? 'hybrid' : 'typed'
}

type Props = {
  token: Tokens.Code
  highlight: CliHighlight | null
  /** Dim the body (thinking blocks); decorations stay theme-muted. */
  dimColor?: boolean
  /** Override terminal width (useful for testing). */
  forceWidth?: number
}

export function CodeBlockFrame({ token, highlight, dimColor = false, forceWidth }: Props): React.ReactNode {
  const { columns } = useTerminalSize()
  // Live setting (settings `dsh-tui.codeFrameStyle`): read at render
  // time so settled blocks re-render when the style flips; the store
  // mirrors both the /settings edit and cordis.yml.
  const frameStyle = React.useSyncExternalStore(subscribeCodeFrameStyle, getCodeFrameStyle)
  const [themeName] = useTheme()
  const theme = getTheme(themeName)
  const activeTheme = getActiveTheme()
  const chalkLevel = chalk.level
  // Theme values are raw color strings; the ink-level border props take the
  // Color type directly (NoSelect is not theme-aware like ThemedBox).
  const subtle = theme.subtle as Color
  const width = Math.max(0, forceWidth ?? columns)
  const contentWidth = width - SAFETY_MARGIN
  const wideHeader = contentWidth >= WIDE_HEADER_MIN_COLUMNS
  const label = codeLanguageTag(token) || 'code'
  // Memoize syntax highlighting across terminal resizes and frameStyle toggles;
  // theme + activeTheme + chalkLevel keep hot-swap and color-level changes live.
  const body = React.useMemo(
    () => formatCodeBody(token, highlight),
    [token.text, token.lang, highlight, theme, activeTheme, chalkLevel],
  )

  // The narrow fallback and the hybrid engine return early, so these
  // memos run before every branch.
  const headerText = React.useMemo(() => {
    // The wide frame keeps one space before the divider run; the narrow
    // label stays tight (`┌─ ts`), matching the hybrid header's noSelect
    // columns.
    return colorize('┌─ ' + label + (wideHeader ? ' ' : ''), theme.subtle, 'foreground')
  }, [label, theme.subtle, wideHeader])
  const headerFill = React.useMemo(() => {
    if (!wideHeader) return undefined
    return colorize('─', theme.subtle, 'foreground')
  }, [theme.subtle, wideHeader])
  // Keyed on emptiness, not the body: a streaming fence keeps one
  // decoration object while its text grows.
  const emptyBody = body === ''
  const decoration = React.useMemo<TextDecoration>(() => {
    if (emptyBody) {
      // An empty fence shows just the header row.
      return { header: headerText, headerFill }
    }
    return {
      header: headerText,
      headerFill,
      prefix: {
        // Hard rows retain their inset; continuations copy only source text.
        text: colorize('│', theme.subtle, 'foreground') + ' ',
        width: FRAME_OVERHEAD,
        noSelect: 1,
        continuationNoSelect: FRAME_OVERHEAD,
      },
    }
  }, [headerText, headerFill, emptyBody, theme.subtle])

  if (contentWidth - FRAME_OVERHEAD < MIN_NET_BODY_WIDTH) {
    // Too narrow to frame: the plain ANSI fence.
    return <Text dimColor={dimColor}>{formatToken(token, 0, null, null, highlight).trimEnd()}</Text>
  }

  if (frameStyle === 'full') {
    // The closed form is structural by nature (the right wall must
    // follow the content column and stay continuous across wrapped
    // rows), so it rides the hybrid layout with the wall and bottom
    // edge added - regardless of the typed/hybrid engine switch.
    return (
      <CodeBlockFrameFull
        contentWidth={contentWidth}
        label={label}
        body={body}
        subtle={subtle}
        themeSubtle={theme.subtle}
        dimColor={dimColor}
      />
    )
  }

  if (codeFrameEngine() === 'hybrid') {
    return (
      <CodeBlockFrameHybrid
        contentWidth={contentWidth}
        label={label}
        body={body}
        subtle={subtle}
        themeSubtle={theme.subtle}
        dimColor={dimColor}
      />
    )
  }

  // Typed engine: one ink-text leaf whose paint carries the frame.
  return (
    <Text dimColor={dimColor} decoration={decoration}>{body}</Text>
  )
}

/**
 * The `full` style: the hybrid layout with the box closed - a right wall
 * (a layout border, so it stays continuous across wrapped rows and
 * follows the content column) and a bottom edge under the whole block.
 * Header/rail/wall/bottom stay NoSelect; hard-line insets stay selectable
 * and soft-wrap padding does not - the same contract as the light frame.
 */
function CodeBlockFrameFull({
  contentWidth,
  label,
  body,
  subtle,
  themeSubtle,
  dimColor,
}: {
  contentWidth: number
  label: string
  body: string
  subtle: Color
  themeSubtle: string
  dimColor: boolean
}): React.ReactNode {
  return (
    <Box flexDirection="column" width="100%">
      <NoSelect
        borderStyle="single"
        borderTop
        borderLeft
        borderRight
        borderBottom={false}
        borderColor={subtle}
        borderText={{
          content: colorize(' ' + label + ' ', themeSubtle, 'foreground'),
          position: 'top',
          align: 'start',
          offset: 1,
        }}
      />
      <Box flexDirection="row">
        <NoSelect
          borderStyle="single"
          borderLeft
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderColor={subtle}
        />
        {/* Paint the wall before the body so it cannot clear soft-wrap flags. */}
        <NoSelect
          position="absolute"
          right={0}
          top={0}
          bottom={0}
          borderStyle="single"
          borderRight
          borderTop={false}
          borderLeft={false}
          borderBottom={false}
          borderColor={subtle}
        />
        <Box paddingRight={1} flexGrow={1} flexBasis={0}>
          <Text dimColor={dimColor} decoration={BODY_DECORATION}>{body}</Text>
        </Box>
      </Box>
      <NoSelect
        borderStyle="single"
        borderLeft
        borderRight
        borderBottom
        borderTop={false}
        borderColor={subtle}
      />
    </Box>
  )
}

/** The component layout behind DSH_TUI_CODE_FRAME=hybrid. */
function CodeBlockFrameHybrid({
  contentWidth,
  label,
  body,
  subtle,
  themeSubtle,
  dimColor,
}: {
  contentWidth: number
  label: string
  body: string
  subtle: Color
  themeSubtle: string
  dimColor: boolean
}): React.ReactNode {
  return (
    <Box flexDirection="column" width="100%">
      {contentWidth >= WIDE_HEADER_MIN_COLUMNS ? (
        <NoSelect
          borderStyle="single"
          borderTop
          borderLeft
          borderRight={false}
          borderBottom={false}
          borderColor={subtle}
          borderText={{
            content: colorize(' ' + label + ' ', themeSubtle, 'foreground'),
            position: 'top',
            align: 'start',
            offset: 1,
          }}
        />
      ) : (
        <NoSelect>
          <Text color="subtle">{'┌─ ' + label}</Text>
        </NoSelect>
      )}
      <Box flexDirection="row">
        <NoSelect
          borderStyle="single"
          borderLeft
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderColor={subtle}
        />
        <Box flexGrow={1} flexBasis={0}>
          <Text dimColor={dimColor} decoration={BODY_DECORATION}>{body}</Text>
        </Box>
      </Box>
    </Box>
  )
}
