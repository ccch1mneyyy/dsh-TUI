/**
 * Focused regression suite for startup composition & perceived-launch
 * optimizations (perf/compose-perceived):
 *   1. TimeSlicedInclude wave chunking, event-loop yielding, stopping() abort & restore (#2197)
 *   2. Initial HMR one-shot fingerprint guard: skip no-op, allow real edits & requiredIds, auto-unbind (#2196)
 *   3. Priority bundled-preset registration + background parallel rest + barrier + teardown safety (S4-1)
 *   4. findHostDsh warm cache hit + invalidation on PATH / earlier-dir / mtime change (S2-3)
 *   5. resolvePersistedSessionMetadata single JSONL read (S4-2)
 *   6. Startup skill-snapshot & session-listing deduplication (S4-3)
 *
 * Run: node --import tsx/esm scripts/verify-startup-perf-compose.ts
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  findHostDsh,
  installInitialHmrGuard,
  installTimeSlicedInclude,
  snapshotProfileConfigFiles,
} from '../src/dsh-adapter/host-dsh.js'
import { awaitBundledPresetsReady, registerBundledPresets } from '../src/dsh-adapter/bundled-presets.js'
import { resolvePersistedSessionMetadata } from '../src/dsh-adapter/presets.js'
import { createChannel } from '../src/dsh-adapter/channel.js'
import { spawnablePath } from '../src/backends/codex/rpc/binary.js'
import { settled } from './lib/term-test.mjs'

let passed = 0
const check = (label: string, ok: boolean, detail?: unknown): void => {
  assert.ok(ok, detail === undefined ? label : `${label}: ${JSON.stringify(detail)}`)
  passed += 1
  console.log(`PASS ${label}`)
}

const root = mkdtempSync(join(tmpdir(), 'verify-startup-perf-compose-'))
try {
  // ── 1. TimeSlicedInclude (#2197) ───────────────────────────────────────
  {
    const createdOrder: string[] = []
    let timerTicksDuringCompose = 0
    let yields = 0
    let busyMs = 0

    class FakeInclude {
      root: {
        data: unknown[]
        ctx: { logger: { error(error: unknown): void } }
        create(options: { id: string }): Promise<void>
        update(config: { id: string }[]): Promise<void>
      }
      constructor() {
        const self = this
        this.root = {
          data: [],
          ctx: { logger: { error(error: unknown) { throw error } } },
          async create(options: { id: string }) {
            await self.import(options.id)
            createdOrder.push(options.id)
          },
          async update(config: { id: string }[]) {
            this.data = config
            await Promise.all(config.map(item => this.create(item)))
          },
        }
      }
      async import(_name: string): Promise<unknown> {
        // Burn a tiny synchronous slice to force budget exceedance.
        const end = performance.now() + 6
        while (performance.now() < end) busyMs += 1
        return { ok: true }
      }
    }

    const loader = { builtins: {} as Record<string, unknown> }
    const restore = installTimeSlicedInclude(loader, {
      budgetMs: 10,
      waveSize: 4,
      onYield: () => { yields += 1 },
    })
    loader.builtins.include = FakeInclude
    const WrappedCtor = loader.builtins.include as new () => FakeInclude
    check('TimeSlicedInclude wraps loader.builtins.include while composing', WrappedCtor !== FakeInclude)

    const instance = new WrappedCtor()
    let composing = true
    const heartbeat = (): void => {
      if (!composing) return
      timerTicksDuringCompose += 1
      setImmediate(heartbeat)
    }
    setImmediate(heartbeat)

    const entries = Array.from({ length: 12 }, (_, index) => ({ id: `row-${index}` }))
    await instance.root.update(entries)
    composing = false
    const wave0 = new Set(createdOrder.slice(0, 4))
    const wave1 = new Set(createdOrder.slice(4, 8))
    const wave2 = new Set(createdOrder.slice(8, 12))
    check('TimeSlicedInclude processes all entries in strict wave boundaries',
      createdOrder.length === 12
      && [0, 1, 2, 3].every(i => wave0.has(`row-${i}`))
      && [4, 5, 6, 7].every(i => wave1.has(`row-${i}`))
      && [8, 9, 10, 11].every(i => wave2.has(`row-${i}`)), createdOrder)
    check('TimeSlicedInclude yields to event loop so input/timers run mid-compose',
      yields >= 2 && timerTicksDuringCompose >= 2 && busyMs > 0, { yields, timerTicksDuringCompose })

    restore()
    check('TimeSlicedInclude restores unwrapped include builtin on cleanup', loader.builtins.include === FakeInclude)

    // Stopping mid-compose cleanly aborts remaining waves.
    let stopNow = false
    const abortedOrder: string[] = []
    class AbortInclude extends FakeInclude {
      constructor() {
        super()
        this.root.create = async (options: { id: string }) => {
          abortedOrder.push(options.id)
          if (abortedOrder.length >= 4) stopNow = true
        }
      }
    }
    const abortLoader = { builtins: {} as Record<string, unknown> }
    const restoreAbort = installTimeSlicedInclude(abortLoader, {
      budgetMs: 10,
      waveSize: 4,
      stopping: () => stopNow,
    })
    abortLoader.builtins.include = AbortInclude
    const AbortWrapped = abortLoader.builtins.include as new () => AbortInclude
    const abortInstance = new AbortWrapped()
    await abortInstance.root.update(entries)
    restoreAbort()
    check('TimeSlicedInclude aborts remaining waves promptly when stopping() flips true',
      abortedOrder.length === 4, { abortedCount: abortedOrder.length })
  }

  // ── 2. Initial HMR one-shot fingerprint guard (#2196) ──────────────────
  {
    const dir = join(root, 'hmr')
    mkdirSync(dir, { recursive: true })
    const patchFile = join(dir, 'cordis.patch.yml')
    const pkgFile = join(dir, 'package.json')
    writeFileSync(patchFile, '- id: dsh-tui\n  config:\n    fullscreen: true\n')
    writeFileSync(pkgFile, '{"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base"]}}}\n')
    const watched = [pkgFile, patchFile, join(dir, 'absent.yml')]
    const initial = snapshotProfileConfigFiles(watched)
    assert.ok(initial !== undefined)

    const CORDIS_ORIGINAL = Symbol.for('cordis.original')
    let realCalls = 0
    class FakeHmr {
      async reconcileProfile(options?: { readonly requiredIds?: readonly string[] }) {
        realCalls += 1
        return { warnings: [], pending: [], real: true, requiredIds: options?.requiredIds ?? [] }
      }
    }
    const hmr = new FakeHmr()
    const proxy = { [CORDIS_ORIGINAL]: hmr }
    const fakeCtx = { get: (name: string) => (name === 'hmr' ? proxy : undefined) }

    // Case A: identical files -> first reconcile skipped; second call (after real edit) runs real HMR!
    installInitialHmrGuard(fakeCtx as never, initial, () => snapshotProfileConfigFiles(watched), 5000)
    const first = await hmr.reconcileProfile()
    check('HMR guard skips redundant initial no-op reconcileProfile',
      realCalls === 0 && JSON.stringify(first) === JSON.stringify({ warnings: [], pending: [] }), { realCalls, first })
    check('HMR guard removes its shadow property after one-shot trigger',
      !Object.prototype.hasOwnProperty.call(hmr, 'reconcileProfile'))
    writeFileSync(patchFile, '- id: dsh-tui\n  config:\n    fullscreen: false\n')
    const second = await hmr.reconcileProfile()
    check('HMR guard preserves runtime hot-reload on subsequent calls',
      realCalls === 1 && (second as { real?: boolean }).real === true, { realCalls, second })

    // Case B: file edited DURING boot before first call -> delegates immediately!
    const snap2 = snapshotProfileConfigFiles(watched)!
    installInitialHmrGuard(fakeCtx as never, snap2, () => snapshotProfileConfigFiles(watched), 5000)
    writeFileSync(patchFile, '- id: dsh-tui\n  config:\n    fullscreen: true\n    effort: low\n')
    await hmr.reconcileProfile()
    check('HMR guard delegates immediately when config changed during boot', realCalls === 2, { realCalls })

    // Case C: explicit requiredIds always bypasses skip!
    const snap3 = snapshotProfileConfigFiles(watched)!
    installInitialHmrGuard(fakeCtx as never, snap3, () => snapshotProfileConfigFiles(watched), 5000)
    await hmr.reconcileProfile({ requiredIds: ['custom-plugin'] })
    check('HMR guard never skips explicit requiredIds reconcile calls', realCalls === 3, { realCalls })

    // Case D: short timeout auto-detaches cleanly!
    const snap4 = snapshotProfileConfigFiles(watched)!
    installInitialHmrGuard(fakeCtx as never, snap4, () => snapshotProfileConfigFiles(watched), 30)
    check('HMR guard auto-detaches after timeout when upstream emits no initial reconcile',
      await settled(() => !Object.prototype.hasOwnProperty.call(hmr, 'reconcileProfile')))
  }

  // ── 3. Priority bundled presets + background parallel registration (S4-1)
  {
    const started: string[] = []
    const completed: string[] = []
    const disposed: string[] = []
    const effects: Array<() => unknown> = []
    const gate = Promise.withResolvers<void>()
    const registry = {
      defaultId: 'standard',
      async register(definition: { id: string }) {
        started.push(definition.id)
        if (definition.id !== 'standard') await gate.promise
        completed.push(definition.id)
        return async () => { disposed.push(definition.id) }
      },
    }
    const makeCtx = (baseUrl: string): unknown => ({
      baseUrl,
      logger: { warn() {} },
      get(name: string) {
        if (name === 'loader') return { entries: () => [] }
        if (name === 'agentPresets') return registry
        return undefined
      },
      extend({ baseUrl: next }: { baseUrl: string }) { return makeCtx(next) },
      effect(cb: () => () => unknown) { effects.push(cb()) },
    })
    const ctx = makeCtx(new URL('../cordis.patch.yml', import.meta.url).href) as Context

    const registered = await registerBundledPresets(ctx, { priorityId: 'standard', deferRest: true })
    check('priority bundled-preset mount returns once priority preset is ready',
      registered === true && completed.length === 1 && completed[0] === 'standard', { started, completed })
    check('non-priority presets launch in parallel in the background',
      started.length === 5 && started[0] === 'standard' && started.includes('chat'), started)

    // Waiting on priority id resolves immediately even while gate is closed!
    let priorityReadyImmediate = false
    await awaitBundledPresetsReady(ctx, 'standard').then(() => { priorityReadyImmediate = true })
    check('awaitBundledPresetsReady returns immediately for already-mounted priority preset', priorityReadyImmediate)

    // Waiting on a deferred preset awaits background completion.
    let ptcSettled = false
    const ptcWait = awaitBundledPresetsReady(ctx, 'ptc').then(() => { ptcSettled = true })
    await new Promise(resolve => setImmediate(resolve))
    check('awaitBundledPresetsReady waits for deferred preset while background work is pending', !ptcSettled)
    gate.resolve()
    await ptcWait
    check('awaitBundledPresetsReady resolves once background presets finish',
      ptcSettled && completed.length === started.length, { ptcSettled, completed })

    for (const dispose of effects) await dispose()
    check('teardown disposes both priority and background-registered presets',
      disposed.length === started.length && new Set(disposed).size === started.length, disposed)
  }

  // ── 4. findHostDsh warm cache + invalidation (S2-3) ────────────────────
  {
    const cacheHome = join(root, 'cache-home')
    const binA = join(root, 'bin-a')
    const binB = join(root, 'bin-b')
    mkdirSync(cacheHome, { recursive: true })
    mkdirSync(binA, { recursive: true })
    mkdirSync(binB, { recursive: true })
    const makeFakeHostDir = (binDir: string, version: string): string => {
      const pkgDir = join(binDir, 'node_modules', '@deepseek-ai', 'dsh')
      mkdirSync(join(pkgDir, 'lib'), { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version }))
      writeFileSync(join(pkgDir, 'lib', 'bin.js'), '#!/usr/bin/env node\n')
      if (process.platform === 'win32') {
        writeFileSync(join(binDir, 'dsh.cmd'), '@echo off\r\n')
      } else {
        writeFileSync(join(binDir, 'dsh'), `#!/bin/sh\nexec node "${join(pkgDir, 'lib', 'bin.js')}" "$@"\n`, { mode: 0o755 })
      }
      return pkgDir
    }
    const pkgB = makeFakeHostDir(binB, '0.2.2-rc.5')
    const env: NodeJS.ProcessEnv = {
      HOME: cacheHome,
      USERPROFILE: cacheHome,
      PATH: [binA, binB].join(delimiter),
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
    }
    const first = findHostDsh(env)
    const cacheFile = join(cacheHome, '.dsh-tui', 'host-dsh-cache.json')
    check('findHostDsh resolves host and writes warm cache',
      'packageDir' in first && first.packageDir === pkgB && existsSync(cacheFile), first)
    const cachedJson = JSON.parse(readFileSync(cacheFile, 'utf8')) as { packageDir: string }
    check('findHostDsh cache records resolved packageDir', cachedJson.packageDir === pkgB)

    const second = findHostDsh(env)
    check('findHostDsh returns identical result from warm cache',
      'packageDir' in second && second.packageDir === pkgB, second)

    // Dropping a new `dsh` into an earlier PATH directory (binA) invalidates cache!
    const pkgA = makeFakeHostDir(binA, '0.2.2-rc.6')
    const future = new Date(Date.now() + 5000)
    utimesSync(binA, future, future)
    const third = findHostDsh(env)
    check('findHostDsh invalidates cache when an earlier PATH directory changes',
      'packageDir' in third && third.packageDir === pkgA, third)
  }

  // ── 5. resolvePersistedSessionMetadata single JSONL read (S4-2) ────────
  {
    let reads = 0
    const fakePersistence = {
      async open() {
        reads += 1
        return {
          header: { id: 'sess-1', cwd: root, createdAt: 1, agentPreset: 'ptc' },
          async read() {
            return {
              events: [
                { type: 'agent-preset/selected', data: { agentPreset: 'cordis' } },
                { type: 'request/header', data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-reasoner' } } } },
              ],
            }
          },
          async close() {},
        }
      },
    }
    const ctx = { get: (name: string) => (name === 'sessionPersistence' ? fakePersistence : undefined) } as unknown as Context
    const meta = await resolvePersistedSessionMetadata(ctx, SessionId('sess-1'))
    check('resolvePersistedSessionMetadata reads persisted log once for both preset and route',
      reads === 1 && meta.preset === 'cordis' && meta.route?.provider === 'deepseek-official' && meta.route?.model === 'deepseek-reasoner',
      { reads, meta })
  }

  // ── 6. Startup skill-snapshot & session-listing dedup (S4-3) ───────────
  {
    let skillSnapshots = 0
    let sessionLists = 0
    const prevHome = process.env.HOME
    const prevUserProfile = process.env.USERPROFILE
    const prevDshHome = process.env.DSH_HOME
    const fakeHome = join(root, 'channel-home')
    mkdirSync(fakeHome, { recursive: true })
    process.env.HOME = fakeHome
    process.env.USERPROFILE = fakeHome
    process.env.DSH_HOME = fakeHome
    try {
      const ctx = new Context()
      ctx.provide('skills' as never, {
        async snapshot() {
          skillSnapshots += 1
          await new Promise(resolve => setTimeout(resolve, 20))
          return {
            complete: true,
            skills: [{
              name: 'demo-skill',
              description: 'Demo skill',
              source: 'bundled',
              invocation: { modelInvocable: true, userInvocable: true },
            }],
          }
        },
        async get() { return undefined },
      } as never)
      ctx.provide('systemPrompt' as never, {
        assemble: async () => ({ sections: [], contexts: [], tools: [{ name: 'skill' }], variables: {} }),
      } as never)
      ctx.provide('commands' as never, {
        list: () => [],
        find: () => undefined,
        register: () => () => undefined,
      } as never)
      ctx.provide('sessionPersistence' as never, {
        async list() {
          sessionLists += 1
          await new Promise(resolve => setTimeout(resolve, 15))
          return []
        },
      } as never)
      const agent = {
        id: 'dedup-agent',
        status: 'idle',
        session: { id: 'dedup-session', seq: 0, events: [], header: { id: 'dedup-session', cwd: fakeHome, createdAt: 1 } },
        ctx: { on: () => () => undefined },
        followup() {},
        steer() {},
      }
      const channel = createChannel(ctx, agent as never, {
        model: 'deepseek-chat',
        provider: 'deepseek',
        cwd: fakeHome,
        activity: false,
      })
      try {
        check('startup channel populates loadedContext via lazy refresher',
          await settled(() => channel.loadedContext !== undefined))
        // Allow scheduleSessionPreload's setImmediate to run and verify it did NOT trigger a 2nd scan.
        await new Promise(resolve => setTimeout(resolve, 80))
        check('startup deduplicates skills.snapshot across refreshCommands, refreshSkillCommands and loadedContext (3 -> 1)',
          skillSnapshots === 1, { skillSnapshots })
        check('startup deduplicates sessionPersistence.list across agentView and session preload (2 -> 1)',
          sessionLists === 1, { sessionLists })
      } finally {
        channel.releaseContributions()
        await ctx.fiber.dispose()
      }
    } finally {
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome
      if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile
      if (prevDshHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevDshHome
    }
  }

  // ── 7. Integration regressions: cordis.patch.yml self-entry & codex .exe read
  {
    // 7a. Ensure `dsh-tui-webserver`'s `disabled` expression does NOT touch its own `.disabled` getter
    // when iterating `ctx.loader.entries()` (regression for RangeError infinite recursion).
    const patchText = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    const wsBlock = patchText.slice(patchText.indexOf('- id: dsh-tui-webserver'), patchText.indexOf('- id: dsh-tui-auth'))
    const exprMatch = /disabled:\s*!!js\s*>-\r?\n([\s\S]*?)\r?\n\s*config:/u.exec(wsBlock)
    assert.ok(exprMatch !== null, 'locate dsh-tui-webserver disabled expression')
    const expr = exprMatch[1]
    let selfReads = 0
    const selfEntry: { options: { id: string; name: string }; readonly disabled: boolean } = {
      options: { id: 'dsh-tui-webserver', name: '@deepseek-ai/dsh-host-webserver' },
      get disabled(): boolean {
        selfReads += 1
        if (selfReads > 1) throw new RangeError('self-recursive entry.disabled access')
        return Boolean(runExpr())
      },
    }
    const accountEntry = {
      options: { id: 'deepseek-account', name: '@deepseek-ai/dsh-deepseek-account' },
      disabled: false,
    }
    const fakeCtx = {
      baseUrl: new URL('../package.json', import.meta.url).href,
      loader: { entries: () => [selfEntry, accountEntry] },
    }
    const runExpr = (): unknown => new Function('ctx', `return (${expr})`)(fakeCtx)
    const disabledResult = selfEntry.disabled
    check('dsh-tui-webserver disabled expression never recurses into its own entry.disabled',
      selfReads === 1 && typeof disabledResult === 'boolean', { selfReads, disabledResult })

    // 7b. Ensure spawnablePath never reads a `.exe` binary (guards against 300MB+ codex.exe main-thread freeze).
    const fakeExe = join(root, 'codex.exe')
    writeFileSync(fakeExe, 'MZ\x90\x00')
    check('codex spawnablePath skips reading .exe native binaries',
      spawnablePath(fakeExe) === fakeExe)
  }

  console.log(`\nverify-startup-perf-compose: ${passed} checks passed`)
} finally {
  rmSync(root, { recursive: true, force: true })
}
