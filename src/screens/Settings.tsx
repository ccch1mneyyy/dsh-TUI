import React from 'react'
import { Box, Text, useInput, useTerminalSize } from '../ui.js'
import type { WheelEvent } from '../ink/events/wheel-event.js'
import { Divider } from '../components/design-system/Divider.js'
import { HintLine } from '../components/design-system/HintLine.js'
import { isMod, isPlainReturn } from '../utils/modifiers.js'
import { truncateWidth } from '../sessions/format.js'
import { stringWidth } from '../ink/stringWidth.js'
import { POINTER, TICK, MULTIPLICATION_X } from '../terminal-utils/figures.js'
import { capCells, cleanRenderText, flattenPasteInline } from '../channel/sanitize.js'
import type { Theme } from '../theme.js'
import { getLang, t, type I18nKey } from '../i18n.js'
import { SettingsForm } from '../dsh-adapter/settingsEditor.js'
import type { TuiSettingsField, TuiSettingsFieldOption, TuiSettingsFieldKind, TuiSettingsGroup, TuiSettingsPage, TuiSettingsSection } from '../dsh-adapter/settings-sections.js'
import type { LocalizedDescriptions } from '../commands.js'
import type { ChannelUi as Channel } from '../adapter/channel/ui-policy.js'
import { panelStore } from '../components/sidePanel/PanelStore.js'
import { registerBuiltinPanels } from '../components/sidePanel/builtinPanels.js'
import type { TuiStatusFieldEntry } from '../dsh-adapter/status.js'
import { ALL_PLUGIN_FIELDS, ALL_SIDE_PANELS, formatPluginFieldsOrder, getHiddenTemporarySidePanels, isLegacyAnonymousSidePanelId, isTemporarySidePanelId, parsePluginFieldsOrder, parseSidePanelPanels, persistentSidePanelId, resolveSidePanelIds, setTemporarySidePanelHidden, STATUS_FIELD_SLOTS, subscribeHiddenTemporarySidePanels, type StatusFieldSlot } from '../tuiDisplayPrefs.js'

// The panel picker enumerates the live registry: builtin panels register on
// import (same idempotent call SidePanelColumn makes), plugins come and go
// through ctx.tuiPanels while the screen is open.
registerBuiltinPanels()

/** What the screen is doing with the focused field. */
type SettingsMode = 'list' | 'edit'

interface EditingState {
  sectionKey: string
  field: TuiSettingsField
  draft: string
  /** The draft this editor opened with — the panel picker's confirm compares
   *  against it instead of re-deriving (the registry may change mid-edit). */
  initialDraft: string
  invalid?: boolean
}

interface ActiveGroup {
  sectionKey: string
  id: string
}

/** One focusable row on either the root page or a group subpage. */
type FocusEntry =
  | { kind: 'field'; sectionKey: string; field: TuiSettingsField }
  | { kind: 'group'; sectionKey: string; group: TuiSettingsGroup }
  /** One checkbox row of the sidePanel.panels picker. */
  | { kind: 'panelToggle'; sectionKey: string; field: TuiSettingsField; panelId: string }
  /** The picker's raw-text escape hatch (reorder / future plugin ids). */
  | { kind: 'panelAdvanced'; sectionKey: string; field: TuiSettingsField }
  /** One checkbox row of the statusBar.pluginFieldsOrder picker. */
  | { kind: 'fieldToggle'; sectionKey: string; field: TuiSettingsField; fieldKey: string }
  /** The field picker's raw-text escape hatch (the `a,b;c;d` list). */
  | { kind: 'fieldAdvanced'; sectionKey: string; field: TuiSettingsField }

/** Card identity: a section with `id` shares its namespace with siblings. */
function sectionKey(section: TuiSettingsSection): string {
  return section.id ?? section.ns
}

/**
 * The sidePanel.panels field renders as a checkbox multi-select over the live
 * panel registry instead of a raw text row (its stored value stays the exact
 * comma-separated id string — schema and persistence contract unchanged).
 * Scoped to the TUI's own namespace so a plugin section that happens to carry
 * the same path keeps the generic field rendering.
 */
function isPanelListField(ns: string, field: TuiSettingsField): boolean {
  return ns === 'dsh-tui' && field.path.join('.') === 'sidePanel.panels'
}

/**
 * The plugin footer field list renders as a per-slot checkbox picker over the
 * live `tuiStatus` registry: three slot subheads, one row per field, and the
 * advanced `a,b;c;d` row. Its stored value stays the exact list string —
 * schema and persistence contract unchanged. Scoped to the TUI's own
 * namespace so a plugin section carrying the same path keeps the generic row.
 */
function isFieldListField(ns: string, field: TuiSettingsField): boolean {
  return ns === 'dsh-tui' && field.path.join('.') === 'statusBar.pluginFieldsOrder'
}

/** One checkbox row of the plugin footer field picker. */
interface PluginFieldRow {
  readonly key: string
  readonly checked: boolean
  readonly title: string
  readonly description: string
}

/** One slot's run of rows. */
interface PluginFieldGroup {
  readonly slot: StatusFieldSlot
  readonly rows: readonly PluginFieldRow[]
}

function fieldSlotLabel(slot: StatusFieldSlot): string {
  return t(slot === 'left-tail' ? 'settings-fields-slot-left-tail'
    : slot === 'right-head' ? 'settings-fields-slot-right-head'
      : 'settings-fields-slot-right-tail')
}

/**
 * The picker's rows for one stored value. `*` (and an invalid value, which the
 * footer also reads as `*`) lists every field checked in its declared slot;
 * `''` lists every field unchecked; an explicit list lists its keys in list
 * order (checked) followed by the fields it does not name (unchecked), each in
 * the slot it declares. A listed key whose group is not its declared slot is
 * marked as moved — that annotation is how the screen tells the user what the
 * plugin asked for after the list took over.
 */
function pluginFieldGroups(text: string, fields: readonly TuiStatusFieldEntry[]): PluginFieldGroup[] {
  const parsed = parsePluginFieldsOrder(text)
  const listed = parsed.mode === 'groups' ? parsed.groups : undefined
  const allShown = parsed.mode === 'all' || parsed.mode === 'invalid'
  const byKey = new Map(fields.map(field => [field.key, field] as const))
  const named = new Set<string>(listed === undefined ? [] : listed.flat())
  return STATUS_FIELD_SLOTS.map((slot, index) => {
    const rows: PluginFieldRow[] = []
    if (listed === undefined) {
      for (const field of fields) {
        if (field.slot !== slot) continue
        rows.push({ key: field.key, checked: allShown, title: field.text, description: field.key })
      }
      return { slot, rows }
    }
    for (const key of listed[index] ?? []) {
      const field = byKey.get(key)
      rows.push({
        key,
        checked: true,
        title: field?.text ?? key,
        description: field === undefined
          ? t('settings-fields-unclaimed')
          : field.slot === slot ? field.key : `${field.key} · ${t('settings-fields-moved', { slot: fieldSlotLabel(field.slot) })}`,
      })
    }
    for (const field of fields) {
      if (named.has(field.key) || field.slot !== slot) continue
      rows.push({ key: field.key, checked: false, title: field.text, description: field.key })
    }
    return { slot, rows }
  })
}

/** Materialize a value into three mutable groups: `''` starts empty, while `*`
 *  (and an invalid value) starts from the registry so a toggle never silently
 *  discards the current arrangement. */
function pluginFieldListFrom(text: string, fields: readonly TuiStatusFieldEntry[]): string[][] {
  const parsed = parsePluginFieldsOrder(text)
  if (parsed.mode === 'groups') return parsed.groups.map(group => [...group])
  return STATUS_FIELD_SLOTS.map(slot => (parsed.mode === 'none'
    ? []
    : fields.filter(field => field.slot === slot).map(field => field.key)))
}

/** Tick/untick one key: an untick removes it wherever it sits, a tick appends
 *  to the end of the group its row lives in (its declared slot). All groups
 *  empty collapses to `''` — "none" is a legal state, not a refusal. */
function togglePluginFieldText(text: string, fields: readonly TuiStatusFieldEntry[], key: string): string {
  const groups = pluginFieldListFrom(text, fields)
  const at = groups.findIndex(group => group.includes(key))
  if (at >= 0) {
    groups[at].splice(groups[at].indexOf(key), 1)
  } else {
    const field = fields.find(candidate => candidate.key === key)
    if (field === undefined) return text
    groups[STATUS_FIELD_SLOTS.indexOf(field.slot)].push(key)
  }
  return groups.every(group => group.length === 0) ? '' : formatPluginFieldsOrder(groups)
}

/** The draft the advanced row opens with: `*` expands to the three-group
 *  skeleton (the declared slots become the structure the user edits), while an
 *  explicit list or the user's typo opens verbatim. */
function pluginFieldDraft(text: string, fields: readonly TuiStatusFieldEntry[]): string {
  if (parsePluginFieldsOrder(text).mode !== 'all') return text
  return formatPluginFieldsOrder(pluginFieldListFrom(text, fields))
}

/** Saving the untouched skeleton must not pin the automatic mode: only a real
 *  change makes the list explicit. The stored value is the other half of that
 *  rule — an explicit list (even one identical to the current skeleton) is
 *  never rewritten to `*`, or an unedited save would silently re-enable
 *  "fields registered later". */
function pluginFieldCommit(stored: string, text: string, fields: readonly TuiStatusFieldEntry[]): string {
  // Only a draft that STARTED from `*` can collapse back to it.
  if (parsePluginFieldsOrder(stored).mode !== 'all') return text
  return text.trim() === pluginFieldDraft(stored, fields) ? ALL_PLUGIN_FIELDS : text
}

