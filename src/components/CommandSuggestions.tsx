import React from 'react'
import { Text } from '../ui.js'
import { stringWidth } from '../ink/stringWidth.js'
import { truncateToWidth } from '../ink/truncateToWidth.js'
import type { Color } from '../ink/styles.js'
import type { Theme } from '../theme.js'
import type { LocalCommand } from '../commands.js'
import { localizedDescription } from '../commands.js'
import { t } from '../i18n.js'
import { POINTER } from '../terminal-utils/figures.js'
import { SuggestionCard, cardContentWidth, splitQueryMatch } from './SuggestionCard.js'

/**
 * The slash-command suggestion overlay, using the shared rounded
 * `SuggestionCard` for the command list:
 *
 *   ╭─ 命令 · 共 12 项 ──────────────────────╮
 *   │ ❯ compact  Summarize earlier turns…  │   ← 选中：❯ + 加粗 + suggestion 色
 *   │   compare  Compare selected messages … │   ← 名字里命中输入的段提亮
 *   │   new      Start a new conversation   │   ← 灰区整行 subtle，不提亮命中
 *   │ ↑2 · ↓3                                 │   ← 仅当列表被窗口裁剪
 *   ╰─────────────────────────────────────────╯
 *
 * 未选中行整体 dim，唯独名字里匹配当前查询 token 的前缀以正常亮度提亮
 * （bold 与 dim 在终端互斥，故提亮用非 dim 而非加粗）；选中行整行
 * suggestion 色、名字加粗、前置 ❯ 指针。
 *
 * issue #1072：回合运行中（`holdFrom` 有值）命令按「对当前对话的影响」分区——
 * 不影响对话的留在上方用原样式，会被门禁拦下 / 会打断或替换对话 / 会 steer 的
 * 沉底为灰区（主题 `subtle`，不做命中提亮，但仍可选中执行，该门禁的门禁、
 * 该 steer 的 steer）。分区只是稳定重排：命令索引空间（`selectedIndex` /
 * `onPick`）与窗口数学都不变，灰区只靠颜色区分，不额外占显示行。
 */
