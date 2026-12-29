/**
 * Falsifiable regression suite for Track 3 ACP commands UX, completions & wizard:
 *   1. `session-controls.ts`: `argumentHint` propagation, `commands.changed` live
 *      refresh, and shadow disambiguation (`acp:<cmd>` with `backendCommand` while
 *      local commands retain their bare names).
 *   2. `CommandSuggestions.tsx` on a 40-column narrow XTerm: renders `argumentHint`,
 *      zero lines exceed 40 cols, and zero ghost blank lines between command rows.
 *   3. `PromptInput` / `Chat` submission:
 *      - `/acp:status foo` strips `acp:` and submits `/status foo` to the backend
 *        without invoking local `/status`;
 *      - on `steer === false` while working, Enter calls `submit` (queue) and
 *        never `steer`.
 *   4. `/kernel <id>`, `/acp [key-or-id]`, `/agy`, `/pi`:
 *      - completion catalog for `/kernel ` lists all offered kernels;
 *      - completion catalog for `/acp ` lists ONLY ACP backends and matches both
 *        short keys (`agy`, `pi`) and full IDs (`acp-agy`, `acp-pi`);
 *      - real `<Chat>` routes `/kernel acp-gemini`, `/acp opencode`, `/agy`, `/pi`,
 *        and bare `/acp` (focusing the first ACP row in `/kernel`).
 *   5. `acp-backend-wizard.ts`: headless `QuestionStore` Add / Edit / Delete /
 *      Cancel flows against a mock `CustomAcpManagerHost`, plus `parseArgsLine` /
 *      `parseEnvLine` edge cases.
 *
 * Run: pnpm exec tsx scripts/verify-acp-commands-ux.tsx
 */
import './lib/fake-home.mjs'
process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_THEME = 'dark'
process.env.DSH_TUI_LANG = 'en'

import assert from 'node:assert/strict'
import { PassThrough, Writable } from 'node:stream'
import React from 'react'
import xterm from '@xterm/headless'
import { settle, settled, sleep, viewportLines, writeParsed } from './lib/term-test.mjs'
import { stringWidth } from '../src/ink/stringWidth.js'
import type { CustomAcpBackendEntry, CustomAcpManagerHost } from '../src/adapter/ports/acp-backends.js'
import type { AgentEvent, AgentEventMeta, CommandInfo } from '../src/agent/events.js'
import type { AgentSession } from '../src/agent/session.js'
import type { KernelEntry, KernelStatus } from '../src/components/kernelCatalog.js'
import type { PromptController } from '../src/components/PromptInput.js'

const { Terminal: XTerm } = xterm
const [
  ui,
  { Chat },
  { CommandSuggestions },
  { QuestionStore },
  { PermissionStore },
  { runAcpBackendWizard, parseArgsLine, parseEnvLine },
  { createChannel },
  { createStartingSession },
  { kernelEntriesOf },
  { listOfferedBackends },
  { completeCommands, isBootSafeCommand, normalizeAcpBackendTarget, resolveBackendCommandLine },
  { setLang, t },
] = await Promise.all([
  import('../src/ui.js'),
  import('../src/screens/Chat.js'),
  import('../src/components/CommandSuggestions.js'),
  import('../src/channel/questions.js'),
  import('../src/channel/permissions.js'),
  import('../src/channel/acp-backend-wizard.js'),
  import('../src/dsh-adapter/channel.js'),
  import('../src/agent/starting-session.js'),
  import('../src/components/kernelCatalog.js'),
  import('../src/dsh-adapter/backend-registry.js'),
  import('../src/commands.js'),
  import('../src/i18n.js'),
])
setLang('en')

