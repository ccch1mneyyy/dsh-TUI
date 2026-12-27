/**
 * Regression check for durable Workspace ownership of TUI-created Sessions.
 *
 * Run after build:
 *   pnpm build && node scripts/verify-workspace-attachment.mjs
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { attachSessionToWorkspace } from '../lib/types/dsh-adapter/workspace.js'
import {
  TuiWorkspaceRuntime,
  getHostWorkspaceRuntime,
  listRegistryWorkspaces,
  removeRegistryWorkspace,
} from '../lib/types/dsh-adapter/workspaces.js'

const existingCalls = []
const existingWorkspace = {
  async attachSession(sessionId) {
    existingCalls.push(['attach', sessionId])
  },
}
const existingRegistry = {
  async resolveByPath(cwd) {
    existingCalls.push(['resolve', cwd])
    return existingWorkspace
  },
  async create() {
    throw new Error('existing workspace must not be recreated')
  },
}
assert.equal(
  await attachSessionToWorkspace(
    { get: key => key === 'workspaceRegistry' ? existingRegistry : undefined },
    '/work/existing',
    'session-existing',
  ),
  true,
)
assert.deepEqual(existingCalls, [
  ['resolve', '/work/existing'],
  ['attach', 'session-existing'],
])

const createCalls = []
const createdWorkspace = {
  async attachSession(sessionId) {
    createCalls.push(['attach', sessionId])
  },
}
const creatingRegistry = {
  async resolveByPath(cwd) {
    createCalls.push(['resolve', cwd])
    return undefined
  },
  async create(cwd) {
    createCalls.push(['create', cwd])
    return createdWorkspace
  },
}
assert.equal(
  await attachSessionToWorkspace(
    { get: key => key === 'workspaceRegistry' ? creatingRegistry : undefined },
    '/work/new',
    'session-new',
  ),
  true,
)
assert.deepEqual(createCalls, [
  ['resolve', '/work/new'],
  ['create', '/work/new'],
  ['attach', 'session-new'],
])

assert.equal(
  await attachSessionToWorkspace({ get: () => undefined }, '/work/bare', 'session-bare'),
  false,
)

// Exercise the real four-plugin stack used by the profile patch. The Session
// is live (the same state immediately after agents.create), so attachSession
// validates its immutable header and persists the Workspace account.
const actualRoot = mkdtempSync(join(tmpdir(), 'dsh-tui-workspace-'))
const actualCwd = join(actualRoot, 'project')
mkdirSync(actualCwd)
const actualHeader = {
  id: 'session-actual',
  cwd: actualCwd,
  createdAt: Date.now(),
}
const actualCtx = new Context()
const disposers = []
const rememberDisposer = value => {
  if (typeof value === 'function') disposers.push(value)
}
try {
  rememberDisposer(await actualCtx.plugin(Storage))
  rememberDisposer(await actualCtx.plugin(StorageJson, { root: join(actualRoot, 'storages') }))
  rememberDisposer(await actualCtx.plugin(StorageDomain, { backend: 'json' }))
  rememberDisposer(actualCtx.provide('sessionPersistence', {
    async list() { return [] },
  }))
  rememberDisposer(actualCtx.provide('sessions', {
    get: id => id === actualHeader.id ? { header: actualHeader } : undefined,
    list: () => [{ header: actualHeader }],
  }))
  rememberDisposer(await actualCtx.plugin(WorkspaceRegistry))

  assert.equal(
    await attachSessionToWorkspace(actualCtx, actualCwd, actualHeader.id),
    true,
  )
  const actualWorkspace = await actualCtx.workspaceRegistry.resolveByPath(actualCwd)
  assert.deepEqual(actualWorkspace?.sessionIds, [actualHeader.id])

  // Storage-format v3 (0.4.0+): Workspace exposes no path/status(); the TUI
  // reads the default environment's main directory and availability instead.
  rememberDisposer(await actualCtx.plugin(TuiWorkspaceRuntime))
  const v3Host = getHostWorkspaceRuntime(actualCtx.tuiWorkspaces)
  assert.ok(v3Host, 'the workspace runtime exposes its host facade')
  const v3Entries = await v3Host.listRegistry()
  assert.deepEqual(v3Entries.map(entry => [entry.path, entry.present]), [[actualCwd, true]])
  assert.equal((await v3Host.rename(actualCwd, 'Renamed v3')).label, 'Renamed v3')
  assert.equal(actualWorkspace?.title, 'Renamed v3')
  assert.equal((await actualCtx.workspaceRegistry.resolveByPath(actualCwd))?.title, 'Renamed v3')
  assert.equal(v3Host.describe(actualCwd).label, 'Renamed v3')
  assert.ok((await v3Host.list(join(actualRoot, 'other'))).some(target => target.cwd === actualCwd))
  rmSync(actualCwd, { recursive: true, force: true })
  assert.deepEqual((await v3Host.listRegistry()).map(entry => [entry.path, entry.present]), [[actualCwd, false]])
  mkdirSync(actualCwd)
  assert.equal(await v3Host.remove(actualCwd), true)
  assert.deepEqual(await v3Host.listRegistry(), [])
  assert.deepEqual(actualCtx.workspaceRegistry.list(), [])

  // A v3 workspace can own a session whose immutable header cwd differs
  // from its default environment. Resuming must keep that owner and must
  // not create an empty second workspace at the header directory.
  if (actualCtx.workspaceRegistry.environments !== undefined) {
    const owner = await actualCtx.workspaceRegistry.create(actualRoot)
    await owner.attachSession(actualHeader.id)
    assert.equal(await attachSessionToWorkspace(actualCtx, actualHeader.cwd, actualHeader.id), true)
    assert.equal(actualCtx.workspaceRegistry.resolveBySession(actualHeader.id)?.id, owner.id)
    assert.equal(await actualCtx.workspaceRegistry.resolveByPath(actualHeader.cwd), undefined)
  }
} finally {
  for (const dispose of disposers.reverse()) await dispose()
  rmSync(actualRoot, { recursive: true, force: true })
}

// Storage-format v2 (≤0.3.0): records carry `path` + `status()` and the
// registry has no `environments`. Also cover the direct-stat fallbacks.
{
  const v2Root = mkdtempSync(join(tmpdir(), 'dsh-tui-workspace-v2-'))
  const presentDir = join(v2Root, 'present')
  const throwDir = join(v2Root, 'throw')
  const missingDir = join(v2Root, 'missing')
  mkdirSync(presentDir)
  mkdirSync(throwDir)
  const records = new Map([
    ['v2-present', { id: 'v2-present', path: presentDir, title: 'Present', async setTitle(title) { this.title = title }, async status() { return 'ok' } }],
    ['v2-throw', { id: 'v2-throw', path: throwDir, title: 'Unreadable', async setTitle(title) { this.title = title }, async status() { throw new Error('unreadable') } }],
    ['v2-missing', { id: 'v2-missing', path: missingDir, title: 'Missing', async setTitle(title) { this.title = title }, async status() { return 'missing-dir' } }],
  ])
  const v2Registry = {
    list: () => [...records.values()],
    async create(path, title) {
      const record = { id: `v2-${records.size}`, path, title: title ?? 'New', async setTitle(next) { this.title = next } }
      records.set(record.id, record)
      return record
    },
    async delete(id) { return records.delete(String(id)) },
  }
  const ctx = new Context()
  try {
    await ctx.plugin(TuiWorkspaceRuntime)
    ctx.provide('workspaceRegistry', v2Registry)
    assert.deepEqual((await listRegistryWorkspaces(ctx.tuiWorkspaces)).map(entry => [entry.path, entry.present]), [
      [presentDir, true],
      [throwDir, true],
      [missingDir, false],
    ])
    const host = getHostWorkspaceRuntime(ctx.tuiWorkspaces)
    assert.ok(host, 'the v2 runtime exposes its host facade')
    assert.equal(host.describe(throwDir).label, 'Unreadable')
    assert.ok((await host.list(v2Root)).some(target => target.cwd === presentDir))
    await host.rename(missingDir, 'Renamed v2')
    assert.equal(records.get('v2-missing')?.title, 'Renamed v2')
    assert.equal(await removeRegistryWorkspace(ctx.tuiWorkspaces, missingDir), true)
    assert.equal(records.has('v2-missing'), false)
    assert.equal(await removeRegistryWorkspace(ctx.tuiWorkspaces, missingDir), false)
  } finally {
    await ctx.fiber.dispose()
    rmSync(v2Root, { recursive: true, force: true })
  }
}

// v3 shape without `environments.unavailable`: availability falls back to a
// direct directory stat; a broken environment mapping skips the entry.
{
  const statRoot = mkdtempSync(join(tmpdir(), 'dsh-tui-workspace-v3-fallback-'))
  const presentDir = join(statRoot, 'present')
  const missingDir = join(statRoot, 'missing')
  mkdirSync(presentDir)
  const records = [
    { id: 'v3-stat-present', defaultEnvironmentId: 'env-present', title: 'Stat Present', async setTitle() {} },
    { id: 'v3-stat-missing', defaultEnvironmentId: 'env-missing', title: 'Stat Missing', async setTitle() {} },
    { id: 'v3-broken', defaultEnvironmentId: 'env-broken', title: 'Broken', async setTitle() {} },
  ]
  const fallbackRegistry = {
    list: () => records,
    async create() { throw new Error('unexpected create') },
    async delete() { return true },
    environments: {
      mainDirectory(id) {
        if (id === 'env-present') return presentDir
        if (id === 'env-missing') return missingDir
        throw new Error('environment unknown')
      },
    },
  }
  const ctx = new Context()
  try {
    await ctx.plugin(TuiWorkspaceRuntime)
    ctx.provide('workspaceRegistry', fallbackRegistry)
    assert.deepEqual((await listRegistryWorkspaces(ctx.tuiWorkspaces)).map(entry => [entry.path, entry.present]), [
      [presentDir, true],
      [missingDir, false],
    ])
  } finally {
    await ctx.fiber.dispose()
    rmSync(statRoot, { recursive: true, force: true })
  }
}

const plugin = readFileSync(new URL('../src/dsh-adapter/plugin.ts', import.meta.url), 'utf8')
const workspaceAdapter = readFileSync(new URL('../src/dsh-adapter/workspace.ts', import.meta.url), 'utf8')
const channelFiles = Object.fromEntries([
  'channel.ts',
  'channel/session-resume.ts',
  'channel/session-rewind.ts',
  'channel/session-fork.ts',
  'channel/session-tree-actions.ts',
  'channel/session-live-adoption.ts',
  'channel/background-action.ts',
  'channel/agent-view-projection.ts',
].map(path => [path, readFileSync(new URL(`../src/dsh-adapter/${path}`, import.meta.url), 'utf8')]))
const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
// Ownership resolves through the session's OWN header cwd, exactly like the
// `cwd:` handed to `createChannel`. Attaching a resumed session to the LAUNCH
// directory instead accounts one session in two workspaces whenever the launch
// directory is an ancestor of the session's (`~/projects` vs
// `~/projects/app`); the durable ledger then rejects the next boot with
// "session ... is accounted by both workspace ...". Pin the source expression
// because the failure only surfaces one boot later, in another process.
assert.match(
  workspaceAdapter,
  /const ownershipCwd = launch\.headerCwd \?\? launch\.launchDirectory \?\? launch\.fallbackCwd/,
  'startup ownership prefers the resumed session header cwd, then the resolved startup directory, then the fallback',
)
assert.match(
  plugin,
  /attachLaunchWorkspaceSession\(ctx, \{[\s\S]{0,400}headerCwd: agent\.session\.header\.cwd[\s\S]{0,400}launchDirectory,/,
  'startup attaches both newly-created and resumed sessions through the launch helper and passes the resolved startup directory',
)
assert.match(
  plugin,
  /takeOpened\(opened, startupMeta\.cwd\)/,
  'attachDsh startup syncs launch folders for the resolved startup directory, not the initial meta guess',
)
assert.doesNotMatch(
  plugin,
  /await attachSessionToWorkspace\(ctx, meta\.cwd, agent\.session\.id\)/,
  'startup must never account a session in the launch directory workspace',
)
assert.doesNotMatch(plugin, /if \(created\)/, 'startup attachment must not skip resumed legacy sessions')
// The launch-time --resume path mounts the log before the mount publisher is
// even installed (`startSessionMountHeartbeat` runs later in `apply`), and the
// publisher never refuses a mount — it publishes the set. So the reservation,
// taken before any await, is the only thing standing between two terminals
// doing `--resume <same id>` and a corrupted transcript. Pin the seam, not the
// prose.
const claimAt = plugin.indexOf('reserveMount(requestedSessionId)')
const claimRefusalAt = plugin.indexOf('if (!reserved.ok)')
const resumeAt = plugin.indexOf('await ctx.agents.resume(')
assert.ok(claimAt >= 0, 'the launch-time --resume path reserves the session mount')
assert.ok(claimRefusalAt > claimAt, 'a refused launch-time reservation is handled, not ignored')
assert.ok(resumeAt > claimRefusalAt, 'the reservation and its refusal precede the resume it guards')
assert.match(
  plugin,
  /reservation\.abandon\(\)/,
  'a launch-time resume that fails gives its reservation back instead of leaving a phantom holder',
)
assert.match(
  plugin,
  /reservation\.settle\(\)/,
  'a launch-time resume that succeeds hands the session to the agent registry',
)
assert.equal(
  [...Object.values(channelFiles).join('\n').matchAll(/await attachSessionToWorkspace\(ctx, (?:state\.cwd|targetCwd|deps\.cwd\(\)|handle\.agent\.session\.header\.cwd \?\? state\.cwd|sourceCwd), (?:SessionId\(sessionId\)|childId|sessionId)\)/g)].length,
  4,
  '/resume, /new and agent-view background paths attach ownership across extracted actions',
)
for (const [path, args] of [
  ['channel/session-fork.ts', 'state.cwd, detached.handle.agent.session'],
  ['channel/session-rewind.ts', 'state.cwd, dshHandleOf(candidate).agent.session'],
  ['channel/session-tree-actions.ts', 'sourceCwd, dshHandleOf(candidate).agent.session'],
]) {
  const calls = channelFiles[path].match(/await attachForkToWorkspace\([^\n]+/g)
  assert.deepEqual(calls, [`await attachForkToWorkspace(ctx, ${args})`], `${path} attaches its child session once`)
}
for (const id of ['storage', 'storage-json', 'storage-domain', 'workspace']) {
  assert.match(patch, new RegExp(`- id: dsh-tui-${id}\\n`), `profile patch mounts scoped dsh-tui-${id}`)
  assert.match(
    patch,
    new RegExp(`dsh-tui-${id}[\\s\\S]{0,260}entry\\.options\\.id === '${id}'`),
    `scoped dsh-tui-${id} yields to the official ${id} row`,
  )
}
assert.match(patch, /root: !!js dshHomePath\('storages'\)/)
assert.match(
  patch,
  /- id: dsh-tui\n\s+name: '@deepseek-harness-tui\/dsh-tui'\n[\s\S]{0,240}inject: \[[^\]]*\bworkspaceRegistry\b[^\]]*\]/,
  'profile waits for WorkspaceRegistry before the TUI creates its startup session',
)

console.log('verify-workspace-attachment: OK')
