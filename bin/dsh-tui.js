#!/usr/bin/env node
/**
 * dsh-tui — 双态启动器（delegating launcher，0.9.3）。
 *
 * 同一个文件按“自己住在哪”决定扮演的角色：
 *
 *   全局安装副本（npm i -g 得到的 `dsh-tui` 命令）→ 瘦壳：
 *     1. 找到 $DSH_HOME/profiles/dsh-tui 里的同包 bin；
 *     2. 可读 → 原样转发 argv 委托它执行（完整逻辑永远来自 profile 副本，
 *        版本随 /update 一起前进，启动器滞后问题从结构上消失）；
 *     3. 不可读（首次运行）→ 探测 dsh/pnpm 后自举
 *        `dsh plugin --profile dsh-tui add <本包>@<本包版本>`，成功后委托。
 *     4. 交互启动时 profile 不可用 → 用自带运行库进入本包界面，不加载损坏的 profile。
 *
 *   profile 内副本（被委托执行，或 junction/源码目录里直接运行）→ 完整
 *   启动逻辑（与 0.8.6 及之前一致）：
 *     dsh 预检 / profile 版本核对 / --resume 与工作区目标拦截 /
 *     `dsh --profile dsh-tui` 启动与退出码透传。
 *
 * 自举角色判定用 realpath：Windows Junction 轨（profile 指回仓库）与
 * `pnpm run dev` 源码运行都会折叠成同一物理目录 → 走完整逻辑，不会
 * 自己委托自己形成循环。
 *
 * 本文件必须保持零 lib/ 依赖：/update 的 npm 全局启动器迁移会覆写本文件、
 * 声明的 bundle patch（cordis.patch.yml）与 package.json（最后落盘），旧全局
 * 安装里不存在新 lib 助手时同样可用。shellQuote 等小工具在此内联。
 *
 * 面向用户的消息走 MSG 双语表：判定顺序与 src/i18n.ts 的
 * resolveStartupLang() 完全一致——`DSH_TUI_LANG` → 已持久化的 `/lang`
 * 选择（~/.dsh-tui/lang.json）→ 系统 locale 猜测 → 中文。此前只认
 * `DSH_TUI_LANG`，于是 `/lang en` 与非中文 locale 用户的 `--help` 仍是
 * 整屏中文（TUI 本体两条都认，只有启动器漏了）。内联是因为本文件必须
 * 零 lib/ 依赖；改 lang 判定时两边一起改。
 */
import { spawn, spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// 进程名（issue #1831）：Linux 的 ps/top/桌面进程监视器显示的是主线程名
// （/proc/<pid>/stat 的 comm 字段），Node 启动时把它设成 "MainThread"，启动器
// 这两层进程同样认不出来。写 /proc/self/comm 只改线程名、不动 argv——cmdline
// 保留入口路径，工具与回归（verify-installed-startup）靠它识别进程；只读 /proc
// 的环境里静默保持原名。本文件必须零 lib/ 依赖，所以这十行内联，语义与
// src/utils/processName.ts 一致（两边改动同步）。不带换行：内核原样存字节，
// comm 里混入换行会让 ps 显示成 dsh-tui? 并弄坏 /proc/<pid>/stat 的字段。
if (process.platform === 'linux') {
  try {
    writeFileSync('/proc/self/comm', 'dsh-tui')
  } catch {
    // 只读 /proc：保持 Node 的原名。
  }
}

if (process.platform === 'win32' && process.env.DSH_TUI_STANDALONE_BINARY && process.argv[2] !== 'safe') {
  try {
    const oldBinary = `${process.env.DSH_TUI_STANDALONE_BINARY}.old`
    if (existsSync(oldBinary)) rmSync(oldBinary, { force: true })
  } catch {
    // Best effort cleanup.
  }
}

const here = dirname(fileURLToPath(import.meta.url))
const ownDir = dirname(here)

/**
 * Read and parse a JSON file safely.
 *
 * @param {string} p - File path to parse.
 * @returns {any} Parsed JSON content or undefined.
 */
const readJson = p => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return undefined
  }
}
const ownPackage = readJson(join(ownDir, 'package.json'))
const ownVersion = ownPackage?.name === '@deepseek-harness-tui/dsh-tui' ? ownPackage.version : undefined
const PACKAGE = '@deepseek-harness-tui/dsh-tui'
const PROFILE = 'dsh-tui'
// Consumer install contract (docs/getting-started), not the development pin.
const MIN_INSTALL_PNPM_MAJOR = 10
// Kept local so the launcher also works without compiled modules.
/** 内置内核：只用于文案（"内置 dsh / claude / codex"）与 rescue/safe 提示。
 *  **不是校验来源**——插件后端由各自 profile 提供，启动器看不到，所以
 *  `--backend` 只做 id 语法校验（P0 D1）。 */
const BUILTIN_BACKEND_IDS = ['dsh', 'claude', 'codex']
/** 后端 id 语法，与 src/agent/backend-manifest.ts 的 BACKEND_ID_PATTERN 同一规则
 *  （启动器要能在没有编译产物时工作，所以这里是副本；两边改动必须同步）。 */
const BACKEND_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/
const isBackendIdSyntax = value => typeof value === 'string' && BACKEND_ID_PATTERN.test(value)

// 随包用户手册（guide/，见 scripts/build-guide.mjs）：交给 dsh 当内核
// dsh-skill-filesystem 的随包技能根（rank 600 的 bundledSkillDir 默认取这个
// 环境变量）。会话里模型常驻只多一行技能目录，用户真问到 dsh-tui 时才按需
// 读手册。用户自己设过就不覆盖；包里没有 guide/（旧安装/裁剪包）时保持原样。
const withGuideSkillDir = (env, pkgDir = ownDir) => {
  if (env.DSH_BUNDLED_SKILL_DIR !== undefined) return env
  const guideDir = join(pkgDir, 'guide')
  if (existsSync(guideDir)) return { ...env, DSH_BUNDLED_SKILL_DIR: guideDir }
  if (pkgDir !== ownDir) {
    const fallbackGuideDir = join(ownDir, 'guide')
    if (existsSync(fallbackGuideDir)) return { ...env, DSH_BUNDLED_SKILL_DIR: fallbackGuideDir }
  }
  return env
}
const resolvePkgEntry = (pkgDir, relPath) => {
  const bundled = join(pkgDir, 'lib', 'bundle', relPath)
  return existsSync(bundled) ? bundled : join(pkgDir, 'lib', 'types', relPath)
}
// 救援 profile（最小可用）：同 home 下的空白 profile（仅 base+TUI，无第三方
// 插件），是主 profile 装炸时的干净启动通道——创建走官方 dsh plugin add
// （钉当前版本，同 bootstrap 语义）。
// 「干净」在这里是启动器必须先证明的断言，不是宣传语：profile 维度由
// rescueProfileState() 校验根 manifest，home 维度由 homePatchFile 门禁
// 把关（见 createRescueProfile）。注意：即便救援自身的安装只落在
// profileDir 这个新目录里，任何一次 dsh 启动都会维护**共享**的
// `$DSH_HOME/profiles/node_modules` 模块回退链接（上游 dsh 的
// healProfilesModuleFallback，无开关），救援启动也不例外。
const RESCUE_PROFILE = 'dsh-tui-safe'
// 安装钉版本：ownVersion 缺失（bin 被单独拿走、package.json 不可读/改名）
// 时拼出 `@undefined` 只会让 add 失败得更晚、更难懂——退回 @latest。
const installVersion = ownVersion ?? 'latest'

// --- 内联小工具（见文件头：零 lib 依赖是迁移契约的一部分）---------------------
// 与 lib/types/utils/shellQuote.js 同语义的最小实现：cmd.exe 以空格拼接参数
// 且不做转义，含空格/引号的参数必须整体加引号（内层引号与反斜杠转义）。
/**
 * Quote an array of arguments for cmd.exe.
 *
 * @param {string[]} args - Argument tokens.
 * @returns {string[]} Quoted argument tokens.
 */
const shellQuote = args =>
  args.map(arg => {
    const s = String(arg)
    if (s === '') return '""'
    if (!/[\s"^]/.test(s)) return s
    return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
  })
const isWin = process.platform === 'win32'
const shellOpt = isWin ? { shell: true } : {}
// DEP0190（issue #148）：shell:true + 非空参数数组触发语法级弃用告警——
// 转义后拼进命令字符串（空参数数组不触发），非 Windows 保持数组直传。
const cmd = (command, args) =>
  isWin ? [`${command} ${shellQuote(args).join(' ')}`, []] : [command, args]

// dsh CLI 按需预检（`dsh --version`）：本包入口不需要额外的 CLI 探测，
// 只有 `dsh --profile` 出口（`requireDsh()`）与入口失败后的提示判定才消费结果。
// **不能** unref：`requireDsh()` await 它时若这是唯一活跃句柄，Node 会把顶层 await
// 判成永不结算、以 exit 13 终止启动器。
let dshProbe
const probeDsh = () => {
  dshProbe ??= new Promise(resolve => {
    const child = spawn(...cmd('dsh', ['--version']), { stdio: 'ignore', ...shellOpt })
    child.on('error', () => resolve(false))
    child.on('exit', code => resolve(code === 0))
  })
  return dshProbe
}

const requireDsh = async () => {
  if (await probeDsh()) return
  console.error(msg('noDsh'))
  process.exit(1)
}

// 内联 semver（解析 + 严格大于）：启动器可能在依赖不完整的环境里被执行
// （迁移、半损坏安装、测试沙箱），零外部依赖是自保底线。覆盖 semver 的
// 核心-先行版比较规则：先行版标识符逐段比（数字段按数值、小于字母段），
// 前缀相同时段数少者更旧，无先行版者最新。
const parseVersion = v => {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(v).trim())
  return m
    ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] === undefined ? null : m[4].split('.') }
    : null
}
const isVersionNewer = (a, b) => {
  const A = parseVersion(a)
  const B = parseVersion(b)
  if (A === null || B === null) return false
  for (const key of ['major', 'minor', 'patch']) {
    if (A[key] !== B[key]) return A[key] > B[key]
  }
  if (A.pre === null) return B.pre !== null
  if (B.pre === null) return false
  for (let i = 0; i < Math.max(A.pre.length, B.pre.length); i++) {
    const x = A.pre[i]
    const y = B.pre[i]
    if (x === undefined) return false
    if (y === undefined) return true
    if (x === y) continue
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) return Number(x) > Number(y)
    if (xn !== yn) return yn
    return x > y
  }
  return false
}

// The migrated launcher is a single file, so this conservative evaluator has
// no package dependencies. Only stable positive-major caret / lower-bound OR
// ranges are recognized. Unknown manifests or syntax must never block launch.
const supportsNode = (version, range) => {
  const current = parseVersion(version)
  if (!current || typeof range !== 'string') return undefined
  const alternatives = range.split('||').map(part => /^(\^|>=)([1-9]\d*)(?:\.(\d+))?(?:\.(\d+))?$/.exec(part.trim()))
  if (alternatives.some(part => !part || (part[1] === '^' && part[3] === undefined))) return undefined
  // Stable engine ranges exclude prereleases, including a future major's RC.
  if (current.pre !== null) return false
  return alternatives.some(part => {
    const [, operator, major, minor = '0', patch = '0'] = part
    const floor = [Number(major), Number(minor), Number(patch)]
    const actual = [current.major, current.minor, current.patch]
    const firstDifference = actual.findIndex((value, i) => value !== floor[i])
    const atLeast = firstDifference < 0 || actual[firstDifference] > floor[firstDifference]
    return atLeast && (operator !== '^' || current.major === floor[0])
  })
}
const nodeRange = ownPackage?.name === PACKAGE ? ownPackage.engines?.node : undefined
const nodeSupported = supportsNode(process.versions.node, nodeRange)

