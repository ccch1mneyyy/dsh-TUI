/** Permission previews use only the before/after content the agent supplied. */
import type { BackendLocale } from '../../agent/backend.js'
import type { AcpToolCallContent } from './protocol.js'

export const acpPermissionTexts = {
  'before-unavailable': { zh: '未提供变更前内容', en: 'Previous content was not provided' },
  'no-final-newline': { zh: '文件末尾无换行', en: 'No newline at end of file' },
} as const

export function permissionDiffText(diff: Extract<AcpToolCallContent, { type: 'diff' }>, locale: BackendLocale): string {
  const side = (text: string, prefix: '-' | '+'): string => {
    if (text === '') return ''
    const lines = text.split('\n')
    const terminated = text.endsWith('\n')
    if (terminated) lines.pop()
    return [...lines.map(line => `${prefix}${line}`), ...(terminated ? [] : [`\\ ${acpPermissionTexts['no-final-newline'][locale]}`])].join('\n')
  }
  return [
    `--- ${diff.path}`,
    diff.oldText == null ? `? ${acpPermissionTexts['before-unavailable'][locale]}` : side(diff.oldText, '-'),
    `+++ ${diff.path}`,
    side(diff.newText, '+'),
  ].filter(text => text !== '').join('\n')
}
