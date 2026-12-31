/**
 * verify-effort-default — 默认推理强度（/settings effortDefault）纯函数回归。
 *
 * 覆盖 src/effortPrefs.ts：
 *   1. resolveEffortDefault 优先级链：启动级 DSH_TUI_EFFORT > settings 用户层
 *      > 持久化 /effort 选择（effort.json，即上次实际运行的档位）> cordis
 *      `effort`（部署默认值）> undefined（模型/适配器默认）；`auto` 由调用方
 *      折叠为 undefined 后走同一链（这里显式传入 undefined 验证折叠后行为）；
 *   2. readLaunchEffort 的启动级输入解析：原样档位、首尾空白、缺省/空白回落；
 *   3. readEffortPref / writeEffortPref 的 best-effort 文件语义：写入回读、
 *      缺文件、坏 JSON、结构不符（非对象 / effort 非字符串 / 空串）均回落
 *      undefined。
 *   4.（组合节）优先级链与文件链的交叉。
 *   5. nearestLowerEffort 向下就近降档矩阵（只降不升；未知 id 双向不参与）。
 *
 * 运行：node --import tsx/esm scripts/verify-effort-default.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LAUNCH_EFFORT_ENV, nearestLowerEffort, readEffortPref, readLaunchEffort, resolveEffortDefault, writeEffortPref } from '../src/effortPrefs.js'

let failures = 0
function check(name: string, ok: boolean, extra = ''): void {
  const mark = ok ? 'ok  ' : 'FAIL'
  console.log(`${mark} ${name}${extra ? `  (${extra})` : ''}`)
  if (!ok) failures++
}

// ── 1. 优先级链 ──────────────────────────────────────────────────────────
{
  check(
    'settings 层优先于持久化选择与 cordis 默认',
    resolveEffortDefault('high', 'max', 'low') === 'high',
  )
  check(
    'settings 缺省（auto）时持久化 /effort 优先于 cordis effort（部署默认）',
    resolveEffortDefault(undefined, 'max', 'low') === 'low',
  )
  check(
    'settings 与持久化都缺省时 cordis effort 生效',
    resolveEffortDefault(undefined, 'max', undefined) === 'max',
  )
  check(
    '全缺省 → undefined（适配器默认）',
    resolveEffortDefault(undefined, undefined, undefined) === undefined,
  )
  check(
    '空串不与未设置混淆（写坏值也原样透传，由调用方/运行时校验）',
    resolveEffortDefault('', undefined, undefined) === '',
  )
  check(
    '启动级 DSH_TUI_EFFORT 优先于 settings / 持久化 / cordis',
    resolveEffortDefault('high', 'max', 'low', 'xhigh') === 'xhigh',
  )
  check(
    '无启动级输入时回落到原 settings > 持久化 > cordis 链',
    resolveEffortDefault('high', 'max', 'low') === 'high'
      && resolveEffortDefault(undefined, 'max', 'low') === 'low',
  )
}

// ── 1b. 启动级输入解析 ───────────────────────────────────────────────────
{
  check('缺省 DSH_TUI_EFFORT → undefined', readLaunchEffort({}) === undefined)
  check('空串/空白 DSH_TUI_EFFORT → undefined', readLaunchEffort({ [LAUNCH_EFFORT_ENV]: '  \t ' }) === undefined)
  check('档位首尾空白被裁剪', readLaunchEffort({ [LAUNCH_EFFORT_ENV]: '  high ' }) === 'high')
  check('未知/自定义档位原样返回（由运行时按路由校验）', readLaunchEffort({ [LAUNCH_EFFORT_ENV]: 'ultra-custom' }) === 'ultra-custom')
  check('非字符串环境值 → undefined', readLaunchEffort({ [LAUNCH_EFFORT_ENV]: 3 as unknown as string }) === undefined)
}

// ── 2. effort.json best-effort 文件语义 ─────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-effort-default-'))
try {
  {
    check('缺文件 → undefined', readEffortPref(dir) === undefined)
  }
  {
    const wrote = writeEffortPref('max', dir)
    check('写入成功', wrote === true)
    check('回读一致', readEffortPref(dir) === 'max', readEffortPref(dir) ?? '(undefined)')
    writeEffortPref('high', dir)
    check('覆盖写入生效', readEffortPref(dir) === 'high')
  }
  {
    writeFileSync(join(dir, 'effort.json'), '{ not json', 'utf8')
    check('坏 JSON → undefined', readEffortPref(dir) === undefined)
  }
  {
    writeFileSync(join(dir, 'effort.json'), '{"effort": 3}', 'utf8')
    check('结构不符（非字符串）→ undefined', readEffortPref(dir) === undefined)
  }
  {
    writeFileSync(join(dir, 'effort.json'), '{"effort": ""}', 'utf8')
    check('空串档位 → undefined', readEffortPref(dir) === undefined)
  }
  {
    writeFileSync(join(dir, 'effort.json'), '[1,2]', 'utf8')
    check('非对象 JSON → undefined', readEffortPref(dir) === undefined)
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// ── 3. resolveEffortDefault 与文件链的组合 ───────────────────────────────
const dir2 = mkdtempSync(join(tmpdir(), 'dsh-tui-effort-default2-'))
try {
  writeEffortPref('off', dir2)
  check(
    'settings 覆盖持久化 /effort',
    resolveEffortDefault('max', undefined, readEffortPref(dir2)) === 'max',
  )
  check(
    'settings auto → 回落到持久化 /effort',
    resolveEffortDefault(undefined, undefined, readEffortPref(dir2)) === 'off',
  )
  writeEffortPref('low', dir2)
  check(
    'settings auto → 跟随最近一次 /effort（不被 cordis effort 压过）',
    resolveEffortDefault(undefined, 'high', readEffortPref(dir2)) === 'low',
  )
  check(
    '启动级输入压过 settings 与磁盘上的 /effort 选择',
    resolveEffortDefault('max', 'high', readEffortPref(dir2), 'xhigh') === 'xhigh',
  )
} finally {
  rmSync(dir2, { recursive: true, force: true })
}

// ── 4. 偏好档不被路由支持时的向下就近降档 ────────────────────────────────
// 只降不升：偏好 max 在 [off, high] 上落 high；偏好 low 在 [off, high] 上落
// off（更低可用档存在）；偏好 off 无更低档 → undefined（保持默认，绝不升档）。
// 未知档 id 不参与排序（偏好未知 → 不降；候选未知 → 跳过），避免错误比较。
{
  check('降档: max 在 [off,high,max] 命中自身', nearestLowerEffort('max', ['off', 'high', 'max']) === 'max')
  check('降档: max 在 [off,high] 落最近更低档 high', nearestLowerEffort('max', ['off', 'high']) === 'high')
  check('降档: high 在 [off,low] 落 low', nearestLowerEffort('high', ['off', 'low']) === 'low')
  check('降档: low 在 [off,high] 落 off', nearestLowerEffort('low', ['off', 'high']) === 'off')
  check('降档: off 在候选内为 exact 命中', nearestLowerEffort('off', ['off', 'low', 'high']) === 'off')
  check('降档: off 不在候选且无更低档 → undefined（不升档）', nearestLowerEffort('off', ['low', 'high']) === undefined)
  check('降档: 偏好未知 id → undefined', nearestLowerEffort('turbo', ['off', 'high']) === undefined)
  check('降档: 候选未知 id 被跳过', nearestLowerEffort('max', ['off', 'turbo', 'high']) === 'high')
  check('降档: 空候选 → undefined', nearestLowerEffort('max', []) === undefined)
  check('降档: medium 在 [off,high,max] 落 off（只降不升）', nearestLowerEffort('medium', ['off', 'high', 'max']) === 'off')
}

if (failures > 0) {
  console.error(`verify-effort-default: ${failures} failure(s)`)
  process.exit(1)
}
console.log('verify-effort-default: all ok')
