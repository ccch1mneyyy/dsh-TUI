#!/usr/bin/env node
/**
 * verify-launcher.mjs — bin/dsh-tui.js 直达启动器回归（issue #108）。
 *
 * PATH 上放一个逐参数记录 argv 的 dsh stub（外加空 pnpm stub），覆盖：
 *   - 参数原样透传给 `dsh --profile dsh-tui`（含空格参数不拆分）
 *   - 残骸 profile（目录在、package.json 不可读）触发重新自举，且版本号
 *     与本包对齐
 *   - ERR_PNPM_ADDING_TO_ROOT 签名在 stdout（issue #239 / PR #241 回归）：
 *     识别后带 -w 恰好重试一次；无签名失败不盲重试
 *   - no-op 假成功（add 成功但判定文件缺失）：fail loud 给出删 profile
 *     重建的恢复路径，而不是继续启动后 opaque 崩溃
 *   - profile 已装版本与启动器不一致时打印提示；前向错位（profile 更新）
 *     不阻塞启动（0.7.2 起 TUI 降级可用），反向错位（profile 更旧，issue
 *     #183）拒绝启动并给出对齐命令——dsh CLI 会从启动器拷贝读 bundle
 *     patch 套到 profile 旧包上，启动必然 opaque 崩溃
 *   - profile 子进程非零退出时保留退出码与直跑诊断命令
 *   - 面向用户的消息双语：DSH_TUI_LANG=zh 输出中文，否则默认英文
 *   - shellQuote 单元（win32 的 shell:true 路径 CI 跑不到 Windows，只能靠
 *     单测覆盖转义规则本身）
 *   - 内核分流：判定为 Claude 的启动走本包入口（host-entry.js），开关关闭、
 *     dsh 一次性开关、交接到 dsh 时仍走 `dsh --profile`；入口读到 Config 行
 *     钉在 DSH 上时原样交给 dsh
 *
 * 运行：pnpm build && node scripts/verify-launcher.mjs
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { shellQuote } from '../lib/types/utils/shellQuote.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const bin = join(root, 'bin', 'dsh-tui.js')
const ownVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
const PROFILE = 'dsh-tui'
const PACKAGE = '@deepseek-harness-tui/dsh-tui'
const PKG_DIR = join('profiles', 'dsh-tui', 'node_modules', '@deepseek-harness-tui', 'dsh-tui')

let failures = 0
function check(name, ok) {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}`)
  if (!ok) failures++
}

// --- 测试环境：临时 DSH_HOME + 记录 argv 的 dsh stub ----------------------------
const tmp = mkdtempSync(join(tmpdir(), 'verify-launcher-'))
const home = join(tmp, 'home')
const stubDir = join(tmp, 'stub-bin')
const stubLog = join(tmp, 'stub.log')
const isWin = process.platform === 'win32'
mkdirSync(stubDir, { recursive: true })
// argv 逐参数 <angle> 编码，参数被拆分时一目了然；DSH_STUB_EXIT 只让真正
// 的 profile 子进程失败，`dsh --version` 预检始终成功。plugin add 可控：
// DSH_STUB_ADD_FAILS=N 让前 N 次 add 失败——DSH_STUB_ADD_SIG 写到 stdout、
// DSH_STUB_ADD_EXIT_CODE 定退出码（签名在 stdout 对齐 pnpm/dsh 真实转发
// 行为；PR #241 的回归正是把签名当成了 stderr，故必须断言 stdout 路径）；
// 成功路径模拟真实安装创建判定文件（DSH_STUB_PKG_VERSION），DSH_STUB_ADD_
// NOCREATE=1 模拟 no-op 假成功（pnpm 对残缺 profile 的 already-up-to-date
// 行为：报告成功、什么都不装）。
// stub 还记父进程（启动器）的 comm/cmdline；cmdline 只在 /proc 存在时读——
// macOS 没有 /proc，输入重定向失败的错误由 shell 写到 stderr，会经继承的
// stderr 污染后面的 silent 断言。
writeFileSync(join(stubDir, 'dsh'), '#!/bin/sh\nprintf \'%s\\n\' "$(ps -o comm= -p $PPID 2>/dev/null)" >> "$DSH_STUB_LOG.comm"\nif [ -r /proc/$PPID/cmdline ]; then printf \'%s\\n\' "$(tr \'\\000\' \' \' < /proc/$PPID/cmdline 2>/dev/null)" >> "$DSH_STUB_LOG.cmdline"; fi\nfor a in "$@"; do printf \'<%s>\' "$a"; done >> "$DSH_STUB_LOG"\nprintf \'\\n\' >> "$DSH_STUB_LOG"\nprintf \'%s\\n\' "${DSH_BUNDLED_SKILL_DIR-<unset>}" >> "$DSH_STUB_LOG.env"\nprintf \'%s\\n\' "${DSH_TUI_LAUNCHER_PATH-<unset>}" >> "$DSH_STUB_LOG.launcher"\nprintf \'%s\\n\' "${DSH_TUI_EFFORT-<unset>}" >> "$DSH_STUB_LOG.effort"\nif [ "$1" = "plugin" ]; then\n  c="$DSH_STUB_LOG.count"\n  n=$(cat "$c" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$c"\n  if [ "$n" -le "${DSH_STUB_ADD_FAILS:-0}" ]; then\n    [ -n "$DSH_STUB_ADD_SIG" ] && printf \'%s\\n\' "$DSH_STUB_ADD_SIG"\n    exit "${DSH_STUB_ADD_EXIT_CODE:-1}"\n  fi\n  if [ -z "$DSH_STUB_ADD_NOCREATE" ]; then\n    d="$DSH_HOME/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui"\n    mkdir -p "$d" && printf \'{"version":"%s"}\' "${DSH_STUB_PKG_VERSION:-0.0.0-stub}" > "$d/package.json"\n  fi\n  exit 0\nfi\nif [ "$1" = "--profile" ]; then exit "${DSH_STUB_EXIT:-0}"; fi\nexit 0\n')
writeFileSync(join(stubDir, 'pnpm'), '#!/bin/sh\nprintf "%s\\n" "${PNPM_STUB_VERSION-11.21.0}"\nexit "${PNPM_STUB_FAIL:-0}"\n')
chmodSync(join(stubDir, 'dsh'), 0o755)
chmodSync(join(stubDir, 'pnpm'), 0o755)
// Windows：启动器经 shell:true 走 cmd，只认 .cmd/.bat，扩展名无关的 sh 脚本
// 不可见——需要 .cmd stub。日志格式与 sh stub 逐字节一致（角度编码 + 换行），
// 新言共用同一套断言。cmd 必须纯 ASCII + CRLF；node 由 runBin 的 PATH 提供。
if (isWin) {
  writeFileSync(
    join(stubDir, 'dsh.cmd'),
    '@echo off\r\nnode -e "const fs=require(\'fs\');const a=process.argv.slice(1);fs.appendFileSync(process.env.DSH_STUB_LOG,a.map(v=>\'<\'+v+\'>\').join(\'\')+\'\\n\');fs.appendFileSync(process.env.DSH_STUB_LOG+\'.env\',(process.env.DSH_BUNDLED_SKILL_DIR||\'<unset>\')+\'\\n\');fs.appendFileSync(process.env.DSH_STUB_LOG+\'.launcher\',(process.env.DSH_TUI_LAUNCHER_PATH||\'<unset>\')+\'\\n\');fs.appendFileSync(process.env.DSH_STUB_LOG+\'.effort\',(process.env.DSH_TUI_EFFORT||\'<unset>\')+\'\\n\');if(a[0]===\'plugin\'){const c=process.env.DSH_STUB_LOG+\'.count\';let n=0;try{n=Number(fs.readFileSync(c,\'utf8\'))||0}catch(e){}n++;fs.writeFileSync(c,String(n));if(n<=Number(process.env.DSH_STUB_ADD_FAILS||0)){if(process.env.DSH_STUB_ADD_SIG)console.log(process.env.DSH_STUB_ADD_SIG);process.exit(Number(process.env.DSH_STUB_ADD_EXIT_CODE||1));}if(!process.env.DSH_STUB_ADD_NOCREATE){const d=process.env.DSH_HOME+\'/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui\';fs.mkdirSync(d,{recursive:true});fs.writeFileSync(d+\'/package.json\',JSON.stringify({version:process.env.DSH_STUB_PKG_VERSION||\'0.0.0-stub\'}));}process.exit(0);}process.exit(a[0]===\'--profile\'?Number(process.env.DSH_STUB_EXIT||0):0)" -- %*\r\n@exit /b %errorlevel%\r\n',
    'ascii',
  )
  writeFileSync(join(stubDir, 'pnpm.cmd'), '@echo off\r\n@if defined PNPM_STUB_FAIL exit /b 1\r\n@node -e "console.log(process.env.PNPM_STUB_VERSION ?? \'11.21.0\')"\r\n', 'ascii')
}
// cmd.exe 需要 PATH 里的 node（stub 依赖）与 System32（shell 解释器）；
// PATH 分隔符平台不同。
const sep = isWin ? ';' : ':'
const winBasics = ['C:\\Windows\\System32', 'C:\\Windows']
const stubPath = [stubDir, ...(isWin ? [dirname(process.execPath), ...winBasics] : ['/usr/bin', '/bin'])].join(sep)
// 无 dsh 环境：绝不能含 node 目录——本机 node 与 dsh 同目录（D:\\node）时会把真 dsh 带进来。
// bin 自身经绝对路径 spawn，不需要 PATH 里的 node；仅需 cmd.exe（System32）。
const noDshPath = (isWin ? winBasics : ['/usr/bin', '/bin']).join(sep)

function setProfileVersion(version) {
  const dir = join(home, PKG_DIR)
  mkdirSync(dir, { recursive: true })
  if (version === undefined) rmSync(join(dir, 'package.json'), { force: true })
  else writeFileSync(join(dir, 'package.json'), JSON.stringify({ version }))
}

function resetStubLog() {
  writeFileSync(stubLog, '')
  rmSync(`${stubLog}.count`, { force: true })
  rmSync(`${stubLog}.env`, { force: true })
  rmSync(`${stubLog}.comm`, { force: true })
  rmSync(`${stubLog}.cmdline`, { force: true })
  rmSync(`${stubLog}.launcher`, { force: true })
  rmSync(`${stubLog}.effort`, { force: true })
}
function stubCalls() {
  return readFileSync(stubLog, 'utf8').trim().split('\n').filter(Boolean)
}
// stub 每次调用记一行 DSH_BUNDLED_SKILL_DIR（未设记 <unset>），单独一个文件，
// 免得动 argv 日志的逐字节格式。
function stubEnvs() {
  try {
    return readFileSync(`${stubLog}.env`, 'utf8').trim().split('\n').filter(Boolean)
  } catch {
    return []
  }
}
// 同上，记父进程（启动器）的 comm 与 cmdline：进程名回归（issue #1831）读这两份。
function stubProc(file) {
  try {
    return readFileSync(`${stubLog}.${file}`, 'utf8').trim().split('\n').filter(Boolean)
  } catch {
    return []
  }
}

// DSH_TUI_LAUNCHER_PATH 单独一行记录：TUI 里的 argv[1] 是 profile 副本，
// /update 只能靠这个标记找到全局安装（#1844）。
function stubLauncherPaths() {
  try {
    return readFileSync(`${stubLog}.launcher`, 'utf8').trim().split('\n').filter(Boolean)
  } catch {
    return []
  }
}
// 启动级推理强度走 DSH_TUI_EFFORT 交给 TUI；每次调用记一行（未设记 <unset>）。
function stubEfforts() {
  try {
    return readFileSync(`${stubLog}.effort`, 'utf8').trim().split('\n').filter(Boolean)
  } catch {
    return []
  }
}

function runBin(args, extraEnv = {}, { delegating = false, ...spawnOptions } = {}) {
  return spawnSync(process.execPath, [bin, ...args], {
    env: {
      PATH: stubPath,
      HOME: tmp,
      USERPROFILE: tmp,
      DSH_HOME: home,
      DSH_STUB_LOG: stubLog,
      // stub 安装创建的判定文件版本默认与启动器对齐——否则自举后的版本
      // 比较会以错位提示污染「静默启动」类断言。
      DSH_STUB_PKG_VERSION: ownVersion,
      // 启动器 spawn(shell:true) 在 Windows 触 DEP0190 弃用警告，
      // 会污染「静默启动」类断言的 stderr——测试环境下关掉。
      NODE_OPTIONS: '--no-deprecation',
      // 0.8.7 双态启动器：默认强制完整逻辑（本套回归覆盖的全量路径）；
      // 委托角色的专门用例按需放开（见第 4 节）。
      ...(delegating ? {} : { DSH_TUI_NO_DELEGATE: '1' }),
      // The stub dsh is no host the entry could load: keep launches on
      // `dsh --profile` directly (5.1 and §7 cover the entry, via runEntry).
      DSH_TUI_HOST_ENTRY: '0',
      ...extraEnv,
    },
    encoding: 'utf8',
    ...spawnOptions,
  })
}
const runEntry = (args, extraEnv = {}) => runBin(args, { DSH_TUI_HOST_ENTRY: undefined, ...extraEnv })

const runInstall = extraEnv => spawnSync('/bin/sh', [join(root, 'install.sh')], {
  env: {
    PATH: stubPath,
    HOME: tmp,
    USERPROFILE: tmp,
    DSH_HOME: home,
    DSH_STUB_LOG: stubLog,
    DSH_STUB_PKG_VERSION: ownVersion,
    ...extraEnv,
  },
  encoding: 'utf8',
  timeout: 5000,
})

// The consumer floor is major 10, including its prereleases. All three entry
// points read the same version-shaped first line; later wrapper output is private.
for (const [version, supported] of [
  ['9.0.0', false], ['10.0.0', true], ['11.21.0', true], ['v12.14.0', true],
  ['10.0.0-rc.1', true], ['10.0.0+build.7', true], ['10.0.0-rc.1+build.7', true],
  ['10.0.0-', false], ['10.0.0+', false], ['10.0.0-rc..1', false],
  ['10.0.0+build..1', false], ['10.0.0+build+other', false], ['10.0.0-alpha_beta', false],
  ['secret probe output', false], ['11.21.0\nwrapper-secret-marker', true],
  ['wrapper-secret-marker\n11.21.0', false], ['  11.21.0\r\n', true],
  ['11.21.0\r\nwrapper-secret-marker', true],
  ['11.21.0\rwrapper-secret-marker', true], ['wrapper-secret-marker\r11.21.0', false], ['00010.0.0', true],
  ['\u00a011.21.0\u00a0', false], ['\ufeff11.21.0', false],
  ['\u300011.21.0\u3000', false], ['00009.0.0', false], ['9'.repeat(80) + '.0.0', true],
]) {
  const label = JSON.stringify(version)
  const env = { PNPM_STUB_VERSION: version, DSH_TUI_LANG: 'en' }
  const diagnostic = runBin(['doctor'], env)
  check(`pnpm ${label}: doctor reports actual install support`, diagnostic.stdout.includes(`${supported ? '✓' : '✗'} pnpm:`))
  check(`pnpm ${label}: diagnostics do not echo arbitrary output`,
    !['secret probe output', 'wrapper-secret-marker'].some(marker => (diagnostic.stdout + diagnostic.stderr).includes(marker)))
  setProfileVersion(undefined)
  resetStubLog()
  const start = runBin([], env)
  const installed = stubCalls().some(call => call.includes('<plugin>') && call.includes('<add>'))
  check(`pnpm ${label}: bootstrap only installs with a supported version`, installed === supported && start.status === (supported ? 0 : 1))
  if (!supported) check(`pnpm ${label}: actionable upgrade hint`, /npm install -g pnpm/u.test(start.stderr) && !start.stderr.includes('secret probe output'))
  if (!isWin) {
    resetStubLog()
    const install = runInstall(env)
    const shellInstalled = stubCalls().some(call => call.includes('<plugin>') && call.includes('<add>'))
    check(`pnpm ${label}: POSIX installer agrees with the launcher`, shellInstalled === supported && install.status === (supported ? 0 : 1))
    check(`pnpm ${label}: POSIX installer does not echo wrapper output`,
      !['secret probe output', 'wrapper-secret-marker'].some(marker => (install.stdout + install.stderr).includes(marker)))
  }
}
if (isWin) console.log('SKIP: POSIX installer version parity (requires /bin/sh)')
resetStubLog()
setProfileVersion(undefined)
const missingPnpm = runBin([], { PNPM_STUB_FAIL: '1', DSH_TUI_LANG: 'en' })
check('pnpm missing: bootstrap refuses before installation', missingPnpm.status === 1 && !stubCalls().some(call => call.includes('<plugin>')))
if (!isWin) {
  resetStubLog()
  const failedPnpm = runInstall({ PNPM_STUB_FAIL: '1', PNPM_STUB_VERSION: '11.21.0' })
  check('pnpm probe fails: POSIX installer refuses even a version-shaped stdout',
    failedPnpm.status === 1 && !stubCalls().some(call => call.includes('<plugin>')))
}
// An installed profile can run without the package manager; help/version are
// likewise usable without an installer. The preflight belongs to bootstrap.
setProfileVersion(ownVersion)
resetStubLog()
const oldPnpmInstalled = runBin([], { PNPM_STUB_VERSION: '9.0.0' })
check('pnpm9: installed profile still launches', oldPnpmInstalled.status === 0 && stubCalls().some(call => call.startsWith('<--profile>')))
for (const command of ['help', 'version']) {
  check(`pnpm9: ${command} remains readable`, runBin([command], { PNPM_STUB_VERSION: '9.0.0' }).status === 0)
}

// --- 1. 残骸 profile 触发重新自举，版本号与本包对齐 ----------------------------
setProfileVersion(undefined) // 目录在、package.json 不可读
resetStubLog()
let r = runBin([])
check('bootstrap: broken profile triggers reinstall', stubCalls().some(c => c.includes('<plugin>') && c.includes('<add>')))
check('bootstrap: pinned to the launcher version', stubCalls().some(c => c.includes(`<@deepseek-harness-tui/dsh-tui@${ownVersion}>`)))
check('bootstrap: launches after reinstall', stubCalls().at(-1) === '<--profile><dsh-tui>')
check('bootstrap: exits 0', r.status === 0)

// --- 1.5 ERR_PNPM_ADDING_TO_ROOT 签名在 stdout（issue #239 / PR #241 回归）：
// 签名经 dsh 的 stdout 转发（pnpm 错误报告写 stdout），#241 只查 stderr 导致
// 识别永不触发、全新自举仍必败——识别必须覆盖捕获的 stdout，重试后安装成功。
setProfileVersion(undefined)
resetStubLog()
r = runBin([], {
  DSH_STUB_ADD_FAILS: '1',
  DSH_STUB_ADD_SIG: 'ERR_PNPM_ADDING_TO_ROOT Running this command will add the dependency to the workspace root',
  DSH_TUI_LANG: 'en',
})
const addCalls = () => stubCalls().filter(c => c.includes('<plugin>') && c.includes('<add>'))
const launchCalls = () => stubCalls().filter(c => c.startsWith('<--profile>'))
check('root-refusal: retries exactly once with -w', addCalls().length === 2 && addCalls()[1].includes('<-w>'))
check('root-refusal: retry notice printed', r.stdout.includes('retrying with -w'))
check('root-refusal: captured refusal replayed to the user', r.stderr.includes('ERR_PNPM_ADDING_TO_ROOT'))
check('root-refusal: launches after the retry', stubCalls().at(-1) === '<--profile><dsh-tui>' && r.status === 0)

// --- 1.7 随包手册技能根（guide/）：启动器把包内 guide/ 作为
// DSH_BUNDLED_SKILL_DIR 交给 dsh —— 内核 dsh-skill-filesystem 的 rank 600
// bundledSkillDir 默认取它，用户机器上的会话这才有手册可查；用户自己设过
// 该变量时必须保留用户的值。
setProfileVersion(ownVersion)
resetStubLog()
r = runBin([])
check('guide: packaged guide dir reaches the dsh session', stubEnvs().at(-1) === join(root, 'guide'))
resetStubLog()
r = runBin([], { DSH_BUNDLED_SKILL_DIR: '/custom/skills' })
check('guide: an explicit DSH_BUNDLED_SKILL_DIR wins', stubEnvs().at(-1) === '/custom/skills')

// --- 1.6 无签名的失败：不盲目 -w 重试，按普通安装失败处理 -------------
setProfileVersion(undefined)
resetStubLog()
r = runBin([], { DSH_STUB_ADD_FAILS: '9', DSH_STUB_ADD_EXIT_CODE: '3', DSH_TUI_LANG: 'en' })
check('other failure: no -w retry without the signature', addCalls().length === 1 && !addCalls()[0].includes('<-w>'))
check('other failure: manual hint kept', r.stderr.includes('Retry manually'))
check('other failure: exit code preserved', r.status === 3)

// --- 1.7 no-op 假成功（自举后复查）：add 报告成功但判定文件依旧缺失——
// pnpm 把包文件残缺的 profile 视为 already up to date，重试永远「成功」而
// 启动必崩（cannot resolve profile bundle），且崩溃提示的 plugin install
// 同样 no-op。fail loud 给出删 profile 重建的恢复路径，而不是继续启动。
setProfileVersion(undefined)
resetStubLog()
r = runBin([], { DSH_STUB_ADD_NOCREATE: '1', DSH_TUI_LANG: 'en' })
check('no-op install: fails loud instead of launching', r.status === 1 && launchCalls().length === 0)
check('no-op install: names the unreadable package', r.stderr.includes('still unreadable'))
check('no-op install: gives the rm -rf recovery', r.stderr.includes('rm -rf'))
r = runBin([], { DSH_STUB_ADD_NOCREATE: '1', DSH_TUI_LANG: 'zh' })
check('no-op install: Chinese message', r.stderr.includes('仍不可读'))

// --- 2. 版本一致：参数原样透传，无提示 ----------------------------------------
setProfileVersion(ownVersion)
resetStubLog()
r = runBin(['foo', 'a b'])
check('passthrough: app args forwarded after the host separator', stubCalls().at(-1) === '<--profile><dsh-tui><--><foo><a b>')
check('passthrough: silent when aligned', r.stderr.trim() === '')

// DSH keeps ownership of its leading options and values. Its separator comes
// after that prefix, without consuming the app's literal-prompt separator.
const overlay = join(tmp, 'overlay with spaces.yml')
writeFileSync(overlay, '[]\n')
for (const [args, suffix] of [
  [['--dump-config'], '<--dump-config>'],
  [['--patch', 'missing.yml'], '<--patch><missing.yml>'],
  [['--patch', overlay, '--dump-config'], `<--patch><${overlay}><--dump-config>`],
  [['--patch', overlay, '--', '--resume=literal'], `<--patch><${overlay}><--><--><--resume=literal>`],
]) {
  resetStubLog()
  r = runBin(args)
  check(`DSH prefix: ${args.join(' ')}`, r.status === 0 && stubCalls().at(-1) === `<--profile><dsh-tui>${suffix}`)
}

// --- 2.2 启动级 --effort：仅转成 DSH_TUI_EFFORT，不进入宿主/应用 argv ----------
resetStubLog()
r = runBin(['--effort', 'high', 'foo'])
check('effort: --effort hands DSH_TUI_EFFORT to the launch and leaves the app prompt',
  r.status === 0 && stubCalls().at(-1) === '<--profile><dsh-tui><--><foo>' && stubEfforts().at(-1) === 'high', r.stderr)
resetStubLog()
r = runBin(['--effort=medium'])
check('effort: --effort=<level> form works',
  r.status === 0 && stubCalls().at(-1) === '<--profile><dsh-tui>' && stubEfforts().at(-1) === 'medium', r.stderr)
resetStubLog()
r = runBin(['--effort', 'low', '--effort=xhigh'])
check('effort: the last --effort flag wins', r.status === 0 && stubEfforts().at(-1) === 'xhigh', r.stderr)
resetStubLog()
r = runBin(['--effort'], { DSH_TUI_LANG: 'en' })
check('effort: a missing level fails before launch',
  r.status === 2 && r.stderr.includes('Invalid --effort') && launchCalls().length === 0, r.stderr)
resetStubLog()
r = runBin(['--effort=  '], { DSH_TUI_LANG: 'zh' })
check('effort: a blank level fails in Chinese before launch',
  r.status === 2 && r.stderr.includes('非法的 --effort') && launchCalls().length === 0, r.stderr)
r = runBin(['help'], { DSH_TUI_LANG: 'en' })
check('effort: help lists --effort <level>', r.status === 0 && r.stdout.includes('--effort <level>'))

// --- 2.5 profile 非零退出：保留退出码与可直接复现的命令（须在版本对齐时测，
// 错位提示/拒绝会干扰退出码与 stderr 断言）-------------------------------------
resetStubLog()
r = runBin([], { DSH_STUB_EXIT: '42', DSH_TUI_LANG: 'en' })
check('nonzero exit: launcher preserves the child status', r.status === 42)
check('nonzero exit: stderr names the status', r.stderr.includes('profile exited with code 42'))
check('nonzero exit: stderr gives the direct command', r.stderr.includes('dsh --profile dsh-tui'))
r = runBin([], { DSH_STUB_EXIT: '42', DSH_TUI_LANG: 'zh' })
check('nonzero exit: Chinese message names the status', r.stderr.includes('退出码 42'))

// --- 2.6 进程名（issue #1831）：Linux 的 ps/top/桌面进程监视器显示主线程名，
// Node 启动时叫 "MainThread"，启动器这两层进程同样认不出来。写的是
// /proc/self/comm 而不是 process.title——后者会把 cmdline 也改成 dsh-tui，
// 而工具与回归（verify-installed-startup 的 host-entry.js 断言）靠 cmdline
// 认进程。
if (process.platform === 'linux') {
  // 只读 /proc 是产品允许的部署（写失败静默保留原名，见 src/utils/processName.ts）：
  // 先用启动器同样的写探测一次，不能写时显式 SKIP，而不是把契约允许的回退判失败。
  let canRename = true
  try {
    writeFileSync('/proc/self/comm', 'dsh-tui')
  } catch {
    canRename = false
  }
  if (canRename) {
    setProfileVersion(ownVersion)
    resetStubLog()
    r = runBin([])
    const comms = stubProc('comm')
    const cmdlines = stubProc('cmdline')
    check('process name: every launcher invocation shows up as dsh-tui', r.status === 0 && comms.length > 0 && comms.every(name => name === 'dsh-tui'), comms)
    check('process name: argv is left alone, cmdline still names the launcher', cmdlines.length > 0 && cmdlines.every(line => line.includes('dsh-tui.js')), cmdlines)
  } else {
    console.log('SKIP process name: /proc/self/comm is not writable here (read-only /proc)')
  }
}

// --- 3. 前向错位（profile 更新）：必须指向「更新全局 Launcher」------------
// 0.8.3 起修复方向按版本方向区分：profile 比 Launcher 新时再让用户跑
// /update 会得到 "Already up to date" 循环——必须给精确的全局升级命令。
const [ownMajor, ownMinor] = ownVersion.split('-')[0].split('.').map(Number)
const newerProfile = `${ownMajor}.${ownMinor + 1}.0`
setProfileVersion(newerProfile)
resetStubLog()
r = runBin([])
check('forward skew: hint names both versions', r.stderr.includes(`v${newerProfile}`) && r.stderr.includes(`v${ownVersion}`))
check(
  'forward skew: tells user to align the global launcher',
  r.stderr.includes(`npm install -g --legacy-peer-deps ${PACKAGE}@${newerProfile}`),
)
check(
  'forward skew: never tells user to update the profile again',
  !r.stderr.includes('/update') && !r.stderr.includes(`plugin --profile ${PROFILE}`),
)
check('forward skew: still launches', stubCalls().at(-1) === '<--profile><dsh-tui>' && r.status === 0)

// --- 3.5 反向错位（profile 更旧，issue #183）：拒绝启动并给出对齐命令 --------
// dsh CLI 的 bundle patch 取自启动器拷贝、插件模块取自 profile 拷贝；启动器
// 次版本更新时 patch 可能引用旧包没有的子路径导出，启动必然 opaque 崩溃——
// 启动器必须先于 dsh 拦截。
setProfileVersion('0.0.0')
resetStubLog()
r = runBin([])
check('reverse skew: refuses to launch', r.status === 1 && !stubCalls().some(c => c.includes('<--profile>')))
check('reverse skew: names both versions', r.stderr.includes('v0.0.0') && r.stderr.includes(`v${ownVersion}`))
check('reverse skew: prints the align command', r.stderr.includes(`add @deepseek-harness-tui/dsh-tui@${ownVersion}`))
r = runBin([], { DSH_TUI_LANG: 'en' })
check('reverse skew: English message', r.stderr.includes('cannot start'))

// --- 3.6 同 minor 反向 patch-skew（0.8.2 Launcher / 0.8.1 Profile）---------
// 非致命：允许启动，但应把 profile 对齐到启动器。构造"同 core、较旧"的
// semver：稳定发布 x.y.z 用 x.y.z-0（prerelease 一定更旧且 major/minor
// 相同）；ownVersion 自身是 prerelease（x.y.z-beta.1）时把末段数字减一
// （beta.1 → beta.0）。末段已是 0 时不存在更旧的同 core prerelease，
// 该组断言退化为恒真（skip）。
const olderSameMinorProfile = ownVersion.includes('-')
  ? ownVersion.replace(/\.(\d+)$/, (_, n) => (Number(n) > 0 ? `.${Number(n) - 1}` : `.${n}`))
  : `${ownVersion}-0`
const patchSkewOlderExists = olderSameMinorProfile !== ownVersion
setProfileVersion(olderSameMinorProfile)
resetStubLog()
r = runBin([])
check(
  'patch skew: older profile still launches',
  stubCalls().at(-1) === '<--profile><dsh-tui>' && r.status === 0,
)
check(
  'patch skew: tells user to align the profile to the launcher',
  !patchSkewOlderExists || r.stderr.includes(`dsh plugin --profile ${PROFILE} add ${PACKAGE}@${ownVersion}`),
)
check(
  'patch skew: does not tell user to update the global launcher',
  !patchSkewOlderExists || !r.stderr.includes('npm install -g'),
)

// --- 3.7 Launcher→runtime 契约：子进程必须收到 DSH_TUI_LAUNCHER_VERSION ---
// 让 /update 能诊断「全局 Launcher 是否落后于刚装的 profile」。先做源码
// 静态断言，更强的 e2e（stub 记录子进程 env）后续再补。
const launcherSource = readFileSync(bin, 'utf8')
check(
  'launcher env: child receives DSH_TUI_LAUNCHER_VERSION',
  launcherSource.includes('process.env.DSH_TUI_LAUNCHER_VERSION = ownVersion'),
)

// --- 4. 委托角色（0.8.7 双态启动器）：全局副本 → profile 内副本 -------------
// 真实 bin + 假 DSH_HOME：repo 目录与假 profile 不是同一物理目录 → 走瘦壳
// 角色。把真实 bin 预放进假 profile（模拟一次完成的安装），验证：
//   - 委托后由 profile 内副本执行完整逻辑（argv 原样两跳转发）
//   - 判定文件缺失（残骸 profile）时瘦壳先自举再委托
//   - profile 有判定文件但没有 bin 时 fail loud 给重装指引
const placeProfileBin = () => {
  const dir = join(home, PKG_DIR, 'bin')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'dsh-tui.js'), readFileSync(bin, 'utf8'))
}

setProfileVersion(ownVersion)
placeProfileBin()
resetStubLog()
r = runBin(['foo', 'a b'], {}, { delegating: true })
check('shim: delegates argv through to the profile copy', stubCalls().at(-1) === '<--profile><dsh-tui><--><foo><a b>')
check('shim: hands its own bin path to the profile copy', stubLauncherPaths().at(-1) === bin)
check('shim: silent + exit 0 when aligned', r.status === 0 && r.stderr.trim() === '')

// 反向错位（profile 更旧，issue #183）必须在「瘦壳委托」路径上拦住：上面 3.5
// 走的是 DSH_TUI_NO_DELEGATE=1 的完整逻辑路径，而真实用户命中的是这条委托
// 路径（完整的 profile bin 已预放，委托本身可行）。不拦的话 dsh 会拿启动器
// 拷贝的 bundle patch 配 profile 旧包，patch 引用旧包没有的子路径导出（例如
// ./oauth）时以 ERR_PACKAGE_PATH_NOT_EXPORTED 崩溃。
setProfileVersion('0.0.0')
placeProfileBin()
resetStubLog()
r = runBin([], {}, { delegating: true })
check(
  'shim reverse skew: refuses to delegate',
  r.status === 1 && !stubCalls().some(c => c.includes('<--profile>')),
)
check('shim reverse skew: names both versions', r.stderr.includes('v0.0.0') && r.stderr.includes(`v${ownVersion}`))
check('shim reverse skew: prints the align command', r.stderr.includes(`add @deepseek-harness-tui/dsh-tui@${ownVersion}`))

setProfileVersion(undefined)
placeProfileBin() // add stub 只创建 package.json——bin 是预放好的“已安装”产物
resetStubLog()
r = runBin([], {}, { delegating: true })
check(
  'shim: bootstraps a broken profile before delegating',
  stubCalls().some(c => c.includes('<plugin>') && c.includes('<add>'))
    && stubCalls().at(-1) === '<--profile><dsh-tui>'
    && r.status === 0,
)

// 判定文件在、bin 缺失：委托目标不可读——给出全局重装指引而非 opaque 崩溃。
setProfileVersion(ownVersion)
rmSync(join(home, PKG_DIR, 'bin'), { recursive: true, force: true })
resetStubLog()
r = runBin([], { DSH_TUI_LANG: 'en' }, { delegating: true })
check('shim: no bin fails loud with the reinstall hint', r.status === 1 && r.stderr.includes(`Reinstall the global launcher`))
check('shim: reinstall hint names the npm command', r.stderr.includes(`npm install -g --legacy-peer-deps ${PACKAGE}`))

// --- 4.5 #2218: same-version launcher bundle-patch drift ---------------------
// An older npm `/update` copied only bin/dsh-tui.js + package.json, leaving an
// old cordis.patch.yml behind. On startup:
//   - when DSH_TUI_UPDATE_LAUNCHER=0 (or non-npm layout), warn without mutating;
//   - on a proven npm global install, self-heal cordis.patch.yml from the
//     updated profile before spawning `dsh --profile dsh-tui`.
{
  const patchHome = join(tmp, 'patch-sync-home')
  const patchProfilePkg = join(patchHome, PKG_DIR)
  const npmPrefix = join(tmp, 'patch-sync-npm-prefix')
  const npmLauncherPkg = join(npmPrefix, ...(isWin ? [] : ['lib']), 'node_modules', ...PACKAGE.split('/'))
  mkdirSync(join(patchProfilePkg, 'bin'), { recursive: true })
  mkdirSync(join(npmLauncherPkg, 'bin'), { recursive: true })
  const currentPatch = readFileSync(join(root, 'cordis.patch.yml'))
  const stalePatch = Buffer.from('- name: "@deepseek-ai/dsh-agent-loop"\n  config:\n    agents: []\n')
  const age = file => {
    const old = new Date('2020-01-01T00:00:00Z')
    utimesSync(file, old, old)
  }
  const manifest = JSON.stringify({
    name: PACKAGE,
    version: ownVersion,
    type: 'module',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  writeFileSync(join(patchProfilePkg, 'package.json'), manifest)
  writeFileSync(join(patchProfilePkg, 'bin', 'dsh-tui.js'), readFileSync(bin))
  writeFileSync(join(patchProfilePkg, 'cordis.patch.yml'), currentPatch)
  cpSync(join(root, 'lib', 'types'), join(patchProfilePkg, 'lib', 'types'), { recursive: true, dereference: true })
  // Allow profile update.js to resolve semver from the repo node_modules.
  symlinkSync(join(root, 'node_modules'), join(patchProfilePkg, 'node_modules'), isWin ? 'junction' : 'dir')

  writeFileSync(join(npmLauncherPkg, 'package.json'), manifest)
  const npmLauncherBin = join(npmLauncherPkg, 'bin', 'dsh-tui.js')
  writeFileSync(npmLauncherBin, readFileSync(bin))
  chmodSync(npmLauncherBin, 0o755)
  if (isWin) {
    writeFileSync(join(npmPrefix, 'dsh-tui.cmd'), `@echo off\r\n"%~dp0\\node_modules\\${PACKAGE}\\bin\\dsh-tui.js" %*\r\n`)
  } else {
    mkdirSync(join(npmPrefix, 'bin'), { recursive: true })
    symlinkSync(npmLauncherBin, join(npmPrefix, 'bin', 'dsh-tui'))
  }
  const runCopiedLauncher = (extraEnv = {}) =>
    spawnSync(process.execPath, [isWin ? npmLauncherBin : join(npmPrefix, 'bin', 'dsh-tui')], {
      encoding: 'utf8',
      env: {
        PATH: stubPath,
        HOME: tmp,
        USERPROFILE: tmp,
        DSH_HOME: patchHome,
        DSH_STUB_LOG: stubLog,
        NODE_OPTIONS: '--no-deprecation',
        DSH_TUI_HOST_ENTRY: '0',
        ...extraEnv,
      },
    })

  // 1. Aligned bundle patch stays silent.
  writeFileSync(join(npmLauncherPkg, 'cordis.patch.yml'), currentPatch)
  resetStubLog()
  const alignedPatch = runCopiedLauncher()
  check('patch sync (#2218): silent when launcher and profile cordis.patch.yml match',
    alignedPatch.status === 0 && alignedPatch.stderr.trim() === '')

  // 2. Drift with DSH_TUI_UPDATE_LAUNCHER=0 warns and does not mutate.
  writeFileSync(join(npmLauncherPkg, 'cordis.patch.yml'), stalePatch)
  age(join(npmLauncherPkg, 'cordis.patch.yml'))
  resetStubLog()
  const warnedOnly = runCopiedLauncher({ DSH_TUI_UPDATE_LAUNCHER: '0' })
  check('patch sync (#2218): warns and leaves file untouched when DSH_TUI_UPDATE_LAUNCHER=0',
    warnedOnly.status === 0
      && warnedOnly.stderr.includes('cordis.patch.yml')
      && warnedOnly.stderr.includes('dsh-tui update')
      && warnedOnly.stderr.includes(`npm install -g --legacy-peer-deps ${PACKAGE}@${ownVersion}`)
      && readFileSync(join(npmLauncherPkg, 'cordis.patch.yml')).equals(stalePatch))

  // 3. Drift on a proven npm global install self-heals cordis.patch.yml before spawning dsh.
  resetStubLog()
  const selfHealed = runCopiedLauncher()
  check('patch sync (#2218): proven npm global launcher self-heals stale cordis.patch.yml on startup',
    selfHealed.status === 0
      && selfHealed.stderr.trim() === ''
      && readFileSync(join(npmLauncherPkg, 'cordis.patch.yml')).equals(currentPatch))

  // 4. A newer launcher copy is not overwritten by a stale profile patch;
  // the reverse of #2218 is reported as a profile-side problem instead.
  writeFileSync(join(npmLauncherPkg, 'cordis.patch.yml'), currentPatch)
  writeFileSync(join(patchProfilePkg, 'cordis.patch.yml'), stalePatch)
  age(join(patchProfilePkg, 'cordis.patch.yml'))
  resetStubLog()
  const reverseDrift = runCopiedLauncher()
  check('patch sync (#2218): newer launcher is not overwritten by a stale profile patch',
    reverseDrift.status === 0
      && reverseDrift.stderr.includes('older than the launcher copy')
      && reverseDrift.stderr.includes(`dsh plugin --profile ${PROFILE} add ${PACKAGE}@${ownVersion}`)
      && readFileSync(join(npmLauncherPkg, 'cordis.patch.yml')).equals(currentPatch))
  writeFileSync(join(patchProfilePkg, 'cordis.patch.yml'), currentPatch)
}


// --- 5. 消息双语：显式语言 → 已存选择 → locale → 中文缺省 ------------------
const envNoDsh = { PATH: noDshPath }
r = runBin([], { ...envNoDsh, DSH_TUI_LANG: 'en' })
check('i18n: DSH_TUI_LANG=en prints English', r.stderr.includes('dsh CLI not found'))
r = runBin([], { ...envNoDsh, DSH_TUI_LANG: 'zh' })
check('i18n: DSH_TUI_LANG=zh prints Chinese', r.stderr.includes('未检测到 dsh CLI'))
r = runBin([], envNoDsh)
check('i18n: default (unset) prints Chinese', r.stderr.includes('未检测到 dsh CLI'))

// The launcher has no profile config yet: match the runtime's env -> saved
// /lang -> stated OS locale -> zh order, without importing compiled modules.
const savedLangFile = join(tmp, '.dsh-tui', 'lang.json')
mkdirSync(dirname(savedLangFile), { recursive: true })
const localeHelp = env => runBin(['--help'], { DSH_TUI_LANG: undefined, ...env })
for (const locale of ['en_US.UTF-8', 'de_DE.UTF-8', 'C.UTF-8']) {
  r = localeHelp({ LANG: locale })
  check(`i18n: locale ${locale} gives English help`, r.status === 0 && r.stdout.startsWith('Usage:'))
}
r = localeHelp({ LC_ALL: '', LC_MESSAGES: 'zh_CN.UTF-8', LANG: 'en_US.UTF-8' })
check('i18n: empty LC_ALL falls through to LC_MESSAGES', r.stdout.startsWith('用法：'))
r = localeHelp({ LC_ALL: 'en_US.UTF-8', LC_MESSAGES: 'zh_CN.UTF-8' })
check('i18n: LC_ALL precedes LC_MESSAGES', r.stdout.startsWith('Usage:'))
r = localeHelp({ LANG: '.UTF-8' })
check('i18n: an empty locale stem keeps the runtime Chinese fallback', r.stdout.startsWith('用法：'))
writeFileSync(savedLangFile, JSON.stringify({ lang: 'en' }))
r = localeHelp({ LANG: 'zh_CN.UTF-8' })
check('i18n: persisted English precedes OS locale', r.stdout.startsWith('Usage:'))
r = localeHelp({ DSH_TUI_LANG: 'zh', LANG: 'en_US.UTF-8' })
check('i18n: explicit Chinese precedes persisted English', r.stdout.startsWith('用法：'))
r = runBin([], { ...envNoDsh, LANG: 'zh_CN.UTF-8' })
check('i18n: persisted English applies to missing-dsh guidance too', r.status === 1 && r.stderr.includes('dsh CLI not found'))
writeFileSync(savedLangFile, JSON.stringify({ lang: 'zh' }))
r = localeHelp({ LANG: 'en_US.UTF-8' })
check('i18n: persisted Chinese precedes OS locale', r.stdout.startsWith('用法：'))
r = localeHelp({ DSH_TUI_LANG: 'en', LANG: 'zh_CN.UTF-8' })
check('i18n: explicit English precedes persisted Chinese', r.stdout.startsWith('Usage:'))
for (const badPref of ['{bad json', 'null', '[]', '{"lang":"xx"}']) {
  writeFileSync(savedLangFile, badPref)
  r = localeHelp({ DSH_TUI_LANG: 'xx', LANG: 'en_US.UTF-8' })
  check(`i18n: invalid preference ${badPref} falls through to locale`, r.status === 0 && r.stdout.startsWith('Usage:'))
}
rmSync(savedLangFile)

// --- 5.1 默认路由：入口回退到 dsh --profile，缺 dsh 时仍须给出安装指引。
// 默认 env 把 DSH_TUI_HOST_ENTRY 钉在 '0'，这里显式取默认值。
const entryNoDsh = { ...envNoDsh, DSH_TUI_HOST_ENTRY: undefined }
r = runBin([], { ...entryNoDsh, DSH_TUI_LANG: 'en' })
check('entry route: a missing dsh prints the install guidance, with no delegation or profile/safe-mode hints',
  r.status === 1 && r.stderr.includes('dsh CLI not found')
  && !/cannot start dsh|cannot host this launch|dsh profile exited|dsh-tui safe/u.test(r.stderr), r.stderr)

// --- 7. 内核分流 ----------------------------------------------------------------
// 没有 TTY，入口里的运行时以「需要交互终端」失败——正好证明走的是入口。
setProfileVersion(ownVersion)
const entryRan = result => /interactive terminal/u.test(`${result.stderr}${result.stdout}`)
const kernelPrefs = join(tmp, '.dsh-tui', 'kernel.json')
const profilePatch = join(home, 'profiles', 'dsh-tui', 'cordis.patch.yml')
resetStubLog()
r = runEntry(['--backend', 'claude'])
check('host entry: --backend claude starts the entry, not dsh --profile', launchCalls().length === 0 && entryRan(r))
resetStubLog()
r = runEntry(['--backend', 'claude'], { DSH_TUI_HOST_ENTRY: '0' })
check('host entry: DSH_TUI_HOST_ENTRY=0 keeps dsh --profile', launchCalls().length === 1 && !entryRan(r))
resetStubLog()
r = runEntry(['--backend', 'claude', '--dump-config'])
check('host entry: a dsh switch always goes to dsh', launchCalls().at(-1)?.includes('<--dump-config>') === true && !entryRan(r))
mkdirSync(dirname(kernelPrefs), { recursive: true })
writeFileSync(kernelPrefs, JSON.stringify({ backend: 'claude' }))
resetStubLog()
r = runEntry([])
check('host entry: the remembered kernel (kernel.json) routes too', launchCalls().length === 0 && entryRan(r))
resetStubLog()
r = runEntry([], { DSH_TUI_BACKEND_HANDOFF: 'dsh' })
check('host entry: a kernel-switch handoff to dsh beats the memory', launchCalls().length === 1 && !entryRan(r))
rmSync(kernelPrefs, { force: true })
mkdirSync(dirname(profilePatch), { recursive: true })
writeFileSync(profilePatch, '- id: dsh-tui\n  config:\n    backend: dsh\n')
resetStubLog()
r = runEntry(['--backend', 'claude', 'foo'])
check('host entry: a Config row pinning dsh is handed on to dsh with the app args', launchCalls().at(-1) === '<--profile><dsh-tui><--><foo>' && !entryRan(r))
rmSync(profilePatch, { force: true })
// The stub dsh is no host the entry can load, so the default DSH route falls
// back (the app-args shape and the stderr reason: verify-host-contract §4).
const hostFallback = result => /cannot host this launch/u.test(result.stderr)
resetStubLog()
r = runEntry([])
check('host entry: DSH goes to the entry by default; an unusable dsh falls back to dsh --profile (no -- without app args)',
  launchCalls().at(-1) === '<--profile><dsh-tui>' && hostFallback(r) && !entryRan(r), r.stderr)
resetStubLog()
r = runEntry([], { DSH_TUI_HOST_ENTRY: '0' })
check('host entry: DSH_TUI_HOST_ENTRY=0 keeps DSH on dsh --profile too', launchCalls().length === 1 && !hostFallback(r))

// An update may still have pending I/O when it returns its exit code (#1115).
const updateLib = join(home, PKG_DIR, 'lib', 'types')
const updateBin = join(home, PKG_DIR, 'bin')
mkdirSync(updateLib, { recursive: true })
mkdirSync(updateBin, { recursive: true })
writeFileSync(join(updateBin, 'dsh-tui.js'), "console.error('unexpected update delegation'); process.exitCode = 86\n")
writeFileSync(join(updateLib, 'update.js'), `
exports.cliUpdate = async () => {
  process.once('beforeExit', () => console.log('update drained'))
  setImmediate(() => console.log('update callback ran'))
  if (process.env.DSH_STUB_KEEP_OPEN) setInterval(() => {}, 60_000)
  return Number(process.env.DSH_STUB_UPDATE_EXIT)
}
`)
for (const [code, keepOpen] of [[0, false], [1, false], [42, true]]) {
  resetStubLog()
  const result = runBin(['update'], {
    DSH_STUB_UPDATE_EXIT: String(code), DSH_STUB_KEEP_OPEN: keepOpen ? '1' : '',
  }, { delegating: true, timeout: 12_000, killSignal: 'SIGKILL' })
  const marker = keepOpen ? 'update callback ran' : 'update drained'
  check(`update: preserves exit code ${code} after ${keepOpen ? 'a lingering handle' : 'draining'}`,
    !result.error && result.status === code && result.stdout.includes(marker))
  check(`update: exit code ${code} does not delegate or start a session`,
    !result.stderr.includes('unexpected update delegation') && launchCalls().length === 0)
}

// --- 6. shellQuote 单元（win32 shell:true 路径的转义规则）---------------------
check('shellQuote: plain tokens pass through', shellQuote(['plugin', '--profile', 'dsh-tui']).join(' ') === 'plugin --profile dsh-tui')
check('shellQuote: spaces get quoted', shellQuote(['a b']).join(' ') === '"a b"')
check('shellQuote: embedded quotes are doubled', shellQuote(['a"b c']).join(' ') === '"a""b c"')

rmSync(tmp, { recursive: true, force: true })
if (failures > 0) {
  console.error(`${failures} check(s) failed`)
  process.exit(1)
}
console.log('all checks passed')
