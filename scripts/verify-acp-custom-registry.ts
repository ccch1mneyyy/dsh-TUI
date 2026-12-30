/**
 * Track 2 regression suite: custom ACP store validation & atomic persistence,
 * Stage 1 hostEntryRoute admission, lazy backend-registry dynamic registration
 * & cache invalidation, entry.cwd wrapping, terminalHandoff suspension/mutex,
 * composition-root CustomAcpManagerHost wiring, and launcher --help output.
 *
 * Run: pnpm exec tsx scripts/verify-acp-custom-registry.ts
 */
import fakeHome from './lib/fake-home.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { ACP_BUILTIN_PRESET_IDS, type CustomAcpBackendInput } from '../src/adapter/ports/acp-backends.js'
import {
  ACP_BACKENDS_SCHEMA_VERSION,
  acpBackendsFilePath,
  isReservedCustomAcpId,
  readCustomAcpBackendIds,
  readCustomAcpBackends,
  removeCustomAcpBackend,
  saveCustomAcpBackend,
  validateCustomAcpBackend,
  writeCustomAcpBackends,
} from '../src/acpBackendsStore.js'
import { configuredBackend, entryKernel } from '../src/hostEntryRoute.js'
import { kernelEntriesOf } from '../src/components/kernelCatalog.js'
import { BUILTIN_BACKEND_IDS, type KernelBackendId } from '../src/kernelPrefs.js'
import {
  buildTerminalHandoffEnv,
  resolveTerminalHandoffSpawn,
  runTerminalHandoff,
} from '../src/utils/terminalHandoff.js'
import instances from '../src/ink/instances.js'
import type Ink from '../src/ink/ink.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = mkdtempSync(join(tmpdir(), 'verify-acp-custom-registry-'))
process.on('exit', () => {
  rmSync(tmp, { recursive: true, force: true })
  rmSync(fakeHome, { recursive: true, force: true })
})

let passed = 0
const check = (label: string, ok: boolean, detail?: unknown): void => {
  assert.ok(ok, detail === undefined ? label : `${label}: ${JSON.stringify(detail)}`)
  passed += 1
  console.log(`PASS ${label}`)
}

const throws = (fn: () => unknown): boolean => {
  try {
    fn()
    return false
  } catch {
    return true
  }
}