// 语言判定：与 src/i18n.ts resolveStartupLang() 同一套顺序（env → /lang
// 持久化 → locale 猜测 → zh），两边改动同步。locale 猜测的语义照抄
// detectLocaleLang()：空值 = 没选 locale（Windows 常态）→ 保持中文缺省；
// zh* → 中文；其余任何已声明的 locale（en/fr/de/ja/…）→ 英文，德语用户
// 不该拿到中文界面。
const resolveLauncherLang = () => {
  const envLang = process.env.DSH_TUI_LANG
  if (envLang === 'en' || envLang === 'zh') return envLang
  try {
    // 与 src/utils/paths.ts homeDir() 同源：homedir() 为空时用
    // USERPROFILE/HOME 兜底，否则读不到已存的偏好。
    const home = homedir() || process.env.USERPROFILE || process.env.HOME || ''
    const saved = JSON.parse(readFileSync(join(home, '.dsh-tui', 'lang.json'), 'utf8'))?.lang
    if (saved === 'en' || saved === 'zh') return saved
  } catch {
    // 没有已存选择（文件缺失、非法 JSON、只读 home）：继续往下猜。
  }
  const raw = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || ''
  const locale = raw.split('.')[0]?.toLowerCase() ?? ''
  if (locale === '') return 'zh'
  return locale.startsWith('zh') ? 'zh' : 'en'
}
const lang = resolveLauncherLang()
const MSG = {
  nodeUnsupported: {
    en: `[dsh-tui] Node ${process.version} is unsupported (required: ${nodeRange}). Install a supported Node release from https://nodejs.org/en/download and reopen this terminal.`,
    zh: `[dsh-tui] Node ${process.version} 不受支持（要求：${nodeRange}）。请从 https://nodejs.org/en/download 安装受支持的 Node 并重新打开终端。`,
  },
  nodeUnknown: {
    en: `[dsh-tui] Cannot determine Node ${process.version} compatibility: package engines.node is missing or unrecognized (${nodeRange ?? 'unknown'}).`,
    zh: `[dsh-tui] 无法判断 Node ${process.version} 兼容性：包 engines.node 缺失或无法识别（${nodeRange ?? 'unknown'}）。`,
  },
  noDsh: {
    en: '[dsh-tui] dsh CLI not found. Install the official client first:\n  npm install -g @deepseek-ai/dsh',
    zh: '[dsh-tui] 未检测到 dsh CLI。请先安装官方客户端：\n  npm install -g @deepseek-ai/dsh',
  },
  bootstrapStart: {
    en: `[dsh-tui] First run — initializing the ${PROFILE} profile (${PACKAGE}@${installVersion})…`,
    zh: `[dsh-tui] 首次运行，正在初始化 ${PROFILE} profile（${PACKAGE}@${installVersion}）…`,
  },
  bootstrapRetryW: {
    en: '[dsh-tui] pnpm refused to add to the workspace root (ERR_PNPM_ADDING_TO_ROOT) — retrying with -w…',
    zh: '[dsh-tui] pnpm 拒绝写入 workspace 根（ERR_PNPM_ADDING_TO_ROOT）——带 -w 重试…',
  },
  installFailed: {
    en: `[dsh-tui] Plugin install failed. Retry manually later:\n  dsh plugin --profile ${PROFILE} add -w ${PACKAGE}@${installVersion}`,
    zh: `[dsh-tui] 插件安装失败。可稍后手工重试：\n  dsh plugin --profile ${PROFILE} add -w ${PACKAGE}@${installVersion}`,
  },
  bootstrapUnreadable: {
    en: dir =>
      `[dsh-tui] install reported success but the plugin package is still unreadable under:\n` +
      `  ${dir}\n` +
      `  pnpm treats this half-installed profile as already up to date, so every retry\n` +
      `  reports success while boot keeps failing. Recovery:\n` +
      `  rm -rf ${dir} && dsh-tui`,
    zh: dir =>
      `[dsh-tui] 安装报告成功，但插件包仍不可读：\n` +
      `  ${dir}\n` +
      `  pnpm 把半残的 profile 视为已装好，重试永远「成功」而启动照旧崩溃。\n` +
      `  恢复方法：\n` +
      `  rm -rf ${dir} 后重新运行 dsh-tui`,
  },
  launchFailed: {
    en: err => `[dsh-tui] Failed to launch: ${err.message}`,
    zh: err => `[dsh-tui] 启动失败：${err.message}`,
  },
  delegateFailed: {
    en: path =>
      `[dsh-tui] cannot launch the profile copy:\n  ${path}\nReinstall the global launcher:\n  npm install -g --legacy-peer-deps ${PACKAGE}@latest\n(--legacy-peer-deps avoids an npm 12 peer-resolution crash; the launcher is a thin shim, so skipping global peer resolution is safe.)`,
    zh: path =>
      `[dsh-tui] 无法启动 profile 内副本：\n  ${path}\n请重装全局启动器：\n  npm install -g --legacy-peer-deps ${PACKAGE}@latest\n（--legacy-peer-deps 可绕过 npm 12 的 peer 解析崩溃；启动器是瘦壳，跳过全局 peer 解析是安全的。）`,
  },
  profileExited: {
    en: code => `[dsh-tui] dsh profile exited with code ${code}. Run it directly for diagnostics:\n  dsh --profile ${PROFILE}`,
    zh: code => `[dsh-tui] dsh profile 已退出（退出码 ${code}）。可直接运行以下命令查看诊断：\n  dsh --profile ${PROFILE}`,
  },
  // 裸 --resume / -c / --continue 派生不出目标（roadmap §6 第 11 条，B-2a）：以前
  // 这里不设 env，再把 --continue 交给下游＝静默冷启动。恢复语义要求明确报错并非零
  // 退出，用户去掉 --resume 之后才按普通启动流程处理。
  resumeNoLastSession: {
    en: backend => `[dsh-tui] No session to resume: the "${backend}" backend has not recorded one yet. Start without --resume for a fresh session, or name one with --resume <session id>.`,
    zh: backend => `[dsh-tui] 没有可恢复的上次会话：后端「${backend}」还没有记录过会话。去掉 --resume 即可冷启动，或用 --resume <会话 id> 指定一个。`,
  },
  safeAsk: {
    en: code => `dsh-tui exited unexpectedly (code ${code}). Enter safe mode? [Y/n] `,
    zh: code => `dsh-tui 异常退出（码 ${code}）。进入安全模式？[Y/n] `,
  },
  safeHint: {
    en: code => `[dsh-tui] Exited with code ${code}. Run dsh-tui safe for diagnostics and repair guidance.`,
    zh: code => `[dsh-tui] 异常退出（码 ${code}）。可运行 dsh-tui safe 进入安全模式`,
  },
  safeRetrySignaled: {
    en: signal => `[dsh-tui] retry signaled: ${signal}`,
    zh: signal => `[dsh-tui] 重试被信号中断：${signal}`,
  },
  safeTitle: {
    en: role => `dsh-tui safe · safe mode (read-only control plane)  [${role}]`,
    zh: role => `dsh-tui safe · 安全模式（控制面只读）  [${role}]`,
  },
  safeIgnoredArgs: {
    en: n => `[dsh-tui] ignored ${n} extra argument(s) after \`safe\``,
    zh: n => `[dsh-tui] 已忽略附加参数：${n} 个`,
  },
  safeListUnreadable: {
    en: reason => `Profile inventory unreadable (${reason}). See repair guidance below.`,
    zh: reason => `清单不可读：<${reason}>。修复指引见下方。`,
  },
  safeGuideIntro: {
    en: 'Repair commands (run them yourself — safe mode is read-only):',
    zh: '修复命令（需自行执行——安全模式只读）：',
  },
  safeRescueCreating: {
    en: `[dsh-tui] Creating the blank rescue profile (${RESCUE_PROFILE})…`,
    zh: `[dsh-tui] 正在创建空白救援 profile（${RESCUE_PROFILE}）…`,
  },
  safeRescueExists: {
    en: `[dsh-tui] Rescue profile already exists — starting it as-is.`,
    zh: `[dsh-tui] 救援 profile 已存在——按现状直接启动。`,
  },
  safeRescueCreated: {
    en: `[dsh-tui] Rescue profile created (base + TUI only, no third-party plugins) — starting it.`,
    zh: `[dsh-tui] 救援 profile 已创建（仅 base + TUI，无第三方插件）——正在启动。`,
  },
  // 上面两条是**交互**路径的措辞（菜单选项 5 与 TTY 下的 `safe --rescue` 都经
  // runRescue → startDshSession），说「正在启动」属实。非交互 `safe --rescue`
  // 只做门禁 + 创建/复用就退出（没有终端可交接，见文件末尾该分支），一条会话
  // 都不启动，故它单独用下面两条：不承诺启动，把启动动作交回用户。
  safeRescueExistsNonInteractive: {
    en: `[dsh-tui] Rescue profile already exists and is ready — nothing was started here (no terminal). Start it in a terminal: dsh --profile ${RESCUE_PROFILE}`,
    zh: `[dsh-tui] 救援 profile 已存在且已就绪——此处没有终端，未启动任何会话。请在终端里启动：dsh --profile ${RESCUE_PROFILE}`,
  },
  safeRescueCreatedNonInteractive: {
    en: `[dsh-tui] Rescue profile created (base + TUI only, no third-party plugins) and ready — nothing was started here (no terminal). Start it in a terminal: dsh --profile ${RESCUE_PROFILE}`,
    zh: `[dsh-tui] 救援 profile 已创建（仅 base + TUI，无第三方插件）且已就绪——此处没有终端，未启动任何会话。请在终端里启动：dsh --profile ${RESCUE_PROFILE}`,
  },
  safeRescueFailed: {
    en: detail => `[dsh-tui] Rescue profile creation failed (${detail}). See the diagnostics above and the guidance (option 4).`,
    zh: detail => `[dsh-tui] 救援 profile 创建失败（${detail}）。请看上方诊断与指引（选项 4）。`,
  },
  // 干净性门禁的三条拒绝文案：救援的前置是「可证明的干净」，证不出就不启动
  // ——把路径与处置办法交给用户（安全模式只读，不代劳改文件）。
  safeRescueHomePatch: {
    en: path =>
      `[dsh-tui] Rescue refused: the home-level patch layer exists:\n` +
      `  ${path}\n` +
      `  dsh applies that file over EVERY profile, so a broken layer here breaks the\n` +
      `  rescue too — "clean" cannot be proven, and this launcher neither parses YAML\n` +
      `  nor sees the composed result. Move or fix the file yourself (safe mode is\n` +
      `  read-only), then retry.`,
    zh: path =>
      `[dsh-tui] 救援被拒绝：home 层补丁文件存在：\n` +
      `  ${path}\n` +
      `  dsh 把它叠加在每个 profile 之上，home 层坏掉时救援一起坏——「干净」\n` +
      `  无法证明（启动器既不解析 YAML 也拿不到组合结果）。请先自行移走或修好\n` +
      `  该文件（安全模式只读），再重试。`,
  },
  safeRescueUnrecognized: {
    en: path =>
      `[dsh-tui] Rescue refused: ${path} exists but is not a recognizable profile\n` +
      `  (no valid root package.json), so it may belong to someone else. Refusing to\n` +
      `  install into an unknown directory. Move or remove it yourself:\n` +
      `  rm -rf ${path}`,
    zh: path =>
      `[dsh-tui] 救援被拒绝：${path} 已存在，但不是可识别的 profile（根\n` +
      `  package.json 缺失或非法），可能是别的用途的目录。拒绝向未知目录安装。\n` +
      `  请自行移走或删除后重试：\n` +
      `  rm -rf ${path}`,
  },
  safeRescueUnclean: {
    en: (path, extras) =>
      `[dsh-tui] Rescue refused: the existing ${RESCUE_PROFILE} profile declares third-party\n` +
      `  plugins (${extras}), so starting it would not be clean:\n  ${path}\n` +
      `  Remove them yourself, or delete the profile and retry:\n` +
      `  rm -rf ${path}`,
    zh: (path, extras) =>
      `[dsh-tui] 救援被拒绝：既有的 ${RESCUE_PROFILE} profile 声明了第三方插件\n` +
      `  （${extras}），启动它就不是干净环境：\n  ${path}\n` +
      `  请自行卸载它们，或删除该 profile 后重试：\n` +
      `  rm -rf ${path}`,
  },
  // profile 层补丁（dsh 给每个新 profile 都写这个文件，默认只有注释 + []）：
  // 与 home 层同一类隐藏面，同样不解析 YAML——非默认内容一律拒绝。
  safeRescuePatched: {
    en: path =>
      `[dsh-tui] Rescue refused: the profile's own patch layer carries entries:\n` +
      `  ${path}\n` +
      `  dsh composes that file into the profile after the bundle layers, and this\n` +
      `  launcher neither parses YAML nor sees the composed result, so "clean" cannot\n` +
      `  be proven. Empty the file (or move it aside) yourself, then retry.`,
    zh: path =>
      `[dsh-tui] 救援被拒绝：profile 自带的补丁层里有条目：\n` +
      `  ${path}\n` +
      `  dsh 会把该文件组合进 profile（排在 bundle 层之后），而启动器既不解析\n` +
      `  YAML 也拿不到组合结果——「干净」无法证明。请自行清空该文件（或移走）\n` +
      `  后重试。`,
  },
  safeRescueStray: {
    en: (path, stray) =>
      `[dsh-tui] Rescue refused: ${path} holds entries this launcher did not generate\n` +
      `  (${stray}), so removing the half-installed profile would delete your files.\n` +
      `  Move them aside yourself, then retry (or delete the whole directory):\n` +
      `  rm -rf ${path}`,
    zh: (path, stray) =>
      `[dsh-tui] 救援被拒绝：${path} 里有不是本启动器生成的条目（${stray}），\n` +
      `  清理半装状态会连你的文件一起删掉，因此不代劳。请先自行移走，再重试\n` +
      `  （或整个删除该目录）：\n` +
      `  rm -rf ${path}`,
  },
  safeRescueCleanup: {
    en: path =>
      `[dsh-tui] removed the half-installed profile (only dsh/pnpm-generated files were\n` +
      `  present, checked before removing) so the next attempt starts clean:\n  ${path}`,
    zh: path =>
      `[dsh-tui] 已清理半装的 profile（删除前已确认目录里只有 dsh/pnpm 生成的文件），\n` +
      `  下次尝试将从零开始：\n  ${path}`,
  },
  safeRescueRemoveFailed: {
    en: (path, reason) =>
      `[dsh-tui] could not remove the half-installed profile:\n  ${path}\n  ${reason}\n` +
      `  Remove it yourself, then retry.`,
    zh: (path, reason) =>
      `[dsh-tui] 无法删除半装的 profile：\n  ${path}\n  ${reason}\n` +
      `  请自行删除后重试。`,
  },
  safeMenuLabels: {
    en: {
      retry: 'Retry normal startup',
      doctor: 'Run environment diagnostics',
      inventory: 'Show profile plugin inventory (read-only)',
      guide: 'Show repair command guidance',
      rescue: 'Create blank rescue profile and start clean (dsh-tui-safe)',
      exit: code => `Exit (exit code ${code})`,
      prompt: 'safe> ',
      invalid: 'Invalid choice — enter 1-6:',
      replaySource: ' (replay)',
      coldStartSource: ' (cold start)',
      bundlesHeader: 'Composition layers (dsh.profile.bundles, ordered):',
      depsHeader: 'Direct dependencies (uninstallable candidates marked 3rd-party):',
      builtin: 'builtin',
      third: '3rd-party',
    },
    zh: {
      retry: '重试正常启动',
      doctor: '运行环境诊断',
      inventory: '查看 profile 插件清单（只读）',
      guide: '显示修复命令指引',
      rescue: '创建空白救援 profile 并干净启动（dsh-tui-safe）',
      exit: code => `退出（退出码 ${code}）`,
      prompt: 'safe> ',
      invalid: '无效选择——请输入 1-6：',
      replaySource: '（重放）',
      coldStartSource: '（冷启动）',
      bundlesHeader: '组合层（dsh.profile.bundles，有序）：',
      depsHeader: '直接依赖（第三方为可卸载候选）：',
      builtin: '内置',
      third: '第三方',
    },
  },
  // safe 指引与清单降级原因的文案（renderGuide / renderInventory 取用）：
  // zh 为收编前的字面文案；`@<版本>` 占位以 versionPlaceholder 拼接。
  safeGuideLabels: {
    en: {
      missingReason: 'package.json missing or corrupt',
      fieldsReason: 'required fields missing or wrong type',
      notReadyReason: 'profile not ready (missing or half-installed)',
      uninstallThird: '  # Remove third-party plugins (one by one):',
      nothingThird: '  # No third-party direct dependencies to uninstall',
      reinstallTui: '  # Reinstall/align the TUI (see dsh-tui doctor for the version):',
      versionPlaceholder: '<version>',
      diagnostics: '  # Environment diagnostics:',
      globalUpgrade: '  # Global upgrade when the launcher is too old:',
      rescueProfile: '  # Rescue profile (blank, no third-party plugins; also menu option 5):',
      homePatch: path =>
        `  # Note: the home-level patch ${path}\n` +
        `  #   is applied over every profile, the rescue one included — check it first`,
    },
    zh: {
      missingReason: 'package.json 缺失或损坏',
      fieldsReason: '必需字段缺失或类型错误',
      notReadyReason: 'profile 未就绪（未安装或残缺）',
      uninstallThird: '  # 卸载第三方插件（逐个执行）:',
      nothingThird: '  # 无第三方直接依赖可卸载',
      reinstallTui: '  # 重装/对齐 TUI（版本见 dsh-tui doctor）:',
      versionPlaceholder: '<版本>',
      diagnostics: '  # 环境诊断:',
      globalUpgrade: '  # 启动器过旧时的全局升级:',
      rescueProfile: '  # 救援 profile（空白，无第三方插件；也可用菜单选项 5 一键创建并启动）:',
      homePatch: path =>
        `  # 注意：home 层补丁 ${path}\n` +
        `  #   会叠加到每个 profile（含救援）之上；救援起不来时先查它`,
    },
  },
  notInstalled: {
    en: '(not installed)',
    zh: '（未安装）',
  },
  doctorLabels: {
    en: {
      dshMissing: 'not found — install it first:  npm install -g @deepseek-ai/dsh',
      pnpmMissing: 'not found — needed for install/update:  npm install -g pnpm',
      pnpmUnsupported: v => `${v} is unsupported for installation; pnpm ${MIN_INSTALL_PNPM_MAJOR}+ is required:  npm install -g pnpm`,
      pnpmUnknown: `cannot determine the pnpm version — installation needs pnpm ${MIN_INSTALL_PNPM_MAJOR}+:  npm install -g pnpm`,
      profileMissing: 'not installed — run `dsh-tui` once to bootstrap it',
      aligned: 'aligned',
      profileNewer: v => `profile is newer — align the launcher:  npm install -g ${PACKAGE}@${v}`,
      profileOlder: v => `profile is older — align it:  dsh plugin --profile ${PROFILE} add ${PACKAGE}@${v}`,
      launcherFilesOutOfSync: (file, v, pm) =>
        `launcher file ${file} is out of sync — run \`dsh-tui update\` (or \`${launchInstallCommand(pm, v)}\`)`,
      profileFileMissing: (file, v) =>
        `profile file ${file} is missing — align it:  dsh plugin --profile ${PROFILE} add ${PACKAGE}@${v}`,
      profileFileStale: (file, v) =>
        `profile file ${file} is older than the launcher copy — reinstall the profile:  dsh plugin --profile ${PROFILE} add ${PACKAGE}@${v}`,
      filesDifferUnknown: (file, v) =>
        `launcher and profile file ${file} differ and neither is provably newer — reinstall the profile:  dsh plugin --profile ${PROFILE} add ${PACKAGE}@${v}  (or \`dsh-tui update\`)`,
      keySet: 'set',
      keySetEnv: 'set (environment)',
      keySetStore: 'set (DSH credential store)',
      keyMissing: 'not set — neither DEEPSEEK_API_KEY nor a DSH credential-store ref',
      missing: 'missing',
    },
    zh: {
      dshMissing: '未找到——请先安装：  npm install -g @deepseek-ai/dsh',
      pnpmMissing: '未找到——安装/升级需要它：  npm install -g pnpm',
      pnpmUnsupported: v => `${v} 不支持安装；需要 pnpm ${MIN_INSTALL_PNPM_MAJOR}+：  npm install -g pnpm`,
      pnpmUnknown: `无法判断 pnpm 版本——安装需要 pnpm ${MIN_INSTALL_PNPM_MAJOR}+：  npm install -g pnpm`,
      profileMissing: '未安装——运行一次 `dsh-tui` 即可自举',
      aligned: '已对齐',
      profileNewer: v => `profile 较新——对齐启动器：  npm install -g ${PACKAGE}@${v}`,
      profileOlder: v => `profile 较旧——对齐它：  dsh plugin --profile ${PROFILE} add ${PACKAGE}@${v}`,
      launcherFilesOutOfSync: (file, v, pm) =>
        `启动器文件 ${file} 未同步——运行 \`dsh-tui update\`（或 \`${launchInstallCommand(pm, v)}\`）`,
      profileFileMissing: (file, v) =>
        `profile 文件 ${file} 缺失——修复它：  dsh plugin --profile ${PROFILE} add ${PACKAGE}@${v}`,
      profileFileStale: (file, v) =>
        `profile 文件 ${file} 比启动器副本旧——重装 profile：  dsh plugin --profile ${PROFILE} add ${PACKAGE}@${v}`,
      filesDifferUnknown: (file, v) =>
        `启动器与 profile 的文件 ${file} 不一致，且无法证明哪一侧更新——请重装 profile：  dsh plugin --profile ${PROFILE} add ${PACKAGE}@${v}（或 \`dsh-tui update\`）`,
      keySet: '已设置',
      keySetEnv: '已设置（环境变量）',
      keySetStore: '已设置（DSH 凭据库）',
      keyMissing: '未设置——环境变量与 DSH 凭据库中都没有 DEEPSEEK_API_KEY',
      missing: '缺失',
    },
  },
  updateUnavailable: {
    en:
      `[dsh-tui] \`update\` needs the profile's compiled copy, but it is missing or too old to carry the CLI entry.\n` +
      `Update manually instead:\n  dsh plugin --profile ${PROFILE} add ${PACKAGE}@latest`,
    zh:
      `[dsh-tui] \`update\` 需要 profile 的编译产物，但它缺失或版本过旧、不含 CLI 入口。\n` +
      `请改用手工升级：\n  dsh plugin --profile ${PROFILE} add ${PACKAGE}@latest`,
  },
  migrateUnavailable: {
    en:
      `[dsh-tui] \`migrate\` needs the profile's compiled copy, but it is missing or too old to carry the CLI entry.\n` +
      `Update first:\n  dsh-tui update`,
    zh:
      `[dsh-tui] \`migrate\` 需要 profile 的编译产物，但它缺失或版本过旧、不含 CLI 入口。\n` +
      `请先升级：\n  dsh-tui update`,
  },
  migrateFailed: {
    en: reason => `[dsh-tui] \`migrate\` could not run: ${reason}`,
    zh: reason => `[dsh-tui] \`migrate\` 无法运行：${reason}`,
  },
  updateHelpText: {
    en:
      `Usage: dsh-tui|dst update [help|--help|-h]

` +
      `Align the TUI profile, dsh engine, and global launcher as one set.

` +
      `Options:
` +
      `  -h, --help             Show this help without modifying the installation`,
    zh:
      `用法：dsh-tui|dst update [help|--help|-h]

` +
      `一次对齐 TUI profile、dsh 引擎与全局启动器。

` +
      `选项：
` +
      `  -h, --help             显示本帮助（不修改当前安装）`,
  },
  updateUnknownArg: {
    en: arg => `[dsh-tui] \`update\` does not accept \`${arg}\`. Run \`dsh-tui update --help\` for usage.`,
    zh: arg => `[dsh-tui] \`update\` 不接受参数 \`${arg}\`。运行 \`dsh-tui update --help\` 查看用法。`,
  },
  workspaceDirInvalid: {
    en: value => `[dsh-tui] workspace folder does not exist or is not a directory: ${value}\n` +
      `The first folder is the main directory; following folders are additional directories of the same workspace.`,
    zh: value => `[dsh-tui] 工作区目录不存在或不是目录：${value}\n` +
      `第一个目录是主目录，紧随其后的目录作为同一工作区的附加目录。`,
  },
  helpText: {
    en:
      `Usage: dsh-tui|dst [command] [options] [path1 [path2 ...]] [prompt]\n\n` +
      `Commands:\n` +
      `  run / -p              Run one non-interactive DSH task (dst cli --help)\n` +
      `  cli <command>          Independent automation CLI and management commands\n` +
      `  dsh <argv...>          Forward native DSH arguments unchanged\n` +
      `  update                 Align the TUI, dsh engine and global launcher as one set\n` +
      `  migrate [agent]        Import conversations from claude-code/codex/omp/zcode/grok-build (--dry-run to preview)\n` +
      `  doctor                 Pre-flight environment checks (dsh/pnpm/profile/key)\n` +
      `  safe                   Safe mode: read-only diagnostics, inventory, repair guidance\n` +
      `  safe --rescue          Create/verify the clean rescue profile (starts it in a terminal)\n` +
      `  version                Show launcher and profile versions\n` +
      `  help                   Show this help\n\n` +
      `Options:\n` +
      `  --resume [id]          Resume the last (or the given) session\n` +
      `  -c, --continue         Same as --resume\n` +
      `  --no-dsh               First option only: skip the DSH host and its plugins (interactive)\n` +
      `  --backend <id>         Agent backend: dsh | claude | codex, built-in ACP presets\n` +
      `                         (acp-agy, acp-opencode, acp-gemini, acp-qwen, acp-pi),\n` +
      `                         custom ACP (~/.dsh-tui/acp-backends.json), or an installed plugin backend\n` +
      `                         (non-dsh backends: experimental)\n` +
      `  -- <prompt...>        Treat the remaining arguments as literal prompt text\n` +
      `  <path1|url>            Open this folder (or workspace URI) as the main directory\n` +
      `  [path2 ...]            Additional folders in the same workspace; collected only while\n` +
      `                         they are existing directories before the first prompt word or --\n\n` +
      `Passing path2+ syncs the workspace's folders to exactly [path1, path2, ...] (stored\n` +
      `folders not named are removed). A single folder or no folder keeps existing additional\n` +
      `folders. Folder arguments must be existing directories. A token is treated as a path\n` +
      `when it is absolute, starts with ~/, ./, or ../, or contains / or \\ without whitespace;\n` +
      `explicit missing or non-directory paths are rejected before launch. Any other token that\n` +
      `is not an existing directory — including a prompt phrase with whitespace such as\n` +
      `"fix src/index.ts" — starts the initial prompt, and everything after -- is literal prompt text.\n` +
      `Leading DSH options (e.g. --dump-config, --patch <path>) are forwarded unchanged.\n` +
      `Other arguments go to the app in \`dsh --profile ${PROFILE}\`.`,
    zh:
      `用法：dsh-tui|dst [命令] [选项] [路径1 [路径2 ...]] [提示词]\n\n` +
      `命令：\n` +
      `  run / -p              无界面运行单个 DSH 任务（dst cli --help）\n` +
      `  cli <命令>             独立自动化 CLI 与管理命令\n` +
      `  dsh <参数...>          原样转交官方 DSH CLI\n` +
      `  update                 一次对齐 TUI、dsh 引擎与全局启动器\n` +
      `  migrate [agent]        迁移 claude-code/codex/omp/zcode/grok-build 的对话（--dry-run 预览）\n` +
      `  doctor                 启动前环境诊断（dsh/pnpm/profile/密钥）\n` +
      `  safe                   安全模式：只读诊断、插件清单与修复指引\n` +
      `  safe --rescue          创建/校验干净的救援 profile（有终端时随即启动它）\n` +
      `  version                显示启动器与 profile 版本\n` +
      `  help                   显示本帮助\n\n` +
      `选项：\n` +
      `  --resume [id]          恢复上次（或指定 id 的）会话\n` +
      `  -c, --continue         同 --resume\n` +
      `  --no-dsh               放在首位：跳过 DSH 宿主和插件（仅交互启动）\n` +
      `  --backend <id>         Agent 后端：dsh | claude | codex、内置 ACP 预设\n` +
      `                         （acp-agy, acp-opencode, acp-gemini, acp-qwen, acp-pi）、\n` +
      `                         自定义 ACP（~/.dsh-tui/acp-backends.json）或已安装的插件后端\n` +
      `                         （非 dsh 后端均为实验性）\n` +
      `  -- <提示词...>         将剩余参数作为字面提示词\n` +
      `  <路径1|URL>            以该目录（或工作区 URI）作为主目录启动\n` +
      `  [路径2 ...]            同一工作区的附加目录；仅收集首个提示词或 -- 之前、\n` +
      `                         且确实已存在的目录\n\n` +
      `传入路径2 及以上时，会把该工作区的目录同步为恰好 [路径1, 路径2, ...]（命令中\n` +
      `未出现的已存附加目录会被移除）；只传一个目录或不传目录则保留已有附加目录。\n` +
      `目录参数必须是已存在的目录。绝对路径、以 ~/、./、../ 开头或包含 / 或 \\ 且不含空白的\n` +
      `参数按显式路径校验，不存在或不是目录会在启动前报错；其他不是已存在目录的参数（包括\n` +
      `含空白的提示词句如 "fix src/index.ts"）开始作为初始提示词；-- 之后的全部内容作为字面提示词。\n` +
      `前置 DSH 选项（如 --dump-config、--patch <路径>）原样转发。\n` +
      `其余参数交给 \`dsh --profile ${PROFILE}\` 中的应用。`,
  },
}
const msg = key => MSG[key][lang]

