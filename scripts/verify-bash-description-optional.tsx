/**
 * rc.4 bash-description-optional regression (AITOOL-28 T10).
 *
 * Two layers:
 *  1. Upstream `presentCall` shapes from the real `dsh-tool-bash` composition
 *     (resolved from an installed dsh host, never a package dependency):
 *     a description-less foreground call is a terminal card with cwd and no
 *     usable description, a description-less background call is a generic
 *     card, an empty/whitespace description is rejected at execution, and a
 *     supplied description is kept. Run once per host line — rc.4 (omission
 *     is intentional) and rc.3 (no regression). Skips when no host CLI is
 *     resolvable (CI has none; set DSH_TUI_CONTRACT_DSH to a package dir).
 *  2. The TUI's real card renderer (`AssistantToolUseMessage`) renders
 *     description-less views: command title and cwd show, and no `undefined`
 *     leaks into the frame. The component's `ToolCallView` type already marks
 *     `description?` optional; this pins the behavior.
 *
 * Run: node --import tsx/esm scripts/verify-bash-description-optional.tsx
 * Env: DSH_TUI_CONTRACT_DSH — installed host package dir for layer 1.
 */
process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_LANG = 'zh'

const [{ Writable }, React, { Terminal: XTerm }, { render, ThemeProvider }, { AssistantToolUseMessage }, { settled }, { findHostDsh }, { createRequire }, { readFileSync, realpathSync }, { join }] = await Promise.all([
  import('node:stream'),
  import('react'),
  import('@xterm/headless'),
  import('../src/ui.js'),
  import('../src/components/messages/AssistantToolUseMessage.js'),
  import('./lib/term-test.mjs'),
  import('../src/dsh-adapter/host-dsh.js'),
  import('node:module'),
  import('node:fs'),
  import('node:path'),
])

let failures = 0
const results: string[] = []
const check = (name: string, ok: boolean, detail?: unknown): void => {
  results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
  if (!ok) failures++
}

// ── 1. Upstream presentCall shapes (host-resolved; skips with no host) ────
const located = process.env.DSH_TUI_CONTRACT_DSH !== undefined ? { packageDir: process.env.DSH_TUI_CONTRACT_DSH } : findHostDsh()
if (!('packageDir' in located) || located.packageDir === undefined) {
  console.log('SKIP upstream presentCall assertions: no installed dsh (PATH or DSH_TUI_CONTRACT_DSH)')
} else {
  try {
    const hostDir = realpathSync(located.packageDir)
    const hostRequire = createRequire(join(hostDir, 'package.json'))
  const { Context } = hostRequire('@deepseek-ai/cordis')
  const PersistedSessionDataService = hostRequire('@deepseek-ai/dsh-session-data-persisted').default
  const SessionProjectionRegistry = hostRequire('@deepseek-ai/dsh-session-projection').default
  const SystemPrompt = hostRequire('@deepseek-ai/dsh-system-prompt').default
  const ToolRuntime = hostRequire('@deepseek-ai/dsh-tools').default
  const NativeToolRegistry = hostRequire('@deepseek-ai/dsh-tool-registry-native')
  const AgentRegistry = hostRequire('@deepseek-ai/dsh-agent').default
  const LocalSubprocessRuntime = hostRequire('@deepseek-ai/dsh-subprocess-local').default
  const BashEnvPlugin = hostRequire('@deepseek-ai/dsh-shell-env')
  const LocalBashExecutor = hostRequire('@deepseek-ai/dsh-bash-local').default
  const ToolBash = hostRequire('@deepseek-ai/dsh-tool-bash')
  const WorkingDirectoryContext = hostRequire('@deepseek-ai/dsh-working-directory-context')
  const hostVersion = JSON.parse(readFileSync(join(hostDir, 'package.json'), 'utf8')).version as string
  console.log(`upstream layer: dsh ${hostVersion} at ${hostDir}`)

  const ctx = new Context()
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(BashEnvPlugin)
  await ctx.plugin(LocalBashExecutor, { timeoutMs: 10_000, graceMs: 200 })
  await ctx.plugin(WorkingDirectoryContext)
  ToolBash.apply(ctx)
  const bash = ctx.tools.get('bash')!
  const exec = { signal: new AbortController().signal }

  if (hostVersion === '0.3.0-rc.4') {
    const view = bash.presentCall?.({ command: 'ls', workdir: '/tmp' })
    check('description-less one-shot bash: terminal card, command and cwd, no usable description',
      view?.card === 'terminal' && view.title === 'ls' && view.cwd === '/tmp' && view.description === undefined, view)
    const background = bash.presentCall?.({ command: 'ls', run_in_background: true })
    check('description-less background bash: generic card with the command',
      background?.card === 'generic' && background.title === 'ls' && background.kind === 'execute' && background.rawInput === 'ls', background)
    check('rc.4 background card omits content entirely', background?.content === undefined, background?.content)
  } else {
    const foreground = bash.presentCall?.({ command: 'ls', workdir: '/tmp' })
    const background = bash.presentCall?.({ command: 'ls', run_in_background: true })
    check('rc.3 description-less calls yield no view (schema required description)',
      foreground === undefined && background === undefined, { foreground, background })
  }
  {
    const view = bash.presentCall?.({ command: 'ls', description: 'List files', workdir: '/tmp' })
    check('description when present is kept (control)',
      view?.card === 'terminal' && view.description === 'List files' && view.cwd === '/tmp', view)
  }
  {
    let rejected: unknown
    try {
      await bash.execute({ command: 'ls', description: '   ' }, exec)
    } catch (error) {
      rejected = error
    }
    check('empty/whitespace description is rejected at execution',
      rejected !== undefined && (rejected as { code?: string }).code === 'INVALID_ARGS'
        && String(rejected).includes('invalid description: expected a non-empty string'), String(rejected))
  }
  if (hostVersion === '0.3.0-rc.4') {
    const result = await bash.execute({ command: 'printf ok' }, exec)
    check('description-less execution is accepted (rc.4 backport)',
      result.kind === 'foreground' && result.exitCode === 0 && result.stdout.text === 'ok', result)
  }
  } catch (error) {
    console.log(`SKIP upstream presentCall assertions: host at ${located.packageDir} is not a loadable npm package layout (${String(error).split('\n')[0]})`)
  }
}

