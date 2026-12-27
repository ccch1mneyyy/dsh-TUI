/**
 * verify-workspace-environments — PR 4 / #2313.
 *
 * Covers workspace multi-folder environments end to end:
 *   1. launcher argv scanning: `path1 path2 ... [prompt]`, `--`, arbitrary N,
 *      bare prompt stop, explicit missing/non-directory rejection, env handoff
 *      (`DSH_TUI_WORKSPACE_TARGET` + `DSH_TUI_EXTRA_WORKSPACES`), rescue env;
 *   2. real 0.4.0 `WorkspaceRegistry` + `TuiWorkspaceRuntime`: launch sync
 *      (override semantics, main first, absolute de-duplication), single-folder
 *      preservation, unavailable-folder marking, set-by-id/set-by-path,
 *      upstream validation error pass-through, resolveBySession protection, and
 *      first-match writes when duplicate registrations share one main folder;
 *   3. `/resume` same-cwd merge, representative write attribution, session
 *      single-occurrence invariant (duplicate id + additional folder), existing
 *      visibility/occupancy filters, HomeWorkspaceRow `+N`/warning markers;
 *   4. WorkspaceDirsEditor: main tag, unavailable tag, add/remove/set-main,
 *      save failure keeps editing state, narrow layout;
 *   5. `/context` carries `session-environment:other-directories`;
 *   6. real `SessionSupervisor`: merged rail, unique sessions, occupancy,
 *      Manage folders editor save/reload, legacy menu, 60-column layout;
 *   7. startup/slash source wiring guards;
 *   8. old v2/v3 host fallback (main folder still attaches, multi-folder off);
 *   9. ChannelUi guarded exposure (`setWorkspaceDirectories` absent on legacy /
 *      non-DSH, present and policy-checked on 0.4 hosts) and `/workspace`
 *      dirs|add-dir|remove-dir rules (including representative first-match).
 *
 * Run: node --import tsx/esm scripts/verify-workspace-environments.tsx
 * `--capture` prints narrow-screen frames for the PR body.
 */
import './lib/fake-home.mjs'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import React from 'react'
import type { PermissionPanelDecision, PermissionPanelOutcome, PermissionPanelSnapshot } from '../src/channel/permissions.js'

process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_THEME = 'dark'
process.env.DSH_TUI_LANG = 'en'

const CAPTURE = process.argv.includes('--capture')
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// Canonicalize the temp root once so realpath-normalizing registries (macOS
// /var -> /private/var) compare equal to fixture paths on every platform.
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-workspace-environments-')))
const fakeHome = process.env.HOME ?? sandbox
const alphaDir = join(sandbox, 'alpha')
const betaDir = join(sandbox, 'beta')
const apiDir = join(sandbox, 'api')
const docsDir = join(sandbox, 'docs')
const extraDir = join(sandbox, 'extra')
for (const dir of [alphaDir, betaDir, apiDir, docsDir, extraDir]) mkdirSync(dir, { recursive: true })

const [
  xterm,
  ui,
  { SessionSupervisor },
  { HomeWorkspaceRow },
  { WorkspaceDirsEditor },
  { LoadedContextPanel },
  systemPromptModule,
  { formatLoadedContextReport, summarizeLoadedContext },
  { renderToScreen, scanPositions },
  { stringWidth },
  { setLang },
  { createChannel },
  { createChannelUi, createChannelUiLease },
  {
    TuiWorkspaceRuntime,
    getHostWorkspaceRuntime,
    listRegistryWorkspaces,
    setRegistryWorkspaceDirectories,
  },
  { syncWorkspaceEnvironmentForLaunch, parseWorkspaceExtraDirectories, validateWorkspaceExtraDirectories, attachSessionToWorkspace, attachLaunchWorkspaceSession },
  { mergeWorkspaceEntries, groupWorkspaceSessions, menuActionsFor, MENU_LABEL_KEYS },
  { workspaceEntryForCwd, showWorkspaceDirectories, addWorkspaceDirectory, removeWorkspaceDirectory },
  { visibleWorkspaceSessions },
  { settled, viewportLines, findText },
] = await Promise.all([
  import('@xterm/headless'),
  import('../src/ui.js'),
  import('../src/screens/SessionSupervisor.js'),
  import('../src/components/workspaces/HomeWorkspaceRow.js'),
  import('../src/components/workspaces/WorkspaceDirsEditor.js'),
  import('../src/components/LoadedContextPanel.js'),
  import('@deepseek-ai/dsh-system-prompt'),
  import('../src/utils/loaded-context.js'),
  import('../src/ink/render-to-screen.js'),
  import('../src/ink/stringWidth.js'),
  import('../src/i18n.js'),
  import('../src/dsh-adapter/channel.js'),
  import('../src/adapter/channel/ui.js'),
  import('../src/dsh-adapter/workspaces.js'),
  import('../src/dsh-adapter/workspace.js'),
  import('../src/screens/sessionSupervisor/model.js'),
  import('../src/screens/chat/workspaceFolderCommands.js'),
  import('../src/sessions/workspaceCounts.js'),
  import('./lib/term-test.mjs'),
])
const { Terminal: XTerm } = xterm
const { render, ThemeProvider, AlternateScreen } = ui
const { SystemPrompt, renderContextSections } = systemPromptModule

let failures = 0
let checks = 0
function check(name: string, ok: boolean, detail = ''): void {
  checks += 1
  if (ok) console.log(`ok   ${name}`)
  else {
    failures += 1
    console.error(`FAIL ${name}${detail === '' ? '' : `\n      ${detail}`}`)
  }
}

// ── 1. Launcher multi-directory argv parsing ────────────────────────────────