// 与包入口的 force-production-react 保持一致：工作区 NODE_ENV 不能启用
// React 开发构建的无界渲染插桩，调试须显式设置 DSH_TUI_REACT_DEV=1。
process.env.NODE_ENV = process.env.DSH_TUI_REACT_DEV === '1' ? 'development' : 'production'

const sameDir = (a, b) => {
  try {
    return realpathSync(resolve(a)) === realpathSync(resolve(b))
  } catch {
    return resolve(a) === resolve(b)
  }
}

// Workspace positional arguments: the first target may be a directory, absolute
// path, or workspace URI; immediately following directory arguments extend the
// same workspace's environment. Tilde forms are expanded for the check (and for
// `path1`, because the host cannot resolve `~` on its own); other spellings are
// kept for `DSH_TUI_WORKSPACE_TARGET` compatibility and expanded by the plugin.
const isWorkspaceUri = value => /^[a-z][a-z0-9+.-]*:\/\//iu.test(value)
const isTildeArgument = value => value === '~' || value.startsWith('~/') || value.startsWith('~\\')
const expandHomeArgument = value => {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}
const isExplicitPathArgument = value =>
  !isWorkspaceUri(value)
  && (isAbsolute(expandHomeArgument(value)) || /^~([/\\]|$)/u.test(value) || /^\.\.?([/\\]|$)/u.test(value)
    || (!/\s/u.test(value) && /[/\\]/u.test(value)))
const inspectWorkspaceDirectory = value => {
  try {
    return statSync(resolve(expandHomeArgument(value))).isDirectory() ? 'dir' : 'not-directory'
  } catch (error) {
    return error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? 'missing' : 'unreadable'
  }
}

const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
const profileDir = join(dshHome, 'profiles', PROFILE)
const profilePkgDir = join(profileDir, 'node_modules', '@deepseek-harness-tui', 'dsh-tui')
const profileBin = join(profilePkgDir, 'bin', 'dsh-tui.js')
const installedPkgPath = join(profilePkgDir, 'package.json')
const runningInsideProfile = sameDir(ownDir, profilePkgDir)
const rescueProfileDir = join(dshHome, 'profiles', RESCUE_PROFILE)
const rescueInstalledPkg = join(rescueProfileDir, 'node_modules', '@deepseek-harness-tui', 'dsh-tui', 'package.json')
// profile 层补丁文件：dsh 给**每个**新建 profile 都写它（默认只有注释与 `[]`），
// 并在 bundle 层之后把它组合进 profile（dsh-app-boot `loadProfile` →
// `composed.profile.patches`）。它与下面的 home 层是同一类隐藏面——见
// trivialPatchLayer 的判定理由。
const rescuePatchFile = join(rescueProfileDir, 'cordis.patch.yml')
// 上游 dsh 的 home 层：homePatches 排在 bundle 层与 profile 层**之后**，叠加到
// **每个** profile 上（dsh profile-boot → composeProfile）；且「存在但解析不了
// 或不是数组」的补丁文件按设计 fail loud（dsh-app-boot → loadOptionalPatches）。
// 启动器既不解析 YAML 也拿不到组合结果 → 该文件存在时「干净救援」不可证明。
const homePatchFile = join(dshHome, 'cordis.patch.yml')
// 救援目录里允许存在的条目：全是 dsh / pnpm 为这个 profile 生成的东西。
// 清理（半装、no-op 假成功）只在没有别的条目时进行——不静默删用户放进去的
// 文件：发现未知条目就拒绝，把名字与处置办法交给用户。
// 分成目录/文件两组是因为**形态也要校验**：只比顶层名字的话，「把 cordis.yml
// 做成目录再往里放东西」会被当成生成物一起删掉（复测 S6 实测）。
// `.dsh-module-fallback` 不是猜的：dsh 在**每次 profile 启动**时都会建
// `<profile>/.dsh-module-fallback/node_modules`（dsh-app-boot
// `healProfileModuleFallback` → mkdirSync(ownedModulesDir)），而「装坏了 →
// 启动过一次 → 再来救援」正是这条路径要处理的场景；不认它就会把自愈路径堵死，
// 用户按提示移走后下次启动又会被重新生成。
const GENERATED_DIR_ENTRIES = new Set(['node_modules', '.dsh-module-fallback'])
const GENERATED_FILE_ENTRIES = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'cordis.patch.yml',
  'cordis.yml',
])

