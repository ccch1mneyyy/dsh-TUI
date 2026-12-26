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
import ts from './lib/typescript-api.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SCRIPTS = join(ROOT, 'scripts')
const SUFFIXES = ['.mjs', '.ts', '.tsx']
// Keep separate coverage floors so losing either composer entry fails the gate.
const MIN_PROMPT = 20
const MIN_CHAT = 100
const COMPONENT = /(?:^|\/)(?:src|lib\/types)\/(components\/PromptInput|screens\/Chat)\.js$/
const local = path => /^\.\.?\//.test(path)
const ownsHome = path => local(path) && /(?:^|\/)fake-home\.mjs$/.test(path)
const landsAfter = path =>
  `imports ${path} before the fake home, which then lands too late to redirect that module's DATA_DIR`

function dynamicPath(node) {
  if (!ts.isCallExpression(node) || node.expression.kind !== ts.SyntaxKind.ImportKeyword) return
  const path = node.arguments[0]
  if (path && ts.isStringLiteralLike(path)) return path
}

// Parse all three script formats as ESM, including files with only dynamic imports.
function parseScript(source, fileName) {
  return ts.createSourceFile(fileName, source + '\nexport {}', ts.ScriptTarget.Latest, false)
}

function runtimeImports(file) {
  const statics = []
  const components = new Set()
  function record(path) {
    const part = COMPONENT.exec(path)?.[1]
    if (part) components.add(part)
  }
  function visit(node) {
    if (ts.isTypeNode(node)) return
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const path = node.moduleSpecifier
      if (path && ts.isStringLiteralLike(path) && !node.importClause?.isTypeOnly && !node.isTypeOnly) {
        statics.push(path.text)
        record(path.text)
      }
      return
    }
    const path = dynamicPath(node)
    if (path) record(path.text)
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(file, visit)
  return { statics, components }
}

// An early import in a module-body statement can pin DATA_DIR. Function bodies
// defer their work, except for a function expression called by that statement.
function eagerLocal(node) {
  if (ts.isFunctionLike(node) || ts.isTypeNode(node)) return
  const path = dynamicPath(node)
  if (path && local(path.text)) return path
  if (ts.isCallExpression(node)) {
    let callee = node.expression
    while (ts.isParenthesizedExpression(callee)) callee = callee.expression
    if (ts.isFunctionExpression(callee) || ts.isArrowFunction(callee)) {
      const invoked = ts.forEachChild(callee, eagerLocal)
      if (invoked) return invoked
    }
  }
  return ts.forEachChild(node, eagerLocal)
}

function* inOrder(statements) {
  for (const statement of statements) {
    if (ts.isBlock(statement)) yield* inOrder(statement.statements)
    else yield statement
  }
}

function assignedHome(node) {
  if (!ts.isPropertyAccessExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return
  const env = node.expression
  if (!ts.isIdentifier(env.expression) || env.expression.text !== 'process' || env.name.text !== 'env') return
  const key = node.name.text
  if (key === 'HOME' || key === 'USERPROFILE') return key
}

function bodyOwnershipProblem(file) {
  const assigned = new Set()
  for (const statement of inOrder(file.statements)) {
    let expression = ts.isExpressionStatement(statement) ? statement.expression : undefined
    const declarations = ts.isVariableStatement(statement) ? statement.declarationList.declarations : undefined
    const initializer = declarations?.length === 1 ? declarations[0].initializer : expression
    const awaited = initializer && ts.isAwaitExpression(initializer) ? initializer.expression : undefined
    const early = eagerLocal(statement)
    if (early) {
      if (awaited && dynamicPath(awaited) === early && ownsHome(early.text)) return
      return landsAfter(early.text)
    }
    while (expression && ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const key = assignedHome(expression.left)
      if (key) assigned.add(key)
      expression = expression.right
    }
    if (assigned.size === 2) return
  }
  return "relies on the machine's real HOME"
}

function inspectScript(source, fileName = 'script.tsx') {
  let file = parseScript(source, fileName)
  let imports = runtimeImports(file)
  // TS erases type-only and unused bound imports. Classify the emitted runtime
  // edges before deciding either coverage or which static module pins DATA_DIR.
  if (imports.components.size && !fileName.endsWith('.mjs') && imports.statics.length) {
    const emitted = ts.transpileModule(source, {
      fileName,
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve },
    })
    file = parseScript(emitted.outputText, fileName)
    imports = runtimeImports(file)
  }
  const { components, statics } = imports
  if (components.size === 0) return { components }
  // ESM evaluates static dependencies in source order before the module body.
  const first = statics.find(path => local(path) || COMPONENT.test(path))
  const issue = first === undefined ? bodyOwnershipProblem(file) : ownsHome(first) ? undefined : landsAfter(first)
  return { components, issue }
}

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return walk(path)
    return SUFFIXES.some(suffix => entry.name.endsWith(suffix)) ? [path] : []
  })
}

