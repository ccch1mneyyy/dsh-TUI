/** Real tool/scope/AgentLoop regression for preset and team visibility.
 * No model transport or network; temporary HOME is installed before source imports.
 * Run: node --import tsx/esm scripts/verify-tool-scope.ts
 */
import './lib/fake-home.mjs'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { AGENT_LOOP_CONFIG, NativeTools, sessionLayer } from './lib/dsh-runtime.mjs'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService, { type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { createToolScope, toolOffered, type ScopedAgentLike } from '../src/dsh-adapter/tool-scope.js'
import { createReportActions } from '../src/dsh-adapter/channel/reports.js'
import { createSkillCatalog } from '../src/dsh-adapter/channel/skill-catalog.js'
import { createChannelOwner } from '../src/dsh-adapter/channel/owner.js'
import { t } from '../src/i18n.js'
import * as presets from '../src/dsh-adapter/presets.js'
import * as teams from '../src/dsh-adapter/team-mode.js'

const definition = (name: string): ToolDefinition => ({
  name, description: name, parameters: { type: 'object', properties: {} },
  output: { schema: { type: 'object', properties: {} }, render: () => [] },
  async execute() { return {} },
})
type ToolSource = { get(name: string, scope?: object): ToolDefinition | undefined; getAll(scope?: object): readonly ToolDefinition[] }
/**
 * Shaped like 0.3.0 `dsh-tool-registry-ptc`'s PtcToolRegistry: `get`/`getAll`
 * offer only the `run_code` entry; its registrations and inclusions (the
 * source `ctx.tools.setRoot()` hands it) are program bindings.
 */
const ptcRegistry = () => {
  const entry = definition('run_code')
  const own: ToolDefinition[] = []
  const sources: ToolSource[] = []
  const remove = <T>(list: T[], item: T) => () => { if (list.includes(item)) list.splice(list.indexOf(item), 1) }
  return {
    register(tool: ToolDefinition) { own.push(tool); return remove(own, tool) },
    include(source: ToolSource) { sources.push(source); return remove(sources, source) },
    get: (name: string) => name === entry.name ? entry : undefined,
    getAll: () => [entry],
    bindings: (scope?: object): readonly ToolDefinition[] => [...own, ...sources.flatMap(source => source.getAll(scope))],
  }
}
const canSetRoot = (root: Context): boolean => typeof (root.tools as unknown as { setRoot?: unknown }).setRoot === 'function'

type SkillHandler = (input: { agent: unknown; rawInput: string }) => Promise<{ kind: string }>
/** Run one `/skill-x now` gesture through the channel's skill command for `agent`. */
async function skillGesture(root: Context, agent: object) {
  const skill = { name: 'skill-x', description: 'skill', provider: 'fixture', invocation: { userInvocable: true }, content: 'BODY' }
  let reads = 0
  const delivered: Array<{ text: string; attach?: { source?: unknown } }> = []
  const handlers: SkillHandler[] = []
  const owner = createChannelOwner()
  const ctx = {
    on: () => () => undefined,
    get: (name: string) => name === 'skills'
      ? { snapshot: async () => ({ skills: [skill], complete: true }), get: async () => { reads++; return skill } }
      : (root as unknown as { get(name: string): unknown }).get(name),
    logger: { warn() {} },
  }
  createSkillCatalog(ctx as never, {
    owner, agent: () => agent as never, cwd: () => '/tmp', working: () => false,
    setCommands: () => undefined, commandDescriptions: () => undefined,
    commandService: { list: () => [], find: () => undefined, register: (entry: { handler: SkillHandler }) => { handlers.push(entry.handler); return () => undefined } } as never,
    deliverUserText: (text, _placement, attach) => { delivered.push({ text, attach: attach as { source?: unknown } | undefined }) },
    bindAdmittedImages: (_text, attachments) => ({ images: [], unbound: attachments }),
  }).start()
  await new Promise(resolve => setTimeout(resolve, 0))
  try {
    assert.equal(handlers.length, 1, 'the catalog registers the skill command')
    assert.equal((await handlers[0]!({ agent, rawInput: ' now' })).kind, 'success')
    return { reads, delivered }
  } finally {
    owner.dispose()
  }
}
// 0.2.2 lists a scope's definitions; 0.2.3+ the entries of the root it selects.
const names = (root: Context, scope?: object): string[] => {
  const tools = root.tools as unknown as { definitions?(scope?: object): readonly ToolDefinition[]; getAll(scope?: object): readonly ToolDefinition[] }
  return (tools.definitions?.(scope) ?? tools.getAll(scope)).map(tool => tool.name).sort()
}
const owner = () => {
  const releases: Array<() => void> = []
  return {
    own(dispose: () => void) { releases.push(dispose) },
    dispose() { for (const release of releases.splice(0).reverse()) release() },
  }
}
async function toolsRoot(nativeRoot = true): Promise<Context> {
  const root = new Context()
  // 0.2.3+ SystemPrompt waits on sessionProjections, which waits on sessionData.
  for (const plugin of [...sessionLayer(), SessionProjectionRegistry, SystemPrompt, ToolsService, ...nativeRoot ? [NativeTools] : []]) await root.plugin(plugin)
  return root
}
let failures = 0
async function check(label: string, run: () => Promise<void> | void): Promise<void> {
  try { await run(); console.log(`PASS ${label}`) }
  catch (error) { failures++; console.error(`FAIL ${label}`, error) }
}

await check('synchronous restriction notifications converge and preset switches remove the exact mask', async () => {
  const root = await toolsRoot()
  const lifetime = owner()
  let scoped: Scope | undefined
  let stopGuard: (() => void) | undefined
  try {
    root.tools.register(definition('ask_user_question'))
    const agent = { session: { header: { agentPreset: 'minimal' }, events: [] as Array<{ type: string; data: { agentPreset: string } }> } } as ScopedAgentLike & {
      session: { header: { agentPreset: string }; events: Array<{ type: string; data: { agentPreset: string } }> }
    }
    scoped = createScope(root, agent)
    Object.assign(agent, { ctx: scoped.ctx })
    let changes = 0
    const warnings: unknown[] = []
    // Bound the broken implementation independently: fail deterministically,
    // without exhausting the process stack or depending on a timing window.
    stopGuard = root.on('tools/change', () => {
      changes++
      if (changes > 24) throw new Error('restriction change avalanche')
    })
    const host = { on: root.on.bind(root), get: root.get.bind(root), logger: { warn: (...args: unknown[]) => warnings.push(args) } } as unknown as Context
    const scope = createToolScope(host, lifetime.own, () => agent)
    scope.apply(agent)
    assert.equal(warnings.length, 0, 'a valid restriction never fails or recursively retries')
    assert.ok(changes <= 2, `one installation emitted ${changes} changes`)
    assert.deepEqual(names(root, agent), [])
    for (let repeat = 0; repeat < 5; repeat++) scope.apply(agent)
    assert.ok(changes <= 2, 'unchanged apply does not reinstall the mask')
    agent.session.events.push({ type: 'agent-preset/selected', data: { agentPreset: 'standard' } })
    scope.apply(agent)
    assert.deepEqual(names(root, agent), ['ask_user_question'], 'leaving Minimal restores the tool')
    agent.session.events.push({ type: 'agent-preset/selected', data: { agentPreset: 'minimal' } })
    scope.apply(agent)
    lifetime.dispose()
    assert.deepEqual(names(root, agent), ['ask_user_question'], 'channel release lifts its mask from a borrowed live agent')
  } finally {
    stopGuard?.()
    lifetime.dispose()
    await scoped?.dispose()
    await root.fiber.dispose()
  }
})

await check('team discovery uses the agent view and inherited masks remain stable across refresh', async () => {
  const root = await toolsRoot()
  const lifetime = owner()
  const preset = {}
  const presetScope = createScope(root, preset)
  const agent = { session: { header: { agentPreset: 'standard' }, events: [] } } as unknown as ScopedAgentLike
  const scoped = createScope(root, agent, { parent: preset })
  Object.assign(agent, { ctx: scoped.ctx })
  try {
    presetScope.ctx.get('tools').register(definition('subagent'))
    presetScope.ctx.get('tools').register(definition('subagent_fork'))
    const removeTeam = scoped.ctx.get('tools').register(definition('spawn_teammate'))
    assert.deepEqual(names(root), [], 'the production registration shape is entirely scoped')
    const scope = createToolScope(root, lifetime.own, () => agent)
    scope.apply(agent)
    assert.deepEqual(names(root, agent), ['spawn_teammate'])
    root.tools.register(definition('unrelated'))
    assert.deepEqual(names(root, agent), ['spawn_teammate', 'unrelated'], 'refresh does not forget already-hidden inherited names')
    removeTeam()
    assert.deepEqual(names(root, agent), ['subagent', 'subagent_fork', 'unrelated'], 'team removal restores the preset spawners')
  } finally {
    lifetime.dispose()
    await scoped.dispose()
    await presetScope.dispose()
    await root.fiber.dispose()
  }
})

await check('real created, child, background and parked agents receive restrictions before work', async () => {
  const root = new Context()
  const lifetime = owner()
  try {
    for (const plugin of [LlmRuntime, ...sessionLayer(), SessionProjectionRegistry, SystemPrompt, ToolsService, NativeTools, AgentRegistry]) await root.plugin(plugin)
    await root.plugin(AgentLoop, AGENT_LOOP_CONFIG)
    root.tools.register(definition('create_worktree'))
    let current: ScopedAgentLike | undefined
    createToolScope(root, lifetime.own, () => current)
    const published = new Map<string, string[]>()
    root.on('agent/created', ({ agent }) => { published.set(String(agent.id), names(root, agent)) })
    const create = (id: string, preset: string, parentAgent?: import('@deepseek-ai/dsh-agent').Agent) => root.agents.create({
      sessionId: SessionId(id), meta: { agentPreset: preset },
      agentOptions: { provider: 'fixture', model: 'fixture' },
      ...(parentAgent === undefined ? {} : { parentAgent }),
    })
    const parent = await create('scope-parent', 'liangshen')
    current = parent.agent
    const child = await create('scope-child', 'liangshen', parent.agent)
    const background = await create('scope-background', 'minimal')
    const standard = await create('scope-standard', 'standard')
    current = standard.agent
    for (const id of ['scope-parent', 'scope-child', 'scope-background']) assert.deepEqual(published.get(id), [], `${id} is restricted during publication, before work is released`)
    assert.deepEqual(names(root, parent.agent), [], 'initial publication is restricted without a foreground bind')
    assert.deepEqual(names(root, child.agent), [], 'runtime child ownership does not imply scope inheritance')
    assert.deepEqual(names(root, background.agent), [], 'background dispatch needs no bind to be restricted')
    root.tools.register(definition('ask_user_question'))
    assert.deepEqual(names(root, background.agent), [], 'a late tool remains hidden while Minimal is parked')
    assert.deepEqual(names(root, standard.agent), ['ask_user_question', 'create_worktree'], 'an unrelated preset stays unchanged')
    background.agent.session.append('agent-preset/selected', { agentPreset: 'standard' })
    assert.deepEqual(names(root, background.agent), ['ask_user_question', 'create_worktree'], 'recorded recomposition refreshes a parked agent')
    await child.dispose()
    root.tools.register(definition('another_tool'))
    lifetime.dispose()
    assert.deepEqual(names(root, parent.agent), ['another_tool', 'ask_user_question', 'create_worktree'], 'owner cleanup lifts all live masks')
  } finally {
    lifetime.dispose()
    await root.fiber.dispose()
  }
})

await check('a program root offers exactly what its programs bind; a native root only what it lists', async () => {
  const root = await toolsRoot()
  // The standard PTC preset loads `dsh-tool-skill`; a custom one keeps only the catalog.
  const standard = {}
  const custom = {}
  const standardScope = createScope(root, standard)
  const customScope = createScope(root, custom)
  const withSkill = {}
  const withoutSkill = {}
  const withSkillScope = createScope(root, withSkill, { parent: standard })
  const withoutSkillScope = createScope(root, withoutSkill, { parent: custom })
  try {
    standardScope.ctx.get('tools')!.register(definition('skill'))
    assert.equal(toolOffered(root.tools, 'skill', withSkill), true, 'the native root lists the registration')
    assert.equal(toolOffered(root.tools, 'skill', withoutSkill), false, 'a native root offers only what it lists')
    if (!canSetRoot(root)) return
    const standardRoot = ptcRegistry()
    const customRoot = ptcRegistry()
    standardScope.ctx.get('tools')!.setRoot(standardRoot as never)
    customScope.ctx.get('tools')!.setRoot(customRoot as never)
    const bound = (registry: ReturnType<typeof ptcRegistry>, scope: object, name: string) => registry.bindings(scope).some(tool => tool.name === name)
    assert.deepEqual(names(root, withSkill), ['run_code'], 'a program root lists only its entry')
    assert.equal(bound(standardRoot, withSkill, 'skill'), true)
    assert.equal(toolOffered(root.tools, 'skill', withSkill), true, 'a program root offers its bound skill')
    assert.equal(bound(customRoot, withoutSkill, 'skill'), false)
    assert.equal(toolOffered(root.tools, 'skill', withoutSkill), false, 'a program root without the binding offers no skill')
    assert.equal(toolOffered(root.tools, 'run_code', withoutSkill), true, 'the program entry itself is offered')
    // dsh-tool-skill injects the body for a bound skill; otherwise the channel attaches it, once either way.
    const owned = await skillGesture(root, withSkill)
    assert.deepEqual(owned.delivered, [{ text: '/skill-x now', attach: undefined }], 'a bound skill tool owns the gesture')
    assert.equal(owned.reads, 0, 'a bound skill tool needs no local read')
    const local = await skillGesture(root, withoutSkill)
    assert.equal(local.delivered.length, 1)
    assert.equal(local.delivered[0]!.text, '/skill-x now')
    assert.deepEqual(local.delivered[0]!.attach?.source, { kind: 'skill-invocation', name: 'skill-x', form: 'instructions' }, 'an unbound skill tool keeps the local body fallback')
    assert.equal(local.reads, 1)
    const deny = withSkillScope.ctx.get('tools')!.restrict({ deny: ['skill'] })
    assert.equal(bound(standardRoot, withSkill, 'skill'), false)
    assert.equal(toolOffered(root.tools, 'skill', withSkill), false, 'a restricted binding is not offered')
    deny()
    assert.equal(toolOffered(root.tools, 'skill', withSkill), true, 'lifting the restriction binds it again')
    assert.equal(toolOffered(root.tools, 'skill', undefined), false, 'the unscoped native root sees no preset registration')
    assert.equal(toolOffered(undefined, 'skill', withSkill), false, 'no registry offers nothing')
  } finally {
    await withSkillScope.dispose()
    await withoutSkillScope.dispose()
    await standardScope.dispose()
    await customScope.dispose()
    await root.fiber.dispose()
  }
})

await check('/mcp lists the MCP tools a program root binds', async () => {
  const root = await toolsRoot(false)
  try {
    if (!canSetRoot(root)) return
    const program = ptcRegistry()
    root.tools.setRoot(program as never)
    root.tools.register(definition('mcp__x__y'))
    assert.deepEqual(names(root), ['run_code'], 'the unscoped program root lists only its entry')
    assert.equal(program.bindings().some(tool => tool.name === 'mcp__x__y'), true)
    const reports = createReportActions(root, {} as never)
    assert.deepEqual(reports.mcpStatus(), [t('mcp-server-tools', { server: 'x', count: 1, tools: 'y' })])
  } finally {
    await root.fiber.dispose()
  }
})

await check('legacy assembly filtering preserves sections, tool safety and unrelated fields', () => {
  type Assembly = { sections: { name: string }[]; tools: { name: string }[]; marker: object }
  const filterPreset = (presets as unknown as { filterMinimalPresetTools?: (assembly: Assembly, preset: string) => Assembly }).filterMinimalPresetTools
  const filterTeam = (teams as unknown as { filterTeamReplacedTools?: (assembly: Assembly) => Assembly }).filterTeamReplacedTools
  assert.equal(typeof filterPreset, 'function', 'old hosts retain the final assembly tool seam')
  assert.equal(typeof filterTeam, 'function', 'old team assemblies retain their own seam')
  let legacyListeners = 0
  const oldHost = {
    get: () => ({ restrict() { throw new Error('old registry must retain the assembly path') } }),
    on() { legacyListeners++; return () => undefined },
  } as unknown as Context
  const lifetime = owner()
  const legacyScope = createToolScope(oldHost, lifetime.own, () => undefined)
  legacyScope.apply({ ctx: oldHost, session: {} })
  assert.equal(legacyListeners, 0, 'a legacy registry installs no modern lifecycle listeners')
  lifetime.dispose()
  const marker = {}
  const assembly: Assembly = {
    sections: [{ name: 'tool:bash' }, { name: 'tool:session-query' }], marker,
    tools: ['bash', 'ask_user_question', 'create_worktree', 'session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read'].map(name => ({ name })),
  }
  const minimal = filterPreset!(assembly, 'minimal')
  assert.deepEqual(minimal.tools.map(tool => tool.name), ['bash'])
  assert.deepEqual(minimal.sections, [{ name: 'tool:bash' }])
  assert.equal(minimal.marker, marker)
  assert.equal(assembly.tools.length, 8, 'the source assembly is not mutated')
  assert.equal(filterPreset!(assembly, 'standard'), assembly)
  assert.deepEqual(filterPreset!(assembly, 'liangshen').tools.map(tool => tool.name), assembly.tools.map(tool => tool.name).filter(name => name !== 'create_worktree'))
  const teamAssembly = { ...assembly, tools: ['bash', 'subagent', 'subagent_fork', 'spawn_teammate'].map(name => ({ name })) }
  assert.deepEqual(filterTeam!(teamAssembly).tools.map(tool => tool.name), ['bash', 'spawn_teammate'])
})

if (failures > 0) process.exitCode = 1
console.log(`tool-scope: ${6 - failures}/6 scenarios passed`)
