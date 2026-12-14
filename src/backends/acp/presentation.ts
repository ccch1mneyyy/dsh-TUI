import { posix, win32 } from 'node:path'
import type { ToolCallPresentation, ToolPresentationMeta, ToolResultPresentation } from '../../agent/presentation.js'
import type { AcpToolCallFields } from './protocol.js'

const record = (value: unknown): Record<string, unknown> | undefined => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const string = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined

export interface AcpPresentationPaths {
  readonly cwd: string
  readonly home: string
}

/** agy reports an MCP call as title `MCP Tool <tool>` with rawInput `{ ServerName, ToolName, Arguments }`. */
function mcpTool(call: AcpToolCallFields): { name: string; title: string; args: unknown } | undefined {
  const input = record(call.rawInput)
  const server = string(input?.ServerName)
  const tool = string(input?.ToolName)
  if (!server || !tool || call.title !== `MCP Tool ${tool}`) return undefined
  return { name: `mcp__${server}__${tool}`, title: `${server} › ${tool}`, args: input?.Arguments ?? {} }
}

const KINDS: Readonly<Record<string, readonly [string, ToolPresentationMeta]>> = {
  execute: ['Bash', { displayKey: 'tool-name-bash', category: 'exec' }],
  read: ['Read', { displayKey: 'tool-name-read', category: 'other' }],
  edit: ['Edit', { displayKey: 'tool-name-edit', category: 'mutate' }],
  delete: ['Edit', { displayKey: 'tool-name-edit', category: 'mutate' }],
  move: ['Edit', { displayKey: 'tool-name-edit', category: 'mutate' }],
  search: ['Grep', { displayKey: 'tool-name-grep', category: 'other' }],
  fetch: ['WebFetch', { displayKey: 'tool-name-webfetch', category: 'other' }],
}

const kind = (call: AcpToolCallFields): readonly [string, ToolPresentationMeta] => call.kind != null && Object.hasOwn(KINDS, call.kind) ? KINDS[call.kind]! : [call.kind ?? 'tool', { category: 'other' }]

export const acpToolName = (call: AcpToolCallFields): string => mcpTool(call)?.name ?? kind(call)[0]

/** Preserve native arguments, adding only aliases backed by reported values. */
export function acpToolInput(call: AcpToolCallFields): unknown {
  const mcp = mcpTool(call)
  if (mcp !== undefined) return mcp.args
  const raw = call.rawInput
  const input = record(raw)
  if (input === undefined && raw != null) return raw
  const args = { ...input }
  const path = string(args.file_path) ?? string(call.locations?.[0]?.path)
  if (path !== undefined) {
    args.file_path = path
    if (string(args.path) === undefined) args.path = path
  }
  if (call.kind === 'execute' && string(args.command) === undefined && typeof args.cmd === 'string') args.command = args.cmd
  if (call.kind === 'search' && string(args.pattern) === undefined && typeof args.query === 'string') args.pattern = args.query
  return args
}

export function acpDiffs(call: AcpToolCallFields): { path: string; oldText: string | null; newText: string }[] {
  return (call.content ?? []).flatMap(item => item.type === 'diff' && typeof item.path === 'string' && typeof item.newText === 'string'
    ? [{ path: item.path, oldText: typeof item.oldText === 'string' ? item.oldText : null, newText: item.newText }]
    : [])
}

function title(call: AcpToolCallFields): string {
  const input = record(acpToolInput(call))
  if (call.kind === 'execute') return string(input?.command) ?? call.title ?? acpToolName(call)
  if (call.kind === 'fetch') return string(input?.url) ?? call.title ?? acpToolName(call)
  return call.title ?? string(input?.file_path) ?? string(input?.pattern) ?? acpToolName(call)
}

