/** ACP recovery checks, called by verify-acp-backend.ts; no real agent or credentials. */
import assert from 'node:assert/strict'
import childProcess, { ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock } from 'node:test'
import type { BackendHost } from '../../src/agent/backend.js'
import type { AgentEvent } from '../../src/agent/events.js'
import type { AgentSession } from '../../src/agent/session.js'
import { createAcpBackend } from '../../src/backends/acp/backend.js'

const FAKE_AGENT = String.raw`
const fs = require('node:fs')
const mode = process.env.ACP_RESUME_MODE
const traceFile = process.env.ACP_RESUME_TRACE
const rl = require('node:readline').createInterface({ input: process.stdin })
const log = row => fs.appendFileSync(traceFile, JSON.stringify({ pid: process.pid, ...row }) + '\n')
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
const update = (sessionId, value) => send({ method: 'session/update', params: { sessionId, update: value } })
const model = id => ({ models: { currentModelId: id, availableModels: [{ modelId: id, name: id }] } })
let pendingPermission
rl.on('line', line => {
  const m = JSON.parse(line)
  if (m.method === undefined) {
    log({ permission: m.result?.outcome?.outcome })
    pendingPermission?.(m.result?.outcome?.outcome)
    return
  }
  log({ method: m.method, params: m.params })
  const p = m.params
  const reply = result => send({ id: m.id, result })
  const fail = text => send({ id: m.id, error: { code: -32603, message: text } })
  if ((mode === 'hang-initialize' && m.method === 'initialize')
    || (mode === 'hang-new' && m.method === 'session/new')
    || ((mode === 'hang-load' || mode === 'hang-history') && m.method === 'session/load')
    || (mode === 'hang-resume' && m.method === 'session/resume')) {
    process.stderr.write('WAIT:' + m.method + '\n')
    return
  }
  switch (m.method) {
    case 'initialize': {
      const legacy = ['legacy', 'legacy-permission', 'hang-load', 'unsupported'].includes(mode)
      const resume = mode === 'null' ? null : mode === 'boolean' ? true : {}
      reply({ protocolVersion: 1, agentCapabilities: {
        loadSession: !['resume-only', 'hang-resume', 'unsupported'].includes(mode),
        ...(!legacy ? { sessionCapabilities: { resume } } : {}),
      } })
      return
    }
    case 'session/new': return reply({ sessionId: 'new-session' })
    case 'session/load': {
      if (mode === 'load-error') return fail('history is unavailable')
      if (mode === 'force-close' || mode === 'unconfirmed-close') {
        process.on('SIGTERM', () => {})
        setInterval(() => {}, 10000)
      }
      update('another-session', { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'must not appear' } })
      update(p.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old question' } })
      update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old answer' } })
      if (mode === 'history-permission' || mode === 'legacy-permission') {
        pendingPermission = outcome => outcome === 'cancelled' ? reply(model('loaded-model')) : fail('history permission was not cancelled')
        send({ id: 1000, method: 'session/request_permission', params: {
          sessionId: p.sessionId, toolCall: { toolCallId: 'old-call', title: 'Old permission' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        } })
        return
      }
      if (mode === 'resume-state-empty') {
        // The load answer and a later mode change arrive in one write.
        const modes = { currentModeId: 'loaded', availableModes: [{ id: 'loaded', name: 'Loaded' }, { id: 'late-load', name: 'Late load' }] }
        const later = { method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: 'late-load' } } }
        return process.stdout.write([{ id: m.id, result: { ...model('loaded-model'), modes } }, later].map(x => JSON.stringify({ jsonrpc: '2.0', ...x })).join('\n') + '\n')
      }
      return reply(model('loaded-model'))
    }
    case 'session/resume': {
      const loaded = fs.readFileSync(traceFile, 'utf8').trim().split('\n').map(JSON.parse).find(row => row.method === 'session/load')
      if (loaded) {
        try { process.kill(loaded.pid, 0); return fail('history process is still alive') } catch (error) {
          if (error.code !== 'ESRCH') return fail('could not verify history process exit')
        }
      }
      if (mode === 'resume-error') return fail('resume denied')
      return reply(mode === 'resume-state-empty' ? {} : model('resumed-model'))
    }
    case 'session/prompt':
      update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'new answer' } })
      return reply({ stopReason: 'end_turn' })
    default: return fail('unexpected method')
  }
})
`

interface Trace {
  readonly pid: number
  readonly method?: string
  readonly params?: { readonly cwd?: string; readonly sessionId?: string }
  readonly permission?: string
}

