/**
 * Regression for #1651: a foreground DSH session whose listener context
 * unloads must stop projecting its turn.
 *
 * On the DSH kernel the entry owns the screen and the Channel, while the
 * profile's `dsh-tui` row opens the startup session on its own context. That
 * row injects `agents`: when the service goes away (a profile reload that
 * drops it), the row unloads and Cordis removes every listener the session
 * installed there. The agent's closing `agent/status idle` / `agent/disposed`
 * then reach nobody, so the screen kept the turn busy forever, and a
 * follow-up still reported success while it went to an agent that was gone.
 *
 * The fixture mirrors that split with a real Cordis tree: the Channel on the
 * root (the entry), the session on a `row` plugin. Only the agent is a stub.
 *
 *   A. the row unloads mid-turn: the Channel converges to disposed (busy,
 *      cancel window and tool count released) without any agent event [A1-A3]
 *   B. events the agent sends after the unload change nothing [B1]
 *   C. a submit after the unload is refused with the disposed reason: the
 *      agent sees no call and the text is held in the dock [C1-C3]
 *   D. a session unsubscribed before its context unloads reports nothing
 *      [D1]; a session on a context that stays is untouched [D2]; one whose
 *      screen unloads with it leaves the agent's queue alone [D3]
 *   E. the delivered `agent/disposed` path is unchanged, and a submit after
 *      it is refused too [E1, E2]; a turn the teardown cancelled says the
 *      session closed, while a user cancel still asks what to do next [E3]
 *
 * Queued inputs must not vanish with the session either:
 *
 *   G. the follow-up queued before the unload is held in the dock [G1] and
 *      taken back from an agent that outlives the row [G3]; sending the dock
 *      while the session is gone keeps it [G2]
 *   F. the DSH session tells its own discards (cancel, retraction) from the
 *      kernel's (teardown, hook or parent cancel): only the latter go out as
 *      `dropped` [F1-F3]; a switch is its own discard too, and the foreground
 *      never cancels the agent directly [F4, F5]
 *   T. in the kernel's own teardown order (discards first, then the unload)
 *      the input is held once and no notice promises ⏎ [T1]
 *   H. on any backend's channel: a `dropped` input is held [H1]; held rows
 *      survive `/new` [H2] and the dock delivers each once to the new
 *      session [H3]; an interrupt's dock still ends with its session [H4]
 *   I. inputs a `/restart` carried over are parked as held rows [I1, I2],
 *      with their image refs [I3]
 *   K. the end of a session closes its automatic compaction row [K1]; a
 *      draft swapped in for a held row is held too and survives /new [K2, K3];
 *      a held row keeps its images into the next session [K4]; an interrupt
 *      receipt that comes back after the session ended leaves it held [K5]
 *   L. reopening the screen's own agent, still live under an ended session,
 *      keeps the handle the screen holds [L1]
 *   R. the carry-over file is taken once, and only a file it wrote in its own
 *      directory [R1-R4]; only its owner can read it [R5]; a restart that
 *      ended early names it in the resume command, in both Windows shell forms
 *      [R6, R7]; the replacement holds what it took once its channel is ready
 *      [R8, R9]; a boot sweeps week-old files nobody resumed [R10]; each
 *      restart writes a file of its own, even under a reused pid [R11]; a
 *      pass that cannot reach a ready channel leaves the handoff for the
 *      entry's next apply [R12]; held rows' images ride the file and are
 *      staged again [R13, R14], the file staying until the rows are held and
 *      when the adoption stops first [R16]; a hung image read cannot end the
 *      process before the spawn [R15]; a pass that stops while staging hands
 *      the claim to the ready sibling that lost it, and the file stays when
 *      nobody is left to take it [R17, R18]
 *
 * Run: node --import tsx/esm scripts/verify-session-host-unload.ts
 */
import './lib/fake-home.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { AgentEvent, AgentEventMeta } from '../src/agent/events.js'
import type { AgentInput, AgentSession, SubmitPlacement } from '../src/agent/session.js'
import { createDshSession } from '../src/dsh-adapter/backend/session.js'
import { createChannel } from '../src/dsh-adapter/channel.js'
import { createLiveAgentAdoption } from '../src/dsh-adapter/channel/session-live-adoption.js'
import { adoptHeldInputs, collectHeldInputs, HELD_INPUTS_ENV, heldInputsResumeCommand, takeHeldInputs, writeHeldInputs } from '../src/heldInputs.js'
import type { ComposerSubmission, StagedImageInput } from '../src/adapter/ports/channel-view.js'
import type { HeldInputsChannel as HeldInputsTestChannel } from '../src/heldInputs.js'
import { setLang, t } from '../src/i18n.js'

