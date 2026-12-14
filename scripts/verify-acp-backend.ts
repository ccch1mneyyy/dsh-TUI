/**
 * 通用 ACP 后端回归（`src/backends/acp/`）：用一个假的 ACP agent 进程（本脚本
 * 写出的 node 子程序，按 JSON-RPC/NDJSON 应答），不依赖任何真 agent，钉住：
 *   1. initialize → session/new：模型、模式进入能力，session.ready 进历史种子；
 *   2. 一轮对话：流式 delta → 工具调用 → 权限请求（拒绝）→ 工具失败 → 新一步回复 → turn.end；
 *   3. 回合进行中再提交被拒（ACP 没有输入队列，不在这里排队重放）；
 *   4. 取消：发 session/cancel，回合以 interrupted 结束，挂起的权限按 cancelled 结算；
 *   5. session/load：回放进历史（用户消息合并、助手消息、回合收尾），之后可续聊；
 *   6. agent 进程意外退出：回合以 error 结束，会话进入 disposed；
 *   7. 预设的宿主身份、未安装提示、选择器禁用与启动记忆隔离。
 * 运行：node --import tsx/esm scripts/verify-acp-backend.ts
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentBackend, BackendDetection, BackendHost } from '../src/agent/backend.js'
import type { KernelBackendId } from '../src/kernelPrefs.js'
import type { AgentEvent } from '../src/agent/events.js'
import type { AgentSession } from '../src/agent/session.js'
import { ACP_PRESETS, createAcpBackend } from '../src/backends/acp/backend.js'
import { manifest as acpManifests } from '../src/backends/acp/manifest.js'
import { GENERATED_BACKENDS } from '../src/dsh-adapter/backends.generated.js'
import { buildKernelCatalog, kernelEntriesOf } from '../src/components/kernelCatalog.js'

const FAKE_AGENT = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin })
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } })
let nextId = 1000
const waiting = new Map()
let cancelPrompt
rl.on('line', line => {
  const m = JSON.parse(line)
  if (m.method === undefined) { waiting.get(m.id)?.(m.result); return }
  const p = m.params
  switch (m.method) {
    case 'initialize':
      return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: false } }, agentInfo: { name: 'fake', version: '9.9.9' } } })
    case 'session/new':
      return send({ id: m.id, result: { sessionId: 's1', models: { currentModelId: 'm1', availableModels: [{ modelId: 'm1', name: 'Model One' }, { modelId: 'm2', name: 'Model Two' }] }, modes: { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask' }, { id: 'auto', name: 'Auto' }] } } })
    case 'session/load':
      update(p.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hel' } })
      update(p.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'lo' } })
      update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi there' } })
      return send({ id: m.id, result: { models: { currentModelId: 'm2', availableModels: [] } } })
    case 'session/set_model':
      return send({ id: m.id, result: {} })
    case 'session/cancel':
      cancelPrompt?.()
      return
    case 'session/prompt': {
      const text = p.prompt[0].text
      if (text === 'crash') process.exit(3)
      if (text === 'slow') { cancelPrompt = () => send({ id: m.id, result: { stopReason: 'cancelled' } }); askPermission(p.sessionId, () => {}); return }
      update(p.sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } })
      update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Let me ' } })
      update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'write.' } })
      update(p.sessionId, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Write a.txt', kind: 'edit', status: 'pending', rawInput: { path: 'a.txt' } })
      askPermission(p.sessionId, outcome => {
        const allowed = outcome.outcome === 'selected' && outcome.optionId === 'yes'
        update(p.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: allowed ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: allowed ? 'written' : 'denied' } }] })
        update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } })
        update(p.sessionId, { sessionUpdate: 'plan', entries: [{ content: 'write', status: 'completed', priority: 'high' }] })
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
  send({ id, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 't1', title: 'Write a.txt' }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Deny', kind: 'reject_once' }] } })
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
  ok(backend.id === 'acp:fake', 'the backend id is acp:<key>')

  // 1. open
  const session = await backend.open({ kind: 'create', cwd: dir }, host)
  ok(session.ref.sessionId === 's1', 'session/new names the session')
  ok(session.status === 'idle', 'a fresh session is idle')
  const seed = await session.history()
  ok(seed[0]?.type === 'session.ready' && seed[0].model === 'm1', 'session.ready seeds history with the current model')
  ok(seed.some(e => e.type === 'mode.changed' && e.modeId === 'ask'), 'the current mode is in the seed')
  ok((await session.capabilities.models?.list())?.length === 2, 'models come from session/new')
  ok(session.capabilities.modes?.current() === 'ask', 'modes come from session/new')
  ok(session.capabilities.images === undefined, 'no image capability when the agent declines images')

  // 2. a turn with a rejected permission
  const live = record(session)
  const asked = live.until('permission.request')
  ok((await session.submit({ text: 'go', clientMessageId: 'c1' }, 'turn')).accepted, 'an idle session accepts a turn')
  // 3. busy refusal
  const busy = await session.submit({ text: 'again', clientMessageId: 'c2' }, 'turn')
  ok(!busy.accepted && busy.dropped === true, 'a submission during a turn is refused, not queued')
  const request = await asked
  ok(request.type === 'permission.request' && request.request.options.map(o => o.kind).join() === 'allow-once,reject', 'permission options map to the shared kinds')
  ok(session.status === 'requires-action', 'a parked permission puts the session in requires-action')
  const ended = live.until('turn.end')
  if (request.type === 'permission.request') session.capabilities.permissions?.respond(request.request.requestId, { kind: 'reject' })
  const end = await ended
  ok(end.type === 'turn.end' && end.reason.kind === 'completed' && end.usage?.input === 10, 'end_turn closes the turn with its usage')
  const types = live.events.map(e => e.type)
  ok(types.indexOf('turn.start') < types.indexOf('user.message'), 'the turn opens before the user message')
  const messages = live.events.filter(e => e.type === 'assistant.message')
  ok(messages.length === 2, 'the tool call splits the reply into two steps')
  const first = messages[0]
  ok(first?.type === 'assistant.message' && first.blocks.map(b => `${b.type}:${b.text}`).join('|') === 'reasoning:thinking|text:Let me write.', 'the first step carries its reasoning and text')
  const result = live.events.find(e => e.type === 'tool.result')
  ok(result?.type === 'tool.result' && result.isError && result.text === 'denied', 'a failed tool settles as an error with its content')
  ok(live.events.some(e => e.type === 'permission.settled' && e.outcome === 'rejected'), 'the rejection is recorded')
  ok(live.events.some(e => e.type === 'todo.write' && e.items[0]?.status === 'completed'), 'plans become todo snapshots')
  ok(session.status === 'idle', 'the session is idle after the turn')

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

  // 7. TUI identities stay filename-safe without changing the headless API.
  ok(backend.launch === undefined, 'a headless custom agent does not claim a TUI launch id')
  const presets = GENERATED_BACKENDS.filter(entry => entry.manifest.id.startsWith('acp-'))
  assert.deepEqual(presets.map(entry => entry.manifest.id), ACP_PRESETS.map(spec => `acp-${spec.key}`))
  ok(presets.length === acpManifests.length, 'the generated index carries every ACP preset exactly once')
  const statuses: Record<string, BackendDetection> = {}
  const savedPath = process.env.PATH
  try {
    process.env.PATH = dir
    for (const entry of presets) {
      const module = await entry.load!()
      const preset = module[entry.manifest.backendExport!] as AgentBackend
      ok(preset.id === entry.manifest.id && preset.launch !== undefined, 'the lazy handler matches its registered id and supports startup')
      statuses[preset.id] = await preset.detect(host)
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
  ok(launch.resumeCommand('s1') === "dsh-tui --backend acp-fake --resume 's1'", 'the resume command names the same registered backend')

  console.log(`verify:acp-backend OK (${checks} checks)`)
} finally {
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* a child still holds its cwd on Windows */ }
}
