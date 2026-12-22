#!/usr/bin/env node
/**
 * verify-cli-subcommands.mjs — bin/dsh-tui.js 子命令回归。
 *
 * 覆盖：
 *   - `help` / `--help` / `-h`：零环境应答——PATH 上没有 dsh/pnpm、
 *     DSH_HOME 指向空目录时也退出 0 并打印用法，绝不触发自举或委托
 *     （求助命令自己先跑一轮安装是反目标）；
 *   - `version` / `--version` / `-v`：打印本副本版本与角色；profile
 *     未安装时打印双语缺失标记，已安装时打印 profile 版本；
 *   - 双语：DSH_TUI_LANG=en 输出英文，缺省中文（与 bin 的 MSG 契约一致）；
 *   - 只认第一个参数：`dsh-tui <path> --help` 不截获（透传语义不变，
 *     由 verify-launcher.mjs 覆盖透传本身）。
 *
 * 运行：node scripts/verify-cli-subcommands.mjs（不依赖 lib/ 构建产物）
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const bin = join(root, 'bin', 'dsh-tui.js')
const ownVersion = JSON.parse(
  (await import('node:fs')).readFileSync(join(root, 'package.json'), 'utf8'),
).version

let failures = 0
function check(name, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${extra ? `  (${extra})` : ''}`)
  if (!ok) failures++
}

// 沙箱 stub 用 POSIX sh 脚本；Windows CI 只跑 compile + 入口 smoke import
// （ci.yml platform-smoke），本脚本不在其中——本地 Windows 直跑时明确跳
// 过，而不是伪装成红。
if (process.platform === 'win32') {
  console.log('SKIP: POSIX-only sandbox (Windows CI runs compile/import smoke only)')
  process.exit(0)
}

const tmp = mkdtempSync(join(tmpdir(), 'verify-cli-sub-'))
const emptyHome = join(tmp, 'dsh-home')
mkdirSync(emptyHome, { recursive: true })
const fakeUserHome = join(tmp, 'user-home')
mkdirSync(fakeUserHome, { recursive: true })

// PATH 指向一个空目录：dsh/pnpm 一定不可见（node 由 process.execPath 绝对
// 路径调用，不查 PATH——nvm 布局下 node 与全局 dsh 同目录，留 node 目录
// 会把真 dsh 漏进沙箱）。任何触发自举/预检的路径都会因找不到 dsh 失败
// 退出——反证子命令没走到那一步。HOME/USERPROFILE 一并指进沙箱，homedir()
// 不落真实账户目录。
const noBin = join(tmp, 'no-bin')
mkdirSync(noBin, { recursive: true })
const run = (args, env = {}) =>
  spawnSync(process.execPath, [bin, ...args], {
    encoding: 'utf8',
    env: {
      PATH: noBin,
      DSH_HOME: emptyHome,
      HOME: fakeUserHome,
      USERPROFILE: fakeUserHome,
      DSH_TUI_LANG: 'zh',
      ...env,
    },
  })

// --- help ---------------------------------------------------------------------
for (const alias of ['help', '--help', '-h']) {
  const r = run([alias])
  check(`${alias} 退出 0 且打印用法（无 dsh、空 profile）`, r.status === 0 && r.stdout.includes('用法'), `status=${r.status}`)
}
{
  const r = run(['--help'], { DSH_TUI_LANG: 'en' })
  check('--help 英文输出（DSH_TUI_LANG=en）', r.status === 0 && r.stdout.includes('Usage'))
}

// --- version ------------------------------------------------------------------
for (const alias of ['version', '--version', '-v']) {
  const r = run([alias])
  check(`${alias} 打印本副本版本`, r.status === 0 && r.stdout.includes(ownVersion), `status=${r.status}`)
}
{
  const r = run(['version'])
  check('profile 未安装时打印中文缺失标记', r.stdout.includes('（未安装）'))
}
{
  const r = run(['version'], { DSH_TUI_LANG: 'en' })
  check('profile 未安装时打印英文缺失标记', r.stdout.includes('(not installed)'))
}
{
  // 伪造已安装 profile：version 应打印 profile 版本而不是缺失标记。
  const pkgDir = join(emptyHome, 'profiles', 'dsh-tui', 'node_modules', '@deepseek-harness-tui', 'dsh-tui')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), '{"version":"1.2.3-stub"}')
  const r = run(['version'])
  check('profile 已安装时打印 profile 版本', r.status === 0 && r.stdout.includes('1.2.3-stub'))
}

// --- update（顶层分发：不委托、import profile 的 lib）----------------------------
{
  // update 在顶层处理：即使是全局瘦壳，也直接 import **profile 的**编译
  // 产物执行——委托给旧 profile bin 会让不认识 update 的旧副本把它当参数
  // 透传（恰好是最需要升级的用户到不了新入口）。用仓库 bin（瘦壳角色）
  // 驱动，profile 里只放 stub lib，断言：控制权交给 cliUpdate、退出码
  // 透传、且没有发生委托（stub bin 不存在，委托会 delegateFailed）。
  const updateHome = join(tmp, 'update-home')
  const pkgDir = join(updateHome, 'profiles', 'dsh-tui', 'node_modules', '@deepseek-harness-tui', 'dsh-tui')
  mkdirSync(join(pkgDir, 'lib', 'types'), { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), '{"name":"@deepseek-harness-tui/dsh-tui","version":"9.9.9","type":"module"}')
  writeFileSync(
    join(pkgDir, 'lib', 'types', 'update.js'),
    'export async function cliUpdate(profile) { console.log(`stub-cli-update profile=${profile}`); return 42 }\n',
  )
  const stubDir = join(tmp, 'stub-bin')
  mkdirSync(stubDir, { recursive: true })
  writeFileSync(join(stubDir, 'dsh'), '#!/bin/sh\nexit 0\n')
  ;(await import('node:fs')).chmodSync(join(stubDir, 'dsh'), 0o755)
  const r = run(['update'], { PATH: stubDir, DSH_HOME: updateHome })
  check(
    'update 顶层交给 profile lib 的 cliUpdate 并透传退出码（不经委托）',
    r.status === 42 && r.stdout.includes('stub-cli-update profile=dsh-tui'),
    `status=${r.status}`,
  )
  // 旧版编译产物：update.js 存在但没有 cliUpdate 导出（半更新残留）——
  // 必须走同一条双语指引退出 1，而不是解构 undefined 的裸 TypeError。
  writeFileSync(join(pkgDir, 'lib', 'types', 'update.js'), 'export const somethingElse = 1\n')
  const r2 = run(['update'], { PATH: stubDir, DSH_HOME: updateHome })
  check(
    '旧版 lib 无 cliUpdate 导出时给手工升级指引并退出 1',
    r2.status === 1 && r2.stderr.includes('dsh plugin --profile dsh-tui add'),
    `status=${r2.status}`,
  )
  // lib 整体缺失（未构建源码/损坏安装）：同一条指引。
  rmSync(join(pkgDir, 'lib'), { recursive: true, force: true })
  const r3 = run(['update'], { PATH: stubDir, DSH_HOME: updateHome })
  check(
    'lib 缺失时 update 给手工升级指引并退出 1',
    r3.status === 1 && r3.stderr.includes('dsh plugin --profile dsh-tui add'),
    `status=${r3.status}`,
  )
  // 无 dsh：update 需要 dsh（README 如实声明），止于预检。
  const r4 = run(['update'], { DSH_HOME: updateHome })
  check('无 dsh 时 update 止于预检并给安装指引', r4.status === 1 && r4.stderr.includes('@deepseek-ai/dsh'), `status=${r4.status}`)
  // DSH_TUI_NO_DELEGATE 不改变路径：分发在角色分支之前，import 的仍是
  // profile 的 lib（不是本副本的——两者版本可能不同，读错包会误判）。
  mkdirSync(join(pkgDir, 'lib', 'types'), { recursive: true })
  writeFileSync(
    join(pkgDir, 'lib', 'types', 'update.js'),
    'export async function cliUpdate(profile) { console.log(`stub-cli-update profile=${profile}`); return 42 }\n',
  )
  const r5 = run(['update'], { PATH: stubDir, DSH_HOME: updateHome, DSH_TUI_NO_DELEGATE: '1' })
  check('DSH_TUI_NO_DELEGATE 下 update 仍 import profile lib', r5.status === 42 && r5.stdout.includes('stub-cli-update'), `status=${r5.status}`)
}
{
  // 空 profile → 先走既有自举、再 import 自举出的 profile lib。stub dsh 的
  // plugin 分支模拟真实安装：创建判定文件与带 cliUpdate 的 lib。
  const bootHome = join(tmp, 'boot-home')
  mkdirSync(bootHome, { recursive: true })
  const bootStub = join(tmp, 'boot-stub')
  mkdirSync(bootStub, { recursive: true })
  writeFileSync(
    join(bootStub, 'dsh'),
    '#!/bin/sh\n' +
      // 沙箱 PATH 只含 stub 目录——coreutils（mkdir/printf 的外部实现）要
      // 显式借系统路径，否则 stub 在自己的沙箱里连目录都建不出来。
      'PATH=/usr/bin:/bin\n' +
      'if [ "$1" = "plugin" ]; then\n' +
      '  d="$DSH_HOME/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui"\n' +
      '  mkdir -p "$d/lib/types"\n' +
      '  printf \'{"name":"@deepseek-harness-tui/dsh-tui","version":"9.9.9","type":"module"}\' > "$d/package.json"\n' +
      '  printf \'export async function cliUpdate(profile) { console.log(`boot-cli-update profile=${profile}`); return 0 }\' > "$d/lib/types/update.js"\n' +
      'fi\nexit 0\n',
  )
  writeFileSync(join(bootStub, 'pnpm'), '#!/bin/sh\nprintf "11.21.0\\n"\n')
  ;(await import('node:fs')).chmodSync(join(bootStub, 'dsh'), 0o755)
  ;(await import('node:fs')).chmodSync(join(bootStub, 'pnpm'), 0o755)
  const r = run(['update'], { PATH: bootStub, DSH_HOME: bootHome })
  check('空 profile 时 update 先自举再 import profile lib', r.status === 0 && r.stdout.includes('boot-cli-update profile=dsh-tui'), `status=${r.status}`)
}

// --- update --help / 未知参数：零副作用（issue #2201）---------------------------
{
  // help 必须在自举、dsh 预检与 cliUpdate 之前收束：无 dsh、无 profile 时也
  // 退出 0，且不创建 DSH_HOME 下的任何东西。
  for (const alias of ['--help', '-h', 'help']) {
    const home = join(tmp, `update-help-empty-${alias.replace(/^-+/, '') || 'h'}`)
    const r = run(['update', alias], { DSH_HOME: home })
    check(
      `update ${alias} 无 dsh/profile 时打印用法并退出 0`,
      r.status === 0 && r.stdout.includes('用法') && r.stdout.includes('--help') && r.stderr === '',
      `status=${r.status} stderr=${r.stderr}`,
    )
    check(`update ${alias} 不创建 DSH_HOME`, !existsSync(home))
  }
  const enHelp = run(['update', '--help'], { DSH_TUI_LANG: 'en', DSH_HOME: join(tmp, 'update-help-en') })
  check(
    'update --help 英文输出（DSH_TUI_LANG=en）',
    enHelp.status === 0
      && enHelp.stdout.includes('Usage')
      && enHelp.stdout.includes('--help')
      && !/[\u4e00-\u9fff]/.test(enHelp.stdout),
    enHelp.stdout,
  )

  // profile 已装且 cliUpdate / dsh 均可执行：help 与未知参数都不得碰它们。
  const helpHome = join(tmp, 'update-help-home')
  const helpPkg = join(helpHome, 'profiles', 'dsh-tui', 'node_modules', '@deepseek-harness-tui', 'dsh-tui')
  mkdirSync(join(helpPkg, 'lib', 'types'), { recursive: true })
  writeFileSync(join(helpPkg, 'package.json'), '{"name":"@deepseek-harness-tui/dsh-tui","version":"9.9.9","type":"module"}')
  const marker = join(tmp, 'update-help-called')
  writeFileSync(
    join(helpPkg, 'lib', 'types', 'update.js'),
    `import { writeFileSync } from 'node:fs'\nexport async function cliUpdate() { writeFileSync(${JSON.stringify(marker)}, 'called'); return 42 }\n`,
  )
  const helpStub = join(tmp, 'update-help-stub')
  mkdirSync(helpStub, { recursive: true })
  writeFileSync(join(helpStub, 'dsh'), '#!/bin/sh\necho "$@" >> "$DSH_HELP_LOG"\nexit 0\n')
  chmodSync(join(helpStub, 'dsh'), 0o755)
  const dshLog = join(tmp, 'update-help-dsh.log')
  const sideEffectEnv = { DSH_HOME: helpHome, PATH: helpStub, DSH_HELP_LOG: dshLog }
  const withProfile = run(['update', '--help'], sideEffectEnv)
  check(
    'update --help 不触发 dsh 预检与 cliUpdate',
    withProfile.status === 0 && withProfile.stdout.includes('用法') && !existsSync(marker) && !existsSync(dshLog),
    `status=${withProfile.status} stderr=${withProfile.stderr}`,
  )

  // 未知参数不再静默开始升级；help 优先于同行的未知参数。
  const helpWins = run(['update', '--bogus', '--help'], sideEffectEnv)
  check(
    'update --help 优先于未知参数',
    helpWins.status === 0 && helpWins.stdout.includes('用法') && !existsSync(marker) && !existsSync(dshLog),
    `status=${helpWins.status}`,
  )
  for (const bad of ['--bogus', '--dry-run']) {
    const home = join(tmp, `update-unknown-${bad.slice(2)}`)
    const r = run(['update', bad], { DSH_HOME: home })
    check(
      `update ${bad} 拒绝未知参数并退出 2（不自行启动升级）`,
      r.status === 2 && r.stderr.includes('不接受参数') && r.stderr.includes(bad) && r.stdout === '' && !existsSync(home),
      `status=${r.status} stderr=${r.stderr}`,
    )
  }
  const withProfileUnknown = run(['update', '--bogus'], sideEffectEnv)
  check(
    'update 未知参数不触发 dsh 预检与 cliUpdate',
    withProfileUnknown.status === 2 && !existsSync(marker) && !existsSync(dshLog),
    `status=${withProfileUnknown.status}`,
  )
  const enUnknown = run(['update', '--bogus'], { DSH_TUI_LANG: 'en', DSH_HOME: join(tmp, 'update-unknown-en') })
  check(
    'update 未知参数英文消息（DSH_TUI_LANG=en）',
    enUnknown.status === 2 && enUnknown.stderr.includes('does not accept') && !/[\u4e00-\u9fff]/.test(enUnknown.stderr),
    enUnknown.stderr,
  )

  // help 与顶层 help/version 一样始终可读：不支持的 Node 也不应挡住 update help。
  const unsupportedDir = join(tmp, 'update-help-unsupported-node')
  mkdirSync(join(unsupportedDir, 'bin'), { recursive: true })
  writeFileSync(join(unsupportedDir, 'bin', 'dsh-tui.js'), readFileSync(bin))
  writeFileSync(
    join(unsupportedDir, 'package.json'),
    JSON.stringify({
      name: '@deepseek-harness-tui/dsh-tui',
      version: '0.0.0-stub',
      engines: { node: '>=99' },
      type: 'module',
    }),
  )
  const runUnsupported = args =>
    spawnSync(process.execPath, [join(unsupportedDir, 'bin', 'dsh-tui.js'), ...args], {
      encoding: 'utf8',
      env: {
        PATH: noBin,
        DSH_HOME: join(tmp, 'update-help-unsupported-home'),
        HOME: fakeUserHome,
        USERPROFILE: fakeUserHome,
        DSH_TUI_LANG: 'zh',
      },
    })
  const unsupportedHelp = runUnsupported(['update', '--help'])
  check(
    'update --help 在不支持的 Node 上仍打印用法并退出 0',
    unsupportedHelp.status === 0 && unsupportedHelp.stdout.includes('用法') && unsupportedHelp.stderr === '',
    `status=${unsupportedHelp.status} stderr=${unsupportedHelp.stderr}`,
  )
  const unsupportedUpdate = runUnsupported(['update'])
  check(
    '不支持的 Node 上普通 update 仍报 Node 不兼容并退出 1',
    unsupportedUpdate.status === 1 && unsupportedUpdate.stderr.includes('不受支持'),
    `status=${unsupportedUpdate.status} stderr=${unsupportedUpdate.stderr}`,
  )
}

// --- doctor -------------------------------------------------------------------
{
  // 无 dsh：诊断照常打印全表，但以退出码 1 收束（dsh 缺失是唯一硬失败）。
  const r = run(['doctor'])
  check('doctor 无 dsh 时退出 1 且标注缺失', r.status === 1 && r.stdout.includes('✗ dsh'), `status=${r.status}`)
}
{
  // stub dsh/pnpm：退出 0；profile 已装（前面的用例写入了 1.2.3-stub）；
  // 密钥红线——设置了值时只报告状态，stdout 绝不含密钥本身。
  const stubDir = join(tmp, 'doctor-stub')
  mkdirSync(stubDir, { recursive: true })
  writeFileSync(join(stubDir, 'dsh'), '#!/bin/sh\necho 9.9.9-dsh-stub\nexit 0\n')
  writeFileSync(join(stubDir, 'pnpm'), '#!/bin/sh\necho 9.9.9-pnpm-stub\nexit 0\n')
  ;(await import('node:fs')).chmodSync(join(stubDir, 'dsh'), 0o755)
  ;(await import('node:fs')).chmodSync(join(stubDir, 'pnpm'), 0o755)
  const SECRET = 'sk-hunt-secret-marker'
  const r = run(['doctor'], { PATH: stubDir, DEEPSEEK_API_KEY: SECRET })
  check('doctor 有 dsh/pnpm 时退出 0 并打印版本', r.status === 0 && r.stdout.includes('9.9.9-dsh-stub') && r.stdout.includes('9.9.9-pnpm-stub'), `status=${r.status}`)
  check('doctor 将 pnpm9 标为不满足安装要求并提示升级', r.stdout.includes('✗ pnpm:') && r.stdout.includes('npm install -g pnpm'))
  check('doctor 报告 profile 版本', r.stdout.includes('1.2.3-stub'))
  check('doctor 报告密钥已设置', r.stdout.includes('已设置'))
  check('doctor 绝不输出密钥值（红线）', !r.stdout.includes(SECRET) && !r.stderr.includes(SECRET))
  const r2 = run(['doctor'], { PATH: stubDir })
  check('doctor 报告密钥未设置', r2.status === 0 && r2.stdout.includes('未设置'))
  // 版本错位提示：profile(1.2.3-stub) vs 启动器(ownVersion)——不对齐时给指引。
  check('doctor 报告启动器与 profile 版本错位', r2.stdout.includes('launcher ↔ profile') && r2.stdout.includes('✗'))
  // 空字符串密钥：发不了请求，且 TUI 内 /doctor 按 truthiness 报未配置——
  // 两个 doctor 结论必须一致。
  const r3 = run(['doctor'], { PATH: stubDir, DEEPSEEK_API_KEY: '' })
  check('doctor 空字符串密钥按未设置报告', r3.stdout.includes('未设置'))
  // 探针输出白名单：PATH 上的 wrapper 把环境变量 echo 进 --version 时，
  // 非版本形状的首行不得转印（密钥红线的探针侧）。
  const leakDir = join(tmp, 'doctor-leak-stub')
  mkdirSync(leakDir, { recursive: true })
  writeFileSync(join(leakDir, 'dsh'), '#!/bin/sh\necho "$DEEPSEEK_API_KEY"\nexit 0\n')
  ;(await import('node:fs')).chmodSync(join(leakDir, 'dsh'), 0o755)
  const r4 = run(['doctor'], { PATH: leakDir, DEEPSEEK_API_KEY: SECRET })
  check(
    'doctor 探针输出非版本形状时不转印（wrapper 泄密场景）',
    !r4.stdout.includes(SECRET) && !r4.stderr.includes(SECRET) && r4.stdout.includes('(version unreadable)'),
  )

  // #2218: same-version launcher/profile drift (stale cordis.patch.yml, stale
  // bin/dsh-tui.js, or missing profile cordis.patch.yml) must not falsely
  // report `✓ launcher ↔ profile: aligned`.
  const syncHome = join(tmp, 'doctor-sync-home')
  const syncProfilePkg = join(syncHome, 'profiles', 'dsh-tui', 'node_modules', '@deepseek-harness-tui', 'dsh-tui')
  const syncLauncherPkg = join(tmp, 'doctor-sync-launcher', 'lib', 'node_modules', '@deepseek-harness-tui', 'dsh-tui')
  mkdirSync(join(syncProfilePkg, 'bin'), { recursive: true })
  mkdirSync(join(syncLauncherPkg, 'bin'), { recursive: true })
  const ownPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const syncManifest = JSON.stringify({
    name: '@deepseek-harness-tui/dsh-tui',
    version: ownVersion,
    type: 'module',
    engines: ownPkg.engines,
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  })
  const launcherBinCopy = join(syncLauncherPkg, 'bin', 'dsh-tui.js')
  const currentBinBytes = readFileSync(bin)
  const currentPatchBytes = readFileSync(join(root, 'cordis.patch.yml'))
  const stalePatchBytes = Buffer.from('- name: "@deepseek-ai/dsh-agent-loop"\n  config:\n    agents: []\n')
  const age = file => {
    const old = new Date('2020-01-01T00:00:00Z')
    utimesSync(file, old, old)
  }
  writeFileSync(join(syncLauncherPkg, 'package.json'), syncManifest)
  writeFileSync(launcherBinCopy, currentBinBytes)
  writeFileSync(join(syncLauncherPkg, 'cordis.patch.yml'), currentPatchBytes)
  writeFileSync(join(syncProfilePkg, 'package.json'), syncManifest)
  writeFileSync(join(syncProfilePkg, 'bin', 'dsh-tui.js'), currentBinBytes)
  writeFileSync(join(syncProfilePkg, 'cordis.patch.yml'), currentPatchBytes)
  const runDoctorCopy = (extraEnv = {}) =>
    spawnSync(process.execPath, [launcherBinCopy, 'doctor'], {
      encoding: 'utf8',
      env: {
        PATH: stubDir,
        DSH_HOME: syncHome,
        HOME: fakeUserHome,
        USERPROFILE: fakeUserHome,
        DSH_TUI_LANG: 'zh',
        ...extraEnv,
      },
    })

  const syncedZh = runDoctorCopy()
  const syncedEn = runDoctorCopy({ DSH_TUI_LANG: 'en' })
  check('doctor (#2218): 同版本且 patch/bin 均一致时报告已对齐 (zh)', syncedZh.status === 0 && syncedZh.stdout.includes('✓ launcher ↔ profile: 已对齐'), syncedZh.stdout)
  check('doctor (#2218): 同版本且 patch/bin 均一致时报告 aligned (en)', syncedEn.status === 0 && syncedEn.stdout.includes('✓ launcher ↔ profile: aligned') && !/[\u4e00-\u9fff]/.test(syncedEn.stdout), syncedEn.stdout)

  writeFileSync(join(syncLauncherPkg, 'cordis.patch.yml'), stalePatchBytes)
  age(join(syncLauncherPkg, 'cordis.patch.yml'))
  const stalePatchZh = runDoctorCopy()
  const stalePatchEn = runDoctorCopy({ DSH_TUI_LANG: 'en' })
  check(
    'doctor (#2218): 同版本但启动器 cordis.patch.yml 滞后时标 ✗ 并给修复指引 (zh)',
    stalePatchZh.status === 0
      && stalePatchZh.stdout.includes('✗ launcher ↔ profile:')
      && stalePatchZh.stdout.includes('cordis.patch.yml')
      && stalePatchZh.stdout.includes('dsh-tui update')
      && stalePatchZh.stdout.includes(`npm install -g --legacy-peer-deps @deepseek-harness-tui/dsh-tui@${ownVersion}`),
    stalePatchZh.stdout,
  )
  check(
    'doctor (#2218): 同版本但启动器 cordis.patch.yml 滞后时标 ✗ 且英文无 CJK (en)',
    stalePatchEn.status === 0
      && stalePatchEn.stdout.includes('✗ launcher ↔ profile:')
      && stalePatchEn.stdout.includes('cordis.patch.yml')
      && stalePatchEn.stdout.includes('dsh-tui update')
      && stalePatchEn.stdout.includes(`npm install -g --legacy-peer-deps @deepseek-harness-tui/dsh-tui@${ownVersion}`)
      && !/[\u4e00-\u9fff]/.test(stalePatchEn.stdout),
    stalePatchEn.stdout,
  )
  // doctor must stay strictly read-only even when drift is detected.
  check(
    'doctor (#2218): 诊断只读，不自动改写滞后的 cordis.patch.yml',
    readFileSync(join(syncLauncherPkg, 'cordis.patch.yml')).equals(stalePatchBytes),
  )

  writeFileSync(join(syncLauncherPkg, 'cordis.patch.yml'), currentPatchBytes)

  // Reverse direction: a newer launcher must not be reported as the stale
  // side; the doctor sends the user to the profile reinstall instead.
  writeFileSync(join(syncProfilePkg, 'cordis.patch.yml'), stalePatchBytes)
  age(join(syncProfilePkg, 'cordis.patch.yml'))
  const reverseStale = runDoctorCopy({ DSH_TUI_LANG: 'en' })
  check(
    'doctor (#2218): 启动器较新、profile patch 较旧时指向 profile 重装且不误报 launcher',
    reverseStale.status === 0
      && reverseStale.stdout.includes('older than the launcher copy')
      && reverseStale.stdout.includes(`dsh plugin --profile dsh-tui add @deepseek-harness-tui/dsh-tui@${ownVersion}`)
      && !reverseStale.stdout.includes(`npm install -g --legacy-peer-deps @deepseek-harness-tui/dsh-tui@${ownVersion}`),
    reverseStale.stdout,
  )
  writeFileSync(join(syncProfilePkg, 'cordis.patch.yml'), currentPatchBytes)

  // pnpm global layouts must get a pnpm repair command (an npm reinstall does
  // not repair that installation).
  const pnpmLauncherPkg = join(tmp, 'doctor-sync-pnpm', 'global', '5', 'node_modules', '@deepseek-harness-tui', 'dsh-tui')
  mkdirSync(join(pnpmLauncherPkg, 'bin'), { recursive: true })
  writeFileSync(join(pnpmLauncherPkg, 'package.json'), syncManifest)
  writeFileSync(join(pnpmLauncherPkg, 'bin', 'dsh-tui.js'), currentBinBytes)
  writeFileSync(join(pnpmLauncherPkg, 'cordis.patch.yml'), stalePatchBytes)
  age(join(pnpmLauncherPkg, 'cordis.patch.yml'))
  const pnpmDoctor = spawnSync(process.execPath, [join(pnpmLauncherPkg, 'bin', 'dsh-tui.js'), 'doctor'], {
    encoding: 'utf8',
    env: {
      PATH: stubDir,
      DSH_HOME: syncHome,
      HOME: fakeUserHome,
      USERPROFILE: fakeUserHome,
      DSH_TUI_LANG: 'en',
    },
  })
  check(
    'doctor (#2218): pnpm 启动器漂移给出 pnpm 修复命令',
    pnpmDoctor.status === 0
      && pnpmDoctor.stdout.includes('✗ launcher ↔ profile:')
      && pnpmDoctor.stdout.includes(`pnpm add -g --config.auto-install-peers=false @deepseek-harness-tui/dsh-tui@${ownVersion}`)
      && !pnpmDoctor.stdout.includes('npm install -g --legacy-peer-deps'),
    pnpmDoctor.stdout,
  )

  writeFileSync(join(syncProfilePkg, 'bin', 'dsh-tui.js'), '#!/usr/bin/env node\n// newer profile bin\n')
  const staleBin = runDoctorCopy({ DSH_TUI_LANG: 'en' })
  check(
    'doctor (#2218): 同版本但 bin/dsh-tui.js 不一致时标 ✗',
    staleBin.status === 0
      && staleBin.stdout.includes('✗ launcher ↔ profile:')
      && staleBin.stdout.includes('bin/dsh-tui.js'),
    staleBin.stdout,
  )
  writeFileSync(join(syncProfilePkg, 'bin', 'dsh-tui.js'), currentBinBytes)

  rmSync(join(syncProfilePkg, 'cordis.patch.yml'))
  const missingProfilePatch = runDoctorCopy({ DSH_TUI_LANG: 'en' })
  check(
    'doctor (#2218): profile 缺失声明的 cordis.patch.yml 时标 ✗ 并指引 dsh plugin add',
    missingProfilePatch.status === 0
      && missingProfilePatch.stdout.includes('✗ launcher ↔ profile:')
      && missingProfilePatch.stdout.includes('cordis.patch.yml')
      && missingProfilePatch.stdout.includes(`dsh plugin --profile dsh-tui add @deepseek-harness-tui/dsh-tui@${ownVersion}`)
      && !/[\u4e00-\u9fff]/.test(missingProfilePatch.stdout),
    missingProfilePatch.stdout,
  )
}

// --- migrate（顶层分发：profile 的 entry/cli 二选一，不委托）--------------------
{
  // `migrate` 与 `update` 一样在角色分支之前处理，import 的是 **profile 的**
  // 编译产物。entry.js 会先装宿主解析（冷 profile 的框架包解析）；旧 profile
  // 只有 cli.js，它必须继续可用——升级启动器不等于要求先更新 profile。
  const migrateHome = join(tmp, 'migrate-home')
  const pkgDir = join(migrateHome, 'profiles', 'dsh-tui', 'node_modules', '@deepseek-harness-tui', 'dsh-tui')
  const migrateLib = join(pkgDir, 'lib', 'types', 'dsh-adapter', 'migrate')
  mkdirSync(migrateLib, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), '{"name":"@deepseek-harness-tui/dsh-tui","version":"9.9.9","type":"module"}')
  writeFileSync(
    join(migrateLib, 'cli.js'),
    'export async function cliMigrate(argv) { console.log(`stub-cli-migrate ${argv.join(",")}`); return 7 }\n',
  )
  const legacy = run(['migrate', 'claude-code', '--dry-run'], { DSH_HOME: migrateHome })
  check(
    '旧 profile 只有 cli.js 时 migrate 仍直接执行（不要求升级）',
    legacy.status === 7 && legacy.stdout.includes('stub-cli-migrate claude-code,--dry-run'),
    `status=${legacy.status}`,
  )
  writeFileSync(
    join(migrateLib, 'entry.js'),
    'export async function cliMigrate(argv) { console.log(`stub-entry-migrate ${argv.join(",")}`); return 9 }\n',
  )
  const withEntry = run(['migrate'], { DSH_HOME: migrateHome })
  check(
    '有 entry.js 时 migrate 交给 entry（宿主解析入口）',
    withEntry.status === 9 && withEntry.stdout.includes('stub-entry-migrate'),
    `status=${withEntry.status}`,
  )
  // 入口存在但加载失败：是依赖/运行问题而不是产物缺失——给净化后的具体原因、
  // 退出 1，且不再指向 `dsh-tui update`。
  writeFileSync(join(migrateLib, 'entry.js'), 'throw new Error("stub entry load failure")\n')
  const broken = run(['migrate'], { DSH_HOME: migrateHome })
  check(
    'entry 加载失败时区分于产物缺失（migrate 无法运行 + exit 1）',
    broken.status === 1
      && broken.stderr.includes('无法运行')
      && broken.stderr.includes('stub entry load failure')
      && !broken.stderr.includes('dsh-tui update'),
    `status=${broken.status}`,
  )
}

// --- 只认第一个参数 ------------------------------------------------------------
{
  // 独立的全新 DSH_HOME：前面的用例已在 emptyHome 写入 profile 残骸，
  // 复用它会让失败原因变成「委托目标缺 bin」而不是「dsh 预检失败」——
  // 断言就空转了。这里必须验证的是：后位子命令词不截获，进程走正常
  // 启动路径，并在无 dsh 沙箱里以自举预检失败（noDsh 指引）告终。
  const freshHome = join(tmp, 'fresh-home')
  mkdirSync(freshHome, { recursive: true })
  for (const [label, args] of [
    ['后位 --help', ['/no/such/path', '--help']],
    ['后位 version', ['/no/such/path', 'version']],
    ['后位 update', ['/no/such/path', 'update']],
    ['后位 help', ['--resume', 'help']],
    ['后位 safe', ['/no/such/path', 'safe']],
  ]) {
    const r = run(args, { DSH_HOME: freshHome })
    check(
      `${label} 不截获（走启动路径，止于 dsh 预检）`,
      r.status !== 0 && !r.stdout.includes('用法') && !r.stdout.includes(ownVersion) && r.stderr.includes('dsh'),
      `status=${r.status}`,
    )
  }
}

// --- update 子命令：本次 argv 优先于继承的启动器标记 -------------------------
{
  // A `!` shell spawned from another install's TUI carries that session's
  // DSH_TUI_LAUNCHER_*; `dsh-tui update` must pin them to its own argv/version
  // before cliUpdate runs, or alignGlobalLauncher() rewrites the other install.
  const updateHome = join(tmp, 'update-home')
  const updatePkg = join(updateHome, 'profiles', 'dsh-tui', 'node_modules', '@deepseek-harness-tui', 'dsh-tui')
  mkdirSync(join(updatePkg, 'lib', 'types'), { recursive: true })
  writeFileSync(join(updatePkg, 'package.json'), JSON.stringify({
    name: '@deepseek-harness-tui/dsh-tui',
    version: '0.0.1',
    type: 'module',
  }))
  writeFileSync(join(updatePkg, 'lib', 'types', 'update.js'), `
import { writeFileSync } from 'node:fs'
export async function cliUpdate() {
  writeFileSync(process.env.UPDATE_ENV_LOG, JSON.stringify({
    argv1: process.argv[1],
    path: process.env.DSH_TUI_LAUNCHER_PATH,
    version: process.env.DSH_TUI_LAUNCHER_VERSION,
  }))
  return 0
}
`)
  const updateStub = join(tmp, 'update-stub')
  mkdirSync(updateStub, { recursive: true })
  writeFileSync(join(updateStub, 'dsh'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(updateStub, 'dsh'), 0o755)
  const envLog = join(tmp, 'update-env.json')
  const inheritedPath = join(tmp, 'other-install', 'bin', 'dsh-tui.js')
  const r = run(['update'], {
    DSH_HOME: updateHome,
    PATH: updateStub,
    DSH_TUI_LAUNCHER_PATH: inheritedPath,
    DSH_TUI_LAUNCHER_VERSION: '0.0.0',
    UPDATE_ENV_LOG: envLog,
  })
  let seen
  try {
    seen = JSON.parse(readFileSync(envLog, 'utf8'))
  } catch {
    seen = undefined
  }
  check(
    'update: this launcher wins over inherited launcher markers',
    r.status === 0 && seen?.path === bin && seen?.version === ownVersion && seen?.path !== inheritedPath,
    `status=${r.status} seen=${JSON.stringify(seen)} stderr=${r.stderr}`,
  )
}

rmSync(tmp, { recursive: true, force: true })
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
process.exit(failures === 0 ? 0 : 1)
