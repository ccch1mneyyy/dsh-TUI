/** Startup failures and launch arguments over real Node fake processes. */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { release, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BackendHost } from '../../src/agent/backend.js'
import { createAcpBackend } from '../../src/backends/acp/backend.js'
import { AcpConnection } from '../../src/backends/acp/rpc.js'

const FAKE_AGENT = String.raw`
const mode = process.env.ACP_STARTUP_MODE
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  require('node:fs').appendFileSync(process.env.ACP_STARTUP_TRACE, m.method + '\n')
  if (m.method !== 'initialize') return send({ id: m.id, result: { sessionId: 4 } })
  if (mode === 'version') return send({ id: m.id, result: { protocolVersion: 99 } })
  if (mode === 'exit') return process.stderr.write('configuration file missing', () => process.exit(7))
  send({ id: m.id, result: { protocolVersion: 1 } })
})
`

// Answers with the path it was started as, so the caller sees which copy ran.
const LOOKUP_AGENT = String.raw`
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
if (process.argv.includes('--version')) {
  if (process.env.ACP_LOOKUP === 'configured') console.log('6.7.8')
} else require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  send({ id: m.id, result: m.method === 'initialize' ? { protocolVersion: 1 } : { sessionId: process.argv0 } })
})
`

const LAUNCH_AGENT = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin })
const watchdog = setTimeout(() => process.exit(71), 15000)
const send = (message, done) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n', done)
rl.on('close', () => { clearTimeout(watchdog); process.exit(0) })
rl.on('line', line => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  switch (message.method) {
    case 'initialize':
      return send({ id: message.id, result: {
        protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'launch-fixture', version: '1' },
        _meta: { launch: { argv: process.argv.slice(2), cwd: process.cwd() } },
      } })
    case 'session/new':
      return send({ id: message.id, result: { sessionId: 'launch-session' } })
    case 'session/prompt':
      send({ method: 'session/update', params: { sessionId: message.params.sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'launched 中文' },
      } } })
      return send({ id: message.id, result: { stopReason: 'end_turn' } }, () => {
        clearTimeout(watchdog)
        process.exit(0)
      })
    default:
      return send({ id: message.id, error: { code: -32601, message: 'fixture method not found' } })
  }
})
`

const ARGUMENTS = ['plain', 'two words', '中文参数', '空白 中文', '', 'a"b c', 'C:\\目录 with space\\tail\\']
const SHIM = '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"%ACP_LAUNCH_TEST_NODE%" "%~dp0fake-agent.cjs" %*\r\nexit /b %errorlevel%\r\n'

interface LaunchCase {
  readonly name: string
  readonly directory: string
  readonly shim?: string
  readonly args: readonly string[]
}

interface Outcome {
  readonly name: string
  readonly status: 'PASS' | 'FAIL' | 'NOT_RUN'
  readonly detail?: string
  readonly stderr?: readonly string[]
  readonly argv?: readonly string[]
}

async function deadline<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('ACP launch fixture timed out after 10 seconds')), 10_000)
    })])
  } finally {
    clearTimeout(timer)
  }
}

/** Uses the production transport and actual child argv, never an argv parser model. */
async function verifyLaunchCases(directory: string): Promise<number> {
  const cases: readonly LaunchCase[] = [
    { name: 'node-control', directory: 'direct 中文 path', args: ARGUMENTS },
    { name: 'cmd-basic', directory: 'ascii', shim: 'agent.cmd', args: ['plain'] },
    { name: 'cmd-spaces', directory: 'path with spaces', shim: 'agent shim.cmd', args: ['two words', '', 'tail\\'] },
    { name: 'cmd-unicode', directory: '中文目录', shim: '代理.cmd', args: ['中文参数', '空白 中文'] },
    { name: 'cmd-mixed', directory: '中文 path with spaces', shim: '代理 shim.cmd', args: ARGUMENTS },
    { name: 'cmd-bin-forwarder', directory: join('node_modules', '.bin'), shim: 'fake-acp.cmd', args: ARGUMENTS },
    { name: 'bat-mixed', directory: 'batch 中文 path', shim: '代理 shim.bat', args: ARGUMENTS },
  ]
  const outcomes: Outcome[] = []
  const sanitize = (value: string): string => value.split(directory).join('<fixture>').split(process.execPath).join('<node>')
  let checks = 0
  for (const item of cases) {
    if (item.shim !== undefined && process.platform !== 'win32') {
      outcomes.push({ name: item.name, status: 'NOT_RUN', detail: 'native Windows cmd requires a Windows host' })
      continue
    }
    const cwd = join(directory, item.directory)
    mkdirSync(cwd, { recursive: true })
    const script = join(cwd, 'fake-agent.cjs')
    writeFileSync(script, LAUNCH_AGENT)
    if (item.shim !== undefined) writeFileSync(join(cwd, item.shim), SHIM)
    const stderr: string[] = []
    const updates: unknown[] = []
    let argv: readonly string[] | undefined
    let onExit!: (info: { code: number | null; signal: string | null; error?: Error }) => void
    const exited = new Promise<{ code: number | null; signal: string | null; error?: Error }>(resolve => { onExit = resolve })
    const connection = new AcpConnection({
      command: item.shim === undefined ? process.execPath : join(cwd, item.shim),
      args: item.shim === undefined ? [script, ...item.args] : item.args,
      cwd,
      env: { ACP_LAUNCH_TEST_NODE: process.execPath },
    }, {
      notification(method, params) { if (method === 'session/update') updates.push(params) },
      request: async () => null,
      stderr(line) { stderr.push(sanitize(line).slice(0, 512)); if (stderr.length > 4) stderr.shift() },
      exit: onExit,
    })
    try {
      await deadline((async () => {
        const init = await connection.request<{ protocolVersion: number; _meta: { launch: { argv: string[]; cwd: string } } }>('initialize', {
          protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'launch-check', version: '1' },
        })
        assert.equal(init.protocolVersion, 1, 'initialize reaches the fixture')
        argv = init._meta.launch.argv
        assert.deepEqual(argv, item.args, 'the actual child receives each launch argument unchanged')
        assert.equal(realpathSync(init._meta.launch.cwd), realpathSync(cwd), 'the child retains the configured cwd')
        const session = await connection.request<{ sessionId: string }>('session/new', { cwd, mcpServers: [] })
        assert.equal(session.sessionId, 'launch-session', 'session/new reaches the same child')
        const prompt = await connection.request<{ stopReason: string }>('session/prompt', {
          sessionId: session.sessionId, prompt: [{ type: 'text', text: 'launch check 中文' }],
        })
        assert.equal(prompt.stopReason, 'end_turn', 'the child completes one prompt')
        assert.deepEqual(updates, [{ sessionId: 'launch-session', update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'launched 中文' },
        } }], 'UTF-8 ACP notifications arrive through the shim')
        const exit = await exited
        assert.ok(exit.code === 0 && exit.signal === null && exit.error === undefined, 'the fixture exits cleanly')
      })())
      checks += 7
      outcomes.push({ name: item.name, status: 'PASS', argv })
    } catch (error) {
      outcomes.push({ name: item.name, status: 'FAIL', detail: sanitize(error instanceof Error ? error.message : String(error)), stderr, argv: argv?.map(sanitize) })
    } finally {
      await connection.close()
    }
  }
  console.log(JSON.stringify({ check: 'acp-windows-launch', node: process.version, platform: process.platform, arch: process.arch, release: release(), outcomes }, null, 2))
  const failed = outcomes.filter(outcome => outcome.status === 'FAIL')
  assert.equal(failed.length, 0, `ACP launch cases failed: ${failed.map(outcome => outcome.name).join(', ')}`)
  return checks
}

export async function verifyAcpStartup(): Promise<number> {
  let checks = 0
  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-startup-'))
  const script = join(dir, 'agent.cjs')
  const traceFile = join(dir, 'trace.txt')
  writeFileSync(script, FAKE_AGENT)
  const logs: string[] = []
  const host: BackendHost = { cwd: dir, locale: () => 'en', debug() {}, warn() {}, stderr: line => { logs.push(line) } }
  const open = (mode: string) => createAcpBackend({
    key: 'startup', label: 'Startup', command: process.execPath, args: [script],
    env: { ACP_STARTUP_MODE: mode, ACP_STARTUP_TRACE: traceFile },
  }).open({ kind: 'create', cwd: dir }, host)
  try {
    writeFileSync(traceFile, '')
    await assert.rejects(open('version'), /protocol version 99; this client supports 1/u)
    assert.equal(readFileSync(traceFile, 'utf8'), 'initialize\n', 'an unsupported protocol version never reaches session/new')
    checks += 2
    await assert.rejects(open('bad-id'), /returned no session id/u, 'a non-string session id fails setup')
    checks += 1
    await assert.rejects(open('exit'), /exited/u)
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.ok(logs.includes('configuration file missing'), 'a last stderr line without a newline still reaches the host')
    checks += 2

    // POSIX lookup follows the launch's own PATH and cwd and needs no `which`;
    // Windows keeps `where`, which this fixture (a symlinked node) cannot use.
    if (process.platform !== 'win32') {
      const lookup = join(dir, 'lookup.cjs')
      writeFileSync(lookup, LOOKUP_AGENT)
      for (const project of ['first', 'second']) {
        mkdirSync(join(dir, project, 'bin'), { recursive: true })
        symlinkSync(process.execPath, join(dir, project, 'bin', 'acp-lookup-fixture'))
      }
      const backend = createAcpBackend({
        key: 'lookup', label: 'Lookup', command: 'acp-lookup-fixture', args: [lookup], versionArgs: [lookup, '--version'],
        env: { PATH: 'bin', ACP_LOOKUP: 'configured' },
      })
      const detected = await backend.detect({ ...host, cwd: join(dir, 'first') })
      assert.ok(detected.installed && detected.version === '6.7.8', 'a command on the configured PATH is found, and its version probe runs with that environment')
      const session = await backend.open({ kind: 'create', cwd: join(dir, 'second') }, { ...host, cwd: join(dir, 'first') })
      assert.equal(session.ref.sessionId, join(dir, 'second', 'bin', 'acp-lookup-fixture'), 'a session opened elsewhere resolves the command from its own cwd')
      await session.dispose()
      checks += 2
    }
    checks += await verifyLaunchCases(dir)
    return checks
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