// ─── 子命令：version / help ──────────────────────────────────────────────────
// 只认第一个参数，且在角色分支之前应答：两种角色都不经过委托与自举——
// `dsh-tui --help` 在没装 dsh、profile 残缺时也必须能出（否则求助命令
// 本身先触发一轮安装）。后续位置的同名字符串不截获，保持既有透传与
// 工作区目标嗅探行为不变。
const subcommand = process.argv[2]
if (subcommand === 'version' || subcommand === '--version' || subcommand === '-v') {
  const role = runningInsideProfile ? 'profile' : 'launcher'
  console.log(`${PACKAGE} ${ownVersion ?? 'unknown'} (${role})`)
  const profileVersion = readJson(installedPkgPath)?.version
  console.log(`profile: ${profileVersion ?? msg('notInstalled')}  ${profilePkgDir}`)
  process.exit(0)
}
if (subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
  console.log(msg('helpText'))
  process.exit(0)
}
// update 的参数判定先于自举、dsh 预检与 cliUpdate：求助与非法参数都不能
// 触发安装变更或开始升级（issue #2201）。
if (subcommand === 'update') {
  const updateArgs = process.argv.slice(3)
  if (updateArgs.some(arg => arg === 'help' || arg === '--help' || arg === '-h')) {
    console.log(msg('updateHelpText'))
    process.exit(0)
  }
  if (updateArgs.length > 0) {
    console.error(msg('updateUnknownArg')(updateArgs[0]))
    process.exit(2)
  }
}
// Help/version stay readable. Unknown engines in migrated/profile manifests
// are allowed; doctor exposes the uncertainty without breaking delegation.
if (subcommand !== 'doctor' && nodeSupported === false) {
  console.error(msg('nodeUnsupported'))
  process.exit(1)
}
// CLI is a separate, uncompiled application. Never bootstrap/render the TUI for
// automation. A migrated single-file launcher prefers the updated profile copy.
const cliInvocation = ['cli', 'run', '-p', '--print', 'session', 'models', 'skills', 'mcp', 'auth', 'capabilities', 'dsh'].includes(subcommand)
if (cliInvocation) {
  const profileEntry = join(profilePkgDir, 'cli', 'entry.mjs')
  const ownEntry = join(ownDir, 'cli', 'entry.mjs')
  const entry = existsSync(profileEntry) ? profileEntry : ownEntry
  if (!existsSync(entry)) {
    console.error('[dsh-tui] CLI_ENTRY_MISSING: update the profile or reinstall the package; no task was started.')
    process.exit(3)
  }
  const { main } = await import(pathToFileURL(entry).href)
  process.exit(await main(process.argv.slice(2)))
}
/**
 * The credential documents a read may consult, most authoritative first: the
 * active home's store, then the default `~/.dsh` store. A `DSH_HOME` override
 * moves the harness home, but a key the user stored where both READMEs name it
 * must keep counting as set instead of failing the doctor.
 * @param home - The DSH home directory that owns `.credentials.yaml`.
 * @returns Candidate file paths, most authoritative first.
 */
const credentialStoreFiles = home => {
  const active = join(home, '.credentials.yaml')
  const fallback = join(homedir(), '.dsh', '.credentials.yaml')
  return active === fallback ? [active] : [active, fallback]
}
/**
 * Whether any DSH credential store declares a reference by this name.
 *
 * The launcher stays dependency-free, so the YAML is read as text: only the
 * top-level `refs:` block maps reference names to stored secrets, and matching
 * the bare name anywhere else (grants, payloads) would false-positive. Reports
 * presence only — the value is never read, formatted, or printed. Mirrored by
 * the in-TUI `/doctor` in src/utils/credentials.ts; the two must not diverge.
 * @param home - The DSH home directory that holds `.credentials.yaml`.
 * @param name - Reference name to look for (e.g. `DEEPSEEK_API_KEY`).
 * @returns True when a `refs` entry with that name exists.
 */
const credentialRefDeclared = (home, name) => {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const pattern = new RegExp(`^[ \t]+${escaped}[ \t]*:`, 'mu')
  for (const file of credentialStoreFiles(home)) {
    try {
      const block = /^refs:[ \t]*\r?\n((?:[ \t]+\S.*(?:\r?\n|$))*)/mu.exec(readFileSync(file, 'utf8'))
      if (block !== null && pattern.test(block[1])) return true
    } catch {
      // An unreadable or absent store simply does not declare the ref.
    }
  }
  return false
}

const probeVersion = command => {
  const probe = spawnSync(...cmd(command, ['--version']), { stdio: 'pipe', encoding: 'utf8', ...shellOpt })
  if (probe.error || probe.status !== 0) return undefined
  // Only a version-shaped first line may be echoed; wrappers can print secrets.
  const output = String(probe.stdout ?? '')
  // The standalone POSIX installer accepts the same ASCII whitespace.
  const line = command === 'pnpm'
    ? output.replace(/^[\t-\r ]+|[\t-\r ]+$/g, '').split(/[\r\n]/, 1)[0]
    : output.trim().split('\n', 1)[0]
  return /^v?\d[\w.+-]*$/.test(line) ? line : '(version unreadable)'
}
const readPnpmStatus = () => {
  const version = probeVersion('pnpm')
  const parsed = /^v?(\d+)\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version ?? '')
  const supported = parsed !== null && Number(parsed[1]) >= MIN_INSTALL_PNPM_MAJOR
  const L = msg('doctorLabels')
  const detail = supported ? version : version === undefined ? L.pnpmMissing
    : parsed === null ? L.pnpmUnknown : L.pnpmUnsupported(version)
  return { supported, detail }
}

const launchInstallCommand = (pm, v) => pm === 'pnpm'
  ? `pnpm add -g --config.auto-install-peers=false ${PACKAGE}@${v}`
  : `npm install -g --legacy-peer-deps ${PACKAGE}@${v}`
const launcherPackageManager = root => /[\\/]global[\\/](?:v?\d+)[\\/]/u.test(root) ? 'pnpm' : 'npm'
const isInstalledLauncher = root => /[\\/]node_modules[\\/]/u.test(root)
const declaredBundlePatches = (pkgRoot, pkg) => {
  const raw = pkg?.dsh?.bundle?.patch
  if (raw === undefined) return []
  const list = typeof raw === 'string'
    ? [raw]
    : Array.isArray(raw) && raw.every(entry => typeof entry === 'string')
      ? raw
      : undefined
  if (list === undefined) return undefined
  const rootResolved = resolve(pkgRoot)
  const rootPrefix = rootResolved.endsWith(sep) ? rootResolved : `${rootResolved}${sep}`
  const seen = new Set()
  const paths = []
  for (const entry of list) {
    const trimmed = entry.trim()
    if (trimmed === '' || isAbsolute(trimmed)) return undefined
    const resolved = resolve(rootResolved, trimmed)
    if (!resolved.startsWith(rootPrefix)) return undefined
    const rel = relative(rootResolved, resolved)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return undefined
    if (!seen.has(rel)) {
      seen.add(rel)
      paths.push(rel)
    }
  }
  return paths
}
const readFileInfo = file => {
  try {
    return { bytes: readFileSync(file), mtimeMs: statSync(file).mtimeMs }
  } catch {
    return undefined
  }
}
/**
 * Compare launcher and profile files when both manifests report the same
 * version: an older npm `/update` replaced only `bin/dsh-tui.js` and
 * `package.json`, leaving `cordis.patch.yml` stale (issue #2218).
 *
 * Equal versions do not prove which copy is stale. Only report the launcher
 * as the stale side when its file is missing or older; a newer/equal launcher
 * file is reported as a profile-side issue so the startup bridge never
 * overwrites a current global copy with a stale profile one.
 *
 * @param {string} ownRoot - Launcher package root.
 * @param {any} ownPkg - Parsed launcher package.json.
 * @param {string} profileRoot - Profile package root.
 * @param {any} profilePkg - Parsed profile package.json.
 * @param {{ checkBin?: boolean }} [options] - Whether to compare bin/dsh-tui.js.
 * @returns {{ side: 'launcher' | 'profile', reason: 'missing' | 'stale' | 'unknown', file: string } | undefined}
 */
const findLauncherSyncIssue = (ownRoot, ownPkg, profileRoot, profilePkg, { checkBin = true } = {}) => {
  const profilePatches = declaredBundlePatches(profileRoot, profilePkg)
  const ownPatches = declaredBundlePatches(ownRoot, ownPkg)
  const patchList = profilePatches !== undefined && profilePatches.length > 0
    ? profilePatches
    : existsSync(join(profileRoot, 'cordis.patch.yml'))
      ? ['cordis.patch.yml']
      : []
  for (const rel of patchList) {
    const file = rel.replaceAll('\\', '/')
    const profile = readFileInfo(join(profileRoot, rel))
    if (profile === undefined || profile.bytes.length === 0) {
      return { side: 'profile', reason: 'missing', file }
    }
    const own = readFileInfo(join(ownRoot, rel))
    if (own === undefined || own.bytes.length === 0) return { side: 'launcher', reason: 'missing', file }
    if (own.bytes.equals(profile.bytes)) continue
    if (own.mtimeMs > profile.mtimeMs) return { side: 'profile', reason: 'stale', file }
    if (own.mtimeMs < profile.mtimeMs) return { side: 'launcher', reason: 'stale', file }
    return { side: 'profile', reason: 'unknown', file }
  }
  if (ownPatches !== undefined) {
    for (const rel of ownPatches) {
      const own = readFileInfo(join(ownRoot, rel))
      if (own === undefined || own.bytes.length === 0) {
        return { side: 'launcher', reason: 'missing', file: rel.replaceAll('\\', '/') }
      }
    }
  }
  if (checkBin) {
    const file = 'bin/dsh-tui.js'
    const profile = readFileInfo(join(profileRoot, file))
    if (profile !== undefined) {
      if (profile.bytes.length === 0) return { side: 'profile', reason: 'missing', file }
      const own = readFileInfo(join(ownRoot, file))
      if (own === undefined || own.bytes.length === 0) return { side: 'launcher', reason: 'missing', file }
      if (!own.bytes.equals(profile.bytes)) {
        if (own.mtimeMs > profile.mtimeMs) return { side: 'profile', reason: 'stale', file }
        if (own.mtimeMs < profile.mtimeMs) return { side: 'launcher', reason: 'stale', file }
        return { side: 'profile', reason: 'unknown', file }
      }
    }
  }
  return undefined
}

// ─── doctor 检查逻辑（doctor 子命令与 safe 会话共用）──────────────────────────
// 版本探针白名单回显、密钥只报状态；Node/dsh 的硬失败语义保持。
// pnpm 行报告安装能力，不能阻止已安装的会话运行。safe 复用同一检查。
const runDoctorChecks = () => {
  const L = msg('doctorLabels')
  const lines = []
  let hardFailure = false
  const report = (ok, label, detail) => lines.push(`${ok ? '✓' : '✗'} ${label}: ${detail}`)
  lines.push(`dsh-tui doctor · ${PACKAGE} ${ownVersion ?? 'unknown'}`)
  report(nodeSupported === true, 'node', nodeSupported === true
    ? `${process.version} · ${process.platform} ${process.arch}`
    : msg(nodeSupported === false ? 'nodeUnsupported' : 'nodeUnknown'))
  if (nodeSupported !== true) hardFailure = true
  const dshVersion = probeVersion('dsh')
  if (dshVersion === undefined) {
    hardFailure = true
    report(false, 'dsh', L.dshMissing)
  } else {
    report(true, 'dsh', dshVersion)
  }
  const pnpm = readPnpmStatus()
  report(pnpm.supported, 'pnpm', pnpm.detail)
  const profilePkg = readJson(installedPkgPath)
  const profileVersion = profilePkg?.version
  if (profileVersion === undefined) {
    report(false, 'profile', `${L.profileMissing}  (${profileDir})`)
  } else {
    report(true, 'profile', `${profileVersion}  (${profileDir})`)
    if (ownVersion !== undefined && !runningInsideProfile) {
      if (profileVersion === ownVersion) {
        if (!isInstalledLauncher(ownDir)) {
          report(true, 'launcher ↔ profile', L.aligned)
        } else {
          const syncIssue = findLauncherSyncIssue(ownDir, ownPackage, profilePkgDir, profilePkg)
          if (syncIssue === undefined) {
            report(true, 'launcher ↔ profile', L.aligned)
          } else if (syncIssue.side === 'profile') {
            report(false, 'launcher ↔ profile', syncIssue.reason === 'missing'
              ? L.profileFileMissing(syncIssue.file, profileVersion)
              : syncIssue.reason === 'stale'
                ? L.profileFileStale(syncIssue.file, profileVersion)
                : L.filesDifferUnknown(syncIssue.file, profileVersion))
          } else {
            report(false, 'launcher ↔ profile', L.launcherFilesOutOfSync(
              syncIssue.file, profileVersion, launcherPackageManager(ownDir)))
          }
        }
      } else if (isVersionNewer(profileVersion, ownVersion)) {
        report(false, 'launcher ↔ profile', L.profileNewer(profileVersion))
      } else {
        report(false, 'launcher ↔ profile', L.profileOlder(ownVersion))
      }
    }
  }
  // truthiness 而非 !== undefined：空字符串的 key 同样发不了请求。TUI 内
  // /doctor（channel.doctorInfo）用同一判定——两个 doctor 不许分叉。
  // 只看环境变量会误报：dsh 在启动时才把凭据库里的 ref 解析进会话，而
  // doctor 跑在 dsh 之前，此时环境变量通常仍是空的。
  const keyFromEnv = Boolean(process.env.DEEPSEEK_API_KEY)
  const keyFromStore = credentialRefDeclared(dshHome, 'DEEPSEEK_API_KEY')
  report(
    keyFromEnv || keyFromStore,
    'DEEPSEEK_API_KEY',
    keyFromEnv ? L.keySetEnv : keyFromStore ? L.keySetStore : L.keyMissing,
  )
  // `~/.dsh-tui/cordis.yml` 是裸组合（`dsh --config cordis.yml`）时代的用户根
  // 配置：profile 安装不使用它，全包也没有任何代码读它——缺席是常态，不是故障。
  // 恒报 ✗ 会把旁边唯一有意义的 profile 补丁一起变成噪音（用户会去创建这个对
  // 功能毫无影响的文件）。只在用户确实留了它时列出。
  const legacyConfig = join(homedir(), '.dsh-tui', 'cordis.yml')
  if (existsSync(legacyConfig)) report(true, 'config', legacyConfig)
  const profileConfig = join(profileDir, 'cordis.patch.yml')
  report(existsSync(profileConfig), 'config', `${profileConfig}${existsSync(profileConfig) ? '' : `  ${L.missing}`}`)
  return { hardFailure, lines }
}
// ─── safe 会话支撑（清单解析与报告渲染，交互/非交互共用）──────────────────────
// Packages that profile repair and rescue must never remove.
const PROTECTED_PLUGINS = new Set(['@deepseek-ai/dsh-base', PACKAGE])
// dir 参数供救援 profile 复用同一套解析规则（两处 manifest 契约不许分叉）。
const readProfileInventory = (dir = profileDir) => {
  const pkg = readJson(join(dir, 'package.json'))
  if (pkg === undefined || typeof pkg !== 'object') return { error: 'missing' }
  const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles.filter(x => typeof x === 'string') : undefined
  const deps = pkg?.dependencies && typeof pkg.dependencies === 'object' && !Array.isArray(pkg.dependencies)
    ? Object.keys(pkg.dependencies)
    : undefined
  if (bundles === undefined || deps === undefined) return { error: 'fields' }
  return { bundles, deps }
}
const renderInventory = lines => {
  const L = msg('safeMenuLabels')
  const G = msg('safeGuideLabels')
  const inv = readProfileInventory()
  if (inv.error) {
    lines.push(msg('safeListUnreadable')(inv.error === 'missing' ? G.missingReason : G.fieldsReason))
    return
  }
  lines.push(L.bundlesHeader)
  for (const b of inv.bundles) lines.push(`  · ${b}  (${L.builtin})`)
  lines.push(L.depsHeader)
  for (const d of inv.deps) lines.push(`  · ${d}  (${PROTECTED_PLUGINS.has(d) ? L.builtin : L.third})`)
}
const renderGuide = lines => {
  const L = msg('safeGuideLabels')
  lines.push(msg('safeGuideIntro'))
  const inv = readProfileInventory()
  const third = inv.error ? [] : inv.deps.filter(d => !PROTECTED_PLUGINS.has(d))
  if (third.length > 0) {
    lines.push(L.uninstallThird)
    for (const d of third) lines.push(`  dsh plugin --profile ${PROFILE} remove ${d}`)
  } else {
    lines.push(L.nothingThird)
  }
  lines.push(L.reinstallTui)
  lines.push(`  dsh plugin --profile ${PROFILE} add ${PACKAGE}@${L.versionPlaceholder}`)
  lines.push(L.diagnostics)
  lines.push(`  dsh-tui doctor`)
  lines.push(L.globalUpgrade)
  lines.push(`  npm install -g --legacy-peer-deps ${PACKAGE}@${L.versionPlaceholder}`)
  lines.push(L.rescueProfile)
  lines.push(`  dsh plugin --profile ${RESCUE_PROFILE} add ${PACKAGE}@${L.versionPlaceholder}`)
  lines.push(`  dsh --profile ${RESCUE_PROFILE}`)
  // home 层是救援唯一的隐藏前置：该文件叠加到每个 profile 上，出问题时
  // 连救援一起起不来。指引先说清，用户不会把救援失败误判成救援本身坏了。
  if (existsSync(homePatchFile)) lines.push(L.homePatch(homePatchFile))
}
const renderSafeReport = extraLines => {
  const lines = []
  lines.push(msg('safeTitle')(runningInsideProfile ? 'profile' : 'launcher'))
  for (const l of extraLines ?? []) lines.push(l)
  const { lines: doctorLines } = runDoctorChecks()
  for (const l of doctorLines) lines.push(l)
  renderInventory(lines)
  renderGuide(lines)
  return lines
}
// ─── 子命令：doctor ──────────────────────────────────────────────────────────
// 启动前环境诊断——针对「TUI 起不来」的故障域（装不上、update 后版本不
// 同步、密钥没配），与 TUI 内 /doctor 的会话内诊断互补。零 lib 依赖、
// 不委托、不自举：profile 残缺时它必须还能跑。密钥红线：只报告是否已
// 设置，绝不输出值。Node 不兼容/无法判断或 dsh 缺失记为硬失败（其余检查照常打印后再
// 以退出码 1 收束）。
if (subcommand === 'doctor') {
  const { hardFailure, lines } = runDoctorChecks()
  for (const line of lines) console.log(line)
  process.exit(hardFailure ? 1 : 0)
}

