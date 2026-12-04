/**
 * Home-isolation gate for scripts that mount the composer (issue #1788).
 *
 * `DATA_DIR` resolves from `os.homedir()` at import time (src/utils/paths.ts),
 * and PromptInput writes every submitted text straight to
 * `<DATA_DIR>/history.jsonl` (src/components/PromptInput.tsx:1644) regardless of
 * whether the channel stub's `submit` does anything. A script that renders the
 * composer and drives Enter therefore leaves its fixture strings in the
 * developer's real ↑ history, where unscoped entries stay visible in every
 * project (src/history.ts `inProject`) and compete with real inputs under
 * `HISTORY_LIMIT = 200`.
 *
 * The CI runners already give each script a throwaway HOME (#1018), but running
 * a script by hand — the run line in its own header — bypasses that. The
 * invariant enforced here is local to the script: mount the composer, own a
 * HOME *before* any repository module is evaluated. `src/history.ts` fixes
 * `HISTORY_FILE` from `DATA_DIR` at import time too, so a fake home that only
 * outranks the composer still leaves an earlier import writing to the real one.
 *
 * Scope: scripts that import PromptInput or Chat, in the source tree and in the
 * compiled `lib/types/` mirror. Scripts that mount `src/screens/Chat.tsx` reach
 * the same file-system side effect one level down, through two separate writes:
 * the chat prompt (Chat.tsx:81 imports PromptInput → PromptInput.tsx:1644 passes
 * `channel.cwd`, so those entries are project-scoped) and the launchpad submit
 * (Chat.tsx:2923 `appendHistory(text)` with no cwd, so those entries are
 * unscoped and visible in every project exactly like this issue's). Both entry
 * points must own HOME before importing any repository runtime module (#1790).
 *
 * Run: node scripts/verify-script-home-isolation.mjs
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SCRIPTS = join(ROOT, 'scripts')
const SUFFIXES = ['.mjs', '.ts', '.tsx']
// Coverage floor: the scan is textual, so a pattern that stops matching still
// reports success. Anything below this means the scan broke (or the composer
// moved out of src/components/), not that the scripts got cleaner.
const MIN_PROMPT = 20
const MIN_CHAT = 100
const COMPONENT = String.raw`(?:lib\/types|src)\/(?:components\/PromptInput|screens\/Chat)\.js`
const COMPONENT_RE = new RegExp(String.raw`['"][^'"]*${COMPONENT}['"]`)
const FAKE_HOME_RE = /['"][^'"]*fake-home\.mjs['"]/
// Body owners: assignments in the module body, which ESM runs after the whole
// static import list has been evaluated. `os.homedir()` reads `USERPROFILE` on
// Windows and `HOME` elsewhere, so owning one name leaves the other platform
// writing into the real home; both are required. Line-anchored, so a
// commented-out line or a one-line string mention does not count.
const HOME_ASSIGNMENTS = [
  /\bprocess\.env\.HOME\s*=/m,
  /\bprocess\.env\.USERPROFILE\s*=/m,
]
/**
 * Split a file into its static import statements, one entry per `import` line or
 * per multi-line `import { ... } from`. Returns `{ line, text }` with the 0-based
 * line the statement starts on. A bare `import './x.js'` is its own statement, so
 * walking statements never runs one import's `from` into the next one's path.
 */
function importStatements(source) {
  const lines = source.split('\n')
  const statements = []
  let buffer = null
  let start = 0
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (buffer === null) {
      if (!/^[ \t]*import\s/.test(line)) continue
      buffer = line
      start = index
    } else {
      buffer += `\n${line}`
    }
    if (/\bfrom\s*['"]/.test(buffer) || /^[ \t]*import\s+['"]/.test(buffer)) {
      statements.push({ line: start, text: buffer })
      buffer = null
    }
  }
  return statements
}

const importsComposer = ({ text }) =>
  !/^[ \t]*import\s+type\b/.test(text) && COMPONENT_RE.test(text)

