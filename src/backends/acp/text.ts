/** ACP-owned text; the host supplies the live language without an i18n import. */
import type { BackendLocale } from '../../agent/backend.js'
import { fillTemplate, type TextParams } from '../shared/localized-text.js'

export const acpTexts = {
  'auth-unknown': { zh: '登录状态未知；agent 没有提供账户信息。', en: 'Authentication status is unknown; the agent has not reported an account.' },
  'auth-required': { zh: '需要登录。请使用 /login，之后自行重新提交消息。', en: 'Authentication is required. Use /login, then submit your message again.' },
  'auth-completed': { zh: 'agent 已完成认证请求；账户信息仍未知。', en: 'The agent completed the authentication request; account details remain unknown.' },
  'auth-choose': { zh: '选择 agent 声明的登录方式', en: 'Choose an authentication method advertised by the agent' },
  'auth-external': { zh: '请在外部终端使用 agent 的 CLI 登录（{{methods}}），然后重新打开会话。', en: 'Sign in outside this session using the agent CLI ({{methods}}), then reopen the session.' },
  'auth-open-required': { zh: 'agent 要求先登录。请在外部终端使用 agent 的 CLI 登录，然后重新打开会话。', en: 'The agent requires authentication. Sign in outside this session using its CLI, then open it again.' },
  'auth-closed': { zh: 'ACP 会话已关闭。', en: 'The ACP session is closed.' },
  'auth-busy': { zh: '会话正在执行回合；请先完成或取消回合再登录。', en: 'The session is busy with a turn; finish or cancel it before signing in.' },
  'auth-cancelled': { zh: '已取消登录；没有发送认证请求。', en: 'Authentication was cancelled; no request was sent.' },
  'auth-failed': { zh: '认证请求失败：{{error}}', en: 'The authentication request failed: {{error}}' },
  'auth-reopen': { zh: '请重新打开或恢复此会话以重新连接；不会自动重连或重发消息。', en: 'Reopen or resume this session to connect again; no automatic reconnect or message retry was attempted.' },
} as const

export function acpText(locale: BackendLocale, key: keyof typeof acpTexts, params: TextParams = {}): string {
  return fillTemplate(acpTexts[key][locale], params)
}
