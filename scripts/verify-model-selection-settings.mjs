/** Native profile ownership and the policy actually written to each fresh session. */
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { Loader } from '@deepseek-ai/cordis-plugin-loader'
import { mountRootInclude, recomposeProfile } from '@deepseek-ai/dsh-app-boot'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createSession, SessionData } from './lib/dsh-runtime.mjs'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { parse } from 'yaml'

const root = resolve(import.meta.dirname, '..')
const packageName = '@deepseek-harness-tui/dsh-tui'
const settings = '@deepseek-ai/dsh-tool-subagent/model-selection-settings'
const groupId = 'dsh-tui-model-selection-defaults'
const scopedId = 'dsh-tui-subagent-model-selection-settings'
const officialId = 'subagent-model-selection-settings'
const rows = parse(await readFile(join(root, 'cordis.patch.yml'), 'utf8'), { logLevel: 'silent' }).flatMap(patch => patch.insert ?? [])
const group = rows.find(row => row.id === groupId)
const scoped = group?.config.find(row => row.id === scopedId) ?? rows.find(row => row.id === scopedId)
assert.equal(scoped.name, settings)
const child = { ...scoped, disabled: { __jsExpr: scoped.disabled } }
const defaults = group ? { ...group, config: [child] } : child
const policy = model => ({ enabled: true, allowedModels: [{ provider: 'test', model }] })
const configure = model => ({ id: scopedId, name: settings, config: policy(model) })
const official = { id: officialId, name: settings, config: policy('official') }
const active = { ...official, disabled: { __jsExpr: "(ctx.get('settingsCalls').push(ctx[Symbol.for('cordis.entry')].options.id), false)" } }
const disabled = { ...official, disabled: { __jsExpr: 'true' } }
let hasSettings = true
try { createRequire(import.meta.url).resolve(settings) } catch (reason) {
  if (!['ERR_PACKAGE_PATH_NOT_EXPORTED', 'MODULE_NOT_FOUND'].includes(reason.code)) throw reason
  hasSettings = false
}
const plugin = hasSettings ? (await import(settings)).default : undefined
// From 0.2.3 the service is a live setting: `allowedRoutes()` is read at each
// delegation and no `subagent/model-selection-policy` event is written.
const livePolicy = typeof plugin?.prototype?.allowedRoutes === 'function'
/** The policy the mounted service currently grants, in the pre-0.2.3 `current()` shape. */
function grantedPolicy(service) {
  if (service === undefined || !livePolicy) return service?.current()
  const allowedModels = service.allowedRoutes()
  return allowedModels === undefined ? { enabled: false, allowedModels: [] } : { enabled: true, allowedModels }
}

async function scenario(label, stages, legacy = false, watchConfig) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-tui-model-settings-'))
  const file = join(directory, 'cordis.yml')
  const modules = join(directory, 'node_modules')
  const ctx = new Context()
  try {
    await writeFile(file, '[]\n')
    const bundle = join(modules, packageName)
    await mkdir(bundle, { recursive: true })
    await copyFile(join(root, 'package.json'), join(bundle, 'package.json'))
    if (group) {
      await symlink(join(root, 'lib'), join(bundle, 'lib'), 'junction')
    }
    if (legacy) {
      const previous = join(modules, '@deepseek-ai', 'dsh-tool-subagent')
      await mkdir(previous, { recursive: true })
      await writeFile(join(previous, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-tool-subagent', exports: { '.': './index.js' } }))
    } else {
      // Link each package by its real path: pnpm's relative package links do not
      // resolve through a junction to the whole scope on Windows.
      const scope = join(root, 'node_modules', '@deepseek-ai')
      await mkdir(join(modules, '@deepseek-ai'), { recursive: true })
      for (const name of await readdir(scope)) {
        await symlink(await realpath(join(scope, name)), join(modules, '@deepseek-ai', name), 'junction')
      }
    }
    ctx.baseUrl = pathToFileURL(file).href
    ctx.provide('sessions', {})
    const calls = []
    ctx.provide('settingsCalls', calls)
    await ctx.plugin(Loader)
    // 0.2.3+ the projection registry waits on sessionData.
    if (SessionData !== undefined) await ctx.plugin(SessionData)
    await ctx.plugin(SessionProjectionRegistry)
    let applyFromFile
    if (watchConfig) {
      const watched = join(directory, 'cordis.patch.json')
      let nextWrite
      await watchConfig(ctx, watched, { awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 20 } }, async () => {
        const request = nextWrite
        if (!request) return
        try {
          const bytes = await readFile(watched, 'utf8')
          if (bytes !== request.bytes) return
          request.resolve(await recomposeProfile(ctx, JSON.parse(bytes), 'settings-test'))
        } catch (error) { request.reject(error) }
      })
      applyFromFile = async patches => {
        const done = Promise.withResolvers()
        nextWrite = { ...done, bytes: JSON.stringify(patches) }
        const timeout = setTimeout(() => done.reject(new Error('timed out watching ' + watched)), 15_000)
        try {
          const [, outcome] = await Promise.all([writeFile(watched, nextWrite.bytes), done.promise])
          return outcome
        } finally {
          clearTimeout(timeout)
          nextWrite = undefined
        }
      }
    }
    const counts = []
    let releaseGate
    for (const [i, [entries, overrides, expected, expectedStates]] of stages.entries()) {
      const step = label + '-' + i
      const patches = [{ insert: entries }, ...overrides]
      if (i === 0) {
        await mountRootInclude(ctx, file, patches, undefined, 'settings-test')
      } else if (entries === 'provide') {
        releaseGate = ctx.provide('settingsTestGate', {})
      } else if (entries === 'revoke') {
        await releaseGate()
      } else if (entries === 'remove' || entries === 'disable') {
        const row = [...ctx.loader.entries()].find(e => e.options.id === officialId)
        if (entries === 'remove') row.parent.tree.remove(officialId)
        else await row.parent.tree.update(officialId, { disabled: true })
      } else {
        const update = applyFromFile ? await applyFromFile(patches) : await recomposeProfile(ctx, patches, 'settings-test')
        assert.deepEqual(update.warnings, [], step)
      }
      await ctx.loader.await()
      const owners = plugin ? [...(ctx.registry.get(plugin)?.fibers ?? [])] : []
      const waiting = expected === 'PENDING' || expected === 'FAILED'
      const states = expectedStates ?? (expected === null ? [] : [expected === 'PENDING' ? 0 : expected === 'FAILED' ? 3 : 2])
      assert.deepEqual(owners.map(fiber => fiber.state).sort(), states, step)
      assert.deepEqual([...ctx.loader.entries()].filter(row => row.fiber?.state === 3).map(row => row.options.id),
        expected === 'FAILED' ? [officialId] : [], step)
      assert.deepEqual(grantedPolicy(ctx.get('subagentModelSelection')), expected === null || waiting ? undefined
        : expected ? policy(expected) : { enabled: false, allowedModels: [] }, step)
      const session = createSession(SessionId(step), undefined, undefined, undefined, ctx.get('sessionData'))
      await ctx.parallel('agent/created', { agent: { session } })
      const events = session.snapshotEvents().filter(item => item.type === 'subagent/model-selection-policy')
      assert.deepEqual(events.map(item => item.data.allowedModels), expected && !waiting && !livePolicy ? [policy(expected).allowedModels] : [], step)
      assert.ok(calls.every(id => id === officialId), step + ': expression evaluated under another entry')
      counts.push(calls.length)
    }
    return counts
  } finally {
    await ctx.fiber.dispose()
    await rm(directory, { recursive: true, force: true })
  }
}