/**
 * The picker's draft helpers. `*` (the default) is not a list: the stored
 * value only says "every registered panel", so both the checkbox rows and the
 * toggle derive the effective ids through the same resolver the PanelBar
 * uses. An explicit list is user data and stays literally editable.
 */

/** The ids a toggle writes back for one stored draft, in **persisted form**:
 *  `*` (or a value the store folds to it) materializes every registered
 *  panel, an explicit list opens verbatim — its own tokens stay exactly as
 *  stored, so a bare actN placeholder is never rewritten into the verified
 *  `component:` encoding by an unrelated tick. Temporary panels are left out
 *  of every write: their on/off is session state, not a preference (#1695). */
function panelMaterializedIds(text: string, registered: readonly string[]): string[] {
  const parsed = parseSidePanelPanels(text)
  if (parsed.mode === 'list') return [...parsed.ids]
  return resolveSidePanelIds(ALL_SIDE_PANELS, registered)
    .filter(id => !isTemporarySidePanelId(id))
    .map(id => persistentSidePanelId(id))
}

/** Every registered panel in the documented default order, as picker rows see
 *  it: the persistent id each row addresses, plus the runtime id the row's
 *  own checkbox is about. A temporary row keeps its slot even while this run
 *  hides it, or the tick that hides it could never be undone. */
function panelRowIds(registered: readonly string[]): { id: string; runtimeId: string }[] {
  return resolveSidePanelIds(ALL_SIDE_PANELS, registered)
    .map(runtimeId => ({ id: persistentSidePanelId(runtimeId), runtimeId }))
}

/** The draft the advanced row opens with: `*` expands to the effective list
 *  (the registry order becomes the structure the user edits), while an
 *  explicit list opens verbatim. Temporary ids never appear — the field edits
 *  persisted ids only. */
function panelDraft(text: string, registered: readonly string[]): string {
  return parseSidePanelPanels(text).mode === 'all'
    ? panelMaterializedIds(text, registered).join(',')
    : text
}

/** Saving the untouched expansion must not pin the automatic mode: only a
 *  draft that STARTED from `*` and was not changed collapses back to it. The
 *  comparison is against the snapshot captured when the editor opened, not a
 *  fresh expansion — a panel registering mid-edit must not turn an untouched
 *  save into an explicit list, which would hide the panel that just arrived.
 *  An explicit list (even one identical to the current expansion) is never
 *  rewritten to `*`, or an unedited save would silently re-enable "panels
 *  registered later". */
function panelCommit(stored: string, text: string, initialDraft: string): string {
  if (parseSidePanelPanels(stored).mode !== 'all') return text
  return text.trim() === initialDraft.trim() ? ALL_SIDE_PANELS : text
}

/** Insert a newly ticked id where its row sits — after the last enabled id
 *  that precedes it in the documented default order (the order the picker and
 *  `*` use) — instead of appending it to the tail. Existing ids keep their
 *  relative order, so a custom list from the advanced row is preserved; only
 *  the insertion point follows the displayed order. Ids with no registry row
 *  (unclaimed placeholders) keep their slots; a plain append stays the
 *  fallback for a panel the registry does not know. */
function insertAtDefaultPosition(
  current: readonly string[],
  panelId: string,
  registered: readonly string[],
): string[] {
  const rank = new Map(
    panelRowIds(registered).map((row, index) => [row.id, index] as const),
  )
  const target = rank.get(panelId)
  if (target === undefined) return [...current, panelId]
  let at = 0
  for (let index = 0; index < current.length; index += 1) {
    const rankOf = rank.get(current[index]!)
    if (rankOf !== undefined && rankOf < target) at = index + 1
  }
  const next = [...current]
  next.splice(at, 0, panelId)
  return next
}

/** One-line descriptions for the builtin picker rows (plugin rows show their
 * plugin id; unclaimed rows show the waiting hint). */
const PANEL_DESCRIPTION_KEYS: Readonly<Record<string, I18nKey>> = {
  todo: 'panel-desc-todo',
  'task-timeline': 'panel-desc-task-timeline',
  info: 'panel-desc-info',
  trajectory: 'panel-desc-trajectory',
  jobs: 'panel-desc-jobs',
  agents: 'panel-desc-agents',
  workspace: 'panel-desc-workspace',
  btw: 'panel-desc-btw',
  companion: 'panel-desc-companion',
  plugins: 'panel-desc-plugins',
}

/**
 * One planned row of a section's root page, shared by the focus list and
 * the renderer so the two can never disagree about order: an inline group
 * contributes a header (not focusable) plus its fields right on the root
 * page, a page group contributes one navigation row into its subpage.
 * Ungrouped fields (plugin sections) come first, like before.
 */
type RootRow =
  | { kind: 'header'; group: TuiSettingsGroup }
  | { kind: 'field'; field: TuiSettingsField }
  | { kind: 'page'; group: TuiSettingsGroup }

function rootRowsFor(section: TuiSettingsSection): RootRow[] {
  const rows: RootRow[] = section.fields
    .filter(field => field.group === undefined)
    .map(field => ({ kind: 'field' as const, field }))
  for (const group of section.groups ?? []) {
    if (group.mode === 'inline') {
      const fields = section.fields.filter(field => field.group === group.id)
      if (fields.length === 0) continue
      rows.push({ kind: 'header', group })
      for (const field of fields) rows.push({ kind: 'field', field })
    } else {
      rows.push({ kind: 'page', group })
    }
  }
  return rows
}

/** One rendered block with its height, for focus-follow windowing. */
interface RenderEntry {
  key: string
  /** Terminal lines this block occupies (accounted, never assumed). */
  lines: number
  node: React.ReactNode
  /** Position in the focus order when this block is a field. */
  focus?: number
}

/** Pick the provider-owned translation for the active language. */
function pick(text: string, descriptions: LocalizedDescriptions | undefined): string {
  return descriptions?.[getLang()] ?? text
}

/** Page id of the sections that declare none: the default "general" page.
 *  Declared ids are validated against the plugin namespace grammar, so the
 *  empty string can never collide with one. */
const DEFAULT_PAGE_ID = ''

/** One top-level page of the screen: its sections, in declaration order. */
interface SettingsPageModel {
  id: string
  /** Declaration that named the page; undefined for the default "general"
   *  page. Titles are resolved per render (see {@link settingsPageTitle}), so
   *  a language hot-swap repaints the strip instead of leaving the old one. */
  page?: TuiSettingsPage
  sections: readonly TuiSettingsSection[]
}

/**
 * Group the declared sections into the screen's top-level pages. A section
 * that declares `page` joins every other section declaring the same id (the
 * first declaration names the page); sections without one share the default
 * "general" page, which stays first. Pages follow registration order, so the
 * strip is stable across renders for a given section list.
 */
function settingsPages(sections: readonly TuiSettingsSection[]): SettingsPageModel[] {
  const pages: SettingsPageModel[] = []
  const byId = new Map<string, { id: string; page?: TuiSettingsPage; sections: TuiSettingsSection[] }>()
  const general = sections.filter(section => section.page === undefined)
  if (general.length > 0) {
    const page = { id: DEFAULT_PAGE_ID, sections: general }
    byId.set(DEFAULT_PAGE_ID, page)
    pages.push(page)
  }
  for (const section of sections) {
    const declared = section.page
    if (declared === undefined) continue
    const existing = byId.get(declared.id)
    if (existing !== undefined) {
      existing.sections.push(section)
      continue
    }
    const page = { id: declared.id, page: declared, sections: [section] }
    byId.set(declared.id, page)
    pages.push(page)
  }
  return pages
}

/** The strip label of one page, localized at render time. */
function settingsPageTitle(page: SettingsPageModel): string {
  return page.page === undefined ? t('settings-page-general') : pick(page.page.title, page.page.descriptions)
}

/** The tab strip as drawn: which page indexes, their labels, and whether the
 *  strip had to fall back to the compact (active tab + position) form. */
interface SettingsTabsView {
  indexes: readonly number[]
  labels: readonly string[]
  compact: boolean
}

/**
 * Lay the page tabs out in `columns`. Labels shrink evenly while every page
 * keeps at least one label cell; when even that cannot fit (a terminal
 * narrower than three cells per page), only the active tab is drawn followed
 * by its `i/N` position — the page you are on never disappears from the
 * strip, and Tab / Shift+Tab still reach every page.
 */
function settingsTabsView(pages: readonly SettingsPageModel[], columns: number, activeIndex: number): SettingsTabsView {
  const titles = pages.map(settingsPageTitle)
  const budget = Math.floor((columns - titles.length * 2) / Math.max(1, titles.length))
  if (budget >= 1) {
    return { indexes: pages.map((_, index) => index), labels: titles.map(title => truncateWidth(title, budget)), compact: false }
  }
  return { indexes: [activeIndex], labels: [truncateWidth(titles[activeIndex] ?? '', Math.max(1, columns - 6))], compact: true }
}

/** One page tab: a reverse block when active, dim (or hovered) otherwise. */
function PageTab({ label, active, onSelect }: {
  label: string
  active: boolean
  onSelect?: () => void
}): React.ReactNode {
  const [hovered, setHovered] = React.useState(false)
  return (
    <Box
      flexShrink={0}
      onClick={onSelect}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {active
        ? <Text color="remember" bold inverse>{` ${label} `}</Text>
        : <Text dimColor={!hovered}>{` ${label} `}</Text>}
    </Box>
  )
}

/**
 * Pad a glyph to a fixed display width.
 *
 * CJK terminal fonts commonly render symbols like `❯`/`✓` (U+276F/U+2713)
 * a full cell wide where Latin fonts render them narrow — a marker column
 * built on raw characters then shifts every row's content by one cell when
 * the focused glyph swaps in. Padding with `stringWidth` (display columns,
 * not string length) pins the column to `cols` cells on either font, so
 * rows never move when focus changes.
 */