// ── 1. acpBackendsStore validation & atomic persistence ───────────────────────
{
  const storeDir = join(tmp, 'store')
  const storeFile = join(storeDir, 'acp-backends.json')
  const warnings: string[] = []
  const warn = (message: string): void => { warnings.push(message) }

  check('missing store file returns empty list with no warnings',
    readCustomAcpBackends(storeFile, warn).length === 0 && warnings.length === 0)

  // Invalid ids
  for (const badId of ['', '   ', 'BadId', 'has:colon', 'a/b', '..agent', 'a_b', 'x'.repeat(33), 'bad\0id']) {
    const res = validateCustomAcpBackend({ id: badId, label: 'Test', command: 'node', args: [] })
    check(`store rejects invalid id ${JSON.stringify(badId)}`, !res.ok)
  }

  // Reserved built-in & ACP preset ids
  for (const reserved of [...BUILTIN_BACKEND_IDS, ...ACP_BUILTIN_PRESET_IDS]) {
    const res = validateCustomAcpBackend({ id: reserved, label: 'Reserved', command: 'node', args: [] })
    check(`store rejects reserved id "${reserved}"`, !res.ok && isReservedCustomAcpId(reserved))
  }

  // Missing / invalid required fields & NUL bytes in every string field
  const badPayloads: readonly [string, unknown][] = [
    ['non-object entry', 'not-an-object'],
    ['empty label', { id: 'valid-a', label: '   ', command: 'node', args: [] }],
    ['empty command', { id: 'valid-a', label: 'A', command: '   ', args: [] }],
    ['non-array args', { id: 'valid-a', label: 'A', command: 'node', args: '--acp' }],
    ['non-string arg element', { id: 'valid-a', label: 'A', command: 'node', args: [123] }],
    ['non-object env (array)', { id: 'valid-a', label: 'A', command: 'node', args: [], env: ['A=1'] }],
    ['env key with "="', { id: 'valid-a', label: 'A', command: 'node', args: [], env: { 'A=B': '1' } }],
    ['env empty key', { id: 'valid-a', label: 'A', command: 'node', args: [], env: { '': '1' } }],
    ['NUL in label', { id: 'valid-a', label: 'A\0B', command: 'node', args: [] }],
    ['NUL in shortLabel', { id: 'valid-a', label: 'A', shortLabel: 'S\0L', command: 'node', args: [] }],
    ['NUL in command', { id: 'valid-a', label: 'A', command: 'node\0', args: [] }],
    ['NUL in args', { id: 'valid-a', label: 'A', command: 'node', args: ['ok', 'bad\0arg'] }],
    ['NUL in env key', { id: 'valid-a', label: 'A', command: 'node', args: [], env: { 'BAD\0K': '1' } }],
    ['NUL in env value', { id: 'valid-a', label: 'A', command: 'node', args: [], env: { OK: 'v\0x' } }],
    ['NUL in cwd', { id: 'valid-a', label: 'A', command: 'node', args: [], cwd: '/tmp/\0dir' }],
    ['NUL in versionArgs', { id: 'valid-a', label: 'A', command: 'node', args: [], versionArgs: ['--ver\0'] }],
    ['NUL in hint', { id: 'valid-a', label: 'A', command: 'node', args: [], hint: 'install\0now' }],
  ]
  for (const [name, payload] of badPayloads) {
    const res = validateCustomAcpBackend(payload)
    check(`store rejects ${name}`, !res.ok)
  }

  // Non-string env values are filtered out while valid string values survive
  const filtered = validateCustomAcpBackend({
    id: 'custom-filter',
    label: 'Filter Test',
    command: 'node',
    args: ['--acp'],
    env: { GOOD: 'yes', NUM: 42, NIL: null, BOOL: true } as unknown as Record<string, string>,
  })
  check('store filters non-string env values and keeps string entries',
    filtered.ok && JSON.stringify(filtered.entry.env) === JSON.stringify({ GOOD: 'yes' }), filtered)

  // Valid persistence round-trip & atomic temp-file cleanup
  const entryA: CustomAcpBackendInput = {
    id: 'custom-alpha',
    label: 'Custom Alpha (ACP)',
    shortLabel: 'Alpha',
    command: process.execPath,
    args: ['--version'],
    env: { ACP_MODE: '1' },
    cwd: storeDir,
    versionArgs: ['--version'],
    hint: 'Install Custom Alpha CLI',
  }
  const savedA = saveCustomAcpBackend(entryA, storeFile, warn)
  check('saveCustomAcpBackend persists valid entry', savedA.ok && existsSync(storeFile), savedA)

  const diskRaw = JSON.parse(readFileSync(storeFile, 'utf8')) as { version: number; backends: unknown[] }
  check('persisted file has schema version 1 and no leftover temp files',
    diskRaw.version === ACP_BACKENDS_SCHEMA_VERSION
      && diskRaw.backends.length === 1
      && readdirSync(storeDir).every(name => !name.endsWith('.tmp')),
    readdirSync(storeDir))

  const readBack = readCustomAcpBackends(storeFile, warn)
  check('re-read entry matches saved fields identically',
    readBack.length === 1 && JSON.stringify(readBack[0]) === JSON.stringify(savedA.ok ? savedA.entry : null),
    readBack)

  // Upsert updates in place without duplicating; second entry appends
  const savedA2 = saveCustomAcpBackend({ ...entryA, label: 'Custom Alpha v2' }, storeFile, warn)
  const savedB = saveCustomAcpBackend({ id: 'custom-beta', label: 'Beta', command: 'beta-acp', args: [] }, storeFile, warn)
  const afterUpsert = readCustomAcpBackends(storeFile, warn)
  check('saveCustomAcpBackend updates existing id in place and appends new id',
    savedA2.ok && savedB.ok
      && afterUpsert.map(e => `${e.id}:${e.label}`).join(',') === 'custom-alpha:Custom Alpha v2,custom-beta:Beta',
    afterUpsert)

  // writeCustomAcpBackends refuses duplicate ids without clobbering disk
  const dupWrite = writeCustomAcpBackends([
    { id: 'dup-id', label: 'One', command: 'one', args: [] },
    { id: 'dup-id', label: 'Two', command: 'two', args: [] },
  ], storeFile, warn)
  check('writeCustomAcpBackends rejects duplicate ids without clobbering existing store',
    !dupWrite.ok && readCustomAcpBackendIds(storeFile, warn).join(',') === 'custom-alpha,custom-beta',
    dupWrite)

  // removeCustomAcpBackend
  check('removeCustomAcpBackend removes existing id and returns false for unknown id',
    removeCustomAcpBackend('custom-alpha', storeFile, warn) === true
      && removeCustomAcpBackend('does-not-exist', storeFile, warn) === false
      && readCustomAcpBackendIds(storeFile, warn).join(',') === 'custom-beta')

  // Hand-edited JSON with duplicate id & invalid entry skips bad rows with warnings
  const mixedFile = join(tmp, 'mixed-acp-backends.json')
  writeFileSync(mixedFile, JSON.stringify({
    version: 1,
    backends: [
      { id: 'dsh', label: 'Hijack', command: 'bad', args: [] },
      { id: 'kept-one', label: 'Kept One', command: 'node', args: [] },
      { id: 'kept-one', label: 'Duplicate', command: 'node', args: [] },
      { id: 'bad-null', label: 'Null\0Byte', command: 'node', args: [] },
    ],
  }))
  const mixedWarnings: string[] = []
  const mixedEntries = readCustomAcpBackends(mixedFile, m => mixedWarnings.push(m))
  check('hand-edited store rejects reserved/duplicate/NUL entries with warnings while keeping valid entry',
    mixedEntries.length === 1 && mixedEntries[0]?.id === 'kept-one' && mixedWarnings.length === 3,
    { mixedEntries, mixedWarnings })

  // Corrupt JSON fails closed on read, save, and remove without clobbering disk
  const corruptFile = join(tmp, 'corrupt-acp-backends.json')
  const corruptRaw = '{ not valid json'
  writeFileSync(corruptFile, corruptRaw)
  const corruptWarnings: string[] = []
  const corruptRead = readCustomAcpBackends(corruptFile, m => corruptWarnings.push(m))
  const corruptSave = saveCustomAcpBackend({ id: 'fresh-one', label: 'Fresh', command: 'node', args: [] }, corruptFile, m => corruptWarnings.push(m))
  const corruptRemove = removeCustomAcpBackend('fresh-one', corruptFile, m => corruptWarnings.push(m))
  check('corrupt JSON fails closed on read/save/remove with warning and preserves file untouched',
    corruptRead.length === 0
      && !corruptSave.ok
      && corruptRemove === false
      && corruptWarnings.length >= 1
      && readFileSync(corruptFile, 'utf8') === corruptRaw,
    { corruptRead, corruptSave, corruptRemove, corruptWarnings })

  // Unsupported schema version fails closed
  const futureFile = join(tmp, 'future-acp-backends.json')
  writeFileSync(futureFile, JSON.stringify({ version: 99, backends: [{ id: 'x-acp', label: 'X', command: 'node', args: [] }] }))
  const futureWarnings: string[] = []
  check('unsupported schema version fails closed with warning',
    readCustomAcpBackends(futureFile, m => futureWarnings.push(m)).length === 0 && futureWarnings.length === 1,
    futureWarnings)
}

