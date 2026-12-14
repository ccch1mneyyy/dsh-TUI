/** A bounded, redacted copy of observed startup diagnostics for open errors. */
import type { BackendLocale } from '../../agent/backend.js'
import { fillTemplate, type TextParams } from '../shared/localized-text.js'
import { AcpRpcError, type AcpLaunch } from './rpc.js'

export const acpStartupTexts = {
  failed: { zh: 'ACP 启动失败（{{stage}}）：{{reason}}', en: 'ACP startup failed during {{stage}}: {{reason}}' },
  missing: { zh: '找不到 agent 命令或工作目录（ENOENT）。', en: 'The agent command or working directory was not found (ENOENT).' },
  spawn: { zh: '无法启动 agent 进程（{{code}}）。', en: 'Could not start the agent process ({{code}}).' },
  auth: { zh: 'agent 要求登录。请先在外部终端使用 agent CLI 登录，然后重新打开会话。', en: 'Authentication is required. Sign in outside this session using the agent CLI, then open it again.' },
  method: { zh: 'agent 不支持 ACP initialize（RPC -32601）；请检查所配置的 ACP 入口与版本。', en: 'The agent does not support ACP initialize (RPC -32601); check its configured ACP entry point and version.' },
  version: { zh: 'agent 返回 ACP 协议版本 {{actual}}，客户端仅支持 {{expected}}。', en: 'The agent returned ACP protocol version {{actual}}; this client only supports {{expected}}.' },
  'invalid-initialize': { zh: 'initialize 未返回有效的协议版本。', en: 'initialize returned no valid protocol version.' },
  'invalid-session': { zh: 'session/new 未返回有效的会话 id。', en: 'session/new returned no valid session id.' },
  'invalid-state': { zh: '{{stage}} 未返回会话状态对象。', en: '{{stage}} returned no session state object.' },
  tail: { zh: '最近观察到的 agent 诊断（已遮蔽凭据）：', en: 'Recent observed agent diagnostics (credentials redacted):' },
  cleanup: { zh: '关闭失败：{{error}}', en: 'Closing the agent failed: {{error}}' },
} as const

export function acpStartupText(locale: BackendLocale, key: keyof typeof acpStartupTexts, params: TextParams = {}): string {
  return fillTemplate(acpStartupTexts[key][locale], params)
}

export function createAcpStartupDiagnostics(launch: AcpLaunch, locale: () => BackendLocale) {
  const credentials = Object.entries({ ...process.env, ...launch.env })
    .filter(([key, value]) => /key|token|secret|password|credential|authorization|cookie/iu.test(key) && value !== undefined && value !== '')
    .map(([, value]) => value!)
  const secrets = [...credentials, ...launch.args]
    .flatMap(value => [value, ...value.split(/[\r\n]/u).map(line => line.trim())])
    .filter(value => value !== '').sort((a, b) => b.length - a.length)
  const known = secrets.length === 0 ? undefined : new RegExp(secrets.map(value => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|'), 'gu')
  const redact = (text: string): string => {
    const hidden = known === undefined ? text : text.replace(known, '[redacted]')
    return hidden
      .replace(/(\b(?:set-cookie|cookie)["']?\s*[:=]\s*)[^\r\n]*/giu, '$1[redacted]')
      .replace(/\b(Bearer|Basic)\s+[^\s"']+/giu, '$1 [redacted]')
      .replace(/(\b(?:(?:api|private)[-_]?key|(?:access[-_]?|refresh[-_]?)?token|password|(?:client[-_]?)?secret|authorization|cookie|credentials?)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu, '$1[redacted]')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '')
  }
  const tail: string[] = []
  let observing = true
  const clear = (): void => { observing = false; tail.length = 0 }
  return {
    record(line: string): void {
      if (!observing) return
      const text = redact(line)
      tail.push(text.length <= 512 ? text : `${text.slice(0, 511)}…`)
      if (tail.length > 8) tail.shift()
    },
    clear,
    failure(error: unknown, stage: string, spawnCode?: string): Error {
      const text = (key: keyof typeof acpStartupTexts, params?: TextParams) => acpStartupText(locale(), key, params)
      const reason = spawnCode === 'ENOENT' ? text('missing') : spawnCode !== undefined ? text('spawn', { code: spawnCode })
        : error instanceof AcpRpcError && error.code === -32000 ? text('auth')
        : stage === 'initialize' && error instanceof AcpRpcError && error.code === -32601 ? text('method')
        : `${error instanceof AcpRpcError ? `RPC ${error.code}: ` : ''}${error instanceof Error ? error.message : String(error)}`
      const message = [text('failed', { stage, reason: redact(reason).slice(0, 512) }), ...(tail.length === 0 ? [] : [text('tail'), ...tail])].join('\n')
      clear()
      return new Error(message)
    },
  }
}