export function CommandSuggestions({
  commands,
  selectedIndex,
  columns,
  query = '',
  activeQuery,
  accent,
  holdFrom,
  onPick,
  onWheelStep,
}: {
  commands: readonly (LocalCommand & { descriptionKey?: string })[]
  selectedIndex: number
  columns: number
  /** 原始 `/…` 输入；其最后一段 token 用于名字前缀高亮。 */
  query?: string
  /** 当前补全 token 的高亮前缀；消息中间的 `/skill` 由调用方按光标处
   *  token 传入，避免拿整条草稿的最后一段或行首参数的前导 `/` 错配。 */
  activeQuery?: string
  accent?: keyof Theme | Color
  /** 索引 ≥ 该值的条目属于「影响当前对话」灰区；undefined = 全部正常区。 */
  holdFrom?: number
  /** 鼠标点击行（fullscreen）：上报过滤后列表的绝对索引（与键盘
   *  selectedIndex 同一索引空间），接受路径由 PromptInput 复用。 */
  onPick?: (index: number) => void
  /** 滚轮步进（fullscreen）：±1 移动选中行。 */
  onWheelStep?: (step: 1 | -1) => void
}): React.ReactNode {
  if (commands.length === 0) return null

  // Cap the command name column at 40% of the card's content width to ensure
  // the description has enough space.
  const usable = cardContentWidth(columns)
  const maxNameWidth = Math.floor(usable * 0.4)
  const nameWidth = Math.min(
    Math.max(...commands.map(c => stringWidth(c.name))) + 5,
    maxNameWidth,
  )

  const holdStart = holdFrom === undefined || holdFrom >= commands.length
    ? commands.length
    : Math.max(0, holdFrom)

  const maxVisible = 5
  const startIndex = Math.max(
    0,
    Math.min(
      selectedIndex - Math.floor(maxVisible / 2),
      commands.length - maxVisible,
    ),
  )
  const visible = commands.slice(startIndex, startIndex + maxVisible)
  const above = startIndex
  const below = commands.length - (startIndex + visible.length)
  // 前缀高亮取查询的最后一段 token（`/plan of` 高亮 `of` 命中的段）。
  // 消息中间的 `/skill` 手势由调用方给 activeQuery（光标处的 token 前缀），
  // 这样后续草稿或 `/plugin info /p` 这种行首参数不会把高亮带偏。
  const queryToken = activeQuery
    ?? (query.replace(/^\//, '').match(/[^ \t]*$/)?.[0] ?? '')

  const title = `${t('sugg-commands-title')} · ${t('sugg-count', { n: commands.length })}`
  const footer =
    above > 0 || below > 0
      ? [
          above > 0 ? t('sugg-more-above', { n: above }) : null,
          below > 0 ? t('sugg-more-below', { n: below }) : null,
        ]
          .filter((part): part is string => part !== null)
          .join(' · ')
      : null

  return (
    <SuggestionCard
      title={title}
      columns={columns}
      accent={accent}
      footer={footer}
      onRowPick={onPick ? index => onPick(startIndex + index) : undefined}
      onWheelStep={onWheelStep}
      rows={visible.map((command, offset) => {
        const commandIndex = startIndex + offset
        const isSelected = command.name === commands[selectedIndex]?.name
        const isHeld = commandIndex >= holdStart
        const padAfter = Math.max(1, nameWidth - stringWidth(command.name))
        const actualNameCols = stringWidth(command.name) + padAfter
        // 行预算：内容宽 − 前导空格 1 − 指针列 2 − 名字列（保持右 │ 前 ≥1 列留白）。
        // 含 argumentHint / tag 时按实际名字列夹紧，避免长名 + 提示在窄屏出现负空间幽灵空行；
        // 无 hint/tag 的超宽命令名保留原始 nameWidth 预算，由行尾 wrap="truncate" 收口。
        const rowBudget = Math.max(0, usable - 3 - nameWidth)
        const cleanHint = command.argumentHint?.replace(/[\r\n]+/gu, ' ').trim() ?? ''
        const rawHintText = cleanHint !== '' ? `${cleanHint} ` : ''
        const rawTagText = command.tag ? `[${command.tag}] ` : ''
        const hasPrefix = rawHintText !== '' || rawTagText !== ''
        const effectiveBudget = hasPrefix ? Math.max(0, usable - 3 - actualNameCols) : rowBudget
        const hintText = rawHintText === '' || effectiveBudget === 0
          ? ''
          : stringWidth(rawHintText) <= effectiveBudget
            ? rawHintText
            : effectiveBudget >= 1 ? truncateToWidth(rawHintText, effectiveBudget - 1) + '…' : ''
        const hintWidth = stringWidth(hintText)
        const budgetAfterHint = Math.max(0, effectiveBudget - hintWidth)
        // tag = 宿主命令/技能的 `input.hint`（如 `/goal` 的
        // `[<objective>|clear|edit <objective>|pause|resume]`，52 列），可能比整行
        // 预算还长。它必须先吃预算并**截断**：行内容一旦超过 `usable`，flex 行就
        // 出现负空间——两侧 `│` 被压到亚 1 列宽，`measure-text` 的
        // `ceil(1 / 0.98) = 2` 会把整行量成两行，屏幕上就是该行后面多出一条幽灵
        // 空行（启动页 72 列的卡片里 `/goal` 实测如此）。
        const tagText = rawTagText === '' || budgetAfterHint === 0
          ? ''
          : stringWidth(rawTagText) <= budgetAfterHint
            ? rawTagText
            : budgetAfterHint >= 1 ? truncateToWidth(rawTagText, budgetAfterHint - 1) + '…' : ''
        const tagWidth = stringWidth(tagText)
        // 预算被 hint + tag 吃光时**不画**省略号：`truncateToWidth(raw, -1) + '…'` 会白送
        // 1 列，同样把行顶出 `usable`。
        const descriptionWidth = Math.max(0, budgetAfterHint - tagWidth)
        const rawDescription = localizedDescription(command)
        const description =
          descriptionWidth === 0
            ? ''
            : stringWidth(rawDescription) > descriptionWidth
              ? truncateToWidth(rawDescription, descriptionWidth - 1) + '…'
              : rawDescription
        // 灰区整行一个 `subtle`，且刻意不做查询命中提亮（灰区不该看起来像
        // 「可用」）。选中行仍走下方通用样式，保证光标始终可见。
        if (isHeld && !isSelected) {
          return (
            <Text key={command.name} color="subtle" wrap="truncate">
              {`  ${command.name}${' '.repeat(padAfter)}${hintText}${tagText}${description}`}
            </Text>
          )
        }
        const parts = isHeld ? null : splitQueryMatch(command.name, queryToken)
        return (
          <Text key={command.name} wrap="truncate">
            {' '}
            {isSelected ? (
              <Text color="suggestion" bold>{`${POINTER} ${command.name}${' '.repeat(padAfter)}`}</Text>
            ) : parts ? (
              // 嵌套 Text 会继承父级 dim（本 fork 的 dimColor 是颜色替换，
              // dim={false} 盖不掉），故高亮段必须与 dim 段平铺为兄弟。
              <>
                <Text dimColor>{`  ${parts.before}`}</Text>
                <Text>{parts.match}</Text>
                <Text dimColor>{`${parts.after}${' '.repeat(padAfter)}`}</Text>
              </>
            ) : (
              <Text dimColor>{`  ${command.name}${' '.repeat(padAfter)}`}</Text>
            )}
            {hintText ? <Text dimColor>{hintText}</Text> : null}
            {tagText ? <Text dimColor>{tagText}</Text> : null}
            <Text color={isSelected ? 'suggestion' : undefined} dimColor={!isSelected}>
              {description}
            </Text>
          </Text>
        )
      })}
    />
  )
}