// ── 2. hostEntryRoute Stage 1 (BEFORE importing backend-registry) ─────────────
// Seed fake-home `~/.dsh-tui/acp-backends.json` BEFORE importing backend-registry
// so both Stage 1 default path and backend-registry startup sync see it!
const bootCustomId = 'boot-custom-acp'
const fakeHomeStore = acpBackendsFilePath()
{
  const savedBoot = saveCustomAcpBackend({
    id: bootCustomId,
    label: 'Boot Custom ACP',
    shortLabel: 'BootACP',
    command: process.execPath,
    args: ['--version'],
  }, fakeHomeStore)
  assert.ok(savedBoot.ok, 'seeding fake-home acp-backends.json must succeed')

  const absentMemory = join(tmp, 'absent-kernel.json')
  const bootMemory = join(tmp, 'boot-kernel.json')
  writeFileSync(bootMemory, JSON.stringify({ backend: bootCustomId }))
  const patchFile = join(tmp, 'stage1.patch.yml')

  for (const preset of ACP_BUILTIN_PRESET_IDS) {
    check(`Stage 1 entryKernel admits built-in ACP preset ${preset}`,
      entryKernel({ DSH_TUI_BACKEND: preset }, { memoryFile: absentMemory }) === preset)
  }
  check('Stage 1 entryKernel admits configured custom ACP id from default store path via DSH_TUI_BACKEND',
    entryKernel({ DSH_TUI_BACKEND: bootCustomId }, { memoryFile: absentMemory }) === bootCustomId)
  check('Stage 1 entryKernel admits configured custom ACP id via kernel.json',
    entryKernel({}, { memoryFile: bootMemory }) === bootCustomId)

  writeFileSync(patchFile, `- id: dsh-tui\n  config:\n    backend: ${bootCustomId}\n`)
  check('Stage 1 configuredBackend admits configured custom ACP id in patch file',
    configuredBackend('test-profile', patchFile) === bootCustomId)

  check('Stage 1 still falls back to dsh for unregistered ghost-backend',
    entryKernel({ DSH_TUI_BACKEND: 'ghost-backend' }, { memoryFile: bootMemory }) === 'dsh')
  writeFileSync(patchFile, '- id: dsh-tui\n  config:\n    backend: ghost-backend\n')
  check('Stage 1 configuredBackend returns undefined for unregistered ghost-backend',
    configuredBackend('test-profile', patchFile) === undefined)

  // Corrupt custom store fails closed in Stage 1 while built-in ACP presets still work
  const corruptStage1Store = join(tmp, 'corrupt-stage1.json')
  writeFileSync(corruptStage1Store, '{ broken')
  check('Stage 1 with corrupt acp-backends.json fails closed for custom id but still admits built-in ACP presets',
    entryKernel({ DSH_TUI_BACKEND: bootCustomId }, { memoryFile: absentMemory, customAcpFile: corruptStage1Store }) === 'dsh'
      && entryKernel({ DSH_TUI_BACKEND: 'acp-agy' }, { memoryFile: absentMemory, customAcpFile: corruptStage1Store }) === 'acp-agy')
}