function padTo(glyph: string, cols: number): string {
  const width = stringWidth(glyph)
  return width >= cols ? glyph : glyph + ' '.repeat(cols - width)
}

/**
 * One editable field row. Always exactly one line tall — the value column
 * stays flush right (badges attach to its left), and the field's hint lives
 * in the bottom help bar instead of a second row, so moving the focus never
 * reflows the list. 行高亮背景由外层 CardRow 负责，本组件只管文字与 chip。
 */
function FieldRow({
  label,
  kind,
  value,
  selectLabel,
  focused,
  editing,
  invalid,
  staged,
  onClick,
  onMouseEnter,
}: {
  label: string
  kind: TuiSettingsFieldKind
  value: string
  /** select 字段当前值对应的本地化选项文案（值非空且命中选项时提供）。 */
  selectLabel?: string
  focused: boolean
  editing: boolean
  invalid: boolean
  staged: boolean
  onClick?: () => void
  onMouseEnter?: () => void
}): React.ReactNode {
  const booleanChip = kind === 'boolean' && (value === 'true' || value === 'false')
  return (
    <Box
      flexDirection="row"
      height={1}
      flexShrink={0}
      overflow="hidden"
      onClick={onClick}
      onMouseEnter={onMouseEnter}
    >
      <Text color={focused ? 'suggestion' : undefined}>{focused ? padTo(POINTER, 2) : '  '}</Text>
      <Text bold={focused}>{label}</Text>
      <Box flexGrow={1} />
      {invalid && <Text color="error">{t('settings-field-invalid')} </Text>}
      {staged && !editing && <Text color="suggestion">* </Text>}
      {booleanChip ? (
        <Text color={value === 'true' ? 'success' : 'inactive'}>
          {value === 'true' ? `[${padTo(TICK, 2)}]` : '[  ]'}
        </Text>
      ) : selectLabel !== undefined ? (
        // chip 右缘 = › 字符本身，恒贴右（flex spacer 向左吸收字体宽度差）；
        // 两侧各一个字面空格，任何字体下 chevron 与文案的间隙一致。
        <Text>
          <Text color={focused ? 'suggestion' : 'subtle'}>{'‹ '}</Text>
          <Text color={focused ? 'suggestion' : undefined}>{selectLabel}</Text>
          <Text color={focused ? 'suggestion' : 'subtle'}>{' ›'}</Text>
        </Text>
      ) : (
        <Text color={editing || focused ? 'suggestion' : undefined} dimColor={!focused && !editing && value === ''}>
          {value}
        </Text>
      )}
    </Box>
  )
}

/**
 * One checkbox row of the sidePanel.panels picker: `❯ [✓] ≡ Todo  描述…`.
 * Checked derives from the stored comma string; the registry supplies icon,
 * title and the one-line description. Always exactly one line — title and
 * description are truncated against the card width (CardTop's ladder: drop
 * the description first, then clamp the title) so focusing never reflows.
 */
function PanelToggleRow({
  checked,
  icon,
  title,
  description,
  focused,
  columns,
  onClick,
  onMouseEnter,
}: {
  checked: boolean
  icon: string
  title: string
  description: string
  focused: boolean
  columns: number
  onClick?: () => void
  onMouseEnter?: () => void
}): React.ReactNode {
  // Content column: card borders (2) + CardRow padding (2); fixed prefix:
  // pointer gutter (2) + checkbox (4) + icon + space (2).
  const available = Math.max(12, columns - 4 - 8)
  let titleText = title
  if (stringWidth(titleText) > available - 8) titleText = truncateWidth(titleText, Math.max(4, available - 8))
  const descBudget = available - stringWidth(titleText) - 2
  const descText = description === '' || descBudget < 6 ? '' : truncateWidth(description, descBudget)
  return (
    <Box
      flexDirection="row"
      height={1}
      flexShrink={0}
      overflow="hidden"
      onClick={onClick}
      onMouseEnter={onMouseEnter}
    >
      <Text color={focused ? 'suggestion' : undefined}>{focused ? padTo(POINTER, 2) : '  '}</Text>
      <Text color={checked ? 'success' : 'inactive'}>{checked ? `[${padTo(TICK, 2)}] ` : '[  ] '}</Text>
      <Text bold={focused}>{icon} </Text>
      <Text bold={focused}>{titleText}</Text>
      {descText !== '' && <Text dimColor>{`  ${descText}`}</Text>}
    </Box>
  )
}

/** The picker's non-focusable title row — the inline-group header style. */
function PanelListHeaderRow({ title }: { title: string }): React.ReactNode {
  return (
    <Box flexDirection="row" height={1} flexShrink={0} overflow="hidden">
      <Text dimColor>{'  '}{title}</Text>
    </Box>
  )
}

/** A group navigation row — opens the group's subpage on Enter/click. */
function GroupRow({
  title,
  focused,
  onClick,
  onMouseEnter,
}: {
  title: string
  focused: boolean
  onClick?: () => void
  onMouseEnter?: () => void
}): React.ReactNode {
  return (
    <Box
      flexDirection="row"
      height={1}
      flexShrink={0}
      overflow="hidden"
      onClick={onClick}
      onMouseEnter={onMouseEnter}
    >
      <Text color={focused ? 'suggestion' : undefined}>{focused ? padTo(POINTER, 2) : '  '}</Text>
      <Text bold={focused}>{title}</Text>
      <Box flexGrow={1} />
      {/* 右缘 = › 本身，恒贴右；宽度差由 flex spacer 向左吸收。 */}
      <Text color={focused ? 'suggestion' : 'subtle'}>{'›'}</Text>
    </Box>
  )
}

/**
 * A non-focusable topic header on the root page — the inline twin of
 * GroupRow: it names the run of fields below it instead of hiding them
 * on a subpage. One line, dim, indented to the label column so the rows
 * below keep their pointer gutter and value chips aligned.
 */
function GroupHeaderRow({ title }: { title: string }): React.ReactNode {
  return (
    <Box flexDirection="row" height={1} flexShrink={0} overflow="hidden">
      <Text dimColor>{'  '}{title}</Text>
    </Box>
  )
}

/** 区块卡片的边框色（沿用输入框的 panel 边框 token）。 */
const CARD_BORDER: keyof Theme = 'promptBorder'

/**
 * 区块卡片的顶边：`╭─ 标题 (副标题) ────── [徽章] ╮`。
 *
 * 标题用区块主题色加粗、徽章保留各自的语义色（未保存/重启/失败），其余
 * 边框线用卡片边框色。宽度按 stringWidth 精确计算（CJK 标题占 2 格），
 * 极窄终端依次退化：先丢副标题、再丢徽章、最后截断标题。
 */
function CardTop({
  title,
  subtitle,
  badges,
  columns,
  color = CARD_BORDER,
}: {
  title: string
  subtitle?: string
  badges: readonly { text: string; color: keyof Theme }[]
  columns: number
  color?: keyof Theme
}): React.ReactNode {
  const subtitleText = subtitle === undefined ? '' : ` (${subtitle})`
  let showSubtitle = subtitleText !== ''
  let showBadges = badges.length > 0
  let titleText = title
  const badgesWidth = badges.reduce((sum, badge) => sum + stringWidth(`[${badge.text}]`), 0) + Math.max(0, badges.length - 1)
  // 布局：'╭─ ' + 标题 + 副标题 + ' ' + 虚线 + [' ' + 徽章 + ' '] + '╮'
  const used = (titleWidth: number, withSubtitle: boolean, withBadges: boolean): number =>
    5 + titleWidth + (withSubtitle ? stringWidth(subtitleText) : 0) + (withBadges ? 2 + badgesWidth : 0)
  if (used(stringWidth(titleText), showSubtitle, showBadges) + 1 > columns && showSubtitle) showSubtitle = false
  if (used(stringWidth(titleText), showSubtitle, showBadges) + 1 > columns && showBadges) showBadges = false
  if (used(stringWidth(titleText), showSubtitle, showBadges) + 1 > columns) {
    titleText = truncateWidth(titleText, Math.max(4, columns - 6 - (showSubtitle ? stringWidth(subtitleText) : 0) - (showBadges ? 2 + badgesWidth : 0)))
  }
  const dashes = Math.max(0, columns - used(stringWidth(titleText), showSubtitle, showBadges))
  return (
    <Box flexDirection="row" height={1} flexShrink={0} overflow="hidden">
      <Text color={color}>{'╭─ '}</Text>
      <Text bold color="permission">{titleText}</Text>
      {showSubtitle && <Text dimColor>{subtitleText}</Text>}
      <Text color={color}>{` ${'─'.repeat(dashes)}`}</Text>
      {showBadges && (
        <>
          <Text color={color}>{' '}</Text>
          {badges.map((badge, index) => (
            <React.Fragment key={index}>
              {index > 0 && <Text color={color}>{' '}</Text>}
              <Text color={badge.color}>{`[${badge.text}]`}</Text>
            </React.Fragment>
          ))}
          <Text color={color}>{' '}</Text>
        </>
      )}
      <Text color={color}>{'╮'}</Text>
    </Box>
  )
}

/** 区块卡片的底边：`╰──────╯`。 */
function CardBottom({ columns, color = CARD_BORDER }: { columns: number; color?: keyof Theme }): React.ReactNode {
  return (
    <Text color={color} wrap="truncate-end">
      {`╰${'─'.repeat(Math.max(0, columns - 2))}╯`}
    </Text>
  )
}

/**
 * 卡片内一行：`│` 左右边框 + 内容区。聚焦行的高亮背景涂在内容区上
 * （padding 也在背景内），边框线本身不吃高亮——高亮条正好嵌在两道
 * 竖线之间。行内容恒 1 行，与窗口化滚动逐行兼容（SuggestionCard 同族）。
 */
