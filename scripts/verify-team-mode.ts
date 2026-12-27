/**
 * Agent Teams at run time (issue #1241, docs/agent-teams-design.md
 * 「开关机制」): the per-assembly choice of delegation tools, the team store
 * following the service across a plugin-manager change, `/team status` and its
 * service-gated visibility, and the confirmation that disabling the team
 * bundle asks while teammates are active (through `/plugin disable`). The
 * plugin manager and the registry are fakes; the live toggle itself was
 * measured against the real 0.2.0-rc.2 bundle (see the design doc).
 *
 * Run: node --import tsx/esm scripts/verify-team-mode.ts
 */
process.env.DSH_TUI_LANG = 'en'
const [{ mkdtempSync, rmSync }, { tmpdir }, { join }, assertModule] = await Promise.all([
  import('node:fs'),
  import('node:os'),
  import('node:path'),
  import('node:assert/strict'),
])
const assert = assertModule.default
const dataDir = mkdtempSync(join(tmpdir(), 'verify-team-mode-data-'))
process.env.HOME = dataDir
process.env.USERPROFILE = dataDir

const [teamMode, roster, manage] = await Promise.all([
  import('../src/dsh-adapter/team-mode.js'),
  import('../src/dsh-adapter/team-roster.js'),
  import('../src/dsh-adapter/plugin-manage.js'),
])
const [
  { Context },
  { default: Loader },
  { default: Schema },
  { default: DshSettings, SettingsConflictError },
] = await Promise.all([
  import('@deepseek-ai/cordis'),
  import('@deepseek-ai/cordis-plugin-loader'),
  import('@deepseek-ai/schemastery'),
  import('@deepseek-ai/dsh-settings'),
])
const {
  createTeamCommandEntry, filterTeamReplacedTools, parseTeamArgs,
  teamReplacedToolDeny, teamServiceActive, withTeamCommandVisibility,
} = teamMode
const { createTeamRosterStore, TEAM_BUNDLE, TEAM_PROJECTION_KEY } = roster
const { createPluginManageEntry } = manage
type PluginManagerView = import('../src/dsh-adapter/plugin-manager.js').PluginManagerView
type BundleInfo = Awaited<ReturnType<PluginManagerView['listBundles']>>[number]

