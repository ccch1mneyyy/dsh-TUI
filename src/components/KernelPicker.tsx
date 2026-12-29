import React from 'react'
import { t } from '../i18n.js'
import wrapText from '../ink/wrap-text.js'
import { Box, Text, useTerminalSize } from '../ui.js'
import { Pane } from './design-system/Pane.js'
import { ListItem } from './design-system/ListItem.js'
import { HintLine } from './design-system/HintLine.js'
import { kernelSubtitle, type KernelOption } from './kernelCatalog.js'
import { listWindow } from './listWindow.js'
import { useOverlayListRows } from './OverlayAbove.js'

/**
 * 内核选择器（launchpad 的「内核」入口、/kernel、/acp 与右下角内核区共用
 * 同一个浮层）——一行一个内核：名字 + 行内就绪状态 + 副标题（版本 / 置灰原因），
 * 当前内核打勾，不可选的置灰；底部为当前聚焦项展示简洁安装指引或 ACP 能力
 * 边界摘要，列表超出视口时按焦点居中窗口化（listWindow），绝不把底部提示
 * 挤出屏外。
 *
 * 视觉照 ModePicker（Pane color=permission + 标题 + 行列表 + Enter/Esc 提示行）；
 * 键盘归宿主（Chat 的 overlay 分支）：↑/↓ 移焦点、Enter 走确认路径、m 打开
 * 自定义 ACP 管理向导、Esc 关掉，本组件不碰 useInput。
 *
 * 行是 ListItem，但 **styled=false**：不可选行必须变暗，而 ListItem 的
 * disabled 会把 ❯ 焦点指针一起吞掉——禁用态用 dimColor 表达、指针留给
 * isFocused，两者互不干扰。
 */