console.log('launcher: multi-directory argv, env handoff, explicit path errors')
{
  const cliRoot = mkdtempSync(join(sandbox, 'cli-'))
  const pkgDir = join(cliRoot, 'home', 'profiles', 'dsh-tui', 'node_modules', '@deepseek-harness-tui', 'dsh-tui')
  mkdirSync(join(pkgDir, 'bin'), { recursive: true })
  mkdirSync(join(pkgDir, 'lib', 'types', 'dsh-adapter'), { recursive: true })
  copyFileSync(join(repoRoot, 'bin', 'dsh-tui.js'), join(pkgDir, 'bin', 'dsh-tui.js'))
  const ownVersion = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@deepseek-harness-tui/dsh-tui', version: ownVersion, type: 'module' }))
  writeFileSync(join(pkgDir, 'lib', 'types', 'dsh-adapter', 'host-entry.js'), [
    'const out = {',
    '  argv: process.argv.slice(2),',
    '  target: process.env.DSH_TUI_WORKSPACE_TARGET ?? null,',
    '  extra: process.env.DSH_TUI_EXTRA_WORKSPACES ?? null,',
    '  resume: process.env.DSH_TUI_RESUME_SESSION ?? null,',
    '}',
    'console.log(JSON.stringify(out))',
  ].join('\n'))
  const bin = join(pkgDir, 'bin', 'dsh-tui.js')
  const run = (args: readonly string[], env: Record<string, string | undefined> = {}) => spawnSync(process.execPath, [bin, ...args], {
    cwd: sandbox,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: cliRoot,
      DSH_HOME: join(cliRoot, 'home'),
      DSH_TUI_LANG: 'en',
      ...env,
    },
  })
  const parsed = (result: ReturnType<typeof run>) => {
    try { return JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '') as { argv: string[]; target: string | null; extra: string | null; resume: string | null } } catch { return undefined }
  }

  let r = run(['./alpha', './api'])
  let out = parsed(r)
  check('path1 path2: target is path1 and extras carry path2 as JSON',
    r.status === 0 && out?.target === './alpha' && out?.extra === JSON.stringify(['./api']) && out?.argv.length === 0,
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  r = run(['./alpha', './api', '检查接口'])
  out = parsed(r)
  check('path1 path2 "prompt": extras collected, prompt forwarded',
    r.status === 0 && out?.target === './alpha' && out?.extra === JSON.stringify(['./api']) && JSON.stringify(out?.argv) === JSON.stringify(['检查接口']),
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  r = run(['./alpha', './api', './docs', 'go', 'now'])
  out = parsed(r)
  check('arbitrary N>=2 consecutive folders before the prompt',
    r.status === 0 && out?.target === './alpha'
      && out?.extra === JSON.stringify(['./api', './docs'])
      && JSON.stringify(out?.argv) === JSON.stringify(['go', 'now']),
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  r = run(['./alpha', './api', '--', '--literal'])
  out = parsed(r)
  check('-- stops folder collection and keeps literal prompt',
    r.status === 0 && out?.target === './alpha' && out?.extra === JSON.stringify(['./api'])
      && JSON.stringify(out?.argv) === JSON.stringify(['--', '--literal']),
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  r = run(['./alpha', 'fix bug', './api'])
  out = parsed(r)
  check('first ordinary word stops collection; later paths stay prompt text',
    r.status === 0 && out?.target === './alpha' && out?.extra === null
      && JSON.stringify(out?.argv) === JSON.stringify(['fix bug', './api']),
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  r = run(['./alpha', '--', 'src/missing'])
  out = parsed(r)
  check('-- turns a path-shaped token into literal prompt text',
    r.status === 0 && out?.target === './alpha' && out?.extra === null
      && JSON.stringify(out?.argv) === JSON.stringify(['--', 'src/missing']),
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  r = run(['./alpha', 'fix', 'bug'])
  out = parsed(r)
  check('bare prompt words stay prompt text',
    r.status === 0 && out?.target === './alpha' && out?.extra === null
      && JSON.stringify(out?.argv) === JSON.stringify(['fix', 'bug']),
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  r = run(['alpha'])
  out = parsed(r)
  check('a bare existing directory still works as path1',
    r.status === 0 && out?.target === 'alpha' && out?.extra === null,
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  r = run(['./alpha'])
  out = parsed(r)
  check('single folder launch leaves DSH_TUI_EXTRA_WORKSPACES unset',
    r.status === 0 && out?.target === './alpha' && out?.extra === null,
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  r = run(['./alpha', './api', '--resume', 'session-1'])
  out = parsed(r)
  check('resume flag between folders keeps collecting folders and forwards resume id',
    r.status === 0 && out?.target === './alpha' && out?.extra === JSON.stringify(['./api']) && out?.resume === 'session-1',
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  const filePath = join(sandbox, 'not-a-dir.txt')
  writeFileSync(filePath, 'x')
  const missingPath = join(sandbox, 'does-not-exist')
  const tildeMissing = '~/dsh-workspace-environments-missing'
  for (const [label, args] of [
    ['absolute missing extra', ['./alpha', missingPath]],
    ['relative missing extra', ['./alpha', './missing']],
    ['path-shaped missing extra', ['./alpha', 'src/missing']],
    ['tilde missing extra', ['./alpha', tildeMissing]],
    ['explicit existing file extra', ['./alpha', filePath]],
    ['explicit relative existing file extra', ['./alpha', './not-a-dir.txt']],
    ['explicit missing path1', [missingPath]],
    ['explicit file path1', [filePath]],
  ] as const) {
    r = run([...args])
    out = parsed(r)
    check(`rejects ${label} before launch`,
      r.status === 2 && out === undefined && r.stderr.includes('does not exist or is not a directory'),
      JSON.stringify({ status: r.status, stdout: r.stdout, stderr: r.stderr }))
  }

  r = run(['./alpha', 'not-a-dir.txt'])
  out = parsed(r)
  check('a bare existing file starts the prompt instead of failing as a directory',
    r.status === 0 && out?.target === './alpha' && out?.extra === null
      && JSON.stringify(out?.argv) === JSON.stringify(['not-a-dir.txt']),
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  r = run(['not-a-dir.txt'])
  out = parsed(r)
  check('a bare existing file as the first positional becomes prompt text, not a workspace error',
    r.status === 0 && out?.target === null && out?.extra === null
      && JSON.stringify(out?.argv) === JSON.stringify(['not-a-dir.txt']),
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  // R4: without path1, the first prompt token stops path scanning completely.
  r = run(['explain', 'src/missing.ts'])
  out = parsed(r)
  check('R4: a no-path1 prompt containing a missing path-shaped word stays prompt text',
    r.status === 0 && out?.target === null && out?.extra === null
      && JSON.stringify(out?.argv) === JSON.stringify(['explain', 'src/missing.ts']),
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  r = run(['explain', 'docs'])
  out = parsed(r)
  check('R4: a no-path1 prompt whose later word names an existing directory is not hijacked',
    r.status === 0 && out?.target === null && out?.extra === null
      && JSON.stringify(out?.argv) === JSON.stringify(['explain', 'docs']),
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  r = run(['explain', 'docs', 'api'])
  out = parsed(r)
  check('R4: later existing directories after a prompt word stay prompt text',
    r.status === 0 && out?.target === null && out?.extra === null
      && JSON.stringify(out?.argv) === JSON.stringify(['explain', 'docs', 'api']),
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  r = run(['./alpha', '--fullscreen', 'src/missing.ts'])
  out = parsed(r)
  check('R4: an unknown app flag stops extra-folder collection before a path-shaped prompt',
    r.status === 0 && out?.target === './alpha' && out?.extra === null
      && JSON.stringify(out?.argv) === JSON.stringify(['--fullscreen', 'src/missing.ts']),
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  r = run(['--fullscreen', 'src/missing.ts'])
  out = parsed(r)
  check('R4: an unknown app flag before any path stops path1 detection too',
    r.status === 0 && out?.target === null && out?.extra === null
      && JSON.stringify(out?.argv) === JSON.stringify(['--fullscreen', 'src/missing.ts']),
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  r = run(['./alpha', '--some-flag', './docs'])
  out = parsed(r)
  check('R4: a directory after an unknown app flag stays prompt text, not an extra folder',
    r.status === 0 && out?.target === './alpha' && out?.extra === null
      && JSON.stringify(out?.argv) === JSON.stringify(['--some-flag', './docs']),
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  // Q1: phrases containing whitespace are prompt text unless they are an
  // explicit absolute/~/./../ path or an existing directory.
  r = run(['fix src/index.ts'])
  out = parsed(r)
  check('Q1: a single phrase with a slash and whitespace starts the prompt',
    r.status === 0 && out?.target === null && out?.extra === null
      && JSON.stringify(out?.argv) === JSON.stringify(['fix src/index.ts']),
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  r = run(['check CI/CD'])
  out = parsed(r)
  check('Q1: a phrase with a slash and whitespace is not rejected as a missing explicit path',
    r.status === 0 && out?.target === null && out?.extra === null
      && JSON.stringify(out?.argv) === JSON.stringify(['check CI/CD']),
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  r = run(['./alpha', 'check CI/CD'])
  out = parsed(r)
  check('Q1: a phrase with a slash and whitespace after path1 stays prompt text',
    r.status === 0 && out?.target === './alpha' && out?.extra === null
      && JSON.stringify(out?.argv) === JSON.stringify(['check CI/CD']),
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  r = run(['fix src/index.ts', './api'])
  out = parsed(r)
  check('Q1: a path-shaped token after a whitespace prompt phrase also stays prompt text',
    r.status === 0 && out?.target === null && out?.extra === null
      && JSON.stringify(out?.argv) === JSON.stringify(['fix src/index.ts', './api']),
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  const spacedDir = join(sandbox, 'space dir')
  mkdirSync(spacedDir, { recursive: true })
  r = run(['space dir'])
  out = parsed(r)
  check('Q1: an existing directory containing whitespace still works as path1',
    r.status === 0 && out?.target === 'space dir' && out?.extra === null && out?.argv.length === 0,
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  r = run(['./alpha', 'space dir'])
  out = parsed(r)
  check('Q1: an existing directory containing whitespace still works as an extra folder',
    r.status === 0 && out?.target === './alpha' && out?.extra === JSON.stringify(['space dir']) && out?.argv.length === 0,
    JSON.stringify({ status: r.status, out, stderr: r.stderr }))

  for (const [label, args] of [
    ['explicit whitespace relative path1', ['./missing folder']],
    ['explicit whitespace absolute path1', [join(sandbox, 'missing folder')]],
    ['explicit whitespace tilde path1', ['~/missing folder']],
    ['explicit no-whitespace slash path1', ['src/missing.ts']],
  ] as const) {
    r = run([...args])
    out = parsed(r)
    check(`Q1: still rejects ${label}`, r.status === 2 && out === undefined
      && r.stderr.includes('does not exist or is not a directory'),
      JSON.stringify({ status: r.status, stdout: r.stdout, stderr: r.stderr }))
  }

  r = run(['./alpha', './api', '--', '--help'])
  out = parsed(r)
  check('literal --help after -- is a prompt, not help', r.status === 0 && out?.extra === JSON.stringify(['./api']), JSON.stringify(out))

  r = run(['--help'])
  check('help documents multi-folder usage and sync semantics',
    r.status === 0
      && r.stdout.includes('Usage: dsh-tui|dst [command] [options] [path1 [path2 ...]] [prompt]')
      && r.stdout.includes('Passing path2+ syncs the workspace\'s folders to exactly')
      && r.stdout.includes('A token is treated as a path')
      && r.stdout.includes('without whitespace')
      && r.stdout.includes('"fix src/index.ts"')
      && r.stdout.includes('everything after -- is literal prompt text'),
    r.stdout.slice(0, 600))

  r = run(['--help'], { DSH_TUI_LANG: 'zh' })
  check('Chinese help documents the same multi-folder rules',
    r.status === 0
      && r.stdout.includes('用法：dsh-tui|dst [命令] [选项] [路径1 [路径2 ...]] [提示词]')
      && r.stdout.includes('传入路径2 及以上时，会把该工作区的目录同步为恰好')
      && r.stdout.includes('且不含空白')
      && r.stdout.includes('参数按显式')
      && r.stdout.includes('"fix src/index.ts"')
      && r.stdout.includes('-- 之后的全部内容作为字面提示词'),
    r.stdout.slice(0, 600))

  const launcherSource = readFileSync(join(repoRoot, 'bin', 'dsh-tui.js'), 'utf8')
  check('rescue env drops DSH_TUI_EXTRA_WORKSPACES alongside the other session controls',
    /const RESCUE_DROPPED_ENV = \[[^\]]*'DSH_TUI_EXTRA_WORKSPACES'[^\]]*\]/.test(launcherSource))
}

// ── 2. Real WorkspaceRegistry + environment sync / adapter ───────────────────

console.log('workspace adapter: real 0.4.0 WorkspaceRegistry environments')
{
  const { Context } = await import('@deepseek-ai/cordis')
  const { default: Storage } = await import('@deepseek-ai/dsh-storage')
  const StorageDomain = await import('@deepseek-ai/dsh-storage-domain')
  const StorageJson = await import('@deepseek-ai/dsh-storage-json')
  const { default: WorkspaceRegistry } = await import('@deepseek-ai/dsh-workspace')
  const { SessionId } = await import('@deepseek-ai/dsh-session')

  const root = mkdtempSync(join(sandbox, 'real-registry-'))
  const web = join(root, 'web')
  const api = join(root, 'api')
  const docs = join(root, 'docs')
  const old = join(root, 'old')
  for (const dir of [web, api, docs, old]) mkdirSync(dir)
  const ctx = new Context()
  const disposers: Array<() => unknown> = []
  const remember = (value: unknown) => { if (typeof value === 'function') disposers.push(value) }
  const headers = new Map<string, { id: string; cwd: string; createdAt: number }>()
  try {
    remember(await ctx.plugin(Storage))
    remember(await ctx.plugin(StorageJson, { root: join(root, 'storages') }))
    remember(await ctx.plugin(StorageDomain, { backend: 'json' }))
    ctx.provide('sessionPersistence', { async list() { return [...headers.values()].map(header => ({ header })) } })
    ctx.provide('sessions', {
      get: (id: string) => (headers.has(id) ? { header: headers.get(id) } : undefined),
      list: () => [...headers.values()].map(header => ({ header })),
    })
    remember(await ctx.plugin(WorkspaceRegistry))
    remember(await ctx.plugin(TuiWorkspaceRuntime))
    const registry = ctx.workspaceRegistry
    const environments = registry.environments
    const runtime = ctx.tuiWorkspaces
    const host = getHostWorkspaceRuntime(runtime)
    check('real 0.4.0 registry exposes environments and host setter', environments !== undefined && typeof host?.setWorkspaceDirectories === 'function')

    // Initial create + sync to [path1, path2, path3].
    let status = await syncWorkspaceEnvironmentForLaunch(ctx, web, [api, docs])
    let workspace = await registry.resolveByPath(web)
    check('launch sync locates or creates path1 workspace and stores resources in order',
      status === 'applied' && workspace !== undefined
        && JSON.stringify(environments.get(workspace.defaultEnvironmentId)?.resources.map(resource => resource.path))
          === JSON.stringify([web, api, docs]),
      JSON.stringify({ status, resources: workspace === undefined ? null : environments.get(workspace.defaultEnvironmentId)?.resources }))
    let entries = await listRegistryWorkspaces(runtime)
    check('listRegistryWorkspaces fills directories and empty unavailable list on 0.4 hosts',
      entries.length === 1 && JSON.stringify(entries[0]?.directories) === JSON.stringify([web, api, docs])
        && JSON.stringify(entries[0]?.unavailableDirectories) === '[]' && entries[0]?.present === true,
      JSON.stringify(entries))

    // Explicit multi-folder coverage: old extras not named are removed; duplicates collapse.
    status = await syncWorkspaceEnvironmentForLaunch(ctx, web, [api, api, web])
    workspace = await registry.resolveByPath(web)
    check('explicit launch list overrides stored extras and de-duplicates main/relative spellings',
      status === 'applied'
        && JSON.stringify(environments.get(workspace!.defaultEnvironmentId)?.resources.map(resource => resource.path))
          === JSON.stringify([web, api]),
      JSON.stringify(environments.get(workspace!.defaultEnvironmentId)?.resources.map(resource => resource.path)))

    // Single-folder launch never calls setResources: existing extras survive.
    const beforeSingle = JSON.stringify(environments.get(workspace!.defaultEnvironmentId)?.resources.map(resource => resource.path))
    headers.set('single-folder-session', { id: 'single-folder-session', cwd: web, createdAt: Date.now() })
    await attachSessionToWorkspace(ctx, web, SessionId('single-folder-session'))
    const afterSingle = JSON.stringify(environments.get(workspace!.defaultEnvironmentId)?.resources.map(resource => resource.path))
    check('single-folder launch preserves stored additional folders', beforeSingle === afterSingle && afterSingle === JSON.stringify([web, api]))

    // Missing stored folder is reported as unavailable, not as a skipped row.
    rmSync(api, { recursive: true })
    entries = await listRegistryWorkspaces(runtime)
    check('unavailable() marks a missing stored folder while the workspace row stays present',
      entries[0]?.present === true
        && JSON.stringify(entries[0]?.directories) === JSON.stringify([web, api])
        && JSON.stringify(entries[0]?.unavailableDirectories) === JSON.stringify([api]),
      JSON.stringify(entries))
    mkdirSync(api)

    // Restore a known list, then setResources through the host facade by id.
    await host!.setWorkspaceDirectories!(String(workspace!.id), [web, extraDir])
    check('host setter by workspace id replaces resources',
      JSON.stringify(environments.get(workspace!.defaultEnvironmentId)?.resources.map(resource => resource.path))
        === JSON.stringify([web, extraDir]))

    // Setting a different main folder reorders resources; new sessions start there.
    const finalDirs = await host!.setWorkspaceDirectories!(String(workspace!.id), [api, web, extraDir])
    workspace = await registry.resolveByPath(api)
    check('setResources can move the main folder and returns the final ordered list',
      JSON.stringify(finalDirs) === JSON.stringify([api, web, extraDir])
        && workspace !== undefined && environments.mainDirectory(workspace.defaultEnvironmentId) === api,
      JSON.stringify({ finalDirs, workspace: workspace?.id, main: workspace === undefined ? null : environments.mainDirectory(workspace.defaultEnvironmentId) }))

    // Locate by main-directory path (first match) as well as by id.
    const byPath = await setRegistryWorkspaceDirectories(runtime, api, [api, web])
    check('setRegistryWorkspaceDirectories resolves the current main path',
      JSON.stringify(byPath) === JSON.stringify([api, web])
        && (await registry.resolveByPath(api))?.id === workspace?.id,
      JSON.stringify(byPath))

    // Upstream validation errors pass through unchanged.
    const expectReject = async (label: string, run: () => Promise<unknown>, pattern: RegExp) => {
      try {
        await run()
        check(label, false, 'expected rejection')
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        check(label, pattern.test(message), message)
      }
    }
    await expectReject('missing folder error passes through upstream text',
      () => setRegistryWorkspaceDirectories(runtime, String(workspace!.id), [api, join(root, 'missing')]),
      /does not resolve to a directory/)
    await expectReject('duplicate folder error passes through upstream text',
      () => setRegistryWorkspaceDirectories(runtime, String(workspace!.id), [api, api]),
      /is listed twice/)
    await expectReject('empty folder error passes through upstream text',
      () => setRegistryWorkspaceDirectories(runtime, String(workspace!.id), []),
      /needs at least one directory/)
    await expectReject('unknown workspace id/path fails clearly',
      () => setRegistryWorkspaceDirectories(runtime, 'not-a-workspace', [api]),
      /workspace not found/)
    await expectReject('empty path entry is rejected before resolve()',
      () => setRegistryWorkspaceDirectories(runtime, String(workspace!.id), ['', api]),
      /must not be empty/)
    check('failed writes left the stored folders untouched',
      JSON.stringify(environments.get(workspace!.defaultEnvironmentId)?.resources.map(resource => resource.path))
        === JSON.stringify([api, web]))

    // A session already owned by another workspace keeps its owner: the
    // resolveBySession guard in attachSessionToWorkspace is not bypassed.
    await syncWorkspaceEnvironmentForLaunch(ctx, api, [api, web, docs])
    const otherRoot = join(root, 'other')
    mkdirSync(otherRoot)
    const otherWorkspace = await registry.create(otherRoot)
    const header = { id: 'owned-session', cwd: docs, createdAt: Date.now() }
    headers.set(header.id, header)
    await otherWorkspace.attachSession(SessionId(header.id))
    // Sync launch workspace [web, api] first, as the plugin does; attaching the
    // resumed session must keep it in otherWorkspace (not throw / double-own).
    await syncWorkspaceEnvironmentForLaunch(ctx, api, [api, web, docs])
    await attachSessionToWorkspace(ctx, docs, SessionId(header.id))
    check('resolveBySession protection keeps an already-owned resumed session in its owner',
      registry.resolveBySession(SessionId(header.id))?.id === otherWorkspace.id,
      JSON.stringify({ owner: registry.resolveBySession(SessionId(header.id))?.id, other: otherWorkspace.id }))
    // Fresh session: the plugin's launch sync-then-attach order attaches it to
    // the synced workspace with all folders already stored.
    const freshId = SessionId('fresh-launch-session')
    headers.set(String(freshId), { id: String(freshId), cwd: api, createdAt: Date.now() })
    await syncWorkspaceEnvironmentForLaunch(ctx, api, [api, web, docs])
    await attachSessionToWorkspace(ctx, api, freshId)
    check('fresh launch session attaches to the synced workspace after setResources',
      registry.resolveBySession(freshId)?.id === (await registry.resolveByPath(api))?.id
        && JSON.stringify(environments.get(workspace!.defaultEnvironmentId)?.resources.map(resource => resource.path))
          === JSON.stringify([api, web, docs]),
      JSON.stringify({ owner: registry.resolveBySession(freshId)?.id, resources: environments.get(workspace!.defaultEnvironmentId)?.resources.map(resource => resource.path) }))

    // R3: folder sync uses the resolved startup directory (not a stale shell
    // cwd), and a failed setResources still leaves the session owned.
    const shellDir = join(root, 'shell')
    const launchDir = join(root, 'launch')
    const launchExtra = join(root, 'launch-extra')
    for (const dir of [shellDir, launchDir, launchExtra]) mkdirSync(dir)
    const startupSession = SessionId('resolved-startup-session')
    headers.set(String(startupSession), { id: String(startupSession), cwd: launchDir, createdAt: Date.now() })
    const startupOutcome = await attachLaunchWorkspaceSession(ctx, {
      sessionId: startupSession,
      headerCwd: launchDir,
      fallbackCwd: shellDir,
      launchDirectory: launchDir,
      launchExtras: [launchExtra],
    })
    const launched = await registry.resolveByPath(launchDir)
    check('R3: launch sync targets the resolved startup directory, not the stale fallback cwd',
      startupOutcome.synced === 'applied' && startupOutcome.attached === true
        && launched !== undefined
        && JSON.stringify(environments.get(launched.defaultEnvironmentId)?.resources.map(resource => resource.path))
          === JSON.stringify([launchDir, launchExtra])
        && (await registry.resolveByPath(shellDir)) === undefined
        && registry.resolveBySession(startupSession)?.id === launched?.id,
      JSON.stringify({
        startupOutcome,
        resources: launched === undefined ? null : environments.get(launched.defaultEnvironmentId)?.resources,
        shell: await registry.resolveByPath(shellDir),
      }))

    // A `/new` session (no launch directory) never replays the one-shot extras.
    const newSession = SessionId('new-without-launch-extras')
    headers.set(String(newSession), { id: String(newSession), cwd: shellDir, createdAt: Date.now() })
    const newOutcome = await attachLaunchWorkspaceSession(ctx, {
      sessionId: newSession,
      headerCwd: shellDir,
      fallbackCwd: shellDir,
      launchDirectory: null,
      launchExtras: [launchExtra],
    })
    const newWorkspace = await registry.resolveByPath(shellDir)
    check('R3: a /new session skips launch extras and attaches at its own directory',
      newOutcome.synced === 'skipped' && newOutcome.attached === true
        && newWorkspace !== undefined
        && JSON.stringify(environments.get(newWorkspace.defaultEnvironmentId)?.resources.map(resource => resource.path))
          === JSON.stringify([shellDir]),
      JSON.stringify({ newOutcome, resources: newWorkspace === undefined ? null : environments.get(newWorkspace.defaultEnvironmentId)?.resources }))

    const failedCtx = new Context()
    const failedAttachments: string[] = []
    const failedWorkspace = { async attachSession(id: string) { failedAttachments.push(String(id)) } }
    failedCtx.provide('workspaceRegistry', {
      resolveBySession: () => undefined,
      resolveByPath: async () => undefined,
      create: async () => failedWorkspace,
      environments: {
        mainDirectory: () => '/virtual-main',
        setResources: async () => { throw new Error('permission denied') },
      },
    })
    const failedOutcome = await attachLaunchWorkspaceSession(failedCtx, {
      sessionId: SessionId('failed-sync-session'),
      headerCwd: '/virtual-main',
      fallbackCwd: '/virtual-shell',
      launchDirectory: '/virtual-launch',
      launchExtras: ['/virtual-extra'],
    })
    check('R3: a setResources failure is reported but does not skip workspace attachment',
      failedOutcome.synced === 'failed' && failedOutcome.syncError?.includes('permission denied') === true
        && failedOutcome.attached === true && failedOutcome.attachError === undefined
        && JSON.stringify(failedAttachments) === JSON.stringify(['failed-sync-session']),
      JSON.stringify({ failedOutcome, failedAttachments }))

    // Same failure path against the real 0.4 registry: an invalid extra folder
    // rejects setResources upstream, yet ownership still attaches.
    const failedLaunchDir = join(root, 'failed-launch')
    const missingExtra = join(root, 'missing-extra')
    mkdirSync(failedLaunchDir)
    const failedRealSession = SessionId('failed-real-sync-session')
    headers.set(String(failedRealSession), { id: String(failedRealSession), cwd: failedLaunchDir, createdAt: Date.now() })
    const failedRealOutcome = await attachLaunchWorkspaceSession(ctx, {
      sessionId: failedRealSession,
      headerCwd: failedLaunchDir,
      fallbackCwd: shellDir,
      launchDirectory: failedLaunchDir,
      launchExtras: [missingExtra],
    })
    const failedRealWorkspace = await registry.resolveByPath(failedLaunchDir)
    check('R3 real registry: upstream setResources rejection still leaves the session attached',
      failedRealOutcome.synced === 'failed'
        && failedRealOutcome.syncError?.includes('does not resolve to a directory') === true
        && failedRealOutcome.attached === true && failedRealOutcome.attachError === undefined
        && failedRealWorkspace !== undefined
        && registry.resolveBySession(failedRealSession)?.id === failedRealWorkspace.id,
      JSON.stringify({ failedRealOutcome, owner: registry.resolveBySession(failedRealSession)?.id }))

    // parse/validate helpers used by the plugin's env handoff.
    check('parseWorkspaceExtraDirectories accepts JSON string arrays and rejects malformed input',
      JSON.stringify(parseWorkspaceExtraDirectories('["/a","/b"]').values) === JSON.stringify(['/a', '/b'])
        && parseWorkspaceExtraDirectories('not-json').error !== undefined
        && parseWorkspaceExtraDirectories('{"a":1}').error !== undefined
        && parseWorkspaceExtraDirectories('[""]').error !== undefined
        && parseWorkspaceExtraDirectories(undefined).values.length === 0)
    const tilde = join(fakeHome, 'tilde-folder')
    mkdirSync(tilde, { recursive: true })
    check('validateWorkspaceExtraDirectories expands ~ and relative paths and rejects invalid ones',
      JSON.stringify(validateWorkspaceExtraDirectories(['~', './api'], root))
        === JSON.stringify([fakeHome, api])
        && (() => { try { validateWorkspaceExtraDirectories(['./missing'], web); return false } catch (error) { return /does not resolve to a directory/.test(String(error)) } })())
  } finally {
    for (const dispose of disposers.reverse()) await dispose()
    rmSync(root, { recursive: true, force: true })
  }
}

// ── 2b. Duplicate same-cwd registrations: writes hit the first match ─────────

console.log('same-cwd duplicate workspaces: representative writes address the first registry match')
{
  const { Context } = await import('@deepseek-ai/cordis')
  const root = mkdtempSync(join(sandbox, 'dup-'))
  const mainDir = join(root, 'main')
  const secondExtra = join(root, 'second-extra')
  mkdirSync(mainDir)
  mkdirSync(secondExtra)
  const environmentResources = new Map<string, readonly { kind: 'dir'; path: string }[]>([
    ['env-first', [{ kind: 'dir', path: mainDir }]],
    ['env-second', [{ kind: 'dir', path: mainDir }, { kind: 'dir', path: secondExtra }]],
  ])
  const writes: string[] = []
  const records: Array<Record<string, unknown> & { id: string; defaultEnvironmentId: string; title: string; setTitle(title: string): Promise<void> }> = [
    {
      id: 'w-first', defaultEnvironmentId: 'env-first', title: 'First',
      async setTitle(title: string) { this.title = title; writes.push(`title:first:${title}`) },
    },
    {
      id: 'w-second', defaultEnvironmentId: 'env-second', title: 'Second',
      async setTitle(title: string) { this.title = title; writes.push(`title:second:${title}`) },
    },
  ]
  const fakeRegistry = {
    list: () => records,
    create: async () => { throw new Error('unexpected create') },
    async delete(id: string) {
      const index = records.findIndex(record => String(record.id) === String(id))
      if (index < 0) return false
      records.splice(index, 1)
      writes.push(`delete:${String(id)}`)
      return true
    },
    async resolveByPath(path: string) {
      return records.find(record => environmentResources.get(record.defaultEnvironmentId)?.[0]?.path === path)
    },
    environments: {
      get: (id: string) => {
        const resources = environmentResources.get(id)
        return resources === undefined ? undefined : { resources }
      },
      mainDirectory: (id: string) => environmentResources.get(id)![0]!.path,
      unavailable: async (resources: readonly { kind: 'dir'; path: string }[]) =>
        resources.filter(resource => !existsSync(resource.path)),
      async setResources(id: string, resources: readonly { kind: 'dir'; path: string }[]) {
        writes.push(`set:${id}`)
        environmentResources.set(id, resources)
        return { resources }
      },
    },
  }
  const ctx = new Context()
  try {
    await ctx.plugin(TuiWorkspaceRuntime)
    ctx.provide('workspaceRegistry', fakeRegistry)
    const host = getHostWorkspaceRuntime(ctx.tuiWorkspaces)!
    const entriesBefore = await listRegistryWorkspaces(ctx.tuiWorkspaces)
    check('duplicate same-cwd rows keep their own environment folder lists',
      entriesBefore.length === 2 && entriesBefore[0]?.directories?.length === 1 && entriesBefore[1]?.directories?.length === 2,
      JSON.stringify(entriesBefore))
    await host.setWorkspaceDirectories!(mainDir, [mainDir, extraDir])
    check('set by cwd updates only the first matching workspace',
      JSON.stringify(environmentResources.get('env-first')?.map(resource => resource.path)) === JSON.stringify([mainDir, extraDir])
        && JSON.stringify(environmentResources.get('env-second')?.map(resource => resource.path)) === JSON.stringify([mainDir, secondExtra])
        && writes.includes('set:env-first') && !writes.includes('set:env-second'),
      JSON.stringify({ writes, first: environmentResources.get('env-first'), second: environmentResources.get('env-second') }))
    await host.rename(mainDir, 'Renamed first')
    check('rename on a merged cwd updates only the first matching workspace',
      records[0]?.title === 'Renamed first' && records[1]?.title === 'Second'
        && writes.includes('title:first:Renamed first') && !writes.some(write => write.startsWith('title:second:')),
      JSON.stringify({ records: records.map(record => [record.id, record.title]), writes }))
    const removed = await host.remove(mainDir)
    check('remove on a merged cwd drops only the first matching workspace',
      removed === true && records.length === 1 && records[0]?.id === 'w-second', JSON.stringify({ removed, ids: records.map(record => record.id), writes }))
    check('the duplicate workspace keeps its own folders after the first is removed',
      JSON.stringify((await listRegistryWorkspaces(ctx.tuiWorkspaces)).flatMap(entry => entry.directories ?? []))
        === JSON.stringify([mainDir, secondExtra]))
  } finally {
    await ctx.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  }
}

// ── 3. /resume merge + single-occurrence invariant + row markers ────────────

console.log('/resume model: same-cwd merge, representative row, session uniqueness')
{
  setLang('en')
  const first = { id: 'w-alpha-first', path: alphaDir, title: 'Alpha', present: true, sessionCount: 0, directories: [alphaDir, apiDir], unavailableDirectories: [] }
  const second = { id: 'w-alpha-second', path: alphaDir, title: 'Alpha duplicate', present: true, sessionCount: 0, directories: [alphaDir, docsDir] }
  const beta = { id: 'w-beta', path: betaDir, title: 'Beta', present: true, sessionCount: 0, directories: [betaDir] }
  const merged = mergeWorkspaceEntries([first, beta, second])
  check('same-cwd registry rows merge into the first registry entry in registry order',
    merged.length === 2 && merged[0]?.id === 'w-alpha-first' && merged[0]?.title === 'Alpha' && merged[1]?.id === 'w-beta',
    JSON.stringify(merged))
  check('directory actions appear only when supported and only on registered rows',
    menuActionsFor({ ...first, from: 'registry' }, true).includes('directories')
      && !menuActionsFor({ ...first, from: 'registry' }, false).includes('directories')
      && JSON.stringify(menuActionsFor({ ...first, from: 'unregistered' }, true)) === JSON.stringify(['edit', 'new'])
      && MENU_LABEL_KEYS.directories === 'home-menu-directories',
    JSON.stringify({ on: menuActionsFor({ ...first, from: 'registry' }, true), off: menuActionsFor({ ...first, from: 'registry' }, false) }))

  const now = Date.now()
  const sessionRow = (over: Record<string, unknown>): never => ({
    id: 's', kind: { kind: 'root' }, title: { text: 'session', source: 'prompt' }, cwd: alphaDir,
    createdAt: now - 60_000, updatedAt: now - 30_000, bytes: 2048, hasPrompt: true,
    agentPreset: 'standard', model: 'deepseek-flash', label: undefined, branch: 'main', childCount: 0,
    ...over,
  }) as never
  const allSessions = [
    sessionRow({ id: 'alpha-a', title: { text: 'alpha A', source: 'prompt' }, updatedAt: now - 1_000 }),
    // Duplicate row for the same session id: defensive de-duplication must keep one.
    sessionRow({ id: 'alpha-a', title: { text: 'alpha A', source: 'prompt' }, updatedAt: now - 1_000 }),
    sessionRow({ id: 'alpha-b', title: { text: 'alpha B', source: 'prompt' }, updatedAt: now - 2_000 }),
    // A session whose own cwd is the workspace's additional folder: it belongs
    // to its own cwd bucket, never to Alpha, and is not duplicated under Alpha.
    sessionRow({ id: 'api-only', title: { text: 'api only', source: 'prompt' }, cwd: apiDir, updatedAt: now - 3_000 }),
    sessionRow({ id: 'fork-tip', title: { text: 'fork tip', source: 'prompt' }, kind: { kind: 'fork', parent: 'fork-parent' }, updatedAt: now - 4_000 }),
    sessionRow({ id: 'fork-parent', title: { text: 'fork parent', source: 'prompt' }, updatedAt: now - 5_000 }),
    sessionRow({ id: 'alpha-archived', title: { text: 'archived', source: 'prompt' }, archived: true }),
    sessionRow({ id: 'alpha-empty', title: { text: 'empty', source: 'prompt' }, hasPrompt: false }),
    sessionRow({ id: 'alpha-sub', title: { text: 'subagent', source: 'prompt' }, kind: { kind: 'subagent', parent: 'alpha-a' } }),
  ]
  const visible = visibleWorkspaceSessions(allSessions, 'fork-tip')
  const railEntries = merged.map(entry => ({ ...entry, from: 'registry' as const }))
  const groups = groupWorkspaceSessions(visible, railEntries)
  const flattened = [...groups.values()].flat()
  check('session listing keeps existing visibility filters (fork ancestor, archived, empty, subagent)',
    visible.some(session => session.id === 'alpha-a') && visible.some(session => session.id === 'fork-tip')
      && !visible.some(session => ['fork-parent', 'alpha-archived', 'alpha-empty', 'alpha-sub'].includes(session.id)),
    JSON.stringify(visible.map(session => session.id)))
  check('every visible session appears in exactly one cwd bucket and only once',
    flattened.length === new Set(flattened.map(session => session.id)).size
      && flattened.length === new Set(visible.map(session => session.id)).size
      && groups.get(alphaDir)?.map(session => session.id).sort().join(',') === 'alpha-a,alpha-b,fork-tip'
      && groups.get(apiDir)?.map(session => session.id).join(',') === 'api-only',
    JSON.stringify({ groups: [...groups.entries()].map(([key, rows]) => [key, rows.map(row => row.id)]) }))
  check('declared additional folders add no rail row; cwd=additional sessions stay only in their own bucket',
    merged[0]?.directories?.includes(apiDir) === true
      && railEntries.length === merged.length
      && !railEntries.some(entry => entry.path === apiDir)
      && groups.get(alphaDir)?.every(session => session.cwd === alphaDir) === true
      && groups.get(apiDir)?.length === 1 && groups.get(apiDir)?.[0]?.id === 'api-only',
    JSON.stringify({ rail: railEntries.map(entry => entry.path), groups: [...groups.entries()].map(([key, rows]) => [key, rows.map(row => row.id)]) }))

  // HomeWorkspaceRow: +N marker and missing-folder warning without leaving one line.
  const row = renderToScreen(
    <HomeWorkspaceRow
      title="Alpha"
      sessionCount={4}
      present
      directories={[alphaDir, apiDir, docsDir]}
      unavailableDirectories={[docsDir]}
      selected
      focused={false}
      width={36}
    />,
    36,
  )
  check('HomeWorkspaceRow shows +N and missing-folder warning while keeping one line and count',
    row.height === 1 && scanPositions(row.screen, '+2').length > 0
      && scanPositions(row.screen, '⚠').length > 0 && scanPositions(row.screen, '4').length > 0,
    `height=${row.height}`)
  const narrowRow = renderToScreen(
    <HomeWorkspaceRow
      title="very-long-project-name"
      sessionCount={1234}
      present
      directories={[alphaDir, apiDir, docsDir]}
      unavailableDirectories={[docsDir]}
      selected={false}
      focused
      width={27}
    />,
    27,
  )
  check('HomeWorkspaceRow keeps +N and warning visible at narrow rail width',
    narrowRow.height === 1 && scanPositions(narrowRow.screen, '+2').length > 0
      && scanPositions(narrowRow.screen, '⚠').length > 0 && scanPositions(narrowRow.screen, '1234').length > 0,
    `height=${narrowRow.height}`)
}

// ── 4. WorkspaceDirsEditor: tags, add/remove/set-main, failure, narrow ───────

class FakeStdout extends Writable {
  isTTY = true
  readonly frames: string[] = []
  constructor(private readonly terminal: InstanceType<typeof XTerm>) { super() }
  get columns(): number { return this.terminal.cols }
  get rows(): number { return this.terminal.rows }
  _write(chunk: unknown, _encoding: BufferEncoding, callback: () => void): void {
    this.frames.push(String(chunk))
    this.terminal.write(String(chunk), callback)
  }
}
class FakeStderr extends Writable {
  isTTY = true
  _write(_c: unknown, _e: BufferEncoding, callback: () => void): void { callback() }
}
class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode(): this { return this }
  override ref(): this { return this }
  override unref(): this { return this }
}

console.log('WorkspaceDirsEditor: tags, staged edits, save failure, narrow layout')
{
  setLang('en')
  const editorRoot = mkdtempSync(join(sandbox, 'editor-'))
  const main = join(editorRoot, 'main')
  const sub = join(editorRoot, 'sub')
  const gone = join(editorRoot, 'gone')
  const nested = join(editorRoot, 'nested')
  for (const dir of [main, sub, nested]) mkdirSync(dir)
  interface EditorConfig {
    cols?: number
    rows?: number
    directories?: readonly string[]
    unavailableDirectories?: readonly string[]
    title?: string
    baseDirectory?: string
    entryId?: string
    isActive?: boolean
    onSave?: (directories: readonly string[]) => Promise<{ ok: true } | { ok: false; error: string }>
  }
  const mountEditor = async (config: EditorConfig = {}) => {
    const cols = config.cols ?? 100
    const rows = config.rows ?? 24
    const term = new XTerm({ cols, rows, scrollback: 0, allowProposedApi: true })
    const out = new FakeStdout(term)
    const input = new FakeStdin()
    const calls: { dirs: readonly string[] }[] = []
    let closed = 0
    const tree = (cfg: EditorConfig) => (
      <ThemeProvider theme="dark">
        <AlternateScreen>
          <WorkspaceDirsEditor
            key={cfg.entryId ?? 'editor'}
            title={cfg.title ?? 'Alpha'}
            directories={cfg.directories ?? [main, sub]}
            unavailableDirectories={cfg.unavailableDirectories ?? [sub]}
            baseDirectory={cfg.baseDirectory ?? main}
            isActive={cfg.isActive ?? true}
            onSave={async (directories) => {
              calls.push({ dirs: [...directories] })
              return cfg.onSave === undefined ? { ok: true } : cfg.onSave(directories)
            }}
            onClose={() => { closed += 1 }}
          />
        </AlternateScreen>
      </ThemeProvider>
    )
    const app = await render(tree(config), {
      stdin: input as never,
      stdout: out as never,
      stderr: new FakeStderr() as never,
      exitOnCtrlC: false,
      patchConsole: false,
    })
    const text = (): string => viewportLines(term).join('\n')
    const write = async (data: string): Promise<void> => {
      const before = out.frames.length
      input.write(data)
      await settled(() => out.frames.length > before, { timeoutMs: 1_500 })
    }
    const rerender = async (next: EditorConfig): Promise<void> => {
      const before = out.frames.length
      app.rerender(tree(next))
      await settled(() => out.frames.length > before, { timeoutMs: 1_500 })
    }
    return { term, calls, text, write, rerender, closed: () => closed, close: () => { app.unmount() } }
  }

  {
    let saveResult: { ok: true } | { ok: false; error: string } = { ok: true }
    const editor = await mountEditor({ onSave: async () => saveResult })
    try {
      check('editor lists folders with main and unavailable tags',
        await settled(() => editor.text().includes('Workspace folders · Alpha')
          && editor.text().includes('[Main folder]') && editor.text().includes('[Unavailable]'), { timeoutMs: 2_000 }),
        editor.text())
      // Removing the main folder is refused; the row stays.
      await editor.write('d')
      check('editor refuses removing the main folder and keeps editing',
        await settled(() => editor.text().includes('Cannot remove the main folder')
          && editor.text().includes('[Main folder]') && editor.calls.length === 0, { timeoutMs: 1_500 }),
        editor.text())
      // Remove the selected additional folder (row 2 -> down first).
      await editor.write('\u001b[B')
      await editor.write('d')
      check('editor removes a selected additional folder',
        await settled(() => !editor.text().includes('[Unavailable]'), { timeoutMs: 1_500 }), editor.text())
      // Add a relative folder; it expands against the main folder.
      await editor.write('a')
      await editor.write('../sub')
      await editor.write('\r')
      check('editor adds a folder with relative path expansion',
        await settled(() => editor.text().includes('[Unavailable]'), { timeoutMs: 1_500 }), editor.text())
      // Set the added additional folder as main: notice + reorder.
      await editor.write('m')
      check('editor set-main shows the new-sessions-only notice',
        await settled(() => editor.text().includes('Affects new sessions only; existing sessions stay where they are'), { timeoutMs: 1_500 }),
        editor.text())
      // Save fails for a missing folder: error stays in popup, edits remain.
      saveResult = { ok: false, error: 'Failed to save folders · environment directory does not resolve to a directory' }
      await editor.write('\r')
      check('failed save keeps the editor open with error and edits',
        await settled(() => editor.text().includes('Failed to save folders') && editor.text().includes('Workspace folders · Alpha'), { timeoutMs: 2_000 })
          && editor.calls.length === 1 && editor.closed() === 0, editor.text())
      // Retry with the write fixed: the reordered list [sub, main] saves and closes.
      saveResult = { ok: true }
      await editor.write('\r')
      check('successful save sends the reordered list and closes',
        await settled(() => editor.calls.length === 2 && editor.closed() === 1, { timeoutMs: 2_000 })
          && JSON.stringify(editor.calls[1]?.dirs) === JSON.stringify([sub, main]),
        JSON.stringify({ calls: editor.calls, closed: editor.closed(), text: editor.text() }))
    } finally {
      editor.close()
    }
  }

  // R2: `m` reorders the staged list; a following relative add must resolve
  // against the new staged main folder, not the prop captured at open time.
  {
    const wsAMain = join(editorRoot, 'ws-a', 'main')
    const wsASibling = join(editorRoot, 'ws-a', 'sibling')
    const wsBSub = join(editorRoot, 'ws-b', 'sub')
    const wsBSibling = join(editorRoot, 'ws-b', 'sibling')
    for (const dir of [wsAMain, wsASibling, wsBSub, wsBSibling]) mkdirSync(dir, { recursive: true })
    const editor = await mountEditor({
      directories: [wsAMain, wsBSub],
      unavailableDirectories: [],
      baseDirectory: wsAMain,
      onSave: async () => ({ ok: true }),
    })
    try {
      await settled(() => editor.text().includes('Workspace folders'), { timeoutMs: 2_000 })
      await editor.write('\u001b[B') // focus the additional folder
      await editor.write('m') // make ws-b/sub the staged main folder
      await settled(() => editor.text().includes('Affects new sessions only'), { timeoutMs: 1_500 })
      await editor.write('a')
      check('editor add input says relative paths follow the current main folder',
        await settled(() => editor.text().includes('relative to the current main folder'), { timeoutMs: 1_500 }),
        editor.text())
      await editor.write('../sibling')
      await editor.write('\r')
      await editor.write('\r') // save
      check('relative add after staged set-main resolves against the staged main folder',
        await settled(() => editor.calls.length === 1 && editor.closed() === 1, { timeoutMs: 2_000 })
          && JSON.stringify(editor.calls[0]?.dirs) === JSON.stringify([wsBSub, wsAMain, wsBSibling])
          && JSON.stringify(editor.calls[0]?.dirs).includes(wsASibling) === false,
        JSON.stringify({ calls: editor.calls, closed: editor.closed(), expected: [wsBSub, wsAMain, wsBSibling] }))
    } finally {
      editor.close()
    }
  }

  // Missing path staged from input surfaces save failure and escapes cleanly.
  {
    const editor = await mountEditor({
      directories: [main, sub],
      unavailableDirectories: [],
      onSave: async () => ({ ok: false, error: 'Failed to save folders · environment directory does not resolve to a directory' }),
    })
    try {
      await editor.write('a')
      await editor.write('/missing-folder')
      await editor.write('\r')
      check('editor stages a typed folder', await settled(() => editor.text().includes('/missing-folder'), { timeoutMs: 1_500 }), editor.text())
      await editor.write('\r')
      check('typed invalid folder save failure stays in editor with the row intact',
        await settled(() => editor.text().includes('Failed to save folders')
          && editor.text().includes('/missing-folder'), { timeoutMs: 2_000 })
          && editor.closed() === 0, editor.text())
      await editor.write('\u001b')
      check('Esc closes the editor without saving', await settled(() => editor.closed() === 1, { timeoutMs: 1_500 }))
    } finally {
      editor.close()
    }
  }

  // R3: narrow full-screen (AlternateScreen headless) layouts with many folders,
  // wrapped notice/error lines and scroll arrows keep the bottom border and hint
  // inside the viewport.
  {
    // Short display paths keep the focused folder name visible at 60 columns;
    // the layout scenario only exercises wrapping, height and scrolling.
    const layoutDirs = Array.from({ length: 12 }, (_, index) => `/layout/d${String(index).padStart(2, '0')}`)
    const longError = `Failed to save folders · environment directory '/layout/missing' does not resolve to a directory; check the path and try again because this deliberately long message must wrap across several lines`
    for (const [cols, rows] of [[60, 20], [60, 24]] as const) {
      const editor = await mountEditor({
        cols,
        rows,
        directories: layoutDirs,
        unavailableDirectories: [],
        title: 'Long Workspace',
        onSave: async () => ({ ok: false, error: longError }),
      })
      try {
        await settled(() => editor.text().includes('Workspace folders'), { timeoutMs: 2_000 })
        await editor.write('m') // wrapped notice
        await editor.write('\r') // long wrapped save error
        check(`${cols}x${rows}: notice, long error, hint and bottom border stay inside the viewport`,
          await settled(() => editor.text().includes('Failed to save folders')
            && editor.text().includes('Affects new sessions only')
            && editor.text().includes('╰') && editor.text().includes('↑/↓'), { timeoutMs: 2_500 }),
          editor.text())
        const lines = viewportLines(editor.term)
        check(`${cols}x${rows}: every line fits the terminal width`,
          lines.every(line => stringWidth(line) <= cols),
          lines.map(line => `${stringWidth(line)}:${line}`).join('\n'))
        const borderRow = lines.findIndex(line => line.includes('╰'))
        const hintRow = lines.findIndex(line => line.includes('↑/↓'))
        check(`${cols}x${rows}: hint precedes the bottom border and nothing paints below it`,
          borderRow > hintRow && hintRow >= 0 && lines.slice(borderRow + 1).every(line => line.trim() === ''),
          lines.join('\n'))
        if (CAPTURE && rows === 20) {
          console.log(`--- capture: WorkspaceDirsEditor 60x20 long error + scroll (AlternateScreen headless) ---\n${lines.join('\n')}\n---`)
        }
        for (let step = 0; step < 11; step += 1) await editor.write('\u001b[B')
        check(`${cols}x${rows}: arrow navigation reaches the last folder and keeps the layout intact`,
          await settled(() => editor.text().includes('d11'), { timeoutMs: 2_500 }),
          editor.text())
        const scrolled = viewportLines(editor.term)
        check(`${cols}x${rows}: scrolled view stays within width and keeps the bottom border`,
          scrolled.every(line => stringWidth(line) <= cols) && scrolled.some(line => line.includes('╰')),
          scrolled.map(line => `${stringWidth(line)}:${line}`).join('\n'))
        if (rows === 20) {
          check('60x20: scrolling shows the up arrow and focus on the last folder',
            scrolled.some(line => line.includes('▲')) && scrolled.some(line => line.includes('❯') && line.includes('d11')),
            scrolled.join('\n'))
        }
      } finally {
        editor.close()
      }
    }
  }

  // Narrow editor tags check: tags remain visible and every line fits 60 columns.
  {
    const editor = await mountEditor({
      cols: 60,
      rows: 20,
      directories: [main, sub, gone],
      unavailableDirectories: [gone],
    })
    try {
      await settled(() => editor.text().includes('Workspace folders'), { timeoutMs: 2_000 })
      const lines = viewportLines(editor.term)
      check('narrow editor keeps main/unavailable tags and every line within 60 columns',
        lines.some(line => line.includes('[Main folder]')) && lines.some(line => line.includes('[Unavailable]'))
          && lines.every(line => stringWidth(line) <= 60),
        lines.map(line => `${stringWidth(line)}:${line}`).join('\n'))
      if (CAPTURE) console.log(`--- capture: WorkspaceDirsEditor 60 cols (AlternateScreen headless) ---\n${lines.join('\n')}\n---`)
    } finally {
      editor.close()
    }
  }

  // R8: keys delivered inside one discreteUpdates batch read synchronous refs.
  {
    const editor = await mountEditor({ directories: [main, sub], unavailableDirectories: [] })
    try {
      await settled(() => editor.text().includes('Workspace folders'), { timeoutMs: 2_000 })
      await editor.write('\u001b[Bd')
      check('R8: down-arrow + remove in one chunk removes the second folder instead of refusing',
        await settled(() => !editor.text().includes(sub) && !editor.text().includes('Cannot remove the main folder'), { timeoutMs: 1_500 }),
        editor.text())
      await editor.write('\r')
      check('R8: saving after the batched removal submits the updated list',
        await settled(() => editor.calls.length === 1 && editor.closed() === 1, { timeoutMs: 1_500 })
          && JSON.stringify(editor.calls[0]?.dirs) === JSON.stringify([main]),
        JSON.stringify({ calls: editor.calls, text: editor.text() }))
    } finally {
      editor.close()
    }
  }

  {
    const editor = await mountEditor({ directories: [main, sub], unavailableDirectories: [] })
    try {
      await settled(() => editor.text().includes('Workspace folders'), { timeoutMs: 2_000 })
      await editor.write('a')
      await settled(() => editor.text().includes('Folder path'), { timeoutMs: 1_500 })
      await editor.write('foo\r')
      const expected = join(main, 'foo')
      check('R8: typed path and Return in one chunk commit the staged folder',
        await settled(() => editor.text().includes('foo') && !editor.text().includes('Folder path'), { timeoutMs: 1_500 }),
        editor.text())
      await editor.write('\r')
      check('R8: the committed batched folder saves with the list',
        await settled(() => editor.calls.length === 1 && editor.closed() === 1, { timeoutMs: 1_500 })
          && JSON.stringify(editor.calls[0]?.dirs) === JSON.stringify([main, sub, expected]),
        JSON.stringify({ calls: editor.calls, text: editor.text() }))
    } finally {
      editor.close()
    }
  }

  {
    const editor = await mountEditor({ directories: [main], unavailableDirectories: [] })
    try {
      await settled(() => editor.text().includes('Workspace folders'), { timeoutMs: 2_000 })
      await editor.write('a')
      await editor.write('a😀')
      await editor.write('\u007f')
      await editor.write('b\r')
      await settled(() => !editor.text().includes('Folder path'), { timeoutMs: 1_500 })
      await editor.write('\r')
      check('R8: backspace removes a whole code point before the path is committed',
        await settled(() => editor.calls.length === 1, { timeoutMs: 1_500 })
          && JSON.stringify(editor.calls[0]?.dirs) === JSON.stringify([main, join(main, 'ab')]),
        JSON.stringify({ calls: editor.calls }))
    } finally {
      editor.close()
    }
  }

  {
    let release: ((result: { ok: true } | { ok: false; error: string }) => void) | undefined
    const pending = new Promise<{ ok: true } | { ok: false; error: string }>(resolve => { release = resolve })
    const editor = await mountEditor({ directories: [main], unavailableDirectories: [], onSave: () => pending })
    try {
      await settled(() => editor.text().includes('Workspace folders'), { timeoutMs: 2_000 })
      await editor.write('\r\r')
      check('R8: two Returns in one chunk save once while the first write is pending',
        await settled(() => editor.calls.length === 1, { timeoutMs: 1_500 }) && editor.calls.length === 1,
        JSON.stringify(editor.calls))
      release?.({ ok: true })
      check('R8: the pending batched save closes once',
        await settled(() => editor.closed() === 1, { timeoutMs: 1_500 })
          && editor.calls.length === 1 && editor.closed() === 1,
        JSON.stringify({ calls: editor.calls.length, closed: editor.closed() }))
    } finally {
      editor.close()
    }
  }

  {
    // A pasted path with a trailing newline is text input, not a Return key:
    // it must stay in add mode with the newline stripped instead of committing.
    const editor = await mountEditor({ directories: [main], unavailableDirectories: [] })
    try {
      await settled(() => editor.text().includes('Workspace folders'), { timeoutMs: 2_000 })
      await editor.write('a')
      await editor.write('\x1b[200~pasted/api\n\x1b[201~')
      check('R8: a pasted path with a trailing newline stays in add mode as text',
        await settled(() => editor.text().includes('pasted/api')
          && editor.text().includes('Enter add') && !editor.text().includes('Enter save')
          && editor.calls.length === 0, { timeoutMs: 1_500 }),
        editor.text())
      await editor.write('\r')
      check('R8: an explicit Return commits the pasted folder',
        await settled(() => editor.text().includes('Enter save') && !editor.text().includes('Enter add')
          && editor.text().includes('pasted'), { timeoutMs: 1_500 }),
        editor.text())
      await editor.write('\r')
      check('R8: saving after the pasted folder submits the list',
        await settled(() => editor.calls.length === 1 && editor.closed() === 1, { timeoutMs: 1_500 })
          && JSON.stringify(editor.calls[0]?.dirs) === JSON.stringify([main, join(main, 'pasted/api')]),
        JSON.stringify({ calls: editor.calls, text: editor.text() }))
    } finally {
      editor.close()
    }
  }

  {
    const editor = await mountEditor({ cols: 60, rows: 20, directories: [main], unavailableDirectories: [] })
    try {
      await settled(() => editor.text().includes('Workspace folders'), { timeoutMs: 2_000 })
      await editor.write('a')
      await editor.write('/a-very-long-folder-name-that-needs-tail-truncation-in-the-add-row-TAIL')
      const readSnapshot = () => {
        const lines = viewportLines(editor.term)
        const row = lines.findIndex(line => line.includes('＋'))
        const buffer = editor.term.buffer.active
        const rowLine = row >= 0 ? buffer.getLine(buffer.baseY + row) : undefined
        const cell = (col: number): string => rowLine?.getCell(col)?.getChars() ?? ''
        const tailShown = row >= 0 && lines[row]!.includes('…') && lines[row]!.includes('add-row-TAIL')
        const bordersShown = cell(1) === '│' && cell(58) === '│'
        const caretShown = buffer.cursorY === row && buffer.cursorX === 56 && cell(56) === ' '
        const widthFits = lines.every(line => stringWidth(line) <= 60)
        return { lines, row, buffer, cell, tailShown, bordersShown, caretShown, widthFits }
      }
      // `editor.write()` resolves when a frame is queued, before xterm finishes
      // parsing it; wait until the live screen, cells and cursor all settle.
      await settled(() => {
        const snapshot = readSnapshot()
        return snapshot.widthFits && snapshot.tailShown && snapshot.bordersShown && snapshot.caretShown
      }, { timeoutMs: 2_000 })
      const { lines, row, buffer, cell, tailShown, bordersShown, caretShown, widthFits } = readSnapshot()
      check('R8: long add input keeps its tail, caret cell and both borders visible at 60 columns',
        widthFits && tailShown && bordersShown && caretShown,
        JSON.stringify({
          row,
          line: row >= 0 ? lines[row] : null,
          tailShown,
          bordersShown,
          caret: { col: buffer.cursorX, row: buffer.cursorY, cell: cell(buffer.cursorX) },
          cells: Array.from({ length: 60 }, (_, col) => cell(col)),
        }))
    } finally {
      editor.close()
    }
  }

  // R2: changing the edited workspace remounts the editor by entry id, so
  // workspace A's staged folders can never be saved into workspace B.
  {
    const wsB = join(editorRoot, 'ws-b')
    const bMain = join(wsB, 'main')
    const bExtra = join(wsB, 'extra')
    for (const dir of [bMain, bExtra]) mkdirSync(dir, { recursive: true })
    const editor = await mountEditor({
      entryId: 'w-alpha', title: 'Alpha', directories: [main, sub], unavailableDirectories: [],
    })
    try {
      await settled(() => editor.text().includes('Workspace folders · Alpha'), { timeoutMs: 2_000 })
      await editor.write('a')
      await editor.write('staged')
      await editor.write('\r')
      await editor.rerender({ entryId: 'w-beta', title: 'Beta', directories: [bMain, bExtra], unavailableDirectories: [] })
      await settled(() => editor.text().includes('Workspace folders · Beta'), { timeoutMs: 1_500 })
      await editor.write('\r')
      check('R2: switching the entry id resets staged folders to the new workspace',
        await settled(() => editor.calls.length === 1, { timeoutMs: 1_500 })
          && JSON.stringify(editor.calls[0]?.dirs) === JSON.stringify([bMain, bExtra]),
        JSON.stringify({ calls: editor.calls, text: editor.text() }))
    } finally {
      editor.close()
    }
  }
  rmSync(editorRoot, { recursive: true, force: true })
}

// ── 5. /context carries session-environment:other-directories ───────────────

console.log('/context: session-environment:other-directories block is rendered')
{
  const { Context } = await import('@deepseek-ai/cordis')
  const { sessionLayer } = await import('./lib/dsh-runtime.mjs')
  const { default: SessionProjectionRegistry } = await import('@deepseek-ai/dsh-session-projection')
  const ctx = new Context()
  try {
    for (const plugin of [...sessionLayer(), SessionProjectionRegistry, SystemPrompt]) await ctx.plugin(plugin)
    const fakeAgent = { id: 'ctx-agent', session: { id: 'ctx-session', header: { cwd: alphaDir } } }
    const dispose = ctx.systemPrompt.context({
      name: 'session-environment:other-directories',
      order: ctx.systemPrompt.getContextOrder('OTHER_DIRECTORIES'),
      required: true,
      interpolate: false,
      text: () => `Other directories of this session: ${JSON.stringify([apiDir, docsDir])}.`,
    })
    const assembly = await ctx.systemPrompt.assemble({ agent: fakeAgent, scope: fakeAgent } as never)
    const contexts = renderContextSections(assembly)
    const block = contexts.find(section => section.name === 'session-environment:other-directories')
    check('systemPrompt assembly exposes the session-environment other-directories block',
      block !== undefined && block.text.includes(apiDir) && block.text.includes(docsDir),
      JSON.stringify(contexts))
    const loaded = { sections: [], files: [], contexts, skills: [], tools: [] }
    const report = formatLoadedContextReport(loaded).join('\n')
    check('/context report and collapsed summary include the runtime block',
      report.includes('session-environment:other-directories') && report.includes(apiDir)
        && /Runtime context/u.test(summarizeLoadedContext(loaded)),
      report)
    setLang('en')
    const panel = renderToScreen(
      <ThemeProvider theme="dark">
        <LoadedContextPanel context={loaded} open onToggle={() => {}} />
      </ThemeProvider>,
      90,
    )
    check('LoadedContextPanel renders session-environment:other-directories when open',
      scanPositions(panel.screen, 'session-environment:other-directories').length > 0
        && scanPositions(panel.screen, apiDir).length > 0,
      `height=${panel.height}`)
    const extensionsSource = readFileSync(join(repoRoot, 'src', 'dsh-adapter', 'channel', 'extensions.ts'), 'utf8')
    check('channel refreshes loaded context after the first pre-step transform',
      /ctx\.on\('agent\/pre-step'[\s\S]{0,300}payload\.step === 1[\s\S]{0,100}refreshLoadedContext/.test(extensionsSource))
    dispose()
  } finally {
    await ctx.fiber.dispose()
  }
}

// Q2: behavior-level pre-step refresh through the real channel extensions and
// loaded-context refresher, driven by a fake host event bus + system prompt.
{
  setLang('en')
  let directoriesReady = false
  let assembleCalls = 0
  const systemPrompt = {
    async assemble() {
      assembleCalls += 1
      return {
        sections: [],
        contexts: [{
          name: 'session-environment:other-directories',
          order: 1,
          interpolate: false,
          text: directoriesReady ? `Other directories of this session: ${JSON.stringify([apiDir])}.` : '',
        }],
        tools: [],
        variables: {},
        systemUpdates: () => [],
      }
    },
  }
  const listeners = new Map<string, Array<(...args: never[]) => unknown>>()
  const services: Record<string, unknown> = {
    systemPrompt,
    settings: { describe: () => [], get: () => ({}), mutate: async () => undefined },
    credentials: { resolve: async () => undefined, set: async () => undefined, unset: async () => undefined },
    llm: { listConfigurableProviders: () => [], discoverModels: async () => [] },
  }
  const channelCtx = {
    on(event: string, listener: (...args: never[]) => unknown) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const at = list.indexOf(listener)
        if (at >= 0) list.splice(at, 1)
      }
    },
    effect: (setup: () => () => void) => setup(),
    get: (name: string) => services[name],
    logger: { warn() {}, info() {}, debug() {} },
  } as never
  const agent = {
    id: 'ctx-pre-step-agent', status: 'idle', options: {},
    session: { id: 'ctx-pre-step-session', seq: 0, events: [], header: { cwd: alphaDir } },
    ctx: { on: () => () => undefined },
    followup() {}, steer() {}, cancel() {}, inbox: { remove: () => true },
  }
  const raw = createChannel(channelCtx, agent as never, { model: 'm', provider: 'p', cwd: alphaDir, activity: false, initialHistory: [] } as never)
  try {
    check('Q2: initial loaded context has no session-environment block before directories are registered',
      await settled(() => raw.loadedContext !== undefined
        && !raw.loadedContext.contexts.some(entry => entry.name === 'session-environment:other-directories'), { timeoutMs: 4_000 }),
      JSON.stringify(raw.loadedContext))
    const beforeCalls = assembleCalls
    directoriesReady = true
    const otherAgent = { ...agent, id: 'ctx-pre-step-other' }
    const invokeWith = async (payload: {
      agent?: unknown
      step: number
    }): Promise<void> => {
      const preStep = listeners.get('agent/pre-step') ?? []
      const fullPayload = {
        ...payload,
        turn: 1, messages: [],
        signal: new AbortController().signal,
        modelSelection: { provider: 'mock', model: 'mock' },
      }
      const run = (index: number): Promise<unknown> => index >= preStep.length
        ? Promise.resolve({ kind: 'enter', messages: [] })
        : Promise.resolve(preStep[index]!(fullPayload as never, (() => run(index + 1)) as never))
      await run(0)
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    await invokeWith({ agent: otherAgent, step: 1 })
    check('R9: a non-current agent step 1 does not refresh the foreground loaded context',
      assembleCalls === beforeCalls
        && !raw.loadedContext?.contexts.some(entry => entry.name === 'session-environment:other-directories'),
      JSON.stringify({ beforeCalls, assembleCalls, loaded: raw.loadedContext }))
    await invokeWith({ agent, step: 2 })
    check('R9: the current agent step 2 does not refresh the loaded context',
      assembleCalls === beforeCalls
        && !raw.loadedContext?.contexts.some(entry => entry.name === 'session-environment:other-directories'),
      JSON.stringify({ beforeCalls, assembleCalls, loaded: raw.loadedContext }))
    await invokeWith({ agent, step: 1 })
    check('Q2: real pre-step listener refreshes loaded context for session-environment:other-directories',
      await settled(() => raw.loadedContext?.contexts.some(entry => entry.name === 'session-environment:other-directories'
        && entry.text.includes(apiDir)), { timeoutMs: 4_000 })
        && assembleCalls > beforeCalls,
      JSON.stringify({ beforeCalls, assembleCalls, loaded: raw.loadedContext }))
  } finally {
    raw.releaseContributions()
  }
}

// R9/loaded-context: refresh ordering, reset on clear, and agent/binding
// changes. Only the newest refresh may publish.
{
  const { createLoadedContextRefresher } = await import('../src/dsh-adapter/channel/loaded-context.js')
  const makeAgent = (id: string) => ({
    id, status: 'idle', options: {},
    session: { id: `${id}-session`, seq: 0, events: [], header: { cwd: alphaDir } },
    ctx: { on: () => () => undefined },
    followup() {}, steer() {}, cancel() {}, inbox: { remove: () => true },
  })
  const agentA = makeAgent('refresh-agent-a')
  const agentB = makeAgent('refresh-agent-b')
  let currentAgent = agentA
  let bindingGeneration = 1
  let call = 0
  const pending = new Map<number, (assembly: unknown) => void>()
  const systemPrompt = {
    assemble: () => new Promise<unknown>(resolve => {
      call += 1
      pending.set(call, resolve)
    }),
  }
  const fakeFs = {
    async resolve(path: string) { return { path } },
    async stat() { return undefined },
    async streamText() { return [] },
  }
  const ctx = {
    get: (name: string) => (name === 'systemPrompt' ? systemPrompt : name === 'fs' ? fakeFs : undefined),
    logger: { warn() {}, info() {}, debug() {} },
  } as never
  const published: Array<{ name: string; text: string } | undefined> = []
  const refresher = createLoadedContextRefresher(ctx, {
    owner: { current: () => true },
    agent: () => currentAgent as never,
    bindingGeneration: () => bindingGeneration,
    cwd: () => alphaDir,
    skillRegistryFor: () => undefined,
    skillViewOptions: () => ({ scope: currentAgent as never, cwd: alphaDir }),
    publish: context => { published.push(context.contexts[0]) },
  })
  const assemblyFor = (text: string) => ({
    sections: [],
    contexts: [{ name: 'session-environment:other-directories', order: 1, interpolate: false, text }],
    tools: [], variables: {}, systemUpdates: () => [],
  })
  const resolveCall = (index: number, text: string): void => {
    const resolve = pending.get(index)
    if (resolve === undefined) throw new Error(`missing assemble call ${index}`)
    resolve(assemblyFor(text))
  }

  const slow = refresher.refresh()
  const fast = refresher.refresh()
  resolveCall(2, 'new')
  await fast
  resolveCall(1, 'old')
  await slow
  check('R9/loaded-context: an older refresh cannot overwrite a newer published snapshot',
    published.length === 1 && published[0]?.text === 'new', JSON.stringify(published))

  const inFlight = refresher.refresh()
  refresher.reset()
  resolveCall(3, 'cleared')
  await inFlight
  check('R9/loaded-context: reset (clear) invalidates an in-flight refresh',
    published.length === 1, JSON.stringify(published))

  const staleAgent = refresher.refresh()
  currentAgent = agentB
  bindingGeneration = 2
  resolveCall(4, 'old-agent')
  await staleAgent
  check('R9/loaded-context: agent/binding change invalidates an in-flight refresh',
    published.length === 1, JSON.stringify(published))

  const fresh = refresher.refresh()
  resolveCall(5, 'agent-b')
  await fresh
  check('R9/loaded-context: a refresh after an agent change publishes for the new binding',
    published.length === 2 && published[1]?.text === 'agent-b', JSON.stringify(published))
}

// R9/loaded-context: a delayed startup snapshot must not overwrite the newer
// first-step pre-step snapshot through the real channel extensions path.
{
  setLang('en')
  let directoriesReady = false
  let assembleCalls = 0
  let releaseStartup: (() => void) | undefined
  const startupGate = new Promise<void>(resolve => { releaseStartup = resolve })
  let startupReached: (() => void) | undefined
  const startupReachedPromise = new Promise<void>(resolve => { startupReached = resolve })
  const systemPrompt = {
    async assemble() {
      assembleCalls += 1
      const callIndex = assembleCalls
      const text = directoriesReady ? `Other directories of this session: ${JSON.stringify([apiDir])}.` : ''
      if (callIndex === 1) {
        startupReached?.()
        await startupGate
      }
      return {
        sections: [],
        contexts: [{ name: 'session-environment:other-directories', order: 1, interpolate: false, text }],
        tools: [], variables: {}, systemUpdates: () => [],
      }
    },
  }
  const fakeFs = {
    async resolve(path: string) { return { path } },
    async stat() { return undefined },
    async streamText() { return [] },
  }
  const listeners = new Map<string, Array<(...args: never[]) => unknown>>()
  const services: Record<string, unknown> = {
    systemPrompt,
    fs: fakeFs,
    settings: { describe: () => [], get: () => ({}), mutate: async () => undefined },
    credentials: { resolve: async () => undefined, set: async () => undefined, unset: async () => undefined },
    llm: { listConfigurableProviders: () => [], discoverModels: async () => [] },
  }
  const channelCtx = {
    on(event: string, listener: (...args: never[]) => unknown) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const at = list.indexOf(listener)
        if (at >= 0) list.splice(at, 1)
      }
    },
    effect: (setup: () => () => void) => setup(),
    get: (name: string) => services[name],
    logger: { warn() {}, info() {}, debug() {} },
  } as never
  const agent = {
    id: 'race-pre-step-agent', status: 'idle', options: {},
    session: { id: 'race-pre-step-session', seq: 0, events: [], header: { cwd: alphaDir } },
    ctx: { on: () => () => undefined },
    followup() {}, steer() {}, cancel() {}, inbox: { remove: () => true },
  }
  const raw = createChannel(channelCtx, agent as never, { model: 'm', provider: 'p', cwd: alphaDir, activity: false, initialHistory: [] } as never)
  try {
    await startupReachedPromise
    const preStep = listeners.get('agent/pre-step') ?? []
    directoriesReady = true
    const payload = {
      agent, step: 1, turn: 1, messages: [],
      signal: new AbortController().signal,
      modelSelection: { provider: 'mock', model: 'mock' },
    }
    const invoke = (index: number): Promise<unknown> => index >= preStep.length
      ? Promise.resolve({ kind: 'enter', messages: [] })
      : Promise.resolve(preStep[index]!(payload as never, (() => invoke(index + 1)) as never))
    await invoke(0)
    check('R9/loaded-context: the fresh pre-step refresh publishes before the delayed startup refresh finishes',
      await settled(() => raw.loadedContext?.contexts.some(entry => entry.name === 'session-environment:other-directories'
        && entry.text.includes(apiDir)), { timeoutMs: 4_000 }),
      JSON.stringify(raw.loadedContext))
    releaseStartup?.()
    // Drain the resumed startup refresh (the fake fs answers in microtasks).
    await new Promise<void>(resolve => setImmediate(resolve))
    await new Promise<void>(resolve => setImmediate(resolve))
    check('R9/loaded-context: delayed startup refresh does not overwrite the first-step result',
      raw.loadedContext?.contexts.some(entry => entry.name === 'session-environment:other-directories'
        && entry.text.includes(apiDir)),
      JSON.stringify(raw.loadedContext))
  } finally {
    raw.releaseContributions()
  }
}

// R9/loaded-context: `/clear` invalidates a stalled startup refresh and
// schedules a replacement snapshot through the real channel clear path.
{
  setLang('en')
  let assembleCalls = 0
  let releaseStartup: (() => void) | undefined
  const startupGate = new Promise<void>(resolve => { releaseStartup = resolve })
  let startupReached: (() => void) | undefined
  const startupReachedPromise = new Promise<void>(resolve => { startupReached = resolve })
  const systemPrompt = {
    async assemble() {
      assembleCalls += 1
      const callIndex = assembleCalls
      if (callIndex === 1) {
        startupReached?.()
        await startupGate
      }
      const text = callIndex === 1
        ? `Other directories of this session: ${JSON.stringify([docsDir])} (stale startup).`
        : `Other directories of this session: ${JSON.stringify([apiDir])}.`
      return {
        sections: [],
        contexts: [{ name: 'session-environment:other-directories', order: 1, interpolate: false, text }],
        tools: [], variables: {}, systemUpdates: () => [],
      }
    },
  }
  const fakeFs = {
    async resolve(path: string) { return { path } },
    async stat() { return undefined },
    async streamText() { return [] },
  }
  const listeners = new Map<string, Array<(...args: never[]) => unknown>>()
  const services: Record<string, unknown> = {
    systemPrompt,
    fs: fakeFs,
    settings: { describe: () => [], get: () => ({}), mutate: async () => undefined },
    credentials: { resolve: async () => undefined, set: async () => undefined, unset: async () => undefined },
    llm: { listConfigurableProviders: () => [], discoverModels: async () => [] },
  }
  const channelCtx = {
    on(event: string, listener: (...args: never[]) => unknown) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const at = list.indexOf(listener)
        if (at >= 0) list.splice(at, 1)
      }
    },
    effect: (setup: () => () => void) => setup(),
    get: (name: string) => services[name],
    logger: { warn() {}, info() {}, debug() {} },
  } as never
  const agent = {
    id: 'clear-refresh-agent', status: 'idle', options: {},
    session: { id: 'clear-refresh-session', seq: 0, events: [], header: { cwd: alphaDir } },
    ctx: { on: () => () => undefined },
    followup() {}, steer() {}, cancel() {}, inbox: { remove: () => true },
  }
  const raw = createChannel(channelCtx, agent as never, { model: 'm', provider: 'p', cwd: alphaDir, activity: false, initialHistory: [] } as never)
  try {
    await startupReachedPromise
    raw.clear()
    check('R9/loaded-context: /clear schedules a replacement refresh while the startup assemble is stalled',
      await settled(() => assembleCalls >= 2, { timeoutMs: 2_000 }),
      JSON.stringify({ assembleCalls }))
    check('R9/loaded-context: the replacement refresh publishes the current snapshot after /clear',
      await settled(() => raw.loadedContext?.contexts.some(entry => entry.name === 'session-environment:other-directories'
        && entry.text.includes(apiDir) && !entry.text.includes('stale startup')), { timeoutMs: 2_000 }),
      JSON.stringify(raw.loadedContext))
    releaseStartup?.()
    // Drain the resumed startup refresh (the fake fs answers in microtasks).
    await new Promise<void>(resolve => setImmediate(resolve))
    await new Promise<void>(resolve => setImmediate(resolve))
    check('R9/loaded-context: the invalidated startup refresh cannot overwrite the replacement snapshot',
      raw.loadedContext?.contexts.some(entry => entry.name === 'session-environment:other-directories'
        && entry.text.includes(apiDir) && !entry.text.includes('stale startup'))
        && assembleCalls === 2,
      JSON.stringify({ assembleCalls, loaded: raw.loadedContext }))
    const callsBeforeRelease = assembleCalls
    raw.clear()
    raw.releaseContributions()
    await new Promise<void>(resolve => setImmediate(resolve))
    await new Promise<void>(resolve => setImmediate(resolve))
    check('R9/loaded-context: a scheduled refresh does not start after owner release',
      assembleCalls === callsBeforeRelease,
      JSON.stringify({ callsBeforeRelease, assembleCalls }))
  } finally {
    releaseStartup?.()
    raw.releaseContributions()
  }
}

// ── 6. Real SessionSupervisor: merge, representative writes, editor, narrow ──

console.log('SessionSupervisor: merged rail, unique sessions, editor, narrow layout')
{
  setLang('en')
  const now = Date.now()
  const dataDir = join(fakeHome, '.dsh-tui')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(dataDir, 'session-mounts.json'), JSON.stringify({
    version: 1,
    owners: [{ pid: process.ppid, startedAt: now, sessionIds: ['held-alpha'] }],
  }))
  const sessionRow = (over: Record<string, unknown>): never => ({
    id: 's', kind: { kind: 'root' }, title: { text: 'session', source: 'prompt' }, cwd: alphaDir,
    createdAt: now - 60_000, updatedAt: now - 30_000, bytes: 2048, hasPrompt: true,
    agentPreset: 'standard', model: 'deepseek-flash', label: undefined, branch: 'main', childCount: 0,
    ...over,
  }) as never

  interface RegistryRow {
    id: string
    path: string
    title: string
    present: boolean
    sessionCount: number
    directories?: string[]
    unavailableDirectories?: string[]
  }
  interface SupervisorConfig {
    registry: RegistryRow[]
    sessions: readonly never[]
    cwd: string
    agentId: string
    cols?: number
    rows?: number
    setterEnabled?: boolean
    setter?: (id: string, directories: readonly string[]) => Promise<readonly string[]>
    approval?: PermissionPanelSnapshot | null
  }
  const mountSupervisor = async (config: SupervisorConfig) => {
    const cols = config.cols ?? 120
    const rows = config.rows ?? 28
    const term = new XTerm({ cols, rows, scrollback: 0, allowProposedApi: true })
    const out = new FakeStdout(term)
    const input = new FakeStdin()
    const calls: string[] = []
    const setCalls: { id: string; directories: readonly string[] }[] = []
    const setter = config.setter ?? (async (id: string, directories: readonly string[]) => {
      const target = config.registry.find(entry => entry.id === id)
      if (target === undefined) throw new Error(`workspace not found: ${id}`)
      target.directories = [...directories]
      return directories
    })
    const channel = {
      version: 0,
      cwd: config.cwd,
      working: false,
      agentId: config.agentId,
      listWorkspaceRegistry: async () => config.registry.map(entry => ({
        ...entry,
        ...(entry.directories === undefined ? {} : { directories: [...entry.directories] }),
        ...(entry.unavailableDirectories === undefined ? {} : { unavailableDirectories: [...entry.unavailableDirectories] }),
      })),
      listSessions: async () => config.sessions,
      resumeTo: async (id: string) => { calls.push(`resumeTo:${id}`); return { ok: true } },
      switchWorkspace: async () => true,
      resolveWorkspace: async (reference: string) => ({ cwd: reference, uri: reference, label: reference, kind: 'local', badge: 'LOCAL' }),
      stopBackgroundAgent: async () => true,
      removeWorkspace: async (path: string) => { calls.push(`removeWorkspace:${path}`); return false },
      renameWorkspaceAt: async (path: string, title: string) => { calls.push(`renameWorkspaceAt:${path}:${title}`); return true },
      ...(config.setterEnabled === false ? {} : {
        setWorkspaceDirectories: async (id: string, directories: readonly string[]) => {
          setCalls.push({ id, directories: [...directories] })
          return setter(id, directories)
        },
      }),
      notify: (text: string) => { calls.push(`notify:${text}`); return () => undefined },
      subscribe: () => () => undefined,
    } as never
    const approvals: { outcome: PermissionPanelOutcome; decision: PermissionPanelDecision }[] = []
    const tree = (approval: PermissionPanelSnapshot | null) => (
      <ThemeProvider theme="dark">
        <AlternateScreen>
          <SessionSupervisor
            channel={channel}
            home={sandbox}
            onClose={() => {}}
            onOpenSession={async (id) => {
              await (channel as unknown as { resumeTo(id: string): Promise<{ ok: boolean }> }).resumeTo(id)
              return { ok: true }
            }}
            onNewSession={async () => true}
            onStopSession={async () => true}
            approval={approval}
            onApprove={(outcome, decision) => { approvals.push({ outcome, decision }) }}
            liveStateOf={() => undefined}
          />
        </AlternateScreen>
      </ThemeProvider>
    )
    let currentApproval = config.approval ?? null
    const app = await render(
      tree(currentApproval),
      {
        stdin: input as never,
        stdout: out as never,
        stderr: new FakeStderr() as never,
        exitOnCtrlC: false,
        patchConsole: false,
      },
    )
    const lines = (): string[] => viewportLines(term)
    const text = (): string => lines().join('\n')
    const write = async (data: string): Promise<void> => {
      const before = out.frames.length
      input.write(data)
      await settled(() => out.frames.length > before, { timeoutMs: 1_500 })
    }
    const setApproval = (next: PermissionPanelSnapshot | null): void => {
      currentApproval = next
      app.rerender(tree(currentApproval))
    }
    const send = (data: string): void => { input.write(data) }
    return {
      term, lines, text, write, send, calls, setCalls, approvals, setApproval,
      close: () => { app.unmount() },
    }
  }

  const baseRegistry: RegistryRow[] = [
    { id: 'w-alpha-first', path: alphaDir, title: 'Alpha', present: true, sessionCount: 0, directories: [alphaDir, apiDir], unavailableDirectories: [] },
    { id: 'w-beta', path: betaDir, title: 'Beta', present: true, sessionCount: 0, directories: [betaDir], unavailableDirectories: [] },
    { id: 'w-alpha-second', path: alphaDir, title: 'Alpha duplicate', present: true, sessionCount: 0, directories: [alphaDir, docsDir], unavailableDirectories: [] },
  ]
  const baseSessions = [
    sessionRow({ id: 'alpha-a', title: { text: 'alpha one', source: 'prompt' }, updatedAt: now - 1_000 }),
    sessionRow({ id: 'alpha-a', title: { text: 'alpha one', source: 'prompt' }, updatedAt: now - 1_000 }),
    sessionRow({ id: 'alpha-b', title: { text: 'alpha two', source: 'prompt' }, updatedAt: now - 2_000 }),
    sessionRow({ id: 'held-alpha', title: { text: 'held alpha', source: 'prompt' }, updatedAt: now - 3_000 }),
    sessionRow({ id: 'fork-tip', title: { text: 'fork tip', source: 'prompt' }, kind: { kind: 'fork', parent: 'fork-parent' }, updatedAt: now - 4_000 }),
    sessionRow({ id: 'fork-parent', title: { text: 'fork parent hidden', source: 'prompt' }, updatedAt: now - 5_000 }),
    sessionRow({ id: 'api-only', title: { text: 'api only', source: 'prompt' }, cwd: apiDir, updatedAt: now - 6_000 }),
    sessionRow({ id: 'alpha-archived', title: { text: 'archived hidden', source: 'prompt' }, archived: true }),
    sessionRow({ id: 'alpha-empty', title: { text: 'empty hidden', source: 'prompt' }, hasPrompt: false }),
    sessionRow({ id: 'alpha-sub', title: { text: 'subagent hidden', source: 'prompt' }, kind: { kind: 'subagent', parent: 'alpha-a' } }),
  ]

  {
    const app = await mountSupervisor({ registry: baseRegistry, sessions: baseSessions, cwd: alphaDir, agentId: 'fork-tip' })
    try {
      check('rail merges same-cwd rows and reports registered/history counts',
        await settled(() => app.text().includes('Workspaces 2 · History 1')
          && app.text().includes('Alpha') && app.text().includes('Beta')
          && !app.text().includes('Alpha duplicate'), { timeoutMs: 6_000 }),
        app.text())
      const alphaLine = app.lines().find(line => line.includes('Alpha') && line.includes('+1')) ?? ''
      check('merged rail row carries +N and the deduplicated visible count',
        alphaLine.includes('+1') && /\b4\b/u.test(alphaLine), alphaLine)
      check('duplicate session id, additional-folder session and hidden kinds never duplicate rows',
        (app.text().match(/alpha one/gu) ?? []).length === 1
          && !app.text().includes('api only')
          && !app.text().includes('fork parent hidden')
          && !app.text().includes('archived hidden')
          && !app.text().includes('empty hidden')
          && !app.text().includes('subagent hidden'),
        app.text())
      check('cross-process occupancy badge survives the merge',
        app.text().includes(`held by pid ${process.ppid}`), app.text())

      // Occupied rows stay refused: moving focus to held-alpha and pressing Enter
      // reports the holder without opening the session.
      await app.write('\u001b[B')
      await app.write('\u001b[B')
      await app.write('\r')
      check('an occupied session is refused without mounting it',
        await settled(() => app.text().includes('Held by another TUI terminal')
          && !app.calls.includes('resumeTo:held-alpha'), { timeoutMs: 2_000 })
          && !app.calls.includes('resumeTo:held-alpha'),
        JSON.stringify({ calls: app.calls, text: app.text() }))
      await app.write('\u001b') // dismiss the occupancy notice

      // ← to the rail, Enter opens the workspace menu with Manage folders.
      await app.write('\u001b[D')
      check('rail focus reaches the merged representative row',
        await settled(() => app.lines().some(line => /❯\s+▣ Alpha/u.test(line)), { timeoutMs: 2_000 }),
        app.text())
      await app.write('\r')
      check('merged workspace menu adds Manage folders while keeping rename/remove',
        await settled(() => app.text().includes('Manage folders')
          && app.text().includes('Rename workspace') && app.text().includes('Remove from list'), { timeoutMs: 2_000 }),
        app.text())
      await app.write('\u001b[B\u001b[B\r') // Edit -> New session here -> Manage folders
      check('editor opens for the first matching workspace with its own folders (not the duplicate)',
        await settled(() => app.text().includes('Workspace folders · Alpha')
          && app.text().includes('[Main folder]')
          && app.lines().filter(line => line.includes('[Main folder]')).length === 1, { timeoutMs: 2_500 }),
        app.text())
      if (CAPTURE) console.log(`--- capture: /resume merged rail + Manage folders 120 cols (AlternateScreen headless) ---\n${app.lines().join('\n')}\n---`)
      await app.write('\r') // save unchanged [alpha, api]
      check('merged-row save addresses the first registry workspace id and reloads',
        await settled(() => app.setCalls.length === 1
          && app.setCalls[0]?.id === 'w-alpha-first'
          && JSON.stringify(app.setCalls[0]?.directories) === JSON.stringify([alphaDir, apiDir])
          && !app.text().includes('Workspace folders · Alpha')
          && app.text().includes('Workspace folders updated; applies from the next turn'), { timeoutMs: 3_000 }),
        JSON.stringify({ calls: app.setCalls, text: app.text() }))

      // Reopen, remove the additional folder, save: the row reloads without +N.
      await app.write('\r')
      await settled(() => app.text().includes('Manage folders'), { timeoutMs: 2_000 })
      await app.write('\u001b[B\u001b[B\r')
      await settled(() => app.text().includes('Workspace folders · Alpha'), { timeoutMs: 2_500 })
      await app.write('\u001b[B')
      await app.write('d')
      await app.write('\r')
      check('editor save after removing a folder reloads the rail badge',
        await settled(() => app.setCalls.length === 2
          && JSON.stringify(app.setCalls[1]?.directories) === JSON.stringify([alphaDir])
          && !app.lines().find(line => line.includes('Alpha'))?.includes('+1'), { timeoutMs: 3_000 }),
        JSON.stringify({ calls: app.setCalls, text: app.text() }))
    } finally {
      app.close()
    }
  }

  // R1: sessions bucket by their own cwd. A workspace's declared additional
  // folder creates no extra rail row; a session whose own cwd is that folder
  // appears only in its History-only row, never duplicated or merged into Alpha.
  {
    const r1 = await mountSupervisor({
      registry: [{
        id: 'w-alpha-only', path: alphaDir, title: 'Alpha', present: true, sessionCount: 0,
        directories: [alphaDir, apiDir], unavailableDirectories: [],
      }],
      sessions: [
        sessionRow({ id: 'alpha-main', title: { text: 'alpha main session', source: 'prompt' }, cwd: alphaDir, updatedAt: now - 1_000 }),
        sessionRow({ id: 'api-additional', title: { text: 'api additional session', source: 'prompt' }, cwd: apiDir, updatedAt: now - 2_000 }),
      ],
      cwd: alphaDir,
      agentId: 'alpha-main',
    })
    try {
      check('R1: additional folder adds no rail row; main-cwd session appears once',
        await settled(() => r1.text().includes('Workspaces 1 · History 1')
          && r1.text().includes('alpha main session'), { timeoutMs: 6_000 }),
        r1.text())
      const railRows = r1.lines().filter(line => /[▣▢]\s+(?:Alpha|History only)/u.test(line))
      check('R1: rail contains exactly the workspace row and its History-only cwd row',
        railRows.length === 2
          && railRows.some(line => line.includes('Alpha') && /\b1\b/u.test(line))
          && railRows.some(line => line.includes('History only · api') && /\b1\b/u.test(line)),
        railRows.join('\n'))
      check('R1: main-cwd session is not duplicated and the additional-folder session is absent from Alpha',
        (r1.text().match(/alpha main session/gu) ?? []).length === 1
          && !r1.text().includes('api additional session'),
        r1.text())
      await r1.write('\u001b[D') // focus the rail
      await settled(() => r1.lines().some(line => /❯\s+▣ Alpha/u.test(line)), { timeoutMs: 2_000 })
      await r1.write('\u001b[B') // History only · api
      check('R1: cwd=api session shows exactly once under History only, and only there',
        await settled(() => r1.text().includes('api additional session')
          && !r1.text().includes('alpha main session'), { timeoutMs: 3_000 })
          && (r1.text().match(/api additional session/gu) ?? []).length === 1
          && r1.lines().some(line => line.includes('History only · api') && /\b1\b/u.test(line)),
        r1.text())
    } finally {
      r1.close()
    }
  }

  // Legacy host: Manage folders is absent from the menu, existing actions remain.
  {
    const legacy = await mountSupervisor({
      registry: [baseRegistry[1]!],
      sessions: [sessionRow({ id: 'beta-one', title: { text: 'beta session', source: 'prompt' }, cwd: betaDir })],
      cwd: betaDir,
      agentId: 'beta-one',
      setterEnabled: false,
    })
    try {
      await settled(() => legacy.text().includes('Beta') && legacy.lines().some(line => /❯\s+▣ Beta/u.test(line)), { timeoutMs: 6_000 })
      await legacy.write('\u001b[D')
      await legacy.write('\r')
      check('legacy host menu omits Manage folders but keeps existing actions',
        await settled(() => legacy.text().includes('Rename workspace')
          && legacy.text().includes('Remove from list')
          && !legacy.text().includes('Manage folders'), { timeoutMs: 2_000 }),
        legacy.text())
    } finally {
      legacy.close()
    }
  }

  // Narrow 60-column full-screen (AlternateScreen headless) screen: editor tags
  // survive without overflow.
  {
    const narrow = await mountSupervisor({
      registry: [
        { id: 'w-alpha-first', path: alphaDir, title: 'Alpha', present: true, sessionCount: 0, directories: [alphaDir, apiDir, docsDir], unavailableDirectories: [docsDir] },
      ],
      sessions: [sessionRow({ id: 'alpha-a', title: { text: 'alpha one', source: 'prompt' } })],
      cwd: alphaDir,
      agentId: 'alpha-a',
      cols: 60,
      rows: 22,
    })
    try {
      await settled(() => narrow.text().includes('Sessions in Alpha') && narrow.text().includes('alpha one'), { timeoutMs: 6_000 })
      // At 60 columns the rail is hidden, but its keyboard menu remains
      // reachable: ← enters the rail pane and Enter opens the workspace menu.
      await narrow.write('\u001b[D')
      await narrow.write('\r')
      await settled(() => narrow.text().includes('Manage folders'), { timeoutMs: 2_000 })
      await narrow.write('\u001b[B\u001b[B\r')
      check('60-column editor stays on screen with tags and no overflow',
        await settled(() => narrow.text().includes('Workspace folders · Alpha')
          && narrow.text().includes('[Main folder]') && narrow.text().includes('[Unavailable]'), { timeoutMs: 2_500 })
          && narrow.lines().every(line => stringWidth(line) <= 60),
        narrow.lines().map(line => `${stringWidth(line)}:${line}`).join('\n'))
      if (CAPTURE) console.log(`--- capture: SessionSupervisor + WorkspaceDirsEditor 60 cols (AlternateScreen headless) ---\n${narrow.lines().join('\n')}\n---`)
      await narrow.write('\u001b')
    } finally {
      narrow.close()
    }
  }

  // R1: an active approval owns the keyboard; the mounted folder editor keeps
  // its staged state without handling digits, Return or Esc.
  {
    const approvalSnapshot: PermissionPanelSnapshot = {
      key: 'bg-approval-1',
      toolName: 'Bash',
      agentId: 'bg-agent',
      command: 'rm -rf /tmp/test',
    }
    const app = await mountSupervisor({
      registry: [
        { id: 'w-alpha-first', path: alphaDir, title: 'Alpha', present: true, sessionCount: 0, directories: [alphaDir, apiDir], unavailableDirectories: [] },
      ],
      sessions: [sessionRow({ id: 'alpha-a', title: { text: 'alpha one', source: 'prompt' } })],
      cwd: alphaDir,
      agentId: 'alpha-a',
      rows: 36,
    })
    try {
      await settled(() => app.text().includes('Sessions in Alpha'), { timeoutMs: 6_000 })
      await app.write('\u001b[D')
      await app.write('\r')
      await settled(() => app.text().includes('Manage folders'), { timeoutMs: 2_000 })
      await app.write('\u001b[B\u001b[B\r')
      await settled(() => app.text().includes('Workspace folders · Alpha'), { timeoutMs: 2_500 })
      await app.write('a')
      await app.write('draft')
      await settled(() => app.text().includes('draft') && app.text().includes('＋'), { timeoutMs: 1_500 })
      app.setApproval(approvalSnapshot)
      await settled(() => app.text().includes('rm -rf /tmp/test') && app.text().includes('Workspace folders · Alpha'), { timeoutMs: 2_500 })

      app.send('1')
      check('R1: a digit during an active approval approves it without typing into the folder editor',
        await settled(() => app.approvals.length === 1 && app.text().includes('＋') && !app.text().includes('draft1')
          && app.setCalls.length === 0, { timeoutMs: 1_500 })
          && app.approvals[0]?.outcome === 'allowed-once'
          && app.approvals[0]?.decision.key === 'bg-approval-1',
        JSON.stringify({ approvals: app.approvals, setCalls: app.setCalls, text: app.text() }))

      app.send('\r')
      check('R1: Return approves the parked approval without committing or saving the staged folder',
        await settled(() => app.approvals.length === 2 && app.text().includes('＋') && app.setCalls.length === 0, { timeoutMs: 1_500 })
          && app.approvals.at(-1)?.outcome === 'allowed-once',
        JSON.stringify({ approvals: app.approvals, setCalls: app.setCalls, text: app.text() }))

      app.send('\u001b')
      check('R1: Esc rejects the parked approval without cancelling or closing the folder editor',
        await settled(() => app.approvals.length === 3 && app.approvals.at(-1)?.outcome === 'rejected'
          && app.text().includes('Workspace folders · Alpha') && app.text().includes('＋')
          && app.setCalls.length === 0, { timeoutMs: 1_500 }),
        JSON.stringify({ approvals: app.approvals, setCalls: app.setCalls, text: app.text() }))
    } finally {
      app.close()
    }
  }

  {
    const app = await mountSupervisor({
      registry: [
        { id: 'w-alpha-first', path: alphaDir, title: 'Alpha', present: true, sessionCount: 0, directories: [alphaDir, apiDir], unavailableDirectories: [] },
      ],
      sessions: [sessionRow({ id: 'alpha-a', title: { text: 'alpha one', source: 'prompt' } })],
      cwd: alphaDir,
      agentId: 'alpha-a',
      rows: 36,
    })
    try {
      await settled(() => app.text().includes('Sessions in Alpha'), { timeoutMs: 6_000 })
      await app.write('\u001b[D')
      await app.write('\r')
      await settled(() => app.text().includes('Manage folders'), { timeoutMs: 2_000 })
      await app.write('\u001b[B\u001b[B\r')
      await settled(() => app.text().includes('Workspace folders · Alpha'), { timeoutMs: 2_500 })
      app.setApproval({ key: 'bg-approval-2', toolName: 'Bash', agentId: 'bg-agent', command: 'echo hi' })
      await settled(() => app.text().includes('echo hi'), { timeoutMs: 2_500 })
      app.send('\u001b')
      check('R1: Esc while parked on an approval does not close the folder editor',
        await settled(() => app.approvals.length === 1 && app.approvals.at(-1)?.outcome === 'rejected'
          && app.text().includes('Workspace folders · Alpha') && app.setCalls.length === 0, { timeoutMs: 1_500 }),
        JSON.stringify({ approvals: app.approvals, text: app.text() }))
    } finally {
      app.close()
    }
  }

  // R2: while the editor is open, clicks on the workspace rail and its context
  // menu cannot switch the edit target to another workspace.
  {
    const app = await mountSupervisor({
      registry: [
        { id: 'w-alpha-first', path: alphaDir, title: 'Alpha', present: true, sessionCount: 0, directories: [alphaDir, apiDir], unavailableDirectories: [] },
        { id: 'w-beta', path: betaDir, title: 'Beta', present: true, sessionCount: 0, directories: [betaDir], unavailableDirectories: [] },
      ],
      sessions: [
        sessionRow({ id: 'alpha-a', title: { text: 'alpha one', source: 'prompt' } }),
        sessionRow({ id: 'beta-one', title: { text: 'beta session', source: 'prompt' }, cwd: betaDir }),
      ],
      cwd: alphaDir,
      agentId: 'alpha-a',
      rows: 32,
    })
    try {
      await settled(() => app.text().includes('Sessions in Alpha'), { timeoutMs: 6_000 })
      await app.write('\u001b[D')
      await app.write('\r')
      await settled(() => app.text().includes('Manage folders'), { timeoutMs: 2_000 })
      await app.write('\u001b[B\u001b[B\r')
      await settled(() => app.text().includes('Workspace folders · Alpha') && app.text().includes(apiDir), { timeoutMs: 2_500 })
      const betaCell = findText(app.term, 'Beta')
      check('R2: Beta rail row is visible outside the editor', betaCell !== null, app.text())
      if (betaCell !== null) {
        const col = betaCell.col + 1
        const row = betaCell.row + 1
        app.send(`\u001b[<2;${col};${row}M\u001b[<2;${col};${row}m`)
        await app.write('\u001b[B')
        check('R2: right-clicking another workspace row while editing does not open its menu or change the target',
          await settled(() => app.lines().some(line => line.includes('❯') && line.includes(apiDir)), { timeoutMs: 1_500 })
            && !app.text().includes('Manage folders')
            && app.text().includes('Workspace folders · Alpha')
            && !app.text().includes('Workspace folders · Beta'),
          app.text())
        app.send(`\u001b[<0;${col};${row}M\u001b[<0;${col};${row}m`)
        await app.write('\u001b[A')
        check('R2: left-clicking another workspace row while editing does not switch the selected workspace',
          await settled(() => app.text().includes('Workspace folders · Alpha') && !app.text().includes('beta session'), { timeoutMs: 1_500 })
            && !app.text().includes('Workspace folders · Beta'),
          app.text())
      }
    } finally {
      app.close()
    }
  }
}

// ── 7. Source-level wiring guards for startup and slash dispatch ─────────────

{
  const pluginSource = readFileSync(join(repoRoot, 'src', 'dsh-adapter', 'plugin.ts'), 'utf8')
  const workspaceSource = readFileSync(join(repoRoot, 'src', 'dsh-adapter', 'workspace.ts'), 'utf8')
  const chatSource = readFileSync(join(repoRoot, 'src', 'screens', 'Chat.tsx'), 'utf8')
  const completionsSource = readFileSync(join(repoRoot, 'src', 'dsh-adapter', 'channel', 'command-completions.ts'), 'utf8')
  const supervisorSource = readFileSync(join(repoRoot, 'src', 'screens', 'SessionSupervisor.tsx'), 'utf8')
  const commandsSource = readFileSync(join(repoRoot, 'src', 'screens', 'chat', 'workspaceFolderCommands.ts'), 'utf8')
  check('plugin startup consumes launch extras, validates paths, and syncs before attach',
    pluginSource.includes('WORKSPACE_EXTRA_DIRECTORIES_ENV')
      && pluginSource.includes('parseWorkspaceExtraDirectories')
      && pluginSource.includes('validateWorkspaceExtraDirectories')
      && pluginSource.includes('attachLaunchWorkspaceSession')
      && /attachLaunchWorkspaceSession\(ctx, \{[\s\S]{0,500}headerCwd: agent\.session\.header\.cwd[\s\S]{0,500}launchDirectory,/u.test(pluginSource)
      && pluginSource.includes('takeOpened(opened, startupMeta.cwd)')
      && /openDshSession[\s\S]{0,700}takeOpened\(created\)/u.test(pluginSource)
      && pluginSource.includes("backendChoice !== 'dsh'")
      && pluginSource.includes("outcome.synced === 'unsupported'")
      && pluginSource.includes("outcome.synced === 'failed'")
      && pluginSource.includes("workspace-extras-sync-failed")
      && pluginSource.includes('notifyChannel(workspaceExtrasNotice.text'),
    'plugin startup wiring')
  check('workspace adapter sync targets the resolved directory and isolates sync from attach',
    workspaceSource.includes('export async function attachLaunchWorkspaceSession')
      && workspaceSource.includes('const ownershipCwd = launch.headerCwd ?? launch.launchDirectory ?? launch.fallbackCwd')
      && /try \{\s+synced = await syncWorkspaceEnvironmentForLaunch[\s\S]{0,500}catch \(error\)[\s\S]{0,400}attachSessionToWorkspace/u.test(workspaceSource))
  check('workspace adapter keeps public shim free of setRegistryWorkspaceDirectories',
    workspaceSource.includes('export async function syncWorkspaceEnvironmentForLaunch')
      && !readFileSync(join(repoRoot, 'src', 'workspaces.ts'), 'utf8').includes('setRegistryWorkspaceDirectories'))
  check('supervisor gates the folder editor behind approvals and blocks underlying rail/menu/tab clicks',
    /<WorkspaceDirsEditor[\s\S]{0,700}key=\{dirsEditor\.entry\.id\}[\s\S]{0,700}isActive=\{approval === null\}/u.test(supervisorSource)
      && (supervisorSource.match(/if \(dirsEditor !== undefined\) return/gu) ?? []).length >= 6
      && supervisorSource.includes('if (dirsEditor === undefined) switchTab(id)'))
  check('folder commands fence async races through symlinks and serialize writes',
    commandsSource.includes('realpathSync')
      && commandsSource.includes('serializeWorkspaceWrite')
      && commandsSource.includes('snapshotOrigin')
      && commandsSource.includes('originChanged'))
  check('Chat dispatches all folder subcommands and advertises them in menu/completions',
    ["subcommand === 'dirs'", "subcommand === 'add-dir'", "subcommand === 'remove-dir'"].every(branch => chatSource.includes(branch))
      && ["id: 'dirs'", "id: 'add-dir'", "id: 'remove-dir'"].every(entry => chatSource.includes(entry))
      && ["name: 'dirs'", "name: 'add-dir'", "name: 'remove-dir'"].every(entry => completionsSource.includes(entry)))
}

// ── 8. Legacy v2/v3 fallback: no environments, no multi-folder controls ──────

console.log('legacy hosts: v2 registry keeps main-folder behavior and hides multi-folder controls')
{
  const v2Root = mkdtempSync(join(sandbox, 'v2-'))
  const presentDir = join(v2Root, 'present')
  const missingDir = join(v2Root, 'missing')
  mkdirSync(presentDir)
  const attachedSessions: string[] = []
  const records = new Map<string, Record<string, unknown>>([
    ['v2-present', { id: 'v2-present', path: presentDir, title: 'Present', async setTitle(title: string) { this.title = title }, async status() { return 'ok' }, async attachSession(id: string) { attachedSessions.push(`present:${id}`) } }],
    ['v2-missing', { id: 'v2-missing', path: missingDir, title: 'Missing', async setTitle(title: string) { this.title = title }, async status() { return 'missing-dir' }, async attachSession(id: string) { attachedSessions.push(`missing:${id}`) } }],
  ])
  const v2Registry = {
    list: () => [...records.values()],
    async create(path: string, title?: string) {
      const record = { id: `v2-${records.size}`, path, title: title ?? 'New', async setTitle(next: string) { this.title = next }, async attachSession(id: string) { attachedSessions.push(`created:${id}`) } }
      records.set(record.id, record)
      return record
    },
    async delete(id: string) { return records.delete(String(id)) },
    resolveByPath: async (path: string) => [...records.values()].find(record => record.path === path),
  }
  const { Context } = await import('@deepseek-ai/cordis')
  const ctx = new Context()
  try {
    await ctx.plugin(TuiWorkspaceRuntime)
    ctx.provide('workspaceRegistry', v2Registry)
    const entries = await listRegistryWorkspaces(ctx.tuiWorkspaces)
    const host = getHostWorkspaceRuntime(ctx.tuiWorkspaces)
    check('v2 registry rows keep path/present and leave directories undefined',
      entries.length === 2 && entries[0]?.path === presentDir && entries[0]?.present === true
        && entries[1]?.present === false && entries[0]?.directories === undefined && entries[0]?.unavailableDirectories === undefined,
      JSON.stringify(entries))
    check('legacy host leaves host.setWorkspaceDirectories undefined',
      host !== undefined && host.setWorkspaceDirectories === undefined)
    check('launch sync reports unsupported on a legacy host without environments',
      await syncWorkspaceEnvironmentForLaunch(ctx, presentDir, ['/anything']) === 'unsupported')
    check('legacy main-folder attach still works',
      await attachSessionToWorkspace(ctx, presentDir, 'legacy-session') === true
      && attachedSessions.includes('present:legacy-session'),
      JSON.stringify(attachedSessions))
  } finally {
    await ctx.fiber.dispose()
    rmSync(v2Root, { recursive: true, force: true })
  }
}

// ── 9. Adapter / ChannelUi exposure and /workspace folder commands ───────────

console.log('ChannelUi: optional setWorkspaceDirectories exposure and /workspace commands')
{
  const { Context } = await import('@deepseek-ai/cordis')
  const { default: Storage } = await import('@deepseek-ai/dsh-storage')
  const StorageDomain = await import('@deepseek-ai/dsh-storage-domain')
  const StorageJson = await import('@deepseek-ai/dsh-storage-json')
  const { default: WorkspaceRegistry } = await import('@deepseek-ai/dsh-workspace')
  const root = mkdtempSync(join(sandbox, 'channel-'))
  const mainDir = join(root, 'main')
  const addDir = join(root, 'add')
  const nestedExtra = join(mainDir, 'extra')
  mkdirSync(nestedExtra, { recursive: true })
  mkdirSync(addDir)
  const hostCtx = new Context()
  const disposers: Array<() => unknown> = []
  const remember = (value: unknown) => { if (typeof value === 'function') disposers.push(value) }
  try {
    remember(await hostCtx.plugin(Storage))
    remember(await hostCtx.plugin(StorageJson, { root: join(root, 'storages') }))
    remember(await hostCtx.plugin(StorageDomain, { backend: 'json' }))
    hostCtx.provide('sessionPersistence', { async list() { return [] } })
    hostCtx.provide('sessions', { get: () => undefined, list: () => [] })
    remember(await hostCtx.plugin(WorkspaceRegistry))
    remember(await hostCtx.plugin(TuiWorkspaceRuntime))
    const workspace = await hostCtx.workspaceRegistry.create(mainDir)
    await hostCtx.workspaceRegistry.environments.setResources(workspace.defaultEnvironmentId, [
      { kind: 'dir', path: mainDir }, { kind: 'dir', path: addDir },
    ])
    const runtime = hostCtx.tuiWorkspaces
    const services: Record<string, unknown> = {
      tuiWorkspaces: runtime,
      workspaceRegistry: hostCtx.workspaceRegistry,
      settings: { describe: () => [], get: () => ({}), mutate: async () => undefined },
      credentials: { resolve: async () => undefined, set: async () => undefined, unset: async () => undefined },
      llm: { listConfigurableProviders: () => [], discoverModels: async () => [] },
    }
    const channelCtx = {
      on: () => () => undefined,
      effect: (setup: () => () => void) => setup(),
      get: (name: string) => services[name],
      logger: { warn() {}, info() {}, debug() {} },
    } as never
    const makeAgent = (id: string) => ({
      id,
      status: 'idle',
      options: {},
      session: { id: `${id}-session`, seq: 0, events: [], header: { cwd: mainDir } },
      ctx: { on: () => () => undefined },
      followup() {}, steer() {}, cancel() {}, inbox: { remove: () => true },
    })
    const dshOptions = { model: 'm', provider: 'p', cwd: mainDir, activity: false, initialHistory: [] }

    {
      const raw = createChannel(channelCtx, makeAgent('dsh-workspace') as never, dshOptions as never)
      const lease = createChannelUiLease(() => true)
      const uiChannel = createChannelUi(raw, 'new', lease)
      check('0.4 DSH channel exposes setWorkspaceDirectories on raw and guarded UI',
        typeof raw.setWorkspaceDirectories === 'function'
        && typeof uiChannel.setWorkspaceDirectories === 'function'
        && uiChannel.listWorkspaceRegistry !== undefined)
      const updated = await uiChannel.setWorkspaceDirectories!(String(workspace.id), [mainDir, addDir, extraDir])
      check('guarded UI setter updates the real registry and returns final folders',
        JSON.stringify(updated) === JSON.stringify([mainDir, addDir, extraDir])
        && JSON.stringify(hostCtx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)) === JSON.stringify(mainDir),
        JSON.stringify(updated))
      const listed = await uiChannel.listWorkspaceRegistry()
      check('channel listRegistry carries folders and unavailable markers',
        listed.length === 1 && listed[0]?.directories?.length === 3, JSON.stringify(listed))
      // Shadow policy denies the mutating setter (same guard class as rename/remove).
      const shadowLease = createChannelUiLease(() => true)
      const shadow = createChannelUi(raw, 'passive-shadow', shadowLease)
      let shadowError = ''
      try {
        await shadow.setWorkspaceDirectories?.(String(workspace.id), [mainDir])
      } catch (error) {
        shadowError = error instanceof Error ? error.message : String(error)
      }
      check('passive-shadow denies setWorkspaceDirectories', /shadow policy denies/.test(shadowError), shadowError)
      shadowLease.dispose()
      lease.dispose()
      raw.releaseContributions()
    }
    {
      const nonDsh = {
        ref: { backendId: 'claude', sessionId: 'non-dsh' }, cwd: mainDir, status: 'idle', capabilities: { native: {} },
        history: async () => [], subscribe: () => () => undefined,
        submit: async () => ({ accepted: true }), cancel: async () => ({ stillQueued: [], outcome: 'confirmed' as const }),
        dispose: async () => undefined,
      }
      const raw = createChannel(channelCtx, nonDsh as never, dshOptions as never)
      const lease = createChannelUiLease(() => true)
      const uiChannel = createChannelUi(raw, 'new', lease)
      check('non-DSH channel keeps setWorkspaceDirectories undefined',
        raw.setWorkspaceDirectories === undefined && uiChannel.setWorkspaceDirectories === undefined)
      lease.dispose()
      raw.releaseContributions()
    }

    // /workspace dirs|add-dir|remove-dir through the extracted command handlers
    // over real registry output (with duplicate same-cwd rows for first-match).
    const entries = await listRegistryWorkspaces(runtime)
    const duplicateEntries = [
      ...entries,
      { id: 'duplicate-second', path: mainDir, title: 'Duplicate second', present: true, sessionCount: 0, directories: [mainDir, docsDir] },
    ]
    const host = {
      cwd: mainDir,
      pushed: [] as { title: string; lines: readonly string[] }[],
      notices: [] as string[],
      calls: [] as { id: string; dirs: readonly string[] }[],
      async listWorkspaceRegistry() {
        return [
          ...await listRegistryWorkspaces(runtime),
          { id: 'duplicate-second', path: mainDir, title: 'Duplicate second', present: true, sessionCount: 0, directories: [mainDir, docsDir] },
        ]
      },
      async setWorkspaceDirectories(id: string, dirs: readonly string[]) {
        this.calls.push({ id, dirs })
        const updated = await setRegistryWorkspaceDirectories(runtime, id, dirs)
        return updated
      },
      pushLocal(title: string, lines: readonly string[]) { this.pushed.push({ title, lines }) },
      notify(text: string) { this.notices.push(text); return () => undefined },
    }
    check('workspaceEntryForCwd picks the first matching main row, not a duplicate',
      workspaceEntryForCwd(duplicateEntries, mainDir)?.id === entries[0]?.id,
      JSON.stringify({ picked: workspaceEntryForCwd(duplicateEntries, mainDir)?.id, first: entries[0]?.id }))
    await showWorkspaceDirectories(host)
    check('/workspace dirs prints ordered folders with main/unavailable tags',
      host.pushed.length === 1 && host.pushed[0]?.title === '/workspace dirs'
        && host.pushed[0]?.lines.some(line => line.includes('[Main folder]') && line.includes(mainDir))
        && host.pushed[0]?.lines.some(line => line.includes('[Unavailable]') && line.includes(docsDir)) === false,
      JSON.stringify(host.pushed))
    await addWorkspaceDirectory(host, './extra')
    check('/workspace add-dir resolves relative to main folder and writes the representative workspace',
      host.calls.length === 1 && host.calls[0]?.id === entries[0]?.id
        && JSON.stringify(host.calls[0]?.dirs) === JSON.stringify([mainDir, addDir, extraDir, nestedExtra])
        && host.notices.at(-1)?.includes('applies from the next turn') === true,
      JSON.stringify({ calls: host.calls, notices: host.notices }))
    await removeWorkspaceDirectory(host, addDir)
    check('/workspace remove-dir removes an additional folder and says next turn',
      host.calls.length === 2 && JSON.stringify(host.calls[1]?.dirs) === JSON.stringify([mainDir, extraDir, nestedExtra])
        && host.notices.at(-1)?.includes('applies from the next turn') === true,
      JSON.stringify({ calls: host.calls, notices: host.notices }))
    await removeWorkspaceDirectory(host, mainDir)
    check('/workspace remove-dir refuses the main folder with a set-main hint',
      host.calls.length === 2 && host.notices.at(-1)?.includes('make another folder main'), host.notices.at(-1))
    await removeWorkspaceDirectory(host, 'nope')
    check('/workspace remove-dir reports a folder not in the workspace',
      host.notices.at(-1)?.includes('Not a folder of this workspace'), host.notices.at(-1))
    await addWorkspaceDirectory(host, '')
    check('/workspace add-dir with empty input prints usage', host.notices.at(-1)?.includes('Usage: /workspace add-dir'), host.notices.at(-1))
    const unsupportedHost = { ...host, setWorkspaceDirectories: undefined, notices: [] as string[], pushed: [] }
    await showWorkspaceDirectories(unsupportedHost)
    await addWorkspaceDirectory(unsupportedHost, './x')
    await removeWorkspaceDirectory(unsupportedHost, './x')
    check('legacy/non-DSH hosts get clear unsupported notices for all three commands',
      unsupportedHost.notices.length === 3 && unsupportedHost.notices.every(text => text.includes('not supported by this host')),
      JSON.stringify(unsupportedHost.notices))
    // add-dir failure surfaces the host error without crashing.
    const failingHost = { ...host, notices: [] as string[], async setWorkspaceDirectories() { throw new Error('environment directory is listed twice') } }
    await addWorkspaceDirectory(failingHost, './api')
    check('/workspace add-dir failure surfaces the upstream error', failingHost.notices.at(-1)?.includes('listed twice'), failingHost.notices.at(-1))

    // R5: symlinked main/additional folders match their realpath-normalized
    // registry resources (macOS /tmp, /var and arbitrary workspace symlinks).
    const linkRoot = join(root, 'links')
    const newDir = join(root, 'linked-new')
    mkdirSync(linkRoot, { recursive: true })
    mkdirSync(newDir)
    const linkMain = join(linkRoot, 'link-main')
    const linkExtra = join(linkRoot, 'link-extra')
    const linkNew = join(linkRoot, 'link-new')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    let symlinksReady = true
    try {
      symlinkSync(mainDir, linkMain, linkType)
      symlinkSync(extraDir, linkExtra, linkType)
      symlinkSync(newDir, linkNew, linkType)
    } catch {
      symlinksReady = false
    }
    if (symlinksReady) {
      const symlinkHost = {
        cwd: linkMain,
        pushed: [] as { title: string; lines: readonly string[] }[],
        notices: [] as string[],
        calls: [] as { id: string; dirs: readonly string[] }[],
        async listWorkspaceRegistry() {
          return [...await listRegistryWorkspaces(runtime)]
        },
        async setWorkspaceDirectories(id: string, dirs: readonly string[]) {
          this.calls.push({ id, dirs })
          return setRegistryWorkspaceDirectories(runtime, id, dirs)
        },
        pushLocal(title: string, lines: readonly string[]) { this.pushed.push({ title, lines }) },
        notify(text: string) { this.notices.push(text); return () => undefined },
      }
      const symlinkEntries = await listRegistryWorkspaces(runtime)
      check('R5: workspaceEntryForCwd matches a symlinked main folder against realpath resources',
        workspaceEntryForCwd(symlinkEntries, linkMain)?.id === String(workspace.id),
        JSON.stringify({ entries: symlinkEntries.map(entry => entry.path), linkMain }))
      await showWorkspaceDirectories(symlinkHost)
      check('R5: /workspace dirs works from a symlinked main folder',
        symlinkHost.pushed.length === 1
          && symlinkHost.pushed[0]?.lines.some(line => line.includes(mainDir)),
        JSON.stringify({ pushed: symlinkHost.pushed, notices: symlinkHost.notices }))
      await addWorkspaceDirectory(symlinkHost, linkNew)
      check('R5: /workspace add-dir stores the physical path and reports the setter result',
        symlinkHost.calls.length === 1
          && symlinkHost.notices.at(-1)?.includes(newDir) === true
          && symlinkHost.notices.at(-1)?.includes(linkNew) === false
          && JSON.stringify(await listRegistryWorkspaces(runtime).then(list => list[0]?.directories))
            === JSON.stringify([mainDir, extraDir, nestedExtra, newDir]),
        JSON.stringify({ calls: symlinkHost.calls, notices: symlinkHost.notices }))
      check('R5: workspaceEntryForCwd matches a symlinked additional folder',
        workspaceEntryForCwd(await listRegistryWorkspaces(runtime), linkExtra)?.id === String(workspace.id))
      await removeWorkspaceDirectory(symlinkHost, linkNew)
      check('R5: /workspace remove-dir removes a symlink-spelled additional folder',
        symlinkHost.calls.length === 2
          && symlinkHost.notices.at(-1)?.includes('applies from the next turn') === true
          && JSON.stringify(await listRegistryWorkspaces(runtime).then(list => list[0]?.directories))
            === JSON.stringify([mainDir, extraDir, nestedExtra]),
        JSON.stringify({ calls: symlinkHost.calls, notices: symlinkHost.notices }))
      await removeWorkspaceDirectory(symlinkHost, linkExtra)
      check('R5: /workspace remove-dir matches an additional folder through a symlink',
        symlinkHost.calls.length === 3
          && symlinkHost.notices.at(-1)?.includes('applies from the next turn') === true
          && JSON.stringify(await listRegistryWorkspaces(runtime).then(list => list[0]?.directories))
            === JSON.stringify([mainDir, nestedExtra]),
        JSON.stringify({ calls: symlinkHost.calls, notices: symlinkHost.notices }))
    } else {
      check('R5: symlink checks skipped (symlinks unavailable on this platform)', true)
    }

    // R6: async binding/cwd fences abort stale output and writes; concurrent
    // add/remove commands serialize instead of losing an update.
    const r6Root = join(root, 'r6')
    const r6A = join(r6Root, 'a')
    const r6B = join(r6Root, 'b')
    const r6Extra1 = join(r6Root, 'extra-1')
    const r6Extra2 = join(r6Root, 'extra-2')
    for (const dir of [r6A, r6B, r6Extra1, r6Extra2]) mkdirSync(dir, { recursive: true })
    const r6State = new Map<string, { id: string; path: string; title: string; dirs: string[] }>([
      ['w-a', { id: 'w-a', path: r6A, title: 'A', dirs: [r6A] }],
      ['w-b', { id: 'w-b', path: r6B, title: 'B', dirs: [r6B] }],
    ])
    let r6Cwd = r6A
    let r6Generation = 1
    let r6Gate = false
    let r6GateStarted: (() => void) | undefined
    let r6GateRelease: (() => void) | undefined
    const r6Notices: string[] = []
    const r6Pushed: string[] = []
    const r6Writes: string[] = []
    const r6Host = {
      get cwd(): string { return r6Cwd },
      get agentBindingGeneration(): number { return r6Generation },
      async listWorkspaceRegistry() {
        if (r6Gate) {
          r6Gate = false
          r6GateStarted?.()
          await new Promise<void>(resolve => { r6GateRelease = resolve })
        } else {
          await Promise.resolve()
        }
        return [...r6State.values()].map(entry => ({
          id: entry.id,
          path: entry.path,
          title: entry.title,
          present: true,
          sessionCount: 0,
          directories: [...entry.dirs],
        }))
      },
      async setWorkspaceDirectories(id: string, dirs: readonly string[]) {
        await Promise.resolve()
        const entry = r6State.get(id)!
        entry.dirs = [...dirs]
        r6Writes.push(`${id}:${dirs.join('|')}`)
        return [...dirs]
      },
      pushLocal(_title: string, lines: readonly string[]) { r6Pushed.push(...lines) },
      notify(text: string) { r6Notices.push(text); return () => undefined },
    }
    {
      r6Gate = true
      const started = new Promise<void>(resolve => { r6GateStarted = resolve })
      const pendingAdd = addWorkspaceDirectory(r6Host, r6Extra1)
      await started
      r6Cwd = r6B
      r6Generation = 2
      r6GateRelease?.()
      await pendingAdd
      check('R6: switching cwd during the async list aborts the write instead of editing the new workspace',
        r6Writes.length === 0 && r6Notices.length === 0
          && JSON.stringify(r6State.get('w-a')?.dirs) === JSON.stringify([r6A])
          && JSON.stringify(r6State.get('w-b')?.dirs) === JSON.stringify([r6B]),
        JSON.stringify({ writes: r6Writes, notices: r6Notices, a: r6State.get('w-a')?.dirs, b: r6State.get('w-b')?.dirs }))
    }
    {
      r6Cwd = r6A
      r6Generation = 3
      r6Gate = true
      const started = new Promise<void>(resolve => { r6GateStarted = resolve })
      const pendingShow = showWorkspaceDirectories(r6Host)
      await started
      r6Generation = 4
      r6GateRelease?.()
      await pendingShow
      check('R6: a binding generation change during the read aborts the stale /workspace dirs output',
        r6Pushed.length === 0 && r6Notices.length === 0,
        JSON.stringify({ pushed: r6Pushed, notices: r6Notices }))
    }
    {
      r6State.set('w-a', { id: 'w-a', path: r6A, title: 'A', dirs: [r6A, r6Extra1, r6Extra2] })
      r6Writes.length = 0
      r6Notices.length = 0
      await Promise.all([
        removeWorkspaceDirectory(r6Host, r6Extra1),
        removeWorkspaceDirectory(r6Host, r6Extra2),
      ])
      check('R6: concurrent remove-dir commands serialize without resurrecting a removed folder',
        JSON.stringify(r6State.get('w-a')?.dirs) === JSON.stringify([r6A])
          && r6Notices.length === 2 && r6Notices.every(text => text.includes('applies from the next turn')),
        JSON.stringify({ dirs: r6State.get('w-a')?.dirs, notices: r6Notices, writes: r6Writes }))
    }
    {
      r6State.set('w-a', { id: 'w-a', path: r6A, title: 'A', dirs: [r6A] })
      r6Writes.length = 0
      r6Notices.length = 0
      await Promise.all([
        addWorkspaceDirectory(r6Host, r6Extra1),
        addWorkspaceDirectory(r6Host, r6Extra2),
      ])
      const finalDirs = r6State.get('w-a')?.dirs ?? []
      check('R6: concurrent add-dir commands serialize without losing an added folder',
        JSON.stringify(finalDirs) === JSON.stringify([r6A, r6Extra1, r6Extra2])
          && r6Notices.length === 2 && r6Notices.every(text => text.includes('applies from the next turn')),
        JSON.stringify({ dirs: finalDirs, notices: r6Notices, writes: r6Writes }))
    }
  } finally {
    for (const dispose of disposers.reverse()) await dispose()
    rmSync(root, { recursive: true, force: true })
  }
}

rmSync(sandbox, { recursive: true, force: true })
if (failures > 0) {
  console.error(`verify-workspace-environments: ${failures}/${checks} failed`)
  process.exit(1)
}
console.log(`All workspace-environments checks passed (${checks} checks).`)