/** A single-file read shows its path relative to cwd (else under `~/`); the card opens that same path. */
function readPath(call: AcpToolCallFields, context: AcpPresentationPaths | undefined): string | undefined {
  if (context === undefined || call.kind !== 'read' || (call.locations?.length ?? 0) > 1) return undefined
  const reported = string(record(acpToolInput(call))?.file_path)
  if (!reported || /^[a-z][a-z\d+.-]*:\/\//iu.test(reported)) return undefined
  return displayPath(reported, context)
}

function displayPath(reported: string, context: AcpPresentationPaths | undefined): string {
  if (context === undefined) return reported
  const windows = win32.isAbsolute(context.cwd) && !posix.isAbsolute(context.cwd)
  const paths = windows ? win32 : posix
  // agy can report `C:/x` as the URL pathname `/C:/x`.
  const absolute = paths.resolve(context.cwd, windows ? reported.replace(/^\/(?=[A-Za-z]:[\\/])/u, '') : reported)
  const slashes = (path: string): string => windows ? path.replace(/\\/gu, '/') : path
  const under = (base: string): string | undefined => {
    const relative = paths.relative(base, absolute)
    return relative === '..' || relative.startsWith('..' + paths.sep) || paths.isAbsolute(relative) ? undefined : slashes(relative)
  }
  const local = under(context.cwd)
  if (local !== undefined) return local || '.'
  const home = under(context.home)
  if (home !== undefined) return home === '' ? '~' : '~/' + home
  return slashes(absolute)
}

function diffHeading(call: AcpToolCallFields, label: string, diffs: ReturnType<typeof acpDiffs>, paths: AcpPresentationPaths | undefined): { title: string; filePath?: string } {
  if (diffs.length !== 1) return { title: label }
  const filePath = displayPath(diffs[0]!.path, paths)
  const description = call.title ?? ''
  const quoted = [...description.matchAll(/(["'`])([\s\S]*?)\1/gu)]
  for (const path of [diffs[0]!.path, filePath]) {
    if (path === '') continue
    // Match a whole reported/display path, not another directory or .bak file.
    const escaped = path.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
    const matches = description.matchAll(new RegExp(String.raw`(^|[\s"'\x60(\[{=:])${escaped}(?=$|[\s"'\x60)\]},;:!?])`, 'gu'))
    for (const match of matches) {
      const start = match.index + match[1]!.length
      const quote = quoted.find(part => start > part.index && start < part.index + part[0].length)
      if (quote !== undefined && (start !== quote.index + 1 || path.length !== quote[2]!.length)) continue
      return { title: description.slice(0, start) + filePath + description.slice(start + path.length), filePath }
    }
  }
  return { title: `${acpToolName(call)} ${filePath}${call.title ? ` · ${call.title}` : ''}`, filePath }
}

export function acpCallPresentation(call: AcpToolCallFields, paths?: AcpPresentationPaths): ToolCallPresentation {
  const mcp = mcpTool(call)
  if (mcp !== undefined) return { card: 'generic', title: mcp.title, category: 'other' }
  const filePath = readPath(call, paths)
  const label = filePath === undefined ? title(call) : `Read ${filePath}`
  const meta = kind(call)[1]
  if (call.kind === 'execute') {
    const cwd = string(record(call.rawInput)?.cwd)
    return { card: 'terminal', title: label, ...(cwd === undefined ? {} : { cwd }), ...(call.title && call.title !== label ? { description: call.title } : {}), ...meta }
  }
  const diffs = acpDiffs(call)
  if (diffs.length > 0 && ['edit', 'delete', 'move'].includes(call.kind ?? '')) return { card: 'diff', ...diffHeading(call, label, diffs, paths), diffs, ...meta }
  return { card: 'generic', title: label, ...(filePath === undefined ? {} : { filePath }), ...meta }
}

function searchResult(raw: unknown): Extract<ToolResultPresentation, { card: 'search' }> | undefined {
  const result = record(raw)
  if (result === undefined || typeof result.truncated !== 'boolean' || typeof result.total !== 'number' || !Number.isSafeInteger(result.total) || result.total < 0) return undefined
  if (Array.isArray(result.paths) && result.paths.every(path => typeof path === 'string')) {
    return { card: 'search', shape: 'paths', paths: result.paths, total: result.total, truncated: result.truncated }
  }
  if (!Array.isArray(result.files)) return undefined
  const files: { path: string; matches: { lineNumber: number; line: string }[] }[] = []
  for (const item of result.files) {
    const file = record(item)
    if (typeof file?.path !== 'string' || !Array.isArray(file.matches)) return undefined
    const matches: { lineNumber: number; line: string }[] = []
    for (const item of file.matches) {
      const match = record(item)
      if (typeof match?.line !== 'string' || typeof match.lineNumber !== 'number' || !Number.isSafeInteger(match.lineNumber) || match.lineNumber < 1) return undefined
      matches.push({ line: match.line, lineNumber: match.lineNumber })
    }
    files.push({ path: file.path, matches })
  }
  return { card: 'search', shape: 'matches', files, total: result.total, truncated: result.truncated }
}

export function acpResultPresentation(call: AcpToolCallFields, text: string, isError: boolean, paths?: AcpPresentationPaths): ToolResultPresentation {
  const content = text === '' ? [] : [{ type: 'text', text }]
  const mcp = mcpTool(call)
  if (mcp !== undefined) return { card: 'generic', title: mcp.title, content, category: 'other' }
  const filePath = readPath(call, paths)
  const label = filePath === undefined ? title(call) : `Read ${filePath}`
  const meta = kind(call)[1]
  const generic: ToolResultPresentation = { card: 'generic', title: label, content, ...(filePath === undefined ? {} : { filePath }), ...meta }
  const diffs = acpDiffs(call)
  if (diffs.length > 0) return { card: 'diff', ...diffHeading(call, label, diffs, paths), diffs, ...meta }
  const hasText = call.content?.some(item => item.type === 'content' && item.content.type === 'text') === true || typeof call.rawOutput === 'string'
  if (call.kind === 'execute' && hasText) {
    // A terminal id alone does not provide output or an exit status.
    return { card: 'terminal', title: label, output: text, ...meta }
  }
  if (call.kind === 'read' && hasText && !isError) {
    const path = filePath ?? string(record(acpToolInput(call))?.file_path)
    if (path !== undefined && (call.locations?.length ?? 0) <= 1) return { card: 'read', title: label, path, content, ...meta }
  }
  if (call.kind === 'search' && !isError) {
    const result = searchResult(call.rawOutput)
    if (result !== undefined) return { ...result, title: label, ...meta }
  }
  return generic
}
