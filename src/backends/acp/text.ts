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
  'auth-unavailable': { zh: 'agent 没有声明可用的此登录方式。', en: 'The agent did not advertise this supported authentication method.' },
  'auth-stopped': { zh: '已停止等待认证；未确认登录成功。', en: 'Stopped waiting for authentication; completion was not confirmed.' },
  'auth-logged-out': { zh: 'agent 已完成退出请求。现有会话是否失效由 agent 决定；不会自动重新登录或重发消息。', en: 'The agent completed the logout request. Existing session validity is agent-owned; no automatic login or message retry was attempted.' },
  'agy-key-ask': { zh: '输入 Gemini API Key（保存至凭据库后，在新 agent 进程中认证）', en: 'Enter a Gemini API key (saved in the credential store, then authenticated in a new agent process)' },
  'agy-key-save-failed': { zh: 'Gemini API Key 未能保存至凭据库；没有开始认证。', en: 'The Gemini API key could not be saved in the credential store; authentication was not started.' },
  'agy-key-missing': { zh: '已选 Gemini API Key，但凭据库没有可用 Key。请重新登录。', en: 'Gemini API key authentication is selected, but the credential store has no key. Sign in again.' },
  'agy-key-saved': { zh: 'Gemini API Key 已保存；正在认证，尚未确认登录成功。', en: 'The Gemini API key was saved; authentication has not yet completed.' },
  'agy-auth-wait': { zh: '等待 agent 完成认证，可取消等待。', en: 'Waiting for the agent to authenticate; you can cancel.' },
  'agy-google-wait': { zh: '等待 Google 认证。如未在主机打开浏览器，本客户端目前没有已确认的登录链接传递方式，可取消后重试。', en: 'Waiting for Google authentication. If no browser opens on the host, this client has no confirmed login-link transport yet; you can cancel and retry.' },
  'agy-auth-cancel': { zh: '取消等待', en: 'Cancel authentication' },
  'agy-auth-failed': { zh: 'agent 未完成认证或恢复原会话；已保存的 Key 与登录成功是两回事，请检查登录设置后重试。', en: 'The agent did not finish authentication or restore the existing session. A saved key does not confirm sign-in; check the login settings and retry.' },
  'agy-logout-unavailable': { zh: '当前 agent 进程没有声明退出登录能力。', en: 'The current agent process did not advertise logout support.' },
  'agy-logout-failed': { zh: '未能完成退出请求或清除本客户端保存的 Key，请检查登录设置。', en: 'The logout request or removal of the key saved by this client did not finish; check the login settings.' },
  'agy-close-failed': { zh: '认证完成，但旧 agent 进程未确认关闭。', en: 'Authentication completed, but the previous agent process did not confirm shutdown.' },
  'agy-open-required': { zh: 'Antigravity 要求先登录。请在主机的 Agent 登录设置中认证，再重新打开会话。', en: 'Antigravity requires authentication. Sign in through the host Agent login settings, then open the session again.' },
} as const

export function acpText(locale: BackendLocale, key: keyof typeof acpTexts, params: TextParams = {}): string {
  return fillTemplate(acpTexts[key][locale], params)
}
