/** Startup diagnostics over real Node fake processes, without a real agent. */
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock } from 'node:test'
import type { BackendHost } from '../../src/agent/backend.js'
import type { AgentSession } from '../../src/agent/session.js'
import { createAcpBackend } from '../../src/backends/acp/backend.js'

const FAKE_AGENT = String.raw`
const fs = require('node:fs')
const mode = process.env.ACP_STARTUP_MODE
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  fs.appendFileSync(process.env.ACP_STARTUP_TRACE, JSON.stringify({ mode, method: m.method, pid: process.pid }) + '\n')
  const reply = result => send({ id: m.id, result })
  const fail = (code, message) => send({ id: m.id, error: { code, message } })
  if (m.method === 'initialize') {
    if (mode === 'version') return reply({ protocolVersion: 99 })
    if (mode === 'missing-version') return reply({})
    if (mode === 'null-initialize') return reply(null)
    if (mode === 'method') return fail(-32601, 'initialize unavailable')
    if (mode === 'auth-initialize') return fail(-32000, 'Authentication required')
    if (mode === 'hold-initialize') return process.stderr.write('startup-ready\n')
    if (mode === 'exit') return process.stderr.write('configuration file missing (observed tail)', () => process.exit(7))
    process.stderr.write('ordinary login token check; continuing normally\n')
    return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } })
  }
  if (m.method === 'session/new' || m.method === 'session/load') {
    if (mode === 'load-invalid') return reply(null)
    if (mode === 'load-array') return reply([])
    if (mode === 'multiline') return process.stderr.write(process.env.ACP_TEST_API_KEY + '\n', () => fail(-32603, 'setup failed'))
    if (mode === 'hold-new') return process.stderr.write('startup-ready\n')
    if (mode === 'auth-new') return fail(-32000, 'Authentication required')
    if (mode === 'bad-id') return reply({ sessionId: 4 })
    if (mode === 'generic') return fail(-32603, 'configuration rejected')
    if (mode === 'secrets') {
      const lines = Array.from({ length: 20 }, (_, i) => 'line-' + i + ' ' + 'x'.repeat(900))
      lines.push('environment value: ' + process.env.ACP_TEST_API_KEY)
      lines.push('token=wire-token password="quoted password"')
      lines.push('Authorization: Bearer header-token')
      lines.push('Cookie: session=cookie-one; refresh=cookie-two')
      lines.push('argument value: ' + process.argv[2])
      lines.push('tail-last')
      return process.stderr.write(lines.join('\n') + '\n', () => fail(-32603, 'error secret=' + process.env.ACP_TEST_API_KEY))
    }
    return reply({ sessionId: 'startup-session' })
  }
})
`