const ownsHomeByImport = ({ text }) => FAKE_HOME_RE.test(text)
// Any repository module can reach `src/utils/paths.ts`, so the fake home has to
// come before the first one. `import type` is erased and cannot pin a path.
const importsLocalModule = ({ text }) =>
  !/^[ \t]*import\s+type\b/.test(text) && /(?:from|import)\s*['"]\.\.?\//.test(text)
const importedFrom = ({ text }) => text.match(/['"]([^'"]+)['"]/)?.[1] ?? 'a local module'
const landsAfter = statement =>
  `imports ${importedFrom(statement)} before the fake home, which then lands too late to redirect that module's DATA_DIR`

const lineOf = (source, pattern) => {
  const at = source.search(pattern)
  return at < 0 ? -1 : source.slice(0, at).split('\n').length - 1
}

function composerImports(source, fileName = 'script.tsx') {
  let statements = importStatements(source)
  // TypeScript erases type-only and unused bindings. If ownership depends on
  // a bound helper import, check whether the compiler actually retains it.
  if (!fileName.endsWith('.mjs') && statements.some(statement =>
    ownsHomeByImport(statement) && !/^\s*import\s+['"]/.test(statement.text),
  )) {
    const emitted = ts.transpileModule(source, {
      fileName,
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve },
    })
    statements = importStatements(emitted.outputText)
  }
  const staticAt = statements.findIndex(importsComposer)
  const dynamicAt = lineOf(source, new RegExp(String.raw`import\s*\(\s*['"][^'"]*${COMPONENT}['"]`))
  return { statements, staticAt, dynamicAt }
}

// A module-body import() can pin DATA_DIR even when the composer itself loads
// later. Count only completed, unconditional ownership before a local import.
// Types and function declarations do not evaluate their imports here.
function bodyOwnershipProblem(source) {
  // Scripts run as ESM even when they use dynamic imports exclusively.
  // Mark the parse as a module so `await (expression)` is an await-expression.
  const file = ts.createSourceFile('script.tsx', source + '\nexport {}', ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX)
  function localImport(node) {
    if (ts.isFunctionLike(node) || ts.isTypeNode(node)) return
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const path = node.arguments[0]
      if (path && ts.isStringLiteralLike(path) && /^\.\.?\//.test(path.text)) return path
    }
    if (ts.isCallExpression(node)) {
      let callee = node.expression
      while (ts.isParenthesizedExpression(callee)) callee = callee.expression
      if (ts.isFunctionExpression(callee) || ts.isArrowFunction(callee)) {
        const invoked = ts.forEachChild(callee, localImport)
        if (invoked) return invoked
      }
    }
    return ts.forEachChild(node, localImport)
  }
  // Bare blocks run in their parent's sequence. Keep branch/loop bodies
  // opaque for ownership: neither is guaranteed to assign both names.
  function* inOrder(statements) {
    for (const statement of statements) {
      if (ts.isBlock(statement)) yield* inOrder(statement.statements)
      else yield statement
    }
  }
  const assigned = new Set()
  for (const statement of inOrder(file.statements)) {
    // The existing dynamic helper forms are a standalone await and a single
    // declaration taking its default export. An unawaited import is not ready.
    let expression = ts.isExpressionStatement(statement) ? statement.expression : undefined
    const declarations = ts.isVariableStatement(statement) ? statement.declarationList.declarations : undefined
    const initializer = declarations?.length === 1 ? declarations[0].initializer : expression
    const awaited = initializer && ts.isAwaitExpression(initializer) ? initializer.expression : undefined
    const early = localImport(statement)
    if (early) {
      if (awaited && ts.isCallExpression(awaited) && awaited.arguments[0] === early && FAKE_HOME_RE.test(early.getText(file))) return
      return landsAfter({ text: JSON.stringify(early.text) })
    }
    // A script may assign both names in one chained assignment.
    while (expression && ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const key = /^process\.env\.(HOME|USERPROFILE)$/.exec(expression.left.getText(file))?.[1]
      if (key) assigned.add(key)
      expression = expression.right
    }
    if (assigned.size === 2) return
  }
  return "relies on the machine's real HOME"
}

function ownershipProblem(source, statements, staticAt) {
  // Static imports evaluate in source order, so a fake-home import wins only if
  // no earlier repository module already pinned a `DATA_DIR`-derived path.
  const ownerAt = statements.findIndex(ownsHomeByImport)
  // Without a static owner, every static import runs before ownership in the body.
  const earlyLocal = (ownerAt < 0 ? statements : statements.slice(0, ownerAt)).find(importsLocalModule)
  if (staticAt >= 0) {
    if (ownerAt >= 0 && ownerAt < staticAt) {
      return earlyLocal === undefined ? undefined : landsAfter(earlyLocal)
    }
    const lateBody = HOME_ASSIGNMENTS.some(pattern => lineOf(source, pattern) >= 0)
    return ownerAt >= 0
      ? 'takes over HOME only after the composer import'
      : lateBody
        ? 'sets HOME in the module body, which runs after the static composer import'
        : "relies on the machine's real HOME"
  }

  if (earlyLocal !== undefined) return landsAfter(earlyLocal)
  return ownerAt >= 0 ? undefined : bodyOwnershipProblem(source)
}

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return walk(path)
    return SUFFIXES.some(suffix => entry.name.endsWith(suffix)) ? [path] : []
  })
}