function CardRow({
  children,
  highlight,
  color = CARD_BORDER,
}: {
  children: React.ReactNode
  highlight?: boolean
  color?: keyof Theme
}): React.ReactNode {
  return (
    <Box flexDirection="row" height={1} flexShrink={0} overflow="hidden">
      <Text color={color}>│</Text>
      <Box
        flexDirection="column"
        flexGrow={1}
        minWidth={0}
        paddingX={1}
        backgroundColor={highlight === true ? 'selectionBg' : undefined}
      >
        {children}
      </Box>
      <Text color={color}>│</Text>
    </Box>
  )
}

/** Stable empty default: a settings screen opened without the live registry
 *  (tests, non-Chat hosts) still renders the field list, just empty. */
const NO_STATUS_FIELDS: readonly TuiStatusFieldEntry[] = Object.freeze([])

/**
 * The settings screen — `/settings` as a screen of its own (issue #165).
 *
 * The TUI owns only presentation here: plugin-declared sections from the
 * `tuiSettingsSections` seam render as editable forms; every write goes back
 * through the dsh settings service (revision-fenced `mutate` path ops) or the
 * credentials seam (secret fields, blank-until-typed).
 *
 * Edits auto-save: toggling a boolean/select writes on the spot, confirming a
 * text draft writes on Enter, and Esc just leaves — there is no save key and
 * nothing to discard. The SettingsForm still stages drafts under the hood (its
 * snapshot save keeps rapid successive edits serialized; see
 * settingsEditor.ts), so the brief in-flight window and a failed save keep
 * their `*` / badge feedback.
 */