export async function verifyAcpStartup(): Promise<number> {
  let checks = 0
  const ok = (condition: unknown, message: string): void => { assert.ok(condition, message); checks += 1 }
  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-startup-'))
  const script = join(dir, 'agent.cjs')
  const traceFile = join(dir, 'trace.jsonl')
  writeFileSync(script, FAKE_AGENT)
  writeFileSync(traceFile, '')
  const logs: string[] = []
  const host: BackendHost = { cwd: dir, locale: () => 'en', debug() {}, warn() {}, stderr: line => { logs.push(line) } }
  const backend = (mode: string, command = process.execPath) => createAcpBackend({
    key: 'startup', label: 'Startup', command, args: [script, 'private-argv-value'],
    env: { ACP_STARTUP_MODE: mode, ACP_STARTUP_TRACE: traceFile, ACP_TEST_API_KEY: mode === 'multiline' ? '  multiline-one\nmultiline-two  ' : 'known-env-credential' },
  })
  const trace = (mode: string): { method: string; pid: number }[] => readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { mode: string; method: string; pid: number }).filter(row => row.mode === mode)
  async function failure(mode: string, customHost = host, command?: string): Promise<Error> {
    let session: AgentSession | undefined
    let caught: unknown
    try { session = await backend(mode, command).open(mode.startsWith('load-') ? { kind: 'resume', sessionId: 'saved', cwd: dir } : { kind: 'create', cwd: dir }, customHost) }
    catch (error) { caught = error }
    finally { await session?.dispose() }
    assert.ok(caught instanceof Error, `startup must fail (${mode})`)
    return caught
  }
  try {
    const version = await failure('version')
    ok(/protocol.*99/iu.test(version.message) && /1/u.test(version.message), 'an unsupported ACP version is rejected with both observed and supported versions')
    ok(trace('version').map(row => row.method).join() === 'initialize', 'an incompatible handshake never creates a session or retries another protocol')
    for (const mode of ['missing-version', 'null-initialize']) {
      const error = await failure(mode)
      ok(/initialize/iu.test(error.message) && /protocol/iu.test(error.message), `a malformed initialize response is an explicit handshake failure (${mode})`)
    }
    const method = await failure('method')
    ok(/initialize/iu.test(method.message) && /ACP/iu.test(method.message) && /-32601/u.test(method.message), 'a missing initialize method is reported as an unsupported ACP handshake')

    for (const mode of ['auth-initialize', 'auth-new']) {
      const error = await failure(mode)
      ok(/authentication.*required/iu.test(error.message) && /outside/iu.test(error.message), `a structured auth-required error asks for external sign-in (${mode})`)
      ok(!trace(mode).some(row => row.method === 'authenticate' || row.method === 'session/prompt') && trace(mode).filter(row => row.method === 'initialize').length === 1, 'startup auth errors do not authenticate, prompt, or retry automatically')
    }

    const ordinary = await backend('ordinary').open({ kind: 'create', cwd: dir }, host)
    ok(ordinary.status === 'idle' && logs.includes('ordinary login token check; continuing normally'), 'ordinary stderr retains the host log route and cannot imply authentication failure')
    await ordinary.dispose()
    const generic = await failure('generic')
    ok(/session\/new/u.test(generic.message) && /configuration rejected/u.test(generic.message) && !/sign in outside/iu.test(generic.message), 'generic failures preserve their stage without guessing auth from stderr keywords')
    const exited = await failure('exit')
    ok(/7/u.test(exited.message) && exited.message.includes('configuration file missing (observed tail)'), 'an observed stderr tail without a final newline accompanies the startup exit')

    const secret = await failure('secrets')
    ok(secret.message.length < 6000 && secret.message.includes('tail-last') && !secret.message.includes('line-0 '), 'startup diagnostics keep a bounded recent tail')
    ok(!['known-env-credential', 'wire-token', 'quoted password', 'header-token', 'cookie-one', 'cookie-two', 'private-argv-value'].some(value => secret.message.includes(value)), 'returned startup errors do not expose supplied credentials, complete Cookie fields, or argv')
    ok(secret.message.includes('[redacted]'), 'credential omission is explicit in the returned diagnostics')
    const multiline = await failure('multiline')
    ok(!/multiline-one|multiline-two/u.test(multiline.message), 'known credential lines remain redacted after stderr splitting and trimming')

    const missing = await failure('missing-command', host, join(dir, 'does-not-exist'))
    ok(/ENOENT/u.test(missing.message) && /command.*directory/iu.test(missing.message), 'spawn ENOENT names command or cwd absence without claiming which one')
    if (process.platform !== 'win32') {
      const denied = join(dir, 'not-executable')
      writeFileSync(denied, '')
      chmodSync(denied, 0o600)
      const error = await failure('denied', host, denied)
      ok(/EACCES/u.test(error.message) && /start/iu.test(error.message), 'an execution-permission failure is a distinct spawn diagnostic')
    }
    const invalidId = await failure('bad-id')
    ok(/session\/new/u.test(invalidId.message) && /session id/iu.test(invalidId.message), 'an invalid session id fails setup explicitly')
    const invalidLoad = await failure('load-invalid')
    ok(/session\/load/u.test(invalidLoad.message) && /state object/u.test(invalidLoad.message), 'a malformed load result is reported during setup')
    const arrayLoad = await failure('load-array')
    ok(/session\/load/u.test(arrayLoad.message) && /state object/u.test(arrayLoad.message), 'an array cannot masquerade as a loaded session state object')

    for (const mode of ['hold-initialize', 'hold-new']) {
      mock.timers.enable({ apis: ['setTimeout'] })
      try {
        const error = await failure(mode, { ...host, stderr(line) { host.stderr?.(line); if (line === 'startup-ready') mock.timers.tick(60_000) } })
        ok(/timed out/u.test(error.message) && error.message.includes('startup-ready'), `a setup timeout returns observed diagnostics (${mode})`)
        ok(trace(mode).filter(row => row.method === 'initialize').length === 1, 'a setup timeout does not retry initialization')
      } finally { mock.timers.reset() }
    }
    const chinese = await failure('auth-new', { ...host, locale: () => 'zh' })
    ok(chinese.message.includes('登录') && chinese.message.includes('外部'), 'startup guidance follows the current host language')
    return checks
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
