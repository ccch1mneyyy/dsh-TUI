/**
 * Falsifiable checks for Track 1 (`acp-core`) ACP upgrades:
 *   1. Universal synthetic bypass (with & without native modes) + plan/question safety exclusions;
 *   2. Concurrent permissions + `$/cancel_request` exact single-item cancellation & reply suppression;
 *   3. `session/fork` capability negotiation, params, validation, and live-session isolation;
 *   4. In-TUI `terminal-auth` via `host.runTerminalCommand` (code 0 reconnect, code 1 keep-alive, preset fallback, headless degradation);
 *   5. `oauth-detect` pure read-only credential detection across all 5 presets + malformed JSON resilience;
 *   6. `diagnostics` sanitization, ring-buffer bounds, `/doctor` lines, and unexpected-exit pipe cleanup;
 *   7. `gemini` conflicting env cleanup, `--acp`/`--experimental-acp` fallback, `agy` OAuth/stale-pin cleanup, `pi` npx hint, Windows npm shim bypass;
 *   8. `src/agent-backends.ts` 19-export freeze check + `createAcpBackend` dynamic `spec.env` Proxy / non-enumerable / `undefined` unset / `spec.args` getter + `inputConcurrency` & `pending.changed`.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as agentBackends from '../../src/agent-backends.js'
import type { BackendHost, TerminalCommandRequest, TerminalCommandResult } from '../../src/agent/backend.js'
import type { AgentEvent } from '../../src/agent/events.js'
import type { AgentSession } from '../../src/agent/session.js'
import { createAcpBackend, openAgyAuthentication, type AcpAgentSpec } from '../../src/backends/acp/backend.js'
import { detectAcpAuth } from '../../src/backends/acp/oauth-detect.js'
import { cleanAgentDiagnostic, createStderrRingBuffer } from '../../src/backends/shared/diagnostics.js'
import { resolveNpmShimEntry, resolveNpmShimNode, spawnCommand } from '../../src/backends/shared/spawn-command.js'

const UPGRADE_AGENT = String.raw`
const fs = require('node:fs')
const rl = require('node:readline').createInterface({ input: process.stdin })
const mode = process.env.ACP_UPGRADE_MODE || 'plain'
const traceFile = process.env.ACP_UPGRADE_TRACE
const trace = row => { if (traceFile) fs.appendFileSync(traceFile, JSON.stringify({ pid: process.pid, ...row }) + '\n') }
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } })

if (process.argv.includes('--help')) {
  if (mode === 'gemini-help-acp') {
    console.log('Usage: gemini [options]\n  --acp  Start ACP server\n')
    process.exit(0)
  }
  console.log('Usage: fake-agent\n')
  process.exit(0)
}
if (process.argv.includes('--version')) {
  console.log('2.3.4')
  process.exit(0)
}
if (mode === 'gemini-retry-acp' && process.argv.includes('--experimental-acp')) {
  process.stderr.write("Unknown argument: --experimental-acp\n")
  process.exit(2)
}

const waiting = new Map()
let seq = 0
let sessionId = 'up-1'

rl.on('line', line => {
  const m = JSON.parse(line)
  if (m.method === undefined) {
    trace({ replyId: m.id, result: m.result, error: m.error })
    waiting.get(typeof m.id + ':' + String(m.id))?.(m.result)
    return
  }
  trace({ method: m.method, params: m.params, argv: process.argv.slice(2), env: {
    GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
    GOOGLE_GENAI_USE_VERTEXAI: process.env.GOOGLE_GENAI_USE_VERTEXAI,
    DYNAMIC_PROXY: process.env.DYNAMIC_PROXY,
    HIDDEN_SECRET: process.env.HIDDEN_SECRET,
    AMBIENT_UNSET: process.env.AMBIENT_UNSET,
  } })
  const reply = result => send({ id: m.id, result })

  switch (m.method) {
    case 'initialize': {
      const forkCap = mode === 'fork' ? {} : mode === 'fork-null' ? null : mode === 'fork-bool' ? true : undefined
      const authMethods = mode === 'term-meta' || mode === 'term-new-only'
        ? [{ id: 'term-meta', name: 'Meta Login', _meta: { 'terminal-auth': { command: 'custom-auth-cli', args: ['login', '--device'], env: { AUTH_EXTRA: 'yes' } } } }]
        : mode === 'term-type'
          ? [{ id: 'term-type', name: 'CLI Login', type: 'terminal', args: ['--login'] }]
          : mode === 'preset-empty-auth'
            ? []
            : mode === 'agy-stale'
              ? [{ id: 'oauth-personal', name: 'Google' }, { id: 'gemini-api-key', name: 'API Key' }]
              : undefined
      return reply({
        protocolVersion: 1,
        agentInfo: { name: 'upgrade-fake', version: '2.3.4' },
        agentCapabilities: mode === 'term-new-only'
          ? { loadSession: false, sessionCapabilities: { list: {} } }
          : {
            loadSession: true,
            sessionCapabilities: {
              list: {},
              resume: {},
              ...(forkCap !== undefined ? { fork: forkCap } : {}),
            },
          },
        ...(authMethods !== undefined ? { authMethods } : {}),
      })
    }
    case 'authenticate':
      return reply({})
    case 'session/new': {
      const modes = mode === 'native-modes'
        ? { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask' }, { id: 'auto', name: 'Auto' }, { id: 'plan', name: 'Plan' }] }
        : undefined
      return reply({ sessionId, ...(modes ? { modes } : {}) })
    }
    case 'session/resume':
    case 'session/load':
      return reply({ sessionId: m.params.sessionId })
    case 'session/list':
      return reply({ sessions: [{ sessionId: 'listed-' + (process.env.DYNAMIC_PROXY || 'none'), cwd: m.params.cwd || process.cwd(), title: process.argv.slice(2).join(' ') }] })
    case 'session/set_mode':
      return reply({})
    case 'session/fork': {
      if (m.params.title === 'BAD_EMPTY') return reply({ sessionId: '' })
      return reply({ sessionId: 'forked-' + (++seq) })
    }
    case 'session/prompt': {
      const text = m.params.prompt[0].text
      if (text === 'diag-stderr') {
        const fakeHome = process.env.ACP_TEST_FAKE_HOME || ''
        process.stderr.write('\x1b[31mError\x1b[0m Bearer superSecretToken999 sk-proj-1234567890abcdef AIzaSyTestSecretKey1234567890123 ' + fakeHome + '/.secret/file.json\n')
        return reply({ stopReason: 'end_turn' })
      }
      if (text === 'crash-now') {
        process.stderr.write('fatal crash\n')
        process.exit(9)
      }
      if (text === 'bypass-matrix') {
        const cases = [
          { id: 1, toolCall: { toolCallId: 'c-edit', kind: 'edit', title: 'Edit a.ts' } },
          { id: 2, toolCall: { toolCallId: 'c-exec', kind: 'execute', title: 'npm test' } },
          { id: 3, toolCall: { toolCallId: 'c-plan', kind: 'plan', title: 'Review plan' } },
          { id: 4, toolCall: { toolCallId: 'c-question', kind: 'question', title: 'Clarify scope' } },
          { id: 5, toolCall: { toolCallId: 'c-exit-plan', kind: 'other', name: 'ExitPlanMode', title: 'Ready to execute' } },
          { id: 6, toolCall: { toolCallId: 'c-ask-title', kind: 'other', title: 'AskUserQuestion: confirm' } },
          { id: 7, toolCall: { toolCallId: 'c-switch-mode', kind: 'switch_mode', title: 'Switch agent mode' } },
          { id: 8, toolCall: { toolCallId: 'c-mcp-exit', kind: 'other', title: 'mcp__srv__ExitPlanMode' } },
          { id: 9, toolCall: { toolCallId: 'c-ask-tool', kind: 'other', title: 'AskUserQuestionTool' } },
          { id: 10, toolCall: { toolCallId: 'c-kebab-plan', kind: 'other', title: 'exit-plan-mode' } },
          { id: 11, toolCall: { toolCallId: 'c-ask-user', kind: 'other', title: 'ask_user' } },
          { id: 12, toolCall: { toolCallId: 'c-enter-plan', kind: 'other', title: 'Enter Plan Mode' } },
          { id: 13, toolCall: { toolCallId: 'c-meta-tool', kind: 'other', title: 'Approve step', _meta: { claudeCode: { toolName: 'ExitPlanMode' } } } },
          { id: 15, toolCall: { toolCallId: 'c-task-user', kind: 'edit', title: 'Edit src/task_user.ts' } },
          { id: 16, toolCall: { toolCallId: 'c-mask-user', kind: 'edit', name: 'mask_user_id', title: 'Update mask_user_id helper' } },
          { id: 17, toolCall: { toolCallId: 'c-concat-exit', kind: 'other', name: 'exitplanmode', title: 'Done' } },
          { id: 18, toolCall: { toolCallId: 'c-concat-ask', kind: 'other', name: 'askuserquestion', title: 'Done' } },
        ]
        // Also emit an open tool_call whose permission request omits name/kind.
        update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'c-open-plan', name: 'ExitPlanMode', kind: 'other', title: 'Approve', status: 'pending' })
        cases.push({ id: 14, toolCall: { toolCallId: 'c-open-plan' } })
        let idx = 0
        const next = () => {
          if (idx >= cases.length) return reply({ stopReason: 'end_turn' })
          const item = cases[idx++]
          waiting.set('number:' + String(item.id), () => next())
          send({ id: item.id, method: 'session/request_permission', params: {
            sessionId,
            toolCall: item.toolCall,
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
          } })
        }
        return next()
      }
      if (text === 'dual-cancel' || text === 'dual-cancel-id') {
        // Two concurrent permissions with numeric 501 vs string '501' to prove type-aware key isolation.
        send({ id: 501, method: 'session/request_permission', params: {
          sessionId,
          toolCall: { toolCallId: 'first-call', kind: 'edit', title: 'First edit' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
        } })
        send({ id: '501', method: 'session/request_permission', params: {
          sessionId,
          toolCall: { toolCallId: 'second-call', kind: 'execute', title: 'Second cmd' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
        } })
        waiting.set('string:501', () => reply({ stopReason: 'end_turn' }))
        setTimeout(() => {
          send({
            method: '$/cancel_request',
            params: text === 'dual-cancel' ? { requestId: 501 } : { id: 501 },
          })
        }, 30)
        return
      }
      if (text === 'single-cancel') {
        send({ id: 777, method: 'session/request_permission', params: {
          sessionId,
          toolCall: { toolCallId: 'only-call', kind: 'edit', title: 'Only edit' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        } })
        setTimeout(() => {
          send({ method: '$/cancel_request', params: { requestId: 777 } })
          setTimeout(() => reply({ stopReason: 'end_turn' }), 40)
        }, 30)
        return
      }
      return reply({ stopReason: 'end_turn' })
    }
    default:
      return send({ id: m.id, error: { code: -32601, message: 'unknown method' } })
  }
})
`

interface UpgradeTraceRow {
  readonly pid: number
  readonly method?: string
  readonly params?: Record<string, unknown>
  readonly argv?: readonly string[]
  readonly env?: Record<string, string | undefined>
  readonly replyId?: number | string
  readonly result?: Record<string, unknown>
}

export async function verifyAcpUpgrades(): Promise<number> {
  let checks = 0
  const ok = (condition: unknown, message: string): void => {
    assert.ok(condition, message)
    checks += 1
  }

  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-upgrades-'))
  const agentFile = join(dir, 'upgrade-agent.cjs')
  writeFileSync(agentFile, UPGRADE_AGENT)
  const sessions: AgentSession[] = []
  let seq = 0

  const makeHost = (overrides: Partial<BackendHost> = {}): BackendHost => ({
    cwd: dir,
    locale: () => 'en',
    debug() {},
    warn() {},
    ...overrides,
  })

  const openFake = async (
    key: string,
    mode: string,
    hostOverrides: Partial<BackendHost> = {},
    specOverrides: Partial<AcpAgentSpec> = {},
  ) => {
    const traceFile = join(dir, `trace-${++seq}.jsonl`)
    writeFileSync(traceFile, '')
    const host = makeHost(hostOverrides)
    const backend = createAcpBackend({
      key,
      label: `Fake ${key}`,
      command: process.execPath,
      args: [agentFile],
      env: { NODE_NO_WARNINGS: '1', ACP_UPGRADE_MODE: mode, ACP_UPGRADE_TRACE: traceFile, ...(specOverrides.env ?? {}) },
      ...specOverrides,
      ...(specOverrides.env !== undefined ? { env: { NODE_NO_WARNINGS: '1', ACP_UPGRADE_MODE: mode, ACP_UPGRADE_TRACE: traceFile, ...specOverrides.env } } : {}),
    })
    const session = await backend.open({ kind: 'create', cwd: dir }, host)
    sessions.push(session)
    await session.history()
    const events: AgentEvent[] = []
    const listeners = new Set<() => void>()
    session.subscribe(batch => {
      events.push(...batch)
      for (const fn of listeners) fn()
    })
    const until = (predicate: () => boolean, label = 'event'): Promise<void> => {
      if (predicate()) return Promise.resolve()
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { listeners.delete(poll); reject(new Error(`timed out waiting for ${label}`)) }, 10_000)
        const poll = () => { if (predicate()) { clearTimeout(timer); listeners.delete(poll); resolve() } }
        listeners.add(poll)
      })
    }
    const trace = (): UpgradeTraceRow[] => readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as UpgradeTraceRow)
    return { backend, session, events, until, trace, host, traceFile }
  }

  try {
    // ── 1. Universal synthetic bypass (no native modes & native modes) + safety exclusions ──
    for (const [label, mode, expectedList, expectedCycle] of [
      ['no-native-modes', 'plain', ['default', 'bypassPermissions'], ['default']],
      ['with-native-modes', 'native-modes', ['ask', 'auto', 'plan', 'bypassPermissions'], ['ask', 'auto', 'plan']],
    ] as const) {
      const f = await openFake('opencode', mode)
      const modes = f.session.capabilities.modes
      ok(modes !== undefined, `${label}: non-agy session exposes modes capability`)
      assert.deepEqual(modes!.list().map(m => m.id), expectedList, `${label}: list matches expected modes`)
      assert.deepEqual(modes!.cycle?.().map(m => m.id), expectedCycle, `${label}: Shift+Tab cycle excludes bypassPermissions`)
      checks += 2

      await modes!.set('bypassPermissions')
      ok(modes!.current() === 'bypassPermissions', `${label}: bypassPermissions becomes current`)
      if (mode === 'native-modes') {
        ok(f.trace().some(row => row.method === 'session/set_mode' && row.params?.modeId === 'auto'), `${label}: switches native agent under 'auto'`)
      } else {
        ok(!f.trace().some(row => row.method === 'session/set_mode' || row.method === 'session/set_config_option'), `${label}: synthetic-only bypass sends no mode RPC`)
      }

      const askedCallIds: string[] = []
      const unsub = f.session.subscribe(batch => {
        for (const event of batch) {
          if (event.type === 'permission.request') {
            askedCallIds.push(event.request.callId ?? '')
            f.session.capabilities.permissions!.respond(event.request.requestId, { kind: 'allow-once' })
          }
        }
      })
      const beforeEnds = f.events.filter(e => e.type === 'turn.end').length
      ok((await f.session.submit({ text: 'bypass-matrix', clientMessageId: `bm-${mode}` }, 'turn')).accepted, `${label}: matrix turn accepted`)
      await f.until(() => f.events.filter(e => e.type === 'turn.end').length > beforeEnds, 'bypass-matrix turn.end')
      unsub()
      assert.deepEqual(
        askedCallIds,
        [
          'c-plan', 'c-question', 'c-exit-plan', 'c-ask-title',
          'c-switch-mode', 'c-mcp-exit', 'c-ask-tool', 'c-kebab-plan',
          'c-ask-user', 'c-enter-plan', 'c-meta-tool',
          'c-concat-exit', 'c-concat-ask', 'c-open-plan',
        ],
        `${label}: bypass auto-approves edit/execute/task_user/mask_user_id and ALWAYS parks plan/question/switch_mode/variant/meta exclusions`,
      )
      checks += 1
      ok(
        !askedCallIds.includes('c-task-user') && !askedCallIds.includes('c-mask-user'),
        `${label}: word-boundary matching does not falsely block task_user or mask_user_id under bypass`,
      )
      await modes!.set(mode === 'native-modes' ? 'ask' : 'default')
      ok(modes!.current() === (mode === 'native-modes' ? 'ask' : 'default'), `${label}: leaving bypass restores default/native mode`)
      await f.session.dispose()
    }

    // ── 2. Dual concurrent permissions + $/cancel_request exact cancellation & reply suppression ──
    for (const promptText of ['dual-cancel', 'dual-cancel-id'] as const) {
      const f = await openFake('custom-cancel', 'plain')
      ok((await f.session.submit({ text: promptText, clientMessageId: promptText }, 'turn')).accepted, `${promptText}: accepted`)
      await f.until(() => f.session.capabilities.permissions!.pending().length === 2, 'two concurrent permissions')
      ok(f.session.status === 'requires-action', `${promptText}: requires-action while two permissions parked`)
      await f.until(() => f.events.some(e => e.type === 'permission.settled' && e.outcome === 'cancelled'), 'first permission cancelled')
      const remaining = f.session.capabilities.permissions!.pending()
      ok(remaining.length === 1 && remaining[0]?.callId === 'second-call', `${promptText}: $/cancel_request cancels ONLY numeric 501, preserving string '501'`)
      ok(f.session.status === 'requires-action', `${promptText}: stays requires-action while second permission remains`)
      f.session.capabilities.permissions!.respond(remaining[0]!.requestId, { kind: 'allow-once' })
      await f.until(() => f.events.some(e => e.type === 'turn.end'), 'dual-cancel turn.end')
      const replies = f.trace().filter(row => row.replyId !== undefined)
      const cancelledReplies = replies.filter(row => row.replyId === 501)
      const allowedReplies = replies.filter(row => row.replyId === '501')
      ok(
        cancelledReplies.length === 1
          && (cancelledReplies[0]?.result?.outcome as { outcome?: string } | undefined)?.outcome === 'cancelled'
          && allowedReplies.length === 1
          && (allowedReplies[0]?.result?.outcome as { outcome?: string; optionId?: string } | undefined)?.outcome === 'selected',
        `${promptText}: cancelled request 501 replies ONCE with cancelled outcome on wire, while '501' replies ONCE with selected`,
      )
      await f.session.dispose()
    }
    {
      const f = await openFake('custom-cancel-single', 'plain')
      const statuses: string[] = []
      f.session.subscribe(batch => {
        for (const e of batch) if (e.type === 'session.status') statuses.push(e.status)
      })
      await f.session.submit({ text: 'single-cancel', clientMessageId: 'single-cancel' }, 'turn')
      await f.until(() => f.events.some(e => e.type === 'turn.end'), 'single-cancel turn.end')
      const settledIdx = f.events.findIndex(e => e.type === 'permission.settled' && e.outcome === 'cancelled')
      ok(settledIdx >= 0 && statuses.includes('requires-action') && statuses.lastIndexOf('running') > statuses.indexOf('requires-action'),
        'cancelling the last parked permission restores status from requires-action to running')
      const singleReplies = f.trace().filter(row => row.replyId === 777)
      ok(
        singleReplies.length === 1
          && (singleReplies[0]?.result?.outcome as { outcome?: string } | undefined)?.outcome === 'cancelled',
        'cancelled single request writes exactly one cancelled reply to wire',
      )
      await f.session.dispose()
    }

    // ── 3. session/fork capability negotiation, arguments, and validation ──
    {
      const forkable = await openFake('fork-ok', 'fork')
      ok(forkable.session.capabilities.fork !== undefined, 'session/fork capability exposed when advertised as object')
      const originalId = forkable.session.ref.sessionId
      const forked1 = await forkable.session.capabilities.fork!.fork()
      assert.deepEqual(forked1, { backendId: 'acp:fork-ok', sessionId: 'forked-1' }, 'fork() returns AgentSessionRef with new sessionId')
      ok(forkable.session.ref.sessionId === originalId, 'fork() leaves live session identity untouched')
      const forked2 = await forkable.session.capabilities.fork!.fork('anchor-42', 'My Fork')
      assert.deepEqual(forked2, { backendId: 'acp:fork-ok', sessionId: 'forked-2' }, 'fork(anchor, title) returns new AgentSessionRef')
      const forkCalls = forkable.trace().filter(row => row.method === 'session/fork')
      ok(forkCalls[0]?.params?.sessionId === originalId && !('cursorId' in (forkCalls[0]?.params ?? {})), 'bare fork sends sessionId/cwd/mcpServers without empty cursorId')
      ok(forkCalls[1]?.params?.cursorId === 'anchor-42' && forkCalls[1]?.params?.title === 'My Fork', 'fork forwards anchor as cursorId and title')
      await assert.rejects(forkable.session.capabilities.fork!.fork(undefined, 'BAD_EMPTY'), /no session id/u)
      checks += 3
      await forkable.session.dispose()

      for (const mode of ['plain', 'fork-null', 'fork-bool'] as const) {
        const noFork = await openFake(`no-fork-${mode}`, mode)
        ok(noFork.session.capabilities.fork === undefined, `fork capability absent when unadvertised or malformed (${mode})`)
        await noFork.session.dispose()
      }
    }

    // ── 4. terminal-auth via host.runTerminalCommand (code 0 reconnect, code 1 keep-alive, fallback, headless) ──
    {
      const calls: TerminalCommandRequest[] = []
      let nextResult: TerminalCommandResult = { code: 0 }
      const termMeta = await openFake('term-meta-agent', 'term-meta', {
        runTerminalCommand: async req => { calls.push(req); return nextResult },
      })
      const initCaps = (termMeta.trace().find(row => row.method === 'initialize')?.params as { clientCapabilities?: { auth?: { terminal?: boolean } } } | undefined)?.clientCapabilities
      ok(initCaps?.auth?.terminal === true, 'initialize advertises clientCapabilities.auth.terminal when runTerminalCommand is present')
      const pidBefore = termMeta.trace().at(-1)!.pid
      await termMeta.session.capabilities.auth!.login!()
      ok(calls.length === 1 && calls[0]?.command === 'custom-auth-cli' && calls[0]?.args.join(' ') === 'login --device' && calls[0]?.env?.AUTH_EXTRA === 'yes',
        '_meta["terminal-auth"] forwards command, args, and env to host.runTerminalCommand')
      const resumeRow = termMeta.trace().find(row => row.method === 'session/resume')
      ok(resumeRow !== undefined && resumeRow.pid !== pidBefore, 'exit code 0 reconnects a fresh process and resumes the session')
      ok(termMeta.session.ref.sessionId === 'up-1' && termMeta.session.status === 'idle', 'reconnected session keeps sessionId and returns idle')
      await termMeta.session.submit({ text: 'after-term-auth', clientMessageId: 'after-term' }, 'turn')
      await termMeta.until(() => termMeta.events.some(e => e.type === 'turn.end'), 'post-terminal-auth turn.end')
      ok(termMeta.trace().find(row => row.method === 'session/prompt')?.pid === resumeRow!.pid, 'subsequent prompt runs on the newly authenticated process')
      await termMeta.session.dispose()

      // Non-zero exit code rejects without dropping original connection
      const failCalls: TerminalCommandRequest[] = []
      const termFail = await openFake('term-fail-agent', 'term-type', {
        runTerminalCommand: async req => { failCalls.push(req); return { code: 1 } },
      })
      const origPid = termFail.trace().at(-1)!.pid
      await assert.rejects(termFail.session.capabilities.auth!.login!(), /exit code 1/u)
      checks += 1
      ok(failCalls.length === 1 && failCalls[0]?.args.join(' ') === '--login', 'type: terminal forwards args to host.runTerminalCommand')
      ok(termFail.session.status === 'idle' && !termFail.trace().some(row => row.method === 'session/resume'), 'exit code 1 does not replace the original connection')
      await termFail.session.submit({ text: 'still-alive', clientMessageId: 'still-alive' }, 'turn')
      await termFail.until(() => termFail.events.some(e => e.type === 'turn.end'), 'post-failed-auth turn.end')
      ok(termFail.trace().find(row => row.method === 'session/prompt')?.pid === origPid, 'original connection remains usable after terminal-auth failure')
      await termFail.session.dispose()

      // Built-in preset CLI fallback when agent advertises no authMethods
      const piCalls: TerminalCommandRequest[] = []
      const piFallback = await openFake('pi', 'preset-empty-auth', {
        runTerminalCommand: async req => { piCalls.push(req); return { code: 0 } },
      })
      ok(piFallback.session.capabilities.auth?.login !== undefined, 'built-in preset exposes terminal fallback /login when runTerminalCommand is provided')
      await piFallback.session.capabilities.auth!.login!()
      ok(piCalls.length === 1 && piCalls[0]?.command === 'pi' && piCalls[0]?.args.length === 0, 'pi preset fallback runs `pi` interactively')
      await piFallback.session.dispose()

      // Terminal-auth reconnect falling back to session/new emits a notice
      const termNewOnly = await openFake('term-new-agent', 'term-new-only', {
        runTerminalCommand: async () => ({ code: 0 }),
      })
      await termNewOnly.session.capabilities.auth!.login!()
      ok(
        termNewOnly.events.some(e => e.type === 'notice' && /new session/iu.test(e.text)),
        'terminal-auth reconnect falling back to session/new emits a clear notice to the user',
      )
      await termNewOnly.session.dispose()

      // Headless degradation (no runTerminalCommand)
      const headless = await openFake('headless-term', 'term-meta')
      const headlessCaps = (headless.trace().find(row => row.method === 'initialize')?.params as { clientCapabilities?: { auth?: unknown } } | undefined)?.clientCapabilities
      ok(headlessCaps?.auth === undefined, 'headless initialize omits clientCapabilities.auth.terminal')
      await headless.session.capabilities.auth!.login!()
      ok(headless.events.some(e => e.type === 'notice' && e.level === 'warning' && /outside|external|terminal/iu.test(e.text)),
        'without runTerminalCommand, terminal-auth degrades to external terminal guidance notice')
      await headless.session.dispose()
    }

    // ── 5. oauth-detect across all 5 presets + malformed JSON resilience + detect() integration ──
    {
      const fakeHome = join(dir, 'oauth-home')
      mkdirSync(fakeHome, { recursive: true })
      const emptyEnv = { HOME: fakeHome, USERPROFILE: fakeHome }
      for (const key of ['gemini', 'qwen', 'opencode', 'pi'] as const) {
        ok(detectAcpAuth(key, emptyEnv) === 'missing', `oauth-detect(${key}): empty temp HOME reports missing`)
      }
      ok(detectAcpAuth('agy', emptyEnv) === 'unknown', 'oauth-detect(agy): empty temp HOME reports unknown (native OS credential store)')
      ok(detectAcpAuth('custom-unknown', emptyEnv) === 'unknown', 'oauth-detect: unknown custom agent reports unknown')

      // Malformed JSON and empty objects must never crash
      mkdirSync(join(fakeHome, '.gemini'), { recursive: true })
      writeFileSync(join(fakeHome, '.gemini', 'oauth_creds.json'), '{broken json')
      mkdirSync(join(fakeHome, '.qwen'), { recursive: true })
      writeFileSync(join(fakeHome, '.qwen', 'oauth_creds.json'), '{}')
      mkdirSync(join(fakeHome, '.local', 'share', 'opencode'), { recursive: true })
      writeFileSync(join(fakeHome, '.local', 'share', 'opencode', 'auth.json'), '[]')
      mkdirSync(join(fakeHome, '.pi', 'agent'), { recursive: true })
      writeFileSync(join(fakeHome, '.pi', 'agent', 'auth.json'), '{not-json')
      mkdirSync(join(fakeHome, '.agy'), { recursive: true })
      writeFileSync(join(fakeHome, '.agy', 'auth.json'), '{"empty":{}}')
      for (const key of ['gemini', 'qwen', 'opencode', 'pi'] as const) {
        ok(detectAcpAuth(key, emptyEnv) === 'missing', `oauth-detect(${key}): malformed/empty JSON degrades safely to missing`)
      }
      ok(detectAcpAuth('agy', emptyEnv) === 'unknown', 'oauth-detect(agy): malformed/empty JSON degrades safely to unknown')

      // Vertex auth recognition for gemini
      ok(
        detectAcpAuth('gemini', { ...emptyEnv, GOOGLE_GENAI_USE_VERTEXAI: 'true', GOOGLE_CLOUD_PROJECT: 'demo-vertex-project' }) === 'ok',
        'oauth-detect(gemini): recognizes Vertex AI auth via GOOGLE_GENAI_USE_VERTEXAI + GOOGLE_CLOUD_PROJECT',
      )

      // Valid credential files for each preset (including XDG_DATA_HOME / PI_CODING_AGENT_DIR)
      writeFileSync(join(fakeHome, '.gemini', 'oauth_creds.json'), JSON.stringify({ refresh_token: 'tok-gemini' }))
      ok(detectAcpAuth('gemini', emptyEnv) === 'ok', 'oauth-detect(gemini): valid oauth_creds.json reports ok')
      writeFileSync(join(fakeHome, '.qwen', 'oauth_creds.json'), JSON.stringify({ access_token: 'tok-qwen' }))
      ok(detectAcpAuth('qwen', emptyEnv) === 'ok', 'oauth-detect(qwen): valid oauth_creds.json reports ok')
      const customXdg = join(dir, 'xdg-data')
      mkdirSync(join(customXdg, 'opencode'), { recursive: true })
      writeFileSync(join(customXdg, 'opencode', 'auth.json'), JSON.stringify({ anthropic: { type: 'oauth', access: 'tok-oc' } }))
      ok(detectAcpAuth('opencode', { ...emptyEnv, XDG_DATA_HOME: customXdg }) === 'ok', 'oauth-detect(opencode): respects XDG_DATA_HOME auth.json')
      const customPiDir = join(dir, 'custom-pi')
      mkdirSync(customPiDir, { recursive: true })
      writeFileSync(join(customPiDir, 'auth.json'), JSON.stringify({ openai: { type: 'api_key', key: 'tok-pi' } }))
      ok(detectAcpAuth('pi', { ...emptyEnv, PI_CODING_AGENT_DIR: customPiDir }) === 'ok', 'oauth-detect(pi): respects PI_CODING_AGENT_DIR auth.json')
      ok(detectAcpAuth('agy', { ...emptyEnv, GEMINI_API_KEY: 'tok-agy' }) === 'ok', 'oauth-detect(agy): GEMINI_API_KEY reports ok')

      // Backend detect() integration: installed + missing sets loginInSession: true
      const freshHome = join(dir, 'detect-missing-home')
      mkdirSync(freshHome, { recursive: true })
      const missingBackend = createAcpBackend({
        key: 'qwen',
        label: 'Qwen',
        command: process.execPath,
        args: [agentFile],
        env: { HOME: freshHome, USERPROFILE: freshHome, OPENAI_API_KEY: undefined, DASHSCOPE_API_KEY: undefined, QWEN_API_KEY: undefined },
      })
      const detMissing = await missingBackend.detect(makeHost())
      ok(detMissing.installed === true && detMissing.auth === 'missing' && detMissing.loginInSession === true,
        'detect(): installed preset with missing auth sets auth="missing" and loginInSession=true')
      const okBackend = createAcpBackend({
        key: 'qwen',
        label: 'Qwen',
        command: process.execPath,
        args: [agentFile],
        env: { HOME: freshHome, USERPROFILE: freshHome, DASHSCOPE_API_KEY: 'tok-dash' },
      })
      const detOk = await okBackend.detect(makeHost())
      ok(detOk.installed === true && detOk.auth === 'ok' && detOk.loginInSession === undefined,
        'detect(): installed preset with valid credential reports auth="ok" without loginInSession')
      const agyUnknownBackend = createAcpBackend({
        key: 'agy',
        label: 'Antigravity',
        command: process.execPath,
        args: [agentFile],
        env: { HOME: freshHome, USERPROFILE: freshHome, GEMINI_API_KEY: undefined },
      })
      const detAgyUnknown = await agyUnknownBackend.detect(makeHost())
      ok(detAgyUnknown.installed === true && detAgyUnknown.auth === 'unknown' && detAgyUnknown.loginInSession === true,
        'detect(): agy without plaintext cred files reports auth="unknown" (not false "missing") while keeping loginInSession=true')
    }

    // ── 6. diagnostics sanitization, ring buffer bounds, /doctor lines, and exit pipe release ──
    {
      const cleaned = cleanAgentDiagnostic(
        '\x1b[31m\x1b]0;title\x07Authorization: Bearer abcdef123456 sk-ant-1234567890abcdef AIzaSyDummySecret12345678901234 /home/demo/project/secret',
        { home: '/home/demo', secrets: ['explicit-secret-xyz'] },
      )
      ok(!cleaned.includes('\x1b') && !cleaned.includes('abcdef123456') && !cleaned.includes('sk-ant-') && !cleaned.includes('AIzaSyDummy') && !cleaned.includes('/home/demo'),
        'cleanAgentDiagnostic strips ANSI/OSC and redacts Bearer, sk-*, AIza*, and home paths')
      ok(cleaned.includes('~/project/secret') && cleaned.includes('[redacted]'), 'cleanAgentDiagnostic preserves readable context with ~ and [redacted]')
      const labeledCleaned = cleanAgentDiagnostic(
        'MY_SERVICE_API_KEY=svcSecret99 password=hunter2 token=tokVal77 input_tokens=42 max_tokens=4096',
      )
      ok(
        !labeledCleaned.includes('svcSecret99')
          && !labeledCleaned.includes('hunter2')
          && !labeledCleaned.includes('tokVal77')
          && labeledCleaned.includes('input_tokens=42')
          && labeledCleaned.includes('max_tokens=4096'),
        'cleanAgentDiagnostic redacts underscore-prefixed *_API_KEY, password=, and token= without redacting token counters',
      )

      // P1-B: linear-time + capped input guards against quadratic backtracking on 200KB adversarial lines
      const adversarialInputs = [
        'a'.repeat(200_000),
        'a_'.repeat(100_000),
        'a_b_c_d_e_f_g_h_i_j_k_l_m_n_o_p_q_r_s_t_u_v_w_x_y_z_0_1_2_3_4_5_ '.repeat(3_200),
      ]
      const t0 = performance.now()
      const adversarialOutputs = adversarialInputs.map(input => cleanAgentDiagnostic(input))
      const elapsedMs = performance.now() - t0
      ok(
        elapsedMs < 50 && adversarialOutputs.every(out => out.length > 0 && out.length <= 4096),
        `cleanAgentDiagnostic stays linear (<50ms) and <=4096 chars on 200KB adversarial lines (took ${elapsedMs.toFixed(1)}ms)`,
      )

      const ring = createStderrRingBuffer(3, 20)
      ring.push('12345678')
      ring.push('abcdefgh')
      ring.push('ijklmnop')
      ring.push('qrstuvwx')
      ok(ring.lines().length <= 3 && ring.byteLength <= 20, 'stderr ring buffer enforces both maxLines and maxBytes caps')
      assert.deepEqual(ring.lines(), ['ijklmnop', 'qrstuvwx'], 'ring buffer evicts oldest lines FIFO to stay within byte cap')
      checks += 1
      ring.push('x'.repeat(100))
      ok(ring.lines().length === 1 && ring.byteLength <= 20, 'oversized single line is truncated within maxBytes')

      const fakeHome = join(dir, 'diag-home')
      const diag = await openFake('diag-agent', 'plain', {}, { env: { ACP_TEST_FAKE_HOME: fakeHome } })
      await diag.session.submit({ text: 'diag-stderr', clientMessageId: 'diag-1' }, 'turn')
      await diag.until(() => diag.events.some(e => e.type === 'turn.end'), 'diag turn.end')
      const docLines = diag.session.capabilities.diagnostics?.lines() ?? []
      const joined = docLines.join('\n')
      ok(docLines.length >= 3 && joined.includes('ACP agent:') && joined.includes('[redacted]'), 'capabilities.diagnostics.lines() exposes /doctor summary and sanitized stderr')
      ok(!joined.includes('superSecretToken999') && !joined.includes('sk-proj-1234567890abcdef') && !joined.includes('AIzaSyTestSecretKey1234567890123') && !joined.includes('\x1b['),
        'capabilities.diagnostics.lines() never exposes raw secrets or ANSI escapes')

      // Unexpected process exit disposes session and closes pipes cleanly without hanging
      await diag.session.submit({ text: 'crash-now', clientMessageId: 'diag-crash' }, 'turn')
      await diag.until(() => diag.session.status === 'disposed', 'crash disposed')
      ok(diag.session.status === 'disposed', 'unexpected exit moves session to disposed')
      await diag.session.dispose()
    }

    // ── 7. gemini conflict env cleanup, --acp fallback, agy stale pin cleanup, pi npx hint, Windows npm shim ──
    {
      const savedGeminiApiKey = process.env.GEMINI_API_KEY
      const savedGoogleKey = process.env.GOOGLE_API_KEY
      const savedVertex = process.env.GOOGLE_GENAI_USE_VERTEXAI
      try {
        // 1) GEMINI_API_KEY set + Vertex disabled -> strips ambient GOOGLE_API_KEY
        process.env.GEMINI_API_KEY = 'gemini-primary-key'
        process.env.GOOGLE_API_KEY = 'ambient-google-conflict'
        delete process.env.GOOGLE_GENAI_USE_VERTEXAI
        const g1 = await openFake('gemini', 'plain')
        const g1Env = g1.trace().find(row => row.method === 'initialize')?.env
        ok(g1Env?.GOOGLE_API_KEY === undefined,
          'gemini strips ambient GOOGLE_API_KEY when GEMINI_API_KEY is set and Vertex is not enabled')
        await g1.session.dispose()

        // 2) Explicit GOOGLE_API_KEY in spec.env is preserved even when GEMINI_API_KEY is set
        const g2 = await openFake('gemini', 'plain', {}, { env: { GOOGLE_API_KEY: 'explicit-gemini-key' } })
        const g2Env = g2.trace().find(row => row.method === 'initialize')?.env
        ok(g2Env?.GOOGLE_API_KEY === 'explicit-gemini-key',
          'gemini preserves GOOGLE_API_KEY explicitly supplied in spec.env')
        await g2.session.dispose()

        // 3) Vertex mode preserves both GOOGLE_GENAI_USE_VERTEXAI and GOOGLE_API_KEY
        process.env.GOOGLE_GENAI_USE_VERTEXAI = 'true'
        const g3 = await openFake('gemini', 'plain')
        const g3Env = g3.trace().find(row => row.method === 'initialize')?.env
        ok(g3Env?.GOOGLE_GENAI_USE_VERTEXAI === 'true' && g3Env?.GOOGLE_API_KEY === 'ambient-google-conflict',
          'gemini preserves Vertex AI credentials (GOOGLE_GENAI_USE_VERTEXAI and GOOGLE_API_KEY)')
        await g3.session.dispose()
      } finally {
        if (savedGeminiApiKey === undefined) delete process.env.GEMINI_API_KEY
        else process.env.GEMINI_API_KEY = savedGeminiApiKey
        if (savedGoogleKey === undefined) delete process.env.GOOGLE_API_KEY
        else process.env.GOOGLE_API_KEY = savedGoogleKey
        if (savedVertex === undefined) delete process.env.GOOGLE_GENAI_USE_VERTEXAI
        else process.env.GOOGLE_GENAI_USE_VERTEXAI = savedVertex
      }

      // gemini --acp / --experimental-acp fallback retry + AcpDiscovery cache
      const retryTrace = join(dir, 'gemini-retry.jsonl')
      writeFileSync(retryTrace, '')
      const geminiRetry = createAcpBackend({
        key: 'gemini',
        label: 'Gemini CLI',
        command: process.execPath,
        args: [agentFile, '--experimental-acp'],
        versionArgs: [agentFile, '--version'],
        env: { NODE_NO_WARNINGS: '1', ACP_UPGRADE_MODE: 'gemini-retry-acp', ACP_UPGRADE_TRACE: retryTrace },
      })
      const gSession1 = await geminiRetry.open({ kind: 'create', cwd: dir }, makeHost())
      sessions.push(gSession1)
      const retryRows1 = readFileSync(retryTrace, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as UpgradeTraceRow)
      ok(retryRows1.some(r => r.method === 'initialize' && r.argv?.includes('--acp') && !r.argv?.includes('--experimental-acp')),
        'gemini falls back from unsupported --experimental-acp to --acp and succeeds')
      await gSession1.dispose()
      const gSession2 = await geminiRetry.open({ kind: 'create', cwd: dir }, makeHost())
      sessions.push(gSession2)
      await gSession2.dispose()

      // agy: stale gemini-api-key pin cleaned on open & on OAuth switch, explicit login still throws agy-key-missing
      const savedGeminiKey = process.env.GEMINI_API_KEY
      try {
        delete process.env.GEMINI_API_KEY
        const agyDataDir = join(dir, 'agy-stale-data')
        mkdirSync(agyDataDir, { recursive: true })
        const agyAuthFile = join(agyDataDir, 'agy-auth.json')
        writeFileSync(agyAuthFile, JSON.stringify({ methodId: 'gemini-api-key' }))
        const staleAgy = await openFake('agy', 'agy-stale', { dataDir: agyDataDir })
        ok(!existsSync(agyAuthFile), 'opening agy without GEMINI_API_KEY cleans stale gemini-api-key pin in agy-auth.json')
        await staleAgy.session.dispose()

        // Explicit login('gemini-api-key') without key MUST still throw agy-key-missing
        const authHandle = await openAgyAuthentication({
          key: 'agy', label: 'Antigravity', command: process.execPath, args: [agentFile],
          env: { NODE_NO_WARNINGS: '1', ACP_UPGRADE_MODE: 'agy-stale' },
        }, makeHost({ dataDir: agyDataDir }))
        try {
          await assert.rejects(authHandle.login('gemini-api-key'), /GEMINI_API_KEY/u)
          checks += 1
          // Write a pin then switch back to OAuth -> pin must be removed
          writeFileSync(agyAuthFile, JSON.stringify({ methodId: 'gemini-api-key' }))
          ok(await authHandle.login('oauth-personal') === true, 'agy switch back to oauth-personal succeeds')
          ok(!existsSync(agyAuthFile), 'switching agy back to OAuth removes residual agy-auth.json key pin')
        } finally {
          await authHandle.dispose()
        }
      } finally {
        if (savedGeminiKey === undefined) delete process.env.GEMINI_API_KEY
        else process.env.GEMINI_API_KEY = savedGeminiKey
      }

      // pi missing with npx available on PATH -> hint includes `npx -y pi-acp`
      const npxDir = join(dir, 'npx-bin')
      mkdirSync(npxDir, { recursive: true })
      const npxFile = join(npxDir, process.platform === 'win32' ? 'npx.cmd' : 'npx')
      writeFileSync(npxFile, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 })
      const piMissing = createAcpBackend({
        key: 'pi', label: 'Pi', command: 'pi-acp-definitely-missing', args: [],
        env: { PATH: npxDir },
      })
      const piDet = await piMissing.detect(makeHost())
      ok(piDet.installed === false && Boolean(piDet.hint?.includes('npx -y pi-acp')), 'missing pi-acp with npx on PATH includes `npx -y pi-acp` in hint')

      // Windows npm shim resolution & fallback + which() directory/com checks
      if (process.platform === 'win32') {
        const dirCollision = join(dir, 'not-an-exe-dir')
        mkdirSync(dirCollision, { recursive: true })
        const dirBackend = createAcpBackend({ key: 'dir-test', label: 'Dir', command: dirCollision, args: [] })
        ok((await dirBackend.detect(makeHost())).installed === false, 'Windows which() rejects an absolute directory path via statSync().isFile()')
        const comFile = join(npxDir, 'fake-tool.com')
        writeFileSync(comFile, '')
        const comBackend = createAcpBackend({ key: 'com-test', label: 'Com', command: 'fake-tool', args: [], env: { PATH: npxDir } })
        ok((await comBackend.detect(makeHost())).installed === true, 'Windows which() finds .com executables on PATH')

        const shimDir = join(dir, 'win-npm-shim')
        const pkgDir = join(shimDir, 'node_modules', 'demo-acp', 'dist')
        mkdirSync(pkgDir, { recursive: true })
        const entryJs = join(pkgDir, 'index.js')
        writeFileSync(entryJs, 'console.log("ok")\n')
        const npmShim = join(shimDir, 'demo-acp.cmd')
        writeFileSync(npmShim, [
          '@ECHO off',
          'GOTO start',
          ':find_dp0',
          'SET dp0=%~dp0',
          'EXIT /b',
          ':start',
          'SETLOCAL',
          'CALL :find_dp0',
          'IF EXIST "%dp0%\\node.exe" (',
          '  SET "_prog=%dp0%\\node.exe"',
          ') ELSE (',
          '  SET "_prog=node"',
          '  SET PATHEXT=%PATHEXT:;.JS;=;%',
          ')',
          'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\demo-acp\\dist\\index.js" %*',
        ].join('\r\n'))
        ok(resolveNpmShimEntry(npmShim) === entryJs, 'Windows resolveNpmShimEntry resolves standard npm .cmd shim to its JS entry')
        const directSpawn = spawnCommand(npmShim, ['--acp'])
        ok(directSpawn.file === process.execPath && directSpawn.args[0] === entryJs && directSpawn.args[1] === '--acp' && directSpawn.verbatim === false,
          'spawnCommand bypasses cmd.exe and runs process.execPath directly for standard npm .cmd shims')

        const legacyNpmShim = join(shimDir, 'legacy-demo.cmd')
        writeFileSync(legacyNpmShim, '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\node_modules\\demo-acp\\dist\\index.js" %*\r\n) ELSE (\r\n  node  "%~dp0\\node_modules\\demo-acp\\dist\\index.js" %*\r\n)\r\n')
        ok(resolveNpmShimEntry(legacyNpmShim) === entryJs, 'resolveNpmShimEntry also resolves %~dp0 npm shims')

        const customShim = join(shimDir, 'custom-env.cmd')
        writeFileSync(customShim, '@SETLOCAL\r\n@SET "NODE_PATH=C:\\custom"\r\nnode "%~dp0\\node_modules\\demo-acp\\dist\\index.js" %*\r\n')
        ok(resolveNpmShimEntry(customShim) === undefined, 'resolveNpmShimEntry declines shims that set custom env vars like NODE_PATH')
        const fallbackSpawn = spawnCommand(customShim, ['--acp'])
        ok(fallbackSpawn.verbatim === true, 'spawnCommand falls back to cmd.exe when resolveNpmShimEntry declines')
        ok(resolveNpmShimNode(npmShim, 'C:\\embedder\\custom-host.exe') === undefined,
          'resolveNpmShimNode declines non-Node process.execPath so non-Node embedders fall back to cmd.exe')
        const siblingNode = join(shimDir, 'node.exe')
        writeFileSync(siblingNode, '')
        ok(resolveNpmShimNode(npmShim) === siblingNode,
          'resolveNpmShimNode prefers sibling %dp0%\\node.exe when present next to the shim')
        const siblingSpawn = spawnCommand(npmShim, ['--acp'])
        ok(siblingSpawn.file === siblingNode && siblingSpawn.args[0] === entryJs && siblingSpawn.verbatim === false,
          'spawnCommand invokes sibling node.exe directly when present')
      }
    }

    // ── 8. src/agent-backends.ts export contract (19 original + 13 CLI discovery) + dynamic spec.env Proxy / spec.args getter + inputConcurrency & pending.changed ──
    {
      const frozenOriginalExports = [
        'ACP_PRESETS',
        'CLAUDE_SDK_VERSION',
        'channelProfileSlug',
        'channelTokenRef',
        'claudeBackend',
        'closeAllCodexHubs',
        'codexBackend',
        'createAcpBackend',
        'fileChannelTokens',
        'fileClaudeChannels',
        'fileClaudePrefs',
        'fileCodexChannels',
        'fileCodexPrefs',
        'instructionFile',
        'instructionFileSave',
        'inventory',
        'openAgyAuthentication',
        'useClaudeSdkModule',
        'validateCodexBaseUrl',
      ]
      const cliDiscoveryExports = [
        'discoverExecutable',
        'discoverExecutables',
        'getPathValue',
        'getUserBinDirs',
        'inferExecutableSource',
        'invalidateScanCache',
        'isGuiExecutable',
        'isWindowsAppsDir',
        'locateExecutable',
        'normalizeEnv',
        'parseShimTarget',
        'readPackageVersion',
        'spawnCommand',
        'splitPathEnv',
      ]
      const expectedExports = [...frozenOriginalExports, ...cliDiscoveryExports].sort()
      const actualExports = Object.keys(agentBackends).sort()
      assert.deepEqual(actualExports, expectedExports, 'src/agent-backends.ts keeps all 19 frozen value exports plus the 14 CLI discovery exports')
      ok(frozenOriginalExports.every(name => actualExports.includes(name)), 'src/agent-backends.ts retains all 19 frozen original value symbols')
      ok(typeof agentBackends.createAcpBackend === 'function' && Array.isArray(agentBackends.ACP_PRESETS) && typeof agentBackends.openAgyAuthentication === 'function',
        'ACP exports from src/agent-backends.ts preserve their runtime types')

      const savedAmbient = process.env.AMBIENT_UNSET
      try {
        process.env.AMBIENT_UNSET = 'should-be-unset'
        const dynTrace = join(dir, 'dynamic-spec.jsonl')
        writeFileSync(dynTrace, '')
        let dynValue = 'v1'
        let dynArg = '--tag=v1'
        const backing: Record<string, string | undefined> = {
          NODE_NO_WARNINGS: '1',
          ACP_UPGRADE_MODE: 'plain',
          ACP_UPGRADE_TRACE: dynTrace,
          AMBIENT_UNSET: undefined,
        }
        Object.defineProperty(backing, 'HIDDEN_SECRET', {
          value: 'non-enum-secret',
          enumerable: false,
          configurable: true,
        })
        const envProxy = new Proxy(backing, {
          ownKeys: target => [...new Set([...Reflect.ownKeys(target), 'DYNAMIC_PROXY'])],
          getOwnPropertyDescriptor: (target, prop) => {
            if (prop === 'DYNAMIC_PROXY') return { configurable: true, enumerable: false, value: dynValue }
            return Reflect.getOwnPropertyDescriptor(target, prop)
          },
          get: (target, prop) => prop === 'DYNAMIC_PROXY' ? dynValue : Reflect.get(target, prop),
        })
        const dynSpec: AcpAgentSpec = {
          key: 'dyn-contract',
          label: 'Dynamic Contract',
          command: process.execPath,
          get args() { return [agentFile, dynArg] },
          env: envProxy,
        }
        const dynBackend = createAcpBackend(dynSpec)
        const dynHost = makeHost()
        await dynBackend.detect(dynHost)
        const s1 = await dynBackend.open({ kind: 'create', cwd: dir }, dynHost)
        sessions.push(s1)
        ok(s1.inputConcurrency === 'serial', 'ACP session declares inputConcurrency = "serial"')

        // Verify idle submit emits pending.changed { items: [], claimed: [id] } in same batch as user.message, and busy submit still refuses
        const batches: (readonly AgentEvent[])[] = []
        s1.subscribe(batch => batches.push(batch))
        await s1.history()
        const submit1 = await s1.submit({ text: 'hello', clientMessageId: 'msg-claim-1' }, 'turn')
        ok(submit1.accepted === true, 'idle submit accepted')
        const claimBatch = batches.find(batch => batch.some(e => e.type === 'user.message' && e.id === 'msg-claim-1'))
        ok(claimBatch !== undefined && claimBatch.some(e => e.type === 'pending.changed' && e.items.length === 0 && e.claimed?.includes('msg-claim-1')),
          'idle submit emits pending.changed claiming clientMessageId in the same batch as user.message')

        const rows1 = readFileSync(dynTrace, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as UpgradeTraceRow)
        const init1 = rows1.find(r => r.method === 'initialize')!
        ok(init1.env?.DYNAMIC_PROXY === 'v1' && init1.env?.HIDDEN_SECRET === 'non-enum-secret' && init1.env?.AMBIENT_UNSET === undefined && init1.argv?.includes('--tag=v1'),
          'open() reads Proxy, non-enumerable env, undefined unset, and live spec.args getter')

        // Mutate dynamic getters without re-detecting; catalog.list() must spawn with fresh env & args!
        dynValue = 'v2'
        dynArg = '--tag=v2'
        const listed = await dynBackend.catalog!.list()
        ok(listed[0]?.id === 'listed-v2' && listed[0]?.title.text.includes('--tag=v2'),
          'catalog.list() dynamically re-reads Proxy spec.env and spec.args getter')
        await s1.dispose()
      } finally {
        if (savedAmbient === undefined) delete process.env.AMBIENT_UNSET
        else process.env.AMBIENT_UNSET = savedAmbient
      }
    }

    return checks
  } finally {
    await Promise.all(sessions.map(session => session.dispose()))
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows child cwd grace */ }
  }
}