let passed = 0
function check(label: string, ok: boolean, detail?: unknown): void {
  assert.ok(ok, detail === undefined ? label : `${label}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
  passed += 1
  console.log(`PASS ${label}`)
}

class FakeStdout extends Writable {
  isTTY = true
  constructor(private readonly terminal: InstanceType<typeof XTerm>) { super() }
  get columns(): number { return this.terminal.cols }
  get rows(): number { return this.terminal.rows }
  _write(chunk: unknown, _encoding: BufferEncoding, callback: () => void): void {
    this.terminal.write(String(chunk), callback)
  }
}
class FakeStderr extends Writable {
  isTTY = true
  _write(chunk: unknown, _e: BufferEncoding, callback: () => void): void {
    const text = String(chunk)
    if (text.trim() !== '') console.error('[stderr]', text)
    callback()
  }
}
class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode(): this { return this }
  override ref(): this { return this }
  override unref(): this { return this }
}

const bareCtx = () => ({
  on: () => () => undefined,
  get: () => undefined,
  logger: { warn: () => undefined, info: () => undefined, debug: () => undefined },
}) as never

// ── 1. session-controls: argumentHint + shadow disambiguation + commands.changed
{
  const listeners = new Set<(batch: readonly AgentEvent[], meta: AgentEventMeta) => void>()
  let liveCommands: CommandInfo[] = [
    { name: 'review', description: 'Review current diff', argumentHint: '<file>' },
    { name: 'status', description: 'Backend status report', argumentHint: '[verbose]' },
    { name: 'help', description: 'Backend help text' },
  ]
  const base = createStartingSession('acp-agy', process.cwd())
  const session: AgentSession = {
    ...base,
    ref: { backendId: 'acp-agy', sessionId: 'sess-cmd-1' },
    inputConcurrency: 'serial',
    status: 'idle',
    capabilities: {
      ...base.capabilities,
      commands: { list: async () => liveCommands },
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const channel = createChannel(bareCtx(), session, {
    model: 'acp',
    provider: 'acp-agy',
    cwd: process.cwd(),
    activity: false,
    backendLabel: 'Antigravity',
  })
  try {
    check('commands: initial backend commands propagate argumentHint and disambiguate shadows',
      await settled(() => channel.commandList.some(c => c.name === 'review' && c.argumentHint === '<file>'))
      && channel.commandList.some(c => c.name === 'status' && c.origin === undefined)
      && channel.commandList.some(c => c.name === 'acp:status' && c.backendCommand === 'status' && c.argumentHint === '[verbose]' && c.origin === 'backend' && c.skill === true && c.tag === 'Antigravity')
      && channel.commandList.some(c => c.name === 'acp:help' && c.backendCommand === 'help'),
      channel.commandList.filter(c => c.origin === 'backend' || c.name === 'status'))

    // Non-ACP control (P2-c): Claude/Codex shadowed commands must NOT emit `acp:*` aliases
    {
      const claudeBase = createStartingSession('claude', process.cwd())
      const claudeSession: AgentSession = {
        ...claudeBase,
        ref: { backendId: 'claude', sessionId: 'sess-claude-cmd' },
        status: 'idle',
        capabilities: {
          ...claudeBase.capabilities,
          commands: {
            list: async () => [
              { name: 'status', description: 'Claude status' },
              { name: 'custom-claude', description: 'Claude only', argumentHint: '<arg>' },
            ],
          },
        },
        subscribe: () => () => undefined,
      }
      const claudeChannel = createChannel(bareCtx(), claudeSession, {
        model: 'claude',
        provider: 'claude',
        cwd: process.cwd(),
        activity: false,
        backendLabel: 'Claude',
      })
      try {
        check('non-ACP control (P2-c): shadowed Claude command does NOT emit acp:* alias while non-shadowed passes through',
          await settled(() => claudeChannel.commandList.some(c => c.name === 'custom-claude' && c.argumentHint === '<arg>'))
          && !claudeChannel.commandList.some(c => c.name.startsWith('acp:')),
          claudeChannel.commandList.filter(c => c.origin === 'backend' || c.name.startsWith('acp:')))
      } finally {
        claudeChannel.releaseContributions()
      }
    }

    // Live available_commands_update (`commands.changed`) refreshes list
    liveCommands = [
      ...liveCommands,
      { name: 'explain', description: 'Explain a symbol', argumentHint: '<symbol>' },
    ]
    for (const listener of listeners) listener([{ type: 'commands.changed', commands: liveCommands }], { replay: false })
    check('commands: live commands.changed adds new command with argumentHint',
      await settled(() => channel.commandList.some(c => c.name === 'explain' && c.argumentHint === '<symbol>')))

    // completeCommands carries argumentHint & backendCommand
    const statusCompletions = completeCommands('/acp:stat', channel.commandList)
    check('completeCommands: carries argumentHint and backendCommand for acp:status',
      statusCompletions.length === 1
      && statusCompletions[0]!.name === 'acp:status'
      && statusCompletions[0]!.backendCommand === 'status'
      && statusCompletions[0]!.argumentHint === '[verbose]',
      statusCompletions)

    // resolveBackendCommandLine strips acp: back to backend original
    check('resolveBackendCommandLine: rewrites /acp:status args to /status args',
      resolveBackendCommandLine('/acp:status --json', channel.commandList) === '/status --json'
      && resolveBackendCommandLine('/acp:help', channel.commandList) === '/help'
      && resolveBackendCommandLine('/status --json', channel.commandList) === '/status --json')

    // /kernel and /acp completions
    const kernelNodes = channel.commandCompletions('/kernel ')
    check('/kernel completion: includes dsh, claude, codex and ACP presets',
      ['dsh', 'claude', 'codex', 'acp-agy', 'acp-pi'].every(id => kernelNodes.some(node => node.commandLine === `/kernel ${id}`)),
      kernelNodes.map(n => n.commandLine))

    const acpNodes = channel.commandCompletions('/acp ')
    check('/acp completion: contains ONLY ACP entries (excludes dsh/claude/codex)',
      acpNodes.length >= 5
      && !acpNodes.some(node => ['/acp dsh', '/acp claude', '/acp codex'].includes(node.commandLine))
      && acpNodes.some(node => node.commandLine === '/acp acp-agy'),
      acpNodes.map(n => n.commandLine))

    const acpShort = channel.commandCompletions('/acp ag')
    check('/acp short-key completion: /acp ag matches agy alias',
      acpShort.some(node => node.commandLine === '/acp agy'), acpShort)

    check('normalizeAcpBackendTarget: normalizes built-in short keys and passes custom IDs through',
      normalizeAcpBackendTarget('agy') === 'acp-agy'
      && normalizeAcpBackendTarget('opencode') === 'acp-opencode'
      && normalizeAcpBackendTarget('gemini') === 'acp-gemini'
      && normalizeAcpBackendTarget('qwen') === 'acp-qwen'
      && normalizeAcpBackendTarget('pi') === 'acp-pi'
      && normalizeAcpBackendTarget('my-custom-acp') === 'my-custom-acp')
  } finally {
    channel.releaseContributions()
  }
}

// ── 2. CommandSuggestions on 40-col narrow XTerm: argumentHint, no overflow/ghost
{
  const COLS = 40
  const ROWS = 10
  const term = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const narrowCommands = [
    { name: 'review', description: 'Review staged git diff changes carefully', argumentHint: '<file-path>', tag: 'Antigravity', origin: 'backend' as const, skill: true },
    { name: 'acp:status', description: 'Show detailed backend agent status', argumentHint: '[--verbose --json]', backendCommand: 'status', tag: 'Antigravity', origin: 'backend' as const, skill: true },
    { name: 'explain', description: '解释选中符号的上下文与依赖关系', argumentHint: '<符号>', tag: 'ACP', origin: 'backend' as const, skill: true },
  ]
  const app = await ui.render(
    React.createElement(CommandSuggestions, { commands: narrowCommands, selectedIndex: 0, columns: COLS }),
    { stdout: new FakeStdout(term) as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  await settle(() => viewportLines(term, ROWS).some(line => line.includes('review')))
  app.unmount()
  await writeParsed(term, '')

  const lines = viewportLines(term, ROWS)
  const overWidth = lines.filter(line => stringWidth(line.replace(/\s+$/u, '')) > COLS)
  const reviewRow = lines.findIndex(line => line.includes('review'))
  const acpStatusRow = lines.findIndex(line => line.includes('acp:status'))
  const explainRow = lines.findIndex(line => line.includes('explain'))
  check('CommandSuggestions 40-col: renders argumentHint and zero lines exceed 40 cols',
    overWidth.length === 0 && lines[reviewRow]!.includes('<file-path>'),
    { overWidth, lines })
  check('CommandSuggestions 40-col: consecutive command rows have zero ghost blank lines between them',
    reviewRow >= 0 && acpStatusRow === reviewRow + 1 && explainRow === acpStatusRow + 1,
    { reviewRow, acpStatusRow, explainRow, lines })
  term.dispose()
}

// ── 3. Real PromptInput + Chat + Channel: /acp:<cmd> strips prefix & steer=false -> queueSend
{
  const term = new XTerm({ cols: 100, rows: 28, scrollback: 0, allowProposedApi: true })
  const stdin = new FakeStdin()
  const listeners = new Set<(batch: readonly AgentEvent[], meta: AgentEventMeta) => void>()
  const submitted: { readonly text: string; readonly placement: string }[] = []
  let status: AgentSession['status'] = 'idle'
  const base = createStartingSession('acp-agy', process.cwd())
  const session: AgentSession = {
    ...base,
    ref: { backendId: 'acp-agy', sessionId: 'sess-prompt-ux' },
    inputConcurrency: 'serial',
    get status() { return status },
    capabilities: {
      ...base.capabilities,
      commands: {
        list: async () => [
          { name: 'status', description: 'Backend status', argumentHint: '[detail]' },
        ],
      },
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async submit(input, placement) {
      submitted.push({ text: input.text, placement })
      status = 'running'
      for (const listener of listeners) {
        listener([
          { type: 'session.status', status: 'running' },
          { type: 'turn.start', turn: submitted.length, origin: 'user', time: Date.now() },
          { type: 'pending.changed', items: [], claimed: [input.clientMessageId] },
        ], { replay: false })
      }
      return { accepted: true }
    },
  }
  const channel = createChannel(bareCtx(), session, {
    model: 'acp',
    provider: 'acp-agy',
    cwd: process.cwd(),
    activity: false,
    backendLabel: 'Antigravity',
  })
  const controller: { current: PromptController | null } = { current: null }
  const app = await ui.render(
    <Chat
      channel={channel as never}
      questionStore={new QuestionStore()}
      approvalStore={new PermissionStore()}
      onExit={() => undefined}
      trajectorySeen
      promptControllerRef={controller}
      kernelEntries={kernelEntriesOf(listOfferedBackends())}
    />,
    { stdin: stdin as never, stdout: new FakeStdout(term) as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  try {
    await sleep(150)
    check('PromptInput+Chat: acp:status alias loaded in real channel',
      await settled(() => channel.commandList.some(c => c.name === 'acp:status' && c.backendCommand === 'status')))

    // Submit `/acp:status detail` -> must strip `acp:` and send `/status detail` to session (not local /status)
    stdin.write('\x1b[200~/acp:status detail\x1b[201~')
    await settle(() => viewportLines(term).some(line => line.includes('/acp:status detail')))
    await sleep(100)
    stdin.write('\r')
    check('PromptInput+Chat: /acp:status detail submits /status detail to backend without running local /status',
      await settled(() => submitted.length === 1)
      && submitted[0]!.text === '/status detail'
      && !channel.rows.some(row => row.kind === 'local' && row.command === '/status'),
      { submitted, rows: channel.rows })

    // Turn 1 is now running (working === true, steer === false): Enter must route to queueSend (followup), not steer
    check('PromptInput+Chat: serial channel is working with steer=false',
      channel.working && channel.backendCapabilities.steer === false)
    const notesBefore = channel.notifications.length
    stdin.write('\x1b[200~serial followup\x1b[201~')
    await settle(() => viewportLines(term).some(line => line.includes('serial followup')))
    await sleep(100)
    stdin.write('\r')
    check('PromptInput+Chat: Enter while working on steer=false queues followup (never steers or calls submit while busy)',
      await settled(() => channel.pending.some(item => item.text === 'serial followup'))
      && channel.pending.every(item => item.placement === 'followup')
      && submitted.length === 1
      && channel.notifications.slice(notesBefore).some(note => note.text === t('input-queued-after-turn'))
      && !channel.notifications.slice(notesBefore).some(note => note.text === t('input-interrupted-next')),
      { submitted, pending: channel.pending, notes: channel.notifications.slice(notesBefore) })
  } finally {
    app.unmount()
    channel.releaseContributions()
    term.dispose()
  }
}

// ── 4. Real Chat routing: /kernel <id>, /acp [key], /agy, /pi ────────────────
{
  const term = new XTerm({ cols: 100, rows: 34, scrollback: 0, allowProposedApi: true })
  const stdin = new FakeStdin()
  const switches: string[] = []
  const controller: { current: PromptController | null } = { current: null }
  const session: AgentSession = {
    ...createStartingSession('dsh', process.cwd()),
    ref: { backendId: 'dsh', sessionId: 'sess-route' },
    status: 'idle',
    subscribe: () => () => undefined,
    submit: async () => ({ accepted: true }),
  }
  const channel = createChannel(bareCtx(), session, {
    model: 'fixture',
    provider: '',
    cwd: process.cwd(),
    activity: false,
  })
  const allInstalled: Record<string, KernelStatus> = {
    claude: { installed: true, auth: 'ok' },
    codex: { installed: true, auth: 'ok' },
    'acp-agy': { installed: true, auth: 'ok', version: '1.0.0' },
    'acp-opencode': { installed: true, auth: 'ok', version: '1.0.0' },
    'acp-gemini': { installed: true, auth: 'ok', version: '1.0.0' },
    'acp-qwen': { installed: true, auth: 'ok', version: '1.0.0' },
    'acp-pi': { installed: true, auth: 'ok', version: '1.0.0' },
  }
  const app = await ui.render(
    <Chat
      channel={channel as never}
      questionStore={new QuestionStore()}
      approvalStore={new PermissionStore()}
      onExit={() => undefined}
      trajectorySeen
      promptControllerRef={controller}
      kernelEntries={kernelEntriesOf(listOfferedBackends())}
      onProbeKernels={async () => allInstalled}
      onSwitchBackend={id => { switches.push(id) }}
    />,
    { stdin: stdin as never, stdout: new FakeStdout(term) as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
  )
  await sleep(150)
  const runLine = async (line: string): Promise<void> => {
    controller.current?.clear()
    stdin.write(`\x1b[200~${line}\x1b[201~`)
    await settle(() => viewportLines(term).some(row => row.includes(line)))
    await sleep(100)
    stdin.write('\r')
  }

  try {
    await runLine('/kernel acp-gemini')
    check('Chat: /kernel <id> switches directly to acp-gemini',
      await settled(() => switches.at(-1) === 'acp-gemini'), switches)

    await runLine('/acp opencode')
    check('Chat: /acp <key> normalizes opencode → acp-opencode and switches',
      await settled(() => switches.at(-1) === 'acp-opencode'), switches)

    await runLine('/agy')
    check('Chat: /agy shortcut switches to acp-agy',
      await settled(() => switches.at(-1) === 'acp-agy'), switches)

    await runLine('/pi')
    check('Chat: /pi shortcut switches to acp-pi',
      await settled(() => switches.at(-1) === 'acp-pi'), switches)

    // Bare `/acp` opens /kernel picker focused on the FIRST ACP item (`Antigravity (ACP)`)
    await runLine('/acp')
    check('Chat: bare /acp opens /kernel picker focused on first ACP entry',
      await settled(() => {
        const lines = viewportLines(term)
        return lines.some(line => line.includes(t('kernel-picker-title')))
          && lines.some(line => line.includes('❯') && line.includes('Antigravity'))
      }),
      viewportLines(term).join('\n'))
    stdin.write('\x1b')

    check('boot-safe: /acp, /agy, /pi are boot-safe commands',
      isBootSafeCommand('acp') && isBootSafeCommand('agy') && isBootSafeCommand('pi'))
  } finally {
    app.unmount()
    channel.releaseContributions()
    term.dispose()
  }
}

// ── 5. acp-backend-wizard headless Add / Edit / Delete / Cancel ──────────────
{
  check('parseArgsLine: handles quoted args with spaces and escapes',
    JSON.stringify(parseArgsLine('--acp --profile "dev one" \'two words\'')) === JSON.stringify(['--acp', '--profile', 'dev one', 'two words']))
  check('parseEnvLine: parses KEY=VALUE pairs cleanly',
    JSON.stringify(parseEnvLine('TOKEN=abc=123 MODE=fast')) === JSON.stringify({ TOKEN: 'abc=123', MODE: 'fast' }))

  const store = new Map<string, CustomAcpBackendEntry>()
  const host: CustomAcpManagerHost<KernelEntry> = {
    list: () => [...store.values()],
    save(input) {
      if (!/^[a-z0-9-]+$/u.test(input.id)) return { ok: false, error: 'invalid id' }
      const entry: CustomAcpBackendEntry = {
        id: input.id,
        label: input.label,
        command: input.command,
        args: [...(input.args ?? [])],
        ...(input.env === undefined ? {} : { env: { ...input.env } }),
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      }
      store.set(entry.id, entry)
      return { ok: true, entry }
    },
    remove(id) { return store.delete(id) },
    listKernelEntries: () => [...store.values()].map(entry => ({
      id: entry.id as never,
      label: { kind: 'literal', text: entry.label },
      shortLabel: entry.label,
      alwaysAvailable: false,
      installable: false,
      custom: true,
      acp: true,
    })),
  }

  async function driveWizard(script: readonly { readonly selected?: readonly string[]; readonly custom?: string; readonly cancel?: true }[]) {
    const qs = new QuestionStore()
    const notes: string[] = []
    const locals: { title: string; lines: readonly string[] }[] = []
    let step = 0
    let lastKey = ''
    const unsub = qs.subscribe(() => {
      const snap = qs.getSnapshot()
      if (snap === null || snap.key === lastKey) return
      const next = script[step]
      if (next === undefined) return
      lastKey = snap.key
      step += 1
      queueMicrotask(() => {
        if (next.cancel === true) {
          qs.cancelCurrent()
        } else {
          qs.answerCurrent({
            selected: [...(next.selected ?? [])],
            ...(next.custom === undefined ? {} : { custom: next.custom }),
          })
        }
      })
    })
    try {
      const outcome = await runAcpBackendWizard({
        host,
        ask: (req, opts) => qs.ask(req, opts),
        notify: text => { notes.push(text) },
        pushLocal: (title, lines) => { locals.push({ title, lines }) },
      })
      return { outcome, notes, locals, stepsConsumed: step }
    } finally {
      unsub()
    }
  }

  // Add flow
  const added = await driveWizard([
    { selected: [t('acp-wiz-opt-add')] },
    { custom: 'my-acp' },
    { custom: 'My Custom ACP' },
    { custom: 'my-cli' },
    { custom: '--acp --name "local dev"' },
    { custom: 'API_KEY=demo-val' },
    { custom: '/work/demo' },
  ])
  const savedEntry = store.get('my-acp')
  check('wizard Add: saves entry with parsed args, env, cwd and pushes local summary',
    added.outcome.kind === 'saved' && added.outcome.id === 'my-acp'
    && savedEntry !== undefined
    && savedEntry.label === 'My Custom ACP'
    && savedEntry.command === 'my-cli'
    && JSON.stringify(savedEntry.args) === JSON.stringify(['--acp', '--name', 'local dev'])
    && savedEntry.env?.API_KEY === 'demo-val'
    && savedEntry.cwd === '/work/demo'
    && added.locals.length === 1 && added.locals[0]!.title === '/acp',
    { added, savedEntry })

  // Edit flow: update args & clear env with `-`
  const editedArgs = await driveWizard([
    { selected: [t('acp-wiz-opt-manage')] },
    { selected: ['My Custom ACP (my-acp)'] },
    { selected: [t('acp-wiz-opt-edit-args')] },
    { custom: '--stdio' },
  ])
  check('wizard Edit args: updates args while preserving other fields',
    editedArgs.outcome.kind === 'saved'
    && JSON.stringify(store.get('my-acp')?.args) === JSON.stringify(['--stdio'])
    && store.get('my-acp')?.command === 'my-cli',
    store.get('my-acp'))

  const clearedEnv = await driveWizard([
    { selected: [t('acp-wiz-opt-manage')] },
    { selected: ['My Custom ACP (my-acp)'] },
    { selected: [t('acp-wiz-opt-edit-env')] },
    { custom: '-' },
  ])
  check('wizard Edit env (-): clears env field',
    clearedEnv.outcome.kind === 'saved' && store.get('my-acp')?.env === undefined,
    store.get('my-acp'))

  // Cancel flow (Esc)
  const cancelled = await driveWizard([
    { selected: [t('acp-wiz-opt-manage')] },
    { cancel: true },
  ])
  check('wizard Cancel: returns cancelled without modifying entries',
    cancelled.outcome.kind === 'cancelled' && store.has('my-acp'), cancelled)

  // Delete flow
  const deleted = await driveWizard([
    { selected: [t('acp-wiz-opt-manage')] },
    { selected: ['My Custom ACP (my-acp)'] },
    { selected: [t('acp-wiz-opt-edit-delete')] },
    { selected: [t('acp-wiz-opt-delete-yes')] },
  ])
  check('wizard Delete: removes custom ACP backend entry',
    deleted.outcome.kind === 'deleted' && deleted.outcome.id === 'my-acp' && !store.has('my-acp'),
    { deleted, remaining: [...store.keys()] })

  // ── 6. Chat integration: `m` in /kernel opens wizard, saves custom ACP, hot-refreshes list & reprobes
  {
    const term = new XTerm({ cols: 100, rows: 34, scrollback: 0, allowProposedApi: true })
    const stdin = new FakeStdin()
    const qs = new QuestionStore()
    const controller: { current: PromptController | null } = { current: null }
    let probeCount = 0
    const baseEntries = kernelEntriesOf(listOfferedBackends())
    const chatHost: CustomAcpManagerHost<KernelEntry> = {
      list: () => [...store.values()],
      save: input => host.save(input),
      remove: id => host.remove(id),
      listKernelEntries: () => [...baseEntries, ...host.listKernelEntries()],
    }
    const chatSession: AgentSession = {
      ...createStartingSession('dsh', process.cwd()),
      ref: { backendId: 'dsh', sessionId: 'sess-wiz-chat' },
      status: 'idle',
      subscribe: () => () => undefined,
      submit: async () => ({ accepted: true }),
    }
    const chatChannel = createChannel(bareCtx(), chatSession, {
      model: 'fixture',
      provider: '',
      cwd: process.cwd(),
      activity: false,
    })
    const script = [
      { selected: [t('acp-wiz-opt-add')] },
      { custom: 'hot-acp' },
      { custom: 'Hot Custom ACP' },
      { custom: 'hot-cli' },
      { custom: '--acp' },
      { custom: '' },
      { custom: '' },
    ]
    let step = 0
    let lastKey = ''
    const unsub = qs.subscribe(() => {
      const snap = qs.getSnapshot()
      if (snap === null || snap.key === lastKey) return
      const next = script[step]
      if (next === undefined) return
      lastKey = snap.key
      step += 1
      queueMicrotask(() => {
        qs.answerCurrent({
          selected: [...(next.selected ?? [])],
          ...(next.custom === undefined ? {} : { custom: next.custom }),
        })
      })
    })
    const app = await ui.render(
      <Chat
        channel={chatChannel as never}
        questionStore={qs}
        approvalStore={new PermissionStore()}
        onExit={() => undefined}
        trajectorySeen
        promptControllerRef={controller}
        kernelEntries={baseEntries}
        customAcp={chatHost}
        onProbeKernels={async () => {
          probeCount += 1
          return {
            'hot-acp': { installed: true, auth: 'ok', version: '0.1.0' },
          }
        }}
        onSwitchBackend={() => undefined}
      />,
      { stdin: stdin as never, stdout: new FakeStdout(term) as never, stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false },
    )
    try {
      await sleep(150)
      stdin.write('\x1b[200~/kernel\x1b[201~')
      await settle(() => viewportLines(term).some(row => row.includes('/kernel')))
      await sleep(100)
      stdin.write('\r')
      await settle(() => viewportLines(term).some(row => row.includes(t('kernel-manage-custom-acp'))))
      const probesBefore = probeCount
      // Press `m` to launch the custom ACP management wizard
      stdin.write('m')
      check('Chat /kernel + m: completes wizard, saves custom ACP, and triggers hot reprobe',
        await settled(() => store.has('hot-acp') && probeCount > probesBefore),
        { hasEntry: store.has('hot-acp'), probesBefore, probeCount, step })
      // Re-open /kernel and verify the newly added custom ACP appears immediately
      controller.current?.clear()
      stdin.write('\x1b[200~/kernel\x1b[201~')
      await settle(() => viewportLines(term).some(row => row.includes('/kernel')))
      await sleep(100)
      stdin.write('\r')
      check('Chat /kernel hot-refresh: newly added custom ACP backend renders in picker',
        await settled(() => viewportLines(term).some(row => row.includes('Hot Custom ACP'))),
        viewportLines(term).join('\n'))
    } finally {
      unsub()
      app.unmount()
      chatChannel.releaseContributions()
      term.dispose()
    }
  }
}

console.log(`\nverify-acp-commands-ux OK (${passed} checks)`)
process.exit(0)