const forwardExit = child => {
  child.on('error', err => {
    console.error(msg('launchFailed')(err))
    process.exit(1)
  })
  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal)
    } else {
      if (code !== null && code !== 0) console.error(msg('profileExited')(code))
      process.exit(code ?? 0)
    }
  })
}

// ─── dsh 会话结果模型（fallback 与 safe 重试共用）─────────────────────────────
// 统一表示子进程结局；不在此处做任何退出决定——退出权在调用者（首启结算
// 或 safe 菜单）。Windows 经 cmd()/shell:true 启动（见 cmd 注释），壳层
// 观察到的 signal 不保证等同内部 dsh 的中断语义：判定一律只看数值 code，
// Do not infer a signal from the numeric exit code.
const startDshSession = (dshArgs, profile = PROFILE, baseEnv = process.env, pkgDir = ownDir) =>
  new Promise(resolve => {
    const env = withCompileCache(pkgDir === ownDir ? baseEnv : withGuideSkillDir(baseEnv, pkgDir))
    const child = spawn(...cmd('dsh', ['--profile', profile, ...dshArgs]), {
      stdio: 'inherit',
      env: withGuideSkillDir(env),
      ...shellOpt,
    })
    child.on('error', err => resolve({ kind: 'error', error: err }))
    child.on('exit', (code, signal) => {
      if (signal) resolve({ kind: 'signal', signal })
      else resolve({ kind: 'exit', code: code ?? 0 })
    })
  })

// entry 子进程的 Node 编译缓存：纯 env 注入，替身进程继承。用户显式设过
// `NODE_COMPILE_CACHE`（含空串）不覆盖。
// 路径沿用 `join(homedir(), '.dsh-tui', …)` 写法，**不要**抽成共用的模块级常量：
// verify-safe-mode.mjs 把 readLastRunRecord 至「TTY 判定」注释之间的源码切进只注入
// 少数全局的 vm 沙箱，区间内引用的外部常量会是 `undefined`，套件静默转红。
// （别把那两处切片标记原文抄进注释：会让脚本的 indexOf 提前命中。）
const withCompileCache = env => {
  if (env.NODE_COMPILE_CACHE !== undefined) return env
  const cacheDir = join(homedir(), '.dsh-tui', 'compile-cache')
  try {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
  } catch {
    return env
  }
  return { ...env, NODE_COMPILE_CACHE: cacheDir }
}

// 本包自己的入口：`node <入口> <应用参数>`。结果模型与 startDshSession 相同。
const startEntrySession = (entry, appArgs, env = process.env) =>
  new Promise(resolve => {
    const child = spawn(process.execPath, [entry, ...appArgs], { stdio: 'inherit', env: withCompileCache(env) })
    child.on('error', err => resolve({ kind: 'error', error: err }))
    child.on('exit', (code, signal) => {
      if (signal) resolve({ kind: 'signal', signal })
      else resolve({ kind: 'exit', code: code ?? 0 })
    })
  })

// 救援子进程的环境：显式构造，而不是把宿主 process.env 原样交给它。救援的
// 语义是「干净冷启动」，而启动器自己写进 process.env 的会话控制变量会把刚
// 崩掉的主 profile 的会话 id / 工作区目标带进救援——救援 profile 里并不存在
// 那个会话，dsh 会在恢复时再报一次错，正好污染最该干净的通道。其余宿主变量
// （PATH / DSH_HOME / 凭据…）是救援能工作的前提，照常继承。
// home 层补丁不在此列：它由 createRescueProfile 的干净性门禁单独把关。
const RESCUE_DROPPED_ENV = ['DSH_TUI_RESUME_SESSION', 'DSH_TUI_RESUME_BACKEND', 'DSH_TUI_WORKSPACE_TARGET', 'DSH_TUI_EXTRA_WORKSPACES']
const rescueEnv = () => {
  const env = { ...process.env }
  for (const key of RESCUE_DROPPED_ENV) delete env[key]
  return env
}

