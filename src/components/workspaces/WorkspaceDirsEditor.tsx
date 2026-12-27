import React, { useMemo, useState } from 'react'
import { Box, InputCaret, Text, useInput, useTerminalSize } from '../../ui.js'
import { t } from '../../i18n.js'
import { isPlainReturn, isMod } from '../../utils/modifiers.js'
import { resolveDirectoryInput } from '../../utils/paths.js'
import { stringWidth } from '../../ink/stringWidth.js'
import { tailWidth, truncateWidth } from '../../sessions/format.js'
import { HintLine } from '../design-system/HintLine.js'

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
  /** Persist the edited list; a rejected write is surfaced and keeps editing. */
  onSave(directories: readonly string[]): Promise<{ ok: true } | { ok: false; error: string }>
  /** Close without saving (Esc, or after a successful save). */
  onClose(): void
}): React.ReactNode {
  const { columns, rows } = useTerminalSize()
  const [folders, setFolders] = useState<readonly string[]>(() => [...directories])
  const [selected, setSelected] = useState(0)
  const [adding, setAdding] = useState<string | null>(null)
  const [error, setError] = useState<string | undefined>(undefined)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const unavailable = useMemo(() => new Set(unavailableDirectories ?? []), [unavailableDirectories])

  const panelWidth = Math.min(columns, Math.max(20, Math.min(columns - 2, 72)))
  const innerWidth = Math.max(8, panelWidth - 4)
  const maxListRows = Math.max(1, Math.min(folders.length, Math.max(1, rows - 10)))
  const listStart = Math.max(0, Math.min(folders.length - maxListRows, selected - Math.floor(maxListRows / 2)))
  const visibleFolders = folders.slice(listStart, listStart + maxListRows)
  const noticeRows = notice === undefined ? 0 : 1
  const errorRows = error === undefined ? 0 : 2
  const addRows = adding === null ? 0 : 2
  const estimatedHeight = visibleFolders.length + 5 + noticeRows + errorRows + addRows
  const top = Math.max(0, Math.min(Math.max(0, rows - estimatedHeight), Math.floor((rows - estimatedHeight) / 2)))

  useInput((input, key) => {
    if (saving) return
    if (adding !== null) {
      if (key.escape) {
        setAdding(null)
        setError(undefined)
        return
      }
      if (isPlainReturn(key)) {
        const raw = adding.trim()
        if (raw === '') {
          setError(t('home-dirs-empty-path'))
          return
        }
        const resolved = resolveDirectoryInput(raw, baseDirectory)
        setFolders(current => [...current, resolved])
        setSelected(folders.length)
        setAdding(null)
        setError(undefined)
        setNotice(undefined)
        return
      }
      if (key.backspace || key.delete) {
        setAdding(adding.slice(0, -1))
        return
      }
      if (!isMod(key) && !key.meta && !key.super && input && !key.return) {
        const typed = input.replace(/[\r\n]+/gu, '')
        if (typed !== '') setAdding(adding + typed)
      }
      return
    }
    if (key.escape) {
      onClose()
      return
    }
    if (key.upArrow) {
      setSelected(current => Math.max(0, current - 1))
      setError(undefined)
      return
    }
    if (key.downArrow) {
      setSelected(current => Math.min(folders.length - 1, current + 1))
      setError(undefined)
      return
    }
    if (isPlainReturn(key)) {
      if (folders.length === 0) {
        setError(t('home-dirs-empty-list'))
        return
      }
      setSaving(true)
      setError(undefined)
      void onSave(folders).then((result) => {
        if (result.ok) onClose()
        else {
          setSaving(false)
          setError(result.error)
        }
      }, (failure: unknown) => {
        setSaving(false)
        setError(t('home-dirs-save-failed', { err: failure instanceof Error ? failure.message : String(failure) }))
      })
      return
    }
    if (!isMod(key) && !key.meta && !key.super && input === 'a') {
      setAdding('')
      setError(undefined)
      setNotice(undefined)
      return
    }
    if ((!isMod(key) && !key.meta && !key.super && input === 'd') || key.delete) {
      if (selected === 0) {
        setError(t('home-dirs-main-immovable'))
        return
      }
      setFolders(current => current.filter((_, index) => index !== selected))
      setSelected(current => Math.max(0, Math.min(current, folders.length - 2)))
      setError(undefined)
      setNotice(undefined)
      return
    }
    if (!isMod(key) && !key.meta && !key.super && input === 'm') {
      setNotice(t('home-dirs-main-moved'))
      setError(undefined)
      if (selected > 0) {
        setFolders(current => [current[selected]!, ...current.filter((_, index) => index !== selected)])
        setSelected(0)
      }
    }
  })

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
      {listStart > 0 && <Text dimColor>▲</Text>}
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
              setSelected(index)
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
      {listStart + maxListRows < folders.length && <Text dimColor>▼</Text>}
      {notice !== undefined && (
        <Text color="warning" wrap="truncate-end">{truncateWidth(notice, innerWidth)}</Text>
      )}
      {error !== undefined && (
        <Text color="error" wrap="wrap">{`! ${error}`}</Text>
      )}
      {adding !== null && (
        <Box marginTop={1} height={1} flexShrink={0} overflow="hidden">
          <Text color="remember" bold>{'＋ '}</Text>
          {adding.length === 0 ? (
            <>
              <InputCaret>{' '}</InputCaret>
              <Text dimColor>{truncateWidth(t('home-dirs-add-placeholder'), Math.max(4, innerWidth - 3))}</Text>
            </>
          ) : (
            <>
              <Text>{tailWidth(adding, Math.max(4, innerWidth - 3))}</Text>
              <InputCaret>{' '}</InputCaret>
            </>
          )}
        </Box>
      )}
      <Box marginTop={1} flexShrink={0}>
        <Text dimColor italic>
          <HintLine text={saving
            ? t('home-dirs-saving')
            : adding !== null
              ? t('home-dirs-add-hint')
              : t('home-dirs-hint')} />
        </Text>
      </Box>
    </Box>
  )
}