// Exercise the public scan, including the coverage set, with inert source fixtures.
const fixture = name => readFileSync(join(SCRIPTS, 'fixtures', name), 'utf8')
const orderFixture = fixture('home-before-dynamic-chat.txt')
const dynamicFixture = fixture('dynamic-history-before-home.txt')
const blockFixture = fixture('block-home-before-dynamic-chat.txt')
for (const source of [
  orderFixture,
  dynamicFixture,
  `{${dynamicFixture}}`,
  dynamicFixture.replace("await import('../src/history.js')", "await (async () => import('../src/history.js'))()"),
  "import type fixtureHome from './lib/fake-home.mjs'\n" + dynamicFixture,
  "import unused from './lib/fake-home.mjs'\n" + dynamicFixture,
]) {
  const { components, issue } = inspectScript(source)
  if (!components.has('screens/Chat') || issue !== landsAfter('../src/history.js')) {
    throw new Error('expected an early history import to invalidate later HOME ownership')
  }
}
if (inspectScript(blockFixture).issue !== undefined || inspectScript('if (flag) ' + blockFixture).issue === undefined) {
  throw new Error('expected only an unconditional block to own HOME before history loads')
}
const chatImport = "import('../src/screens/Chat.js')"
for (const source of [
  '// const { Chat } = await ' + chatImport,
  '/* ' + chatImport + ' */',
  'const sample = ' + JSON.stringify(chatImport),
  "type Sample = typeof import('../src/screens/Chat.js')",
  "import type { Chat } from '../src/screens/Chat.js'",
  "import { Chat } from '../src/screens/Chat.js'\ntype Sample = typeof Chat",
  "const text = \"import '../src/components/PromptInput.js'\"",
]) {
  if (inspectScript(source).components.size) throw new Error('inert source counted toward composer coverage')
}
const fakeOwner = inspectScript("// import './lib/fake-home.mjs'\nawait " + chatImport)
if (!fakeOwner.issue || fakeOwner.components.size !== 1) throw new Error('a commented owner cannot isolate a real import')
const mixed = inspectScript("import './lib/fake-home.mjs'\nawait /* runtime */ " + chatImport
  + "\n// await import('../src/components/PromptInput.js')")
if (mixed.issue !== undefined || mixed.components.size !== 1 || !mixed.components.has('screens/Chat')) {
  throw new Error('expected only the executed Chat import to count toward coverage')
}

const mounted = []
const failures = []
let promptMounted = 0
let chatMounted = 0
for (const path of walk(SCRIPTS)) {
  const { components, issue } = inspectScript(readFileSync(path, 'utf8'), path)
  if (components.size === 0) continue
  const name = relative(ROOT, path)
  mounted.push(name)
  if (components.has('components/PromptInput')) promptMounted += 1
  if (components.has('screens/Chat')) chatMounted += 1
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