// ─── 最后运行记录 ────────────────────────────────────────────────────────────
// TUI 把 {backendId,sessionId,cwd,attemptId} 写进 ~/.dsh-tui/last-run.json
// （boot 写一次，退出时刷新，见 src/update.ts 的 writeLastRunRecord）。
// 内核切换后本进程的 env 仍是原内核，安全模式重试若按 env 去读 resume.txt
// 或其他后端偏好，会回到原内核，甚至拿 DSH 的会话 id 跨后端恢复；所以
// 本次启动之后写下的记录优先。
const readLastRunRecord = () => {
  try {
    const parsed = JSON.parse(readFileSync(join(homedir(), '.dsh-tui', 'last-run.json'), 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return undefined
    if (!isBackendIdSyntax(parsed.backendId)) return undefined
    if (typeof parsed.sessionId !== 'string' || typeof parsed.cwd !== 'string' || typeof parsed.attemptId !== 'string') return undefined
    if (typeof parsed.updatedAt !== 'number' || !Number.isFinite(parsed.updatedAt)) return undefined
    return parsed
  } catch {
    return undefined
  }
}
// 记录 → 重试 env：DSH_TUI_BACKEND 与一次性的 DSH_TUI_BACKEND_HANDOFF（后者
// 压过 Config 行）都设成记录里的内核；记录有可恢复的会话 id 才设
// DSH_TUI_RESUME_SESSION，否则删掉继承来的值，在该内核上冷启动。
// DSH_TUI_RESUME_BACKEND 记下这个 id 是**从哪个内核读来的**：记录里的内核可能
// 已经不在注册表里，boot 会回落 dsh，届时这个 id 必须被撤销而不是交给 dsh
// （见 src/kernelPrefs.ts 的 resolveResumeTarget）。
const envFromLastRun = record => {
  const env = { ...process.env }
  env.DSH_TUI_BACKEND = record.backendId
  env.DSH_TUI_BACKEND_HANDOFF = record.backendId
  // 首启已消费的附加目录只属于那一次启动；重试若继续透传，会把用户后来在
  // TUI 里编辑过的目录列表覆盖回启动时的旧列表。
  delete env.DSH_TUI_EXTRA_WORKSPACES
  if (typeof record.sessionId === 'string' && record.sessionId.trim() !== '') {
    env.DSH_TUI_RESUME_SESSION = record.sessionId
    env.DSH_TUI_RESUME_BACKEND = record.backendId
  } else {
    delete env.DSH_TUI_RESUME_SESSION
    delete env.DSH_TUI_RESUME_BACKEND
  }
  return env
}
// 首次 spawn 前记下的时刻：updatedAt 不早于它的记录是本次启动的 TUI 写的，
// 更早的是上一次启动留下的。
let launchChain = null
const noteLaunchChain = () => {
  launchChain = { startedAt: Date.now() }
}

// 非 DSH 内核的上次会话来自各自 backends/<id>/prefs.json 的 lastSession。
const readBackendLastSession = backendId => {
  try {
    const prefs = JSON.parse(readFileSync(join(homedir(), '.dsh-tui', 'backends', backendId, 'prefs.json'), 'utf8'))
    return typeof prefs?.lastSession === 'string' ? prefs.lastSession.trim() : ''
  } catch {
    return ''
  }
}

// env 里的后端选择：先按 boot 侧 parseBackendId 的规则**归一**（trim + 小写）再判定。
// 拿原始值判定会让两侧分歧：`DSH_TUI_BACKEND=Codex` 时 boot 归一后起 codex，启动器
// 却当它没命中而读 dsh 的 resume.txt——codex 便拿着 DSH 的会话 id 去恢复（必报错）。
// 归一后 `dsh` 与非法/空值同样走 resume.txt 分支。
const backendChoiceFromEnv = () => {
  const raw = process.env.DSH_TUI_BACKEND
  if (typeof raw !== 'string') return undefined
  const id = raw.trim().toLowerCase()
  return isBackendIdSyntax(id) && id !== 'dsh' ? id : undefined
}

// 安全模式重试标记（与 src/kernelPrefs.ts 的 RESUME_RETRY_ENV 同一个字面量）：重试
// 的目标派生自 last-run.json，而记录里的内核可能已经不在注册表里、boot 会回落 dsh
// 并撤销这个目标。重试是用户最后的退路，所以带这个标记的那次启动撤销后降级为告警 +
// 冷启动，而不是报错退出。一次性：boot 读到即从 process.env 删除，不传给子进程。
const RESUME_RETRY_ENV = 'DSH_TUI_RESUME_RETRY'

// 安全模式「重试正常启动」的环境（菜单选项 1，首启 fallback 与 `safe` 共用）：
//   1. 本次启动之后写下的最后运行记录：崩溃时实际在跑的内核与会话，压过
//      env 里的 --resume（内核切换是用户更新的选择）。
//   2. 没有这样的记录（崩得太早，或旧版本不写）：env 里已有
//      DSH_TUI_RESUME_SESSION 就照用；否则按 env 的后端读它的上次会话
//      （resume.txt 或对应后端偏好文件），读不到就冷启动。
// 三条分支派生出来的目标都带上 RESUME_RETRY_ENV：它们是"回到崩溃前"的重试，撤销
// 只能降级为冷启动，不能把用户最后的退路一起关掉。
const resumeEnvForRetry = () => ({ ...resumeEnvForRetryTarget(), [RESUME_RETRY_ENV]: '1' })
const resumeEnvForRetryTarget = () => {
  const chain = launchChain
  const record = readLastRunRecord()
  if (record !== undefined && chain !== null && record.updatedAt >= chain.startedAt) {
    return envFromLastRun(record)
  }
  if (process.env.DSH_TUI_RESUME_SESSION !== undefined) return process.env
  let target = ''
  // 与裸 --resume 同理：这两个目标都是**派生**的，来源内核要一并记下，boot 回落
  // 到别的内核时才撤得掉（显式 marker 走上面那条 return，不带来源）。
  let source = 'dsh'
  const backendChoice = backendChoiceFromEnv()
  if (backendChoice !== undefined) {
    target = readBackendLastSession(backendChoice)
    source = backendChoice
  } else {
    try {
      target = readFileSync(join(homedir(), '.dsh-tui', 'resume.txt'), 'utf8').trim()
    } catch {
      // 没有历史会话可恢复——静默冷启动。
    }
  }
  return target === ''
    ? process.env
    : { ...process.env, DSH_TUI_RESUME_SESSION: target, DSH_TUI_RESUME_BACKEND: source }
}

// TTY 判定：询问与菜单都要求 stdin/stdout 均可交互（readline 需要 stdin，
// 菜单可读需要 stdout）；任一非 TTY（脚本/管道/headless 宿主）走降级。
const isInteractive = () => Boolean(process.stdin.isTTY && process.stdout.isTTY)

// 子进程异常退出后终端可能停在脏状态（alt-screen/鼠标/隐藏光标——清理
// 责任在 TUI 的 ink 退出路径，不保证完成）。进入询问/菜单前做最小恢复，
// Reset the screen, mouse, focus reporting and bracketed paste before readline.
const restoreTerminalMinimal = () => {
  process.stdout.write('\x1b[?1049l\x1b[?1000l\x1b[?1006l\x1b[?1004l\x1b[?2004l\x1b[?25h')
}

const askSafeEntry = async pendingExitCode => {
  restoreTerminalMinimal()
  const readline = (await import('node:readline/promises')).default
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  let cancelled = false
  rl.on('SIGINT', () => { cancelled = true; rl.close() })
  // 与 runSafeSession.askChoice 同款 close 竞速：接口 close（上方 SIGINT
  // 处理器主动 close，或 TTY 的 Ctrl+D/EOF）时 question 可能永不结算——
  // 裸 await 会让 fallback 询问挂死（PTY 实测 Ctrl+C 下顶层 await 以退出
  // 码 13 异常中止）。close 一律按取消：Ctrl+C/Ctrl+D/EOF
  // 等价拒绝（按原退出码收束）。
  let answer
  try {
    answer = await Promise.race([
      rl.question(msg('safeAsk')(pendingExitCode)),
      new Promise((_, reject) => rl.once('close', () => reject(new Error('closed')))),
    ])
  } catch { cancelled = true }
  try { rl.close() } catch { /* 已关闭 */ }
  if (cancelled || answer === undefined) return false
  const a = answer.trim().toLowerCase()
  return a === '' || a === 'y' || a === 'yes'
}

const runSafeSession = async ({ pendingExitCode = 0, retryDsh, extraLines, rescueFirst = false } = {}) => {
  const L = msg('safeMenuLabels')
  let exitCode = pendingExitCode
  const readline = (await import('node:readline/promises')).default
  const doctorLines = () => runDoctorChecks().lines
  // 询问态跨问句共享：cancelled 只由用户中断（SIGINT/EOF）置位。handingOff
  // 在重试交接期置位；当前流程有效选择返回时接口已关闭，SIGINT/close 两处
  // handingOff 守卫实际不可达，属防御性——防未来流程中接口存活跨入交接期
  // 时，主动交接被误记为用户取消。
  const state = { cancelled: false, handingOff: false }
  const printMenu = () => {
    // 回到菜单前先恢复终端：选项 1/5 启动的子进程可能带着备用屏/隐藏光标
    // 异常退出（TUI 的 ink 退出路径不保证跑完，父进程又是非零退出），不恢复
    // 就是「菜单与诊断一起看不见」——用户最需要看诊断的时刻恰好黑屏。
    restoreTerminalMinimal()
    console.log(msg('safeTitle')(runningInsideProfile ? 'profile' : 'launcher'))
    for (const l of extraLines ?? []) console.log(l)
    for (const l of doctorLines()) console.log(l)
    console.log(`  1) ${L.retry}`)
    console.log(`  2) ${L.doctor}`)
    console.log(`  3) ${L.inventory}`)
    console.log(`  4) ${L.guide}`)
    console.log(`  5) ${L.rescue}`)
    console.log(`  6) ${L.exit(exitCode)}`)
  }
  const askChoice = async () => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    rl.on('SIGINT', () => { if (!state.handingOff) { state.cancelled = true; rl.close() } })
    // readline/promises 的 question 在接口 close（EOF/Ctrl+D，或上方 SIGINT
    // 处理器主动 close）时 promise 永不结算（Node v24 实测）——裸 await 会
    // 挂死。与 close 事件竞速，close 一律按用户取消收束。
    let value
    try {
      value = await Promise.race([
        rl.question(L.prompt),
        new Promise((_, reject) => rl.once('close', () => reject(new Error('closed')))),
      ])
    } catch { state.cancelled = true }
    if (!state.cancelled && !state.handingOff) { try { rl.close() } catch { /* 已关闭 */ } }
    return { cancelled: state.cancelled || value === undefined, value: String(value ?? '').trim() }
  }
  // 重试结果结算（重放与冷启动两来源共用）：exit 0 → 返回 0 收束会话；
  // 非零 exit → 更新退出码、保留 profileExited 诊断回菜单；signal → 提示
  // 后回菜单；error → launchFailed 后回菜单。返回 null 表示回菜单，菜单内
  // 不自动重试（防死循环：询问只发生在外层首次非零退出）。
  const settleRetry = result => {
    if (result.kind === 'exit') {
      if (result.code === 0) return 0
      exitCode = result.code
      console.error(msg('profileExited')(result.code))
      return null
    }
    if (result.kind === 'signal') {
      console.error(msg('safeRetrySignaled')(result.signal))
      return null
    }
    console.error(msg('launchFailed')(result.error))
    return null
  }
  // 无效输入重提示上限 3 次，之后重印完整菜单继续等待；有效选择后计数重置。
  const INVALID_LIMIT = 3
  // `safe --rescue`：进菜单前先执行一次救援动作（与选项 5 同一实现）。
  if (rescueFirst) {
    state.handingOff = true
    const result = await runRescue()
    state.handingOff = false
    if (result !== null) {
      const settled = settleRetry(result)
      if (settled !== null) return settled
    }
  }
  for (;;) {
    printMenu()
    let invalid = 0
    let choice = ''
    for (;;) {
      const { cancelled, value } = await askChoice()
      if (cancelled) { choice = '6'; break }
      if (['1', '2', '3', '4', '5', '6'].includes(value)) { choice = value; break }
      invalid++
      if (invalid >= INVALID_LIMIT) break
      console.log(L.invalid)
    }
    if (choice === '') continue // 达无效上限：重印菜单继续等待（计数随轮重置）
    if (choice === '1') {
      // 分支开头区分来源提示：replay = fallback 携带的首启规范化 args 重放；
      // cold start = 手动入口无已规范化 args，按空参数冷启动。
      const replay = typeof retryDsh === 'function'
      console.log(L.retry + (replay ? L.replaySource : L.coldStartSource))
      // Both retry paths require a ready profile; neither bootstraps it.
      if (!profileReady()) { console.error(msg('safeListUnreadable')(msg('safeGuideLabels').notReadyReason)); continue }
      state.handingOff = true // 主动交接：此刻起的中断不算用户取消
      const settled = settleRetry(replay ? await retryDsh() : await startDshSession([]))
      state.handingOff = false
      if (settled !== null) return settled
      continue
    }
    if (choice === '2') { for (const l of doctorLines()) console.log(l); continue }
    if (choice === '3') { const lines = []; renderInventory(lines); for (const l of lines) console.log(l); continue }
    if (choice === '4') { const lines = []; renderGuide(lines); for (const l of lines) console.log(l); continue }
    if (choice === '5') {
      // 救援动作（最小可用）：先展示 doctor 诊断（决策依据），再创建/复用
      // 空白救援 profile 并干净启动。被干净性门禁拒绝或创建失败时回菜单并
      // 打印原因；启动结果与重试同一结算语义（exit 0 结束会话，其余回菜单）。
      state.handingOff = true
      const result = await runRescue()
      state.handingOff = false
      if (result === null) continue
      const settled = settleRetry(result)
      if (settled !== null) return settled
      continue
    }
    return exitCode
  }
}

// 救援动作本体（菜单选项 5、`safe --rescue` 与首启后的显式救援共用）：
// 先给 doctor 诊断，再门禁 + 创建/复用，成功才用显式构造的环境启动。
// 返回子进程结果；被门禁拒绝或创建失败返回 null（原因已就地打印）。
const runRescue = async () => {
  for (const l of runDoctorChecks().lines) console.log(l)
  const created = createRescueProfile()
  if (created.kind !== 'created' && created.kind !== 'exists') {
    for (const l of created.lines) console.error(l)
    return null
  }
  console.log(created.kind === 'exists' ? msg('safeRescueExists') : msg('safeRescueCreated'))
  return startDshSession([], RESCUE_PROFILE, rescueEnv())
}

// profile 层补丁文件的判定：dsh 自己给每个新建 profile 生成的文件形如
// 「注释 + `[]`」，那是「没有补丁层」；除此以外的任何内容都不可证明干净。
// 这里不做 YAML 解析，只做一件事：剥掉 `#` 注释行后看剩下什么——`[]`/空
// 才算无补丁层，其余（含解析不了的残缺内容）一律拒绝。方向是 fail-closed：
// 判错只会多拒一次，不会放过一个带有条目的层。
// 与 home 层的差别是有意的：home 层只要存在就拒绝（它是用户手写的、只在这台
// 机器上生效的偏好层），而 profile 层是 dsh 每次新建 profile 都会写的默认
// 文件——按存在即拒绝会让救援在第一次创建后就永久不可用。
const trivialPatchLayer = path => {
  if (!existsSync(path)) return true
  try {
    const body = readFileSync(path, 'utf8')
      .split('\n')
      .map(line => line.replace(/#.*$/u, '').trim())
      .join('')
    return body === '' || body === '[]'
  } catch {
    return false
  }
}
// 救援目录里除「dsh/pnpm 生成物」之外的条目：名字不在白名单、或形态不符
// （该是目录的成了文件、该是文件的成了目录或链接）都算未知条目；读不到目录时
// 同样按未知处理。只查顶层——不递归枚举 `node_modules` 里的内容（那是过度
// 设计，而 dsh 自己也在里面放链接）；这些目录**内部**的内容会随目录一起删掉，
// README 已按这个口径写明。
const rescueDirStrays = () => {
  try {
    const strays = []
    for (const entry of readdirSync(rescueProfileDir, { withFileTypes: true })) {
      if (GENERATED_DIR_ENTRIES.has(entry.name)) {
        if (!entry.isDirectory()) strays.push(`${entry.name} (expected a directory)`)
      } else if (GENERATED_FILE_ENTRIES.has(entry.name)) {
        if (!entry.isFile()) strays.push(`${entry.name} (expected a file)`)
      } else {
        strays.push(entry.name)
      }
    }
    return strays
  } catch {
    return ['<unreadable>']
  }
}
/**
 * Remove the half-installed rescue profile.
 *
 * Only called once the directory is known to hold nothing but generated files
 * (see `rescueDirStrays`) or right after this function created it. A failure
 * (EBUSY/EPERM — Windows indexers and AV hold directory handles briefly) is
 * returned for the caller to report instead of throwing a stack: the direction
 * stays fail-closed, the message stays readable.
 * @returns The error, or undefined on success.
 */
const removeRescueDir = () => {
  try {
    rmSync(rescueProfileDir, { recursive: true, force: true })
    return undefined
  } catch (error) {
    return error
  }
}

// 救援 profile 的干净性判定：
//   absent       目录不存在 → 可创建
//   unrecognized 目录存在但不是可识别 profile → 拒绝（绝不能往里装）
//   unclean      根 manifest 声明了第三方插件 → 拒绝（启动它就不干净）
//   patched      自带补丁层里有条目 → 拒绝（与 home 层同款：组合结果不可证明）
//   clean        只含受保护插件且无补丁条目 → 可安装/可复用
// 根 manifest 只覆盖「装了什么插件」这一维；补丁层是另一维，两者都要过。
const rescueProfileState = () => {
  if (!existsSync(rescueProfileDir)) return { state: 'absent' }
  const inv = readProfileInventory(rescueProfileDir)
  if (inv.error) return { state: 'unrecognized' }
  const extras = [...inv.bundles, ...inv.deps].filter(name => !PROTECTED_PLUGINS.has(name))
  if (extras.length > 0) return { state: 'unclean', extras }
  if (!trivialPatchLayer(rescuePatchFile)) return { state: 'patched' }
  return { state: 'clean' }
}

/**
 * Create or reuse the blank rescue profile.
 *
 * The rescue is only allowed to start when it can be *proven* clean, so every
 * refusal path returns `lines` for the caller to print instead of writing:
 *   - the home-level patch layer exists → it applies over every profile and
 *     this launcher cannot parse or compose it (see `homePatchFile`);
 *   - the profile directory exists but carries no valid root manifest → it may
 *     belong to something else, and `dsh plugin add` into it would mutate that;
 *   - the existing profile declares third-party plugins → starting it is not a
 *     clean start;
 *   - the profile's own patch layer carries entries, or the directory holds
 *     files this launcher did not generate → same reason, and removing them
 *     would destroy user data.
 * @returns `{ kind: 'created' | 'exists' }`, or `{ kind: 'failed', lines }`.
 */
const createRescueProfile = () => {
  if (existsSync(homePatchFile)) return { kind: 'failed', lines: [msg('safeRescueHomePatch')(homePatchFile)] }
  const state = rescueProfileState()
  if (state.state === 'unrecognized') return { kind: 'failed', lines: [msg('safeRescueUnrecognized')(rescueProfileDir)] }
  if (state.state === 'unclean') {
    return { kind: 'failed', lines: [msg('safeRescueUnclean')(rescueProfileDir, state.extras.join(', '))] }
  }
  if (state.state === 'patched') return { kind: 'failed', lines: [msg('safeRescuePatched')(rescuePatchFile)] }
  // 就绪判定与 bootstrapProfile 同源：安装判定文件在 node_modules 深处
  // （真实 dsh plugin add 与测试 stub 都落这里），不是 profile 根 manifest。
  if (state.state === 'clean') {
    if (readJson(rescueInstalledPkg) !== undefined) return { kind: 'exists' }
    // clean 但没装成：pnpm 会把半装状态视为「已是最新」，原地重试永远
    // no-op（与主 profile 的 bootstrapUnreadable 同一失败模式，issue #209）。
    // 清掉重建——但先确认目录里没有用户自己的东西（见 rescueDirStrays）。
    const stray = rescueDirStrays()
    if (stray.length > 0) return { kind: 'failed', lines: [msg('safeRescueStray')(rescueProfileDir, stray.join(', '))] }
    const failed = removeRescueDir()
    if (failed !== undefined) {
      return { kind: 'failed', lines: [msg('safeRescueRemoveFailed')(rescueProfileDir, failed.message)] }
    }
    console.log(msg('safeRescueCleanup')(rescueProfileDir))
  }
  const probe = spawnSync(...cmd('dsh', ['--version']), { stdio: 'pipe', ...shellOpt })
  if (probe.error || probe.status !== 0) return { kind: 'failed', lines: [msg('safeRescueFailed')('dsh missing')] }
  console.log(msg('safeRescueCreating'))
  const runAdd = extraArgs => spawnSync(
    ...cmd('dsh', ['plugin', '--profile', RESCUE_PROFILE, 'add', ...extraArgs, `${PACKAGE}@${installVersion}`]),
    { stdio: ['inherit', 'pipe', 'pipe'], env: rescueEnv(), ...shellOpt },
  )
  let add = runAdd([])
  if (add.status !== 0) {
    const captured = `${add.stdout ?? ''}${add.stderr ?? ''}`
    process.stderr.write(captured)
    if (captured.includes('ERR_PNPM_ADDING_TO_ROOT')) add = runAdd(['-w'])
  }
  if (add.status !== 0) return { kind: 'failed', lines: [msg('safeRescueFailed')(`exit ${add.status ?? 1}`)] }
  if (readJson(rescueInstalledPkg) === undefined) {
    // no-op 假成功：add 报成功但插件包仍不可读，pnpm 之后每次都「成功」而
    // 启动照旧失败——半成品会永久锁死选项 5。此时目录是本函数刚刚建出来的
    // （或刚通过 rescueDirStrays 检查后重建的），清掉并给出路径，让下一次
    // 尝试真的从零开始（bootstrapUnreadable 的同款处置）。
    const failed = removeRescueDir()
    const lines = [msg('safeRescueFailed')('no-op install')]
    lines.push(failed === undefined ? msg('safeRescueCleanup')(rescueProfileDir) : msg('safeRescueRemoveFailed')(rescueProfileDir, failed.message))
    return { kind: 'failed', lines }
  }
  return { kind: 'created' }
}

// 首次启动的结算：signal 自杀透传；error 打印 launchFailed 后接 fallback
// （TTY 询问进入安全模式，非 TTY 追加 safeHint）并以 1 收束；非零退出保留
// profileExited 诊断、接 fallback 后按保真退出码收束。
const settleFirstResult = async (result, firstArgs) => {
  if (result.kind === 'signal') {
    process.kill(process.pid, result.signal)
    return
  }
  if (result.kind === 'error') {
    console.error(msg('launchFailed')(result.error))
    if (isInteractive()) {
      if (await askSafeEntry(1)) process.exit(await runSafeSession({ pendingExitCode: 1, retryDsh: () => startDshSession(firstArgs, PROFILE, resumeEnvForRetry()) }))
    } else {
      console.error(msg('safeHint')(1))
    }
    process.exit(1)
    return
  }
  if (result.code !== 0) {
    console.error(msg('profileExited')(result.code))
    if (isInteractive()) {
      if (await askSafeEntry(result.code)) {
        process.exit(await runSafeSession({ pendingExitCode: result.code, retryDsh: () => startDshSession(firstArgs, PROFILE, resumeEnvForRetry()) }))
      }
    } else {
      console.error(msg('safeHint')(result.code))
    }
  }
  process.exit(result.code)
}

// Installation and delegation to a pre-recovery launcher both need a working
// CLI before starting a child that could consume the launch prompt.
const dshProbeFailure = () => {
  const probe = spawnSync(...cmd('dsh', ['--version']), { stdio: 'ignore', timeout: 10000, ...shellOpt })
  if (probe.error || probe.status !== 0) return probe.error?.code === 'ENOENT' ? 'missing' : 'probe'
}

// 首次运行自举：探测 dsh 与 pnpm，随后 `dsh plugin add` 固定到与启动器一
// 致的版本（避免 pnpm store 缓存带来的旧版漂移）。-w 重试（issue #239）与
// 「no-op 假成功」复查（issue #209）在此集中实现，瘦壳与完整逻辑共用。
const profileReady = () => {
  try {
    readFileSync(installedPkgPath, 'utf8')
    return true
  } catch {
    return false
  }
}
const bootstrapProfile = (fail = (_reason, code) => process.exit(code)) => {
  const failure = dshProbeFailure()
  if (failure) {
    console.error(msg('noDsh'))
    return fail(failure, 1)
  }
  const pnpm = readPnpmStatus()
  if (!pnpm.supported) {
    console.error(`[dsh-tui] ${pnpm.detail}`)
    return fail('pnpm', 1)
  }
  console.log(msg('bootstrapStart'))
  const runAdd = (extraArgs, capture) => spawnSync(
    ...cmd('dsh', ['plugin', '--profile', PROFILE, 'add', ...extraArgs, `${PACKAGE}@${installVersion}`]),
    { stdio: capture ? ['inherit', 'pipe', 'pipe'] : 'inherit', ...shellOpt },
  )
  let add = runAdd([], true)
  if (add.status !== 0) {
    const captured = `${add.stdout ?? ''}${add.stderr ?? ''}`
    process.stderr.write(captured)
    if (captured.includes('ERR_PNPM_ADDING_TO_ROOT')) {
      console.log(msg('bootstrapRetryW'))
      add = runAdd(['-w'], false)
    }
  } else {
    process.stdout.write(`${add.stdout ?? ''}${add.stderr ?? ''}`)
  }
  if (add.status !== 0) {
    console.error(msg('installFailed'))
    return fail('install', add.status ?? 1)
  }
  if (!profileReady()) {
    console.error(msg('bootstrapUnreadable')(profileDir))
    return fail('profile', 1)
  }
}

/** Installed version of the profile copy, or undefined when it is absent/unreadable. */
const profileVersion = () => {
  try {
    return JSON.parse(readFileSync(installedPkgPath, 'utf8')).version
  } catch {
    return undefined
  }
}

/**
 * Guard the launcher/profile version boundary. The two copies ship in the same
 * npm package but are installed independently (`npm i -g` vs `dsh plugin add`),
 * so one of them being upgraded alone is a normal state. It must be caught
 * here: dsh composes the launcher's patch surface with the profile's packages,
 * and a skew fails deep inside the dsh loader
 * (`ERR_PACKAGE_PATH_NOT_EXPORTED` on a subpath the older copy does not
 * export) instead of with a message the user can act on. Runs on the
 * delegation path as well as the in-profile path, because the delegated child
 * is itself the profile copy and can no longer see the outer launcher.
 * @param installedVersion - The profile copy's version.
 */
const repairLauncherBundlePatch = async () => {
  if (process.env.DSH_TUI_UPDATE_LAUNCHER === '0') return false
  try {
    const { migrateGlobalLauncher } = await import(pathToFileURL(resolvePkgEntry(profilePkgDir, 'update.js')).href)
    if (typeof migrateGlobalLauncher !== 'function') return false
    const target = process.argv[1] !== undefined && process.argv[1] !== '' ? resolve(process.argv[1]) : ownDir
    return migrateGlobalLauncher(target) === true
  } catch {
    return false
  }
}

const checkProfileAlignment = async (installedVersion, fail) => {
  if (installedVersion === undefined || ownVersion === undefined) return
  if (installedVersion === ownVersion) {
    // A source checkout is not an installed launcher; comparing its files
    // with the profile would only produce a misleading repair command.
    if (!isInstalledLauncher(ownDir)) return
    const installedPkg = readJson(installedPkgPath)
    const pm = launcherPackageManager(ownDir)
    let issue = findLauncherSyncIssue(ownDir, ownPackage, profilePkgDir, installedPkg, { checkBin: false })
    if (issue === undefined) return
    if (issue.side === 'launcher' && await repairLauncherBundlePatch()) {
      issue = findLauncherSyncIssue(ownDir, ownPackage, profilePkgDir, installedPkg, { checkBin: false })
      if (issue === undefined) return
    }
    if (issue.side === 'profile') {
      const command = `dsh plugin --profile ${PROFILE} add ${PACKAGE}@${installedVersion}`
      console.error(
        issue.reason === 'missing'
          ? `[dsh-tui] note: profile file ${issue.file} is missing for v${installedVersion}.\n  ${command}`
          : issue.reason === 'stale'
            ? `[dsh-tui] note: profile file ${issue.file} is older than the launcher copy for v${installedVersion}.\n  ${command}`
            : `[dsh-tui] note: launcher and profile file ${issue.file} differ for v${installedVersion} and neither is provably newer.\n  ${command}`,
      )
    } else {
      console.error(
        `[dsh-tui] note: launcher file ${issue.file} is out of sync with profile v${installedVersion}.\n` +
          `  dsh-tui update\n` +
          `  (or: ${launchInstallCommand(pm, installedVersion)})`,
      )
    }
    return
  }
  const majorMinor = v => v.split('-')[0].split('.').slice(0, 2).map(Number)
  const [installedMajor, installedMinor] = majorMinor(installedVersion)
  const [ownMajor, ownMinor] = majorMinor(ownVersion)
  if (installedMajor < ownMajor || (installedMajor === ownMajor && installedMinor < ownMinor)) {
    console.error(
      `[dsh-tui] cannot start: the profile runs v${installedVersion} but this launcher is v${ownVersion}.\n` +
        `  dsh plugin --profile ${PROFILE} add ${PACKAGE}@${ownVersion}`,
    )
    return fail('skew', 1)
  }
  if (isVersionNewer(installedVersion, ownVersion)) {
    console.error(
      `[dsh-tui] note: the profile is already v${installedVersion}; this launcher copy is v${ownVersion}.\n` +
        `  npm install -g --legacy-peer-deps ${PACKAGE}@${installedVersion}\n` +
        `(--legacy-peer-deps avoids an npm 12 peer-resolution crash, see issue #459)`,
    )
  } else {
    // profile 更旧但同 minor（patch 级错位）：允许启动，指引用 add 把
    // profile 对齐到启动器版本（精确版本，@latest 可能越过对齐点）。
    console.error(
      `[dsh-tui] note: the profile is running v${installedVersion} but this launcher is v${ownVersion}.\n` +
        `  dsh plugin --profile ${PROFILE} add ${PACKAGE}@${ownVersion}`,
    )
  }
}

// ─── 子命令：safe（安全模式入口，两种角色同一段代码）──────────────────────────
// 零 lib 依赖、不委托、不自举（对齐 doctor 的依赖边界，而非 update 的
// profile-lib 路径）：profile 损坏时它必须仍可达。控制面只读；重试与
// Recovery and retry behavior lives in runSafeSession.
// `safe --rescue` 是同一个救援动作的显式入口（不是新动作）：交互终端里
// 等价于菜单选项 5（门禁 → 创建/复用 → 干净启动），非交互终端里只做
// 门禁 + 创建/复用并报告结论（没有终端可交接时不启动 TUI），以便脚本与
// 无头环境也能用上救援通道、并且**有非零退出码**可判。其余附加参数照旧
// 只提示忽略。
if (subcommand === 'safe') {
  const extra = process.argv.slice(3)
  const rescueOnly = extra.includes('--rescue')
  const ignored = extra.filter(a => a !== '--rescue')
  const extraLines = ignored.length > 0 ? [msg('safeIgnoredArgs')(ignored.length)] : []
  if (!isInteractive()) {
    for (const line of renderSafeReport(extraLines)) console.log(line)
    if (!rescueOnly) process.exit(0)
    const created = createRescueProfile()
    if (created.kind !== 'created' && created.kind !== 'exists') {
      for (const l of created.lines) console.error(l)
      process.exit(1)
    }
    // 结论行走非交互专用键：这条路径到此为止，没有 startDshSession。
    console.log(created.kind === 'exists' ? msg('safeRescueExistsNonInteractive') : msg('safeRescueCreatedNonInteractive'))
    process.exit(0)
  }
  process.exit(await runSafeSession({ pendingExitCode: 0, retryDsh: null, extraLines, rescueFirst: rescueOnly }))
}

// ─── 子命令：update ──────────────────────────────────────────────────────────
// 顶层处理、两种角色同一条路径——不放进委托链。委托会把 update 交给
// profile 内的旧 bin：旧副本不认识这个词，只会当参数透传，恰好是「profile
// 落后、最需要升级」的用户永远到不了新入口。这里统一动态 import **profile
// 的**编译产物（不是本副本的——DSH_TUI_NO_DELEGATE 下两者不同包，读本副本
// 会拿全局包版本误判 already-latest/half-updated）；瘦壳零 lib 静态依赖的
// 迁移契约不变。profile 未初始化时先走既有自举（dsh/pnpm 预检在其中）；
// 编译产物缺失或没有 cliUpdate 导出（半更新的旧版）给手工升级指引退出 1。
// 判定先于工作区目标嗅探：cwd 里名为 update 的文件不再被当成路径。
if (subcommand === 'update') {
  if (!profileReady()) bootstrapProfile()
  {
    const probe = spawnSync(...cmd('dsh', ['--version']), { stdio: 'pipe', ...shellOpt })
    if (probe.error || probe.status !== 0) {
      console.error(msg('noDsh'))
      process.exit(1)
    }
  }
  // 本进程就是启动器自己，argv[1] 指向本副本（npm 符号链接经 realpath 落到
  // bin/dsh-tui.js）：cliUpdate 里的对齐逻辑必须按本次 argv[1] 找目标。
  // 从另一个安装启动的 TUI 里运行本命令时，shell 会继承那个会话的
  // DSH_TUI_LAUNCHER_*；不覆盖的话 alignGlobalLauncher() 会改写另一个安装
  // （review R2）。委托分支才需要把本代际写进 env，见下方瘦壳分支。
  delete process.env.DSH_TUI_LAUNCHER_PATH
  delete process.env.DSH_TUI_LAUNCHER_VERSION
  const launcherSelf = process.argv[1]
  if (launcherSelf !== undefined && launcherSelf !== '') {
    process.env.DSH_TUI_LAUNCHER_PATH = resolve(launcherSelf)
  }
  if (ownVersion !== undefined) {
    process.env.DSH_TUI_LAUNCHER_VERSION = ownVersion
  }
  let cliUpdate
  try {
    ;({ cliUpdate } = await import(pathToFileURL(resolvePkgEntry(profilePkgDir, 'update.js')).href))
  } catch {
    cliUpdate = undefined
  }
  if (typeof cliUpdate !== 'function') {
    console.error(msg('updateUnavailable'))
    process.exit(1)
  }
  // Let registry I/O drain on Windows. An older profile updater may leave a
  // response open, so give it one registry timeout without keeping Node alive.
  process.exitCode = await cliUpdate(PROFILE)
  setTimeout(() => process.exit(), 4_000).unref()
} else if (subcommand === 'migrate') {
  // 跨代理会话迁移（claude-code / codex / omp → DSH sessions）。与 update 同
  // 一条委托路径：动态 import **profile 的**编译产物（瘦壳零 lib 依赖不变），
  // 落盘走上游官方 JsonlSessionPersistence（见 src/dsh-adapter/migrate/）。
  // profile 未初始化时先自举；产物缺失或旧版无 cliMigrate 导出给升级指引。
  if (!profileReady()) bootstrapProfile()
  // entry.js installs the host resolver for cold profiles; profiles built before
  // it existed only have cli.js and always ran it directly. Upgrading the
  // launcher must not make those profiles demand an update first.
  const migrateEntry = resolvePkgEntry(profilePkgDir, join('dsh-adapter', 'migrate', 'entry.js'))
  const migrateCli = resolvePkgEntry(profilePkgDir, join('dsh-adapter', 'migrate', 'cli.js'))
  const target = existsSync(migrateEntry) ? migrateEntry : existsSync(migrateCli) ? migrateCli : undefined
  if (target === undefined) {
    console.error(msg('migrateUnavailable'))
    process.exit(1)
  }
  try {
    const { cliMigrate } = await import(pathToFileURL(target).href)
    if (typeof cliMigrate !== 'function') {
      console.error(msg('migrateUnavailable'))
      process.exit(1)
    }
    process.exit(await cliMigrate(process.argv.slice(3), profileDir))
  } catch (error) {
    // A present module's dependency/load failure is not a missing artifact.
    const reason = (error instanceof Error ? error.message : String(error))
      .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').replace(/\s+/g, ' ').trim()
    console.error(msg('migrateFailed')(reason))
    process.exit(1)
  }
} else {
  // 全局副本默认扮演瘦壳角色；当 global 与 profile 版本对齐且未显式要求委托
  // （DSH_TUI_FORCE_DELEGATE=1）时，直接在本进程内沿用 profile 包的入口，跳过
  // 中间一层 Node 进程（启动更快且少常驻一层进程）；版本错位时仍委托 profile
  // 副本的 bin/dsh-tui.js，保持升级后的新启动器接管语义。
  let runtimePkgDir = ownDir
  let delegateToProfileBin = false
  // Migrated thin launchers may have no runtime of their own. Never import
  // helpers from lib here, or pretend such a launcher can recover by itself.
  const hasLocalRuntime = dir => existsSync(join(dir, 'lib', 'bundle', 'dsh-adapter', 'local-peers', 'lib', 'cordis.js'))
    && existsSync(join(dir, 'lib', 'bundle', 'dsh-adapter', 'host-entry.js'))
  const canRecover = isInteractive() && process.env.DSH_TUI_HOST_ENTRY !== '0' && hasLocalRuntime(ownDir)
  // This prefix must take effect *before* checking, repairing or delegating
  // to a profile. Never search the rest of argv: it can contain literal text.
  const noDsh = subcommand === '--no-dsh'
  if (noDsh && !canRecover) {
    console.error(lang === 'zh'
      ? '--no-dsh 需要交互终端、完整的 dsh-tui 运行库和启用的独立入口。'
      : '--no-dsh requires a terminal, a full dsh-tui package and the standalone entry enabled.')
    process.exit(2)
  }
  let localFailure
  const profileFailed = (reason, code) => {
    if (!canRecover) process.exit(code)
    localFailure = { reason, code }
  }
  const useProfile = !runningInsideProfile && ownVersion !== undefined && process.env.DSH_TUI_NO_DELEGATE !== '1'
  // A cold non-DSH launch must not require a package manager, network, or
  // even a working dsh probe. Wait for the real argv parser below: guessing
  // here would mistake a literal prompt after `--` for a backend switch.
  const needsProfile = !noDsh && !profileReady()
  const cold = noDsh || (canRecover && needsProfile)
  if (!cold && needsProfile) bootstrapProfile(profileFailed)
  const installed = cold ? undefined : profileVersion()
  if (!cold && !localFailure && !runningInsideProfile) {
    if (typeof installed === 'string') await checkProfileAlignment(installed, profileFailed)
    else if (canRecover) profileFailed('profile', 1)
  }
  if (!cold && useProfile && !localFailure) {
    try {
      accessSync(profileBin, constants.R_OK)
    } catch {
      console.error(msg('delegateFailed')(profileBin))
      profileFailed('profile', 1)
    }
    // An older launcher without private peers cannot recover on its own.
    // Check before delegation: a failed child may have submitted the prompt.
    if (!localFailure && canRecover && isVersionNewer(ownVersion, installed) && !hasLocalRuntime(profilePkgDir)) {
      const failure = dshProbeFailure()
      if (failure) profileFailed(failure, 1)
    }
  }
  if (!cold && useProfile && !localFailure) {
    process.env.DSH_TUI_LAUNCHER_VERSION = ownVersion
    // 启动器自己的 bin 路径：TUI 进程里的 argv[1] 是 profile 副本或入口，/update
    // 只能靠这个标记找到要覆写的全局安装（#1844）。与 VERSION 同一处交代。
    const launcherSelf = process.argv[1]
    if (launcherSelf !== undefined && launcherSelf !== '') {
      process.env.DSH_TUI_LAUNCHER_PATH = resolve(launcherSelf)
    }
    if (installed !== ownVersion || process.env.DSH_TUI_FORCE_DELEGATE === '1') {
      delegateToProfileBin = true
      const child = spawn(process.execPath, [profileBin, ...process.argv.slice(2)], {
        stdio: 'inherit',
        env: process.env,
      })
      forwardExit(child)
    } else if (!canRecover || hasLocalRuntime(profilePkgDir)) {
      // A same-version launcher can supply the entry without bypassing the
      // host. Compatible version skew still delegates to the profile above.
      runtimePkgDir = profilePkgDir
    }
  }
  if (!delegateToProfileBin) {

  // --resume / 工作区目标拦截（launcher 契约，见 src/sessionHistory.ts）。
  // sourceBackend 只在**派生**目标时给出（读的是那个内核的上次会话）；显式敲的
  // id 传 undefined，把来源标记删掉——它归用户管，启动器不替它作证。
  const setResumeEnv = (sessionId, sourceBackend) => {
    process.env.DSH_TUI_RESUME_SESSION = sessionId
    if (sourceBackend === undefined) delete process.env.DSH_TUI_RESUME_BACKEND
    else process.env.DSH_TUI_RESUME_BACKEND = sourceBackend
  }
  const readLastResumeTarget = () => {
    try {
      return readFileSync(join(homedir(), '.dsh-tui', 'resume.txt'), 'utf8').trim()
    } catch {
      // 没有历史会话可恢复——静默忽略，正常冷启动。
    }
    return ''
  }
  // Launcher-owned options from DSH apps/cli/src/args.ts. Only classify the
  // leading prefix here; DSH still owns validation and execution. Keep this
  // inline: migrated global launchers must not depend on lib/ or other files.
  const dshValueFlags = new Set(['--profile', '--from-default-profile', '--patch'])
  const dshSwitches = new Set(['--dump-config', '--dump-default-config', '--dump-config-schema', '-V', '--version'])
  const hostArgs = []
  const args = []
  const argv = process.argv.slice(noDsh ? 3 : 2)
  // `dsh-tui path1 path2 [path3 ...] [prompt]`: only `path1` is the workspace
  // target; consecutive directory arguments after it are collected as that
  // workspace's additional folders until a non-directory positional, `--`, or
  // the end. The remaining positionals keep their prompt/flag path untouched.
  const extraWorkspaces = []
  let collectingWorkspaceExtras = false
  let promptStarted = false
  // Resume flags in command-line order: an explicit id, or `null` for a bare
  // flag. Replayed after the whole line is read, with the original
  // "each flag sets it, the last one wins" semantics — only a bare flag's
  // source depends on the backend, which may be named after it.
  const resumeFlags = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') {
      args.push(...argv.slice(i))
      break
    }
    if (args.length === 0) {
      const flag = a.split('=', 1)[0]
      if (dshValueFlags.has(flag)) {
        hostArgs.push(a)
        // Required host values are raw tokens, even when flag-shaped. Never
        // intercept them as a resume flag or an existing workspace path.
        if (a === flag && argv[i + 1] !== undefined) hostArgs.push(argv[++i])
        continue
      }
      if (dshSwitches.has(a)) {
        hostArgs.push(a)
        continue
      }
    }
    // `--backend <id>`: which agent backend the app opens its session with
    // (the row reads DSH_TUI_BACKEND; absent falls back to kernel.json, then dsh).
    if (a === '--backend' || a.startsWith('--backend=')) {
      const backend = a.startsWith('--backend=') ? a.slice('--backend='.length).trim() : (argv[i + 1] ?? '').trim()
      if (a === '--backend' && argv[i + 1] !== undefined) i += 1
      // 只挡语法非法：合法但没装的 id（插件后端、或拼错的 id）进 TUI 后由 boot
      // 告警并回落 dsh——启动器拿不到 profile 里装了什么（P0 D1 的已知代价，
      // Stage C 的 /plugin 会让启动器读已装清单后恢复"装前即报错"）。
      if (!isBackendIdSyntax(backend)) {
        console.error(lang === 'zh'
          ? `非法的 --backend：${backend}（后端 id 只能是小写字母、数字与连字符，最长 32 字符；内置 ${BUILTIN_BACKEND_IDS.join(' / ')}，插件后端需已安装）`
          : `Invalid --backend: ${backend} (a backend id is lowercase letters, digits and dashes, at most 32 characters; built-in: ${BUILTIN_BACKEND_IDS.join(' or ')} — a plugin backend must be installed)`)
        process.exit(2)
      }
      process.env.DSH_TUI_BACKEND = backend
      continue
    }
    if (a === '--resume' || a === '-c' || a === '--continue' || a.startsWith('--resume=')) {
      let sessionId = ''
      if (a.startsWith('--resume=')) {
        sessionId = a.slice('--resume='.length).trim()
      } else if (a === '--resume' && argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) {
        sessionId = argv[++i].trim()
      }
      // 裸 --resume：等整条命令行读完再决定（`--backend` 可能在它后面）。
      resumeFlags.push(sessionId || null)
    } else if (
      collectingWorkspaceExtras
      && !a.startsWith('-')
      && a !== ''
    ) {
      const state = inspectWorkspaceDirectory(a)
      if (state === 'dir') {
        extraWorkspaces.push(a)
      } else if (isExplicitPathArgument(a)) {
        console.error(msg('workspaceDirInvalid')(a))
        process.exit(2)
      } else {
        // The first non-directory bare word starts the prompt; later
        // positionals stay with the prompt instead of joining the workspace.
        collectingWorkspaceExtras = false
        promptStarted = true
        args.push(a)
      }
    } else if (
      !promptStarted
      && process.env.DSH_TUI_WORKSPACE_TARGET === undefined
      && !a.startsWith('-')
      && a !== ''
      && (isWorkspaceUri(a) || isExplicitPathArgument(a) || inspectWorkspaceDirectory(a) === 'dir')
    ) {
      if (isWorkspaceUri(a)) {
        process.env.DSH_TUI_WORKSPACE_TARGET = a
      } else {
        const state = inspectWorkspaceDirectory(a)
        if (state !== 'dir') {
          console.error(msg('workspaceDirInvalid')(a))
          process.exit(2)
        }
        process.env.DSH_TUI_WORKSPACE_TARGET = isTildeArgument(a) ? resolve(expandHomeArgument(a)) : a
      }
      collectingWorkspaceExtras = true
    } else {
      // An unknown app flag stops every later path/workspace scan too:
      // `dsh-tui --fullscreen src/missing.ts` is an app flag plus a prompt,
      // not a malformed path1. DSH/backend/resume flags were handled above.
      if (a.startsWith('-')) collectingWorkspaceExtras = false
      promptStarted = true
      args.push(a)
    }
  }
  if (extraWorkspaces.length > 0) process.env.DSH_TUI_EXTRA_WORKSPACES = JSON.stringify(extraWorkspaces)

  // 按出现顺序重放 --resume：裸 --resume 时 DSH 读 resume.txt（契约不变），
  // 其他内核读各自的上次会话。派生出来的目标同时记下**来源内核**
  // （DSH_TUI_RESUME_BACKEND），boot 若回落到别的内核就撤销它；显式给出的 id 不
  // 带来源，原样透传。
  // 裸请求**派生不出目标就是失败**（roadmap §6 第 11 条，B-2a）：以前这里不设任何
  // env、随后把 --continue 交给下游，等于静默冷启动。只有最后那次请求算数（与
  // 上面"每个 flag 都设一次、最后者胜"一致），被后面的显式 id 顶掉的裸 flag 不报错。
  let bareWithoutTarget = ''
  for (const flag of resumeFlags) {
    const backendChoice = backendChoiceFromEnv()
    if (flag !== null) {
      setResumeEnv(flag, undefined)
      bareWithoutTarget = ''
      continue
    }
    // 没有 --backend 时裸 --resume 读的是 DSH 的 resume.txt，来源即 dsh：内存里
    // 记着的内核（kernel.json）可能把它顶掉，那时这个 id 同样不该跟过去。
    const sourceBackend = backendChoice ?? 'dsh'
    const sessionId = backendChoice !== undefined ? readBackendLastSession(backendChoice) : readLastResumeTarget()
    if (sessionId) {
      setResumeEnv(sessionId, sourceBackend)
      bareWithoutTarget = ''
    } else {
      bareWithoutTarget = sourceBackend
    }
  }
  // Keep the final bare request until boot knows the effective backend. A
  // missing/foreign marker must not erase it. --continue takes no id, so the
  // next prompt token cannot accidentally become a resume target.
  if (resumeFlags.at(-1) === null) {
    if (bareWithoutTarget !== '') {
      console.error(msg('resumeNoLastSession')(bareWithoutTarget))
      process.exit(1)
    }
    args.unshift('--continue')
  }

  // 启动：被委托场景下本副本自己的版本即对齐诊断所见的启动器代际。
  if (process.env.DSH_TUI_LAUNCHER_VERSION === undefined && ownVersion !== undefined) {
    process.env.DSH_TUI_LAUNCHER_VERSION = ownVersion
  }
  // 只有本副本是 PATH 上那一个（未被委托）时才交代 bin 路径：委托链里
  // argv[1] 指向 profile 副本，写进 env 会把 profile 自己当成全局安装。
  if (!runningInsideProfile && process.env.DSH_TUI_LAUNCHER_PATH === undefined) {
    const launcherSelf = process.argv[1]
    if (launcherSelf !== undefined && launcherSelf !== '') {
      process.env.DSH_TUI_LAUNCHER_PATH = resolve(launcherSelf)
    }
  }

  // DSH consumes its own --; only the app tail belongs behind it. Preserve
  // the app-level separator too, and replay this same argv on a safe retry.
  const firstArgs = [...hostArgs, ...(args.length > 0 ? ['--', ...args] : [])]

  if (noDsh) {
    if (hostArgs.length || process.env.DSH_TUI_BACKEND?.trim().toLowerCase() === 'dsh') {
      console.error(lang === 'zh'
        ? '--no-dsh 不能与 DSH 宿主参数或 --backend dsh 同用。'
        : '--no-dsh cannot be combined with DSH host flags or --backend dsh.')
      process.exit(2)
    }
    // No profile pins, and no implicit destination for a prompt. The user
    // can still choose a backend in /kernel without a command-line choice.
    localFailure = { reason: 'disabled', code: 2 }
  } else if (cold) {
    const preferred = process.env.DSH_TUI_BACKEND_HANDOFF?.trim().toLowerCase()
      || process.env.DSH_TUI_BACKEND?.trim().toLowerCase()
      || readJson(join(homedir(), '.dsh-tui', 'kernel.json'))?.backend
    if (!hostArgs.length && isBackendIdSyntax(preferred) && preferred !== 'dsh'
      && !existsSync(join(profileDir, 'cordis.patch.yml'))) {
      // Only a hint to skip bootstrap. Membership and the final route are
      // still decided in host-entry, including custom ACP backends.
      profileFailed('profile', 1)
    } else {
      bootstrapProfile(profileFailed)
      if (!localFailure && useProfile) {
        if (profileVersion() !== ownVersion) profileFailed('profile', 1)
        else if (hasLocalRuntime(profilePkgDir)) runtimePkgDir = profilePkgDir
      }
    }
  }

  // 内核分流（docs/standalone-host-design.md）：默认所有内核都走本包入口，由入口
  // 判定内核（src/hostEntryRoute.ts）。DSH_TUI_HOST_ENTRY=0 让所有内核回到
  // `dsh --profile`；dsh 自己的 hostArgs（--version、--dump-config* 等）始终交给 dsh。
  const hostEntry = resolvePkgEntry(runtimePkgDir, join('dsh-adapter', 'host-entry.js'))
  const hostEntryEnabled = process.env.DSH_TUI_HOST_ENTRY !== '0' && existsSync(hostEntry)
  if (localFailure) {
    // Host flags are requests to DSH itself, not arguments for a local TUI.
    if (!hostEntryEnabled || hostArgs.length > 0) process.exit(localFailure.code)
    process.env.DSH_TUI_LOCAL_REASON = localFailure.reason
  }
  // 必须在首次 spawn 之前：本次启动的 TUI 写的记录都晚于这个时刻。
  noteLaunchChain()
  if (hostEntryEnabled && hostArgs.length === 0) {
    // 替身进程经它重起（src/update.ts restartArgv）。只在入口路线设置：带 hostArgs
    // （如 --patch）的 `dsh --profile` 启动重起时须原样重放整条 dsh argv。
    process.env.DSH_TUI_HOST_ENTRY_PATH = hostEntry
    process.env.DSH_TUI_PROFILE ??= PROFILE
    // The in-process DSH kernel reads the bundled guide skills like `dsh` does.
    const result = await startEntrySession(hostEntry, args, withGuideSkillDir(process.env, runtimePkgDir))
    // 没有 dsh CLI：安全模式与排查提示都指向不存在的 `dsh --profile`（DSH 内核下
    // 入口已打印 noDsh），原样退出。
    if (result.kind === 'exit' && result.code !== 0 && (localFailure || !(await probeDsh()))) process.exit(result.code)
    settleFirstResult(result, firstArgs)
  } else {
    // `dsh --profile` 出口：hostArgs，或入口被关闭的非默认路径。
    await requireDsh()
    settleFirstResult(await startDshSession(firstArgs, PROFILE, process.env, runtimePkgDir), firstArgs)
  }
  }
}