// ── 3. backend-registry lazy startup sync, upsert/unregister/sync, cwd wrap ──
{
  // Subprocess proof of pure laziness: importing backend-registry synchronously
  // registers the custom ACP backend from `~/.dsh-tui/acp-backends.json` WITHOUT
  // importing `src/backends/acp/backend.ts` or `src/backends/acp/index.ts`.
  const lazyProbeScript = join(tmp, 'lazy-probe.mts')
  writeFileSync(lazyProbeScript, `
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
const loadedUrls: string[] = []
registerHooks({
  resolve(specifier, context, nextResolve) {
    const res = nextResolve(specifier, context)
    loadedUrls.push(res.url)
    return res
  },
})
const reg = await import(${JSON.stringify(new URL('../src/runtime/backendRegistry.ts', import.meta.url).href)})
const entry = reg.getBackend(${JSON.stringify(bootCustomId)})
const offered = reg.listOfferedBackends().some(e => e.id === ${JSON.stringify(bootCustomId)})
const parsed = reg.parseBackendChoice(${JSON.stringify(bootCustomId)})
const acpImplLoaded = loadedUrls.some(u => u.includes('/backends/acp/backend') || u.includes('/backends/acp/index') || u.includes('/backends/acp/session'))
console.log(JSON.stringify({
  found: entry !== undefined,
  acp: entry?.acp,
  custom: entry?.custom,
  offered,
  parsed,
  acpImplLoaded,
}))
`)
  const lazyRun = spawnSync(process.execPath, ['--import', 'tsx/esm', lazyProbeScript], {
    cwd: ROOT,
    env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome },
    encoding: 'utf8',
  })
  assert.equal(lazyRun.status, 0, `lazy probe subprocess failed: ${lazyRun.stderr}`)
  const lazyReport = JSON.parse(lazyRun.stdout.trim()) as {
    found: boolean
    acp?: boolean
    custom?: boolean
    offered: boolean
    parsed?: string
    acpImplLoaded: boolean
  }
  check('backend-registry startup sync registers custom ACP with acp:true, custom:true WITHOUT importing backends/acp implementation',
    lazyReport.found && lazyReport.acp === true && lazyReport.custom === true
      && lazyReport.offered && lazyReport.parsed === bootCustomId && lazyReport.acpImplLoaded === false,
    lazyReport)

  // Now import backend-registry in-process (after Stage 1 checks above)
  const {
    getBackend,
    listBackends,
    listOfferedBackends,
    loadBackend,
    parseBackendChoice,
    syncCustomAcpBackends,
    unregisterCustomAcpBackend,
    upsertCustomAcpBackend,
  } = await import('../src/runtime/backendRegistry.js')

  const bootEntry = getBackend(bootCustomId)
  check('in-process backend-registry seeded boot custom ACP entry from fake home',
    bootEntry?.acp === true && bootEntry.custom === true && parseBackendChoice(bootCustomId) === bootCustomId,
    bootEntry)

  // Built-in ACP presets have acp: true, custom: undefined; dsh/claude/codex have neither
  check('built-in ACP presets carry acp: true (not custom); non-ACP built-ins carry neither',
    ACP_BUILTIN_PRESET_IDS.every(id => getBackend(id)?.acp === true && getBackend(id)?.custom === undefined)
      && BUILTIN_BACKEND_IDS.every(id => getBackend(id)?.acp === undefined && getBackend(id)?.custom === undefined))

  // kernelEntriesOf propagates acp & custom flags
  const kernelRows = kernelEntriesOf(listOfferedBackends())
  const bootKernelRow = kernelRows.find(row => row.id === bootCustomId)
  const presetKernelRow = kernelRows.find(row => row.id === 'acp-agy')
  check('kernelEntriesOf propagates acp and custom flags from registry',
    bootKernelRow?.acp === true && bootKernelRow.custom === true
      && presetKernelRow?.acp === true && presetKernelRow.custom === undefined,
    { bootKernelRow, presetKernelRow })

  // upsertCustomAcpBackend: add + update + cache invalidation + reserved refusal
  const dynamicId = 'dyn-custom-acp'
  const added = upsertCustomAcpBackend({
    id: dynamicId,
    label: 'Dynamic ACP V1',
    shortLabel: 'DynV1',
    command: process.execPath,
    args: ['-e', 'process.exit(0)'],
    versionArgs: ['--version'],
  })
  check('upsertCustomAcpBackend adds entry immediately to listOfferedBackends and parseBackendChoice',
    added.acp === true && added.custom === true
      && listOfferedBackends().some(e => e.id === dynamicId)
      && parseBackendChoice(dynamicId) === dynamicId)

  const loadedV1a = await loadBackend(dynamicId as KernelBackendId)
  const loadedV1b = await loadBackend(dynamicId as KernelBackendId)
  check('loadBackend caches custom ACP backend instance across repeated loads',
    loadedV1a === loadedV1b && loadedV1a.id === dynamicId && loadedV1a.descriptor.label === 'Dynamic ACP V1')

  upsertCustomAcpBackend({
    id: dynamicId,
    label: 'Dynamic ACP V2',
    shortLabel: 'DynV2',
    command: process.execPath,
    args: ['-e', 'process.exit(0)'],
    versionArgs: ['--version'],
  })
  const loadedV2 = await loadBackend(dynamicId as KernelBackendId)
  check('upsertCustomAcpBackend clears cached backend instance so edits take effect immediately',
    loadedV2 !== loadedV1a && loadedV2.descriptor.label === 'Dynamic ACP V2',
    { v1: loadedV1a.descriptor.label, v2: loadedV2.descriptor.label })

  check('upsertCustomAcpBackend refuses built-in and preset ids',
    throws(() => upsertCustomAcpBackend({ id: 'dsh', label: 'Bad', command: 'node', args: [] }))
      && throws(() => upsertCustomAcpBackend({ id: 'claude', label: 'Bad', command: 'node', args: [] }))
      && throws(() => upsertCustomAcpBackend({ id: 'acp-agy', label: 'Bad', command: 'node', args: [] })))

  // entry.cwd wrapping: verify detect() actually runs the child process inside entry.cwd!
  const agentCwdDir = join(tmp, 'agent-cwd-dir')
  const callerCwdDir = join(tmp, 'caller-cwd-dir')
  mkdirSync(agentCwdDir, { recursive: true })
  mkdirSync(callerCwdDir, { recursive: true })
  const cwdMarkerFile = join(tmp, 'observed-cwd.txt')
  const probeScript = join(agentCwdDir, 'fake-acp-cli.mjs')
  writeFileSync(probeScript, `
import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(cwdMarkerFile)}, process.cwd())
console.log('fake-acp 2.4.6')
`)
  const cwdId = 'cwd-wrapped-acp'
  upsertCustomAcpBackend({
    id: cwdId,
    label: 'CWD Wrapped ACP',
    command: process.execPath,
    args: ['fake-acp-cli.mjs'],
    cwd: agentCwdDir,
    versionArgs: ['fake-acp-cli.mjs', '--version'],
  })
  const cwdBackend = await loadBackend(cwdId as KernelBackendId)
  const detection = await cwdBackend.detect({
    cwd: callerCwdDir,
    locale: () => 'en',
    debug: () => undefined,
    warn: () => undefined,
  })
  const observedCwd = existsSync(cwdMarkerFile) ? readFileSync(cwdMarkerFile, 'utf8') : ''
  check('entry.cwd wrapping runs custom ACP detection inside entry.cwd (not caller host.cwd)',
    detection.installed === true
      && detection.version === '2.4.6'
      && observedCwd !== ''
      && realpathSync(observedCwd) === realpathSync(agentCwdDir),
    { detection, observedCwd, agentCwdDir })

  // unregisterCustomAcpBackend
  check('unregisterCustomAcpBackend refuses built-in/preset ids and never removes them',
    unregisterCustomAcpBackend('dsh') === false
      && unregisterCustomAcpBackend('claude') === false
      && unregisterCustomAcpBackend('acp-agy') === false
      && getBackend('dsh') !== undefined
      && getBackend('acp-agy') !== undefined)

  check('unregisterCustomAcpBackend removes custom entry immediately from registry and parseBackendChoice',
    unregisterCustomAcpBackend(dynamicId) === true
      && unregisterCustomAcpBackend(dynamicId) === false
      && !listOfferedBackends().some(e => e.id === dynamicId)
      && parseBackendChoice(dynamicId) === undefined)
  let unregisteredLoadError = ''
  try {
    await loadBackend(dynamicId as KernelBackendId)
  } catch (error) {
    unregisteredLoadError = error instanceof Error ? error.message : String(error)
  }
  check('unregistered custom ACP id can no longer be loaded',
    /is not registered/.test(unregisteredLoadError),
    unregisteredLoadError)

  // syncCustomAcpBackends replaces custom set cleanly and rejects invalid list atomically
  const builtinOrderBefore = listBackends().filter(e => !e.custom).map(e => e.id)
  syncCustomAcpBackends([
    { id: 'sync-one', label: 'Sync One', command: process.execPath, args: [] },
    { id: 'sync-two', label: 'Sync Two', command: process.execPath, args: [] },
  ])
  check('syncCustomAcpBackends replaces all custom entries without disturbing built-ins',
    listBackends().filter(e => e.custom).map(e => e.id).join(',') === 'sync-one,sync-two'
      && JSON.stringify(listBackends().filter(e => !e.custom).map(e => e.id)) === JSON.stringify(builtinOrderBefore))

  check('syncCustomAcpBackends rejects invalid/duplicate input atomically without wiping current custom entries',
    throws(() => syncCustomAcpBackends([
      { id: 'sync-dup', label: 'A', command: 'node', args: [] },
      { id: 'sync-dup', label: 'B', command: 'node', args: [] },
    ]))
      && listBackends().filter(e => e.custom).map(e => e.id).join(',') === 'sync-one,sync-two')

  // Clean up all custom entries before testing CustomAcpManagerHost
  syncCustomAcpBackends([])
  check('syncCustomAcpBackends([]) removes all custom entries cleanly',
    listBackends().filter(e => e.custom).length === 0)
}