export async function verifyAcpResume(): Promise<number> {
  let checks = 0
  const ok = (condition: unknown, message: string): void => { assert.ok(condition, message); checks += 1 }
  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-resume-'))
  const agentFile = join(dir, 'agent.cjs')
  writeFileSync(agentFile, FAKE_AGENT)
  const sessions: AgentSession[] = []
  const traces: string[] = []
  let turnTimer: ReturnType<typeof setTimeout> | undefined
  const host: BackendHost = { cwd: dir, locale: () => 'en', debug() {}, warn() {} }
  const scenario = (mode: string) => {
    const traceFile = join(dir, `${mode}.jsonl`)
    writeFileSync(traceFile, '')
    traces.push(traceFile)
    const backend = createAcpBackend({ key: 'resume-test', label: 'Resume', command: process.execPath, args: [agentFile], env: { ACP_RESUME_MODE: mode, ACP_RESUME_TRACE: traceFile } })
    return {
      backend,
      trace: (): Trace[] => readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)),
      async open() {
        const session = await backend.open({ kind: 'resume', sessionId: 'saved', cwd: dir }, host)
        sessions.push(session)
        return session
      },
    }
  }
  try {
    const both = scenario('both')
    const session = await both.open()
    const seed = await session.history()
    const calls = both.trace()
    ok(calls.map(row => row.method).join() === 'initialize,initialize,session/load,session/resume', 'resume-capable agents load history separately before resuming')
    ok(calls[2]?.pid !== calls[3]?.pid, 'history and live resume belong to different processes')
    ok(calls.filter(row => row.method?.startsWith('session/')).every(row => row.params?.cwd === dir && row.params.sessionId === 'saved'), 'both recovery requests preserve cwd and session identity')
    ok(seed.filter(e => e.type === 'user.message').length === 1 && seed.some(e => e.type === 'user.message' && e.text === 'old question'), 'history includes only the selected session replay once')
    ok(seed.filter(e => e.type === 'assistant.message').length === 1, 'resuming does not duplicate the replayed assistant reply')
    ok(session.capabilities.models?.current().model === 'resumed-model', 'live resume state supersedes loaded state')
    const live: AgentEvent[] = []
    let finish: () => void = () => undefined
    const done = new Promise<void>((resolve, reject) => {
      turnTimer = setTimeout(() => reject(new Error('timed out waiting for resumed turn.end')), 10_000)
      finish = () => { clearTimeout(turnTimer); resolve() }
    })
    session.subscribe(batch => {
      live.push(...batch)
      if (batch.some(event => event.type === 'turn.end')) finish()
    })
    ok((await session.submit({ text: 'continue', clientMessageId: 'next' }, 'turn')).accepted, 'a resumed session accepts its next prompt')
    await done
    ok(live.some(e => e.type === 'turn.start' && e.turn === 2), 'the live translator continues replay turn numbering')
    const previousSeq = Math.max(...seed.flatMap(event => 'seq' in event ? [event.seq ?? Number.NaN] : []))
    ok(live.every(event => !('seq' in event) || (event.seq !== undefined && event.seq > previousSeq)), 'all live sequence numbers follow the replay seed')
    await session.dispose()

    const only = scenario('resume-only')
    const noHistory = await only.open()
    const emptySeed = await noHistory.history()
    ok(only.trace().map(row => row.method).join() === 'initialize,session/resume', 'resume-only agents never receive session/load')
    ok(emptySeed[0]?.type === 'session.ready' && !emptySeed.some(e => e.type === 'user.message' || e.type === 'assistant.message' || e.type === 'turn.start'), 'resume-only history contains known session state without fabricated messages')
    await noHistory.dispose()

    for (const mode of ['legacy', 'null', 'boolean']) {
      const legacy = scenario(mode)
      const loaded = await legacy.open()
      ok(legacy.trace().map(row => row.method).join() === 'initialize,session/load', `load-only recovery remains one process (${mode})`)
      ok((await loaded.history()).some(e => e.type === 'assistant.message'), `load-only history keeps its replay (${mode})`)
      await loaded.dispose()
    }
    const stateFallback = await scenario('resume-state-empty').open()
    ok(stateFallback.capabilities.models?.current().model === 'loaded-model', 'known load metadata survives an empty resume state')
    ok(stateFallback.capabilities.modes?.current() === 'late-load', 'an empty resume state does not roll back a mode change observed after the load')
    await stateFallback.dispose()

    // A loader that ignores SIGTERM must be gone before live resume starts.
    const forced = scenario('force-close')
    const forceResumed = await forced.open()
    const forcedCalls = forced.trace()
    ok(forcedCalls.map(row => row.method).join() === 'initialize,initialize,session/load,session/resume', 'forced loader shutdown still completes before session/resume')
    const loaderPid = forcedCalls.find(row => row.method === 'session/load')!.pid
    ok((() => {
      try { process.kill(loaderPid, 0); return false } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' }
    })(), 'a force-stopped loader PID no longer exists after the handoff')
    await forceResumed.dispose()

    // Signal delivery can fail without a process exit. Suppress it only for
    // this loader; the real process is killed and awaited in finally.
    const uncertain = scenario('unconfirmed-close')
    const originalKill = ChildProcess.prototype.kill
    const originalExecFile = childProcess.execFile
    let blockedChild: ChildProcess | undefined
    const signals: string[] = []
    let taskkillBlocked = false
    const execFileMock = process.platform === 'win32'
      ? mock.method(childProcess, 'execFile', function (this: unknown, file: string, args: readonly string[] | undefined, ...rest: unknown[]) {
        const loader = uncertain.trace().find(row => row.method === 'session/load')
        if (loader?.pid !== undefined && /taskkill\.exe$/iu.test(file) && Array.isArray(args) && args.includes(String(loader.pid))) {
          taskkillBlocked = true
          const callback = rest.find((arg): arg is (error: Error) => void => typeof arg === 'function')
          if (callback !== undefined) queueMicrotask(() => callback(new Error('simulated taskkill failure')))
          return undefined as never
        }
        return (originalExecFile as (...params: unknown[]) => unknown).call(this, file, args, ...rest) as never
      })
      : undefined
    if (execFileMock !== undefined) syncBuiltinESMExports()
    const killMock = mock.method(ChildProcess.prototype, 'kill', function (this: ChildProcess, signal?: NodeJS.Signals | number): boolean {
      const loader = uncertain.trace().find(row => row.method === 'session/load')
      if (loader?.pid !== undefined && this.pid === loader.pid) {
        blockedChild = this
        signals.push(String(signal ?? 'SIGTERM'))
        this.emit('error', new Error('simulated signal delivery failure'))
        return false
      }
      return originalKill.call(this, signal)
    })
    let closeGuard: ReturnType<typeof setTimeout> | undefined
    try {
      await assert.rejects(Promise.race([
        uncertain.open(),
        new Promise<never>((_, reject) => { closeGuard = setTimeout(() => reject(new Error('close did not finish within the test deadline')), 10_000) }),
      ]), /agent process did not close after termination was requested/u)
      checks += 1
      ok(!uncertain.trace().some(row => row.method === 'session/resume'), 'an unconfirmed loader shutdown never sends live resume')
      ok(process.platform === 'win32' ? taskkillBlocked && signals.join() === 'SIGKILL' : signals.join() === 'SIGTERM,SIGKILL',
        'shutdown failure includes the platform termination and fallback attempts')
    } finally {
      clearTimeout(closeGuard)
      execFileMock?.mock.restore()
      if (execFileMock !== undefined) syncBuiltinESMExports()
      killMock.mock.restore()
      if (blockedChild !== undefined) {
        const child = blockedChild
        const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
        child.kill('SIGKILL')
        await closed
      }
    }

    for (const mode of ['history-permission', 'legacy-permission']) {
      const permissions = scenario(mode)
      const loaded = await permissions.open()
      ok(permissions.trace().some(row => row.permission === 'cancelled'), `replayed permissions receive an immediate cancelled reply (${mode})`)
      ok(!(await loaded.history()).some(e => e.type === 'permission.request') && loaded.capabilities.permissions?.pending().length === 0, 'history never leaves a pending approval for the live UI')
      await loaded.dispose()
    }

    for (const [mode, error, methods] of [
      ['load-error', /history is unavailable/u, 'session/load'],
      ['resume-error', /resume denied/u, 'session/load,session/resume'],
      ['unsupported', /cannot resume a saved session/u, ''],
    ] as const) {
      const failure = scenario(mode)
      await assert.rejects(failure.open(), error)
      ok(failure.trace().filter(row => row.method?.startsWith('session/')).map(row => row.method).join() === methods, `failed recovery never retries or starts a fresh session (${mode})`)
    }

    for (const [mode, method] of [
      ['hang-initialize', 'initialize'], ['hang-new', 'session/new'], ['hang-load', 'session/load'],
      ['hang-history', 'session/load'], ['hang-resume', 'session/resume'],
    ] as const) {
      const hung = scenario(mode)
      mock.timers.enable({ apis: ['setTimeout'] })
      try {
        const timedHost: BackendHost = { ...host, stderr: line => { if (line === `WAIT:${method}`) mock.timers.tick(60_000) } }
        const target = mode === 'hang-new' ? { kind: 'create' as const, cwd: dir } : { kind: 'resume' as const, sessionId: 'saved', cwd: dir }
        await assert.rejects(hung.backend.open(target, timedHost), new RegExp(`${method} timed out`, 'u'))
        checks += 1
      } finally {
        mock.timers.reset()
      }
    }
    const pids = new Set(traces.flatMap(file => readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => (JSON.parse(line) as Trace).pid)))
    ok([...pids].every(pid => {
      try { process.kill(pid, 0); return false } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' }
    }), 'successful, failed, and timed-out recovery processes are all released')
    return checks
  } finally {
    clearTimeout(turnTimer)
    mock.timers.reset()
    await Promise.all(sessions.map(session => session.dispose()))
    rmSync(dir, { recursive: true, force: true })
  }
}
