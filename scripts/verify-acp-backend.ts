/**
 * 通用 ACP 后端回归（`src/backends/acp/`）：用一个假的 ACP agent 进程（本脚本
 * 写出的 node 子程序，按 JSON-RPC/NDJSON 应答），不依赖任何真 agent，钉住：
 *   1. initialize → session/new：模型、模式进入能力，session.ready 进历史种子；
 *   2. 一轮对话：流式 delta → 工具调用 → 权限请求（拒绝）→ 工具失败 → 新一步回复 → turn.end；
 *   3. 回合进行中再提交被拒（ACP 没有输入队列，不在这里排队重放）；
 *   4. 取消：发 session/cancel，回合以 interrupted 结束，挂起的权限按 cancelled 结算；
 *   5. session/load：回放进历史（用户消息合并、助手消息、回合收尾），之后可续聊；
 *   6. agent 进程意外退出：回合以 error 结束，会话进入 disposed。
 *   7. 会话目录：能力协商、活连接借用、分页/过滤、未知字段与独立超时。
 *   8. 恢复：resume 优先、短命 load 历史、编号延续、取消旧审批与有界失败。
 *   9. configOptions：完整快照、模式/模型/推理强度映射与动态能力增删。
 *  10. 认证：方法选择、终端方式说明、取消、并发与关闭，不重发失败输入。
 *  11. 预设的宿主身份、未安装提示、选择器禁用与启动记忆隔离。
 *  12. 工具卡片与图片：kind 映射、参数别名、diff/终端/搜索结果、回放与工具内图片。
 *  13. 用量：累计费用、上下文占用与 prompt 用量扩展字段，不合法的数值视为未知。
 *  14. stdio 分帧：超长整行持续丢弃至换行；合法 UTF-8、CRLF 和多行顺序保留。
 *  15. 新建后直接订阅：不先读 history 也能收到 live 事件，不重放种子。
 *  16. 模型输入：展开后的文本块按序发送、图片在后，typed 文本只作兜底，气泡不变。
 *  17. agy 权限模式：跳过权限模式由本端自动允许；新进程（恢复、/login）后补回所选模式。
 * 运行：node --import tsx/esm scripts/verify-acp-backend.ts
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock } from 'node:test'
import type { AgentBackend, BackendDetection, BackendHost } from '../src/agent/backend.js'
import type { AgentEvent } from '../src/agent/events.js'
import type { AgentSession } from '../src/agent/session.js'
import type { KernelBackendId } from '../src/kernelPrefs.js'
import { ACP_PRESETS, createAcpBackend } from '../src/backends/acp/backend.js'
import { manifest as acpManifests } from '../src/backends/acp/manifest.js'
import { GENERATED_BACKENDS } from '../src/dsh-adapter/backends.generated.js'
import { buildKernelCatalog, kernelEntriesOf } from '../src/components/kernelCatalog.js'
import { verifyAcpTurnBoundaries } from './lib/acp-turn-checks.js'
import { verifyAcpPermissionPreview } from './lib/acp-permission-checks.js'
import { verifyAcpStartup } from './lib/acp-startup-checks.js'
import { verifyAcpRpcEnvelopes } from './lib/acp-rpc-envelope-checks.js'
import { verifyAcpToolSettlement } from './lib/acp-settlement-cases.js'
import { verifyAcpResume } from './lib/acp-resume-checks.js'
import { verifyAcpClose } from './lib/acp-close-checks.js'
import { verifyAcpConfig } from './lib/acp-config-checks.js'
import { verifyAcpAuth } from './lib/acp-auth-checks.js'
import { verifyAcpResumeCommand } from './lib/acp-resume-cases.js'
import { verifyAcpPresentation } from './lib/acp-presentation-checks.js'
import { verifyAcpUsage } from './lib/acp-usage-checks.js'
import { verifyAcpFraming } from './lib/acp-framing-checks.js'
import { verifyAcpAgy } from './lib/acp-agy-checks.js'
import { verifyAcpAgyModes } from './lib/acp-agy-mode-checks.js'
import { verifyAcpUpgrades } from './lib/acp-upgrade-checks.js'

const FAKE_AGENT = String.raw`
if (process.argv.includes('--version')) {
  console.log(require('node:fs').readFileSync(process.env.ACP_TEST_VERSION, 'utf8'))
  process.exit(0)
}
if (process.env.ACP_TEST_BOOT_TRACE) require('node:fs').appendFileSync(process.env.ACP_TEST_BOOT_TRACE, process.pid + '\n')
const rl = require('node:readline').createInterface({ input: process.stdin })
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } })
const catalog = process.env.ACP_TEST_CATALOG
const deferredLists = []
let lateInitialize
if (catalog === 'late-initialize') {
  setInterval(() => {}, 1000)
  process.on('SIGTERM', () => {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: lateInitialize, result: { protocolVersion: 1 } }) + '\n', () => process.exit(0))
  })
}
let nextId = 1000
const waiting = new Map()
let cancelPrompt
rl.on('line', line => {
  const m = JSON.parse(line)
  if (m.method === undefined) { waiting.get(m.id)?.(m.result); return }
  const p = m.params
  if (process.env.ACP_TEST_TRACE) require('node:fs').appendFileSync(process.env.ACP_TEST_TRACE, JSON.stringify({ pid: process.pid, method: m.method, params: p }) + '\n')
  switch (m.method) {
    case 'initialize': {
      if (catalog === 'hang-initialize') return
      if (catalog === 'late-initialize') { lateInitialize = m.id; process.stderr.write('discovery-ready\n'); return }
      if (catalog === 'initialize-error') return send({ id: m.id, error: { code: -32603, message: 'cannot initialize' } })
      const list = catalog === 'null' ? null : catalog === 'boolean' ? true : {}
      return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: process.env.ACP_TEST_INPUT === '1' }, ...(catalog ? { sessionCapabilities: { list } } : {}) }, agentInfo: { name: 'fake', version: '9.9.9' }, ...(catalog === 'environment' ? { authMethods: [{ id: 'gemini-api-key', name: 'API key' }] } : {}) } })
    }
    case 'authenticate':
      return send({ id: m.id, result: {} })
    case 'session/list': {
      if (catalog === 'environment') return send({ id: m.id, result: { sessions: [{ sessionId: process.env.GEMINI_API_KEY, cwd: p.cwd, title: process.env.ACP_TEST_PARENT_VALUE }] } })
      if (catalog === 'shared' && p.cwd === '/deferred') { deferredLists.push(m.id); process.stderr.write('catalog-waiting\n'); return }
      if (catalog === 'invalid-result') return send({ id: m.id, result: {} })
      if (catalog === 'repeated-cursor') return send({ id: m.id, result: { sessions: [], nextCursor: 'same' } })
      if (p.cursor === undefined) return send({ id: m.id, result: { sessions: [
        { sessionId: 'listed-1', cwd: '/project', _meta: { model: 'not-a-contract-field' } },
        { sessionId: 'listed-2', cwd: '/project', title: 'A titled session', updatedAt: '2026-12-14T00:00:00Z' },
      ], nextCursor: 'opaque / token=+' } })
      if (catalog === 'hang-page') return
      if (p.cursor !== 'opaque / token=+') return send({ id: m.id, error: { code: -32602, message: 'cursor changed' } })
      return send({ id: m.id, result: { sessions: [
        { sessionId: 'listed-1', cwd: '/project', title: 'Updated title' },
        { sessionId: 'listed-3', cwd: '/another', updatedAt: 'not-a-date' },
        { sessionId: 123, cwd: '/invalid' },
      ], nextCursor: null } })
    }
    case 'session/new':
      if (p.mcpServers.length > 0) {
        const sessionId = 'mcp:' + JSON.stringify(p.mcpServers)
        update(sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'inspect', description: 'A command, not a skill' }] })
        return send({ id: m.id, result: { sessionId } })
      }
      return send({ id: m.id, result: { sessionId: 's1', models: { currentModelId: 'm1', availableModels: [{ modelId: 'm1', name: 'Model One' }, { modelId: 'm2', name: 'Model Two' }] }, modes: { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask' }, { id: 'auto', name: 'Auto' }] } } })
    case 'session/load':
      update(p.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hel' } })
      update(p.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'lo' } })
      update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi there' } })
      return send({ id: m.id, result: { models: { currentModelId: 'm2', availableModels: [] } } })
    case 'session/set_model':
      for (const id of deferredLists.splice(0)) send({ id, result: { sessions: [{ sessionId: 'late', cwd: '/deferred' }] } })
      return send({ id: m.id, result: {} })
    case 'session/cancel':
      cancelPrompt?.()
      return
    case 'session/prompt': {
      if (process.env.ACP_TEST_INPUT === '1') return send({ id: m.id, result: { stopReason: 'end_turn' } })
      const text = p.prompt[0].text
      if (text === 'crash') process.exit(3)
      if (text === 'slow') { cancelPrompt = () => send({ id: m.id, result: { stopReason: 'cancelled' } }); askPermission(p.sessionId, () => {}); return }
      for (const fields of [{ title: 'Old title' }, {}, { title: null }]) update(p.sessionId, { sessionUpdate: 'session_info_update', ...fields })
      update(p.sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } })
      update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Let me ' } })
      update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'write.' } })
      update(p.sessionId, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Write a.txt', kind: 'edit', status: 'pending', rawInput: { path: 'a.txt' } })
      send({ id: 'foreign', method: 'session/request_permission', params: { sessionId: 'another-session', toolCall: { toolCallId: 't1' }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }] } })
      askPermission(p.sessionId, outcome => {
        const allowed = outcome.outcome === 'selected' && outcome.optionId === 'yes'
        update(p.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: allowed ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: allowed ? 'written' : 'denied' } }] })
        update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } })
        send({ method: 'session/update', params: null })
        update(p.sessionId, null)
        update(p.sessionId, { sessionUpdate: 'plan', entries: [null] })
        update(p.sessionId, { sessionUpdate: 'plan', entries: [{ content: 'write', status: 'completed', priority: 'high' }] })
        update(p.sessionId, { sessionUpdate: 'plan', entries: { content: 'not a list' } })
        update(p.sessionId, { sessionUpdate: 'usage_update', used: 100, size: 1000, cost: { amount: 1.25, currency: 'USD' } })
        send({ id: m.id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } } })
      })
      return
    }
    default:
      return send({ id: m.id, error: { code: -32601, message: 'nope' } })
  }
})
function askPermission(sessionId, then) {
  const id = nextId++
  waiting.set(id, result => then(result.outcome))
  send({ id, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 't1', title: 'Write a.txt', locations: [{ path: '/project/a.txt', line: 4 }], content: [{ type: 'diff', path: '/project/a.txt', oldText: 'before\n', newText: 'after\n' }] }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Deny', kind: 'reject_once' }] } })
}
`

let checks = 0
const ok = (condition: unknown, message: string): void => {
  assert.ok(condition, message)
  checks += 1
}

const dir = mkdtempSync(join(tmpdir(), 'verify-acp-'))
const agentFile = join(dir, 'fake-agent.cjs')
writeFileSync(agentFile, FAKE_AGENT)
const host: BackendHost = { cwd: dir, locale: () => 'en', debug: () => undefined, warn: () => undefined }
const backend = createAcpBackend({ key: 'fake', label: 'Fake', command: process.execPath, args: [agentFile] })

function record(session: AgentSession): { events: AgentEvent[]; until(type: AgentEvent['type']): Promise<AgentEvent> } {
  const events: AgentEvent[] = []
  const waiters: { type: string; resolve(e: AgentEvent): void }[] = []
  session.subscribe(batch => {
    for (const event of batch) {
      events.push(event)
      for (const waiter of waiters.splice(0)) {
        if (waiter.type === event.type) waiter.resolve(event)
        else waiters.push(waiter)
      }
    }
  })
  return {
    events,
    until: type => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${type}`)), 10_000)
      waiters.push({ type, resolve: e => { clearTimeout(timer); resolve(e) } })
    }),
  }
}

try {
  checks += verifyAcpToolSettlement()
  ok(backend.id === 'acp:fake', 'the backend id is acp:<key>')

  // 0. inventory reports only the MCP snapshot actually sent to this session
  const suppliedServers = [{ name: 'dsh', command: 'node', args: ['mcp.mjs'], env: { DSH_URL: 'http://127.0.0.1:1' } }]
  const lent = await backend.open({ kind: 'create', cwd: dir }, { ...host, mcpServers: suppliedServers })
  try {
    ok(lent.ref.sessionId === 'mcp:' + JSON.stringify([{ name: 'dsh', command: 'node', args: ['mcp.mjs'], env: [{ name: 'DSH_URL', value: 'http://127.0.0.1:1' }] }]), 'host MCP servers reach session/new as ACP stdio servers')
    suppliedServers[0]!.name = 'changed-after-open'
    suppliedServers.push({ name: 'not-sent', command: 'node', args: [], env: { DSH_URL: 'not-sent' } })
    const inventory = await lent.capabilities.inventory?.()
    const expected = {
      mcpServers: [{ name: 'dsh', status: 'pending', scope: null }],
      skills: [], subagents: [], instructionFiles: [],
    }
    assert.deepEqual(inventory, expected, 'inventory keeps sent MCP names, unconfirmed status and scope, omitting tool counts and launch credentials')
    checks += 1
    ok((await lent.capabilities.commands?.list())?.some(command => command.name === 'inspect'), 'available commands exist without being reinterpreted as inventory skills')
  } finally {
    await lent.dispose()
  }

  // the channel's expanded text blocks reach the agent in order, images after them;
  // the typed text is sent only when no block carries text
  const inputTrace = join(dir, 'input.jsonl')
  const inputSession = await createAcpBackend({ key: 'input', label: 'Input', command: process.execPath, args: [agentFile], env: { ACP_TEST_INPUT: '1', ACP_TEST_TRACE: inputTrace } }).open({ kind: 'create', cwd: dir }, host)
  try {
    const observed = record(inputSession)
    const submit = async (input: Parameters<AgentSession['submit']>[0]): Promise<void> => {
      const ended = observed.until('turn.end')
      ok((await inputSession.submit(input, 'turn')).accepted, `${input.clientMessageId}: input accepted`)
      await ended
    }
    const typed = 'Explain @source.ts'
    const attached = '<attached-file path="source.ts">const n = 1</attached-file>'
    const image = { id: 'input-image', width: 1, height: 1, mediaType: 'image/png', read: async () => Uint8Array.of(1, 2, 3) }
    await submit({ text: typed, blocks: [{ type: 'text', text: typed }, { type: 'opaque', text: 'not model text' }, { type: 'text', text: attached }, { type: 'text', text: '' }, { type: 'text', text: ' \n' }, { type: 'text', text: attached }], images: [image], clientMessageId: 'expanded' })
    await submit({ text: 'typed fallback', blocks: [{ type: 'opaque', text: 'hidden' }, { type: 'text' }], clientMessageId: 'no-text' })
    const prompts = readFileSync(inputTrace, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.method === 'session/prompt').map(row => row.params.prompt)
    assert.deepEqual(prompts, [
      [{ type: 'text', text: typed }, { type: 'text', text: attached }, { type: 'text', text: ' \n' }, { type: 'text', text: attached }, { type: 'image', data: 'AQID', mimeType: 'image/png' }],
      [{ type: 'text', text: 'typed fallback' }],
    ], 'expanded text blocks reach the agent in order, images after them, typed text only as the fallback')
    checks += 1
    const bubble = observed.events.find(event => event.type === 'user.message' && event.id === 'expanded')
    ok(bubble?.type === 'user.message' && bubble.text === typed, 'the transcript bubble stays the typed text')
  } finally {
    await inputSession.dispose()
  }

  // a new session's host subscribes without reading history()
  const direct = await backend.open({ kind: 'create', cwd: dir }, host)
  const watched = record(direct)
  const shown = watched.until('permission.request')
  await direct.submit({ text: 'slow', clientMessageId: 'direct' }, 'turn')
  await shown
  ok(watched.events.some(e => e.type === 'user.message') && !watched.events.some(e => e.type === 'session.ready'), 'subscribing without history() delivers live events but not the setup seed')
  await direct.dispose()

  // 1. open
  const session = await backend.open({ kind: 'create', cwd: dir }, host)
  ok(session.ref.sessionId === 's1', 'session/new names the session')
  ok(session.status === 'idle', 'a fresh session is idle')
  ok(session.inputConcurrency === 'serial', 'ACP session declares serial inputConcurrency')
  const seed = await session.history()
  ok(seed[0]?.type === 'session.ready' && seed[0].model === 'm1', 'session.ready seeds history with the current model')
  ok(seed.some(e => e.type === 'mode.changed' && e.modeId === 'ask'), 'the current mode is in the seed')
  ok((await session.capabilities.models?.list())?.length === 2, 'models come from session/new')
  ok(session.capabilities.modes?.current() === 'ask', 'modes come from session/new')
  ok(session.capabilities.images === undefined, 'no image capability when the agent declines images')

  // 2. a turn with a rejected permission
  const live = record(session)
  const asked = live.until('permission.request')
  ok((await session.submit({ text: 'go', clientMessageId: 'c1' }, 'followup')).accepted, 'an idle session accepts a followup as its next turn')
  // 3. busy refusal
  const busy = await session.submit({ text: 'again', clientMessageId: 'c2' }, 'followup')
  ok(!busy.accepted && busy.reason === 'busy' && busy.dropped === true, 'a followup during a turn is refused, not queued')
  const request = await asked
  ok(request.type === 'permission.request' && request.request.options.map(o => o.kind).join() === 'allow-once,reject', 'permission options map to the shared kinds')
  ok(
    request.type === 'permission.request'
    && request.request.command === undefined
    && request.request.locations?.[0]?.path === '/project/a.txt'
    && request.request.locations?.[0]?.line === 4
    && request.request.diffs?.[0]?.path === '/project/a.txt'
    && request.request.diffs?.[0]?.oldText === 'before\n'
    && request.request.diffs?.[0]?.newText === 'after\n',
    'the approval carries structured locations and diffs without stringifying raw diff text into command',
  )
  ok(session.status === 'requires-action', 'a parked permission puts the session in requires-action')
  const ended = live.until('turn.end')
  if (request.type === 'permission.request') session.capabilities.permissions?.respond(request.request.requestId, { kind: 'reject' })
  const end = await ended
  ok(end.type === 'turn.end' && end.reason.kind === 'completed' && end.usage?.input === 10, 'end_turn closes the turn with its usage')
  ok(end.type === 'turn.end' && end.cost?.amount === 1.25 && end.cost.currency === 'USD', 'wire usage_update reaches the turn boundary as cumulative cost')
  const types = live.events.map(e => e.type)
  ok(types.indexOf('turn.start') < types.indexOf('user.message'), 'the turn opens before the user message')
  const messages = live.events.filter(e => e.type === 'assistant.message')
  ok(messages.length === 2, 'the tool call splits the reply into two steps')
  const first = messages[0]
  ok(first?.type === 'assistant.message' && first.blocks.map(b => `${b.type}:${b.text}`).join('|') === 'reasoning:thinking|text:Let me write.', 'the first step carries its reasoning and text')
  const result = live.events.find(e => e.type === 'tool.result')
  ok(result?.type === 'tool.result' && result.isError && result.text === 'denied', 'a failed tool settles as an error with its content')
  ok(live.events.some(e => e.type === 'permission.settled' && e.outcome === 'rejected'), 'the rejection is recorded')
  ok(live.events.filter(e => e.type === 'permission.request').length === 1, 'an approval request for another session is never shown')
  ok(live.events.some(e => e.type === 'todo.write' && e.items[0]?.status === 'completed'), 'plans become todo snapshots')
  ok(live.events.filter(e => e.type === 'todo.write').length === 1, 'malformed updates and plans are ignored, keeping the last valid plan')
  ok(session.status === 'idle', 'the session is idle after the turn')
  ok(live.events.filter(e => e.type === 'session.title').map(e => e.title).join('|') === 'Old title|', 'an omitted title keeps the current one and a null title clears it')

  // model switch
  ok((await session.capabilities.models!.set({ model: 'm2' })).kind === 'switched', 'set_model switches')
  ok(session.capabilities.models!.current().model === 'm2', 'the current model follows the switch')

  // 4. cancel
  const parked = live.until('permission.request')
  await session.submit({ text: 'slow', clientMessageId: 'c3' }, 'turn')
  await parked
  const interrupted = live.until('turn.end')
  await session.cancel('user')
  const cancelled = await interrupted
  ok(cancelled.type === 'turn.end' && cancelled.reason.kind === 'interrupted', 'a cancelled prompt ends interrupted')
  ok(live.events.some(e => e.type === 'permission.settled' && e.outcome === 'cancelled'), 'a parked permission settles as cancelled')
  // the 'slow' prompt stays open after its approval, so a stale status cannot be hidden by the turn ending
  const answerer = session.subscribe(batch => {
    for (const e of batch) if (e.type === 'permission.request') session.capabilities.permissions!.respond(e.request.requestId, { kind: 'allow-once' })
  })
  const answered = live.until('permission.settled')
  await session.submit({ text: 'slow', clientMessageId: 'c3b' }, 'turn')
  await answered
  answerer()
  ok(session.status === 'running' && session.capabilities.permissions!.pending().length === 0, 'an approval answered while it is shown leaves the turn running')
  const released = live.until('turn.end')
  await session.cancel('user')
  await released
  await session.dispose()
  ok(session.status === 'disposed', 'dispose ends the session')

  // 5. load
  const resumed = await backend.open({ kind: 'resume', sessionId: 's1', cwd: dir }, host)
  const replay = await resumed.history()
  const user = replay.find(e => e.type === 'user.message')
  ok(user?.type === 'user.message' && user.text === 'hello', 'replayed user chunks merge into one message')
  const reply = replay.find(e => e.type === 'assistant.message')
  ok(reply?.type === 'assistant.message' && reply.blocks[0]?.text === 'hi there', 'the replayed reply settles')
  ok(replay.at(-1)?.type === 'turn.end', 'the replay closes its turn')
  ok(resumed.capabilities.models?.current().model === 'm2', 'the loaded session reports its model')

  // 6. crash
  const tail = record(resumed)
  const crashed = tail.until('turn.end')
  await resumed.submit({ text: 'crash', clientMessageId: 'c4' }, 'turn')
  const crash = await crashed
  ok(crash.type === 'turn.end' && crash.reason.kind === 'error', 'an agent exit ends the turn with an error')
  await new Promise(resolve => setTimeout(resolve, 50))
  ok(resumed.status === 'disposed', 'an exited agent leaves the session disposed')
  ok(!(await resumed.submit({ text: 'x', clientMessageId: 'c5' }, 'turn')).accepted, 'a disposed session refuses input')

  // 7. Discovery stays lazy; unsupported agents are remembered without new processes.
  const traceFile = join(dir, 'catalog-trace.jsonl')
  writeFileSync(traceFile, '')
  const bootsFile = join(dir, 'catalog-boots.txt')
  writeFileSync(bootsFile, '')
  const boots = (): string[] => readFileSync(bootsFile, 'utf8').trim().split('\n').filter(Boolean)
  const catalogBackend = (mode?: string, versionFile?: string) => createAcpBackend({
    key: 'catalog', label: 'Catalog', command: process.execPath, args: [agentFile],
    env: { ACP_TEST_TRACE: traceFile, ACP_TEST_BOOT_TRACE: bootsFile, ...(mode === undefined ? {} : { ACP_TEST_CATALOG: mode }), ...(versionFile === undefined ? {} : { ACP_TEST_VERSION: versionFile }) },
    ...(versionFile === undefined ? {} : { versionArgs: [agentFile, '--version'] }),
  })
  const trace = (): { pid: number; method: string; params: Record<string, unknown> }[] => readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const listing = catalogBackend('supported')
  ok(listing.catalog === undefined, 'no catalog is advertised before executable discovery')
  ok((await listing.detect(host)).installed && listing.catalog !== undefined, 'an installed agent exposes its catalog before capability discovery')
  assert.deepEqual(boots(), [], 'detection does not start an ACP agent')
  checks += 1
  const partials: string[][] = []
  const rows = await listing.catalog!.list({ cwd: '/scope' }, rows => { partials.push(rows.map(row => row.id)) })
  ok(rows.length === 3 && partials.map(rows => rows.length).join() === '2,3', 'pagination publishes cumulative rows and deduplicates session IDs')
  ok(rows[0]?.id === 'listed-2' && rows.find(row => row.id === 'listed-1')?.title.text === 'Updated title', 'rows use agent timestamps and later metadata')
  const unknown = rows.find(row => row.id === 'listed-3')!
  ok(unknown.createdAt === 0 && unknown.updatedAt === 0 && unknown.bytes === undefined && unknown.model === undefined && unknown.hasPrompt, 'missing facts remain unknown; no inferred creation time, model, size, or empty transcript')
  ok(unknown.title.source === 'fallback' && unknown.backendId === 'acp:catalog', 'untitled rows retain fallback provenance and backend identity')
  ok(trace().filter(row => row.method === 'session/list').every(row => row.params.cwd === '/scope'), 'the cwd filter is unchanged across pages')
  const beforeGlobal = trace().length
  await listing.catalog!.list({ allProjects: true, cwd: '/ignored' })
  ok(trace().slice(beforeGlobal).filter(row => row.method === 'session/list').every(row => !('cwd' in row.params)), 'all-project listing omits cwd')
  const beforeDefault = trace().length
  await listing.catalog!.list()
  ok(trace().slice(beforeDefault).filter(row => row.method === 'session/list').every(row => row.params.cwd === host.cwd), 'an unscoped listing filters by the host cwd')
  for (const mode of [undefined, 'null', 'boolean']) {
    const unsupported = catalogBackend(mode)
    const before = boots().length
    ok((await unsupported.detect(host)).installed && unsupported.catalog !== undefined && boots().length === before, `detection does not probe list support (${mode ?? 'absent'})`)
    assert.deepEqual(await unsupported.catalog!.list(), [], 'an unsupported catalog is empty')
    await unsupported.detect(host)
    assert.deepEqual(await unsupported.catalog!.list(), [], 'unsupported discovery survives repeated detection')
    ok(boots().length === before + 1, 'negative capability caching avoids a second agent process')
    checks += 2
  }
  const failed = catalogBackend('initialize-error')
  await failed.detect(host)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const before = boots().length
    await assert.rejects(failed.catalog!.list(), /cannot initialize/u)
    ok(boots().length === before + 1, 'an initialization failure is not cached as missing capability')
    checks += 1
  }
  const versionFile = join(dir, 'catalog-version.txt')
  writeFileSync(versionFile, '1.2.3')
  const versioned = catalogBackend(undefined, versionFile)
  const beforeVersion = boots().length
  ok((await versioned.detect(host)).version === '1.2.3' && boots().length === beforeVersion, 'version detection does not also initialize the agent')
  await versioned.catalog!.list()
  await versioned.detect(host)
  await versioned.catalog!.list()
  ok(boots().length === beforeVersion + 1, 'the same executable and version share a negative discovery result')
  writeFileSync(versionFile, '1.2.4')
  ok((await versioned.detect(host)).version === '1.2.4', 'detection observes a changed executable version')
  await versioned.catalog!.list()
  ok(boots().length === beforeVersion + 2, 'a new executable version needs its own discovery result')
  const repeated = catalogBackend('repeated-cursor')
  await repeated.detect(host)
  await assert.rejects(repeated.catalog!.list(), /repeated cursor/u)
  checks += 1
  const invalid = catalogBackend('invalid-result')
  await invalid.detect(host)
  await assert.rejects(invalid.catalog!.list(), /sessions array/u)
  checks += 1
  const stalled = catalogBackend('hang-page')
  await stalled.detect(host)
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    await assert.rejects(stalled.catalog!.list({}, () => { mock.timers.tick(10_000) }), /timed out/u)
    checks += 1
  } finally {
    mock.timers.reset()
  }
  const stalledDetection = catalogBackend('hang-initialize')
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const before = boots().length
    ok((await stalledDetection.detect(host)).installed && boots().length === before, 'even an agent with a stalled handshake is detected without starting it')
    const listing = stalledDetection.catalog!.list()
    await new Promise<void>(resolve => setImmediate(resolve))
    mock.timers.tick(10_000)
    await assert.rejects(listing, /timed out/u)
    checks += 1
  } finally {
    mock.timers.reset()
  }
  // POSIX agents can answer during SIGTERM cleanup; Windows terminates them directly.
  if (process.platform !== 'win32') {
    const late = catalogBackend('late-initialize')
    await late.detect({ ...host, stderr: line => { if (line === 'discovery-ready') mock.timers.tick(10_000) } })
    const before = boots().length
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await assert.rejects(late.catalog!.list(), /timed out/u, 'a late initialize reply cannot turn a timed-out query into cached unsupported capability')
        checks += 1
      }
    } finally {
      mock.timers.reset()
    }
    ok(boots().length === before + 2, 'both timed-out discoveries start their own process')
  }
  const calls = trace()
  ok(calls.every(row => row.method === 'initialize' || row.method === 'session/list'), 'catalog probing never opens, resumes, or prompts a session')
  ok([...new Set(calls.map(row => row.pid))].every(pid => {
    try { process.kill(pid, 0); return false } catch { return true }
  }), 'successful and failed catalog processes are gone when the operation settles')

  const primed = catalogBackend()
  const primeSession = await primed.open({ kind: 'create', cwd: dir }, host)
  await primeSession.dispose()
  const afterSession = boots().length
  await primed.detect(host)
  assert.deepEqual(await primed.catalog!.list(), [], 'a real session initialization also populates discovery')
  ok(boots().length === afterSession, 'known unsupported discovery does not launch a probe after a session closes')
  checks += 1

  // One connection can serve independent directory queries and its own session.
  const catalogWaiting = Promise.withResolvers<void>()
  const sharedHost = { ...host, stderr: (line: string) => { if (line === 'catalog-waiting') catalogWaiting.resolve() } }
  const shared = catalogBackend('shared')
  await shared.detect({ ...sharedHost })
  // Startup consumers keep this reference before opening with another host object.
  const sharedCatalog = shared.catalog!
  const older = await shared.open({ kind: 'create', cwd: dir }, sharedHost)
  const olderPid = trace().at(-1)!.pid
  const newer = await shared.open({ kind: 'create', cwd: dir }, sharedHost)
  const newerPid = trace().at(-1)!.pid
  try {
    const before = trace().length
    const beforeBorrow = boots().length
    let detecting: Promise<BackendDetection> | undefined
    let unavailable: Promise<boolean> | undefined
    const rows = await sharedCatalog.list({}, () => {
      if (detecting !== undefined) return
      detecting = shared.detect({ ...sharedHost, dataDir: join(dir, 'another-host') })
      unavailable = sharedCatalog.list().then(() => false,
        (error: unknown) => error instanceof Error && /unavailable/u.test(error.message))
    })
    await detecting
    ok(await unavailable, 'a retained catalog rejects while detection is pending instead of reporting a complete empty list')
    ok(rows.length === 3 && boots().length === beforeBorrow
      && trace().slice(before).every(row => row.pid === newerPid && row.method === 'session/list'),
    'a retained catalog borrows the opened host and keeps that source through pagination despite a later detection')
    const foreignBoots = boots().length
    const foreignStart = trace().length
    await sharedCatalog.list()
    ok(boots().length === foreignBoots + 1 && trace().slice(foreignStart).every(row => row.pid !== olderPid && row.pid !== newerPid),
      'a different host cannot borrow an authenticated connection from the same backend instance')
    await shared.detect(sharedHost)
    const liveBoots = boots().length
    let latePartials = 0
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const expired = assert.rejects(sharedCatalog.list({ cwd: '/deferred' }, () => { latePartials += 1 }), /timed out/u)
      await catalogWaiting.promise
      ok((await sharedCatalog.list()).length === 3, 'another listing can finish while one request is pending on the same connection')
      mock.timers.tick(10_000)
      await expired
      checks += 1
    } finally {
      mock.timers.reset()
    }
    await newer.capabilities.models!.set({ model: 'm2' })
    ok(newer.status === 'idle' && latePartials === 0 && boots().length === liveBoots
      && !trace().slice(before).some(row => row.method === 'session/cancel'),
    'a timed-out listing drops its late reply without closing or cancelling the live session')
    await newer.dispose()
    const afterDispose = trace().length
    await sharedCatalog.list()
    ok(boots().length === liveBoots && trace().slice(afterDispose).every(row => row.pid === olderPid && row.method === 'session/list'),
      'disposing the latest session leaves the older live connection available')
    const observed = record(older)
    const ended = observed.until('turn.end')
    await older.submit({ text: 'crash', clientMessageId: 'catalog-crash' }, 'turn')
    await ended
    await sharedCatalog.list()
    const temporaryPid = trace().at(-1)!.pid
    ok(older.status === 'disposed' && boots().length === liveBoots + 1 && temporaryPid !== olderPid && temporaryPid !== newerPid,
      'an exited session is removed and a catalog with no live connection uses a temporary agent')
    assert.throws(() => process.kill(temporaryPid, 0), 'the fallback temporary agent closes after listing')
    checks += 1
  } finally {
    await Promise.all([older.dispose(), newer.dispose()])
  }

  // A host can select a new key through its env getter without detecting again.
  let selectedKey = 'fixture-key-a'
  const previousParent = process.env.ACP_TEST_PARENT_VALUE
  process.env.ACP_TEST_PARENT_VALUE = 'parent-a'
  const changing = createAcpBackend({
    key: 'agy', label: 'Changing environment', command: process.execPath, args: [agentFile],
    env: {
      ACP_TEST_CATALOG: 'environment', ACP_TEST_TRACE: traceFile, ACP_TEST_BOOT_TRACE: bootsFile,
      get GEMINI_API_KEY() { return selectedKey },
    },
  })
  await changing.detect(host)
  const unchanged = await changing.open({ kind: 'create', cwd: dir }, host)
  const originalPid = trace().at(-1)!.pid
  try {
    const before = boots().length
    const start = trace().length
    selectedKey = 'fixture-key-b'
    const rows = await changing.catalog!.list()
    assert.deepEqual({
      ids: rows.map(row => row.id),
      spawned: boots().length - before,
      borrowedOriginal: trace().slice(start).some(row => row.pid === originalPid),
    }, { ids: ['fixture-key-b'], spawned: 1, borrowedOriginal: false },
    'listing uses the current getter environment instead of the live session launched with the previous key')
    checks += 1
    // Match the old explicit key again; only the inherited environment changes.
    selectedKey = 'fixture-key-a'
    process.env.ACP_TEST_PARENT_VALUE = 'parent-b'
    const beforeParent = boots().length
    const parentStart = trace().length
    const inherited = await changing.catalog!.list()
    assert.deepEqual({
      ids: inherited.map(row => row.id), titles: inherited.map(row => row.title.text),
      spawned: boots().length - beforeParent,
      borrowedOriginal: trace().slice(parentStart).some(row => row.pid === originalPid),
    }, { ids: ['fixture-key-a'], titles: ['parent-b'], spawned: 1, borrowedOriginal: false },
    'a changed inherited environment also excludes the old live connection')
    checks += 1
    await unchanged.capabilities.models!.set({ model: 'm2' })
    ok(unchanged.status === 'idle' && trace().at(-1)!.pid === originalPid,
      'changing the catalog environment leaves the original session usable on its own connection')
  } finally {
    if (previousParent === undefined) delete process.env.ACP_TEST_PARENT_VALUE
    else process.env.ACP_TEST_PARENT_VALUE = previousParent
    await unchanged.dispose()
  }

  // 11. TUI identities stay filename-safe without changing the headless API.
  ok(backend.launch === undefined, 'a headless custom agent does not claim a TUI launch id')
  const presets = GENERATED_BACKENDS.filter(entry => entry.manifest.id.startsWith('acp-'))
  assert.deepEqual(presets.map(entry => entry.manifest.id), ACP_PRESETS.map(spec => `acp-${spec.key}`))
  ok(presets.length === acpManifests.length, 'the generated index carries every ACP preset exactly once')
  const statuses: Record<string, BackendDetection> = {}
  const savedPath = process.env.PATH
  // Discovery also scans well-known shim dirs (Homebrew, fnm, …), so an
  // empty PATH alone does not guarantee "not installed" on a developer
  // machine. Point every preset at a guaranteed-absent override so the
  // missing-preset branch is deterministic everywhere.
  const missingHost: BackendHost = { ...host, executableOverride: join(dir, '__acp_definitely_missing__') }
  try {
    process.env.PATH = dir
    for (const entry of presets) {
      const module = await entry.load!()
      const preset = module[entry.manifest.backendExport!] as AgentBackend
      ok(preset.id === entry.manifest.id && preset.launch !== undefined, 'the lazy handler matches its registered id and supports startup')
      statuses[preset.id] = await preset.detect(missingHost)
      ok(!statuses[preset.id]!.installed && Boolean(statuses[preset.id]!.hint), 'a missing preset reports its installation hint')
    }
  } finally {
    if (savedPath === undefined) delete process.env.PATH
    else process.env.PATH = savedPath
  }
  const entries = kernelEntriesOf(presets.map(entry => ({
    id: entry.manifest.id as KernelBackendId,
    manifest: entry.manifest,
    installable: false,
  })))
  const missing = buildKernelCatalog({ current: 'acp-agy', entries, statuses, canInstallSdk: true })
  ok(missing.every(row => !row.selectable && row.installable === undefined && Boolean(row.hint)), 'missing ACP commands remain disabled with hints and no SDK install action')
  const selected = buildKernelCatalog({ current: 'acp-agy', entries, statuses: { ...statuses, 'acp-agy': { installed: true, auth: 'unknown' } } })
  ok(selected.find(row => row.id === 'acp-agy')?.selectable && selected.find(row => row.id === 'acp-agy')?.current, 'an installed ACP command is selectable under its own id')

  const registered = createAcpBackend({ key: 'fake', label: 'Fake', command: process.execPath, args: [agentFile] }, 'acp-fake')
  const opened = await registered.open({ kind: 'create', cwd: dir }, host)
  try {
    ok(opened.ref.backendId === 'acp-fake' && opened.ref.sessionId === 's1', 'the registered host id reaches the session without rewriting its ACP session id')
  } finally {
    await opened.dispose()
  }
  const launch = registered.launch!
  const dataDir = join(dir, 'acp-fake')
  const prefsHost = { ...host, dataDir }
  const prefs = launch.sessionPrefs(prefsHost)
  prefs.setLastSession('s1')
  prefs.touch('s1')
  ok(launch.sessionPrefs(prefsHost).lastSession() === 's1', 'the launcher marker survives a fresh prefs handle')
  const other = launch.sessionPrefs({ ...host, dataDir: join(dir, 'acp-other') })
  ok(other.lastSession() === undefined, 'another backend data directory cannot inherit the marker')
  prefs.forget('another-session')
  ok(prefs.lastSession() === 's1', 'forgetting another session preserves the launch marker')
  prefs.forget('s1')
  ok(prefs.lastSession() === undefined, 'forgetting the current session clears its marker')
  for (let index = 0; index < 205; index += 1) prefs.touch(`used-${index}`)
  const stored = JSON.parse(readFileSync(join(dataDir, 'prefs.json'), 'utf8')) as { lastUsed: Record<string, number> }
  ok(Object.keys(stored.lastUsed).length === 200 && stored.lastUsed['used-204'] !== undefined, 'MRU storage stays bounded and retains the newest touch')
  const memory = launch.sessionPrefs(host)
  memory.setLastSession('memory-only')
  ok(memory.lastSession() === 'memory-only' && launch.sessionPrefs(host).lastSession() === undefined, 'a host without dataDir keeps only its own in-memory marker')
  writeFileSync(join(dataDir, 'prefs.json'), '{broken')
  ok(prefs.lastSession() === undefined, 'a corrupt optional marker reads as absent')
  prefs.setLastSession('repaired')
  ok(launch.sessionPrefs(prefsHost).lastSession() === 'repaired', 'a later marker write repairs corrupt prefs')
  checks += verifyAcpResumeCommand(launch.resumeCommand, dir)

  checks += await verifyAcpResume()
  checks += await verifyAcpClose()
  checks += await verifyAcpConfig()
  checks += await verifyAcpAuth()
  checks += await verifyAcpPresentation()
  checks += verifyAcpUsage()
  checks += await verifyAcpTurnBoundaries()
  checks += verifyAcpPermissionPreview()
  checks += await verifyAcpStartup()
  checks += await verifyAcpRpcEnvelopes()
  checks += await verifyAcpFraming()
  checks += await verifyAcpAgy()
  checks += await verifyAcpAgyModes()
  checks += await verifyAcpUpgrades()
  console.log(`verify:acp-backend OK (${checks} checks)`)
} finally {
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* a child still holds its cwd on Windows */ }
}
