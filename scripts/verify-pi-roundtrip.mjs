/**
 * Explicit Linux ACP/Pi measurement, Node 24+, built-ins only; never installs packages.
 *   node scripts/verify-pi-roundtrip.mjs --self-check
 *   node scripts/verify-pi-roundtrip.mjs --mode fake-pi --adapter-entry /absolute/pi-acp/dist/index.js
 *   node scripts/verify-pi-roundtrip.mjs --mode loopback --adapter-entry /absolute/pi-acp/dist/index.js --pi-command /absolute/bin/pi
 * Optional: --report /absolute/new-report.json --timeout-ms 30000 (1000..60000).
 * Native modes launch installed software. Only --self-check is suitable without
 * authorization to run an agent. No real credentials/profile are read or copied.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { settled } from './lib/term-test.mjs'
import { FAKE_PI, SELF_CHECK_ADAPTER } from './lib/pi-roundtrip-fixtures.mjs'

const HELP = 'Use --self-check, or --mode fake-pi|loopback --adapter-entry <absolute installed JS entry> [--pi-command <absolute executable>] [--report <absolute new JSON file>] [--timeout-ms 30000]'
const PROMPTS = ['probe-one 中文', 'probe-two 😀', 'probe-after-load', 'probe-hold', 'probe-after-cancel']
const reply = text => `reply:${text}`
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = update => update?.content?.type === 'text' && typeof update.content.text === 'string' ? update.content.text : ''

function options(argv) {
  const flags = new Map()
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]
    if (!['--self-check', '--mode', '--adapter-entry', '--pi-command', '--report', '--timeout-ms'].includes(key) || flags.has(key)) throw new Error(HELP)
    if (key === '--self-check') flags.set(key, true)
    else {
      const value = argv[++i]
      if (!value || value.startsWith('--')) throw new Error(HELP)
      flags.set(key, value)
    }
  }
  const selfCheck = flags.has('--self-check')
  if (selfCheck && (flags.has('--mode') || flags.has('--adapter-entry') || flags.has('--pi-command'))) throw new Error('--self-check does not accept installed agent paths')
  const mode = selfCheck ? 'self-check' : flags.get('--mode')
  if (!selfCheck && !['fake-pi', 'loopback'].includes(mode)) throw new Error(HELP)
  const timeoutMs = Number(flags.get('--timeout-ms') ?? 30000)
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) throw new Error('timeout-ms must be an integer from 1000 to 60000')
  const adapterEntry = flags.get('--adapter-entry')
  const piCommand = flags.get('--pi-command')
  if (!selfCheck && (!adapterEntry || !isAbsolute(adapterEntry))) throw new Error('adapter-entry must be an explicit absolute path')
  if (mode === 'loopback' && (!piCommand || !isAbsolute(piCommand))) throw new Error('loopback requires an explicit absolute pi-command')
  if (mode !== 'loopback' && piCommand) throw new Error('pi-command is only used by loopback mode')
  const reportPath = flags.get('--report')
  if (reportPath && (!isAbsolute(reportPath) || existsSync(reportPath))) throw new Error('report must be an absolute path to a new file')
  return { mode, selfCheck, timeoutMs, adapterEntry, piCommand, reportPath }
}

function entryInfo(path, executable = false) {
  assert.ok(statSync(path).isFile(), 'entry must name a regular file')
  accessSync(path, executable ? constants.X_OK : constants.R_OK)
  const actual = realpathSync(path)
  let directory = dirname(actual)
  let pkg
  while (true) {
    const json = join(directory, 'package.json')
    if (existsSync(json)) {
      const parsed = JSON.parse(readFileSync(json, 'utf8'))
      pkg = { name: parsed.name ?? null, version: parsed.version ?? null }
      break
    }
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return { path, realPath: actual, sha256: createHash('sha256').update(readFileSync(actual)).digest('hex'), package: pkg ?? null }
}

function client(entry, cwd, env, timeoutMs, transcript) {
  const child = spawn(process.execPath, [entry], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
  const pending = new Map()
  const updates = []
  let nextId = 1
  let stderr = ''
  let fatal
  let closed = false
  let closeInfo
  let stopPromise
  const closedPromise = new Promise(resolveClosed => child.once('close', (code, signal) => {
    closed = true
    closeInfo = { code, signal }
    fail(new Error(`adapter closed (code=${code}, signal=${signal})`))
    resolveClosed()
  }))
  const fail = error => {
    fatal ??= error
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(error) }
    pending.clear()
  }
  child.once('error', fail)
  child.stdin.on('error', fail)
  child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-8192) })
  const send = message => {
    if (fatal) throw fatal
    transcript.push({ direction: 'client', message })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  }
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      if (line.length > 2 * 1024 * 1024 || transcript.length > 4000) throw new Error('probe transcript limit exceeded')
      const message = JSON.parse(line)
      if (!record(message) || message.jsonrpc !== '2.0') throw new Error('invalid ACP response envelope')
      transcript.push({ direction: 'agent', message })
      if (message.method === 'session/update') {
        if (!record(message.params) || !record(message.params.update)) throw new Error('invalid ACP update container')
        updates.push(message.params)
      } else if (message.method !== undefined && message.id !== undefined) {
        // The minimum text fixture never asks for permission or external services.
        // Refuse an unexpected callback; it must not turn into automatic approval.
        send({ id: message.id, error: { code: -32601, message: 'Unexpected callback in text roundtrip probe' } })
        fail(new Error(`unexpected agent request: ${message.method}`))
      } else if (message.method === undefined) {
        const request = pending.get(message.id)
        if (!request) return
        pending.delete(message.id)
        clearTimeout(request.timer)
        if (Object.hasOwn(message, 'result') === Object.hasOwn(message, 'error')) return request.reject(new Error('invalid ACP response shape'))
        if (Object.hasOwn(message, 'error')) return request.reject(new Error(`ACP error: ${JSON.stringify(message.error)}`))
        request.resolve(message.result)
      }
    } catch (error) { fail(error) }
  })
  const request = (method, params) => {
    if (fatal) return Promise.reject(fatal)
    const id = nextId++
    return new Promise((resolveRequest, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out after ${timeoutMs} ms`)) }, timeoutMs)
      pending.set(id, { resolve: resolveRequest, reject, timer })
      try { send({ id, method, params }) } catch (error) { pending.delete(id); clearTimeout(timer); reject(error) }
    })
  }
  const groupAlive = () => {
    if (child.pid === undefined) return false
    try { process.kill(-child.pid, 0); return true } catch (error) { if (error.code === 'ESRCH') return false; throw error }
  }
  const signal = name => {
    if (child.pid === undefined) return
    try { process.kill(-child.pid, name) } catch (error) { if (error.code !== 'ESRCH') throw error }
  }
  const close = () => stopPromise ??= (async () => {
    child.stdin.end()
    const normal = await settled(() => closed && !groupAlive(), { timeoutMs: 5000 })
    if (!normal) {
      signal('SIGTERM')
      if (!await settled(() => closed && !groupAlive(), { timeoutMs: 2000 })) signal('SIGKILL')
      await settled(() => closed && !groupAlive(), { timeoutMs: 2000 })
    }
    if (closed) await closedPromise
    return { normal, closed, groupGone: !groupAlive(), ...closeInfo, stderr }
  })()
  return { request, notify: (method, params) => send({ method, params }), updates, close, pending, get error() { return fatal }, get stderr() { return stderr } }
}

async function provider() {
  const requests = []
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') throw new Error('unexpected loopback provider route')
      let raw = ''
      for await (const chunk of request) { raw += chunk; if (raw.length > 1024 * 1024) throw new Error('provider body limit exceeded') }
      const body = JSON.parse(raw)
      assert.equal(body.model, 'probe-model')
      assert.equal(body.stream, true)
      const user = body.messages?.findLast(message => message.role === 'user')
      const input = typeof user?.content === 'string' ? user.content : user?.content?.map(block => block.text ?? '').join('')
      if (!PROMPTS.includes(input)) throw new Error('unexpected loopback prompt')
      const item = { input, held: input === 'probe-hold', closed: false }
      requests.push(item)
      response.once('close', () => { item.closed = true })
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      const chunk = (delta, finish_reason) => `data: ${JSON.stringify({ id: `probe-${requests.length}`, object: 'chat.completion.chunk', created: 1, model: 'probe-model', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
      response.write(chunk({ role: 'assistant', content: item.held ? 'probe-holding' : reply(input) }, null))
      if (!item.held) response.end(chunk({}, 'stop') + 'data: [DONE]\n\n')
    } catch (error) {
      requests.push({ error: error instanceof Error ? error.message : String(error) })
      if (!response.headersSent) response.writeHead(500, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'loopback fixture rejected the request' } }))
    }
  })
  await new Promise((resolveListen, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolveListen) })
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`, requests,
    close: () => new Promise(resolveClose => { server.closeAllConnections(); server.close(resolveClose) }),
  }
}

async function scenario(config, report, localProvider) {
  const { workspace, env, entry, timeoutMs } = config
  let active
  const initialized = async () => {
    const wire = []
    report.connections.push({ wire })
    active = client(entry, workspace, env, timeoutMs, wire)
    const init = await active.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'dsh-pi-roundtrip-probe', version: '1' } })
    assert.equal(init.protocolVersion, 1)
    assert.equal(init.agentCapabilities?.loadSession, true, 'adapter must advertise loadSession for this probe')
    assert.ok(record(init.agentCapabilities?.sessionCapabilities?.list), 'adapter must advertise session/list')
    report.agent = { info: init.agentInfo ?? null, authMethods: init.authMethods ?? [], capabilities: init.agentCapabilities }
    return init
  }
  const finishProcess = async () => {
    if (!active) return
    const current = active
    active = undefined
    const close = await current.close()
    report.connections.at(-1).close = close
    assert.ok(close.normal && close.closed && close.groupGone, 'adapter/Pi group did not close normally; forced cleanup is not a pass')
    assert.equal(close.code, 0, 'adapter exited unsuccessfully')
  }
  try {
    let init = await initialized()
    const state = await active.request('session/new', { cwd: workspace, mcpServers: [] })
    assert.equal(typeof state.sessionId, 'string')
    assert.ok(state.sessionId.length > 0)
    const sessionId = state.sessionId
    report.cases.push({ name: 'new', status: 'PASS' })
    const prompt = async (input, name) => {
      const from = active.updates.length
      const result = await active.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: input }] })
      assert.equal(result.stopReason, 'end_turn')
      const text = active.updates.slice(from).filter(item => item.sessionId === sessionId && item.update.sessionUpdate === 'agent_message_chunk').map(item => textOf(item.update)).join('')
      assert.equal(text, reply(input), `${name}: unexpected, lost or duplicated text`)
      report.cases.push({ name, status: 'PASS', stopReason: result.stopReason })
    }
    await prompt(PROMPTS[0], 'first-text-turn')
    await prompt(PROMPTS[1], 'second-text-turn')
    const seen = new Set()
    let cursor
    let listed = false
    for (let page = 0; page < 10; page++) {
      const list = await active.request('session/list', { cwd: workspace, ...(cursor === undefined ? {} : { cursor }) })
      assert.ok(Array.isArray(list.sessions))
      listed ||= list.sessions.some(item => item.sessionId === sessionId && item.cwd === workspace)
      if (list.nextCursor == null) break
      assert.equal(typeof list.nextCursor, 'string')
      assert.ok(!seen.has(list.nextCursor), 'session/list repeated a cursor')
      seen.add(list.nextCursor)
      cursor = list.nextCursor
      if (page === 9) throw new Error('session/list exceeded the bounded page limit')
    }
    assert.ok(listed, 'new session missing from session/list')
    report.cases.push({ name: 'list', status: 'PASS' })
    if (record(init.agentCapabilities?.sessionCapabilities?.close)) {
      await active.request('session/close', { sessionId })
      report.cases.push({ name: 'close-session', status: 'PASS' })
    } else report.cases.push({ name: 'close-session', status: 'NOT_RUN', reason: 'capability not advertised' })
    await finishProcess()
    report.cases.push({ name: 'close-first-process-group', status: 'PASS' })
    init = await initialized()
    await active.request('session/load', { sessionId, cwd: workspace, mcpServers: [] })
    const replay = active.updates.filter(item => item.sessionId === sessionId)
    for (const input of PROMPTS.slice(0, 2)) {
      assert.equal(replay.filter(item => item.update.sessionUpdate === 'user_message_chunk' && textOf(item.update) === input).length, 1, 'replay must include each original user message once')
      assert.equal(replay.filter(item => item.update.sessionUpdate === 'agent_message_chunk' && textOf(item.update) === reply(input)).length, 1, 'replay must include each original assistant message once')
    }
    report.cases.push({ name: 'load-after-fresh-process', status: 'PASS' })
    await prompt(PROMPTS[2], 'text-after-load')
    const from = active.updates.length
    let completed = false
    const cancelled = active.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: PROMPTS[3] }] })
    cancelled.then(() => { completed = true }, () => { completed = true })
    assert.ok(await settled(() => active.error || active.updates.slice(from).some(item => item.sessionId === sessionId && textOf(item.update).includes('probe-holding')), { timeoutMs }), 'held prompt produced no observable output')
    if (active.error) throw active.error
    assert.equal(completed, false, 'prompt completed before cancellation while the fixture was holding it')
    if (localProvider) {
      assert.ok(await settled(() => localProvider.requests.some(item => item.input === PROMPTS[3] && item.held && !item.closed), { timeoutMs }), 'held provider request was not observed before cancellation')
    }
    active.notify('session/cancel', { sessionId })
    assert.equal((await cancelled).stopReason, 'cancelled')
    if (localProvider) assert.ok(await settled(() => localProvider.requests.some(item => item.held && item.closed), { timeoutMs }), 'cancel did not close the held provider request')
    report.cases.push({ name: 'cancel-observed-active-turn', status: 'PASS' })
    await prompt(PROMPTS[4], 'text-after-cancel')
    await finishProcess()
    report.cases.push({ name: 'close-final-process-group', status: 'PASS' })
  } finally {
    if (active) {
      const close = await active.close()
      report.connections.at(-1).close = close
      active = undefined
    }
  }
}

async function run(opts) {
  if (process.platform !== 'linux') throw new Error('This probe measures Linux processes; other platforms are NOT_RUN')
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Use Node 24 or newer for this probe')
  const root = mkdtempSync(join(tmpdir(), 'verify-pi-roundtrip-'))
  const home = join(root, 'home')
  const agent = join(root, 'agent')
  const workspace = join(root, 'workspace 中文')
  const temporary = join(root, 'tmp')
  for (const path of [home, agent, workspace, temporary]) mkdirSync(path)
  const fake = join(root, 'fake pi')
  const trace = join(root, 'pi-trace.jsonl')
  writeFileSync(fake, FAKE_PI)
  chmodSync(fake, 0o755)
  writeFileSync(trace, '')
  const report = {
    schema: 1, mode: opts.mode, status: 'FAIL', startedAt: new Date().toISOString(),
    runtime: { node: process.version, platform: process.platform, arch: process.arch, glibc: process.report?.getReport().header.glibcVersionRuntime ?? null },
    client: 'standalone ACP probe; DSH AcpConnection/AcpTranslator/App NOT_RUN',
    scope: opts.selfCheck ? 'synthetic self-check only; installed pi-acp/Pi NOT_RUN' : opts.mode === 'fake-pi' ? 'installed pi-acp with generated fake Pi; real Pi/model NOT_RUN' : 'installed pi-acp and Pi with loopback synthetic provider; external model/auth NOT_RUN',
    cases: [], connections: [],
  }
  let localProvider
  try {
    let entry = opts.adapterEntry
    if (opts.selfCheck) { entry = join(root, 'self-check-adapter.mjs'); writeFileSync(entry, SELF_CHECK_ADAPTER) }
    report.adapterEntry = entryInfo(entry)
    const piCommand = opts.mode === 'loopback' ? opts.piCommand : fake
    report.piCommand = entryInfo(piCommand, true)
    if (opts.mode === 'loopback' || opts.selfCheck) localProvider = await provider()
    const env = {
      PATH: [...new Set([dirname(process.execPath), dirname(piCommand), '/usr/bin', '/bin'])].join(':'),
      HOME: home, USERPROFILE: home, TMPDIR: temporary, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
      PI_CODING_AGENT_DIR: agent, PI_ACP_PI_COMMAND: piCommand, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1',
      NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', DSH_PI_PROBE_TRACE: trace,
    }
    writeFileSync(join(agent, 'settings.json'), JSON.stringify({ defaultProvider: 'probe', defaultModel: 'probe-model', quietStartup: true }))
    if (localProvider) writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { probe: { baseUrl: localProvider.url, api: 'openai-completions', apiKey: 'local-test-only', models: [{ id: 'probe-model', name: 'Probe model', contextWindow: 8192, maxTokens: 256 }] } } }))
    if (opts.selfCheck) {
      const response = await fetch(localProvider.url + '/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'probe-model', stream: true, messages: [{ role: 'user', content: PROMPTS[0] }] }) })
      assert.equal(response.status, 200)
      const body = await response.text()
      assert.ok(body.includes(reply(PROMPTS[0])) && body.endsWith('data: [DONE]\n\n'))
      report.cases.push({ name: 'loopback-SSE-fixture-self-check', status: 'PASS' })
    }
    await scenario({ workspace, env, entry, timeoutMs: opts.timeoutMs }, report, opts.mode === 'loopback' ? localProvider : undefined)
    if (opts.mode === 'loopback') {
      assert.deepEqual(localProvider.requests.map(item => item.input), PROMPTS, 'unexpected provider requests or implicit retries')
      report.providerRequests = localProvider.requests
    } else {
      const rows = readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      assert.deepEqual(rows.filter(row => row.kind === 'command' && row.type === 'prompt').map(row => row.message), PROMPTS, 'fake Pi observed duplicate or missing prompts')
      assert.equal(rows.filter(row => row.kind === 'start').length, 2, 'load must start a fresh Pi child')
      assert.deepEqual(rows.filter(row => row.kind === 'event' && ['agent_start', 'agent_end', 'agent_settled'].includes(row.type)).map(row => row.type), PROMPTS.flatMap(() => ['agent_start', 'agent_end', 'agent_settled']), 'fake Pi must emit complete settled lifecycles')
      report.cases.push({ name: 'fake-pi-settled-lifecycles', status: 'PASS' })
      report.fakePiTrace = rows
    }
    report.cases.push({ name: 'exact-prompt-count-no-retry', status: 'PASS' })
    report.status = 'PASS'
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error)
  } finally {
    await localProvider?.close()
    report.finishedAt = new Date().toISOString()
    rmSync(root, { recursive: true, force: true })
  }
  return report
}

try {
  const opts = options(process.argv.slice(2))
  const report = await run(opts)
  const json = JSON.stringify(report, null, 2) + '\n'
  if (opts.reportPath) writeFileSync(opts.reportPath, json, { flag: 'wx', mode: 0o600 })
  process.stdout.write(json)
  if (report.status !== 'PASS') process.exitCode = 1
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n')
  process.exitCode = 1
}