export function Settings({
  channel,
  onClose,
  statusFields = NO_STATUS_FIELDS,
}: {
  channel: Channel
  onClose: () => void
  /** Live plugin footer fields (`tuiStatus.setField`) the picker enumerates.
   *  Chat already subscribes to the same store and hands the snapshot down. */
  statusFields?: readonly TuiStatusFieldEntry[]
}): React.ReactNode {
  // Explicit terminal size (not flexGrow) — the same rule the full-screen
  // session views follow inside the alternate screen's fixed-height box.
  const { columns, rows } = useTerminalSize()
  // Render-boundary hygiene for field rows: staged drafts and stored raw
  // values stay untouched internally for parsing/writes, while every rendered
  // value strips ANSI/OSC, flattens control bytes/newlines and caps cells.
  const fieldDisplayCells = Math.max(8, columns - 10)
  const labelCells = (label: string): number => Math.max(8, columns - 12 - stringWidth(label))
  const safeLine = (text: string, maxCells = fieldDisplayCells): string => capCells(flattenPasteInline(text), Math.max(8, maxCells))
  const safeLabel = (text: string, maxCells = fieldDisplayCells): string => cleanRenderText(text, Math.max(8, maxCells))
  // channel caches the host — a fresh object per call would re-fire the
  // host-keyed effects below on every render (an endless render loop).
  const host = channel.settingsHost()
  const [namespaces, setNamespaces] = React.useState(() => host?.listNamespaces() ?? [])
  const [registeredSections, setSections] = React.useState(() => channel.settingsSections())
  const routeKey = React.useMemo(() => Symbol('effort catalog'), [
    channel.sessionRef?.backendId, channel.sessionRef?.sessionId, channel.agentBindingGeneration,
    channel.agentId, channel.provider, channel.model, JSON.stringify(channel.effortLevels),
    channel.backendCapabilities?.backendId, channel.backendCapabilities?.effort, getLang(),
  ])
  const [effortCatalog, setEffortCatalog] = React.useState<{ key: symbol; options: readonly TuiSettingsFieldOption[] }>()
  // A stable getter lets already-staged forms validate against the latest
  // route without dropping their unrelated drafts or retaining old tiers.
  const effortOptions = React.useRef<readonly TuiSettingsFieldOption[]>([])
  effortOptions.current = effortCatalog?.key === routeKey ? effortCatalog.options : []
  const sections = React.useMemo(() => registeredSections.map(section => ({
    ...section,
    fields: section.fields.map(field => field.optionsSource !== 'effort' ? field : {
      ...field,
      get options() { return [...(field.options ?? []).filter(option => option.value === 'auto'), ...effortOptions.current] },
    }),
  })), [registeredSections])
  const needsEfforts = registeredSections.some(section => section.fields.some(field => field.optionsSource === 'effort'))
  React.useEffect(() => {
    if (!needsEfforts || typeof channel.listEfforts !== 'function') return
    let current = true
    const provider = channel.provider
    const model = channel.model
    void channel.listEfforts({ provider, model }).then(result => {
      if (!current) return
      setEffortCatalog({ key: routeKey, options: result.efforts.filter(effort => effort.id !== 'auto').map(effort => ({ value: effort.id, label: effort.name })) })
    }).catch(() => {
      if (current) setEffortCatalog({ key: routeKey, options: [] })
    })
    return () => { current = false }
  }, [channel, routeKey, needsEfforts])
  const [mode, setMode] = React.useState<SettingsMode>('list')
  const [editing, setEditing] = React.useState<EditingState | null>(null)
  const [activeGroup, setActiveGroup] = React.useState<ActiveGroup | null>(null)
  const [focusIndex, setFocusIndex] = React.useState(0)
  /** Selected page id; undefined = the first page (settings page ids are
   *  stable across renders, so focus can be remembered per page). */
  const [activePageId, setActivePageId] = React.useState<string | undefined>(undefined)
  const pageFocusRef = React.useRef(new Map<string, number>())
  const [notice, setNotice] = React.useState<{ text: string; tone: 'error' | 'success' } | undefined>(undefined)
  /** Configured status of every secret field's credential ref. */
  const [secrets, setSecrets] = React.useState<ReadonlyMap<string, boolean>>(new Map())
  /** First line of the windowed entry list (focus-follow scrolling). */
  const [windowStart, setWindowStart] = React.useState(0)
  /** Repaint after a form mutation — staged drafts live in the (React-free)
   *  SettingsForm, so editing one changes no React state by itself. */
  const [, bump] = React.useReducer((count: number) => count + 1, 0)
  React.useEffect(() => typeof channel.subscribe === 'function' ? channel.subscribe(bump) : undefined, [channel])
  /** Async save completions must not touch state after the screen closes. */
  const mountedRef = React.useRef(true)
  React.useEffect(() => () => {
    mountedRef.current = false
  }, [])

  React.useEffect(() => channel.subscribeSettingsSections(() => {
    setSections(channel.settingsSections())
    // A dynamically registered slot card can arrive together with its
    // settings namespace; refresh both so the new card is editable at once.
    setNamespaces(host?.listNamespaces() ?? [])
  }), [channel, host])

  // One form per section card (`id ?? ns`): host-assembled cards (e.g. the
  // recap card) may share a namespace whose registered section owns the rest.
  // A fresh namespace view replaces the form only while it holds no edits —
  // replacing a dirty form would discard the drafts the user is still typing.
  const formsRef = React.useRef(new Map<string, SettingsForm>())
  const forms = new Map<string, SettingsForm>()
  if (host !== undefined) {
    for (const section of sections) {
      const key = sectionKey(section)
      const view = namespaces.find(entry => entry.ns === section.ns)
      const kept = formsRef.current.get(key)
      const reuse = kept !== undefined && (kept.namespace === view || kept.shell().dirty)
      const form = reuse ? kept : new SettingsForm(host, view, section.fields)
      // An async catalog can change a reused form's options/parse closures;
      // keep its validation in step with the rendered section fields.
      if (kept !== undefined && reuse) form.syncFields(section.fields)
      forms.set(key, form)
    }
  }
  formsRef.current = forms
  const sectionByKey = new Map(sections.map(section => [sectionKey(section), section] as const))
  const namespaceOfKey = (key: string): string => sectionByKey.get(key)?.ns ?? key

  const refresh = (): void => {
    setNamespaces(host?.listNamespaces() ?? [])
    setSections(channel.settingsSections())
  }

  // Secret fields report only configured/unconfigured; resolve each ref once
  // per section-list change (and after every save, which may have set one).
  const [secretProbe, setSecretProbe] = React.useState(0)
  React.useEffect(() => {
    if (host === undefined) return
    let stale = false
    const pending = sections.flatMap(section =>
      section.fields
        .filter((field): field is TuiSettingsField & { secret: { ref: string } } => field.secret !== undefined)
        .map(async field => [`${sectionKey(section)}:${field.path.join('.')}`, await host.credentialConfigured(field.secret.ref)] as const),
    )
    void Promise.all(pending).then(entries => {
      if (!stale && mountedRef.current) setSecrets(new Map(entries))
    })
    return () => {
      stale = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, sections, secretProbe])

  // Top-level pages (tabs): sections without a declared page share the
  // default "general" page; the strip only appears once something declares
  // a page of its own.
  const pages = React.useMemo(() => settingsPages(sections), [sections])
  const activePageIndex = Math.max(0, pages.findIndex(page => page.id === activePageId))
  const activePage = pages[activePageIndex]
  React.useEffect(() => {
    if (activePageId !== undefined && !pages.some(page => page.id === activePageId)) setActivePageId(undefined)
  }, [activePageId, pages])

  const activeSection = activeGroup === null ? undefined : sections.find(section => sectionKey(section) === activeGroup.sectionKey)
  const activeGroupSpec = activeSection?.groups?.find(group => group.id === activeGroup?.id)
  const inGroup = activeSection !== undefined && activeGroupSpec !== undefined
  React.useEffect(() => {
    if (activeGroup !== null && activeGroupSpec === undefined) {
      setActiveGroup(null)
      setFocusIndex(0)
      setWindowStart(0)
    }
  }, [activeGroup, activeGroupSpec])

  /** Live panel registry: builtin + plugin:panel entries, re-rendered on
   *  register/unregister (a plugin landing mid-session adds its row on the
   *  open screen — the list is never a frozen snapshot). */
  const panelEntries = React.useSyncExternalStore(panelStore.subscribe, () => panelStore.list())
  /** Registered ids in registry order — the `*` resolver's input (also what
   *  the toggle materializes an explicit list from). */
  const registeredPanelIds = React.useMemo(
    () => panelEntries.map(entry => entry.definition.id),
    [panelEntries],
  )
  /** Temporary panels this run is hiding (#1695): session state the stored
   *  value cannot name, so the picker reads it from its own store. */
  const hiddenTemporaryPanelIds = React.useSyncExternalStore(
    subscribeHiddenTemporarySidePanels,
    getHiddenTemporarySidePanels,
  )

  /**
   * Checkbox rows of one picker field, always in the **documented default
   * order** — the order `sidePanel.panels` ships with — so the list never
   * reshuffles when the stored value changes or a plugin registers: built-ins
   * by `DEFAULT_SIDE_PANEL_IDS`, then plugin panels in registry order. Checked
   * derives from the same resolver the PanelBar uses, so `*` (the default)
   * shows every registered panel — plugin panels included — as checked. An
   * explicit list's own order stays user data for the PanelBar and the
   * advanced row; a well-formed id nothing claims yet stays as a checked
   * placeholder at the tail (the extension story: tick a future id now, the
   * plugin claims it later).
   */
  const panelPickerRows = (key: string, field: TuiSettingsField): { id: string; checked: boolean }[] => {
    const parsed = parseSidePanelPanels(forms.get(key)?.field(field).text ?? '')
    // `*` (and a hand-edited value the store folds to it) checks every
    // registered panel; an explicit list checks exactly its own ids. The
    // comparison is in persisted form, so a verified `component:` selection
    // and a stale bare actN stay two separate rows.
    const storedIds = parsed.mode === 'list' ? parsed.ids : undefined
    const rows = panelRowIds(registeredPanelIds).map(({ id, runtimeId }) => ({
      id,
      checked: isTemporarySidePanelId(runtimeId)
        ? !hiddenTemporaryPanelIds.includes(runtimeId)
        : storedIds === undefined || storedIds.includes(id),
    }))
    if (storedIds !== undefined) {
      const claimed = new Set(rows.map(row => row.id))
      for (const id of storedIds) {
        if (!claimed.has(id)) rows.push({ id, checked: true })
      }
    }
    return rows
  }

  /** Focusable entries one field contributes — a picker field fans out into
   *  its checkbox rows plus the advanced row, in the exact order the renderer
   *  below lays them out (the focus list and the layout share this order). */
  const fieldEntries = (section: TuiSettingsSection, field: TuiSettingsField): FocusEntry[] => {
    const key = sectionKey(section)
    const ns = section.ns
    if (isFieldListField(ns, field)) {
      const text = forms.get(key)?.field(field).text ?? ''
      return [
        ...pluginFieldGroups(text, statusFields).flatMap(group =>
          group.rows.map(row => ({ kind: 'fieldToggle' as const, sectionKey: key, field, fieldKey: row.key }))),
        { kind: 'fieldAdvanced' as const, sectionKey: key, field },
      ]
    }
    if (!isPanelListField(ns, field)) return [{ kind: 'field', sectionKey: key, field }]
    return [
      ...panelPickerRows(key, field).map(row => ({ kind: 'panelToggle' as const, sectionKey: key, field, panelId: row.id })),
      { kind: 'panelAdvanced' as const, sectionKey: key, field },
    ]
  }

  /** Focusable rows in display order for the current page. */
  const focusable: FocusEntry[] = activeSection !== undefined && activeGroupSpec !== undefined
    ? activeSection.fields
      .filter(field => field.group === activeGroupSpec.id)
      .flatMap(field => fieldEntries(activeSection, field))
    : (activePage?.sections ?? []).flatMap(section => rootRowsFor(section).flatMap((row): FocusEntry[] => {
      if (row.kind === 'field') return fieldEntries(section, row.field)
      if (row.kind === 'page') return [{ kind: 'group', sectionKey: sectionKey(section), group: row.group }]
      return []
    }))
  const effFocus = Math.min(focusIndex, Math.max(0, focusable.length - 1))
  const focused = focusable.length === 0 ? undefined : focusable[effFocus]

  /** Switch the visible page: remember this page's focus, drop a group
   *  subpage (its section lives on the page we are leaving), and restore the
   *  target page's last focus. */
  const switchPage = (id: string): void => {
    if (id === activePage?.id) return
    // A group subpage's focus index is local to that subpage; recording it as
    // the page's root focus would land on an unrelated row when the page comes
    // back. The root focus was captured when the group row was activated.
    if (activePage !== undefined && !inGroup) pageFocusRef.current.set(activePage.id, effFocus)
    setActivePageId(id)
    setActiveGroup(null)
    setMode('list')
    setEditing(null)
    setFocusIndex(pageFocusRef.current.get(id) ?? 0)
    setWindowStart(0)
  }

  /**
   * Save a section's staged edits right now (auto-save: every confirmed edit
   * writes immediately — no manual save key, Esc just leaves). A save already
   * in flight chains: the pending marker re-runs the save once it settles, and
   * the editor's snapshot semantics keep drafts staged mid-flight alive, so
   * rapid toggles serialize instead of racing the revision fence.
   */
  const pendingSaveRef = React.useRef(new Set<string>())
  const saveSoon = (key: string): void => {
    const form = formsRef.current.get(key)
    if (form === undefined || !form.available || form.shell().invalid || !form.shell().dirty) return
    if (form.saving) {
      pendingSaveRef.current.add(key)
      return
    }
    void form.save().then(ok => {
      if (!mountedRef.current) return
      const ns = form.namespace?.ns ?? key
      if (ok) {
        setNotice({ text: t('settings-saved', { ns }), tone: 'success' })
        refresh()
        setSecretProbe(count => count + 1)
      } else {
        // A guarded rejection (e.g. a reserved credential ref) carries its
        // own explanation; only unexplained failures fall back to the
        // generic message.
        const failureMessage = form.shell().failureMessage
        setNotice({ text: failureMessage ?? t('settings-save-failed', { ns }), tone: 'error' })
      }
      if (pendingSaveRef.current.delete(key)) {
        const next = formsRef.current.get(key)
        if (next !== undefined && next.shell().dirty) saveSoon(key)
      }
    })
  }

  /**
   * Cycle a boolean/select field (or any options-bearing field) and save
   * the change immediately. ←/→ and Enter/click all route here; arrow
   * direction selects the step, Enter/click keep the historical forward
   * step (wrap-around). A value outside the options (a custom text spec
   * such as the page-margin `3x1`) sits before the first option for →
   * and after the last for ←, so either arrow re-enters the preset cycle
   * from the natural end.
   */
  const cycleField = (key: string, field: TuiSettingsField, direction: 1 | -1 = 1): void => {
    const form = forms.get(key)
    if (form === undefined || !form.available) return
    const current = form.field(field).text
    if (field.kind === 'boolean') {
      form.edit(field, current === 'true' ? 'false' : 'true')
    } else {
      const options = field.options ?? []
      if (options.length === 0) return
      const index = options.findIndex(option => option.value === current)
      const size = options.length
      const next = options[(((index + direction) % size) + size) % size]
      form.edit(field, next?.value ?? options[0]?.value ?? '')
    }
    bump()
    saveSoon(key)
  }

  /**
   * Tick/untick one panel id. Under `*` (the default) the effective list is
   * materialized first — default order plus every registered panel, plugin
   * panels included — so one toggle writes the whole explicit list instead of
   * silently dropping the ids the stored text never mentioned. On an explicit
   * list, ids keep their relative order (PanelBar order is user data), and a
   * new tick goes back to the position its row occupies in the fixed default
   * order instead of being appended to the tail; unticking removes. An empty
   * selection is refused: `''` means "use the default `*`", so writing it
   * would silently re-enable every panel. A temporary row never reaches the
   * stored value at all — it toggles this run's visibility (see above).
   */
  const togglePanel = (key: string, field: TuiSettingsField, panelId: string): void => {
    const form = forms.get(key)
    if (form === undefined || !form.available) return
    // A temporary panel has no durable identity: its row moves this run's
    // visibility only, never the stored value (#1695).
    if (isTemporarySidePanelId(panelId) && panelStore.get(panelId) !== undefined) {
      const hide = !hiddenTemporaryPanelIds.includes(panelId)
      const text = form.field(field).text
      if (hide && resolveSidePanelIds(text, registeredPanelIds, [...hiddenTemporaryPanelIds, panelId]).length === 0) {
        setNotice({ text: t('settings-panels-min-one'), tone: 'error' })
        return
      }
      setTemporarySidePanelHidden(panelId, hide)
      bump()
      return
    }
    const current = panelMaterializedIds(form.field(field).text, registeredPanelIds)
    const next = current.includes(panelId)
      ? current.filter(id => id !== panelId)
      : insertAtDefaultPosition(current, panelId, registeredPanelIds)
    if (next.length === 0) {
      setNotice({ text: t('settings-panels-min-one'), tone: 'error' })
      return
    }
    form.edit(field, next.join(','))
    bump()
    saveSoon(key)
  }

  /**
   * Tick/untick one plugin footer field. The stored string keeps its exact
   * semantics: keys already listed keep their relative order, a new tick
   * appends to its slot group's end, unticking removes. `''` (none) is a
   * legal outcome here — the picker has no "at least one" rule.
   */
  const togglePluginField = (sectionKeyValue: string, field: TuiSettingsField, fieldKey: string): void => {
    const form = forms.get(sectionKeyValue)
    if (form === undefined || !form.available) return
    form.edit(field, togglePluginFieldText(form.field(field).text, statusFields, fieldKey))
    bump()
    saveSoon(sectionKeyValue)
  }

  /**
   * Activate one focusable entry — the keyboard Enter path, shared with the
   * mouse click. Groups open their subpage; picker checkbox rows toggle their
   * panel; boolean/select fields cycle their value; text/secret fields (and
   * the picker's advanced row) enter the edit mode.
   */
  const activateEntry = (entry: FocusEntry): void => {
    if (entry.kind === 'group') {
      // Remember the page root focus before the subpage resets it, so a page
      // switch from inside the group returns to this row.
      if (activePage !== undefined) pageFocusRef.current.set(activePage.id, effFocus)
      setActiveGroup({ sectionKey: entry.sectionKey, id: entry.group.id })
      setFocusIndex(0)
      setWindowStart(0)
      return
    }
    if (entry.kind === 'panelToggle') {
      togglePanel(entry.sectionKey, entry.field, entry.panelId)
      return
    }
    if (entry.kind === 'fieldToggle') {
      togglePluginField(entry.sectionKey, entry.field, entry.fieldKey)
      return
    }
    const form = forms.get(entry.sectionKey)
    if (form === undefined || !form.available) return
    if (entry.kind === 'field' && (entry.field.kind === 'boolean' || entry.field.kind === 'select')) {
      cycleField(entry.sectionKey, entry.field)
    } else {
      const text = form.field(entry.field).text
      const ns = namespaceOfKey(entry.sectionKey)
      const draft = isPanelListField(ns, entry.field)
        ? panelDraft(text, registeredPanelIds)
        : isFieldListField(ns, entry.field) ? pluginFieldDraft(text, statusFields) : text
      setEditing({ sectionKey: entry.sectionKey, field: entry.field, draft, initialDraft: draft })
      setMode('edit')
    }
  }

  /** Mouse wheel moves the focus (the window is focus-follow, so moving the
   *  focus IS scrolling); the edit mode keeps the keyboard as sole owner. */
  const handleWheel = (event: WheelEvent): void => {
    if (mode === 'edit') return
    const direction = event.deltaY >= 0 ? 1 : -1
    setFocusIndex(previous =>
      Math.min(Math.max(0, focusable.length - 1), Math.max(0, previous + direction)),
    )
  }

  useInput((input, key) => {
    if (mode === 'edit' && editing !== null) {
      if (isPlainReturn(key)) {
        // Confirm the draft: an invalid value keeps the editor open with the
        // error badge and a toast; a valid one saves immediately (auto-save).
        const form = forms.get(editing.sectionKey)
        if (form !== undefined) {
          const ns = namespaceOfKey(editing.sectionKey)
          // Keep rejected panel drafts out of the form: its checkbox helpers
          // interpret an invalid value as `*`, so Esc must leave the last
          // valid selection intact for the next toggle.
          if (isPanelListField(ns, editing.field) && parseSidePanelPanels(editing.draft).mode === 'invalid') {
            setEditing({ ...editing, invalid: true })
            setNotice({ text: t('settings-field-invalid'), tone: 'error' })
            return
          }
          form.edit(
            editing.field,
            isPanelListField(ns, editing.field)
              ? panelCommit(form.field(editing.field).text, editing.draft, editing.initialDraft)
              : isFieldListField(ns, editing.field)
                ? pluginFieldCommit(form.field(editing.field).text, editing.draft, statusFields)
                : editing.draft,
          )
          if (form.field(editing.field).invalid) {
            setNotice({ text: t('settings-field-invalid'), tone: 'error' })
            bump()
            return
          }
          bump()
          setMode('list')
          setEditing(null)
          saveSoon(editing.sectionKey)
        }
      } else if (key.escape) {
        setMode('list')
        setEditing(null)
      } else if (key.backspace || key.delete) {
        setEditing(state => state === null ? null : { ...state, draft: state.draft.slice(0, -1) })
      } else if (!isMod(key) && !key.meta && !key.super && input && !key.return) {
        // Only real characters reach the draft (see the supervisor's filter).
        const typed = input.replace(/\p{Cc}/gu, '')
        if (typed.length > 0) {
          setEditing(state => state === null ? null : { ...state, draft: state.draft + typed })
        }
      }
      return
    }

    if (key.upArrow) {
      setFocusIndex(Math.max(0, effFocus - 1))
    } else if (key.downArrow) {
      setFocusIndex(Math.min(Math.max(0, focusable.length - 1), effFocus + 1))
    } else if (key.tab) {
      // Tab / Shift+Tab walk the page tabs; the arrows keep the field focus.
      // Editing owns the keyboard, so this only runs in list mode.
      if (pages.length > 1) {
        const step = key.shift ? -1 : 1
        const next = pages[(activePageIndex + step + pages.length) % pages.length]
        if (next !== undefined) switchPage(next.id)
      }
    } else if (key.leftArrow || key.rightArrow) {
      // ←/→ cycle an options-bearing field (select rows and hybrid
      // text-with-options rows such as the page margin presets). Rows
      // without options ignore the arrows; boolean rows keep Enter as
      // their only toggle.
      if (focused !== undefined && focused.kind === 'field') {
        const field = focused.field
        if ((field.options?.length ?? 0) > 0) {
          cycleField(focused.sectionKey, field, key.rightArrow === true ? 1 : -1)
        }
      }
    } else if (isPlainReturn(key) && focused !== undefined) {
      activateEntry(focused)
    } else if (key.escape) {
      if (activeGroupSpec !== undefined) {
        // Group navigation only unwinds the page; edits save as they land.
        setActiveGroup(null)
        setFocusIndex(0)
        setWindowStart(0)
        return
      }
      // Auto-save means there is nothing left to discard: Esc leaves. A save
      // still in flight was already dispatched — it settles on its own.
      onClose()
    }
  })

  const renderField = (section: TuiSettingsSection, field: TuiSettingsField, focus: number): React.ReactNode => {
    const key = sectionKey(section)
    const ns = section.ns
    const form = forms.get(key)
    const state = form?.field(field) ?? { text: '', overridden: false, invalid: false }
    const isFocused = focused?.kind === 'field' && focused.sectionKey === key && focused.field === field
    const isEditing = isFocused && mode === 'edit' && editing !== null
    const label = pick(field.label, field.descriptions)
    const valueCells = labelCells(label)
    // 鼠标：编辑态整屏不响应（草稿由键盘独占，防误触抢焦点）；列表态
    // 悬停即移动焦点（lazygit 语义——焦点就是选中），点击 = 焦点 + 该行
    // 的 Enter 动作（boolean/select 循环值，文本/secret 进编辑态）。
    const rowEvents =
      mode === 'edit'
        ? undefined
        : {
            onClick: (): void => {
              setFocusIndex(focus)
              activateEntry({ kind: 'field', sectionKey: key, field })
            },
            onMouseEnter: (): void => {
              setFocusIndex(focus)
            },
          }

    let value: string
    if (field.secret !== undefined) {
      const configured = secrets.get(`${key}:${field.path.join('.')}`) === true
      if (isEditing) {
        value = '•'.repeat(editing?.draft.length ?? 0) + '▌'
      } else if (state.text !== '') {
        value = `${'•'.repeat(state.text.length)} ${t('settings-secret-staged')}`
      } else {
        value = configured ? t('settings-secret-set') : t('settings-secret-unset')
      }
    } else if (isEditing) {
      value = `${safeLine(editing?.draft ?? '', valueCells)}▌`
    } else if (state.text === '') {
      value = t('settings-field-empty')
    } else {
      value = safeLine(state.text, valueCells)
    }

    // Options-bearing values render as chips: use the option's localized
    // label ('zh' → '常规') instead of the stored raw value; a value that
    // matches no option (a custom text spec such as `3x1`) falls back to
    // the raw text. Only when not editing and the value is non-empty.
    // An empty option value is a real choice (e.g. an auxiliary default),
    // so match options even when the draft is empty; a stored value outside
    // the list still renders verbatim as before.
    const hasOptions = field.kind === 'select' || (field.options?.length ?? 0) > 0
    const selectedOption = field.options?.find(entry => entry.value === state.text)
    const safeStateText = safeLine(state.text, valueCells)
    const selectLabel = hasOptions && !isEditing
      ? selectedOption !== undefined
        ? safeLabel(pick(selectedOption.label, selectedOption.descriptions), valueCells) || (safeStateText !== '' ? safeStateText : undefined)
        : state.text !== '' ? (safeStateText !== '' ? safeStateText : undefined) : undefined
      : undefined

    return (
      <FieldRow
        label={label}
        kind={field.kind}
        value={value}
        selectLabel={selectLabel}
        focused={isFocused}
        editing={isEditing}
        invalid={state.invalid}
        staged={form?.isStaged(field) === true}
        onClick={rowEvents?.onClick}
        onMouseEnter={rowEvents?.onMouseEnter}
      />
    )
  }

  // ── Layout: a flat entry list with accounted line heights, windowed so the
  // focused row is always on screen no matter how long the current page gets.
  // Each section renders as a bordered card (╭─ title ─╮ / │ rows │ / ╰──╯);
  // borders are their own entries so windowing can cut a long card anywhere. ─
  const entries: RenderEntry[] = []
  let focusCursor = 0

  /** Badges for a section's form, rendered on the card's top border. */
  const sectionBadges = (section: TuiSettingsSection): { text: string; color: keyof Theme }[] => {
    const form = forms.get(sectionKey(section))
    const view = form?.namespace
    const shell = form?.shell()
    const badges: { text: string; color: keyof Theme }[] = []
    if (view === undefined) badges.push({ text: t('settings-section-unavailable'), color: 'warning' })
    // A fault in the document itself: the broken-file badge names the backup
    // the first save made, so the original settings stay findable.
    if (view?.warning?.id === 'unreadable') badges.push({ text: t('settings-badge-unreadable'), color: 'warning' })
    if (view?.warning?.id === 'recovered') badges.push({ text: t('settings-badge-recovered', { backup: view.warning.backup }), color: 'warning' })
    if (view?.applies === 'restart') badges.push({ text: t('settings-badge-restart'), color: 'warning' })
    if (shell?.dirty === true) badges.push({ text: t('settings-badge-dirty'), color: 'suggestion' })
    if (shell?.saving === true) badges.push({ text: t('settings-badge-saving'), color: 'inactive' })
    if (shell?.failed === true) badges.push({ text: t('settings-badge-failed'), color: 'error' })
    return badges
  }

  /**
   * The picker field's block: a dim title row, one checkbox row per registered
   * panel in the documented default order (built-ins by the order the value
   * ships with, then plugin panels in registry order), the unclaimed
   * placeholders, and the advanced raw-text row. Rows stay one line each, so
   * the focus-follow windowing below needs no special casing.
   */
  const addPanelPicker = (section: TuiSettingsSection, field: TuiSettingsField): void => {
    const key = sectionKey(section)
    const form = forms.get(key)
    const state = form?.field(field) ?? { text: '', overridden: false, invalid: false }
    const registered = new Map(panelEntries.map(entry => [persistentSidePanelId(entry.definition.id), entry]))
    entries.push({
      key: `panel-header:${key}:${field.path.join('.')}`,
      lines: 1,
      node: <CardRow><PanelListHeaderRow title={pick(field.label, field.descriptions)} /></CardRow>,
    })
    for (const row of panelPickerRows(key, field)) {
      const index = focusCursor
      focusCursor += 1
      const isFocused = focused?.kind === 'panelToggle' && focused.sectionKey === key && focused.field === field && focused.panelId === row.id
      const rowEvents = mode === 'edit'
        ? undefined
        : {
            onClick: (): void => {
              setFocusIndex(index)
              togglePanel(key, field, row.id)
            },
            onMouseEnter: (): void => {
              setFocusIndex(index)
            },
          }
      const definition = registered.get(row.id)?.definition
      const title = definition === undefined
        ? row.id
        : definition.titleKey !== undefined
          ? t(definition.titleKey)
          : definition.title ?? row.id
      const descriptionKey = PANEL_DESCRIPTION_KEYS[row.id]
      const description = definition === undefined
        ? t(isLegacyAnonymousSidePanelId(row.id) ? 'settings-panels-legacy-anonymous' : 'settings-panels-unclaimed')
        : isTemporarySidePanelId(row.id)
          ? t('settings-panels-temporary', { n: String(registered.get(row.id)?.registrationId ?? '') })
          : definition.source === 'plugin'
            ? t('settings-panels-plugin', { plugin: definition.pluginId ?? definition.id })
            : descriptionKey !== undefined ? t(descriptionKey) : ''
      entries.push({
        key: `panel-toggle:${key}:${row.id}`,
        lines: 1,
        focus: index,
        node: (
          <CardRow highlight={isFocused}>
            <PanelToggleRow
              checked={row.checked}
              icon={definition?.icon ?? '·'}
              title={title}
              description={description}
              focused={isFocused}
              columns={columns}
              onClick={rowEvents?.onClick}
              onMouseEnter={rowEvents?.onMouseEnter}
            />
          </CardRow>
        ),
      })
    }
    // The advanced escape hatch: the same row/edit/invalid conventions as a
    // text field, seeded with the current raw list (order edits live here).
    const advIndex = focusCursor
    focusCursor += 1
    const advFocused = focused?.kind === 'panelAdvanced' && focused.sectionKey === key && focused.field === field
    const advEditing = advFocused && mode === 'edit' && editing !== null
    const advLabel = t('settings-panels-advanced')
    const advCells = labelCells(advLabel)
    const advEvents = mode === 'edit'
      ? undefined
      : {
          onClick: (): void => {
            setFocusIndex(advIndex)
            activateEntry({ kind: 'panelAdvanced', sectionKey: key, field })
          },
          onMouseEnter: (): void => {
            setFocusIndex(advIndex)
          },
        }
    entries.push({
      key: `panel-advanced:${key}:${field.path.join('.')}`,
      lines: 1,
      focus: advIndex,
      node: (
        <CardRow highlight={advFocused}>
          <FieldRow
            label={advLabel}
            kind="text"
            value={advEditing ? `${safeLine(editing?.draft ?? '', advCells)}▌` : state.text === '' ? t('settings-field-empty') : safeLine(state.text, advCells)}
            selectLabel={undefined}
            focused={advFocused}
            editing={advEditing}
            invalid={state.invalid || (advEditing && editing?.invalid === true)}
            staged={form?.isStaged(field) === true}
            onClick={advEvents?.onClick}
            onMouseEnter={advEvents?.onMouseEnter}
          />
        </CardRow>
      ),
    })
  }

  /**
   * The plugin footer field list's block: a dim title row, one subhead per
   * slot with its checkbox rows, then the advanced `a,b;c;d` row. The rows come
   * from `pluginFieldGroups`, the same function `fieldEntries` fans out from,
   * so the focus list and the layout cannot drift.
   */
  const addFieldPicker = (section: TuiSettingsSection, field: TuiSettingsField): void => {
    const key = sectionKey(section)
    const form = forms.get(key)
    const state = form?.field(field) ?? { text: '', overridden: false, invalid: false }
    entries.push({
      key: `field-picker-header:${key}:${field.path.join('.')}`,
      lines: 1,
      node: <CardRow><PanelListHeaderRow title={pick(field.label, field.descriptions)} /></CardRow>,
    })
    for (const group of pluginFieldGroups(state.text, statusFields)) {
      // A slot with nothing to show stays as a one-line subhead: the three
      // groups are the grammar, so they must not disappear with their rows.
      entries.push({
        key: `field-picker-slot:${key}:${group.slot}`,
        lines: 1,
        node: <CardRow><PanelListHeaderRow title={fieldSlotLabel(group.slot)} /></CardRow>,
      })
      for (const row of group.rows) {
        const index = focusCursor
        focusCursor += 1
        const isFocused = focused?.kind === 'fieldToggle' && focused.sectionKey === key && focused.field === field && focused.fieldKey === row.key
        const rowEvents = mode === 'edit'
          ? undefined
          : {
              onClick: (): void => {
                setFocusIndex(index)
                togglePluginField(key, field, row.key)
              },
              onMouseEnter: (): void => {
                setFocusIndex(index)
              },
            }
        entries.push({
          key: `field-toggle:${key}:${group.slot}:${row.key}`,
          lines: 1,
          focus: index,
          node: (
            <CardRow highlight={isFocused}>
              <PanelToggleRow
                checked={row.checked}
                icon="·"
                title={row.title}
                description={row.description}
                focused={isFocused}
                columns={columns}
                onClick={rowEvents?.onClick}
                onMouseEnter={rowEvents?.onMouseEnter}
              />
            </CardRow>
          ),
        })
      }
    }
    // The advanced escape hatch: same row/edit/invalid conventions as a text
    // field, seeded with the three-group skeleton on the first Enter.
    const advIndex = focusCursor
    focusCursor += 1
    const advFocused = focused?.kind === 'fieldAdvanced' && focused.sectionKey === key && focused.field === field
    const advEditing = advFocused && mode === 'edit' && editing !== null
    const advLabel = t('settings-fields-advanced')
    const advCells = labelCells(advLabel)
    const advEvents = mode === 'edit'
      ? undefined
      : {
          onClick: (): void => {
            setFocusIndex(advIndex)
            activateEntry({ kind: 'fieldAdvanced', sectionKey: key, field })
          },
          onMouseEnter: (): void => {
            setFocusIndex(advIndex)
          },
        }
    entries.push({
      key: `field-advanced:${key}:${field.path.join('.')}`,
      lines: 1,
      focus: advIndex,
      node: (
        <CardRow highlight={advFocused}>
          <FieldRow
            label={advLabel}
            kind="text"
            value={advEditing ? `${safeLine(editing?.draft ?? '', advCells)}▌` : state.text === '' ? t('settings-field-empty') : safeLine(state.text, advCells)}
            selectLabel={undefined}
            focused={advFocused}
            editing={advEditing}
            invalid={state.invalid}
            staged={form?.isStaged(field) === true}
            onClick={advEvents?.onClick}
            onMouseEnter={advEvents?.onMouseEnter}
          />
        </CardRow>
      ),
    })
  }

  const addField = (section: TuiSettingsSection, field: TuiSettingsField): void => {
    const key = sectionKey(section)
    if (isFieldListField(section.ns, field)) {
      addFieldPicker(section, field)
      return
    }
    if (isPanelListField(section.ns, field)) {
      addPanelPicker(section, field)
      return
    }
    const index = focusCursor
    focusCursor += 1
    const isFocused = focused?.kind === 'field' && focused.sectionKey === key && focused.field === field
    // Field rows are always exactly one line: the hint lives in the bottom
    // help bar, so focusing a field never reflows the list below it.
    entries.push({
      key: `field:${key}:${field.path.join('.')}`,
      lines: 1,
      focus: index,
      node: <CardRow highlight={isFocused}>{renderField(section, field, index)}</CardRow>,
    })
  }

  if (activeSection !== undefined && activeGroupSpec !== undefined) {
    const groupFields = activeSection.fields.filter(field => field.group === activeGroupSpec.id)
    entries.push({
      key: 'card:group:top',
      lines: 1,
      node: (
        <CardTop
          title={pick(activeGroupSpec.title, activeGroupSpec.descriptions)}
          subtitle={pick(activeSection.title, activeSection.descriptions)}
          badges={sectionBadges(activeSection)}
          columns={columns}
        />
      ),
    })
    for (const field of groupFields) addField(activeSection, field)
    if (groupFields.length === 0) {
      entries.push({ key: 'group:empty', lines: 1, node: <CardRow><Text dimColor>{t('settings-group-empty')}</Text></CardRow> })
    }
    entries.push({ key: 'card:group:bottom', lines: 1, node: <CardBottom columns={columns} /> })
  } else {
    const rootSections = activePage?.sections ?? []
    rootSections.forEach((section, sectionIndex) => {
      const key = sectionKey(section)
      if (sectionIndex > 0) entries.push({ key: `gap:${key}`, lines: 1, node: <Text> </Text> })
      entries.push({
        key: `card:${key}:top`,
        lines: 1,
        node: (
          <CardTop
            title={pick(section.title, section.descriptions)}
            subtitle={section.ns}
            badges={sectionBadges(section)}
            columns={columns}
          />
        ),
      })
      for (const row of rootRowsFor(section)) {
        if (row.kind === 'header') {
          entries.push({
            key: `header:${key}:${row.group.id}`,
            lines: 1,
            node: (
              <CardRow>
                <GroupHeaderRow title={pick(row.group.title, row.group.descriptions)} />
              </CardRow>
            ),
          })
          continue
        }
        if (row.kind === 'field') {
          addField(section, row.field)
          continue
        }
        const group = row.group
        const isFocused = focused?.kind === 'group' && focused.sectionKey === key && focused.group === group
        const index = focusCursor
        focusCursor += 1
        const groupRowEvents =
          mode === 'edit'
            ? undefined
            : {
                onClick: (): void => {
                  setFocusIndex(index)
                  activateEntry({ kind: 'group', sectionKey: key, group })
                },
                onMouseEnter: (): void => {
                  setFocusIndex(index)
                },
              }
        entries.push({
          key: `group:${key}:${group.id}`,
          lines: 1,
          focus: index,
          node: (
            <CardRow highlight={isFocused}>
              <GroupRow
                title={pick(group.title, group.descriptions)}
                focused={isFocused}
                onClick={groupRowEvents?.onClick}
                onMouseEnter={groupRowEvents?.onMouseEnter}
              />
            </CardRow>
          ),
        })
      }
      entries.push({ key: `card:${key}:bottom`, lines: 1, node: <CardBottom columns={columns} /> })
    })

    // Namespaces without a plugin-declared section are deliberately NOT
    // listed (they used to get a read-only YAML hint; user feedback: noise).
    if (pages.length === 0) {
      entries.push({
        key: 'empty',
        lines: 1,
        node: <Text dimColor>{t('settings-empty')}</Text>,
      })
    }
  }

  // Focus-follow window: keep the focused entry fully inside the viewport.
  // The card chrome rows (top border + title, bottom border, section gaps)
  // carry no focus, so the follow rules alone can push them out of the window
  // at the ends of the scroll range — the clamp below keeps the window inside
  // the list's physical bounds, and pins it there while the focus sits at
  // either end of the focus order.
  let totalLines = 0
  let focusedOffset = 0
  let focusedLines = 1
  let firstFocusOffset: number | undefined
  let lastFocusOffset: number | undefined
  for (const entry of entries) {
    if (entry.focus !== undefined) {
      if (firstFocusOffset === undefined) firstFocusOffset = totalLines
      lastFocusOffset = totalLines
    }
    if (entry.focus === effFocus) {
      focusedOffset = totalLines
      focusedLines = entry.lines
    }
    totalLines += entry.lines
  }
  // Chrome: title row, footer rule, notice slot, help row. The notice slot is
  // permanent (blank while quiet) so a save/discard toast never shifts the
  // list above it.
  const showTabs = pages.length > 1
  const viewport = Math.max(1, rows - 4 - (showTabs ? 1 : 0))
  const maxStart = Math.max(0, totalLines - viewport)
  React.useEffect(() => {
    setWindowStart(start => {
      let next = Math.min(Math.max(0, start), maxStart)
      if (focusedOffset < next) next = focusedOffset
      if (focusedOffset + focusedLines > next + viewport) next = focusedOffset + focusedLines - viewport
      // Focus at either end of the focus order pins the window to the list's
      // edge (the card title / bottom border stay visible once the scroll
      // bottoms out) — but only while the focused row stays inside the pinned
      // window: a viewport too small for the edge must keep hiding chrome
      // rather than ever hiding the focus.
      if (firstFocusOffset !== undefined && focusedOffset <= firstFocusOffset && focusedOffset + focusedLines <= viewport) return 0
      if (lastFocusOffset !== undefined && focusedOffset >= lastFocusOffset && focusedOffset >= maxStart) return maxStart
      return next
    })
  }, [focusedOffset, focusedLines, viewport, maxStart, firstFocusOffset, lastFocusOffset])

  let entryOffset = 0
  const visible = entries.filter(entry => {
    const start = entryOffset
    entryOffset += entry.lines
    return start >= windowStart && start + entry.lines <= windowStart + viewport
  })

  const navigationHint = inGroup
    ? t('settings-hint-group')
    : pages.length > 1 ? t('settings-hint-list-pages') : t('settings-hint-list')
  // The bottom help bar: the focused field's hint on the left (truncated
  // first), the navigation keys pinned to the right — a truncated hint still
  // reads, a truncated shortcut hint hides the keys nobody can guess.
  const tabs = showTabs ? settingsTabsView(pages, columns, activePageIndex) : undefined
  const focusedHint = focused !== undefined && focused.kind !== 'group' && focused.field.hint !== undefined
    ? pick(focused.field.hint, focused.field.hintDescriptions)
    : undefined
  // A field whose user layer carries a value (settings.yaml) is "customized"
  // — worth knowing, too noisy to badge every row with. It rides the help
  // bar instead: focus the field and the suffix appears next to its hint.
  const focusedCustomized = focused !== undefined && focused.kind !== 'group'
    ? forms.get(focused.sectionKey)?.field(focused.field).overridden === true
    : false
  const keysLine = mode === 'edit' ? t('settings-hint-edit') : navigationHint
  const keysWidth = stringWidth(keysLine.replace(/\*\*/gu, ''))
  const hintBudget = Math.max(0, columns - keysWidth - 2)
  // The customized suffix is the whole point of this line — reserve its
  // width first and truncate the hint instead, so it never becomes '已自…'.
  const customText = focusedCustomized ? t('settings-field-customized') : undefined
  const customWidth = customText !== undefined ? stringWidth(customText) + 3 : 0 // ' · '
  let hintText = ''
  if (focusedHint !== undefined && hintBudget >= 12) {
    hintText = truncateWidth(focusedHint, Math.max(0, hintBudget - customWidth))
    if (customText !== undefined) hintText += ` · ${customText}`
  } else if (customText !== undefined && hintBudget >= 12) {
    hintText = truncateWidth(customText, hintBudget)
  }
  // Header stats: where the focus sits in the current page's focusable list.
  // (Auto-save means there is no unsaved-draft count to surface here.)

  return (
    <Box flexDirection="column" width={columns} height={rows}>
      <Box>
        <Text bold>{t('settings-title')}</Text>
        {inGroup && (
          <>
            <Text dimColor>{' › '}{pick(activeSection.title, activeSection.descriptions)}</Text>
            <Text dimColor>{' › '}</Text>
            <Text bold>{pick(activeGroupSpec.title, activeGroupSpec.descriptions)}</Text>
          </>
        )}
        <Box flexGrow={1} />
        {host === undefined && <Text color="warning">{`${t('settings-unavailable')} `}</Text>}
        {focusable.length > 0 && <Text dimColor>{`${effFocus + 1}/${focusable.length}`}</Text>}
      </Box>
      {tabs !== undefined && (
        <Box height={1} flexShrink={0} overflow="hidden">
          {tabs.indexes.map((index, cell) => {
            const page = pages[index]
            if (page === undefined) return null
            return (
              <PageTab
                key={page.id === DEFAULT_PAGE_ID ? '__general' : page.id}
                label={tabs.labels[cell] ?? settingsPageTitle(page)}
                active={index === activePageIndex}
                {...(mode === 'edit' ? {} : { onSelect: () => switchPage(page.id) })}
              />
            )
          })}
          {tabs.compact && <Text dimColor>{` ${activePageIndex + 1}/${pages.length}`}</Text>}
        </Box>
      )}
      {/* Literal ink-box host for the wheel — every Box flavor is a compiled
          component whose prop list drops onWheel (SuggestionCard precedent).
          Rolling the wheel walks the focus, and the focus-follow window
          scrolls with it — the focus IS the viewport here. */}
      <ink-box
        style={{ flexDirection: 'column', flexGrow: 1, flexShrink: 1, overflow: 'hidden' }}
        onWheel={handleWheel}
      >
        {visible.map(entry => (
          <React.Fragment key={entry.key}>{entry.node}</React.Fragment>
        ))}
      </ink-box>
      <Box flexGrow={1} />
      {/* Page-level rule: full-bleed to the terminal edges (text above and
          below keeps the page margin — the divider is structural chrome). */}
      <Divider bleed />
      <Text color={notice?.tone === 'error' ? 'error' : 'success'}>
        {notice === undefined ? ' ' : `${notice.tone === 'error' ? MULTIPLICATION_X : TICK} ${notice.text}`}
      </Text>
      <Box>
        <Text dimColor italic>{hintText}</Text>
        <Box flexGrow={1} />
        <Text dimColor italic>
          <HintLine text={keysLine} />
        </Text>
      </Box>
    </Box>
  )
}
