import React, { useMemo, useRef, useState } from 'react'
import wrapAnsi from 'wrap-ansi'
import { Box, InputCaret, Text, useInput, useTerminalSize } from '../../ui.js'
import { t } from '../../i18n.js'
import { isPlainReturnInput, isMod } from '../../utils/modifiers.js'
import { resolveDirectoryInput } from '../../utils/paths.js'
import { stringWidth } from '../../ink/stringWidth.js'
import { tailWidth, truncateWidth } from '../../sessions/format.js'
import { HintLine } from '../design-system/HintLine.js'

/** Cap a wrapped message (notice or save error) to keep the popup on screen. */
const MAX_MESSAGE_LINES = 2

function wrappedLines(text: string, width: number): string[] {
  if (width <= 0) return ['']
  return wrapAnsi(text, width, { hard: true, trim: false }).split('\n')
}

function boundedLines(text: string, width: number, maxLines = MAX_MESSAGE_LINES): string[] {
  const lines = wrappedLines(text, width).map(line => truncateWidth(line, width))
  if (lines.length <= maxLines) return lines
  const kept = lines.slice(0, maxLines)
  kept[maxLines - 1] = truncateWidth(`${kept[maxLines - 1] ?? ''}…`, width)
  return kept
}

/**
 * Editing surface for one registered workspace's folder list.
 *
 * Staged edits (add / remove / set as main) stay in this popup until Enter
 * saves them through the host's environment store. A failed save (missing
 * directory, duplicate, invalid environment) is shown inside the popup with
 * the edits and focus preserved; Esc closes without writing.
 */