// Regression for body-owned dynamic imports. The fixture is scanned as source and never executed.
const orderFixture = readFileSync(join(SCRIPTS, 'fixtures/home-before-dynamic-chat.txt'), 'utf8')
const { statements, staticAt, dynamicAt } = composerImports(orderFixture)
if (staticAt !== -1 || dynamicAt < 0 ||
    ownershipProblem(orderFixture, statements, staticAt) !== landsAfter(statements[0])) {
  throw new Error('expected a static history import to invalidate later HOME assignments')
}

const dynamicFixture = readFileSync(join(SCRIPTS, 'fixtures/dynamic-history-before-home.txt'), 'utf8')
for (const source of [
  dynamicFixture,
  `{${dynamicFixture}}`,
  dynamicFixture.replace("await import('../src/history.js')", "await (async () => import('../src/history.js'))()"),
]) {
  if (bodyOwnershipProblem(source) !== landsAfter({ text: "'../src/history.js'" })) {
    throw new Error('expected a dynamic history import to invalidate later HOME assignments')
  }
}
const typeOnlyFixture = "import type fixtureHome from './lib/fake-home.mjs'\n" + dynamicFixture
const erased = composerImports(typeOnlyFixture)
if (ownershipProblem(typeOnlyFixture, erased.statements, erased.staticAt) === undefined) {
  throw new Error('expected a type-only helper import to leave HOME unowned')
}
const blockFixture = readFileSync(join(SCRIPTS, 'fixtures/block-home-before-dynamic-chat.txt'), 'utf8')
if (bodyOwnershipProblem(blockFixture) !== undefined || bodyOwnershipProblem(`if (flag) ${blockFixture}`) === undefined) {
  throw new Error('expected only an unconditional block to own HOME before history loads')
}

const mounted = []
const failures = []
let promptMounted = 0
let chatMounted = 0
for (const path of walk(SCRIPTS)) {
  const source = readFileSync(path, 'utf8')
  const { statements, staticAt, dynamicAt } = composerImports(source, path)
  if (staticAt < 0 && dynamicAt < 0) continue
  const name = relative(ROOT, path)
  mounted.push(name)
  // Separate floors catch losing either entry pattern: Chat alone is large
  // enough to hide a broken PromptInput matcher behind a combined count.
  const reaches = part => statements.some(statement => importsComposer(statement) && statement.text.includes(part))
    || new RegExp(String.raw`import\s*\(\s*['"][^'"]*${part.replaceAll('.', '\\.')}['"]`).test(source)
  if (reaches('components/PromptInput.js')) promptMounted += 1
  if (reaches('screens/Chat.js')) chatMounted += 1

  const issue = ownershipProblem(source, statements, staticAt)
  if (issue !== undefined) failures.push([name, issue])
}

// A green run over an empty set is the failure mode this gate exists to catch:
// a renamed directory or a broken pattern would otherwise pass silently.
if (mounted.length === 0) {
  console.error('FAIL: scanned 0 composer-mounting scripts — the scan is broken')
  process.exit(1)
}
if (promptMounted < MIN_PROMPT || chatMounted < MIN_CHAT) {
  console.error(
    `FAIL: found ${promptMounted} PromptInput / ${chatMounted} Chat scripts, expected at least ${MIN_PROMPT} / ${MIN_CHAT} — the scan is broken`,
  )
  process.exit(1)
}

for (const [name, reason] of failures) {
  console.log(`FAIL: ${name} imports the composer module but ${reason}`)
  console.log("  add `import './lib/fake-home.mjs'` above every repository import —")
  console.log('  static imports evaluate in source order, so it has to come first')
}

console.log(
  failures.length === 0
    ? `verify-script-home-isolation OK (${mounted.length} scripts mount the composer: ${promptMounted} PromptInput / ${chatMounted} Chat, all isolated)`
    : `verify-script-home-isolation: ${failures.length}/${mounted.length} script(s) not isolated`,
)
process.exit(failures.length === 0 ? 0 : 1)