export function KernelPicker({
  options,
  focusIndex,
  pinned,
  onPick,
  onManageCustomAcp,
}: {
  options: readonly KernelOption[]
  focusIndex: number
  /** 启动参数锁定了内核：多画一行提示 */
  pinned?: boolean
  /** 鼠标点行（落到 Chat 同一条确认路径） */
  onPick?: (index: number) => void
  /** 提供自定义 ACP 管理宿主时展示底部动作行与 `m` 快捷键提示 */
  onManageCustomAcp?: () => void
}): React.ReactNode {
  const { columns } = useTerminalSize()
  const contentCells = Math.max(12, columns - 6)
  const hasManageRow = onManageCustomAcp !== undefined
  const manageFocused = hasManageRow && focusIndex === options.length

  const subtitleOf = (option: KernelOption): string | undefined => {
    // Signed-out rows already show their inline status badge (`未登录（启动后 /login）`),
    // so the subtitle keeps only the detected version (if any) without duplicating the note.
    if (option.readiness === 'needs-login') {
      return option.version !== undefined && option.version !== '' ? option.version : undefined
    }
    return kernelSubtitle(option, key => t(key))
  }

  const focusedOption = focusIndex >= 0 && focusIndex < options.length ? options[focusIndex] : undefined
  const detailText = focusedOption?.hint !== undefined && focusedOption.hint !== ''
    ? focusedOption.hint
    : focusedOption?.capabilityHintKey !== undefined
      ? t(focusedOption.capabilityHintKey)
      : undefined
  const detailRows = detailText === undefined
    ? 0
    : wrapText(detailText, contentCells, 'wrap').split('\n').length
  const pinnedRows = pinned === true
    ? wrapText(t('kernel-pinned-hint'), contentCells, 'wrap').split('\n').length
    : 0
  // Pane top padding (1) + divider (1) + title & bottom gap (2) + manage row + detail + pinned + HintLine (1).
  const frameRows = 5 + (hasManageRow ? 1 : 0) + detailRows + pinnedRows
  const listRows = useOverlayListRows(frameRows)
  const expandedHeights = options.map(option => (subtitleOf(option) !== undefined ? 2 : 1))
  const expandedTotal = expandedHeights.reduce((sum, height) => sum + height, 0)
  // 浮层垂直空间吃紧（例如启动页上方叠加 8–10 个内核）时自动切换 1 行紧凑模式，
  // 让所有内置/可安装内核尽量同屏可见可点；仅在 1 行模式仍超限时才由 listWindow 截窗。
  const compact = expandedTotal > listRows
  const heights = compact ? options.map(() => 1) : expandedHeights
  const windowFocus = Math.min(Math.max(0, focusIndex), Math.max(0, options.length - 1))
  const { start, end } = listWindow(heights, windowFocus, listRows)
  const visible = options.slice(start, end)
  const hintText = hasManageRow ? t('kernel-picker-hint-manage') : t('hint-confirm-exit')

  return (
    <Pane color="permission">
      <Box flexDirection="column">
        <Box marginBottom={1}>
          <Text color="remember" bold>
            {t('kernel-picker-title')}
          </Text>
        </Box>
        {visible.map((option, offset) => {
          const index = start + offset
          const focused = index === focusIndex
          const subtitle = subtitleOf(option)
          const label = option.label.kind === 'key' ? t(option.label.key as never) : option.label.text
          return (
            <ListItem
              key={option.id}
              isFocused={focused}
              isSelected={option.current}
              description={compact ? undefined : subtitle}
              showScrollUp={start > 0 && offset === 0}
              showScrollDown={end < options.length && offset === visible.length - 1}
              styled={false}
              onClick={onPick === undefined ? undefined : () => onPick(index)}
            >
              {compact ? (
                <Box flexShrink={0}>
                  <Text
                    dimColor={!option.selectable}
                    color={option.current ? 'success' : focused && option.selectable ? 'suggestion' : undefined}
                    bold={focused && option.selectable}
                    wrap="truncate-end"
                  >
                    {label}
                  </Text>
                </Box>
              ) : (
                <Text
                  // 不可选 = 变暗（**始终**变暗，焦点落上来也只是多一个 ❯ 指针，
                  // 不把「这一行选不了」这件事照亮成可选的假象）。
                  dimColor={!option.selectable}
                  color={option.current ? 'success' : focused && option.selectable ? 'suggestion' : undefined}
                  bold={focused && option.selectable}
                  wrap="truncate-end"
                >
                  {label}
                </Text>
              )}
              {option.custom === true && (
                <Text dimColor wrap="truncate-end">
                  [{t('kernel-badge-custom')}]
                </Text>
              )}
              {option.readiness === 'ready' && (
                <Text color="success" dimColor={!focused && !option.current} wrap="truncate-end">
                  {t('kernel-status-ready')}
                </Text>
              )}
              {option.readiness === 'needs-login' && (
                <Text color="warning" wrap="truncate-end">
                  {t(option.noteKey === 'kernel-login-in-session' ? 'kernel-status-needs-login' : 'kernel-login-in-session')}
                </Text>
              )}
              {compact && subtitle !== undefined && (
                <Text dimColor wrap="truncate-end">
                  · {subtitle}
                </Text>
              )}
            </ListItem>
          )
        })}
        {hasManageRow && (
          <ListItem
            key="__manage-custom-acp__"
            isFocused={manageFocused}
            styled={false}
            onClick={onManageCustomAcp}
          >
            <Text color={manageFocused ? 'suggestion' : undefined} bold={manageFocused} wrap="truncate-end">
              + {t('kernel-manage-custom-acp')}
            </Text>
          </ListItem>
        )}
        {detailText !== undefined && (
          <Box paddingLeft={2}>
            <Text dimColor wrap="wrap">
              {detailText}
            </Text>
          </Box>
        )}
        {pinned === true && (
          // A sentence, not a label: it wraps on a narrow terminal instead of
          // losing its second half to truncation.
          <Box paddingLeft={2}>
            <Text dimColor wrap="wrap">
              {t('kernel-pinned-hint')}
            </Text>
          </Box>
        )}
        <Text dimColor italic>
          <HintLine text={hintText} />
        </Text>
      </Box>
    </Pane>
  )
}
