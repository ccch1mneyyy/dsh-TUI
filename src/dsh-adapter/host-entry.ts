/**
 * This package's own entry (docs/standalone-host-design.md), started by
 * bin/dsh-tui.js for every kernel: take over the installed dsh's root and
 * module resolution before any TUI module loads, mount the runtime on it, then
 * compose the dsh-tui profile (DSH) or the light profile (other kernels). A DSH
 * launch without a usable installed dsh can mount a failed startup session
 * on the package's private runtime instead of losing access to /kernel.
 */
import '../force-production-react.js'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { enableCompileCache, registerHooks } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { markBoot } from '../utils/bootTrace.js'
import { configuredBackend, delegatesToProfile, entryKernel, hostProfile, isLocalBackend } from '../hostEntryRoute.js'
import { HANDOFF_ACK_FD_ENV } from '../handoffAck.js'
import { DSH_BACKEND_ID, HOST_ENTRY_DELEGATED_ENV, HOST_NOTICE_ENV, KERNEL_SWITCH_HANDOFF_ENV, LOCAL_REASON_ENV, type KernelBackendId } from '../kernelPrefs.js'
import { logForDebugging } from '../utils/debug.js'
import { setProcessName } from '../utils/processName.js'
import type { Context } from '@deepseek-ai/cordis'
import type { Config as TuiConfig } from './index.js'
import { ENTRY_ROW_DEFAULTS } from './lite-profile.js'
import { HostComposeError, loadHostDsh, NO_DSH_ON_PATH, prepareHostRoot, type HostRoot } from './host-dsh.js'
import { installEntrySignals, type ProcessExitSeam } from './process-exit.js'
import { disposeRootSettled, trackComposition } from './root-dispose.js'

if (process.env.NODE_COMPILE_CACHE === undefined && typeof enableCompileCache === 'function') {
  try {
    const cacheDir = join(homedir(), '.dsh-tui', 'compile-cache')
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
    enableCompileCache(cacheDir)
  } catch {
    // Best effort: never block boot when the cache directory is not writable.
  }
}

markBoot('entry-start')
// #1831: process listings show the inherited main-thread name ("MainThread");
// the process that becomes the screen names itself as early as it can.
setProcessName('dsh-tui')
// A new entry boot decides its own route; only delegation to dsh marks its child.
delete process.env[HOST_ENTRY_DELEGATED_ENV]
// DSH's native flock loader reads `process.report.getReport()`; with sockets
// already open, the network section's reverse lookups block the event loop.
if (process.report !== undefined) (process.report as { excludeNetwork?: boolean }).excludeNetwork = true
const profile = hostProfile()
const localReason = process.env[LOCAL_REASON_ENV]
delete process.env[LOCAL_REASON_ENV]
// --no-dsh intentionally ignores even dynamic pins. With no explicit
// destination, show the picker guidance instead of using a remembered id.
const configured = localReason === 'disabled'
  ? (process.env.DSH_TUI_BACKEND?.trim() ? undefined : DSH_BACKEND_ID)
  : configuredBackend(profile)
const dynamic = delegatesToProfile(configured)
const localPeers = new URL('./local-peers/lib/', import.meta.url)
const packaged = existsSync(new URL('cordis.js', localPeers))
const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true
const canRecover = interactive && packaged
// Only the profile Loader may evaluate a dynamic pin. If it is unavailable,
// never guess a destination for a prompt or a resume from env / memory.
if (dynamic && !canRecover) await delegateLaunch()
else await runInEntry(dynamic ? DSH_BACKEND_ID : entryKernel(process.env, { configured }))

/** The private peers belong only to this package, never to a host or plugin.
 * Keep the hook for later lazy imports (notably backend credential storage). */
function installLocalPeers(): void {
  const bundle = new URL('../', import.meta.url).href
  registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.startsWith(bundle) && /^@deepseek-ai\/[a-z0-9-]+$/u.test(specifier)) {
        const file = new URL(`${specifier.slice('@deepseek-ai/'.length)}.js`, localPeers)
        if (existsSync(file)) return { url: file.href, shortCircuit: true }
      }
      return next(specifier, context)
    },
  })
}

/** Only bounded launcher codes travel with a replacement, not arbitrary
 * exceptions (which can contain environment or profile values). */
function localFailureMessage(reason: string): string {
  const messages: Record<string, string> = {
    disabled: process.env.DSH_TUI_LANG === 'zh' ? '已指定 --no-dsh' : 'DSH disabled by --no-dsh',
    missing: NO_DSH_ON_PATH,
    probe: 'dsh --version failed',
    pnpm: 'pnpm unavailable for profile installation',
    install: 'dsh plugin add failed',
    profile: 'dsh-tui profile unavailable',
    skew: 'incompatible dsh-tui profile version',
    host: 'dsh host unavailable',
  }
  return Object.hasOwn(messages, reason) ? messages[reason]! : messages.host!
}

