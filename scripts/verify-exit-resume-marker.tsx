/**
 * Exit resume-marker decision (PR #42 follow-up): apply()'s exit funnel used
 * to judge resumability with the boot-time agent its closure captured, but
 * /resume, /new and /model swap the active agent behind the channel
 * (channel.agentId follows; the old handle is disposed). The stale reference
 * wiped the marker /resume had just written (boot empty → resume into
 * history) or rewrote it to a fresh empty session (boot with history →
 * /new). The decision must run against the live session instead.
 *
 * This script drives the exported decision helper directly:
 * A. boot empty, live session has a user message → resumable;
 * B. boot has a user message, live session empty → not resumable;
 * C. no session switch, current session has a user message → resumable;
 * D. everything empty and nothing pending → not resumable;
 * E. pending > 0 wins regardless of events;
 * plus: a live-agent lookup miss falls back to the captured agent, and a
 * user/message injected by a non-user source does not count.
 */
import './lib/fake-home.mjs'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { backendSessionMarkers, mountSessionPersistence } from '../src/runtime/sessionPersistence.js'
import { readLastRunRecord } from '../src/updateMeta.js'
import { readResumeTarget, writeResumeTarget } from '../src/sessionHistory.js'
import { parseBackendId } from '../src/kernelPrefs.js'
const { dshSessionMarkers, isExitResumable } = await import('../src/dsh-adapter/plugin.js')

