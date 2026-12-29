/**
 * AskUserQuestionPanel `hideCustomInput` 行为回归（/provider 向导引入）。
 * 覆盖复核确认的无测试分支：
 *   1. 纯选择题 + hide：不渲染「自定义回答」输入行，hint 无输入提示；
 *      Tab 与可打印字符被忽略，Enter 只提交 selected（无 custom）。
 *   2. 无选项纯文本题 + hide：hide 被忽略，输入行仍在，文本照常提交
 *      （否则题变死局）。
 *   3. 多选题不带 hide（向导的模型选择题形态）：输入行保留，
 *      勾选 + 自定义补充同时生效（issue #9 默认行为不回退）。
 * 运行：node --import tsx/esm scripts/verify-askpanel-hide-custom-input.tsx
 */
process.env.FORCE_COLOR = '3'
// 固定中文 UI：本脚本的断言全部针对 zh 文案（自定义回答/提示行），
// 不 pin 会随宿主 lang.json 或 locale 漂移（en 机器上必挂）。
process.env.DSH_TUI_LANG = 'zh'

const [{ PassThrough, Writable }, React, { Terminal: XTerm }, { render }, { AskUserQuestionPanel }, { settle, settled, sleep, viewportLines }] = await Promise.all([
  import('node:stream'),
  import('react'),
  import('@xterm/headless'),
  import('../src/ui.js'),
  import('../src/components/questions/AskUserQuestionPanel.js'),
  import('./lib/term-test.mjs'),
])

const COLS = 90
const ROWS = 30
const term = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
class FakeStdout extends Writable {
  columns = COLS
  rows = ROWS
  isTTY = true
  _write(chunk: unknown, _e: BufferEncoding, cb: () => void) { term.write(String(chunk), cb) }
}
class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode() { return this }
  ref() { return this }
  unref() { return this }
}
const stdout = new FakeStdout()
const stdin = new FakeStdin()
function screen(): string {
  return viewportLines(term, ROWS).join('\n')
}

let answer: unknown
let cancelled = false
const app = await render(
  React.createElement(AskUserQuestionPanel, {
    position: 1, total: 1, answered: 0,
    onAnswer: (selection: unknown) => { answer = selection },
    onCancel: () => { cancelled = true },
    question: { question: '占位', options: [{ label: 'x' }] },
  }),
  { stdout, stdin, stderr: new FakeStdout(), debug: true, exitOnCtrlC: false },
)
await settle(() => screen().includes('占位'))

let failures = 0
const check = (name: string, ok: boolean, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  (${extra})` : ''}`)
  if (!ok) failures++
}
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/**
 * Remount the panel with a fresh question (key forces clean state). `ready`
 * is polled until the new panel's distinctive content is parsed (the old
 * fixed 200ms could sample a half-parsed screen on slow runners).
 */
let mountSeq = 0
async function mount(question: Record<string, unknown>, ready: () => boolean): Promise<void> {
  answer = undefined
  cancelled = false
  app.rerender(React.createElement(AskUserQuestionPanel, {
    key: `q${++mountSeq}`,
    position: 1, total: 1, answered: 0,
    onAnswer: (selection: unknown) => { answer = selection },
    onCancel: () => { cancelled = true },
    question,
  }))
  await settle(ready)
}

// ── 1. 纯选择题 + hideCustomInput ─────────────────────────────────────
await mount({
  question: '要添加哪种模型提供方？',
  options: [{ label: '内置 provider' }, { label: '自定义 API 端点' }],
  hideCustomInput: true,
}, () => screen().includes('内置 provider') && !screen().includes('自定义回答'))
check('1 hide: 无「自定义回答」输入行', await settled(() => !screen().includes('自定义回答')))
check('1 hide: hint 无输入提示', await settled(() => !screen().includes('输入回答') && !screen().includes('输入文字附带回答')))
check('1 hide: 选项照常渲染', await settled(() => screen().includes('内置 provider') && screen().includes('自定义 API 端点')))