/** bin/dsh-tui.js `MSG.noDsh`, newline-terminated. */
function noDshGuidance(): string {
  return process.env.DSH_TUI_LANG === 'en'
    ? '[dsh-tui] dsh CLI not found. Install the official client first:\n  npm install -g @deepseek-ai/dsh\n'
    : '[dsh-tui] 未检测到 dsh CLI。请先安装官方客户端：\n  npm install -g @deepseek-ai/dsh\n'
}

/** Delegate to the CLI, or restart a pre-mount failure once on a clean local
 * entry. A failed ESM import is cached, so rerouting in-place is not safe. */
async function delegateLaunch(localEnv?: NodeJS.ProcessEnv): Promise<void> {
  const appArgs = process.argv.slice(2)
  const args = localEnv === undefined
    ? ['--profile', profile, ...(appArgs.length > 0 ? ['--', ...appArgs] : [])]
    : [fileURLToPath(import.meta.url), ...appArgs]
  // A kernel-switch replacement's ACK pipe (fd 3) goes to dsh, which adopts the screen.
  const ack = process.env[HANDOFF_ACK_FD_ENV] === '3'
  const windows = localEnv === undefined && process.platform === 'win32'
  // cmd.exe joins the arguments unescaped, and `dsh` is an npm `.cmd` shim that
  // parses the line again: quote, then caret-escape metacharacters twice, so a
  // prompt with `&`, `|`, `<` or `>` stays one argument.
  const spawnArgs = windows
    ? await import('../utils/shellQuote.js').then(({ cmdEscapeArgument }) => args.map(arg => cmdEscapeArgument(arg, true)))
    : args
  const child = spawn(localEnv === undefined ? 'dsh' : process.execPath, spawnArgs, {
    stdio: ack ? ['inherit', 'inherit', 'inherit', 3] : 'inherit',
    env: localEnv ?? { ...process.env, [HOST_ENTRY_DELEGATED_ENV]: '1' },
    ...(windows ? { shell: true } : {}),
  })
  // The terminal's own signals reach dsh through the process group; one sent
  // to this pid alone is passed on (SIGINT only by the group: Ctrl+C would
  // otherwise reach dsh twice).
  const forwarders = new Map<NodeJS.Signals, () => void>([
    ['SIGTERM', () => { child.kill('SIGTERM') }],
    ['SIGHUP', () => { child.kill('SIGHUP') }],
    ['SIGINT', () => undefined],
  ])
  for (const [signal, forward] of forwarders) process.on(signal, forward)
  child.on('error', error => {
    process.stderr.write(`dsh-tui: cannot start ${localEnv === undefined ? 'dsh' : 'local entry'} (${error.message})\n`)
    if (localEnv === undefined && (error as NodeJS.ErrnoException).code === 'ENOENT') process.stderr.write(noDshGuidance())
    process.exit(1)
  })
  child.on('exit', (code, signal) => {
    if (signal === null) {
      process.exit(code ?? 0)
      return
    }
    // Mirror a signal death: the forwarders above would catch (and swallow)
    // the re-raised signal, ending this process with 0 instead.
    for (const [name, forward] of forwarders) process.removeListener(name, forward)
    process.kill(process.pid, signal)
  })
}

/**
 * Runs before anything renders, so the stderr line stays above the next
 * screen (skipped for a kernel-switch replacement, which draws without a
 * gap); the screen also gets it as a notice (HOST_NOTICE_ENV, read once).
 */