let failed = 0
const check = (name: string, ok: boolean) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}`)
  if (!ok) failed++
}

// Minimal structural fakes — the helper only reads session.events.
let seq = 0
const userMessageEvent = (kind = 'user') => ({
  type: 'user/message',
  seq: ++seq,
  time: 0,
  data: { source: { kind } },
})
const turnEvent = (type: 'turn/start' | 'turn/end') => ({ type, seq: ++seq, time: 0, data: {} })
const fakeAgent = (events: unknown[]) => ({ session: { events } })

const EMPTY = fakeAgent([])

// A. fresh boot (no user message), /resume switched into a session with
//    history: the live session decides → marker must stay.
{
  const live = fakeAgent([turnEvent('turn/start'), userMessageEvent(), turnEvent('turn/end')])
  check(
    'A: boot empty, live session has a user message → resumable',
    isExitResumable({ pendingCount: 0, liveAgent: live, startupAgent: EMPTY }) === true,
  )
}

// B. boot session had history, /new switched to an empty session: the stale
//    boot verdict must not leak through → no marker.
{
  const startup = fakeAgent([userMessageEvent()])
  check(
    'B: boot has a user message, live session empty → not resumable',
    isExitResumable({ pendingCount: 0, liveAgent: fakeAgent([]), startupAgent: startup }) === false,
  )
}

// C. no session switch — the captured agent IS the live one.
{
  const same = fakeAgent([turnEvent('turn/start'), userMessageEvent()])
  check(
    'C: same session with a user message → resumable',
    isExitResumable({ pendingCount: 0, liveAgent: same, startupAgent: same }) === true,
  )
}

// D. brand-new session: nothing said, nothing pending → no marker.
{
  check(
    'D: empty live session, no pending → not resumable',
    isExitResumable({ pendingCount: 0, liveAgent: fakeAgent([]), startupAgent: EMPTY }) === false,
  )
}

// E. pending work forces the marker no matter what the events say.
{
  check(
    'E: pending > 0 wins over an empty session',
    isExitResumable({ pendingCount: 1, liveAgent: fakeAgent([]), startupAgent: EMPTY }) === true,
  )
  const live = fakeAgent([userMessageEvent()])
  check(
    'E: pending > 0 stays true with events too',
    isExitResumable({ pendingCount: 2, liveAgent: live, startupAgent: EMPTY }) === true,
  )
}

// Fallback: the live lookup can miss (registry race); the captured agent's
//    session is the verdict then, exactly as before the swap-aware fix.
{
  const startup = fakeAgent([userMessageEvent()])
  check(
    'live lookup miss falls back to the captured agent (resumable)',
    isExitResumable({ pendingCount: 0, liveAgent: undefined, startupAgent: startup }) === true,
  )
  check(
    'live lookup miss falls back to the captured agent (not resumable)',
    isExitResumable({ pendingCount: 0, liveAgent: undefined, startupAgent: EMPTY }) === false,
  )
}

// Only messages the user actually produced count — injected context is a
//    user/message with a non-user source.
{
  const live = fakeAgent([userMessageEvent('plugin')])
  check(
    'user/message from a non-user source does not count',
    isExitResumable({ pendingCount: 0, liveAgent: live, startupAgent: EMPTY }) === false,
  )
}

// A deferred open is not an adoption. Publish once the channel has its real
// id and history, then use the live session again at exit, not the boot id.
{
  let listener: (() => void) | undefined
  const channel = {
    ready: false, agentId: '', cwd: '/launch', rows: [] as { kind: string }[],
    subscribe(fn: () => void) { listener = fn; return () => { listener = undefined } },
  }
  const saved: string[] = []
  const inspected: string[] = []
  const markers = backendSessionMarkers(parseBackendId('codex')!, channel, {
    persisted(id, rows) { inspected.push(id); return rows.some(row => row.kind === 'user') },
    sessionPrefs: { setLastSession(id) { saved.push(id) } },
  })
  writeResumeTarget('previous-dsh')
  const persistence = mountSessionPersistence(channel, markers)
  const boot = readLastRunRecord()!
  assert.equal(boot.backendId, 'codex')
  assert.equal(boot.sessionId, '')
  assert.equal(boot.pid, process.pid)
  listener!()
  assert.deepEqual(inspected, [], 'nothing can persist the placeholder')
  Object.assign(channel, { ready: true, agentId: 'opened', cwd: '/recorded', rows: [{ kind: 'user' }] })
  listener!()
  assert.equal(listener, undefined, 'the first adoption retires the observer')
  assert.equal(readLastRunRecord()?.sessionId, 'opened')
  assert.equal(readLastRunRecord()?.cwd, '/recorded')
  assert.deepEqual(saved, [], 'adoption only refreshes the crash record')
  channel.agentId = 'after-resume'
  assert.equal(persistence.exit('quit'), 'after-resume')
  assert.equal(readLastRunRecord()?.attemptId, boot.attemptId)
  assert.equal(readLastRunRecord()?.sessionId, 'after-resume')
  assert.deepEqual(saved, ['after-resume'])
  assert.deepEqual(inspected, ['opened', 'after-resume'], 'one decision per record and marker pair')
  channel.rows = []
  assert.equal(mountSessionPersistence(channel, markers).exit('restart'), '')
  assert.deepEqual(saved, ['after-resume'], 'an empty backend session cannot replace a saved one')
  assert.equal(readResumeTarget(), 'previous-dsh')
  channel.ready = false
  const switching = mountSessionPersistence(channel, markers)
  const successor = { ...channel, ready: true, agentId: 'replacement', rows: [{ kind: 'user' }] }
  mountSessionPersistence(successor, backendSessionMarkers(parseBackendId('claude')!, successor, {
    persisted: () => true, sessionPrefs: { setLastSession: id => saved.push(id) },
  }))
  const replacement = readLastRunRecord()
  assert.equal(replacement?.sessionId, 'replacement')
  switching.exit('switch')
  assert.equal(listener, undefined, 'a late open cannot overwrite the replacement')
  for (const reason of ['quit', 'crash', 'restart', 'update'] as const) {
    assert.equal(mountSessionPersistence(channel, undefined).exit(reason), '')
    assert.equal(listener, undefined, 'observation and recovery do not subscribe')
  }
  assert.deepEqual(readLastRunRecord(), replacement)
  assert.deepEqual(saved, ['after-resume'])
  assert.equal(readResumeTarget(), 'previous-dsh')
  const failing = mountSessionPersistence(successor, backendSessionMarkers(parseBackendId('claude')!, successor, {
    persisted: () => true,
    sessionPrefs: { setLastSession() { throw new Error('preference write failed') } },
  }))
  successor.agentId = 'before-crash'
  assert.equal(failing.exit('crash'), 'before-crash')
  assert.equal(readLastRunRecord()?.sessionId, 'before-crash', 'a failed marker cannot strand the crash record')
}

// A stored DSH session without user input can be handed off explicitly,
// but must not become a crash retry target or a clean-exit hint.
{
  const channel = { agentId: 'stored', ready: true, cwd: '/dsh', pending: [] as string[], subscribe: () => assert.fail('already ready') }
  const markers = dshSessionMarkers(new Context(), channel, () => EMPTY as never)
  for (const reason of ['update', 'restart'] as const) {
    assert.equal(mountSessionPersistence(channel, markers).exit(reason), 'stored')
    assert.equal(readResumeTarget(), 'stored')
    assert.equal(readLastRunRecord()?.sessionId, '')
  }
  assert.equal(mountSessionPersistence(channel, markers).exit('quit'), '')
  assert.equal(readResumeTarget(), undefined)
  const pending = mountSessionPersistence(channel, markers)
  channel.pending.push('held')
  assert.equal(pending.exit('quit'), 'stored')
  assert.equal(readResumeTarget(), 'stored')
  assert.equal(readLastRunRecord()?.sessionId, 'stored')
}

console.log(failed === 0 ? 'ALL PASS (verify-exit-resume-marker)' : `${failed} check(s) FAILED`)
process.exit(failed)