// ── 4. Composition root CustomAcpManagerHost & createBackendHost wiring ──────
{
  const { createCustomAcpManagerHost } = await import('../src/dsh-adapter/plugin.js')
  const { backendServices } = await import('../src/dsh-adapter/backends.js')
  const { createBackendHost } = await import('../src/runtime/backends.js')
  const { getBackend, listOfferedBackends } = await import('../src/runtime/backendRegistry.js')

  const hostFile = join(tmp, 'manager-host', 'acp-backends.json')
  const manager = createCustomAcpManagerHost({ file: hostFile })
  check('CustomAcpManagerHost starts empty on fresh store file', manager.list().length === 0)

  const saved = manager.save({
    id: 'host-custom',
    label: 'Host Custom ACP',
    shortLabel: 'HostACP',
    command: process.execPath,
    args: ['--version'],
  })
  check('CustomAcpManagerHost.save persists, syncs registry, and refreshes listKernelEntries',
    saved.ok
      && manager.list().length === 1
      && getBackend('host-custom')?.custom === true
      && manager.listKernelEntries().some(e => e.id === 'host-custom' && e.acp === true && e.custom === true))

  const reservedSave = manager.save({
    id: 'acp-pi',
    label: 'Hijack Pi',
    command: 'node',
    args: [],
  })
  check('CustomAcpManagerHost.save rejects reserved preset id', !reservedSave.ok)

  check('CustomAcpManagerHost.remove removes from store, registry, and listKernelEntries',
    manager.remove('host-custom') === true
      && manager.list().length === 0
      && getBackend('host-custom') === undefined
      && !listOfferedBackends().some(e => e.id === 'host-custom')
      && !manager.listKernelEntries().some(e => e.id === 'host-custom'))

  const ctx = new Context()
  const lines: string[] = []
  const services = await backendServices(ctx, tmp, line => lines.push(line))
  const backendHost = createBackendHost('acp-agy', services)
  backendHost.stderr?.('child warning')
  check('adapter services forward backend stderr', lines.join() === 'child warning')
  const source = backendHost.oauthCredential?.('anthropic')
  const claude = createBackendHost('claude', await backendServices(ctx, tmp))
  check('separate hosts share one OAuth source per provider',
    source !== undefined && source === claude.oauthCredential?.('anthropic') && source !== claude.oauthCredential?.('other'))
  check('createBackendHost injects runTerminalCommand', typeof backendHost.runTerminalCommand === 'function')
  const hostTermRes = await backendHost.runTerminalCommand!({
    command: process.execPath,
    args: ['-e', 'process.exit(0)'],
  })
  check('createBackendHost.runTerminalCommand executes command and returns exit code 0',
    hostTermRes.code === 0 && (hostTermRes.signal ?? null) === null, hostTermRes)

  // P1-A: real installEntrySignals SIGINT listener is suppressed during runTerminalCommand and restored in finally
  const {
    installEntrySignals,
    suppressEntrySignal,
    TERMINATION_SIGNALS,
  } = await import('../src/dsh-adapter/process-exit.js')
  const baselineListeners = new Map<NodeJS.Signals, Set<(...args: unknown[]) => void>>()
  for (const sig of TERMINATION_SIGNALS) {
    baselineListeners.set(sig, new Set(process.listeners(sig) as ((...args: unknown[]) => void)[]))
  }
  const exitRequests: Array<{ readonly kind: string; readonly signal?: string }> = []
  const sigStream = {} as NodeJS.WriteStream
  let sigEnterThrow = false
  const sigInk = {
    enterAlternateScreen() {
      process.emit('SIGINT')
      if (sigEnterThrow) throw new Error('simulated enter failure during entry-signal test')
    },
    exitAlternateScreen() {},
  } as unknown as Ink
  instances.set(sigStream, sigInk)
  try {
    installEntrySignals({
      seam: {
        request: req => {
          exitRequests.push(req)
          // Return 'supervising' so no backstop timer is armed after the test finishes.
          return 'supervising'
        },
      },
      disposeRoot: async () => undefined,
    })

    // 1) Ref-counted + idempotent suppressEntrySignal('SIGINT')
    const rel1 = suppressEntrySignal('SIGINT')
    const rel2 = suppressEntrySignal('SIGINT')
    process.emit('SIGINT')
    rel1()
    rel1() // idempotent second release must not decrement rel2
    process.emit('SIGINT')
    check('suppressEntrySignal ref-counts overlaps and ignores duplicate release calls',
      exitRequests.length === 0, { exitRequests })
    rel2()

    // 2) Normal runTerminalCommand suppresses installed entry SIGINT listener
    const sigRes = await backendHost.runTerminalCommand!({
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
    })
    check('createBackendHost.runTerminalCommand suppresses installed entry SIGINT listener during handoff',
      sigRes.code === 0 && exitRequests.length === 0, { sigRes, exitRequests })

    // 3) Failing enterAlternateScreen still suppresses during handoff AND releases suppression in finally
    sigEnterThrow = true
    const sigFailRes = await backendHost.runTerminalCommand!({
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
    })
    sigEnterThrow = false
    check('createBackendHost.runTerminalCommand suppresses SIGINT even on enterAlternateScreen failure',
      sigFailRes.code === null && exitRequests.length === 0, { sigFailRes, exitRequests })

    // 4) After handoff finishes and finally releases suppression, SIGINT reaches exitSeam.request again
    process.emit('SIGINT')
    check('installed entry SIGINT listener resumes reaching exitSeam.request after handoff finally',
      exitRequests.length === 1 && exitRequests[0]?.kind === 'signal' && exitRequests[0]?.signal === 'SIGINT',
      { exitRequests })
  } finally {
    instances.delete(sigStream)
    await ctx.fiber.dispose()
    for (const sig of TERMINATION_SIGNALS) {
      const before = baselineListeners.get(sig)!
      for (const listener of process.listeners(sig) as ((...args: unknown[]) => void)[]) {
        if (!before.has(listener)) process.removeListener(sig, listener)
      }
    }
  }
}

