/**
 * Channel-level verification of the slash-command skill merge (issue #86):
 * creates a real Channel via createChannel against a minimal fake ctx/agent
 * whose `skills` service reports a mixed catalog, and asserts that
 * user-invocable skills land in `channel.commandList` (marked `skill:
 * true`) while model-only skills and name collisions with locals/registry
 * commands stay out. Then mutates the catalog, fires the captured
 * `skills/change` handler, and asserts the menu refreshes live.
 *
 * Run with plain node against the compiled lib: `node scripts/verify-skill-commands.mjs`
 */
import './lib/fake-home.mjs'
import { createComposerImages } from '../lib/types/dsh-adapter/channel/composer-images.js'
import { createChannelOwner } from '../lib/types/dsh-adapter/channel/owner.js'
import { createChannel } from '../lib/types/dsh-adapter/channel.js'
import { createDshSession } from '../lib/types/dsh-adapter/backend/session.js'
import { decisionRegistryOf } from '../lib/types/dsh-adapter/decision-guard.js'
import { LOCAL_COMMANDS } from '../lib/types/commands.js'
import { Context } from '@deepseek-ai/cordis'
import { CommandRuntime } from '@deepseek-ai/dsh-commands'
import { getEventListeners } from 'node:events'
import { createSession, SessionId, SessionStore } from './lib/dsh-runtime.mjs'
import { settled, sleep } from './lib/term-test.mjs'

/** A real 1×1 PNG for the registry round-trip below. */
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de'
  + '0000000970485973000003e8000003e801b57b526b0000000c49444154089963f8ffff3f0005fe02fe58f26b0e0000000049454e44ae426082',
  'hex',
)

