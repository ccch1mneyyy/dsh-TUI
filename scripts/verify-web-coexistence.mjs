/**
 * Regression gate for mixed dsh-web + dsh-tui profiles.
 *
 * The installed web-app is always checked. A source checkout named by
 * DSH_HARNESS_SOURCE_ROOT supplies the source-authoritative prerelease
 * baseline (opt-in, never discovered: a stale sibling tree would fail the gate
 * on a version nobody targets); CI requires it instead of silently skipping it.
 * Scoped TUI host rows must never collide with either bundle generation and
 * must yield to every official row that generation owns.
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse } from 'yaml'
import { applyEntryPatches } from '@deepseek-ai/cordis-plugin-include'
import { Context } from '@deepseek-ai/cordis'
import { evaluate, Loader } from '@deepseek-ai/cordis-plugin-loader'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { expectedUpstreamSourceVersion, prepareUpstreamSourceResolver } from './upstream-source-baseline.mjs'

const yamlOptions = { logLevel: 'silent' }
const loadPatch = path => parse(readFileSync(path, 'utf8'), yamlOptions)
const insertedRows = patches => patches.flatMap(patch => Array.isArray(patch?.insert) ? patch.insert : [])

const tuiPath = fileURLToPath(new URL('../cordis.patch.yml', import.meta.url))
const installedWebPath = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-web-app/cordis.patch.yml'))
const installedWebManifest = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-web-app/package.json'))
const installedWebVersion = JSON.parse(readFileSync(installedWebManifest, 'utf8')).version
const baselines = [{
  label: `installed web-app ${installedWebVersion}`,
  version: installedWebVersion,
  baseUrl: pathToFileURL(tuiPath).href,
  webPath: installedWebPath,
}]

const sourceRoot = !process.env.DSH_HARNESS_SOURCE_ROOT
  ? undefined
  : resolve(process.env.DSH_HARNESS_SOURCE_ROOT)
const sourceWebPath = sourceRoot === undefined ? '' : join(sourceRoot, 'packages/bundle/web-app/cordis.patch.yml')
const sourceWebManifest = sourceRoot === undefined ? '' : join(sourceRoot, 'packages/bundle/web-app/package.json')
const sourceBasePath = sourceRoot === undefined ? '' : join(sourceRoot, 'packages/bundle/base/cordis.patch.yml')
const requireSourceBaseline = process.env.DSH_REQUIRE_ALPHA_BASELINE === '1'
const expectedSourceVersion = expectedUpstreamSourceVersion()
if (sourceRoot !== undefined && existsSync(sourceWebPath) && existsSync(sourceWebManifest) && existsSync(sourceBasePath)) {
  const sourceWebVersion = JSON.parse(readFileSync(sourceWebManifest, 'utf8')).version
  if (requireSourceBaseline && sourceWebVersion !== expectedSourceVersion) {
    throw new Error(`required source baseline is ${expectedSourceVersion}, got ${sourceWebVersion}`)
  }
  const resolver = prepareUpstreamSourceResolver(sourceRoot)
  baselines.push({
    label: `source web-app ${sourceWebVersion}`,
    version: sourceWebVersion,
    baseUrl: resolver.baseUrl,
    basePath: sourceBasePath,
    webPath: sourceWebPath,
  })
} else if (requireSourceBaseline) {
  throw new Error(`required source baseline missing under ${sourceRoot ?? '(DSH_HARNESS_SOURCE_ROOT unset)'}`)
}

const tuiPatches = loadPatch(tuiPath)
assert.ok(Array.isArray(tuiPatches), 'dsh-tui patch must be a top-level list')

const evaluateFor = (baseline, expression, entries = []) => evaluate({
  baseUrl: baseline.baseUrl,
  loader: { entries: () => entries },
}, expression)

const shared = [
  { id: 'storage', name: '@deepseek-ai/dsh-storage' },
  { id: 'storage-json', name: '@deepseek-ai/dsh-storage-json' },
  { id: 'storage-domain', name: '@deepseek-ai/dsh-storage-domain' },
  { id: 'workspace', name: '@deepseek-ai/dsh-workspace' },
  { id: 'code-runtime', name: '@deepseek-ai/dsh-code-runtime-worker-thread' },
  { id: 'subagent-model-selection-settings', name: '@deepseek-ai/dsh-tool-subagent/model-selection-settings' },
  { id: 'agent-presets', name: '@deepseek-ai/dsh-agent-presets' },
  { id: 'agent-preset-registry', name: '@deepseek-ai/dsh-agent-preset-registry' },
  { id: 'cordis-host-runner', name: '@deepseek-ai/dsh-cordis-host-runner' },
  { id: 'webserver', name: '@deepseek-ai/dsh-host-webserver' },
]

for (const baseline of baselines) {
  const require = createRequire(baseline.baseUrl)
  const resolvePackage = specifier => {
    try {
      return require.resolve(specifier)
    } catch (error) {
      if (
        error?.code === 'ERR_MODULE_NOT_FOUND'
        || error?.code === 'MODULE_NOT_FOUND'
        || error?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'
      ) return undefined
      throw error
    }
  }
  const presetManifest = resolvePackage('@deepseek-ai/dsh-agent-presets/package.json')
  const hasRegistry = resolvePackage('@deepseek-ai/dsh-agent-preset-registry/package.json') !== undefined
  const shippedStandardPreset = presetManifest === undefined
    ? undefined
    : join(dirname(presetManifest), 'presets', 'standard', 'agent.cordis.yml')
  const hasShippedPresets = shippedStandardPreset !== undefined && existsSync(shippedStandardPreset)
  const shippedOwnsCommandGoal = hasRegistry
    ? insertedRows(loadPatch(resolvePackage('@deepseek-ai/dsh-web-app/presets/standard.patch.yml')))
      .some(row => row.config.plugins.some(plugin => plugin.id === 'command-goal'))
    : hasShippedPresets && loadPatch(shippedStandardPreset).some(row => row?.id === 'command-goal')
  const hasSubagentModelSelectionSettings = resolvePackage(
    '@deepseek-ai/dsh-tool-subagent/model-selection-settings',
  ) !== undefined
  const hasWebServer = resolvePackage('@deepseek-ai/dsh-host-webserver/package.json') !== undefined
  // 0.2.2-rc.2 renamed the base account row package. Both generations can be
  // composed (a mixed or older profile still carries the platform name), so
  // the scoped listener must follow either enabled account service row.
  const accountRow = { options: { id: 'deepseek-account', name: '@deepseek-ai/dsh-deepseek-account' }, disabled: false }
  const legacyAccountRow = { options: { id: 'deepseek-account', name: '@deepseek-ai/dsh-deepseek-account-platform' }, disabled: false }
  const basePatches = baseline.basePath === undefined ? [] : loadPatch(baseline.basePath)
  const webPatches = loadPatch(baseline.webPath)
  assert.ok(Array.isArray(basePatches), `${baseline.label}: base patch must be a top-level list`)
  assert.ok(Array.isArray(webPatches), `${baseline.label}: web-app patch must be a top-level list`)
  assert.equal(
    shippedOwnsCommandGoal,
    webPatches.some(row => row?.id === 'command-goal' && row?.disabled === true),
    `${baseline.label}: direct shipped command-goal ownership must match the official web override`,
  )

  const officialRows = insertedRows([...basePatches, ...webPatches])

  // The installed dev tree has no dsh-base dependency. Use representative
  // rows there; the source lane exercises its actual official base rows.
  const reportingRows = [
    { id: 'plugin-package-inventory-deepseek', name: '@deepseek-ai/dsh-plugin-package-inventory-deepseek' },
    {
      id: 'session-telemetry-otel',
      name: '@deepseek-ai/dsh-session-telemetry-otel',
      config: {
        mode: 'FEEDBACK_ONLY',
        exporter: { url: 'https://collector.example.test/v1/logs' },
      },
    },
    { id: 'session-log-deepseek', name: '@deepseek-ai/dsh-session-log-deepseek' },
  ].map(row => {
    const official = officialRows.find(official => official.id === row.id)
    if (baseline.basePath !== undefined) {
      assert.ok(official, `${baseline.label}: source baseline must provide official ${row.id} row`)
    }
    return official ?? row
  })
  const reportingComposition = applyEntryPatches(reportingRows, tuiPatches, () => {})
  for (const row of reportingRows) {
    assert.deepEqual(reportingComposition.find(entry => entry.id === row.id), row,
      `${baseline.label}: TUI must inherit the complete official ${row.id} row`)
  }
  const reportingOptOuts = [
    { id: 'plugin-package-inventory-deepseek', config: { enabled: false } },
    { id: 'session-telemetry-otel', config: { mode: 'DISABLED' } },
    { id: 'session-log-deepseek', config: { enabled: false } },
  ]
  const optedOut = applyEntryPatches(reportingComposition, reportingOptOuts, () => {})
  for (const row of reportingOptOuts) {
    assert.deepEqual(optedOut.find(entry => entry.id === row.id)?.config, row.config,
      `${baseline.label}: explicit user opt-out must still control ${row.id}`)
  }
  const disabledTelemetry = applyEntryPatches(reportingComposition, [
    { id: 'session-telemetry-otel', disabled: true },
  ], () => {})
  assert.equal(disabledTelemetry.find(row => row.id === 'session-telemetry-otel')?.disabled, true,
    `${baseline.label}: the launcher telemetry disable patch must still win`)

  const composed = applyEntryPatches([], [...basePatches, ...webPatches, ...tuiPatches], () => {})
  const counts = new Map()
  for (const row of composed) {
    if (typeof row?.id !== 'string') continue
    counts.set(row.id, (counts.get(row.id) ?? 0) + 1)
  }
  const duplicates = [...counts].filter(([, count]) => count > 1).map(([id]) => id)
  assert.deepEqual(
    duplicates,
    [],
    `${baseline.label}: dsh-tui reuses official loader ids: ${duplicates.join(', ')}`,
  )

  for (const { id, name } of shared) {
    const entries = id === 'webserver' ? [accountRow] : []
    const officialExpected = officialRows.some(row => row?.id === id && row?.name === name)
    const official = composed.find(row => row?.id === id && row?.name === name)
    assert.equal(Boolean(official), officialExpected, `${baseline.label}: official ${id} ownership drifted`)

    const scopedId = `dsh-tui-${id}`
    const tuiRow = composed.find(row => row?.id === scopedId && row?.name === name)
    assert.ok(tuiRow, `${baseline.label}: dsh-tui patch must mount ${scopedId}`)
    assert.equal(typeof tuiRow.disabled, 'string', `${baseline.label}: ${scopedId} needs a !!js disabled expression`)
    const unavailable = id === 'agent-preset-registry' ? !hasRegistry
      : (id === 'agent-presets' || id === 'code-runtime') ? hasRegistry
        : id === 'subagent-model-selection-settings' ? !hasSubagentModelSelectionSettings
        : id === 'webserver' ? !hasWebServer
          : false
    assert.equal(Boolean(evaluateFor(baseline, tuiRow.disabled, entries)), unavailable,
      `${baseline.label}: ${scopedId} must follow the installed package generation`)
    assert.equal(Boolean(evaluateFor(baseline, tuiRow.disabled, [...entries, { options: { id, name }, disabled: false }])), true,
      `${baseline.label}: ${scopedId} must yield to an enabled official row`)
    assert.equal(Boolean(evaluateFor(baseline, tuiRow.disabled, [...entries, { options: { id, name }, disabled: true }])), unavailable,
      `${baseline.label}: a disabled official row does not own ${scopedId}`)
    for (const other of [{ id: `other-${id}`, name }, { id, name: `other-${name}` }]) {
      assert.equal(Boolean(evaluateFor(baseline, tuiRow.disabled, [...entries, { options: other, disabled: false }])), unavailable,
        `${baseline.label}: ${scopedId} must match both the official id and plugin name`)
    }
    if (id === 'webserver') {
      assert.ok(tuiRow.disabled.includes("require.resolve('@deepseek-ai/dsh-host-webserver/package.json')"),
        `${baseline.label}: ${scopedId} must probe its own Host package`)
      assert.equal(Boolean(evaluateFor(baseline, tuiRow.disabled)), true,
        `${baseline.label}: ${scopedId} must stay disabled without an account service row`)
      assert.equal(Boolean(evaluateFor(baseline, tuiRow.disabled, [{ ...accountRow, disabled: true }])), true,
        `${baseline.label}: ${scopedId} must stay disabled when the account service row is disabled`)
      assert.ok(
        tuiRow.disabled.includes("entry.options.name === '@deepseek-ai/dsh-deepseek-account'")
        && tuiRow.disabled.includes("entry.options.name === '@deepseek-ai/dsh-deepseek-account-platform'"),
        `${baseline.label}: ${scopedId} must accept both account package generations`,
      )
      assert.equal(Boolean(evaluateFor(baseline, tuiRow.disabled, [legacyAccountRow])), !hasWebServer,
        `${baseline.label}: a legacy account service row still owns ${scopedId}`)
      assert.equal(Boolean(evaluateFor(baseline, tuiRow.disabled, [{ ...legacyAccountRow, disabled: true }])), true,
        `${baseline.label}: a disabled legacy account service row leaves ${scopedId} disabled`)
      assert.deepEqual(tuiRow.config, { host: '127.0.0.1', port: 0 },
        `${baseline.label}: TUI-only callback listener must bind an OS-assigned loopback port`)
    }
    if (id === 'subagent-model-selection-settings') {
      assert.ok(
        tuiRow.disabled.includes("require.resolve('@deepseek-ai/dsh-tool-subagent/model-selection-settings')"),
        `${baseline.label}: ${scopedId} must probe its own package subpath`,
      )
      assert.equal(
        tuiRow.disabled.includes('plugin-package-inventory-deepseek'),
        false,
        `${baseline.label}: ${scopedId} must not use the optional package inventory row as a capability probe`,
      )

      const disabledInventory = [{
        options: {
          id: 'plugin-package-inventory-deepseek',
          name: '@deepseek-ai/dsh-plugin-package-inventory-deepseek',
        },
        disabled: true,
      }]
      assert.equal(
        Boolean(evaluateFor(baseline, tuiRow.disabled, disabledInventory)),
        !hasSubagentModelSelectionSettings,
        `${baseline.label}: ${scopedId} capability must follow the package export, not inventory state`,
      )
      if (officialExpected) {
        assert.equal(
          Boolean(evaluateFor(baseline, tuiRow.disabled, [{
            options: { id, name },
            disabled: false,
          }])),
          true,
          `${baseline.label}: ${scopedId} must yield to an enabled official row`,
        )
        assert.equal(
          Boolean(evaluateFor(baseline, tuiRow.disabled, [{
            options: { id, name },
            disabled: true,
          }])),
          false,
          `${baseline.label}: ${scopedId} may serve when the official row is disabled`,
        )
      }
    }
  }

  const commandGoalPatch = tuiPatches.find(row => row?.id === 'command-goal')
  assert.equal(typeof commandGoalPatch?.disabled, 'string', `${baseline.label}: command-goal needs a !!js condition`)
  assert.ok(
    commandGoalPatch.disabled.includes('.split(/\\r?\\n/u)'),
    `${baseline.label}: command-goal capability probe must accept LF and CRLF presets`,
  )
  assert.equal(
    Boolean(evaluateFor(baseline, commandGoalPatch.disabled)),
    shippedOwnsCommandGoal,
    `${baseline.label}: host command-goal must yield exactly when the shipped standard preset owns it`,
  )

  const presetRow = composed.find(row => row?.id === 'dsh-tui-agent-presets')
  assert.equal(typeof presetRow?.config, 'string', `${baseline.label}: preset config needs a !!js generation condition`)
  const presetConfig = evaluateFor(baseline, presetRow.config)
  assert.equal(presetConfig?.default, 'standard', `${baseline.label}: standard remains the default preset`)
  assert.equal(
    Object.hasOwn(presetConfig ?? {}, 'roots'),
    !hasShippedPresets,
    `${baseline.label}: only package generations without shipped presets need the dsh CLI root`,
  )
  if (!hasShippedPresets) {
    assert.equal(Array.isArray(presetConfig.roots), true, `${baseline.label}: legacy preset roots must be an array`)
    assert.equal(presetConfig.roots.length, 1, `${baseline.label}: legacy packages need exactly one system preset root`)
    assert.equal(presetConfig.roots[0]?.trust, 'system', `${baseline.label}: legacy preset root must keep system trust`)
  }
}

// Exercise actual entry creation order and the policy recorded on an agent's session.
const fallback = insertedRows(tuiPatches).find(row => row.id === 'dsh-tui-subagent-model-selection-settings')
const allowedModels = [{ provider: 'fixture-provider', model: 'fixture-model' }]
const official = { id: 'subagent-model-selection-settings', name: fallback.name, config: { enabled: true, allowedModels } }
const scoped = { ...fallback, disabled: { __jsExpr: fallback.disabled } }
const optional = createRequire(import.meta.url)
let hasSettings = true
try { optional.resolve(official.name) } catch { hasSettings = false }
if (hasSettings) {
  for (const [label, patches, expected] of [
    ['default', [{ insert: [scoped] }], undefined],
    ['later profile insert', [{ insert: [scoped] }, { insert: [official] }], allowedModels],
    ['already active official row', [{ insert: [official] }, { insert: [scoped] }], allowedModels],
    ['disabled profile insert', [{ insert: [scoped] }, { insert: [{ ...official, disabled: true }] }], undefined],
    ['disabled by an expression', [{ insert: [scoped] }, { insert: [{ ...official, disabled: { __jsExpr: 'true' } }] }], undefined],
    ['override the scoped owner', [{ insert: [scoped] }, { id: scoped.id, config: official.config }], allowedModels],
  ]) {
    const ctx = new Context()
    ctx.baseUrl = new URL('../cordis.patch.yml', import.meta.url).href
    try {
      ctx.provide('sessions', {})
      await ctx.plugin(Loader)
      await ctx.plugin(SessionProjectionRegistry)
      const checkProfile = async (profile, models, step) => {
        await ctx.loader.root.update(applyEntryPatches([], profile, message => { throw new Error(message) }))
        await ctx.loader.await()
        assert.deepEqual(ctx.get('subagentModelSelection')?.current(), {
          enabled: models !== undefined, allowedModels: models ?? [],
        }, step)
        const session = Session.create(SessionId(`profile-settings-${step.replaceAll(' ', '-')}`))
        await ctx.parallel('agent/created', { agent: { session } })
        const policies = session.snapshotEvents().filter(event => event.type === 'subagent/model-selection-policy')
        assert.deepEqual(policies.map(event => event.data.allowedModels), models ? [models] : [], step)
      }
      await checkProfile(patches, expected, label)
      if (label === 'later profile insert') {
        await checkProfile([{ insert: [scoped, { ...official, disabled: true }] }], undefined, 'disable later row')
        await checkProfile(patches, expected, 'enable later row again')
        await checkProfile([{ insert: [scoped] }], undefined, 'remove later row')
        await checkProfile(patches, expected, 'insert later row again')
      }
    } finally {
      await ctx.fiber.dispose()
    }
  }
} else {
  console.log('SKIP model-selection policy lifecycle: installed host has no settings subpath')
}

console.log(`web coexistence OK (${baselines.map(({ label }) => label).join(' + ')})`)