export function WorkspaceDirsEditor({
  title,
  directories,
  unavailableDirectories,
  baseDirectory,
  isActive = true,
  onSave,
  onClose,
}: {
  /** Workspace display title shown in the popup heading. */
  title: string
  /** Current ordered folders; the first is the main directory. */
  directories: readonly string[]
  /** Folders currently unavailable on disk. */
  unavailableDirectories?: readonly string[]
  /** Base directory relative add-input paths resolve against. */
  baseDirectory: string
  /**
   * Whether the popup owns the keyboard. A parked ApprovalPanel outranks it,
   * so the parent keeps this mounted (preserving staged edits) but passes
   * `false` while approval is active.
   */
  isActive?: boolean
  /** Persist the edited list; a rejected write is surfaced and keeps editing. */
  onSave(directories: readonly string[]): Promise<{ ok: true } | { ok: false; error: string }>
  /** Close without saving (Esc, or after a successful save). */
  onClose(): void
}): React.ReactNode {
  const { columns, rows } = useTerminalSize()
  const [folders, setFoldersState] = useState<readonly string[]>(() => [...directories])
  const [selected, setSelectedState] = useState(0)
  const [adding, setAddingState] = useState<string | null>(null)
  const [error, setError] = useState<string | undefined>(undefined)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [saving, setSavingState] = useState(false)
  const unavailable = useMemo(() => new Set(unavailableDirectories ?? []), [unavailableDirectories])

  // App.tsx dispatches every key of one stdin chunk inside one discreteUpdates
  // batch, so React does not re-render between events. Keep a synchronous copy
  // of the control state for the handler (the same pattern as SessionSupervisor's
  // rename ref) and update it alongside the state in every handler branch.
  const foldersRef = useRef<readonly string[]>(folders)
  const selectedRef = useRef(selected)
  const addingRef = useRef<string | null>(adding)
  const savingRef = useRef(saving)
  const updateFolders = (next: readonly string[]): void => {
    foldersRef.current = next
    setFoldersState(next)
  }
  const updateSelected = (next: number): void => {
    selectedRef.current = next
    setSelectedState(next)
  }
  const updateAdding = (next: string | null): void => {
    addingRef.current = next
    setAddingState(next)
  }
  const updateSaving = (next: boolean): void => {
    savingRef.current = next
    setSavingState(next)
  }

  // Staged edits decide the current main folder (`m` reorders `folders`), so
  // relative add-input paths resolve against the staged main, not the prop
  // captured when the popup opened.
  const panelWidth = Math.min(columns, Math.max(20, Math.min(columns - 2, 72)))
  const innerWidth = Math.max(8, panelWidth - 4)
  const hint = saving
    ? t('home-dirs-saving')
    : adding !== null
      ? t('home-dirs-add-hint')
      : t('home-dirs-hint')
  // HintLine renders `**` as bold; wrapping measures the visible text only.
  const hintLines = wrappedLines(hint.replaceAll('**', ''), innerWidth)
  const noticeLines = notice === undefined ? [] : boundedLines(notice, innerWidth)
  const errorLines = error === undefined ? [] : boundedLines(`! ${error}`, innerWidth)
  const addRows = adding === null ? 0 : 2
  // Borders(2) + title(1) + hint marginTop(1) + hint lines + add input rows +
  // wrapped notice/error lines. Scroll arrows are reserved below.
  const fixedChrome = 2 + 1 + 1 + hintLines.length + addRows + noticeLines.length + errorLines.length
  const reservedScrollRows = 2
  const maxListRows = Math.max(1, Math.min(folders.length, Math.max(1, rows - fixedChrome - reservedScrollRows)))
  const listStart = Math.max(0, Math.min(folders.length - maxListRows, selected - Math.floor(maxListRows / 2)))
  const visibleFolders = folders.slice(listStart, listStart + maxListRows)
  const showScrollUp = listStart > 0
  const showScrollDown = listStart + maxListRows < folders.length
  const panelHeight = fixedChrome + visibleFolders.length + (showScrollUp ? 1 : 0) + (showScrollDown ? 1 : 0)
  const top = Math.max(0, Math.min(Math.max(0, rows - panelHeight), Math.floor((rows - panelHeight) / 2)))

  useInput((input, key) => {
    if (savingRef.current) return
    const currentAdding = addingRef.current
    const currentFolders = foldersRef.current
    const currentSelected = selectedRef.current
    if (currentAdding !== null) {
      if (key.escape) {
        updateAdding(null)
        setError(undefined)
        return
      }
      if (isPlainReturnInput(input, key)
        || (key.isPasted !== true && !key.ctrl && !key.meta && !key.shift && !key.super && /[\r\n]/u.test(input))) {
        // Some terminals deliver typed text and Return together in one chunk
        // (the parser folds it into one mixed InputEvent whose name is '').
        // Take the text before the first line break as the committed suffix.
        const breakAt = input.search(/[\r\n]/u)
        const suffix = breakAt < 0 ? input : input.slice(0, breakAt)
        const raw = `${currentAdding}${suffix}`.trim()
        if (raw === '') {
          setError(t('home-dirs-empty-path'))
          return
        }
        const resolved = resolveDirectoryInput(raw, currentFolders[0] ?? baseDirectory)
        const nextFolders = [...currentFolders, resolved]
        updateFolders(nextFolders)
        updateSelected(nextFolders.length - 1)
        updateAdding(null)
        setError(undefined)
        setNotice(undefined)
        return
      }
      if (key.backspace || key.delete) {
        updateAdding(Array.from(currentAdding).slice(0, -1).join(''))
        return
      }
      if (!isMod(key) && !key.meta && !key.super && input && !key.return) {
        const typed = input.replace(/[\r\n]+/gu, '')
        if (typed !== '') updateAdding(currentAdding + typed)
      }
      return
    }
    if (key.escape) {
      onClose()
      return
    }
    if (key.upArrow) {
      updateSelected(Math.max(0, currentSelected - 1))
      setError(undefined)
      return
    }
    if (key.downArrow) {
      updateSelected(Math.min(currentFolders.length - 1, currentSelected + 1))
      setError(undefined)
      return
    }
    if (isPlainReturnInput(input, key)) {
      if (currentFolders.length === 0) {
        setError(t('home-dirs-empty-list'))
        return
      }
      updateSaving(true)
      setError(undefined)
      const snapshot = currentFolders
      void onSave(snapshot).then((result) => {
        if (result.ok) onClose()
        else {
          updateSaving(false)
          setError(result.error)
        }
      }, (failure: unknown) => {
        updateSaving(false)
        setError(t('home-dirs-save-failed', { err: failure instanceof Error ? failure.message : String(failure) }))
      })
      return
    }
    if (!isMod(key) && !key.meta && !key.super && input === 'a') {
      updateAdding('')
      setError(undefined)
      setNotice(undefined)
      return
    }
    if ((!isMod(key) && !key.meta && !key.super && input === 'd') || key.delete) {
      if (currentSelected === 0) {
        setError(t('home-dirs-main-immovable'))
        return
      }
      const nextFolders = currentFolders.filter((_, index) => index !== currentSelected)
      updateFolders(nextFolders)
      updateSelected(Math.max(0, Math.min(currentSelected, nextFolders.length - 1)))
      setError(undefined)
      setNotice(undefined)
      return
    }
    if (!isMod(key) && !key.meta && !key.super && input === 'm') {
      setNotice(t('home-dirs-main-moved'))
      setError(undefined)
      if (currentSelected > 0) {
        updateFolders([currentFolders[currentSelected]!, ...currentFolders.filter((_, index) => index !== currentSelected)])
        updateSelected(0)
      }
    }
  }, { isActive: isActive !== false })

  const tagFor = (index: number, path: string): string[] => {
    const tags: string[] = []
    if (index === 0) tags.push(`[${t('home-dirs-main-tag')}]`)
    if (unavailable.has(path)) tags.push(`[${t('home-dirs-unavailable-tag')}]`)
    return tags
  }

  return (
    <Box
      position="absolute"
      left={Math.max(0, Math.floor((columns - panelWidth) / 2))}
      top={top}
      width={panelWidth}
      flexDirection="column"
      flexShrink={0}
      borderStyle="round"
      borderColor="permission"
      backgroundColor="toolCardBackground"
      paddingX={1}
      onClick={(event): void => { event.stopImmediatePropagation() }}
    >
      <Box height={1} flexShrink={0} overflow="hidden">
        <Text color="remember" bold>{truncateWidth(t('home-dirs-title', { name: title }), innerWidth)}</Text>
      </Box>
      {showScrollUp && <Text dimColor>▲</Text>}
      {visibleFolders.map((path, offset) => {
        const index = listStart + offset
        const focused = index === selected
        const tags = tagFor(index, path)
        const prefix = focused ? '❯ ' : '  '
        const tagText = tags.join(' ')
        const pathBudget = Math.max(4, innerWidth - stringWidth(prefix) - (tagText === '' ? 0 : stringWidth(tagText) + 1))
        return (
          <Box
            key={`${path}:${index}`}
            height={1}
            flexShrink={0}
            overflow="hidden"
            onClick={(event): void => {
              event.stopImmediatePropagation()
              if (isActive === false) return
              updateSelected(index)
              setError(undefined)
            }}
          >
            <Text color={focused ? 'success' : 'subtle'}>{prefix}</Text>
            <Text color={focused ? 'success' : undefined} bold={focused}>
              {truncateWidth(path, pathBudget)}
            </Text>
            {tagText !== '' && <Text color={index === 0 ? 'remember' : 'error'}>{` ${tagText}`}</Text>}
          </Box>
        )
      })}
      {showScrollDown && <Text dimColor>▼</Text>}
      {noticeLines.map((line, index) => (
        <Text key={`notice-${index}`} color="warning" wrap="truncate-end">{line}</Text>
      ))}
      {errorLines.map((line, index) => (
        <Text key={`error-${index}`} color="error" wrap="truncate-end">{line}</Text>
      ))}
      {adding !== null && (
        <Box marginTop={1} height={1} flexShrink={0} overflow="hidden">
          <Text color="remember" bold>{'＋ '}</Text>
          {adding.length === 0 ? (
            <>
              <InputCaret>{' '}</InputCaret>
              <Text dimColor>{truncateWidth(t('home-dirs-add-placeholder'), Math.max(4, innerWidth - 4))}</Text>
            </>
          ) : (
            <>
              <Text>{tailWidth(adding, Math.max(4, innerWidth - 4))}</Text>
              <InputCaret>{' '}</InputCaret>
            </>
          )}
        </Box>
      )}
      <Box marginTop={1} flexShrink={0}>
        <Text dimColor italic>
          <HintLine text={hint} />
        </Text>
      </Box>
    </Box>
  )
}