let failed = 0
function check(name, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${extra ? `  (${extra})` : ''}`)
  if (!ok) failed += 1
}

// Multicast: `commands/change` and `skills/change` each have MORE than one
// subscriber inside the channel (the menu merge and the command registration),
// so a single-slot map would silently drop whichever registered first.
const handlers = new Map()
const fire = event => { for (const handler of handlers.get(event) ?? []) handler() }
// Mutable catalog: the skills/change phase re-reads this.
const catalog = [
  { name: 'i-h', description: 'Interactive help skill', invocation: { modelInvocable: true, userInvocable: true }, content: 'HELP BODY', resourceBase: { kind: 'directory', path: '/home/u/.agents/skills/i-h' } },
  { name: 'helper', description: 'A helper skill', invocation: { modelInvocable: true, userInvocable: true } },
  { name: 'secret', description: 'Model-only skill', invocation: { modelInvocable: true, userInvocable: false } },
  // Collisions: the registry command and the local command must win.
  { name: 'plan', description: 'Shadow skill (plan)', invocation: { modelInvocable: true, userInvocable: true } },
  { name: 'review', description: 'Shadow skill (review)', invocation: { modelInvocable: true, userInvocable: true } },
]
/** Commands the channel registered, by name — the registry the skill slash
 *  commands land in. `plan` is pre-owned by another plugin. */
const registered = new Map([['plan', { description: 'Toggle plan mode', owner: 'other-plugin' }]])
const commandService = {
  // The real registry's descriptor carries `input` (hint + attachment
  // admission); the merge reads it, so the fake must expose it too.
  list: () => [...registered].map(([name, entry]) => ({ name, description: entry.description, ...(entry.input === undefined ? {} : { input: entry.input }) })),
  find: (_target, name) => registered.get(name),
  register(descriptor) {
    if (registered.has(descriptor.name)) throw new Error(`duplicate command: ${descriptor.name}`)
    registered.set(descriptor.name, descriptor)
    fire('commands/change')
    // Match the real registry: unregistering also invalidates the menu.
    return () => { registered.delete(descriptor.name); fire('commands/change') }
  },
}

const ctx = {
  on(event, handler) {
    const list = handlers.get(event) ?? []
    list.push(handler)
    handlers.set(event, list)
    return () => handlers.set(event, (handlers.get(event) ?? []).filter(h => h !== handler))
  },
  get(name) {
    if (name === 'commands') {
      return commandService
    }
    if (name === 'skills') {
      return {
        snapshot: async () => ({ skills: catalog, complete: true }),
        // A `get` miss models a SKILL.md deleted between listing and Enter.
        get: async skillName => catalog.find(skill => skill.name === skillName),
      }
    }
    // `/team` is gated on this service, so mount it: the "locals all kept"
    // check below is about skill merging, not about the team switch.
    if (name === 'agentTeams') return {}
    return undefined
  },
  logger: { warn() {} },
}

const agent = {
  id: 'a1',
  status: 'idle',
  session: { id: 's1', seq: 0, events: [] },
  // bindAgent 挂 installModelSelection 需要 agent.ctx 提供"可订阅、返回
  // 解除函数"的最小面（0.3.6 Shift+Tab 推理等级）。
  ctx: { on: () => () => {} },
  /** Messages the skill handler injected. */
  followups: [],
  followup(message) { this.followups.push(message) },
  // R3 guard (#842): the fallback must never deliver the skill body through
  // the inbox inject/steer lane — those land in the RUNNING turn, ahead of the
  // user line. Recording stubs make a regression observable instead of silent.
  injects: [],
  inject(message) { this.injects.push(message) },
  steers: [],
  steer(message) { this.steers.push(message) },
}

const channel = createChannel(ctx, agent, {
  model: 'deepseek-chat',
  cwd: '/tmp',
  provider: 'deepseek',
  activity: false,
})

// ---- sync phase: locals + registry commands, no skills yet
check(
  'registry command merged synchronously',
  channel.commandList.some(command => command.name === 'plan' && command.external === true),
)
check(
  'skills not in the synchronous list',
  !channel.commandList.some(command => command.name === 'i-h'),
)

// ---- async phase: user-invocable skills merged, marked, deduped
check('user-invocable skill merged (i-h)', await settled(() => channel.commandList.some(command => command.name === 'i-h')))
check('user-invocable skill merged (helper)', await settled(() => channel.commandList.some(command => command.name === 'helper')))
check(
  'skill entries carry the skill marker + description',
  await settled(() => channel.commandList.some(command =>
    command.name === 'i-h' && command.skill === true && command.description === 'Interactive help skill')),
)
const names = channel.commandList.map(command => command.name)
check('model-only skill excluded', !names.includes('secret'))
check(
  'registry command wins a name collision',
  channel.commandList.filter(command => command.name === 'plan').length === 1 &&
    channel.commandList.find(command => command.name === 'plan')?.external === true,
)
check(
  'review (removed from locals) stays single in the menu as the registered skill command',
  channel.commandList.filter(command => command.name === 'review').length === 1 &&
    channel.commandList.find(command => command.name === 'review')?.skill === true,
)
check(
  'locals all kept',
  LOCAL_COMMANDS.every(local => names.includes(local.name)),
)

// ---- live refresh: skills/change re-reads the catalog
catalog.splice(catalog.findIndex(skill => skill.name === 'helper'), 1)
catalog.push({ name: 'newskill', description: 'Added at runtime', invocation: { modelInvocable: true, userInvocable: true } })
const skillsChange = handlers.get('skills/change')
if (skillsChange === undefined || skillsChange.length === 0) {
  check('skills/change handler captured', false)
} else {
  check('skills/change handler captured', true)
  fire('skills/change')
  check('removed skill leaves the menu', await settled(() => !channel.commandList.some(command => command.name === 'helper')))
  check('added skill enters the menu', await settled(() => channel.commandList.some(command => command.name === 'newskill')))
  check('kept skill stays', channel.commandList.some(command => command.name === 'i-h'))
}

// ---- skills/change with a failed read keeps the last-good skill list
// Prime another complete observation after registration; last-good must not
// become empty just because every skill is already present in commands.list().
fire('skills/change')
check('repeated complete observation keeps registered skills marked', await settled(() =>
  ['i-h', 'newskill'].every(name => channel.commandList.some(command => command.name === name && command.skill))))
ctx.get = (name) => {
  if (name === 'commands') return { list: () => [{ name: 'plan', description: 'Toggle plan mode' }] }
  if (name === 'skills') return { snapshot: async () => { throw new Error('scan blew up') } }
  return undefined
}
let warned = 0
ctx.logger = { warn() { warned += 1 } }
fire('skills/change')
{
  check(
    'failed skill read keeps locals + registry and logs a warning',
    await settled(() => channel.commandList.some(command => command.name === 'plan') && warned >= 1),
    `warned=${warned}`,
  )
  // keep 语义：完成信号（warned）落定后同步判定，轮询已成立的条件测不到误清。
  const after = channel.commandList.map(command => command.name)
  check(
    'failed skill read restores the last-good skills',
    after.includes('i-h') && after.includes('newskill'),
    after.join(','),
  )
}

// ---- an INCOMPLETE observation (provider failure mid-discovery) is not
// authoritative: it must not clear last-good even though it resolves with
// an empty catalog — this is the real SkillRegistry failure shape; list()
// would have hidden it, snapshot() exposes it.
ctx.get = (name) => {
  if (name === 'commands') return { list: () => [{ name: 'plan', description: 'Toggle plan mode' }] }
  if (name === 'skills') return { snapshot: async () => ({ skills: [], complete: false }) }
  return undefined
}
warned = 0
fire('skills/change')
{
  check(
    'incomplete observation logs a warning',
    await settled(() => warned >= 1),
    `warned=${warned}`,
  )
  const after = channel.commandList.map(command => command.name)
  check(
    'incomplete observation keeps the last-good skills',
    after.includes('i-h') && after.includes('newskill'),
    after.join(','),
  )
  check('incomplete observation keeps callable skill handlers',
    ['i-h', 'newskill'].every(name => typeof registered.get(name)?.handler === 'function'))
}

// ---- a COMPLETE empty observation IS authoritative: skills vanish for real
catalog.length = 0
ctx.get = (name) => {
  if (name === 'commands') return { list: () => [{ name: 'plan', description: 'Toggle plan mode' }] }
  if (name === 'skills') return { snapshot: async () => ({ skills: [], complete: true }) }
  return undefined
}
fire('skills/change')
{
  check(
    'complete empty observation authoritatively clears skills',
    await settled(() => {
      const after = channel.commandList.map(command => command.name)
      return !after.includes('i-h') && !after.includes('newskill') && after.includes('plan')
    }),
    channel.commandList.map(command => command.name).join(','),
  )
}

// ---- a superseded read failing later stays silent and touches nothing
{
  const pending = []
  ctx.get = (name) => {
    if (name === 'commands') return { list: () => [{ name: 'plan', description: 'Toggle plan mode' }] }
    if (name === 'skills') {
      return { snapshot: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) }
    }
    return undefined
  }
  let staleWarned = 0
  ctx.logger = { warn() { staleWarned += 1 } }
  fire('skills/change') // read A: pending, superseded by B below
  fire('skills/change') // read B: wins the token race
  // Each event starts both a menu read and a registration read. Complete B's
  // menu read, not A's registration read (which is now correctly superseded).
  pending[2].resolve({
    skills: [{ name: 'live', description: 'Live skill', invocation: { modelInvocable: true, userInvocable: true } }],
    complete: true,
  })
  check('superseding read repopulates the menu', await settled(() => channel.commandList.some(command => command.name === 'live')))
  pending[0].reject(new Error('stale scan failed'))
  // 固定窗:探针 the stale read must change nothing — no warning, no menu edit;
  // a settle over an already-true condition returns immediately.
  await sleep(20)
  check('stale read failure logs no warning', staleWarned === 0, `warned=${staleWarned}`)
  check(
    'stale read failure does not touch the live menu',
    channel.commandList.some(command => command.name === 'live') &&
      !channel.commandList.some(command => command.name === 'i-h'),
  )
}

// ---- invocation: a menu entry is not a command until something dispatches it
//
// The merge above only puts skills in the completion list; without a host
// registry entry, typing the name and pressing Enter has nothing to run. These
// assertions cover the registration and the deterministic body injection.
{
  // The phases above deliberately swap `ctx.get` for pending/failing stubs and
  // empty the catalog; restore both so these assertions describe the
  // registration, not the leftovers.
  ctx.get = name => {
    if (name === 'commands') return commandService
    if (name === 'skills') {
      return {
        snapshot: async () => ({ skills: catalog, complete: true }),
        get: async skillName => catalog.find(skill => skill.name === skillName),
      }
    }
    return undefined
  }
  catalog.length = 0
  catalog.push(
    { name: 'i-h', description: 'Interactive help skill', invocation: { modelInvocable: true, userInvocable: true }, content: 'HELP BODY', resourceBase: { kind: 'directory', path: '/home/u/.agents/skills/i-h' } },
    { name: 'secret', description: 'Model-only skill', invocation: { modelInvocable: true, userInvocable: false } },
    { name: 'plan', description: 'Shadow skill (plan)', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'review', description: 'Shadow skill (review)', invocation: { modelInvocable: true, userInvocable: true } },
  )
  fire('skills/change')

  check(
    'user-invocable skill is registered as a real command',
    await settled(() => registered.has('i-h') && typeof registered.get('i-h')?.handler === 'function'),
  )
  check('model-only skill is not registered', !registered.has('secret'))
  check(
    'a name another plugin owns is left alone',
    registered.get('plan')?.owner === 'other-plugin',
  )
  // #496: built-in skill names are no longer LOCAL_COMMANDS entries, so the
  // collision filter no longer locks them out — the skill registers as a
  // deterministic dispatch command (handler present) instead of silently
  // falling back to the legacy activation prompt.
  check(
    'a built-in skill name registers as a dispatch command',
    registered.has('review') && typeof registered.get('review')?.handler === 'function',
  )

  // Shared by the kernel, fallback and image cases below; keeping it in the
  // enclosing scope also keeps every `ctx.get('skills')` lookup valid.
  const skillsService = {
    snapshot: async () => ({ skills: catalog, complete: true }),
    get: async skillName => catalog.find(skill => skill.name === skillName),
  }
  const descriptor = registered.get('i-h')
  if (descriptor?.handler === undefined) {
    check('invoking the command injects the skill body', false, 'no handler')
  } else {
    check(
      'the command does not record its own raw input',
      descriptor.recordInput === false,
      `recordInput=${descriptor.recordInput}`,
    )

    // Kernel gesture path: the agent's tool registry exposes `skill`, so
    // dsh-tool-skill's pre-step boundary is mounted — the handler must
    // re-submit the gesture as a plain user message (args riding along),
    // not inject anything itself. submit() rides the async send chain.
    ctx.get = name => {
      if (name === 'commands') return commandService
      if (name === 'skills') return skillsService
      if (name === 'tools') return { get: toolName => (toolName === 'skill' ? {} : undefined) }
      return undefined
    }
    const decisionRegistry = decisionRegistryOf(ctx)
    const originalGrants = decisionRegistry.grants
    const originalInputHandlers = decisionRegistry.handlers.get('tui/input')
    const seenSkillInputs = []
    decisionRegistry.grants = { ...originalGrants, allows: () => true }
    const inputRecorder = {
      event: 'tui/input',
      scope: 'tui/input',
      componentId: 'verify-skill-command',
      activationId: 'verify-skill-command',
      order: 'verify-skill-command',
      identity: {},
      ownerContext: ctx,
      listener(payload) {
        seenSkillInputs.push(payload)
        return undefined
      },
    }
    decisionRegistry.handlers.set('tui/input', new Map([['verify-skill-command', inputRecorder]]))
    agent.followups.length = 0
    const outcome = await descriptor.handler({ agent, rawInput: ' 做年终总结', signal: undefined })
    check('kernel path reports success', outcome?.kind === 'success', JSON.stringify(outcome))
    check('kernel path delivers exactly one message', await settled(() => agent.followups.length === 1))
    check(
      'kernel path crosses tui/input exactly once',
      seenSkillInputs.length === 1
        && seenSkillInputs[0]?.text === '/i-h 做年终总结'
        && seenSkillInputs[0]?.delivery === 'followup',
      JSON.stringify(seenSkillInputs),
    )
    const gesture = agent.followups[0]
    check(
      'kernel path submits the gesture as a plain user message with args',
      gesture?.source?.kind === 'user' && gesture.content?.[0]?.text === '/i-h 做年终总结',
      JSON.stringify({ source: gesture?.source, text: gesture?.content?.[0]?.text }),
    )

    // Fallback path: no `skill` tool (e.g. the minimal preset) → the handler
    // must ride the SAME delivery pipeline as the kernel path: submit
    // `/name rawInput` as a plain user message and attach the rendered skill
    // body, which the channel's resident `agent/pre-step` listener appends at
    // the END of that message's admitted batch (#842). The old shape — the
    // body as its own `followup` — is exactly the bug, so its assertions are
    // rewritten below rather than dropped.
    ctx.get = name => {
      if (name === 'commands') return commandService
      if (name === 'skills') return skillsService
      return undefined
    }
    const preStepHandlers = handlers.get('agent/pre-step') ?? []
    check('the channel registered an agent/pre-step listener', preStepHandlers.length >= 1, `handlers=${preStepHandlers.length}`)
    // Replay the REAL `agent/pre-step` waterfall instead of calling the last
    // listener alone (CodeRabbit on PR #849): every registered listener runs in
    // registration order and each one's `next()` continues into the next
    // listener, so an earlier listener's after-`next()` transform unwinds LAST
    // — that reverse-order unwind is exactly what puts the channel's append at
    // the end of the batch. The base continuation returns the admitted batch,
    // matching the loop's default decision.
    const preStepPayload = messages => ({ agent, messages, turn: 1, step: 1, signal: new AbortController().signal })
    const runPreStepChain = async (payload, index) => {
      if (index === preStepHandlers.length) return { kind: 'enter', messages: payload.messages }
      return preStepHandlers[index](payload, () => runPreStepChain(payload, index + 1))
    }
    const firePreStep = messages => runPreStepChain(preStepPayload(messages), 0)

    // AC-1: the fallback delivers the user's line, args preserved, as exactly
    // ONE followup — the body must not become a turn of its own.
    agent.followups.length = 0
    const fallbackOutcome = await descriptor.handler({ agent, rawInput: ' 我的参数', signal: undefined })
    check('fallback reports success', fallbackOutcome?.kind === 'success', JSON.stringify(fallbackOutcome))
    check('fallback delivers exactly one followup', await settled(() => agent.followups.length === 1))
    check(
      'fallback rides the delivery pipeline (tui/input crossed once with the args)',
      seenSkillInputs.length === 2
        && seenSkillInputs[1]?.text === '/i-h 我的参数'
        && seenSkillInputs[1]?.delivery === 'followup',
      JSON.stringify(seenSkillInputs),
    )
    const delivered = agent.followups[0]
    check(
      'AC-1: the delivery is a plain user message carrying `/i-h 我的参数`',
      delivered?.source?.kind === 'user' && delivered.content?.[0]?.text === '/i-h 我的参数',
      JSON.stringify({ source: delivered?.source, text: delivered?.content?.[0]?.text }),
    )

    // AC-2: the body rides the SAME batch, appended after the user line, and
    // the injection opens no second turn.
    const admitted = await firePreStep([delivered])
    const appended = admitted?.messages?.at(-1)
    check(
      'AC-2: body is appended at the END of the batch',
      admitted?.messages?.length === 2
        && admitted.messages[0] === delivered
        && appended?.source?.kind === 'skill-invocation'
        && appended.source.name === 'i-h'
        && appended.source.form === 'instructions'
        && typeof appended.content?.[0]?.text === 'string'
        && appended.content[0].text.includes('HELP BODY'),
      JSON.stringify({ source: appended?.source, text: appended?.content?.[0]?.text }),
    )
    check('AC-2: injection creates no second followup/turn', agent.followups.length === 1)

    // AC-3: empty rawInput still delivers the bare `/i-h` line and the body is
    // injected exactly once through the same pre-step path.
    const emptyOutcome = await descriptor.handler({ agent, rawInput: '', signal: undefined })
    check('fallback without args reports success', emptyOutcome?.kind === 'success', JSON.stringify(emptyOutcome))
    check('fallback without args delivers exactly one more followup', await settled(() => agent.followups.length === 2))
    const bare = agent.followups[1]
    check(
      'AC-3: the delivery is a plain user message carrying `/i-h`',
      bare?.source?.kind === 'user' && bare.content?.[0]?.text === '/i-h',
      JSON.stringify({ source: bare?.source, text: bare?.content?.[0]?.text }),
    )
    const admittedBare = await firePreStep([bare])
    check(
      'AC-3: body is appended once, after the bare user line',
      admittedBare?.messages?.length === 2
        && admittedBare.messages[0] === bare
        && admittedBare.messages.at(-1)?.source?.kind === 'skill-invocation'
        && admittedBare.messages.at(-1).content?.[0]?.text.includes('HELP BODY'),
    )
    const replayed = await firePreStep([bare])
    check(
      'AC-3: a claimed attachment is never injected twice',
      replayed?.messages?.length === 1 && replayed.messages[0] === bare,
    )
    check('AC-2/AC-3: injection creates no additional followup/turn', agent.followups.length === 2)

    // AC-4: a `tui/input` cancel drops the submission before a message exists
    // — no followup, and a later step has nothing to inject.
    decisionRegistry.handlers.set('tui/input', new Map([
      ['verify-skill-command', inputRecorder],
      ['verify-skill-command-cancel', {
        event: 'tui/input',
        scope: 'tui/input',
        componentId: 'verify-skill-command-cancel',
        activationId: 'verify-skill-command-cancel',
        order: 'verify-skill-command-cancel',
        identity: {},
        ownerContext: ctx,
        listener() { return { cancel: true, reason: 'verify cancel' } },
      }],
    ]))
    const cancelledOutcome = await descriptor.handler({ agent, rawInput: ' 我的参数', signal: undefined })
    check(
      'cancelled fallback reports success (the decision owns the pipeline)',
      cancelledOutcome?.kind === 'success',
      JSON.stringify(cancelledOutcome),
    )
    check(
      'AC-4: the cancelled line reached the tui/input decision',
      await settled(() => seenSkillInputs.length === 4 && seenSkillInputs[3]?.text === '/i-h 我的参数'),
      JSON.stringify(seenSkillInputs),
    )
    check('AC-4: cancel delivers no followup', agent.followups.length === 2, `followups=${agent.followups.length}`)
    const neverDelivered = { id: 'verify-never-delivered', content: [{ type: 'text', text: '/i-h 我的参数' }], source: { kind: 'user' } }
    const cancelledStep = await firePreStep([neverDelivered])
    check(
      'AC-4: a cancelled submission leaves no skill-invocation injection',
      cancelledStep?.messages?.length === 1
        && cancelledStep.messages[0] === neverDelivered
        && !cancelledStep.messages.some(message => message.source?.kind === 'skill-invocation'),
    )

    // REQUIREMENT AC-3 · mid-turn delivery: while the agent is running the
    // user line is queued for the NEXT turn (fake agent: one more followup),
    // and the in-flight turn's batch must NOT receive the body — only the
    // batch that claims the queued line does. This is the R3-protection
    // regression for "never inject into the running turn".
    decisionRegistry.handlers.set('tui/input', new Map([['verify-skill-command', inputRecorder]]))
    agent.status = 'running'
    const runningOutcome = await descriptor.handler({ agent, rawInput: ' 运行中', signal: undefined })
    check('running fallback reports success', runningOutcome?.kind === 'success', JSON.stringify(runningOutcome))
    check('running fallback queues exactly one followup', await settled(() => agent.followups.length === 3))
    const queued = agent.followups[2]
    const inFlight = { id: 'verify-in-flight', content: [{ type: 'text', text: 'in-flight turn step' }], source: { kind: 'user' } }
    const inFlightStep = await firePreStep([inFlight])
    check(
      'AC-3(running): the in-flight batch receives no skill body',
      inFlightStep?.messages?.length === 1
        && inFlightStep.messages[0] === inFlight
        && !inFlightStep.messages.some(message => message.source?.kind === 'skill-invocation'),
    )
    const queuedStep = await firePreStep([queued])
    check(
      'AC-3(running): the body follows the queued line in its own batch',
      queuedStep?.messages?.length === 2
        && queuedStep.messages[0] === queued
        && queuedStep.messages.at(-1)?.source?.kind === 'skill-invocation'
        && queuedStep.messages.at(-1).content?.[0]?.text.includes('HELP BODY'),
    )
    agent.status = 'idle'

    // CodeRabbit (PR #849): a competing after-`next()` transform registered
    // AFTER the channel's listener unwinds BEFORE it, so the body must still be
    // the LAST message of the final batch; a later listener that rejects the
    // batch must stop the append entirely.
    const competingOutcome = await descriptor.handler({ agent, rawInput: ' 竞争', signal: undefined })
    check('waterfall: competing case reports success', competingOutcome?.kind === 'success', JSON.stringify(competingOutcome))
    check('waterfall: competing case queues one more followup', await settled(() => agent.followups.length === 4))
    const competingLine = agent.followups[3]
    const competitorListener = async (payload, next) => {
      const decision = await next()
      if (decision.kind === 'reject') return decision
      return {
        ...decision,
        messages: [...decision.messages, { id: 'verify-competing-context', role: 'user', content: [{ type: 'text', text: 'COMPETING-CONTEXT' }], source: { kind: 'plugin', plugin: 'verify-competitor' } }],
      }
    }
    preStepHandlers.push(competitorListener)
    const competingStep = await firePreStep([competingLine])
    check(
      'waterfall: a competing after-next transform cannot push the body off the end',
      competingStep?.messages?.length === 3
        && competingStep.messages[0] === competingLine
        && competingStep.messages[1]?.content?.[0]?.text === 'COMPETING-CONTEXT'
        && competingStep.messages.at(-1)?.source?.kind === 'skill-invocation'
        && competingStep.messages.at(-1).content?.[0]?.text.includes('HELP BODY'),
      JSON.stringify(competingStep?.messages?.map(message => message.source?.kind ?? message.content?.[0]?.text)),
    )
    const rejectingListener = async (payload, next) => {
      await next()
      return { kind: 'reject' }
    }
    preStepHandlers.push(rejectingListener)
    const rejectingOutcome = await descriptor.handler({ agent, rawInput: ' 拒绝', signal: undefined })
    check('waterfall: reject case reports success', rejectingOutcome?.kind === 'success', JSON.stringify(rejectingOutcome))
    check('waterfall: reject case queues one more followup', await settled(() => agent.followups.length === 5))
    const rejectedStep = await firePreStep([agent.followups[4]])
    check('waterfall: a rejected batch never receives the appended body', rejectedStep?.kind === 'reject', JSON.stringify(rejectedStep))
    preStepHandlers.pop()
    preStepHandlers.pop()

    // R3 guard: the fallback must never use the inbox inject/steer lane.
    check('R3: fallback never calls agent.inject', agent.injects.length === 0, `injects=${agent.injects.length}`)
    check('R3: fallback never calls agent.steer', agent.steers.length === 0, `steers=${agent.steers.length}`)

    if (originalInputHandlers === undefined) decisionRegistry.handlers.delete('tui/input')
    else decisionRegistry.handlers.set('tui/input', originalInputHandlers)
    decisionRegistry.grants = originalGrants
  }

  // A SKILL.md deleted between listing and Enter must report, not throw —
  // on the fallback path (the kernel path leaves unknown names as ordinary
  // prose, the boundary's own contract).
  const goneIndex = catalog.findIndex(skill => skill.name === 'i-h')
  const gone = catalog[goneIndex]
  catalog.splice(goneIndex, 1)
  const missing = await registered.get('i-h').handler({ agent, rawInput: '', signal: undefined })
  check('a vanished skill reports an error instead of throwing', missing?.kind === 'error', JSON.stringify(missing))
  catalog.splice(goneIndex, 0, gone)

  // ---- composer images: a skill gesture is a model route, so images ride it
  //
  // The definition declares `input.attachments`. That declaration is what
  // makes the composer ADMIT a pasted image for a skill command instead of
  // refusing it ("/name 不接受图片"), and what makes the registry hand the
  // admitted durable blocks to the handler. The handler must forward them
  // into the SAME user message — dropping them silently was issue #2174.
  {
    const entry = channel.commandList.find(command => command.name === 'i-h')
    check(
      'a skill command advertises composer-image admission',
      entry?.acceptsImages === true,
      `acceptsImages=${entry?.acceptsImages}`,
    )
    check(
      'the skill definition itself declares attachment admission',
      registered.get('i-h')?.input?.attachments === true,
      JSON.stringify(registered.get('i-h')?.input),
    )
    check(
      'the descriptor hint never renders as a palette tag',
      entry?.tag === undefined,
      `tag=${entry?.tag}`,
    )
    check(
      'a command that declares no attachments still refuses images',
      channel.commandList.find(command => command.name === 'plan')?.acceptsImages !== true,
    )

    const savedImages = []
    const attachmentStore = {
      imageLimits: {
        mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
        maxImageBytes: 5 * 1024 * 1024,
        maxImagesPerMessage: 20,
        maxMessageImageBytes: 20 * 1024 * 1024,
        maxImageDimension: 2000,
        maxImagePixels: 4_000_000,
      },
      async saveImage(input) { savedImages.push(input); throw new Error('must not re-store') },
    }
    const previousGet = ctx.get
    ctx.get = name => {
      if (name === 'commands') return commandService
      if (name === 'skills') return skillsService
      if (name === 'tools') return { get: toolName => (toolName === 'skill' ? {} : undefined) }
      if (name === 'attachments') return attachmentStore
      return undefined
    }
    const imageRef = { attachmentId: 'img-verify-1', mediaType: 'image/png', bytes: 68, width: 2, height: 2 }
    agent.followups.length = 0
    const imageOutcome = await registered.get('i-h').handler({
      agent,
      rawInput: ' 看这张图 [Image #1]',
      attachments: [{ type: 'image', attachment: imageRef }],
      signal: undefined,
    })
    check('an image-bearing gesture reports success', imageOutcome?.kind === 'success', JSON.stringify(imageOutcome))
    check('an image-bearing gesture delivers exactly one message', await settled(() => agent.followups.length === 1))
    const imageMessage = agent.followups[0]
    check(
      'the image rides the same user message as an image block',
      (imageMessage?.content ?? []).filter(block => block?.type === 'image').length === 1
        && (imageMessage?.content ?? []).find(block => block?.type === 'image')?.attachment?.attachmentId === 'img-verify-1',
      JSON.stringify((imageMessage?.content ?? []).map(block => block?.type)),
    )
    check(
      'the placeholder stays in the text and resolves to that image',
      imageMessage?.content?.[0]?.text === '/i-h 看这张图 [Image #1]',
      imageMessage?.content?.[0]?.text,
    )
    check('the delivery path does not store the adopted image again', savedImages.length === 0, `saveImage=${savedImages.length}`)

    // The fallback path (no `skill` tool) takes the same delivery pipeline and
    // must carry the admitted image too; the earlier tests only covered the
    // kernel boundary.
    ctx.get = name => {
      if (name === 'commands') return commandService
      if (name === 'skills') return skillsService
      if (name === 'attachments') return attachmentStore
      return undefined
    }
    agent.followups.length = 0
    const fallbackImageOutcome = await registered.get('i-h').handler({
      agent,
      rawInput: ' 看这张图 [Image #1]',
      attachments: [{ type: 'image', attachment: imageRef }],
      signal: undefined,
    })
    check('fallback image gesture reports success', fallbackImageOutcome?.kind === 'success', JSON.stringify(fallbackImageOutcome))
    check('fallback image gesture delivers exactly one message', await settled(() => agent.followups.length === 1))
    check(
      'fallback image rides the same user message',
      (agent.followups[0]?.content ?? []).filter(block => block?.type === 'image').length === 1,
      JSON.stringify((agent.followups[0]?.content ?? []).map(block => block?.type)),
    )

    // A registry caller may cancel while an asynchronous skill lookup is
    // already running. The lookup need not observe the cancellation itself.
    const controller = new AbortController()
    const cancelled = registered.get('i-h').handler({
      agent, rawInput: ' cancelled [Image #1]',
      attachments: [{ type: 'image', attachment: imageRef }], signal: controller.signal,
    })
    controller.abort()
    check('a cancelled skill lookup cannot deliver its image',
      (await cancelled)?.kind === 'error' && agent.followups.length === 1)

    // An attachment the line cannot place (no placeholder, or a file block)
    // must report an error so the composer keeps the draft; it must not look
    // successful while the bytes are dropped.
    ctx.get = name => {
      if (name === 'commands') return commandService
      if (name === 'skills') return skillsService
      if (name === 'tools') return { get: toolName => (toolName === 'skill' ? {} : undefined) }
      if (name === 'attachments') return attachmentStore
      return undefined
    }
    agent.followups.length = 0
    const unboundOutcome = await registered.get('i-h').handler({
      agent,
      rawInput: ' 没有占位符',
      attachments: [{ type: 'image', attachment: imageRef }],
      signal: undefined,
    })
    check('an image with no placeholder is refused', unboundOutcome?.kind === 'error', JSON.stringify(unboundOutcome))
    check('a refused unbound image delivers nothing', agent.followups.length === 0)
    const fileOutcome = await registered.get('i-h').handler({
      agent,
      rawInput: ' 看文件',
      attachments: [{ type: 'file', attachment: { attachmentId: 'file-verify-1' } }],
      signal: undefined,
    })
    check('a file attachment is refused instead of silently dropped', fileOutcome?.kind === 'error', JSON.stringify(fileOutcome))
    ctx.get = previousGet
  }

  // releaseContributions hands the names back: the registry scopes a
  // registration to the HOST context, so without this a recompose would find
  // the names taken and the re-mounted channel would stop managing them.
  channel.releaseContributions()
  check('releaseContributions disposes the skill commands', !registered.has('i-h'))
  check('releaseContributions leaves other owners alone', registered.has('plan'))
}

// ---- real registry round-trip: admission, token binding and the direct
// `commands.execute` contract, on a real CommandRuntime rather than the
// per-handler fake above. This is the path a mixed profile or a programmatic
// caller actually takes.
{
  const ctx = new Context()
  const saves = []
  const encoded = { type: 'image', mediaType: 'image/png', data: TINY_PNG.toString('base64') }
  const store = {
    imageLimits: {
      mediaTypes: ['image/png'],
      maxImageBytes: 1_000_000,
      maxImagesPerMessage: 20,
      maxMessageImageBytes: 20_000_000,
      maxImageDimension: 8192,
      maxImagePixels: 64_000_000,
    },
    async saveImage(input) {
      saves.push(input)
      return {
        attachmentId: `img-real-${saves.length}`,
        mediaType: 'image/png',
        bytes: input.data.byteLength,
        width: 1,
        height: 1,
      }
    },
    async saveImages(images) {
      const out = []
      for (const image of images) out.push(await this.saveImage({ data: Buffer.from(image.data, 'base64') }))
      return out
    },
    async readImage() { return { data: TINY_PNG } },
  }
  ctx.provide('attachments', store)
  const liveSkill = catalog.find(skill => skill.name === 'i-h')
  ctx.provide('skills', {
    snapshot: async () => ({ skills: [liveSkill], complete: true }),
    get: async name => (name === 'i-h' ? liveSkill : undefined),
  })
  ctx.provide('tools', { get: name => (name === 'skill' ? {} : undefined) })
  ctx.plugin(SessionStore)
  ctx.plugin(CommandRuntime)
  await settled(() => ctx.get('commands') !== undefined && ctx.get('sessions') !== undefined)
  const sessions = ctx.get('sessions')
  const session = createSession(SessionId('real-a'))
  const leave = sessions.enter(session)
  sessions.announce(session)
  const commands = ctx.get('commands')
  const realAgent = {
    id: 'real-a',
    status: 'idle',
    options: {},
    ctx: { on: () => () => {} },
    session,
    followups: [],
    followup(message) { this.followups.push(message) },
    steer() {},
    inbox: { remove: () => true },
    cancel() {},
    whenIdle: () => Promise.resolve(),
  }
  const agentB = { ...realAgent, id: 'real-b', session: createSession(SessionId('real-b')) }
  ctx.provide('agents', { get: id => [realAgent, agentB].find(agent => agent.id === id) })
  const backend = createDshSession(ctx, { agent: realAgent, handle: undefined })
  const realChannel = createChannel(ctx, backend, {
    model: 'deepseek-chat',
    cwd: '/tmp',
    provider: 'deepseek',
    activity: false,
  })
  const notices = []
  const notify = realChannel.notify
  realChannel.notify = (text, options) => {
    notices.push(text)
    return notify.call(realChannel, text, options)
  }
  check(
    'real registry: skill command registers through the real runtime',
    await settled(() => realChannel.commandList.some(command => command.name === 'i-h' && command.skill === true)),
  )

  const staged = await realChannel.stageComposerImage(
    { data: TINY_PNG, mediaType: 'image/png' },
    realChannel.stagedImageGeneration(),
  )
  realAgent.followups.length = 0
  const mixed = await realChannel.runExternalCommandOutcome('i-h', ' 看 [Image #99] [Image #1]', [
    { token: '[Image #1]', stageId: staged.stageId },
  ])
  check('real registry: mixed placeholder gesture succeeds', mixed?.kind === 'success', JSON.stringify(mixed))
  check('real registry: mixed gesture delivers exactly one message', await settled(() => realAgent.followups.length === 1))
  const mixedBlocks = realAgent.followups[0]?.content ?? []
  check(
    'real registry: the valid placeholder keeps its image',
    mixedBlocks.filter(block => block?.type === 'image').length === 1,
    JSON.stringify(mixedBlocks.map(block => block?.type)),
  )
  check(
    'real registry: the valid token is never reported stale',
    !notices.some(text => text.includes('[Image #1]')),
    notices.join(' | '),
  )
  check(
    'real registry: the stale token is reported once',
    notices.filter(text => text.includes('[Image #99]')).length === 1,
    notices.join(' | '),
  )
  const pending = realChannel.pending.find(row => row.text.includes('[Image #99]'))
  check(
    'real registry: the pending row binds the valid placeholder',
    pending?.images?.[0]?.token === '[Image #1]',
    JSON.stringify(pending?.images),
  )
  const deliveredImage = mixedBlocks.find(block => block?.type === 'image')
  check(
    'real registry: delivery adopts the admitted image without a third store',
    deliveredImage?.attachment?.attachmentId === 'img-real-2' && saves.length === 2,
    `id=${deliveredImage?.attachment?.attachmentId} saveImage=${saves.length}`,
  )

  // Two identical lines can have different live placeholders. Finish the
  // second admission first, while the first is still inside execute().
  const line = ' [Image #41] [Image #42]'
  const other = await realChannel.stageComposerImage(
    { data: TINY_PNG, mediaType: 'image/png' }, realChannel.stagedImageGeneration(),
  )
  const saveImages = store.saveImages.bind(store)
  let second
  const beforePair = saves.length
  store.saveImages = async images => {
    store.saveImages = saveImages
    second = await realChannel.runExternalCommandOutcome('i-h', line, [{ token: '[Image #41]', stageId: other.stageId }])
    return saveImages(images)
  }
  const first = await realChannel.runExternalCommandOutcome('i-h', line, [{ token: '[Image #42]', stageId: staged.stageId }])
  const rows = () => realChannel.pending.filter(row => row.text === '/i-h' + line)
  check('real registry: overlapping identical lines keep their own admitted tokens',
    first?.kind === 'success' && second?.kind === 'success' && await settled(() => rows().length === 2)
      && rows().map(row => row.images?.[0]?.token).join() === '[Image #41],[Image #42]'
      && realAgent.followups.slice(-2).every((message, i) =>
        message.content[1]?.attachment?.attachmentId === `img-real-${beforePair + i + 1}`),
    JSON.stringify(rows().map(row => row.images)))

  store.saveImages = async images => {
    realChannel.discardStagedImage(other.stageId)
    return saveImages(images)
  }
  const revoked = await realChannel.runExternalCommandOutcome('i-h', line, [{ token: '[Image #41]', stageId: other.stageId }])
  store.saveImages = saveImages
  check('real registry: revocation during admission must not resend the image or consume the draft',
    revoked?.kind === 'error' && !revoked.consumeDraft && rows().length === 2, JSON.stringify(revoked))

  // Legacy `stageImage()` keeps its own token binding; the adopted registry
  // block must not be delivered a second time for the same visible token.
  const legacyToken = await realChannel.stageImage({ data: TINY_PNG, mediaType: 'image/png' })
  const legacyId = `img-real-${saves.length}`
  realAgent.followups.length = 0
  notices.length = 0
  const legacy = await realChannel.runExternalCommandOutcome('i-h', ` [Image #99] ${legacyToken}`)
  check('real registry: legacy stageImage gesture succeeds', legacy?.kind === 'success', JSON.stringify(legacy))
  check('real registry: legacy gesture delivers exactly one message', await settled(() => realAgent.followups.length === 1))
  check(
    'real registry: legacy token receives the image once',
    (realAgent.followups[0]?.content ?? []).filter(block => block?.type === 'image').length === 1,
    JSON.stringify((realAgent.followups[0]?.content ?? []).map(block => block?.type)),
  )

  // Direct `commands.execute` has no composer note. Without a placeholder the
  // handler cannot place the image and must refuse, not return success.
  realAgent.followups.length = 0
  const direct = await commands.execute(realAgent, '/i-h describe this image', [encoded], new AbortController().signal)
  check('real registry: direct call without a placeholder is refused', direct?.result?.kind === 'error', JSON.stringify(direct?.result))
  check('real registry: the refused direct call delivers nothing', realAgent.followups.length === 0)

  const directWithToken = await commands.execute(realAgent, `/i-h describe [Image #90] ${legacyToken}`, [encoded], new AbortController().signal)
  check('real registry: direct call with a placeholder succeeds', directWithToken?.result?.kind === 'success', JSON.stringify(directWithToken?.result))
  check('real registry: direct call sends only the admitted image, not another draft’s legacy image',
    await settled(() => realAgent.followups.length === 1)
      && realAgent.followups[0].content.filter(block => block.type === 'image').length === 1
      && realAgent.followups[0].content[1]?.attachment?.attachmentId === `img-real-${saves.length}`,
    JSON.stringify(realAgent.followups[0]?.content))

  const submit = backend.submit
  for (const resend of ['deliverDocked', 'interruptAndDeliver']) {
    const line = `/i-h ${resend} [Image #90] ${legacyToken}`
    const sent = []
    backend.submit = async ({ blocks }) => {
      sent.push(blocks.filter(block => block.type === 'image').map(block => block.attachment.attachmentId))
      return sent.length === 1 ? { accepted: false, dropped: true } : { accepted: true }
    }
    await commands.execute(realAgent, line, [encoded], new AbortController().signal)
    check(`real registry: ${resend} starts with a held skill`,
      await settled(() => realChannel.pending.some(row => row.text === line && row.docked)))
    if (resend === 'deliverDocked') realChannel.deliverDocked()
    else realChannel.interruptAndDeliver([`next ${legacyToken}`])
    check(`real registry: ${resend} cannot add a legacy image to a held skill`,
      await settled(() => sent.length >= 2) && sent[0].length === 1 && sent[1].length === 1 && sent[1][0] === sent[0][0],
      JSON.stringify(sent))
    if (resend === 'deliverDocked') realChannel.steer(`next ${legacyToken}`)
    check(`${resend}: fresh input still resolves its own legacy token`,
      await settled(() => sent.length === 3) && sent[2].length === 1 && sent[2][0] !== sent[0][0], JSON.stringify(sent))
  }
  backend.submit = submit
  realChannel.holdInputs(['swap target'])
  const swapped = realChannel.swapDockedForDraft(realChannel.pending.at(-1).id, { text: `draft ${legacyToken}` })
  realChannel.deliverDocked()
  check('a fresh draft parked by swap keeps its own legacy image', swapped
    && await settled(() => realAgent.followups.at(-1)?.content[0]?.text === `draft ${legacyToken}`)
    && realAgent.followups.at(-1)?.content[1]?.attachment?.attachmentId === legacyId)

  // Refusing the whole batch must not stage a prefix and evict a live image.
  const composer = createComposerImages(ctx, createChannelOwner(), { generation: () => 0 })
  const excess = composer.bindAdmittedImages('[Image #1] [Image #1]',
    [deliveredImage.attachment, deliveredImage.attachment], new AbortController().signal)
  check('too many images for distinct tokens is an atomic refusal',
    excess === undefined && composer.snapshot().size === 0)

  // A failed submit must release only its own preview, even at the FIFO cap.
  const full = []
  const paste = () => realChannel.stageComposerImage(
    { data: TINY_PNG, mediaType: 'image/png' }, realChannel.stagedImageGeneration(),
  )
  const delayed = Promise.withResolvers()
  backend.submit = () => delayed.promise
  const delayedLine = '/i-h delayed [Image #1]'
  await commands.execute(realAgent, delayedLine, [encoded], new AbortController().signal)
  await settled(() => realChannel.pending.some(row => row.text === delayedLine))
  const early = realChannel.pending.find(row => row.text === delayedLine)?.images[0]
  for (let i = 0; i < 128; i++) full.push(await paste())
  delayed.resolve({ accepted: false, dropped: true })
  check('a late hold keeps admission order behind all 128 newer drafts',
    await settled(() => realChannel.pending.some(row => row.text === delayedLine && row.docked))
      && !!early && !realChannel.hasStagedImage(early.stageId) && full.every(image => realChannel.hasStagedImage(image.stageId)))
  for (const failure of ['refuse', 'throw']) {
    const result = Promise.withResolvers()
    const line = `/i-h ${failure} [Image #1]`
    backend.submit = () => result.promise
    await commands.execute(realAgent, line, [encoded], new AbortController().signal)
    const preview = () => realChannel.pending.find(row => row.text === line)?.images[0]
    await settled(() => !!preview())
    const ref = preview()
    check(`${failure}: the preview is live without evicting a draft`,
      !!ref && realChannel.hasStagedImage(ref.stageId) && full.every(image => realChannel.hasStagedImage(image.stageId)))
    if (failure === 'throw') {
      const oldest = full.shift()
      full.push(await paste())
      check('a paste during submit evicts only the oldest draft', !realChannel.hasStagedImage(oldest.stageId))
      result.reject(new Error('test submit failed'))
    } else result.resolve({ accepted: false })
    check(`${failure}: the preview alone is revoked`,
      await settled(() => !preview()) && !!ref && !realChannel.hasStagedImage(ref.stageId)
        && full.every(image => realChannel.hasStagedImage(image.stageId)))
  }
  backend.submit = submit
  const retained = await paste()
  check('the next paste still evicts just the oldest draft', !realChannel.hasStagedImage(full[0].stageId)
    && full.slice(1).every(image => realChannel.hasStagedImage(image.stageId)))

  // A held row keeps its image through A → B → A, but the parked invocation
  // belongs to the old binding and must not take the new draft's context.
  const held = [{ token: '[Image #1]', stageId: retained.stageId }]
  realChannel.holdInputs([{ text: 'held [Image #1]', images: held }])
  store.saveImages = async images => {
    const away = await realChannel.resumeTo(agentB.id)
    const back = await realChannel.resumeTo(realAgent.id)
    check('real registry: reattach the same agent with a live held image',
      away.ok && back.ok && realChannel.hasStagedImage(retained.stageId))
    realChannel.attachContext({ source: 'panel', sourceId: 'new', title: 'New', content: 'new context' })
    return saveImages(images)
  }
  realAgent.followups.length = 0
  const stale = await realChannel.runExternalCommandOutcome('i-h', ' [Image #1]', held)
  check('real registry: a prior binding cannot send the held image or take new context',
    stale?.kind === 'error' && !stale.consumeDraft && realAgent.followups.length === 0
      && realChannel.attachedContexts.length === 1,
    JSON.stringify({ stale, sent: realAgent.followups.length, contexts: realChannel.attachedContexts.length }))

  const directStale = await commands.execute(realAgent, '/i-h [Image #1]', [encoded], new AbortController().signal)
  check('real registry: direct admission cannot take a new binding’s context',
    directStale?.result.kind === 'error' && realAgent.followups.length === 0 && realChannel.attachedContexts.length === 1,
    JSON.stringify({ result: directStale?.result, contexts: realChannel.attachedContexts.length }))
  store.saveImages = saveImages
  const registry = decisionRegistryOf(ctx)
  const originalGrants = registry.grants
  const originalInputHandlers = registry.handlers.get('tui/input')
  const installInputs = (...listeners) => {
    registry.handlers.set('tui/input', new Map(listeners.map((listener, index) => {
      const id = `verify-skill-input-${index}`
      return [id, { event: 'tui/input', scope: 'tui/input', componentId: id, activationId: id,
        order: id, identity: {}, ownerContext: ctx, listener }]
    })))
  }
  registry.grants = { ...originalGrants, allows: () => true }
  try {
    // An asynchronous fallback lookup must not deliver into a new binding of A.
    const tools = ctx.get('tools')
    const skills = ctx.get('skills')
    const originalToolsGet = tools.get
    const originalSkillGet = skills.get
    const lookup = Promise.withResolvers()
    const seen = []
    installInputs(({ text }) => { seen.push(text) })
    tools.get = name => name === 'skill' ? undefined : originalToolsGet(name)
    let reading = false
    skills.get = () => { reading = true; return lookup.promise }
    try {
      const pending = commands.execute(realAgent, '/i-h stale', [], new AbortController().signal)
      check('fallback lookup has started before switching', await settled(() => reading))
      const away = await realChannel.resumeTo(agentB.id)
      const back = await realChannel.resumeTo(realAgent.id)
      lookup.resolve(liveSkill)
      const outcome = await pending
      check('real registry: a fallback lookup cannot cross A→B→A',
        away.ok && back.ok && outcome?.result.kind === 'error' && seen.length === 0)
    } finally {
      lookup.resolve(liveSkill)
      tools.get = originalToolsGet
      skills.get = originalSkillGet
    }

    // The first listener can finish after cancellation. The second must only
    // see the successor, even once the original listener has returned.
    const decision = Promise.withResolvers()
    const controller = new AbortController()
    let deciding = false
    installInputs(({ text }) => {
      if (!text.startsWith('/i-h cancel')) return
      deciding = true
      return decision.promise
    }, ({ text }) => { seen.push(text) })
    realAgent.followups.length = 0
    // Even with a full composer store, an intercepted submission must not
    // evict the oldest live draft just to create a temporary preview.
    const drafts = []
    for (let i = 0; i < 128; i++) {
      drafts.push(await realChannel.stageComposerImage(
        { data: TINY_PNG, mediaType: 'image/png' }, realChannel.stagedImageGeneration(),
      ))
    }
    const queued = await commands.execute(realAgent, '/i-h cancel [Image #1]', [encoded], controller.signal)
    check('first listener is pending before abort', await settled(() => deciding))
    controller.abort()
    realChannel.submit('after-cancel')
    const released = await settled(() => realAgent.followups.length === 1, { timeoutMs: 300 })
    decision.resolve()
    await new Promise(resolve => setImmediate(resolve))
    check('real registry: abort releases the queue and stops later listeners',
      queued?.result.kind === 'success' && released && seen.join() === 'after-cancel'
        && realAgent.followups.map(message => message.content[0].text).join() === 'after-cancel',
      JSON.stringify({ released, seen }))

    check('aborted admission leaves live drafts and no abort listeners',
      drafts.every(draft => realChannel.hasStagedImage(draft.stageId)) && getEventListeners(controller.signal, 'abort').length === 0,
      JSON.stringify({ live: drafts.filter(draft => realChannel.hasStagedImage(draft.stageId)).length,
        listeners: getEventListeners(controller.signal, 'abort').length }))

    for (const action of ['cancel', 'handled']) {
      const panel = { source: 'panel', sourceId: 'tab', title: 'Tab' }
      const first = Promise.withResolvers()
      installInputs(({ text }) => text.startsWith('/i-h first') ? first.promise : undefined)
      realAgent.followups.length = 0
      realChannel.attachContext({ ...panel, content: 'OLD' })
      const signal = new AbortController().signal
      await commands.execute(realAgent, '/i-h first [Image #1]', [encoded], signal)
      realChannel.attachContext({ ...panel, content: 'NEW' })
      realChannel.submit('second')
      first.resolve({ [action]: true })
      await settled(() => realAgent.followups.length === 1)
      realChannel.submit('third')
      check(`skill ${action} leaves live drafts intact and does not restore an older panel`,
        await settled(() => realAgent.followups.length === 2)
          && realAgent.followups[0].content[1]?.text?.includes('NEW')
          && realAgent.followups[1].content.length === 1
          && realChannel.hasStagedImage(drafts[0].stageId) && getEventListeners(signal, 'abort').length === 0,
        JSON.stringify(realAgent.followups.map(message => message.content)))
    }
  } finally {
    if (originalInputHandlers === undefined) registry.handlers.delete('tui/input')
    else registry.handlers.set('tui/input', originalInputHandlers)
    registry.grants = originalGrants
    realChannel.releaseContributions()
    leave()
  }
}

// ---- /skills: an isolated channel must discard a snapshot from its old agent
{
  const staleAgentA = {
    id: 'stale-a',
    status: 'idle',
    session: { id: 'stale-s1', seq: 0, events: [], header: { cwd: '/tmp' } },
    ctx: { on: () => () => {} },
    followups: [],
    followup(message) { this.followups.push(message) },
  }
  const staleAgentB = {
    id: 'stale-b',
    status: 'idle',
    session: { id: 'stale-s2', seq: 0, events: [], header: { cwd: '/tmp' } },
    ctx: { on: () => () => {} },
    followups: [],
    followup(message) { this.followups.push(message) },
  }
  let holdNextAgentASnapshot = false
  let pendingSnapshotResolve = () => {}
  let pendingSnapshotStarted = false
  let lastSnapshotScope
  const skillService = {
    list: async () => [],
    snapshot(options) {
      lastSnapshotScope = options?.scope
      if (options?.scope === staleAgentA && holdNextAgentASnapshot) {
        holdNextAgentASnapshot = false
        pendingSnapshotStarted = true
        return new Promise(resolve => { pendingSnapshotResolve = resolve })
      }
      return Promise.resolve({
        skills: options?.scope === staleAgentA
          ? [{ name: 'stable', description: 'Stable skill', invocation: { modelInvocable: true, userInvocable: true } }]
          : [{ name: 'fresh', description: 'Fresh skill', invocation: { modelInvocable: true, userInvocable: true } }],
        complete: true,
      })
    },
    get: async () => undefined,
  }
  const staleCtx = {
    on: () => () => {},
    get(name) {
      if (name === 'agents') {
        return {
          create: async () => ({ agent: staleAgentB }),
        }
      }
      if (name === 'skills') return skillService
      return undefined
    },
    logger: { warn() {} },
  }
  const staleChannel = createChannel(staleCtx, staleAgentA, {
    model: 'deepseek-chat',
    cwd: '/tmp',
    provider: 'deepseek',
    activity: false,
  })

  holdNextAgentASnapshot = true
  const pendingList = staleChannel.listSkills()
  check(
    'pending /skills read starts from the independent agent A',
    pendingSnapshotStarted && lastSnapshotScope === staleAgentA,
  )
  const switched = await staleChannel.newSession()
  check('newSession switches the independent channel to agent B', switched === true)
  pendingSnapshotResolve({
    skills: [{ name: 'stale', description: 'Stale skill', invocation: { modelInvocable: true, userInvocable: true } }],
    complete: true,
  })
  const staleSkills = await pendingList
  check(
    'stale /skills snapshot is hidden after an agent swap',
    staleSkills === undefined,
  )
  const freshSkills = await staleChannel.listSkills()
  check(
    'current agent B returns a fresh /skills snapshot',
    freshSkills?.some(skill => skill.name === 'fresh') === true,
  )
}

console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
