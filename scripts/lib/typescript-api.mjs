/**
 * TypeScript 7 programmatic API adapter for repository verification scripts.
 *
 * TypeScript 7's root entry only exports the compiler version, and the classic
 * in-process `ts.*` compiler API is gone. Source parsing/transpiling now goes
 * through the out-of-process `typescript/sync` API, while AST node guards,
 * kinds and enums live in `typescript/ast`. This module exposes the small
 * subset of the old `ts` surface those scripts use, backed by the new API, so
 * they keep a single import seam instead of each reinventing the bridge.
 */
import { API, JsxEmit, ModuleKind, formatDiagnostics } from 'typescript/sync'
import * as ast from 'typescript/ast'

let api
const leases = []

function getApi() {
  if (api === undefined) {
    api = new API({ cwd: process.cwd() })
    process.once('exit', () => {
      try {
        api.close()
      } catch {
        // Process teardown: the worker is already reaped.
      }
    })
  }
  return api
}

/**
 * Old signature: (fileName, sourceText, languageVersion, setParentNodes?, scriptKind?).
 * The native parser always targets current syntax; only scriptKind is selectable.
 */
function createSourceFile(fileName, sourceText, _languageVersion, _setParentNodes, scriptKind) {
  const lease = getApi().createSourceFile(fileName, sourceText, scriptKind === undefined ? {} : { scriptKind })
  leases.push(lease)
  return lease.sourceFile
}

function forEachChild(node, visitor) {
  return node.forEachChild(visitor)
}

function transpileModule(input, options = {}) {
  const { fileName, compilerOptions } = options
  return getApi().transpileModule(input, { fileName, compilerOptions })
}

function readConfigFile(fileName) {
  return getApi().readConfigFile(fileName)
}

function formatDiagnostic(diagnostic, host) {
  return formatDiagnostics([diagnostic], host)
}

/** The dependency-scanning subset of the old `preProcessFile` used here. */
function preProcessFile(sourceText) {
  const sourceFile = createSourceFile('__preprocess__.js', sourceText, ast.ScriptTarget.Latest, true, ast.ScriptKind.JS)
  const importedFiles = []
  const visit = node => {
    if ((ast.isImportDeclaration(node) || ast.isExportDeclaration(node))
      && node.moduleSpecifier !== undefined && ast.isStringLiteral(node.moduleSpecifier)) {
      importedFiles.push({ fileName: node.moduleSpecifier.text })
    } else if (ast.isCallExpression(node)) {
      const callee = node.expression
      const isDynamicImport = callee.kind === ast.SyntaxKind.ImportKeyword
      const isRequire = ast.isIdentifier(callee) && callee.text === 'require'
      const argument = node.arguments[0]
      if ((isDynamicImport || isRequire) && node.arguments.length === 1
        && argument !== undefined && ast.isStringLiteral(argument)) {
        importedFiles.push({ fileName: argument.text })
      }
    }
    node.forEachChild(visit)
  }
  sourceFile.forEachChild(visit)
  return { importedFiles }
}

export default {
  ...ast,
  JsxEmit,
  ModuleKind,
  // TS7 renamed these node guards; keep the names the scripts were written against.
  isMethodSignature: ast.isMethodSignatureDeclaration,
  isPropertySignature: ast.isPropertySignatureDeclaration,
  isStringLiteralLike: ast.isStringLiteralLikeNode,
  createSourceFile,
  forEachChild,
  transpileModule,
  readConfigFile,
  formatDiagnostic,
  preProcessFile,
}