// ── 5. terminalHandoff (exit codes, errors, Windows .cmd, Ink suspend & mutex) ─
{
  const okRes = await runTerminalHandoff({
    command: process.execPath,
    args: ['-e', 'process.exit(0)'],
  })
  check('terminalHandoff: node process.exit(0) returns { code: 0, signal: null }',
    okRes.code === 0 && okRes.signal === null, okRes)

  const code7Res = await runTerminalHandoff({
    command: process.execPath,
    args: ['-e', 'process.exit(7)'],
  })
  check('terminalHandoff: node process.exit(7) returns { code: 7, signal: null }',
    code7Res.code === 7 && code7Res.signal === null, code7Res)

  // Env override & undefined unset semantics
  const mergedEnv = buildTerminalHandoffEnv(
    { HANDOFF_SET: 'hello', HANDOFF_REMOVE: undefined },
    { HANDOFF_REMOVE: 'old', KEEP_ME: '1' },
    'linux',
  )
  check('buildTerminalHandoffEnv sets new vars and unsets undefined vars',
    mergedEnv.HANDOFF_SET === 'hello' && !('HANDOFF_REMOVE' in mergedEnv) && mergedEnv.KEEP_ME === '1',
    mergedEnv)

  const envMarker = join(tmp, 'handoff-env.json')
  const envChildRes = await runTerminalHandoff({
    command: process.execPath,
    args: [
      '-e',
      `require('node:fs').writeFileSync(${JSON.stringify(envMarker)}, JSON.stringify({ set: process.env.HANDOFF_CHILD_VAL, unset: 'HANDOFF_SHOULD_UNSET' in process.env }))`,
    ],
    env: { HANDOFF_CHILD_VAL: 'ok-42', HANDOFF_SHOULD_UNSET: undefined },
  })
  const envObserved = JSON.parse(readFileSync(envMarker, 'utf8')) as { set?: string; unset?: boolean }
  check('terminalHandoff passes env overrides and unsets to child process',
    envChildRes.code === 0 && envObserved.set === 'ok-42' && envObserved.unset === false,
    { envChildRes, envObserved })

  // Nonexistent / invalid command degrades safely without throwing
  const missingRes = await runTerminalHandoff({
    command: 'definitely-nonexistent-acp-cli-binary-999999',
    args: [],
  })
  check('terminalHandoff: nonexistent binary degrades cleanly without throwing',
    missingRes.code === null && missingRes.signal === null, missingRes)

  const emptyCmdRes = await runTerminalHandoff({ command: '   ', args: [] })
  const nulCmdRes = await runTerminalHandoff({ command: 'node\0bad', args: [] })
  check('terminalHandoff: empty and NUL commands degrade cleanly without throwing',
    emptyCmdRes.code === null && nulCmdRes.code === null)

  // Windows .cmd shim quoting descriptor (pure, works on all OSes)
  const winCmdSpec = resolveTerminalHandoffSpawn(
    'C:/Tools/My CLI/login.cmd',
    ['--flag', 'value with spaces'],
    { comspec: 'C:\\Windows\\System32\\cmd.exe' },
    'win32',
  )
  check('terminalHandoff: Windows .cmd uses comspec /d /s /c with normalized path and verbatim quoting',
    winCmdSpec.file === 'C:\\Windows\\System32\\cmd.exe'
      && winCmdSpec.verbatim === true
      && winCmdSpec.args[0] === '/d'
      && winCmdSpec.args[1] === '/s'
      && winCmdSpec.args[2] === '/c'
      && winCmdSpec.args[3] === '"C:\\Tools\\My^ CLI\\login.cmd ^"--flag^" ^"value^ with^ spaces^""',
    winCmdSpec)

  // Fake Ink instance: suspend/restore lifecycle, SIGINT guard, enter-throw recovery, and concurrency mutex
  const events: string[] = []
  const sigintCountsDuringEnter: number[] = []
  const fakeStream = {} as NodeJS.WriteStream
  let throwOnEnter = false
  const fakeInk = {
    enterAlternateScreen() {
      events.push('enter')
      sigintCountsDuringEnter.push(process.listenerCount('SIGINT'))
      if (throwOnEnter) throw new Error('simulated enter failure')
    },
    exitAlternateScreen() {
      events.push('exit')
    },
  } as unknown as Ink

  instances.set(fakeStream, fakeInk)
  try {
    // 1) Normal enter -> child -> exit + SIGINT listener mounted during handoff and removed after
    const sigintBefore = process.listenerCount('SIGINT')
    const r = await runTerminalHandoff({ command: process.execPath, args: ['-e', 'process.exit(0)'] })
    const sigintAfter = process.listenerCount('SIGINT')
    check('terminalHandoff with live Ink instance suspends before child and restores after',
      r.code === 0 && JSON.stringify(events) === JSON.stringify(['enter', 'exit']),
      { r, events })
    check('terminalHandoff installs SIGINT guard during handoff and removes it in finally',
      sigintCountsDuringEnter[0] === sigintBefore + 1 && sigintAfter === sigintBefore,
      { sigintBefore, during: sigintCountsDuringEnter[0], sigintAfter })

    // 2) Concurrency mutex: two overlapping calls MUST serialize strictly (never enter, enter)
    events.length = 0
    const [c1, c2] = await Promise.all([
      runTerminalHandoff({ command: process.execPath, args: ['-e', 'setTimeout(() => process.exit(3), 80)'] }),
      runTerminalHandoff({ command: process.execPath, args: ['-e', 'process.exit(5)'] }),
    ])
    check('terminalHandoff concurrency mutex serializes overlapping handoffs (no double suspend)',
      c1.code === 3 && c2.code === 5
        && JSON.stringify(events) === JSON.stringify(['enter', 'exit', 'enter', 'exit']),
      { c1, c2, events })

    // 3) Partial failure in enterAlternateScreen still runs exitAlternateScreen, removes SIGINT guard, and never throws
    events.length = 0
    throwOnEnter = true
    const failedEnter = await runTerminalHandoff({ command: process.execPath, args: ['-e', 'process.exit(0)'] })
    throwOnEnter = false
    check('terminalHandoff restores Ink and removes SIGINT guard even if enterAlternateScreen throws',
      failedEnter.code === null
        && JSON.stringify(events) === JSON.stringify(['enter', 'exit'])
        && process.listenerCount('SIGINT') === sigintBefore,
      { failedEnter, events, sigintBefore, sigintAfter: process.listenerCount('SIGINT') })
  } finally {
    instances.delete(fakeStream)
  }
}

// ── 6. bin/dsh-tui.js --help (EN & ZH) ───────────────────────────────────────
{
  const binPath = join(ROOT, 'bin', 'dsh-tui.js')
  for (const lang of ['en', 'zh'] as const) {
    const res = spawnSync(process.execPath, [binPath, '--help'], {
      cwd: ROOT,
      env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, DSH_TUI_LANG: lang },
      encoding: 'utf8',
    })
    const out = res.stdout
    check(`bin/dsh-tui.js --help (${lang}) exits 0 and documents all ACP presets and acp-backends.json`,
      res.status === 0
        && ACP_BUILTIN_PRESET_IDS.every(id => out.includes(id))
        && out.includes('acp-backends.json'),
      { status: res.status, stderr: res.stderr, out })
  }
}

console.log(`\nverify-acp-custom-registry OK (${passed} checks)`)