await scenario('missing-export', [[[defaults], [], null]], true)
if (plugin) {
  await scenario('profile', [
    [[defaults], [configure('a')], 'a'], [[defaults], [configure('b')], 'b'],
    [[defaults, active], [configure('b')], 'official'], [[defaults, active], [configure('c')], 'official'],
    [[defaults, disabled], [configure('c')], 'c'], [[official, defaults], [configure('d')], 'official'],
    [[defaults], [configure('d')], 'd'], [[defaults], [{ ...configure('e'), disabled: true }], null],
    [[official, defaults], [{ ...configure('e'), disabled: true }], 'official'],
    [[defaults, disabled], [{ ...configure('e'), disabled: true }], null],
    [[defaults], [configure('f')], 'f'], [[], [], null], [[defaults], [], ''],
  ])
  for (const edit of ['remove', 'disable']) {
    await scenario('live-' + edit, [[[official, defaults], [configure('latest')], 'official'], [edit, [], 'latest']])
  }
  if (process.env.DSH_REQUIRE_ALPHA_BASELINE === '1') {
    assert.ok(process.env.DSH_HARNESS_SOURCE_ROOT, 'the required host-source checkout must exist')
    const watcher = resolve(process.env.DSH_HARNESS_SOURCE_ROOT, 'packages/boot/hmr/src/watch-config.ts')
    const { watchConfig } = await import(pathToFileURL(watcher).href)
    await scenario('watched-profile', [
      [[defaults], [configure('local')], 'local'],
      [[defaults, active], [configure('local')], 'official'],
      [[defaults, disabled], [configure('updated')], 'updated'],
      [[defaults], [configure('restored')], 'restored'],
    ], false, watchConfig)
    console.log('watched-profile OK (3 filesystem changes, new session policy after each)')
  }
  await scenario('same-id-different-name', [
    [[defaults, { id: officialId, name: 'cordis:group', group: true, config: [] }], [configure('custom')], 'custom'],
  ])
  await scenario('same-name-different-id', [
    [[defaults, { ...official, id: 'unrelated-settings', inject: ['settingsTestGate'] }], [configure('unrelated')], 'unrelated', [0, 2]],
  ])
  await scenario('pending-official', [
    [[defaults, { ...official, inject: ['settingsTestGate'] }], [], 'PENDING'],
    ['provide', [], 'official'], ['revoke', [], 'PENDING'], ['remove', [], ''],
  ])
  await scenario('invalid-official', [
    [[defaults, { ...official, config: { enabled: true, allowedModels: [{ provider: '', model: '' }] } }], [], 'FAILED'],
    ['remove', [], ''],
  ])
  const sequence = entries => [[entries, [], 'official'], [entries, [], 'official']]
  const ordinary = await scenario('native-expression', sequence([active]))
  const composed = await scenario('composed-expression', sequence([defaults, active]))
  assert.deepEqual(composed, ordinary, 'the fallback must not evaluate user expressions a second time')
}