setLang('en')
let passed = 0
const check = (label: string, ok: boolean, detail?: unknown): void => {
  assert.ok(ok, detail === undefined ? label : `${label}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
  passed += 1
  console.log(`PASS ${label}`)
}
const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve))
async function settled(predicate: () => boolean, rounds = 50): Promise<boolean> {
  for (let round = 0; round < rounds; round += 1) {
    if (predicate()) return true
    await tick()
  }
  return predicate()
}

/** A DSH agent stub: the surface `createDshSession` and the Channel read,
 *  plus a record of every input the kernel would have received. */
function stubAgent(root: Context, id: string, events: object[] = []) {
  const session = { id: `${id}-session`, seq: events.length, events, header: { cwd: '/tmp' } }
  const calls: string[] = []
  let scope: ReturnType<typeof createScope>
  const agent = {
    id,
    status: 'idle' as 'idle' | 'running',
    options: {},
    get ctx() { return scope.ctx },
    session,
    followup(message: { id: string }) { calls.push(`followup:${message.id}`) },
    steer(message: { id: string }) { calls.push(`steer:${message.id}`) },
    cancel() { calls.push('cancel') },
    inbox: { remove: () => false },
  }
  scope = createScope(root, agent as never)
  return { agent, session, calls }
}

/** Mount a `row` plugin and resolve with its context once it applied. */
async function mountRow(root: Context, name: string): Promise<{ ctx: Context; unload(): Promise<void> }> {
  let rowCtx: Context | undefined
  const fiber = root.plugin({ name, apply(ctx: Context) { rowCtx = ctx } } as never) as unknown as { dispose(): Promise<void> | void }
  assert.ok(await settled(() => rowCtx !== undefined), `${name} applied`)
  return { ctx: rowCtx!, unload: async () => { await fiber.dispose() } }
}

const root = new Context()

// A remounted profile row may borrow a live agent mid-turn (#1992).
// Running also covers wake-up and drain, outside a durable turn.
{
  const start = { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }
  const end = { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } }
  for (const [label, status, history, expected] of [
    ['driver waking', 'running', [], false],
    ['driver draining', 'running', [start, end], false],
    ['idle with unfinished history', 'idle', [start], false],
    ['live turn in progress', 'running', [start], true],
  ] as const) {
    const { agent } = stubAgent(root, label, [...history])
    agent.status = status
    const channel = createChannel(root, agent as never, { provider: 'test', model: 'test-model', cwd: '/tmp', activity: false })
    check(`a new channel projects ${label}`, channel.working === expected && channel.status === status)
    if (expected) check('the reopened turn keeps its original start time', channel.turnStart === start.time, channel.turnStart)
    channel.releaseContributions()
  }
}

// ── A–C: the Channel on the root, its startup session on the row ─────────
{
  const row = await mountRow(root, 'dsh-tui-row')
  const { agent, session, calls } = stubAgent(root, 'foreground')
  const channel = createChannel(root as never, createDshSession(row.ctx, { agent: agent as never, handle: undefined }, { screenOutlivesContext: true }), {
    provider: 'test',
    model: 'test-model',
    cwd: '/tmp',
    activity: false,
  })
  const emitSession = (event: object): void => { root.emit('session/event', session as never, event as never) }
  agent.status = 'running'
  root.emit('agent/status', { agent, status: 'running' } as never)
  emitSession({ type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } })
  emitSession({ type: 'step/start', seq: 2, time: 2, data: { turn: 1, step: 1 } })
  assert.ok(channel.working, 'fixture: the turn is open before the unload')
  channel.submit('queued while the turn runs')
  assert.ok(await settled(() => calls.some(call => call.startsWith('followup:'))), 'fixture: the follow-up reached the agent')
  const pendingBefore = channel.pending.length
  const callsBefore = calls.length
  // The agent outlives the row here (it is borrowed: no handle): its inbox
  // still holds the follow-up, and a removal reports the discard synchronously.
  const retracted: string[] = []
  agent.inbox.remove = ((id: string) => {
    retracted.push(id)
    root.emit('agent/inbox/discarded', { agent, message: { id } } as never)
    return true
  }) as never

  await row.unload()
  check('A1 the row unload converges the session to disposed', await settled(() => channel.status === 'disposed'), channel.status)
  check('A2 the open turn is released: not working, no cancel window', !channel.working && !channel.cancelPending, { working: channel.working, cancelPending: channel.cancelPending })
  check('A3 no tool is left counted as running', channel.activeToolCount === 0, channel.activeToolCount)

  // The agent closes the turn after its listeners are gone (the observed
  // order: the row unloads first, the agent goes idle and disposed later).
  agent.status = 'idle'
  root.emit('agent/status', { agent, status: 'idle' } as never)
  root.emit('agent/disposed', { agent } as never)
  emitSession({ type: 'turn/end', seq: 3, time: 3, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'disposed' } } } })
  await tick()
  check('B1 events after the unload change nothing', channel.status === 'disposed' && !channel.working, { status: channel.status, working: channel.working })

  const notified = channel.notifications.length
  channel.submit('sent after the unload')
  const refusal = t('input-refused-held', { reason: t('input-session-disposed') })
  check('C1 a submit after the unload is refused with the disposed reason',
    await settled(() => channel.notifications.slice(notified).some(item => item.text === refusal)),
    channel.notifications.map(item => item.text))
  check('C2 the agent never sees that input', calls.length === callsBefore, calls)
  const refused = channel.pending.find(item => item.text === 'sent after the unload')
  check('C3 the refused input is held in the dock, not queued and not lost',
    channel.pending.length === pendingBefore + 1 && refused?.docked === true && refused.orphaned === true, channel.pending)

  const queued = channel.pending.find(item => item.text === 'queued while the turn runs')
  check('G1 the follow-up queued before the unload is held in the dock, with a notice',
    queued?.docked === true && queued.orphaned === true && channel.notifications.some(item => item.text === t('input-orphans-held', { count: 1 }) && item.text.startsWith('1 queued message was')),
    { queued, notices: channel.notifications.map(item => item.text) })
  check('G3 the unload takes that follow-up back from an agent that outlives the row, so the held row is never also run',
    retracted.length === 1 && retracted[0] === queued?.id, { retracted, queued })
  const beforeSend = calls.length
  check('G2 sending the dock while the session is gone keeps it and says why',
    channel.deliverDocked() === 0 && channel.pending.some(item => item.id === queued?.id && item.docked === true)
      && calls.length === beforeSend && channel.notifications.some(item => item.text === t('input-dock-session-disposed')),
    { pending: channel.pending, calls })

  const rows = channel.pending.length
  check('I1 texts a /restart carried over are parked as held rows, blanks skipped, with a notice',
    channel.holdInputs(['carried over', '   ']) === 1 && channel.pending.length === rows + 1
      && channel.pending.at(-1)?.text === 'carried over' && channel.pending.at(-1)?.docked === true && channel.pending.at(-1)?.orphaned === true
      && channel.notifications.at(-1)?.text === t('input-orphans-held', { count: 1 }),
    channel.pending)
  check('I2 nothing reaches the agent for them', calls.length === beforeSend, calls)
  channel.holdInputs([{ text: 'with [Image #1]', images: [{ token: '[Image #1]', stageId: 'restaged' }] }])
  check('I3 a carried input keeps the image refs its replacement staged',
    JSON.stringify(channel.pending.at(-1)?.images) === '[{"token":"[Image #1]","stageId":"restaged"}]' && channel.pending.at(-1)?.orphaned === true, channel.pending.at(-1))
}

// ── R: the /restart carry-over file ──────────────────────────────────────
{
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-held-'))
  try {
    check('R1 an empty queue writes nothing', writeHeldInputs(['', '  '], dir, 42) === undefined && readdirSync(dir).length === 0)
    const env: NodeJS.ProcessEnv = { ...writeHeldInputs(['one', 'two\nlines', ' '], dir, 42) }
    check('R2 the replacement takes the texts once, and the file and marker go', JSON.stringify(takeHeldInputs(env, dir)) === '[{"text":"one"},{"text":"two\\nlines"}]'
      && env[HELD_INPUTS_ENV] === undefined && readdirSync(dir).length === 0)
    check('R3 a second take finds nothing', takeHeldInputs({ ...env }, dir).length === 0)
    // An older build's stop wrote `{texts: [...]}` and no `{inputs}`. The
    // resume command that build printed still names the file, so read it
    // instead of settling it away as an empty handoff.
    const legacyFile = join(dir, 'held-inputs-9-abcdef123456.json')
    writeFileSync(legacyFile, JSON.stringify({ texts: ['old one', 'old two'] }))
    // "Send to Chat" contexts travel too: their chips are spent at submit, so
    // the parked row is the only copy a later delivery can use.
    const contextRow = { source: 'panel' as const, sourceId: 'job-7', title: 'Job #7', content: 'panel body', truncated: false }
    const contextFile = writeHeldInputs([{ text: 'with a panel', contexts: [contextRow] }], dir, 53)
    check('R3c a carried input keeps its "send to Chat" contexts',
      JSON.stringify(takeHeldInputs({ ...contextFile }, dir)) === '[{"text":"with a panel","contexts":[{"source":"panel","sourceId":"job-7","title":"Job #7","content":"panel body","truncated":false}]}]',
      takeHeldInputs({ ...writeHeldInputs([{ text: 'with a panel', contexts: [contextRow] }], dir, 54) }, dir))
    check('R3b a file an older build wrote still hands its texts over',
      JSON.stringify(takeHeldInputs({ [HELD_INPUTS_ENV]: legacyFile }, dir)) === '[{"text":"old one"},{"text":"old two"}]' && !existsSync(legacyFile),
      readdirSync(dir))
    if (process.platform !== 'win32') {
      const marker = writeHeldInputs(['private'], dir, 43)?.[HELD_INPUTS_ENV]
      check('R5 the file is readable by its owner alone', marker !== undefined && (statSync(marker).mode & 0o077) === 0, marker)
      takeHeldInputs({ [HELD_INPUTS_ENV]: marker }, dir)
    }
    const kept = writeHeldInputs(['kept'], join(dir, 'it\'s here'), 44)
    const file = kept?.[HELD_INPUTS_ENV] ?? ''
    const line = heldInputsResumeCommand('dsh-tui --resume s1', kept, 'linux')
    check('R6 a restart that ended early names the kept file in the resume command, quoted, and that command takes it',
      line === `${HELD_INPUTS_ENV}='${file.replaceAll('\'', '\'\\\'\'')}' dsh-tui --resume s1`
        && heldInputsResumeCommand('dsh-tui --resume s1', kept, 'win32')
          === `$env:${HELD_INPUTS_ENV}='${file.replaceAll('\'', '\'\'')}'; dsh-tui --resume s1`
            + `\nset "${HELD_INPUTS_ENV}=${file}" && dsh-tui --resume s1`
        && JSON.stringify(takeHeldInputs({ ...kept }, join(dir, 'it\'s here'))) === '[{"text":"kept"}]',
      line)
    check('R7 with nothing kept the resume command is unchanged',
      heldInputsResumeCommand('dsh-tui --resume s1', kept, 'linux') === 'dsh-tui --resume s1'
        && heldInputsResumeCommand('dsh-tui --resume s1', undefined, 'linux') === 'dsh-tui --resume s1')
    // The replacement's boot, against a channel that becomes ready later.
    const carried = { ...writeHeldInputs(['first', 'second'], dir, 45) } as NodeJS.ProcessEnv
    const carriedFile = carried[HELD_INPUTS_ENV]!
    const held: unknown[][] = []
    const listeners = new Set<() => void>()
    const staged: StagedImageInput[] = []
    const later = {
      ready: false,
      subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
      holdInputs(inputs: readonly (string | ComposerSubmission)[]) { held.push([...inputs]); return inputs.length },
      stagedImageGeneration: () => 7,
      async stageComposerImage(input: StagedImageInput, generation: number) {
        if (generation !== 7 || input.name === 'refused.png') throw new Error('refused')
        staged.push(input)
        return { stageId: `stage-${staged.length}` }
      },
    }
    const stop = adoptHeldInputs(later, carried, dir)
    // A replacement that died here would leave the file for the resume command.
    const waited = held.length === 0 && stop !== undefined && existsSync(carriedFile)
    later.ready = true
    for (const listener of [...listeners]) listener()
    check('R8 a replacement keeps the carried file until its channel is ready, then holds the texts, deletes the file and stops listening',
      waited && await settled(() => held.length === 1) && JSON.stringify(held) === '[[{"text":"first"},{"text":"second"}]]' && listeners.size === 0 && carried[HELD_INPUTS_ENV] === undefined && !existsSync(carriedFile),
      { held, listeners: listeners.size })
    // The contexts the old screen carried ride the file and land on the row.
    const parked: (string | ComposerSubmission)[][] = []
    const contextCarry = writeHeldInputs([{ text: 'recovered', contexts: [contextRow] }], dir, 55)
    adoptHeldInputs({ ...later, ready: true, holdInputs(inputs: readonly (string | ComposerSubmission)[]) { parked.push([...inputs]); return inputs.length } }, { ...contextCarry }, dir)
    await settled(() => parked.length === 1)
    check('R3d the replacement parks the row with its contexts attached',
      (parked[0]?.[0] as ComposerSubmission | undefined)?.contexts?.map(context => context.content).join(',') === 'panel body',
      parked)
    check('R9 a boot with nothing carried holds nothing', adoptHeldInputs(later, {}, dir) === undefined && held.length === 1)
    // A stalled restart's file nobody resumed: a later boot sweeps it, but
    // still takes one its own marker names, however old.
    const old = Date.now() / 1000 - 8 * 24 * 60 * 60
    const stale = writeHeldInputs(['stale'], dir, 46)?.[HELD_INPUTS_ENV] ?? ''
    const resumed = { ...writeHeldInputs(['resumed late'], dir, 47) } as NodeJS.ProcessEnv
    const resumedFile = resumed[HELD_INPUTS_ENV]!
    const fresh = writeHeldInputs(['fresh'], dir, 48)?.[HELD_INPUTS_ENV] ?? ''
    const unrelated = join(dir, 'held-inputs-notes.json')
    writeFileSync(unrelated, '{}')
    for (const file of [stale, resumedFile, unrelated]) utimesSync(file, old, old)
    const sweptHeld: unknown[][] = []
    adoptHeldInputs({ ...later, ready: true, holdInputs(inputs: readonly (string | ComposerSubmission)[]) { sweptHeld.push([...inputs]); return inputs.length } }, resumed, dir)
    check('R10 a boot sweeps held files older than a week, keeps newer ones and other files, and still takes its own',
      await settled(() => sweptHeld.length === 1) && JSON.stringify(sweptHeld) === '[[{"text":"resumed late"}]]' && !existsSync(stale) && !existsSync(resumedFile) && existsSync(fresh) && existsSync(unrelated),
      readdirSync(dir))
    rmSync(fresh, { force: true })
    rmSync(unrelated, { force: true })
    // A stalled restart's file outlives its process; a later one with the
    // same pid writes its own.
    const before = { ...writeHeldInputs(['before'], dir, 49) } as NodeJS.ProcessEnv
    const reused = { ...writeHeldInputs(['after pid reuse'], dir, 49) } as NodeJS.ProcessEnv
    check('R11 two restarts with the same pid keep separate files, each taken back by its own marker',
      before[HELD_INPUTS_ENV] !== reused[HELD_INPUTS_ENV]
        && JSON.stringify(takeHeldInputs(before, dir)) === '[{"text":"before"}]' && JSON.stringify(takeHeldInputs(reused, dir)) === '[{"text":"after pid reuse"}]',
      { before: before[HELD_INPUTS_ENV], reused: reused[HELD_INPUTS_ENV] })
    // The launcher's boot recompose applies the entry a second time: a pass
    // that could not hold the texts must leave them for the next one.
    const twice = { ...writeHeldInputs(['twice'], dir, 50) } as NodeJS.ProcessEnv
    const twiceFile = twice[HELD_INPUTS_ENV]!
    let firstHeld = 0
    const firstListeners = new Set<() => void>()
    const firstChannel = {
      ...later,
      ready: false,
      subscribe(listener: () => void) { firstListeners.add(listener); return () => { firstListeners.delete(listener) } },
      holdInputs(inputs: readonly (string | ComposerSubmission)[]) { firstHeld += inputs.length; return inputs.length },
    }
    adoptHeldInputs(firstChannel, twice, dir)
    const twiceHeld: unknown[][] = []
    adoptHeldInputs({ ...later, ready: true, holdInputs(inputs: readonly (string | ComposerSubmission)[]) { twiceHeld.push([...inputs]); return inputs.length } }, twice, dir)
    await settled(() => twiceHeld.length === 1)
    // The first pass's channel becomes ready only after the second took the
    // handoff: its stale listener must not park the same inputs again.
    firstChannel.ready = true
    for (const listener of [...firstListeners]) listener()
    for (let i = 0; i < 5; i += 1) await tick()
    check('R12 a pass that cannot hold the texts leaves them for the entry\'s next apply, which takes them once',
      firstHeld === 0 && JSON.stringify(twiceHeld) === '[[{"text":"twice"}]]' && !existsSync(twiceFile), twiceHeld)
    // A pass that stops while staging (a replaced screen) must hand the claim
    // to the ready sibling that already lost it: staging is async, and without
    // the wake-up the inputs stay on disk with nobody holding them (#1651).
    const racePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9])
    const racing = (parked: unknown[][], gate: Promise<void>) => ({
      ready: true,
      subscribe: (_listener: () => void) => () => {},
      holdInputs(inputs: readonly (string | ComposerSubmission)[]) { parked.push([...inputs]); return inputs.length },
      stagedImageGeneration: () => 1,
      async stageComposerImage(_input: StagedImageInput) {
        await gate
        return { stageId: 'restaged' }
      },
    })
    {
      const carriedRace = { ...writeHeldInputs([{ text: 'staged', images: [{ token: '[Image #1]', data: racePng, mediaType: 'image/png' }] }], dir, 51) } as NodeJS.ProcessEnv
      const raceFile = carriedRace[HELD_INPUTS_ENV]!
      let lift: (() => void) | undefined
      const gate = new Promise<void>(resolve => { lift = resolve })
      const parkedA: unknown[][] = []
      const parkedB: unknown[][] = []
      const stopA = adoptHeldInputs(racing(parkedA, gate), carriedRace, dir)
      const stopB = adoptHeldInputs(racing(parkedB, gate), carriedRace, dir)
      stopA?.()
      lift?.()
      await settled(() => parkedB.length === 1)
      check('R17 a pass that stops while staging hands the handoff to the ready sibling that lost the claim',
        parkedA.length === 0 && parkedB.length === 1
          && JSON.stringify(parkedB[0]) === '[{"text":"staged","images":[{"token":"[Image #1]","stageId":"restaged"}]}]'
          && !existsSync(raceFile),
        { parkedA, parkedB, file: existsSync(raceFile) })
      stopB?.()
    }
    {
      // Nobody left to hand it to: the file stays for the resume command, and
      // a later boot pass (no marker) still takes the pending handoff once.
      const stranded = { ...writeHeldInputs([{ text: 'stranded', images: [{ token: '[Image #1]', data: racePng, mediaType: 'image/png' }] }], dir, 52) } as NodeJS.ProcessEnv
      const strandedFile = stranded[HELD_INPUTS_ENV]!
      let lift: (() => void) | undefined
      const gate = new Promise<void>(resolve => { lift = resolve })
      const parkedA: unknown[][] = []
      const parkedB: unknown[][] = []
      const stopA = adoptHeldInputs(racing(parkedA, gate), stranded, dir)
      const stopB = adoptHeldInputs(racing(parkedB, gate), stranded, dir)
      stopA?.()
      stopB?.()
      lift?.()
      for (let i = 0; i < 5; i += 1) await tick()
      const retained = existsSync(strandedFile) && parkedA.length === 0 && parkedB.length === 0
      const later: unknown[][] = []
      adoptHeldInputs(racing(later, Promise.resolve()), {}, dir)
      await settled(() => later.length === 1)
      check('R18 with no pass left to take it the file stays for the resume command, and a later boot takes the handoff once',
        retained && JSON.stringify(later) === '[[{"text":"stranded","images":[{"token":"[Image #1]","stageId":"restaged"}]}]]' && !existsSync(strandedFile),
        { retained, later })
    }
    // A matching name is not enough: the marker must name a file in the
    // directory `writeHeldInputs` writes to, and nothing else is deleted.
    const elsewhere = mkdtempSync(join(tmpdir(), 'dsh-tui-held-elsewhere-'))
    const foreign = join(elsewhere, 'held-inputs-1-0123456789ab.json')
    // Images (#1651): the old process reads the held rows' staged bytes, the
    // file carries them, and the replacement stages them again.
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    const facade = (data: Uint8Array | undefined, name: string) => ({ id: name, width: 1, height: 1, name, read: () => data === undefined ? Promise.reject(new Error('gone')) : Promise.resolve(data) })
    const facades = new Map([['a', facade(png, 'shot.png')], ['b', facade(png, 'refused.png')], ['c', facade(undefined, 'lost.png')]])
    const collected = await collectHeldInputs([
      { text: 'look [Image #1] and [Image #2] and [Image #3]', images: [{ token: '[Image #1]', stageId: 'a' }, { token: '[Image #2]', stageId: 'b' }, { token: '[Image #3]', stageId: 'c' }, { token: '[Image #4]', stageId: 'evicted' }] },
      { text: 'plain', images: [] },
    ], stageId => facades.get(stageId))
    check('R13 /restart collects each held row\'s readable images with their tokens; an unreadable or evicted one stays behind',
      collected.length === 2 && collected[0]!.images?.map(image => `${image.token}:${image.name}:${image.mediaType}`).join(',') === '[Image #1]:shot.png:image/png,[Image #2]:refused.png:image/png'
        && collected[1]!.images === undefined, collected)
    const withImages = { ...writeHeldInputs(collected, dir, 50) } as NodeJS.ProcessEnv
    held.length = 0
    adoptHeldInputs({ ...later, ready: true }, withImages, dir)
    check('R14 the replacement stages the carried images again and holds the rows with their refs; one the new session refuses is left out',
      await settled(() => held.length === 1)
        && JSON.stringify(held[0]) === JSON.stringify([{ text: 'look [Image #1] and [Image #2] and [Image #3]', images: [{ token: '[Image #1]', stageId: 'stage-1' }] }, { text: 'plain' }])
        && staged.length === 1 && Buffer.from(staged[0]!.data).equals(Buffer.from(png)) && staged[0]!.mediaType === 'image/png' && staged[0]!.name === 'shot.png',
      { held, staged })
    // The exit waits on that collection with nothing else keeping the
    // process up: a read that never settles must still let it finish (the
    // bound is a ref'd timer), not let the process end before the spawn.
    const hung = spawnSync(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', [
      `const { collectHeldInputs } = await import(${JSON.stringify(new URL('../src/heldInputs.ts', import.meta.url).href)})`,
      `const inputs = await collectHeldInputs([{ text: 'hung [Image #1]', images: [{ token: '[Image #1]', stageId: 'h' }] }], () => ({ id: 'h', width: 1, height: 1, read: () => new Promise(() => {}) }))`,
      `console.log(JSON.stringify(inputs))`,
    ].join('\n')], { encoding: 'utf8', timeout: 20_000 })
    check('R15 a read that never settles ends the collection at its bound, the process kept up until then',
      hung.status === 0 && hung.stdout.trim() === '[{"text":"hung [Image #1]"}]', { status: hung.status, stdout: hung.stdout, stderr: hung.stderr.slice(-400) })
    // The file goes only once the rows are held: while their images are being
    // staged again it stays (a replacement dying here leaves it for the
    // resume command), and an adoption stopped before the rows are held
    // keeps it too.
    const gate = (): { stage: HeldInputsTestChannel['stageComposerImage']; release(): void } => {
      let release!: () => void
      const opened = new Promise<void>(resolve => { release = resolve })
      return { stage: async () => { await opened; return { stageId: 'gated' } }, release }
    }
    const pending = gate()
    const gatedHeld: unknown[][] = []
    const gatedEnv = { ...writeHeldInputs([{ text: 'with [Image #1]', images: [{ token: '[Image #1]', data: png, mediaType: 'image/png' }] }], dir, 51) } as NodeJS.ProcessEnv
    const gatedFile = gatedEnv[HELD_INPUTS_ENV]!
    adoptHeldInputs({ ...later, ready: true, stageComposerImage: pending.stage, holdInputs(inputs: readonly (string | ComposerSubmission)[]) { gatedHeld.push([...inputs]); return inputs.length } }, gatedEnv, dir)
    for (let i = 0; i < 5; i += 1) await tick()
    const keptWhileStaging = existsSync(gatedFile) && gatedHeld.length === 0
    pending.release()
    check('R16a the carried file stays while the images are staged again and goes once the rows are held',
      keptWhileStaging && await settled(() => gatedHeld.length === 1) && !existsSync(gatedFile), { keptWhileStaging, gatedHeld, exists: existsSync(gatedFile) })
    const stopping = gate()
    const stoppedHeld: unknown[][] = []
    const stoppedEnv = { ...writeHeldInputs([{ text: 'stopped [Image #1]', images: [{ token: '[Image #1]', data: png, mediaType: 'image/png' }] }], dir, 52) } as NodeJS.ProcessEnv
    const stoppedFile = stoppedEnv[HELD_INPUTS_ENV]!
    const stopAdoption = adoptHeldInputs({ ...later, ready: true, stageComposerImage: stopping.stage, holdInputs(inputs: readonly (string | ComposerSubmission)[]) { stoppedHeld.push([...inputs]); return inputs.length } }, stoppedEnv, dir)
    stopAdoption?.()
    stopping.release()
    for (let i = 0; i < 5; i += 1) await tick()
    check('R16b an adoption stopped while staging holds nothing and keeps the file for the resume command',
      stoppedHeld.length === 0 && existsSync(stoppedFile), { stoppedHeld, exists: existsSync(stoppedFile) })
    rmSync(stoppedFile, { force: true })
    // Well-formed in the current format, so only the directory check can
    // refuse it: otherwise this asserts nothing about where the file lives.
    writeFileSync(foreign, JSON.stringify({ inputs: [{ text: 'x' }] }))
    check('R4 a marker naming a file outside the carry-over directory is ignored and the file is kept',
      takeHeldInputs({ [HELD_INPUTS_ENV]: foreign }, dir).length === 0 && existsSync(foreign))
    rmSync(elsewhere, { recursive: true, force: true })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ── F: own discards vs the kernel's ──────────────────────────────────────
{
  const { agent } = stubAgent(root, 'discards')
  const changes: AgentEvent[] = []
  const session = createDshSession(root, { agent: agent as never, handle: undefined })
  const release = session.subscribe(batch => { for (const event of batch) if (event.type === 'pending.changed') changes.push(event) })
  const queue: string[] = []
  const discard = (id: string): void => { root.emit('agent/inbox/discarded', { agent, message: { id } } as never) }
  // The kernel reports a discard synchronously, inside the call that made it.
  agent.followup = (message: { id: string }) => { queue.push(message.id) }
  agent.cancel = () => { for (const id of queue.splice(0)) discard(id) }
  agent.inbox.remove = ((id: string) => { const at = queue.indexOf(id); if (at < 0) return false; queue.splice(at, 1); discard(id); return true }) as never
  const submit = async (text: string): Promise<string> => {
    const id = `${text}-id`
    await session.submit({ text, clientMessageId: id, native: { id, content: [{ type: 'text', text }] } } as never, 'followup')
    return id
  }
  const kinds = (event: AgentEvent): string => event.type !== 'pending.changed' ? '' : Object.keys(event).filter(key => key === 'discarded' || key === 'dropped' || key === 'claimed').join()

  const retracted = await submit('retract me')
  session.capabilities.pendingRetraction!.remove(retracted)
  check('F1 a retraction is the session\'s own discard', changes.length === 1 && kinds(changes[0]!) === 'discarded', changes)

  await submit('interrupt me')
  await session.cancel('interrupt')
  check('F2 an interrupt drops its queue as the session\'s own discard', changes.length === 2 && kinds(changes[1]!) === 'discarded', changes)

  const lost = await submit('lose me')
  queue.splice(queue.indexOf(lost), 1)
  discard(lost)
  check('F3 a discard the session did not ask for goes out as dropped', changes.length === 3 && kinds(changes[2]!) === 'dropped'
    && (changes[2] as { dropped?: readonly string[] }).dropped?.[0] === lost, changes)

  await submit('switch away')
  await session.cancel('switch')
  check('F4 a switch (rewind, tree) drops the queue as the session\'s own discard', changes.length === 4 && kinds(changes[3]!) === 'discarded', changes)
  release()

  // The foreground channel cancels only through its session; the one direct
  // agent cancel left stops a background agent (agent-view).
  const channelDir = new URL('../src/dsh-adapter/channel/', import.meta.url)
  const direct = readdirSync(channelDir, { recursive: true }).map(String).filter(file => file.endsWith('.ts'))
    .filter(file => /\bagent\.cancel\(/.test(readFileSync(new URL(file, channelDir), 'utf8')))
  check('F5 no foreground path cancels the agent directly', JSON.stringify(direct) === '["agent-view-projection.ts"]', direct)
}

// ── T: the kernel's own teardown order ───────────────────────────────────
// A real agent teardown clears its inbox first (the discards arrive while the
// session still reports running), and only then does the row unload.
{
  const row = await mountRow(root, 'teardown-row')
  const { agent, calls } = stubAgent(root, 'teardown')
  const channel = createChannel(root as never, createDshSession(row.ctx, { agent: agent as never, handle: undefined }, { screenOutlivesContext: true }), {
    provider: 'test', model: 'test-model', cwd: '/tmp', activity: false,
  })
  agent.status = 'running'
  root.emit('agent/status', { agent, status: 'running' } as never)
  channel.submit('queued before the teardown')
  assert.ok(await settled(() => calls.some(call => call.startsWith('followup:'))), 'fixture: the follow-up reached the agent')
  const id = channel.pending.find(item => item.text === 'queued before the teardown')?.id
  root.emit('agent/inbox/discarded', { agent, message: { id } } as never)
  await row.unload()
  const notices = channel.notifications.map(item => item.text)
  check('T1 discarded first, unloaded after: held once, and no notice promises ⏎ while the session is ended',
    channel.status === 'disposed' && channel.pending.filter(item => item.orphaned === true).length === 1
      && notices.filter(text => text === t('input-orphans-held', { count: 1 })).length === 1 && !notices.some(text => text.includes('⏎')),
    { status: channel.status, pending: channel.pending, notices })
}

// ── H: held rows on any backend's channel, across /new ───────────────────
{
  interface Fake extends AgentSession {
    readonly sent: string[]
    /** Images each submit carried, in order. */
    readonly sentImages: number[]
    emit(events: readonly AgentEvent[]): void
  }
  const IMAGES = { limits: { maxImageBytes: 5e6, maxImagesPerMessage: 10, maxImageDimension: 8000, maxImagePixels: 1e8, mediaTypes: ['image/png'] } }
  const fake = (sessionId: string, images = false): Fake => {
    const listeners = new Set<(batch: readonly AgentEvent[], meta: AgentEventMeta) => void>()
    const session: Fake = {
      ref: { backendId: 'fake', sessionId },
      cwd: '/tmp',
      status: 'idle',
      capabilities: { native: {}, ...(images ? { images: IMAGES } : {}) } as Fake['capabilities'],
      sent: [],
      sentImages: [],
      history: () => Promise.resolve([]),
      subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
      submit(input: AgentInput, _placement: SubmitPlacement) {
        session.sent.push(input.text)
        session.sentImages.push((input as { images?: readonly unknown[] }).images?.length ?? 0)
        return Promise.resolve({ accepted: true })
      },
      cancel: () => Promise.resolve({ stillQueued: [], outcome: 'confirmed' }),
      dispose: () => Promise.resolve(),
      emit(events) { for (const listener of [...listeners]) listener(events, { replay: false, wake: 'sync' }) },
    }
    return session
  }
  const first = fake('33333333-3333-4333-8333-333333333333')
  const opened: Fake[] = []
  const bare = { on: () => () => undefined, get: () => undefined, logger: { warn() {}, info() {}, debug() {} } } as never
  const channel = createChannel(bare, first, {
    model: 'm', provider: '', cwd: '/tmp', activity: false,
    openSession: () => { const next = fake(`44444444-4444-4444-8444-44444444444${opened.length}`); opened.push(next); return Promise.resolve(next) },
  })
  const idOf = (text: string): string | undefined => channel.pending.find(item => item.text === text)?.id
  first.emit([{ type: 'turn.start', turn: 1, origin: 'user', time: 1 }])
  channel.submit('dropped by the backend')
  channel.submit('kept by an interrupt')
  assert.ok(await settled(() => first.sent.length === 2), 'fixture: both inputs reached the first session')
  const dropped = idOf('dropped by the backend')!
  first.emit([{ type: 'pending.changed', items: [], dropped: [dropped] }])
  const held = channel.pending.find(item => item.id === dropped)
  check('H1 a dropped input is held in the dock, not retired', held?.docked === true && held.orphaned === true, channel.pending)

  // An interrupt docks the other row the usual way: its dock is the session's.
  assert.ok(channel.interruptAndDock() >= 1, 'fixture: the interrupt docked a row')
  await tick()
  first.emit([{ type: 'turn.end', turn: 1, reason: { kind: 'interrupted' }, time: 2 }])
  assert.ok(await channel.newSession() === true && opened.length === 1, 'fixture: /new opened the next session')
  check('H2 the held row survives /new', channel.pending.some(item => item.id === dropped && item.docked === true), channel.pending)
  check('H4 an interrupt\'s dock still ends with its session', !channel.pending.some(item => item.text === 'kept by an interrupt'), channel.pending)
  const next = opened[0]!
  check('H3 the dock delivers the held row once, to the new session',
    channel.deliverDocked() === 1 && await settled(() => next.sent.length === 1) && next.sent[0] === 'dropped by the backend'
      && first.sent.length === 2 && !channel.pending.some(item => item.docked === true),
    { next: next.sent, first: first.sent, pending: channel.pending })

  // ── K: what the end of a session leaves on screen ──
  const ending = fake('55555555-5555-4555-8555-555555555555')
  const after: Fake[] = []
  const screen = createChannel(bare, ending, {
    model: 'm', provider: '', cwd: '/tmp', activity: false,
    openSession: () => { const next = fake('66666666-6666-4666-8666-666666666666'); after.push(next); return Promise.resolve(next) },
  })
  ending.emit([{ type: 'compaction.start', trigger: 'auto', cancellable: false, time: 1 }])
  assert.ok(screen.compaction !== undefined, 'fixture: the automatic compaction row is open')
  screen.submit('queued before the end')
  assert.ok(await settled(() => ending.sent.length === 1), 'fixture: the input reached the session')
  ending.emit([{ type: 'session.status', status: 'disposed' }])
  check('K1 the end of a session closes its automatic compaction row', screen.compaction === undefined, screen.compaction)
  const heldId = screen.pending.find(item => item.text === 'queued before the end')?.id
  check('K2 a draft swapped in for a held row is held too',
    heldId !== undefined && screen.swapDockedForDraft(heldId, { text: 'my unsent draft' })
      && screen.pending.some(item => item.text === 'my unsent draft' && item.docked === true && item.orphaned === true),
    screen.pending)
  assert.ok(await screen.newSession() === true && after.length === 1, 'fixture: /new opened the next session')
  check('K3 that draft survives /new and the dock sends it once',
    screen.pending.some(item => item.text === 'my unsent draft') && screen.deliverDocked() === 1
      && await settled(() => after[0]!.sent.length === 1) && after[0]!.sent[0] === 'my unsent draft',
    { pending: screen.pending, sent: after[0]?.sent })

  // A held row keeps its images into the next session.
  const pictured = fake('77777777-7777-4777-8777-777777777777', true)
  const later: Fake[] = []
  const withImages = createChannel(bare, pictured, {
    model: 'm', provider: '', cwd: '/tmp', activity: false,
    openSession: () => { const next = fake('88888888-8888-4888-8888-888888888888', true); later.push(next); return Promise.resolve(next) },
  })
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  const token = await withImages.stageImage({ data: png, mediaType: 'image/png', name: 'dot.png' } as never)
  pictured.emit([{ type: 'turn.start', turn: 1, origin: 'user', time: 1 }])
  withImages.submit(`look at ${token}`)
  assert.ok(await settled(() => pictured.sent.length === 1) && pictured.sentImages[0] === 1, 'fixture: the image reached the first session')
  pictured.emit([{ type: 'pending.changed', items: [], dropped: [withImages.pending[0]!.id] }])
  pictured.emit([{ type: 'turn.end', turn: 1, reason: { kind: 'interrupted' }, time: 2 }])
  assert.ok(await withImages.newSession() === true && later.length === 1, 'fixture: /new opened the next session')
  const noticesBefore = withImages.notifications.length
  check('K4 a held row keeps its image across /new and the dock sends it with the image',
    withImages.deliverDocked() === 1 && await settled(() => later[0]!.sent.length === 1)
      && later[0]!.sentImages[0] === 1 && withImages.notifications.length === noticesBefore,
    { sent: later[0]?.sent, images: later[0]?.sentImages, notices: withImages.notifications.slice(noticesBefore).map(item => item.text) })

  // The session ends while an interrupt's receipt is still out (a CLI that
  // exits mid-interrupt): the receipt can no longer un-dock the held row.
  const exiting = fake('99999999-9999-4999-8999-999999999999')
  let answer: (receipt: { stillQueued: readonly string[]; outcome: 'failed' }) => void = () => {}
  exiting.cancel = () => new Promise(resolve => { answer = resolve })
  const interrupted = createChannel(bare, exiting, { model: 'm', provider: '', cwd: '/tmp', activity: false })
  exiting.emit([{ type: 'turn.start', turn: 1, origin: 'user', time: 1 }])
  interrupted.submit('queued before the exit')
  assert.ok(await settled(() => exiting.sent.length === 1), 'fixture: the input reached the session')
  assert.ok(interrupted.interruptAndDock() === 1, 'fixture: the interrupt docked the row')
  exiting.emit([{ type: 'session.status', status: 'disposed' }])
  exiting.status = 'disposed'
  const noticesBeforeAnswer = interrupted.notifications.length
  answer({ stillQueued: [], outcome: 'failed' })
  await settled(() => false, 5)
  const exited = interrupted.pending.find(item => item.text === 'queued before the exit')
  const lateNotices = interrupted.notifications.slice(noticesBeforeAnswer).map(item => item.text)
  check('K5 a session that ends before its interrupt answers keeps the row held, and the failed receipt reports no queue that will still run',
    exited?.docked === true && exited.orphaned === true
      && !lateNotices.includes(t('interrupt-failed')) && !lateNotices.includes(t('interrupt-unconfirmed')),
    { pending: interrupted.pending, lateNotices })
}

// ── L: reopening the screen's own agent, live under an ended session ─────
{
  // The row's reattach resumes the screen's own id; when its agent outlived
  // the listeners, the live adoption must keep the handle the screen holds,
  // or the switch's default disposal closes the agent it just adopted.
  const own = { id: 'own', status: 'idle', session: { id: 'own', events: [], header: {} } }
  const other = { id: 'other', status: 'idle', session: { id: 'other', events: [], header: {} } }
  const ownHandle = { agent: own }
  const parkedHandle = { agent: other }
  const opened: unknown[] = []
  const adopt = createLiveAgentAdoption({} as never, {
    binding: { handle: ownHandle, switchTo: () => ({ ok: true }) },
    openSession: (_agent: unknown, handle: unknown) => { opened.push(handle); return {} },
    backgroundHandles: new Map([['other', parkedHandle]]),
  } as never)
  await adopt(own as never)
  await adopt(other as never)
  await adopt({ ...other, id: 'third' } as never)
  check('L1 adopting the screen\'s own live agent keeps its handle; others take their parked handle or none',
    opened[0] === ownHandle && opened[1] === parkedHandle && opened[2] === undefined, opened)
}

// ── D: an unsubscribed session, and a session on a context that stays ────
{
  const row = await mountRow(root, 'unsubscribed-row')
  const { agent } = stubAgent(root, 'unsubscribed')
  const batches: (readonly AgentEvent[])[] = []
  const unsubscribed = createDshSession(row.ctx, { agent: agent as never, handle: undefined })
  const unsubscribe = unsubscribed.subscribe(batch => { batches.push(batch) })
  unsubscribe()
  await row.unload()
  check('D1 an unsubscribed session reports nothing when its context unloads', batches.length === 0 && unsubscribed.status !== 'disposed', { batches, status: unsubscribed.status })

  const sibling = await mountRow(root, 'sibling-row')
  const { agent: staying } = stubAgent(root, 'staying')
  const kept: (readonly AgentEvent[])[] = []
  const onRoot = createDshSession(root, { agent: staying as never, handle: undefined })
  const release = onRoot.subscribe(batch => { kept.push(batch) })
  await sibling.unload()
  check('D2 a session on a context that stays is untouched by another unload', kept.length === 0 && onRoot.status === 'idle', { kept, status: onRoot.status })
  release()

  // The plugin's own screen unloads with its context: a surviving agent
  // keeps what it queued (the remounted screen adopts that agent again).
  const shared = await mountRow(root, 'shared-row')
  const { agent: surviving } = stubAgent(root, 'surviving')
  const removed: string[] = []
  surviving.inbox.remove = ((id: string) => { removed.push(id); return true }) as never
  const together = createDshSession(shared.ctx, { agent: surviving as never, handle: undefined })
  const releaseTogether = together.subscribe(() => undefined)
  await together.submit({ text: 'stays queued', clientMessageId: 'stays-1', native: { id: 'stays-1', content: [{ type: 'text', text: 'stays queued' }] } } as never, 'followup')
  await shared.unload()
  check('D3 a screen that unloads with the context leaves the agent\'s queue alone', removed.length === 0 && together.status === 'disposed', { removed, status: together.status })
  releaseTogether()
}

// ── E: the delivered agent/disposed path ─────────────────────────────────
{
  const { agent, calls } = stubAgent(root, 'delivered')
  const statuses: string[] = []
  const delivered = createDshSession(root, { agent: agent as never, handle: undefined })
  const release = delivered.subscribe(batch => {
    for (const event of batch) if (event.type === 'session.status') statuses.push(event.status)
  })
  root.emit('agent/disposed', { agent } as never)
  check('E1 a delivered agent/disposed still reports disposed once', statuses.join(',') === 'disposed' && delivered.status === 'disposed', statuses)
  const result = await delivered.submit({ text: 'late', clientMessageId: 'late-1' }, 'followup')
  check('E2 a submit after a delivered disposal is refused and never reaches the agent',
    result.accepted === false && result.reason === t('input-session-disposed') && calls.length === 0, { result, calls })
  release()
}
{
  const { agent, session } = stubAgent(root, 'closing')
  const channel = createChannel(root as never, createDshSession(root, { agent: agent as never, handle: undefined }), {
    provider: 'test',
    model: 'test-model',
    cwd: '/tmp',
    activity: false,
  })
  const emitSession = (event: object): void => { root.emit('session/event', session as never, event as never) }
  emitSession({ type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } })
  emitSession({ type: 'turn/end', seq: 2, time: 2, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  emitSession({ type: 'turn/start', seq: 3, time: 3, data: { turn: 2 } })
  emitSession({ type: 'turn/end', seq: 4, time: 4, data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'disposed' } } } })
  const interrupts = (): Array<{ text: string }> => channel.rows.filter(row => row.kind === 'interrupt')
  const notices = (): Array<{ text: string }> => channel.rows.filter(row => row.kind === 'notice')
  // main reports a teardown-cancelled turn as its own notice row, so the
  // user-interrupt row keeps its ask-next text and no interrupt row claims a
  // disposed cause.
  check('E3 a turn the teardown cancelled reports the session stopped; a user cancel still asks what to do next',
    await settled(() => interrupts().length === 1 && notices().length === 1)
      && interrupts()[0]!.text === t('interrupted-by-user') + t('interrupted-ask-next')
      && notices()[0]!.text === t('session-stopped'),
    { interrupts: interrupts(), notices: notices() })
}

await root.fiber.dispose()
console.log(`\n${passed} checks passed`)
