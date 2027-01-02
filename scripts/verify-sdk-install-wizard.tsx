/**
 * SdkInstallWizard 回归（内核选择器「未安装」行进入的 SDK 安装向导）：
 *   1. 视觉照 ModePicker/MigrateConfirm：Pane + 标题（sdk-install-title）+
 *      正文 + Enter/Esc 提示行（hint 走 HintLine 的 **bold** 语法）；
 *   2. 每个步骤态的正文与提示行：confirm（版本/位置/说明）、checking/running
 *      （LoadingState 动画）、done、failed（退出码 + 手动命令 + pnpm 输出尾部）、
 *      pnpm-missing、cancelled、no-target 两种理由；
 *   3. 手动兜底命令（cd <dir> && pnpm add <specifier>）在 failed 与
 *      pnpm-missing 两态都出现——它是不管哪一步失败的最终出路；
 *   4. 窄终端（34 列）任何一行都不超宽（长 tail 行靠 truncate-end 截断）；
 *   5. en 态标题与提示行跟着换；
 *   6. AC-5 显示面：检测报了本机 CLI 时确认面板多一行注记，且**只**渲染注记
 *      （第 1 行是检测载荷里的安装指引，面板不重复）；无 CLI（单行 hint）或
 *      缺字段（旧调用方 / stub）时面板与今天逐字一致。
 *
 * 运行：node --import tsx/esm scripts/verify-sdk-install-wizard.tsx
 */
process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_THEME = 'dark'
process.env.DSH_TUI_LANG = 'zh'

import { PassThrough, Writable } from 'node:stream'
import React from 'react'
import xterm from '@xterm/headless'
import type { SdkInstallPhase } from '../src/components/SdkInstallWizard.js'
import { settled, viewportLines } from './lib/term-test.mjs'

const { Terminal: XTerm } = xterm
const [
  { render, AlternateScreen },
  { SdkInstallWizard },
  { t, setLang },
  { claudeText },
] = await Promise.all([
  import('../src/ui.js'),
  import('../src/components/SdkInstallWizard.js'),
  import('../src/i18n.js'),
  import('../src/backends/claude/text.js'),
])

let failures = 0
function check(name: string, ok: boolean, extra = ''): void {
  if (ok) console.log('ok   ' + name)
  else {
    failures++
    console.error('FAIL ' + name + (extra === '' ? '' : '\n      ' + extra))
  }
}

/** 屏面文本压掉全部空白后比对：对折行位置免疫（长行在 80 列下必折）。 */
const flatten = (value: string): string => value.replaceAll(/\s+/gu, '')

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
  _write(_c: unknown, _e: BufferEncoding, callback: () => void): void { callback() }
}
class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode(): this { return this }
  ref(): this { return this }
  unref(): this { return this }
}

const DIR = 'C:\\Users\\test\\.dsh\\profiles\\dsh-tui'
const SPECIFIER = '@anthropic-ai/claude-agent-sdk@0.3.287'
const VERSION = '0.3.287'
const TAIL = ['Progress: resolved 9, reused 77', 'ERR_PNPM_LINKING_FAILED cannot overwrite directory']

/** 检测载荷形状：安装指引 + 可选的本机 CLI 注记；生产者另由 detect 回归覆盖。 */
const GUIDANCE = claudeText('claude-sdk-missing', { version: VERSION })
const CLI_VERSION = '2.0.30'
const CLI_PATH = 'C:\\Users\\test\\.local\\bin\\claude.exe'
/** 版本与路径、仅路径两种注记。 */
const FOUND_NOTE = claudeText('claude-sdk-missing-found-cli', { version: CLI_VERSION, path: CLI_PATH })
const FOUND_NOTE_PATH_ONLY = claudeText('claude-sdk-missing-found-cli-path', { path: CLI_PATH })