// Tab/可打印字符「应被忽略」是状态不得改变的稳定性探针：轮询已成立条件会
// 立即返回等于没测，键间保留固定窗口。
stdin.write('\x1b[B') // ↓ → 第二项
await sleep(100) // 固定窗:pacing 键间节奏——焦点移动只改高亮，无可观测文本
stdin.write('\t')    // Tab 应被忽略（无输入行可跳）
await sleep(100) // 固定窗:探针 观察窗内 Tab 不得改变面板状态
stdin.write('x')     // 可打印字符应被忽略
await sleep(100) // 固定窗:探针 观察窗内可打印字符不得写进任何输入行
stdin.write('\r')    // Enter 提交焦点项
check('1 hide: Enter 只提交 selected，无 custom',
  await settled(() => eq(answer, { selected: ['自定义 API 端点'] })), JSON.stringify(answer))

// Approval intents are fixed actions even without a caller-supplied hide flag.
await mount({
  question: '申请读取测试目录',
  detail: '只读访问 /workspace/demo，不包含其他目录。',
  options: [{ label: '允许一次' }, { label: '拒绝' }, { label: '始终允许' }],
  intent: { kind: 'approval', approve: '允许一次', reject: '拒绝', always: '始终允许' },
}, () => screen().includes('申请读取测试目录'))
check('approval: 不提供自由文本入口', await settled(() => !screen().includes('自定义回答')))
stdin.write('\tignored\x1b[200~pasted feedback\x1b[201~\r')
check('approval: 默认聚焦单次拒绝，Tab、打字和粘贴不能取代固定动作',
  await settled(() => eq(answer, { selected: ['拒绝'] })), JSON.stringify(answer))

await mount({
  question: '申请访问测试应用',
  options: [{ label: '始终允许' }, { label: '允许一次' }, { label: '拒绝' }],
  intent: { kind: 'approval', approve: '允许一次', reject: '拒绝', always: '始终允许' },
}, () => screen().includes('申请访问测试应用'))
stdin.write('\x1b[A\r')
check('approval: 从拒绝向上移动仍可显式选择允许一次',
  await settled(() => eq(answer, { selected: ['允许一次'] })), JSON.stringify(answer))

// ── 2. 无选项纯文本题 + hideCustomInput（hide 必须被忽略）─────────────
await mount({
  question: '输入 API key',
  hideCustomInput: true,
  // patchConsole 会把前面 check 消息（含「自定义回答」字样）渲染进终端，
  // 只盯它会立即返回——用新题独有的问题文本当挂载完成信号。
}, () => screen().includes('输入 API key'))
check('2 text-only: hide 被忽略，输入行仍在', await settled(() => screen().includes('自定义回答')))
stdin.write('sk-secret')
await settle(() => screen().includes('sk-secret'))
stdin.write('\r')
check('2 text-only: 文本照常提交',
  await settled(() => eq(answer, { selected: [], custom: 'sk-secret' })), JSON.stringify(answer))

// ── 3. 多选题不带 hide（模型选择题形态）：默认行为不回退 ──────────────
await mount({
  question: '选择要启用的模型',
  options: [{ label: 'deepseek-chat' }, { label: 'deepseek-reasoner' }],
  multiSelect: true,
  // 上一屏已含「自定义回答」，settle 只盯它会立即返回——加新题独有的选项
  // 文本当挂载完成信号。
}, () => screen().includes('deepseek-chat') && screen().includes('自定义回答'))
check('3 multi: 输入行保留', await settled(() => screen().includes('自定义回答')))
stdin.write(' ')      // 勾选第一项
// 固定窗:pacing 键间节奏——空格勾选没有独有的可观测文本（提交结果由下方
// settled 断言兜底），小窗口保证勾选先于后续输入被处理。
await sleep(100)
stdin.write('extra-model') // 输入行补充
await settle(() => screen().includes('extra-model'))
stdin.write('\r')
check('3 multi: 勾选 + 自定义补充同时生效',
  await settled(() => eq(answer, { selected: ['deepseek-chat'], custom: 'extra-model' })), JSON.stringify(answer))

app.unmount()
console.log(failures === 0 ? '\nAll hide-custom-input checks passed' : `\n${failures} check(s) FAILED`)
process.exit(failures === 0 ? 0 : 1)
