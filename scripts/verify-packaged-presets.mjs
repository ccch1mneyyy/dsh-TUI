import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensurePackagedPresets, packagedPresetRoot, retireRemovedPackagedPresets } from '../lib/types/dsh-adapter/packaged-presets.js'
import { PRESET_FALLBACKS } from '../lib/types/preset-migration.js'

const workspace = new URL('..', import.meta.url)
const packagedRoot = join(fileURLToPath(workspace), 'presets')
const temporary = await mkdtemp(join(tmpdir(), 'dsh-tui-presets-'))
const OWNER = '@deepseek-harness-tui/dsh-tui'
const removedPreset = Object.keys(PRESET_FALLBACKS)[0]
assert.ok(removedPreset !== undefined, 'the migration table has a removed preset')

try {
  assert.equal(packagedPresetRoot(), packagedRoot)
  // No packaged preset directories remain: only non-preset files (winbash.mjs)
  // may live under presets/.
  const emptyHome = join(temporary, 'empty-home')
  assert.deepEqual(ensurePackagedPresets({ dshHome: emptyHome, sourceRoot: packagedRoot }), [])

  // Install/current/conflict/update remain covered with a synthetic packaged
  // preset (the source root is injectable).
  const syntheticRoot = join(temporary, 'synthetic')
  await mkdir(join(syntheticRoot, 'demo'), { recursive: true })
  await writeFile(join(syntheticRoot, 'demo', 'agent.cordis.yml'), '- id: fixture\n')
  await writeFile(join(syntheticRoot, 'demo', '.dsh-tui-managed.json'), `${JSON.stringify({
    owner: OWNER, preset: 'demo', revision: 'demo-v1',
  }, null, 2)}\n`)
  const dshHome = join(temporary, 'home')
  assert.deepEqual(ensurePackagedPresets({ dshHome, sourceRoot: syntheticRoot }), [
    { id: 'demo', status: 'installed' },
  ])
  assert.deepEqual(ensurePackagedPresets({ dshHome, sourceRoot: syntheticRoot }), [
    { id: 'demo', status: 'current' },
  ])
  const conflictingHome = join(temporary, 'conflicting-home')
  const conflictingPreset = join(conflictingHome, '.agent-presets', 'demo')
  await mkdir(conflictingPreset, { recursive: true })
  await writeFile(join(conflictingPreset, 'keep.txt'), 'user-owned\n')
  assert.deepEqual(ensurePackagedPresets({ dshHome: conflictingHome, sourceRoot: syntheticRoot }), [
    { id: 'demo', status: 'conflict' },
  ])
  assert.equal(await readFile(join(conflictingPreset, 'keep.txt'), 'utf8'), 'user-owned\n')
  const nextRoot = join(temporary, 'next')
  await cp(syntheticRoot, nextRoot, { recursive: true })
  const markerPath = join(nextRoot, 'demo', '.dsh-tui-managed.json')
  const marker = JSON.parse(await readFile(markerPath, 'utf8'))
  marker.revision = `${marker.revision}-test-update`
  await writeFile(markerPath, `${JSON.stringify(marker, null, 2)}\n`)
  assert.deepEqual(ensurePackagedPresets({ dshHome, sourceRoot: nextRoot }), [
    { id: 'demo', status: 'updated' },
  ])
  assert.equal(JSON.parse(await readFile(join(dshHome, '.agent-presets', 'demo', '.dsh-tui-managed.json'), 'utf8')).revision, marker.revision)

  // Legacy managed copies of removed packaged presets are retired out of the
  // user preset root, so a legacy roster no longer supplies the removed id.
  const managedHome = join(temporary, 'managed-home')
  const managedSource = join(managedHome, '.agent-presets', removedPreset)
  const retiredTarget = join(managedHome, '.dsh-tui-retired-presets', removedPreset)
  const managedMarker = `${JSON.stringify({ owner: OWNER, preset: removedPreset, revision: 'test-v1' }, null, 2)}\n`
  await mkdir(managedSource, { recursive: true })
  await writeFile(join(managedSource, 'agent.cordis.yml'), 'preset: removed\n')
  await writeFile(join(managedSource, '.dsh-tui-managed.json'), managedMarker)
  assert.deepEqual(retireRemovedPackagedPresets({ dshHome: managedHome }), [
    { id: removedPreset, status: 'retired', path: retiredTarget },
  ])
  assert.equal(existsSync(managedSource), false, 'the removed preset leaves the discovered user root')
  assert.equal(await readFile(join(retiredTarget, 'agent.cordis.yml'), 'utf8'), 'preset: removed\n')
  assert.deepEqual(retireRemovedPackagedPresets({ dshHome: managedHome }), [])

  // A second managed copy backs up beside the first instead of overwriting it.
  await mkdir(managedSource, { recursive: true })
  await writeFile(join(managedSource, 'agent.cordis.yml'), 'preset: removed-again\n')
  await writeFile(join(managedSource, '.dsh-tui-managed.json'), managedMarker)
  const secondBackup = retireRemovedPackagedPresets({ dshHome: managedHome })
  assert.equal(secondBackup.length, 1)
  assert.equal(secondBackup[0].id, removedPreset)
  assert.equal(secondBackup[0].status, 'retired')
  assert.ok(secondBackup[0].path !== retiredTarget && secondBackup[0].path.startsWith(join(managedHome, '.dsh-tui-retired-presets')))
  assert.equal(existsSync(managedSource), false)
  assert.equal(await readFile(join(retiredTarget, 'agent.cordis.yml'), 'utf8'), 'preset: removed\n')
  assert.equal(await readFile(join(secondBackup[0].path, 'agent.cordis.yml'), 'utf8'), 'preset: removed-again\n')

  // An unmanaged user directory keeping the id is user-owned: leave it alone.
  const unmanagedHome = join(temporary, 'unmanaged-home')
  const unmanagedPreset = join(unmanagedHome, '.agent-presets', removedPreset)
  await mkdir(unmanagedPreset, { recursive: true })
  await writeFile(join(unmanagedPreset, 'keep.txt'), 'user-owned\n')
  assert.deepEqual(retireRemovedPackagedPresets({ dshHome: unmanagedHome }), [
    { id: removedPreset, status: 'preserved' },
  ])
  assert.equal(await readFile(join(unmanagedPreset, 'keep.txt'), 'utf8'), 'user-owned\n')
  assert.equal(existsSync(join(unmanagedHome, '.dsh-tui-retired-presets')), false)
} finally {
  await rm(temporary, { recursive: true, force: true })
}

console.log('packaged presets OK (empty root, install/update synthetic, retire managed copy, preserve unmanaged)')