try {
  // ── delegation tools per assembly ──────────────────────────────────────
  {
    assert.deepEqual(teamReplacedToolDeny(new Set(['subagent', 'subagent_fork', 'spawn_teammate'])), ['subagent', 'subagent_fork'])
    assert.deepEqual(teamReplacedToolDeny(new Set(['subagent', 'subagent_fork'])), [])
    const tool = (name: string) => ({ name })
    const assembly = (...names: string[]) => ({ sections: [], contexts: [], variables: {}, tools: names.map(tool) }) as never
    const on = assembly('bash', 'subagent', 'subagent_fork', 'spawn_teammate', 'send_message', 'list_agents')
    assert.deepEqual(filterTeamReplacedTools(on).tools.map((t: { name: string }) => t.name),
      ['bash', 'spawn_teammate', 'send_message', 'list_agents'],
      'with spawn_teammate the legacy spawners leave; the shared-name controls are the shadowing team copies')
    const off = assembly('bash', 'subagent', 'subagent_fork', 'send_message')
    assert.equal(filterTeamReplacedTools(off), off, 'without the team tools the assembly is untouched')
    const teamOnly = assembly('bash', 'spawn_teammate')
    assert.equal(filterTeamReplacedTools(teamOnly), teamOnly, 'nothing to drop keeps the reference')
    console.log('PASS delegation tools follow spawn_teammate per assembly')
  }

  // ── team store follows the service across a plugin-manager change ──────
  {
    const LEAD = 'lead-1'
    const team = {
      members: [{ id: LEAD, name: 'lead', role: 'lead', phase: 'active' }, { id: 'm1', name: 'builder', role: 'teammate', phase: 'active' }],
      tasks: [],
    }
    let mounted = true
    let changed: (() => void) | undefined
    const ctx = {
      get: (name: string) => (name === 'agentTeams' ? (mounted ? {} : undefined) : name === 'agents' ? { list: () => [] } : undefined),
      logger: { warn: () => undefined },
      inject(_deps: unknown, callback: (ctx: unknown) => void) {
        callback({
          sessionProjections: {
            onChanged: () => () => undefined,
            // An unregistered definition is absent from the snapshot.
            snapshot: () => ({ values: mounted ? { [TEAM_PROJECTION_KEY]: team } : {} }),
          },
          effect: () => undefined,
        })
      },
      on(name: string, listener: () => void) {
        if (name === 'plugin-manager/changed') changed = listener
        return () => undefined
      },
    }
    const store = createTeamRosterStore(ctx as never)
    let emits = 0
    store.subscribe(() => { emits++ })
    store.seed({ id: LEAD })
    assert.equal(store.read()?.members.length, 2)
    assert.ok(changed !== undefined, 'the store listens for plugin-manager changes')
    mounted = false
    changed!()
    assert.equal(store.read(), undefined, 'switched off: the view clears')
    assert.equal(emits, 2)
    mounted = true
    changed!()
    assert.equal(store.read()?.members[1]?.name, 'builder', 'switched on again: the Lead team comes back')
    assert.equal(emits, 3)
    console.log('PASS team store clears and comes back on plugin-manager/changed')

    // The service can leave while the projection definition is still
    // registered, the host then handing back the same cached value: the
    // narrow (which checks the service) must still run on a reseed.
    let service = true
    let notify: (() => void) | undefined
    const sameRef = createTeamRosterStore({
      ...ctx,
      get: (name: string) => (name === 'agentTeams' ? (service ? {} : undefined) : name === 'agents' ? { list: () => [] } : undefined),
      inject(_deps: unknown, callback: (ctx: unknown) => void) {
        callback({ sessionProjections: { onChanged: () => () => undefined, snapshot: () => ({ values: { [TEAM_PROJECTION_KEY]: team } }) }, effect: () => undefined })
      },
      on(name: string, listener: () => void) {
        if (name === 'plugin-manager/changed') notify = listener
        return () => undefined
      },
    } as never)
    sameRef.seed({ id: LEAD })
    assert.equal(sameRef.read()?.members.length, 2)
    service = false
    notify!()
    assert.equal(sameRef.read(), undefined, 'the service gone with the definition still registered: the view clears')
    service = true
    notify!()
    assert.equal(sameRef.read()?.members.length, 2, 'and comes back on the same cached value')
    console.log('PASS team store re-narrows an unchanged projection value on plugin-manager/changed')

    // A service change the plugin manager never announces (an HMR-applied
    // CLI edit, a late activation) is followed through `internal/service`.
    let present = true
    let serviceChanged: ((name: unknown) => void) | undefined
    const quiet = createTeamRosterStore({
      ...ctx,
      get: (name: string) => (name === 'agentTeams' ? (present ? {} : undefined) : name === 'agents' ? { list: () => [] } : undefined),
      inject(_deps: unknown, callback: (ctx: unknown) => void) {
        callback({ sessionProjections: { onChanged: () => () => undefined, snapshot: () => ({ values: { [TEAM_PROJECTION_KEY]: team } }) }, effect: () => undefined })
      },
      on(name: string, listener: (name: unknown) => void) {
        if (name === 'internal/service') serviceChanged = listener
        return () => undefined
      },
    } as never)
    quiet.seed({ id: LEAD })
    assert.equal(quiet.read()?.members.length, 2)
    present = false
    serviceChanged!('agents')
    assert.equal(quiet.read()?.members.length, 2, 'another service changing reads nothing again')
    serviceChanged!('agentTeams')
    assert.equal(quiet.read(), undefined, 'the team service gone without a manager event: the view clears')
    present = true
    serviceChanged!('agentTeams')
    assert.equal(quiet.read()?.members.length, 2, 'and comes back with it')
    console.log('PASS team store follows the agentTeams service through internal/service')

    // A teammate whose Lead is not live has no snapshot to read: a reseed
    // still narrows the value it holds, so a stopped service clears it.
    let up = true
    let feed: ((session: unknown, key: string, value: unknown) => void) | undefined
    let onService: ((name: unknown) => void) | undefined
    const orphan = createTeamRosterStore({
      ...ctx,
      get: (name: string) => (name === 'agentTeams' ? (up ? {} : undefined) : name === 'agents' ? { list: () => [] } : undefined),
      inject(_deps: unknown, callback: (ctx: unknown) => void) {
        callback({
          sessionProjections: {
            onChanged: (listener: typeof feed) => { feed = listener; return () => undefined },
            snapshot: () => { throw new Error('no snapshot for a session that is not live') },
          },
          effect: () => undefined,
        })
      },
      on(name: string, listener: (name: unknown) => void) {
        if (name === 'internal/service') onService = listener
        return () => undefined
      },
    } as never)
    orphan.seed({ id: 'm1', header: { origin: 'subagent', parentSession: LEAD } })
    assert.equal(orphan.watchedId, LEAD)
    feed!({ id: LEAD }, TEAM_PROJECTION_KEY, team)
    assert.equal(orphan.read()?.members.length, 2, 'the Lead value arrives on the feed')
    up = false
    onService!('agentTeams')
    assert.equal(orphan.read(), undefined, 'no snapshot to read: the held value is narrowed again and clears')
    up = true
    onService!('agentTeams')
    assert.equal(orphan.read()?.members.length, 2, 'and comes back from the same held value')
    console.log('PASS team store re-narrows the held value when the watched Lead has no snapshot')
  }

  // ── /team ──────────────────────────────────────────────────────────────
  assert.deepEqual(parseTeamArgs(''), { kind: 'status' })
  assert.deepEqual(parseTeamArgs(' status '), { kind: 'status' })
  assert.deepEqual(parseTeamArgs('on'), { kind: 'switch' })
  assert.deepEqual(parseTeamArgs('off now'), { kind: 'switch' })
  assert.deepEqual(parseTeamArgs('toggle'), { kind: 'unknown', sub: 'toggle' })

  // `/team` is a service-gated row: hidden from Help and `/` completion while
  // `agentTeams` is absent, restored by the signal the team store also reads.
  {
    const commands = [{ name: 'team', description: '' }, { name: 'plugin', description: '' }]
    assert.deepEqual(withTeamCommandVisibility(commands, true), commands)
    assert.deepEqual(withTeamCommandVisibility(commands, false).map(command => command.name), ['plugin'])
    assert.equal(teamServiceActive({ get: () => undefined } as never), false)
    assert.equal(teamServiceActive({ get: () => ({}) } as never), true)
    console.log('PASS /team visibility helper follows the agentTeams service')
  }

  const teamBundle = (enabled: boolean): BundleInfo => ({
    name: TEAM_BUNDLE, version: '0.2.0-rc.2', enabled, installed: true, optional: false, removable: true, rows: [], overrides: [],
  }) as BundleInfo
  function rig(options: { bundles?: BundleInfo[]; service?: boolean; manager?: boolean } = {}) {
    const manager = {
      listBundles: () => Promise.resolve(options.bundles ?? [teamBundle(true)]),
      listPlugins: () => Promise.resolve([]),
    } as unknown as PluginManagerView
    const ctx = {
      get: (name: string) => (name === 'pluginManager' ? (options.manager === false ? undefined : manager)
        : name === 'agentTeams' ? (options.service === false ? undefined : {}) : undefined),
    }
    return { ctx, manager }
  }
  const sink = (members: { total: number; active: number; unseen?: number }) => ({
    members: () => ({ unseen: 0, ...members }),
  })
  const linesOf = async (
    entry: ReturnType<typeof createTeamCommandEntry>,
    args: string,
    members: { total: number; active: number; unseen?: number } = { total: 0, active: 0 },
  ): Promise<string[]> => [...await entry(args, sink(members))]

  {
    // Mounted service, selected bundle: the full report.
    const entry = createTeamCommandEntry(rig().ctx as never)
    const status = (await linesOf(entry, '', { total: 2, active: 1 })).join('\n')
    assert.match(status, /Team bundle: on/)
    assert.match(status, /Team service: running/)
    assert.match(status, /Teammates in this session: 2, 1 running or provisioning/)
  }

  {
    // Service still mounted after the bundle was switched off: say which wins.
    const entry = createTeamCommandEntry(rig({ bundles: [teamBundle(false)] }).ctx as never)
    const pending = (await linesOf(entry, 'status')).join('\n')
    assert.match(pending, /Team bundle: off/)
    assert.match(pending, /Team service: running/)
    assert.match(pending, /profile has the team off but the service is still running/)
  }

  {
    // No plugin manager: still report the service and this session's team.
    const entry = createTeamCommandEntry(rig({ manager: false }).ctx as never)
    const unmanaged = (await linesOf(entry, '')).join('\n')
    assert.match(unmanaged, /Team service: running/)
    assert.match(unmanaged, /no profile plugin service/)
    assert.match(unmanaged, /No teammates in this session/)
  }

  {
    // A service with no listed bundle: say unknown, not "installed off".
    const entry = createTeamCommandEntry(rig({ bundles: [] }).ctx as never)
    const unknown = (await linesOf(entry, '')).join('\n')
    assert.match(unknown, /Team bundle: unknown/)
    assert.match(unknown, /Team service: running/)
  }

  {
    // Hidden but typed, bundle still selected: the profile already has it on, so
    // the answer is why no service runs — never an enable command that is a no-op.
    const entry = createTeamCommandEntry(rig({ service: false }).ctx as never)
    const hidden = (await linesOf(entry, '')).join('\n')
    assert.match(hidden, /The profile has the team on but the service is not running/)
    assert.doesNotMatch(hidden, /\/plugin enable/)
    assert.doesNotMatch(hidden, /Team bundle:/)
    assert.doesNotMatch(hidden, /\/plugin disable/, 'it is already on: off is not the route either')
  }

  {
    // Hidden but typed, bundle off: the enable route this launch can run.
    const entry = createTeamCommandEntry(rig({ service: false, bundles: [teamBundle(false)] }).ctx as never)
    const hidden = (await linesOf(entry, '')).join('\n')
    assert.match(hidden, /The team service is not running/)
    assert.match(hidden, new RegExp(`/plugin enable ${TEAM_BUNDLE}`))
    assert.doesNotMatch(hidden, /Team bundle:/)
  }

  {
    // Hidden because the launch has no profile plugin service: the in-session
    // command cannot run at all, so the hint must name the CLI route instead
    // (a `/plugin enable` here would only fail).
    const entry = createTeamCommandEntry(rig({ service: false, manager: false }).ctx as never)
    const unmanaged = (await linesOf(entry, '')).join('\n')
    assert.match(unmanaged, new RegExp(`dsh plugin --profile dsh-tui add ${TEAM_BUNDLE}@`))
    assert.doesNotMatch(unmanaged, /\/plugin enable/)
    assert.match((await linesOf(entry, 'off')).join('\n'), new RegExp(`dsh plugin --profile dsh-tui add ${TEAM_BUNDLE}@`))
  }

  {
    // The installation does not ship the bundle: `/plugin enable` would answer
    // with its generic "no such target", so say what is missing instead.
    const entry = createTeamCommandEntry(rig({ service: false, bundles: [] }).ctx as never)
    const absent = (await linesOf(entry, '')).join('\n')
    assert.match(absent, /The running DSH installation does not ship the team bundle/)
    assert.doesNotMatch(absent, /\/plugin enable/)
  }

  {
    // on / off moved: answer with the new route, mounted or not, and write nothing.
    for (const service of [true, false]) {
      const entry = createTeamCommandEntry(rig({ service }).ctx as never)
      const moved = (await linesOf(entry, 'on')).join('\n')
      assert.match(moved, new RegExp(`/plugin enable\\|disable ${TEAM_BUNDLE}`))
      assert.match(moved, /\/team only reports status/)
      assert.doesNotMatch(moved, /Team service:/)
    }
  }

  {
    const entry = createTeamCommandEntry(rig().ctx as never)
    assert.match((await linesOf(entry, 'toggle')).join('\n'), /Usage: \/team \[status\|on\|off\]/)
  }

  {
    // From a teammate: siblings that may be running are counted as possibly running.
    const status = (await linesOf(createTeamCommandEntry(rig().ctx as never), '', { total: 2, active: 0, unseen: 1 })).join('\n')
    assert.match(status, /Teammates in this session: 2, 0 running or provisioning, 1 may be running \(not visible from a teammate\)/)
  }

  // ── /team on a selection host (0.2.2-rc.2) ─────────────────────────────
  // The service exposes `setEnabled` / `isEnabled`; the tree root owns the
  // saved per-session selection, and `/team` moves it instead of pointing at
  // the retired bundle.
  {
    interface SwitchCall { readonly agent: unknown; readonly enabled: boolean }
    const agent = { id: 'agent-1' }
    const selectionRig = (options: {
      readonly enabled?: boolean
      readonly fail?: Error
      readonly rootOf?: (agent: unknown) => unknown
      readonly settings?: unknown
    } = {}) => {
      const calls: SwitchCall[] = []
      const warnings: string[] = []
      const service = {
        isEnabled: () => options.enabled === true,
        setEnabled: async (target: unknown, enabled: boolean) => {
          if (options.fail !== undefined) throw options.fail
          calls.push({ agent: target, enabled })
        },
      }
      const ctx = {
        get: (name: string) => (name === 'agentTeams' ? service
          : name === 'subagents' ? { rootOf: options.rootOf ?? ((caller: unknown) => caller) }
            : name === 'settings' ? options.settings : undefined),
        logger: { warn: (message: string) => { warnings.push(message) } },
      }
      return { ctx, calls, agent, warnings }
    }
    const switchLines = async (
      rig: ReturnType<typeof selectionRig>,
      args: string,
      members: { total: number; active: number; unseen?: number } = { total: 0, active: 0 },
      withAgent = true,
    ): Promise<string[]> => [
      ...await createTeamCommandEntry(rig.ctx as never, withAgent ? { rootAgent: () => rig.agent } : {})(args, sink(members)),
    ]

    {
      const rig = selectionRig({ enabled: true })
      const status = (await switchLines(rig, '', { total: 2, active: 1 })).join('\n')
      assert.match(status, /Team mode: on/)
      assert.match(status, /Team service: running/)
      assert.match(status, /Teammates in this session: 2, 1 running or provisioning/)
      assert.doesNotMatch(status, /Team bundle/, 'a selection host reports no bundle')
    }
    {
      const rig = selectionRig({ enabled: false })
      const status = (await switchLines(rig, 'status')).join('\n')
      assert.match(status, /Team mode: off/)
      assert.match(status, /Switch: \/team on · \/team off/)
    }
    {
      // on: writes the saved selection through the tree root.
      const rig = selectionRig({ enabled: false, rootOf: () => ({ id: 'root-1' }) })
      const on = (await switchLines(rig, 'on')).join('\n')
      assert.match(on, /Team mode: on/)
      assert.deepEqual(rig.calls, [{ agent: { id: 'root-1' }, enabled: true }], 'setEnabled gets the resolved root agent')
    }
    {
      // off with running subagents asks first; the count no longer comes from
      // the team wire (rc.2 has no members there), only from the sink.
      const rig = selectionRig({ enabled: true })
      const ask = (await switchLines(rig, 'off', { total: 2, active: 2 })).join('\n')
      assert.match(ask, /2 subagent\(s\) in this session are running/)
      assert.match(ask, /Run \/team off force to confirm/)
      assert.deepEqual(rig.calls, [], 'the unconfirmed off writes nothing')
      const force = (await switchLines(rig, 'off force', { total: 2, active: 2 })).join('\n')
      assert.match(force, /Team mode: off/)
      assert.deepEqual(rig.calls, [{ agent, enabled: false }])
    }
    {
      // off with nothing running switches without asking; unseen siblings
      // (a teammate session) count as possibly running.
      const quiet = selectionRig({ enabled: true })
      await switchLines(quiet, 'off')
      assert.deepEqual(quiet.calls, [{ agent, enabled: false }])
      const unseen = selectionRig({ enabled: true })
      const ask = (await switchLines(unseen, 'off', { total: 2, active: 0, unseen: 1 })).join('\n')
      assert.match(ask, /1 subagent\(s\) in this session are running/)
      assert.deepEqual(unseen.calls, [])
    }
    {
      // The direction is the subcommand token: a later `on`/`off` token cannot
      // flip the switch the person typed.
      const flipped = selectionRig({ enabled: true })
      assert.match((await switchLines(flipped, 'off on')).join('\n'), /Team mode: off/)
      assert.deepEqual(flipped.calls, [{ agent, enabled: false }], 'a trailing token does not flip /team off')
      const forward = selectionRig({ enabled: false })
      assert.match((await switchLines(forward, 'on off')).join('\n'), /Team mode: on/)
      assert.deepEqual(forward.calls, [{ agent, enabled: true }], 'the first token decides /team on')
    }
    {
      // A failed write is reported, never swallowed.
      const rig = selectionRig({ enabled: true, fail: new Error('denied') })
      assert.match((await switchLines(rig, 'off')).join('\n'), /Switching Team mode failed: denied/)
    }
    {
      // 0.4.0+: the switch also writes `agent-team.defaultEnabled` with the
      // namespace revision read from settings, so new root sessions inherit it.
      const mutations: { ns: string; ops: unknown; revision: number | undefined }[] = []
      let revision = 7
      const settings = {
        describe: () => [{ ns: 'agent-team', revision }, { ns: 'dsh-tui', revision: 0 }],
        mutate: async (ns: string, ops: unknown, expected: number | undefined) => {
          mutations.push({ ns, ops, revision: expected })
          revision += 1
        },
      }
      const rig = selectionRig({ enabled: false, settings })
      const on = (await switchLines(rig, 'on')).join('\n')
      assert.match(on, /Team mode: on/)
      assert.match(on, /New sessions will inherit this state/)
      assert.deepEqual(mutations, [{
        ns: 'agent-team',
        ops: [{ op: 'set', path: ['defaultEnabled'], value: true }],
        revision: 7,
      }], 'the default write carries the agent-team revision')
      assert.deepEqual(rig.warnings, [])

      const offRig = selectionRig({ enabled: true, settings })
      const off = (await switchLines(offRig, 'off')).join('\n')
      assert.match(off, /Team mode: off/)
      assert.match(off, /New sessions will inherit this state/)
      assert.deepEqual(mutations.at(-1), {
        ns: 'agent-team',
        ops: [{ op: 'set', path: ['defaultEnabled'], value: false }],
        revision: 8,
      }, 'off writes the same default as false')
    }
    {
      // SETTINGS_CONFLICT retries once with the freshly read revision.
      const mutations: { revision: number | undefined }[] = []
      let revision = 3
      const settings = {
        describe: () => [{ ns: 'agent-team', revision }],
        mutate: async (_ns: string, _ops: unknown, expected: number | undefined) => {
          mutations.push({ revision: expected })
          if (mutations.length === 1) {
            revision = 5
            throw new SettingsConflictError('agent-team' as never, 3, 5)
          }
          if (expected !== 5) throw new Error(`unexpected revision ${String(expected)}`)
        },
      }
      const rig = selectionRig({ enabled: false, settings })
      const on = (await switchLines(rig, 'on')).join('\n')
      assert.match(on, /New sessions will inherit this state/)
      assert.deepEqual(mutations.map(entry => entry.revision), [3, 5], 'one conflict retry reads the new revision')
      assert.deepEqual(rig.warnings, [])
    }
    {
      // A second conflict, or any other settings failure, only warns and adds
      // a report hint; the current session's switch stays in effect.
      const persistent = { attempts: 0 }
      const settings = {
        describe: () => [{ ns: 'agent-team', revision: 1 }],
        mutate: async () => {
          persistent.attempts += 1
          throw new SettingsConflictError('agent-team' as never, 1, 2)
        },
      }
      const rig = selectionRig({ enabled: false, settings })
      const on = (await switchLines(rig, 'on')).join('\n')
      assert.match(on, /Team mode: on/)
      assert.match(on, /default failed: settings namespace "agent-team" changed since it was read/)
      assert.equal(persistent.attempts, 2, 'a conflict retries exactly once')
      assert.equal(rig.calls.length, 1, 'the per-session switch still ran')
      assert.equal(rig.warnings.length, 1)
      assert.match(rig.warnings[0]!, /agent-team\.defaultEnabled could not be saved: settings namespace "agent-team" changed since it was read/)

      const denied = selectionRig({
        enabled: false,
        settings: {
          describe: () => [{ ns: 'agent-team', revision: 1 }],
          mutate: async () => { throw new Error('denied') },
        },
      })
      const deniedOn = (await switchLines(denied, 'on')).join('\n')
      assert.match(deniedOn, /Team mode: on/)
      assert.match(deniedOn, /default failed: denied/)
      assert.equal(denied.warnings.length, 1)
      assert.equal(denied.calls.length, 1)
    }
    {
      // Old hosts keep the original report: no agent-team settings namespace
      // (registered-only settings or a different namespace) writes nothing and
      // adds no inheritance/failure line.
      for (const settings of [
        undefined,
        { register: () => ({ get: () => ({}), watch: () => () => undefined }) },
        { describe: () => [{ ns: 'dsh-tui', revision: 0 }], mutate: async () => { throw new Error('must not be called') } },
        { describe: () => [{ ns: 'agent-team', revision: 0 }] },
      ]) {
        const rig = selectionRig({ enabled: false, settings })
        const on = await switchLines(rig, 'on')
        assert.match(on.join('\n'), /Team mode: on/)
        assert.doesNotMatch(on.join('\n'), /New sessions will inherit/)
        assert.doesNotMatch(on.join('\n'), /default failed/)
        assert.deepEqual(rig.calls, [{ agent: rig.agent, enabled: true }])
        assert.deepEqual(rig.warnings, [])
      }
    }
    {
      // No live Agent: read-only degradation, no bogus switch line.
      const rig = selectionRig({ enabled: true })
      const status = (await switchLines(rig, '', { total: 0, active: 0 }, false)).join('\n')
      assert.match(status, /Team mode: unreadable/)
      assert.match((await switchLines(rig, 'on', { total: 0, active: 0 }, false)).join('\n'), /cannot resolve the bound session's root agent/)
    }
  }
  console.log('PASS /team on a selection host (mode status, on/off via setEnabled on the root, token-decided direction, running-subagent confirmation, force, failure, unavailable agent, agent-team.defaultEnabled sync/conflict/fallback)')

  {
    // Q1: real 0.4.0 SettingsForms + Loader entry with the upstream
    // TeamService.Config volatile shape. /team on|off drives the real
    // describe()/mutate()/revision/Loader update path for
    // agent-team.defaultEnabled, and only volatile fields are projected.
    const home = mkdtempSync(join(tmpdir(), 'verify-team-settings-'))
    const root = new Context()
    try {
      await root.plugin(Loader)
      root.provide('profileContext', { home })
      root.provide('configEditor', {
        entries: () => [...root.loader.entries()],
        configuration: () => [...root.loader.entries()].map(entry => ({
          entry,
          inherited: {},
          override: entry.options.config ?? {},
        })),
        async edit(entry, change) {
          await root.loader.update(entry.options.id, { config: change(entry.options.config ?? {}, {}) })
          await root.loader.await()
        },
      })
      await root.plugin(DshSettings)
      const TeamShapedConfig = Schema.object({
        maxTasks: Schema.number().step(1).min(1).default(256),
        defaultEnabled: Schema.boolean().default(false).volatile(),
      })
      root.loader.builtins.teamFixture = { Config: TeamShapedConfig, apply() {} }
      await root.loader.create({ id: 'agent-team', name: 'cordis:teamFixture', config: {} })
      await root.loader.await()
      const initial = root.settings.describe().find(row => row.ns === 'agent-team')
      assert.ok(initial !== undefined, 'real SettingsForms lists the agent-team namespace')
      assert.deepEqual(initial.value, { defaultEnabled: false })
      assert.equal(initial.revision, 0)

      const rootAgent = { id: 'team-root' }
      const calls: Array<{ enabled: boolean }> = []
      root.provide('agentTeams', {
        isEnabled: () => false,
        setEnabled: async (_agent: unknown, enabled: boolean) => { calls.push({ enabled }) },
      })
      root.provide('subagents', { rootOf: agent => agent })
      const entry = createTeamCommandEntry(root as never, { rootAgent: () => rootAgent })
      const sink = { members: () => ({ total: 0, active: 0, unseen: 0 }) }
      const on = [...await entry('on', sink)].join('\n')
      assert.match(on, /Team mode: on/)
      assert.match(on, /New sessions will inherit this state/)
      const saved = root.settings.describe().find(row => row.ns === 'agent-team')
      assert.deepEqual(saved?.value, { defaultEnabled: true })
      assert.ok((saved?.revision ?? 0) > initial.revision)
      assert.equal(root.loader.entries().find(e => e.options.id === 'agent-team')?.options.config?.defaultEnabled, true)

      let conflict: unknown
      try {
        await root.settings.mutate('agent-team', [{ op: 'set', path: ['defaultEnabled'], value: false }], initial.revision)
      } catch (error) {
        conflict = error
      }
      assert.ok(conflict instanceof SettingsConflictError, 'real SettingsForms rejects a stale revision with SettingsConflictError')
      assert.equal((conflict as { code?: unknown }).code, 'SETTINGS_CONFLICT')
      assert.deepEqual(root.settings.describe().find(row => row.ns === 'agent-team')?.value, { defaultEnabled: true })

      const off = [...await entry('off', sink)].join('\n')
      assert.match(off, /Team mode: off/)
      assert.match(off, /New sessions will inherit this state/)
      const cleared = root.settings.describe().find(row => row.ns === 'agent-team')
      assert.deepEqual(cleared?.value, { defaultEnabled: false })
      assert.equal(root.loader.entries().find(e => e.options.id === 'agent-team')?.options.config?.defaultEnabled, false)
      assert.deepEqual(calls, [{ enabled: true }, { enabled: false }])
    } finally {
      await root.fiber.dispose()
      rmSync(home, { recursive: true, force: true })
    }
    console.log('PASS /team on|off persists agent-team.defaultEnabled through the real SettingsForms describe/mutate/Loader path')
  }

  {
    // `/plugin disable <team bundle>` asks the same question; another bundle does not.
    // A selection host retires the bundle, so this is the legacy-host path.
    const { manager } = rig({ bundles: [teamBundle(true), { ...teamBundle(true), name: 'other-bundle' }] })
    const plugin = createPluginManageEntry({ get: (name: string) => (name === 'pluginManager' ? manager : undefined) } as never, { profileName: 'dsh-tui' })
    const pluginSink = { binding: () => 1, busy: () => false, onLines: () => undefined, teamActiveMembers: () => ({ active: 1, unseen: 0 }) }
    const team = plugin(`disable ${TEAM_BUNDLE}`, pluginSink)
    const step = await team!.begin()
    assert.deepEqual(step.kind === 'confirm' ? step.question : undefined, { kind: 'team-active', members: 1, unseen: 0 })
    const other = await plugin('disable other-bundle', pluginSink)!.begin()
    assert.equal(other.kind, 'done', 'only the team bundle asks')
  }
  console.log('PASS /team status (bundle, service, pending, no manager, unknown, hidden hint, CLI route, bundle-absent reason, moved switch, usage) and /plugin disable team-active')
} finally {
  rmSync(dataDir, { recursive: true, force: true })
}
console.log('ALL PASS')