function noteHostUnavailable(kernel: KernelBackendId, error: unknown, local = false): string {
  const reason = (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? ''
  const fallback = !local && kernel === 'dsh' ? 'starting DSH through `dsh --profile`' : 'starting without its module resolution'
  const line = `dsh-tui: the installed dsh cannot host this launch (${reason}); ${fallback}`
  logForDebugging(line)
  if (process.env[HANDOFF_ACK_FD_ENV] === undefined && process.env.DSH_TUI_RESTART_CHILD !== '1') process.stderr.write(`${line}\n`)
  process.env[HOST_NOTICE_ENV] = reason
  return reason
}

/**
 * Fallback when the funnel is not up (or refused): also close what the
 * funnel's teardown closes — the codex hub pool is process-wide and no
 * session's dispose closes it. Dynamic import keeps backends off the entry's
 * load surface.
 */
async function disposeEntryRoot(ctx: Context): Promise<void> {
  try {
    await disposeRootSettled(ctx)
  } finally {
    try {
      const { unloadBackends } = await import('./backend-registry.js')
      await unloadBackends()
    } catch (error) {
      logForDebugging(`dsh-tui: closing backend resources on the entry's exit path failed (${error instanceof Error ? error.message : String(error)})`)
    }
  }
}

async function runInEntry(kernelBeforeHost: KernelBackendId): Promise<void> {
  // The root starts neutral: its final composition mode is selected only
  // after the Loader can assemble third-party backends.
  // Pre-warm strictly peer-free modules (no react / @deepseek-ai/* imports) in
  // parallel with host hijacking so they are ready right after entry-hijacked.
  const prewarmEntrySlot = import('./entry-slot.js')
  const prewarmOverflowGuard = import('../ink/update-overflow-guard.js')
  const prewarmUpdateMeta = import('../updateMeta.js')
  let root: HostRoot | undefined
  let unavailable: string | undefined
  const exitSeam: ProcessExitSeam = {}
  // The host can load layered env and install module hooks. A retry must not
  // inherit a changed route or a half-initialized module graph.
  const launchEnv = { ...process.env }
  const retryLocal = async (kernel: KernelBackendId, error: unknown): Promise<void> => {
    noteHostUnavailable(kernel, error, true)
    return await delegateLaunch({ ...launchEnv, [LOCAL_REASON_ENV]: 'host', [KERNEL_SWITCH_HANDOFF_ENV]: kernel })
  }
  if (localReason === 'disabled' && canRecover) {
    unavailable = localFailureMessage(localReason)
    markBoot('entry-local')
  } else {
    let preparing = false
    try {
      if (localReason) throw new Error(localFailureMessage(localReason))
      const host = await loadHostDsh()
      if (dynamic) return await delegateLaunch()
      preparing = true
      root = await prepareHostRoot(host, { profile, args: process.argv.slice(2), exitSeam })
      markBoot('entry-hijacked')
    } catch (error) {
      markBoot('entry-host-unavailable')
      // prepareHostRoot can already have populated process.env from .env or
      // installed resolver hooks. Do not mix them with the private runtime.
      if (preparing && canRecover) return await retryLocal(kernelBeforeHost, error)
      if (kernelBeforeHost === 'dsh' && !canRecover) {
        if (error instanceof Error && error.message === NO_DSH_ON_PATH) {
          process.stderr.write(noDshGuidance())
          process.exit(1)
        }
        noteHostUnavailable(kernelBeforeHost, error)
        return await delegateLaunch()
      }
      unavailable = noteHostUnavailable(kernelBeforeHost, error, true)
    }
  }
  if (root === undefined && packaged) installLocalPeers()
  const loadRuntime = () => Promise.all([
    import('./index.js'),
    import('./plugin.js'),
    import('./backend-assembly.js'),
    prewarmEntrySlot,
    import('./host-access.js'),
    prewarmOverflowGuard,
    prewarmUpdateMeta,
  ])
  let runtime: Awaited<ReturnType<typeof loadRuntime>>
  try {
    runtime = await loadRuntime()
  } catch (error) {
    if (root === undefined || !canRecover) throw error
    await root.ctx.fiber.dispose().catch(() => undefined)
    return await retryLocal(kernelBeforeHost, error)
  }
  const [{ Config }, { apply, handleStartupError }, { assembleBackendsFromProfile }, { createEntrySlot }, { deferRootCapabilityGuard, armRootCapabilityGuard }, { processGuardActive }, { logRestartEvent }] = runtime
  markBoot('entry-modules')
  const ctx: Context = root?.ctx ?? new (await import('@deepseek-ai/cordis')).Context()
  // Plugins use root capabilities while they activate: hold the TUI's guard
  // back until composition arms it (./host-access.ts). Before anything resolves
  // the composition root (the assembly below does): a root first seen undeferred
  // is guarded for good, and DSH's base rows would fail on their own root effects.
  const releaseRootGuard = root === undefined ? undefined : deferRootCapabilityGuard(ctx)
  const env = process.env
  // D-1: this entry decides the kernel *before* `apply` runs, and that decision is
  // registry membership — `entryKernel` drops an id no backend answers for, and a
  // third-party bundle's backend is only registered by the assembly below. So the
  // installed bundles are assembled here first, on the mounted root's Loader, and
  // the route is re-decided afterwards. `apply` assembles again; the pass is a
  // no-op the second time. Without a host root there is no Loader and no profile to
  // read: the assembly says so and registers nothing.
  assembleBackendsFromProfile(ctx)
  // A handoff is syntactically valid before discovery but may need a plugin
  // the local root cannot load. Keep the failure screen, not another backend.
  const kernel: KernelBackendId = root !== undefined
    ? entryKernel(env, { configured: configuredBackend(profile) })
    : isLocalBackend(kernelBeforeHost) ? kernelBeforeHost : DSH_BACKEND_ID
  try {
    await root?.selectKernel(kernel === 'dsh')
  } catch (error) {
    // selectKernel has already disposed its failed root. No backend opened yet.
    releaseRootGuard?.()
    if (canRecover) return await retryLocal(kernel, error)
    if (kernel === 'dsh') {
      noteHostUnavailable(kernel, error)
      await delegateLaunch()
      return
    }
    handleStartupError(ctx, error)
    return
  }
  // cordis.patch.yml's dsh-tui row, rebuilt from the same environment; the
  // editable fields come from ./tui-settings.ts on top.
  const config = Config({
    ...ENTRY_ROW_DEFAULTS,
    ...(env.DSH_TUI_PRESET === undefined ? {} : { preset: env.DSH_TUI_PRESET }),
    ...(env.DSH_TUI_WORKSPACE_TARGET === undefined ? {} : { workspace: env.DSH_TUI_WORKSPACE_TARGET }),
    // `DSH_TUI_EXTRA_WORKSPACES` stays in the environment for plugin.ts to
    // parse/validate and consume once on startup; only the main target is
    // rebuilt into the Config row here.
    ...(env.DSH_TUI_RESUME_SESSION === undefined ? {} : { sessionId: env.DSH_TUI_RESUME_SESSION }),
    ...(env.DSH_TUI_BACKEND === undefined ? {} : { backend: env.DSH_TUI_BACKEND as TuiConfig['backend'] }),
  })
  installEntrySignals({
    seam: exitSeam,
    disposeRoot: () => disposeEntryRoot(ctx),
    log: logRestartEvent,
  })
  // On a local root the DSH slot never adopts a session. Reuse the existing
  // failed-composition UI and its boot-safe commands rather than opening a
  // different backend or manufacturing another channel.
  const slot = root === undefined && kernel !== 'dsh' ? undefined : createEntrySlot(kernel === 'dsh', root?.kernelVersion)
  try {
    // `entryKernel`: the runtime must not re-resolve the kernel — its rebuilt Config
    // lacks the profile patch's row this route was decided on (the entry read that
    // row above, after the assembly registered what an installed bundle declares).
    await apply(ctx, config, ctx, {
      deferBackendOpen: true, profile, entryKernel: kernel, exitSeam,
      ...(unavailable === undefined ? {} : { localReason: { code: localReason ?? 'host', message: unavailable } }),
      ...(slot === undefined ? {} : { entrySlot: slot }),
    })
  } catch (error) {
    handleStartupError(ctx, error)
    return
  }
  // One owner of a fatal error: with the TUI's process guard up, DSH's
  // fail-loud would exit 1 before the exit funnel ran.
  if (root !== undefined && processGuardActive()) root.uninstallFailLoud()
  if (root === undefined) {
    slot?.composeFailed?.(new Error(unavailable))
    return
  }
  if (slot === undefined) return
  // The "starting" frame must reach the terminal before the composition's
  // synchronous stretch.
  await slot.firstFrameFlushed?.()
  markBoot('entry-compose-start')
  armRootCapabilityGuard(ctx)
  const loaderOf = (): { await(): Promise<unknown> } | undefined => ctx.get('loader' as never) as { await(): Promise<unknown> } | undefined
  const composition = trackComposition(ctx, async () => { await loaderOf()?.await() })
  let failure: { readonly error: unknown } | undefined
  try {
    await root.compose(line => { logForDebugging(`dsh-tui: host composition: ${line.trimEnd()}`) }, () => composition.disposing)
  } catch (error) {
    failure = { error }
  } finally {
    composition.done()
    releaseRootGuard?.()
    markBoot('entry-compose-end')
  }
  if (composition.disposing) return
  // The screen may already own a live backend. Never restart, replay a
  // prompt or open a replacement session after this point.
  if (failure !== undefined) {
    const { error } = failure
    // Only an independently installed backend can survive failure of its
    // optional profile. A plugin backend still depends on that composition.
    if (!slot.dsh && (!interactive || !isLocalBackend(kernel) || !slot.composeFailed)) {
      handleStartupError(ctx, error instanceof HostComposeError && error.logPath !== undefined ? `${error.message} — startup report: ${error.logPath}` : error)
    } else if (error instanceof HostComposeError) slot.composeFailed?.(error.original, error.logPath)
    else slot.composeFailed?.(error)
    return
  }
  if (slot.dsh && !slot.rowSeen) slot.composeFailed?.(new Error(`the ${profile} profile has no dsh-tui row`))
  else slot.composeSucceeded?.()
}