/** 挂一份向导（真 render + 假 TTY），返回读屏与收尾。 */
async function mountWizard(phase: SdkInstallPhase, columns = 80, rows = 24) {
  const term = new XTerm({ cols: columns, rows, scrollback: 0, allowProposedApi: true })
  const app = await render(
    <AlternateScreen mouseTracking={false}>
      <SdkInstallWizard phase={phase} />
    </AlternateScreen>,
    {
      stdin: new FakeStdin() as never,
      stdout: new FakeStdout(term) as never,
      stderr: new FakeStderr() as never,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  )
  const lines = (): string[] => viewportLines(term)
  await settled(() => lines().some(line => line.trim() !== ''))
  return { app, lines, term }
}

async function run(): Promise<void> {
  // 1. confirm：标题、版本、位置、说明与 Enter/Esc 提示。
  {
    const { app, lines } = await mountWizard({ kind: 'confirm', dir: DIR, version: VERSION, specifier: SPECIFIER })
    const screen = lines().join('\n')
    check('1a 标题', screen.includes(t('sdk-install-title')))
    check('1b 版本行', screen.includes(VERSION))
    check('1c 位置行', screen.includes(DIR))
    check('1d 说明（profile 目录与前置工具）', screen.includes('profile') && screen.includes('pnpm'))
    check('1e 提示行 Enter 安装', screen.includes('Enter') && screen.includes('安装'))
    await app.unmount()
  }
  // 2. checking / running：LoadingState 文案（动画帧不影响文字内容）。
  {
    const { app, lines } = await mountWizard({ kind: 'checking' })
    check('2a checking 文案', lines().join('\n').includes(t('sdk-install-checking')))
    await app.unmount()
  }
  {
    const { app, lines } = await mountWizard({ kind: 'running' })
    const screen = lines().join('\n')
    check('2b running 文案', screen.includes(t('sdk-install-running')))
    check('2c running 副标（Esc 取消）', screen.includes(t('sdk-install-running-sub')))
    await app.unmount()
  }
  // 3. done：完成文案与返回提示。
  {
    const { app, lines } = await mountWizard({ kind: 'done' })
    const screen = lines().join('\n')
    check('3a 完成文案', screen.includes(t('sdk-install-done')))
    check('3b 返回内核选择提示', screen.includes('返回内核选择'))
    await app.unmount()
  }
  // 4. failed：退出码、手动命令、tail 尾行与 r 重试提示。
  {
    const { app, lines } = await mountWizard({ kind: 'failed', exitCode: 1, tail: TAIL, dir: DIR, version: VERSION, specifier: SPECIFIER })
    const screen = lines().join('\n')
    check('4a 退出码', screen.includes('1'))
    // 命令约 90 列，80 列面板里必折行，且终端行尾有 pad 空格——
    // 双方压掉全部空白后比对，对任何折行位置免疫。
    check('4b 手动命令', flatten(screen).includes(flatten(`cd ${DIR} && pnpm add ${SPECIFIER}`)))
    check('4c tail 尾行', screen.includes('ERR_PNPM_LINKING_FAILED'))
    check('4d r 重试提示', screen.includes('r 重试'))
    await app.unmount()
  }
  // 5. pnpm-missing：预检文案 + 同一条手动命令。
  {
    const { app, lines } = await mountWizard({ kind: 'pnpm-missing', dir: DIR, version: VERSION, specifier: SPECIFIER })
    const screen = lines().join('\n')
    check('5a 未检测到 pnpm', screen.includes('未检测到 pnpm'))
    check('5b 手动命令（与 failed 同款）', flatten(screen).includes(`pnpmadd${SPECIFIER}`))
    await app.unmount()
  }
  // 6. cancelled / no-target 两种理由。
  {
    const { app, lines } = await mountWizard({ kind: 'cancelled' })
    check('6a 已取消', lines().join('\n').includes(t('sdk-install-cancelled')))
    await app.unmount()
  }
  {
    const { app, lines } = await mountWizard({ kind: 'no-target', reason: 'no-profile' })
    check('6b no-target(no-profile) 理由文案', lines().join('\n').includes(t('sdk-install-no-target-no-profile').slice(0, 8)))
    await app.unmount()
  }
  // 7. 窄终端（34 列）：长 tail 行 truncate-end 截断，任何一行不超宽。
  {
    const { app, lines, term } = await mountWizard(
      { kind: 'failed', exitCode: 1, tail: ['x'.repeat(120)], dir: DIR, version: VERSION, specifier: SPECIFIER },
      34, 24,
    )
    check('7 窄终端不超宽', lines().every(line => line.length <= term.cols), JSON.stringify(lines()))
    await app.unmount()
  }
  // 8. en：标题与提示行跟着换。
  {
    setLang('en')
    try {
      const { app, lines } = await mountWizard({ kind: 'confirm', dir: DIR, version: VERSION, specifier: SPECIFIER })
      const screen = lines().join('\n')
      check('8a en 标题', screen.includes('Install kernel dependencies'))
      check('8b en 位置行', screen.includes(`Install location: ${DIR}`))
      await app.unmount()
    } finally {
      setLang('zh')
    }
  }
  // A non-Claude recipe must show its actual package in both languages, and
  // neither confirmation nor completion may claim a different backend is ready.
  for (const lang of ['zh', 'en'] as const) {
    setLang(lang)
    const specifier = '@verify/other-sdk@9.9.9'
    for (const phase of [
      { kind: 'confirm', dir: DIR, version: '9.9.9', specifier },
      { kind: 'failed', exitCode: 1, tail: TAIL, dir: DIR, version: '9.9.9', specifier },
      { kind: 'done' },
    ] satisfies SdkInstallPhase[]) {
      const { app, lines } = await mountWizard(phase)
      const screen = lines().join('\n')
      check(`9 ${lang} ${phase.kind}: no hardcoded backend`, !screen.includes('Claude'), screen)
      if (phase.kind !== 'done') check(`9 ${lang} ${phase.kind}: actual specifier`, flatten(screen).includes(specifier), screen)
      await app.unmount()
    }
  }
  setLang('zh')
  // 10. 确认面板只画 hint 的注记，不重复安装指引；无 CLI 时保持原样。
  {
    const confirm = { kind: 'confirm', dir: DIR, version: VERSION, specifier: SPECIFIER } as const
    const mountConfirm = async (foundCli?: string) => {
      const { app, lines } = await mountWizard(foundCli === undefined ? confirm : { ...confirm, foundCli })
      const screen = lines().join('\n')
      await app.unmount()
      return screen
    }
    const withVersion = await mountConfirm(`${GUIDANCE}\n${FOUND_NOTE}`)
    check('10a 面板出现本机 CLI 注记（版本 + 路径）', flatten(withVersion).includes(flatten(FOUND_NOTE)), withVersion)
    check('10b 面板不重复第 1 行安装指引（注记 ≠ 整条 hint）',
      !flatten(withVersion).includes(flatten(GUIDANCE)), withVersion)

    const withPathOnly = await mountConfirm(`${GUIDANCE}\n${FOUND_NOTE_PATH_ONLY}`)
    check('10c 读不到版本时面板给路径', flatten(withPathOnly).includes(flatten(FOUND_NOTE_PATH_ONLY)), withPathOnly)

    // 缺字段与无 CLI 的单行 hint 都不应出现注记。
    const withoutField = await mountConfirm()
    check('10d 缺字段时不出现该行', !flatten(withoutField).includes(flatten(FOUND_NOTE)), withoutField)
    const noCli = await mountConfirm(GUIDANCE)
    check('10e 无 CLI（单行 hint）时面板与今天逐字一致', noCli === withoutField, `noCli:\n${noCli}\n---\nnoField:\n${withoutField}`)
    check('10f 两形态输出不同（10a 不恒真）', flatten(withVersion) !== flatten(withoutField), withVersion)
  }
}

await run()
if (failures > 0) {
  console.error(`\nverify-sdk-install-wizard: ${failures} failure(s)`)
  process.exit(1)
}
console.log('\nverify-sdk-install-wizard: all passed')