// ── 2. TUI rendering with description-less views ──────────────────────────
function makeRig(cols: number, rows = 30) {
  const term = new XTerm({ cols, rows, scrollback: 0, allowProposedApi: true })
  class FakeStdout extends Writable {
    columns = cols
    rows = rows
    isTTY = true
    _write(chunk: unknown, _e: BufferEncoding, cb: () => void) {
      term.write(String(chunk), cb)
    }
  }
  return { term, stdout: new FakeStdout() }
}
function screenOf(term: XTerm): string {
  const buf = term.buffer.active
  const out: string[] = []
  for (let y = 0; y < buf.length; y++) out.push(buf.getLine(y)?.translateToString(true) ?? '')
  return out.join('\n')
}

const base = { callId: 'c1', name: 'bash', argsText: '', status: 'ok' as const, startedAt: 0, durationMs: 5 }

async function paint(tool: Record<string, unknown>): Promise<string> {
  const rig = makeRig(90)
  const card = React.createElement(AssistantToolUseMessage, { tool: { ...base, ...tool }, marginTopOnTurn: false, verbose: false })
  const app = await render(React.createElement(ThemeProvider, { theme: 'dark', children: card }),
    { stdout: rig.stdout, debug: true, exitOnCtrlC: false, patchConsole: false })
  await settled(() => screenOf(rig.term).includes('Bash'))
  const screen = screenOf(rig.term)
  app.unmount()
  rig.term.dispose()
  return screen
}

{
  const withoutDescription = await paint({
    callView: { card: 'terminal', title: 'ls', cwd: '/tmp' },
    resultView: { card: 'terminal', output: 'ok', exitCode: 0 },
  })
  check('description-less terminal card shows the command', withoutDescription.includes('ls'), withoutDescription)
  check('no undefined leaks in the terminal card', !withoutDescription.includes('undefined'), withoutDescription)
  const withDescription = await paint({
    callView: { card: 'terminal', title: 'ls', description: 'List files', cwd: '/tmp' },
    resultView: { card: 'terminal', output: 'ok', exitCode: 0 },
  })
  check('description-less and control cards render identically (description is not displayed)',
    withoutDescription === withDescription, { withoutDescription, withDescription })
}
{
  const screen = await paint({
    callView: { card: 'generic', title: 'ls', kind: 'execute', rawInput: 'ls' },
  })
  check('description-less generic card shows the command', screen.includes('ls'), screen)
  check('no undefined leaks in the generic card', !screen.includes('undefined'), screen)
}

console.log(results.join('\n'))
if (failures > 0) {
  console.error(`FAIL: ${failures} of ${results.length}`)
  process.exit(1)
}
console.log(`bash-description-optional OK (${results.length} checks)`)
