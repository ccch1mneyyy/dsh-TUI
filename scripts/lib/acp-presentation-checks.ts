import assert from 'node:assert/strict'
import type { AgentEvent } from '../../src/agent/events.js'
import type { AcpToolCallFields } from '../../src/backends/acp/protocol.js'
import { AcpTranslator } from '../../src/backends/acp/translate.js'

export async function verifyAcpPresentation(): Promise<number> {
  let checks = 0
  const check = (value: unknown, label: string): void => { assert.ok(value, label); checks += 1 }
  const settle = (call: AcpToolCallFields, update: Partial<AcpToolCallFields> = {}, paths?: { readonly cwd: string; readonly home: string }): AgentEvent[] => {
    const translator = new AcpTranslator('cards', paths)
    return [
      ...translator.update({ sessionUpdate: 'tool_call', ...call }),
      ...translator.update({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: 'completed', ...update }),
      ...translator.promptEnd({ stopReason: 'end_turn' }),
    ]
  }
  const kinds = [
    ['execute', 'Bash', 'terminal', 'exec', 'tool-name-bash'],
    ['read', 'Read', 'generic', 'other', 'tool-name-read'],
    ['edit', 'Edit', 'generic', 'mutate', 'tool-name-edit'],
    ['delete', 'Edit', 'generic', 'mutate', 'tool-name-edit'],
    ['move', 'Edit', 'generic', 'mutate', 'tool-name-edit'],
    ['search', 'Grep', 'generic', 'other', 'tool-name-grep'],
    ['fetch', 'WebFetch', 'generic', 'other', 'tool-name-webfetch'],
    ['think', 'think', 'generic', 'other', undefined],
    ['other', 'other', 'generic', 'other', undefined],
    ['future-kind', 'future-kind', 'generic', 'other', undefined],
  ] as const
  for (const [kind, name, card, category, displayKey] of kinds) {
    const events = settle({ toolCallId: kind, kind, title: 'Human title', rawInput: { command: 'pwd', pattern: 'needle', url: 'https://example.test/' } })
    const event = events.find(e => e.type === 'tool.call')
    check(event?.type === 'tool.call' && event.name === name, kind + ': a stable tool name')
    check(event?.type === 'tool.call' && event.presentation?.card === card && 'category' in event.presentation && event.presentation.category === category && event.presentation.displayKey === displayKey, kind + ': shared card metadata')
  }
  const ask = { ServerName: 'dsh', ToolName: 'ask_dsh', Arguments: { question: '中文', command: 'an argument, not a shell command' } }
  const mcp = settle({ toolCallId: 'mcp', kind: 'execute', title: 'MCP Tool ask_dsh', rawInput: ask }, { status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'boom' } }] })
  const mcpCall = mcp.find(e => e.type === 'tool.call')
  const mcpResult = mcp.find(e => e.type === 'tool.result')
  check(mcpCall?.type === 'tool.call' && mcpCall.name === 'mcp__dsh__ask_dsh' && JSON.stringify(JSON.parse(mcpCall.argsJson)) === JSON.stringify(ask.Arguments), 'an agy MCP envelope keeps its MCP name and unwrapped arguments')
  check(mcpCall?.type === 'tool.call' && mcpCall.presentation?.card === 'generic' && mcpCall.presentation.title === 'dsh › ask_dsh' && mcpCall.presentation.displayKey === undefined, 'an MCP call renders as an MCP card, not Bash')
  check(mcpResult?.type === 'tool.result' && mcpResult.presentation?.card === 'generic' && mcpResult.presentation.title === 'dsh › ask_dsh' && mcpResult.presentation.displayKey === undefined && mcpResult.isError && mcpResult.text === 'boom', 'an MCP result keeps its card, failure and output')
  for (const [title, rawInput] of [['MCP Tool ask_dsh', { command: 'echo hi' }], ['Ordinary wrapper', ask]] as const) {
    const event = settle({ toolCallId: title, kind: 'execute', title, rawInput }).find(e => e.type === 'tool.call')
    check(event?.type === 'tool.call' && event.name === 'Bash' && event.presentation?.card === 'terminal', 'a partial MCP match stays a command: ' + title)
  }
  const input = { extra: { keep: true }, cmd: 'printf hello', cwd: '/work/中文 dir' }
  const command = settle({ toolCallId: 'cmd', kind: 'execute', title: 'Print greeting', rawInput: input }, { title: 'Finished greeting', content: [{ type: 'content', content: { type: 'text', text: 'hello' } }] })
  const call = command.find(e => e.type === 'tool.call')
  const result = command.find(e => e.type === 'tool.result')
  check(call?.type === 'tool.call' && call.presentation?.card === 'terminal' && call.presentation.title === 'printf hello' && call.presentation.cwd === input.cwd, 'terminal title and cwd retain reported values')
  check(call?.type === 'tool.call' && JSON.parse(call.argsJson).extra.keep === true && JSON.parse(call.argsJson).command === input.cmd && !('command' in input), 'argument aliases preserve native fields without mutation')
  check(result?.type === 'tool.result' && result.presentation?.card === 'terminal' && result.presentation.output === 'hello' && result.presentation.exitCode === undefined, 'terminal output has no invented exit code')

  const diff = { type: 'diff', path: '/work/中文 file.txt', newText: 'new content' } as const
  const edited = settle({ toolCallId: 'edit', kind: 'edit', title: 'Patch file', locations: [{ path: diff.path }], content: [diff] }, { content: [diff] })
  const editCall = edited.find(e => e.type === 'tool.call')
  const editResult = edited.find(e => e.type === 'tool.result')
  const callDiff = editCall?.type === 'tool.call' && editCall.presentation?.card === 'diff' ? editCall.presentation.diffs[0] : undefined
  const resultDiff = editResult?.type === 'tool.result' && editResult.presentation?.card === 'diff' ? editResult.presentation.diffs[0] : undefined
  check(callDiff !== undefined && 'oldText' in callDiff && callDiff.oldText === null && editCall?.type === 'tool.call' && JSON.parse(editCall.argsJson).file_path === diff.path, 'diff call preserves unknown before-image and file alias')
  check(resultDiff !== undefined && 'newText' in resultDiff && resultDiff.newText === 'new content', 'result diff reaches the card')
  check(editCall?.type === 'tool.call' && JSON.parse(editCall.argsJson).path === diff.path, 'file location also supplies the native path alias')
  const structured = editResult?.type === 'tool.result' ? editResult.structured as { diffs?: unknown[] } : undefined
  check(JSON.stringify(structured?.diffs) === JSON.stringify([{ path: diff.path, oldText: null, newText: diff.newText }]), 'structured diffs use the shared before/after shape')
  const work = { cwd: '/work', home: '/home/person' }
  const late = settle({ toolCallId: 'late', kind: 'move', title: 'Move later' }, { content: [{ ...diff, oldText: 'old' }] }, work)
  check(late.some(e => e.type === 'tool.call' && e.presentation?.card === 'generic') && late.some(e => e.type === 'tool.result' && e.presentation?.card === 'diff'), 'result-only diff upgrades a generic card')
  const diffHeadings = (events: AgentEvent[]): unknown[] => events.flatMap(e => (e.type === 'tool.call' || e.type === 'tool.result') && e.presentation?.card === 'diff' ? [[e.presentation.title, e.presentation.filePath]] : [])
  assert.deepEqual(diffHeadings(late), [['Edit 中文 file.txt · Move later', '中文 file.txt']], 'a result-only single-file diff names its file relative to cwd')
  const single = settle({ toolCallId: 'single', kind: 'edit', title: 'Patch file', content: [diff] }, {}, work)
  assert.deepEqual(diffHeadings(single), [['Edit 中文 file.txt · Patch file', '中文 file.txt'], ['Edit 中文 file.txt · Patch file', '中文 file.txt']], 'a single-file diff call names its file too')
  const multiple = settle({ toolCallId: 'multiple', kind: 'edit', title: 'Patch two files', content: [diff, { ...diff, path: '/work/other.txt' }] }, {}, work)
  assert.deepEqual(diffHeadings(multiple), [['Patch two files', undefined], ['Patch two files', undefined]], 'a multi-file diff keeps its label and names no single file')
  checks += 3
  for (const [title, expected] of [
    ['Edit 中文 file.txt', 'Edit 中文 file.txt'],
    ['Patch 中文 file.txt to update imports', 'Patch 中文 file.txt to update imports'],
    ['Edit /work/中文 file.txt', 'Edit 中文 file.txt'],
    ['Compare 中文 file.txt.bak', 'Edit 中文 file.txt · Compare 中文 file.txt.bak'],
    ['Compare other/中文 file.txt', 'Edit 中文 file.txt · Compare other/中文 file.txt'],
    ['Compare "/work/中文 file.txt backup"', 'Edit 中文 file.txt · Compare "/work/中文 file.txt backup"'],
    ['Compare `中文 file.txt backup`', 'Edit 中文 file.txt · Compare `中文 file.txt backup`'],
    ['Compare "other 中文 file.txt backup"', 'Edit 中文 file.txt · Compare "other 中文 file.txt backup"'],
    ['', 'Edit 中文 file.txt'],
  ] as const) {
    const named = settle({ toolCallId: 'named', kind: 'edit', title, content: [diff] }, {}, work)
    assert.deepEqual(diffHeadings(named), [[expected, '中文 file.txt'], [expected, '中文 file.txt']], 'single diff target is named once without losing its description: ' + title)
    checks += 1
  }
  const quoted = settle({ toolCallId: 'quoted', kind: 'edit', title: 'Patch "a[1]+b.ts"', content: [{ ...diff, path: '/work/a[1]+b.ts' }] }, {}, work)
  assert.deepEqual(diffHeadings(quoted), [['Patch "a[1]+b.ts"', 'a[1]+b.ts'], ['Patch "a[1]+b.ts"', 'a[1]+b.ts']], 'quoted file names are matched literally')
  const windowsDiff = { ...diff, path: 'C:\\work\\src\\hello world.ts' }
  const windows = settle({ toolCallId: 'windows', kind: 'edit', title: 'Edit ' + windowsDiff.path, content: [windowsDiff] }, {}, { cwd: 'C:\\work', home: 'C:\\Users\\Person' })
  assert.deepEqual(diffHeadings(windows), [['Edit src/hello world.ts', 'src/hello world.ts'], ['Edit src/hello world.ts', 'src/hello world.ts']], 'a raw Windows target becomes the same displayed clickable path')
  const lateNamed = settle({ toolCallId: 'late-named', kind: 'move', title: 'Move later' }, { title: 'Moved /work/中文 file.txt', content: [diff] }, work)
  assert.deepEqual(diffHeadings(lateNamed), [['Moved 中文 file.txt', '中文 file.txt']], 'result-only diffs use the updated title without duplicating the target')
  checks += 3
  const read = settle({ toolCallId: 'read', kind: 'read', locations: [{ path: diff.path }] }, { content: [{ type: 'content', content: { type: 'text', text: 'file body' } }] })
  check(read.some(e => e.type === 'tool.result' && e.presentation?.card === 'read' && e.presentation.path === diff.path && e.presentation.content?.[0]?.text === 'file body'), 'read pairs observed path and text')
  const checkPath = (path: string, shown: string, paths: { readonly cwd: string; readonly home: string }, location = false): void => {
    const input: AcpToolCallFields = { toolCallId: 'path', kind: 'read', title: `File ${path}`, rawInput: location ? { keep: true } : { file_path: path, keep: true }, ...(location ? { locations: [{ path }] } : {}) }
    const events = settle(input, { content: [{ type: 'content', content: { type: 'text', text: 'file body' } }] }, paths)
    const called = events.find(e => e.type === 'tool.call')
    const ended = events.find(e => e.type === 'tool.result')
    assert.deepEqual({
      call: called?.type === 'tool.call' && called.presentation?.card === 'generic' ? [called.presentation.title, called.presentation.filePath] : undefined,
      result: ended?.type === 'tool.result' && ended.presentation?.card === 'read' ? [ended.presentation.title, ended.presentation.path] : undefined,
      args: called?.type === 'tool.call' ? JSON.parse(called.argsJson) : undefined,
    }, { call: [`Read ${shown}`, shown], result: [`Read ${shown}`, shown], args: { file_path: path, path, keep: true } }, 'read path display and file target: ' + path)
    checks += 1
  }
  checkPath('/work/project/src/中文 file.ts', 'src/中文 file.ts', { cwd: '/work/project', home: '/home/person' })
  checkPath('/shared/data.json', '/shared/data.json', { cwd: '/work/project', home: '/home/person' })
  checkPath('C:\\Users\\Person\\.gemini\\guide.txt', '~/.gemini/guide.txt', { cwd: 'D:\\code\\project', home: 'C:\\Users\\Person' })
  checkPath('/C:/shared/data.json', 'C:/shared/data.json', { cwd: 'C:/work/project', home: 'C:/Users/Person' }, true)
  const search = settle({ toolCallId: 'search', kind: 'search', rawInput: { query: 'needle' } }, { rawOutput: { paths: ['a.txt', '中文.txt'], total: 2, truncated: false } })
  check(search.some(e => e.type === 'tool.call' && JSON.parse(e.argsJson).pattern === 'needle') && search.some(e => e.type === 'tool.result' && e.presentation?.card === 'search' && e.presentation.shape === 'paths' && e.presentation.total === 2), 'explicit search shape and pattern map')
  const unknownSearch = settle({ toolCallId: 'search-unknown', kind: 'search' }, { rawOutput: { paths: ['a.txt'] } })
  check(unknownSearch.some(e => e.type === 'tool.result' && e.presentation?.card === 'generic'), 'unknown search completeness is not invented')
  const terminal = settle({ toolCallId: 'terminal', kind: 'execute', title: 'Run task' }, { content: [{ type: 'terminal', terminalId: 'term-7' }] })
  check(terminal.some(e => e.type === 'tool.result' && e.presentation?.card === 'generic' && (e.structured as { terminals?: string[] })?.terminals?.[0] === 'term-7'), 'terminal reference without bytes stays generic and retains identity')
  for (const boundary of ['error', 'cancel', 'replay']) {
    const pending = new AcpTranslator('terminal-' + boundary)
    pending.update({ sessionUpdate: 'tool_call', toolCallId: 'pending', kind: 'execute', content: [{ type: 'terminal', terminalId: 'unreleased' }] })
    const events = boundary === 'error' ? pending.promptFailed('lost') : boundary === 'cancel' ? pending.promptEnd({ stopReason: 'cancelled' }) : pending.replayEnd()
    check(events.some(e => e.type === 'tool.result' && (e.structured as { terminals?: string[] })?.terminals?.[0] === 'unreleased'), 'pending terminal identity survives ' + boundary)
  }

  const named = (uri: string) => ({ type: 'resource_link', name: '设计 说明 (初稿)', uri })
  const links = [named('https://example.test/a.txt'), named('https://example.test/b.txt')]
  const chat = new AcpTranslator('resource-links')
  const said = [
    ...chat.update({ sessionUpdate: 'agent_message_chunk', content: links[0] }),
    ...chat.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n' } }),
    ...chat.update({ sessionUpdate: 'agent_message_chunk', content: links[1] }),
    ...chat.promptEnd({ stopReason: 'end_turn' }),
  ].find(e => e.type === 'assistant.message')
  const listed = settle({ toolCallId: 'resource-links', kind: 'other' }, { content: links.map(content => ({ type: 'content' as const, content })) }).find(e => e.type === 'tool.result')
  const shown = '设计 说明 (初稿) — https://example.test/a.txt\n设计 说明 (初稿) — https://example.test/b.txt'
  assert.deepEqual([said?.type === 'assistant.message' ? said.blocks : undefined, listed?.type === 'tool.result' ? listed.text : undefined],
    [[{ type: 'text', text: shown }], shown], 'same-name resource links keep their distinct URIs in assistant text and tool results')
  checks += 1

  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0N8AAAAASUVORK5CYII='
  const image = { type: 'image', data, mimeType: 'image/jpeg' } as const
  const translated = new AcpTranslator('images')
  const events = [
    ...translated.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'picture' } }),
    ...translated.update({ sessionUpdate: 'user_message_chunk', content: image }),
    ...translated.update({ sessionUpdate: 'agent_message_chunk', content: image }),
    ...translated.replayEnd(),
  ]
  const user = events.find(e => e.type === 'user.message')
  const assistant = events.find(e => e.type === 'assistant.message')
  check(user?.type === 'user.message' && user.images?.length === 1 && user.text === 'picture', 'replay user images accompany merged text')
  check(assistant?.type === 'assistant.message' && assistant.images?.length === 1, 'image-only assistant message is retained')
  const ref = assistant?.type === 'assistant.message' ? assistant.images?.[0] : undefined
  check(ref?.width === 1 && ref.height === 1 && ref.mediaType === 'image/png', 'known dimensions and MIME come from bytes')
  check(ref !== undefined && Buffer.from(await ref.read()).equals(Buffer.from(data, 'base64')), 'image read returns decoded original bytes')
  if (ref !== undefined) await assert.rejects(ref.read(AbortSignal.abort()), { name: 'AbortError' })
  check(ref !== undefined, 'aborted image read rejects')
  const toolImage = settle({ toolCallId: 'img-tool', kind: 'read' }, { content: [{ type: 'content', content: image }] })
  check(toolImage.some(e => e.type === 'tool.result' && e.images?.length === 1 && e.images[0].id === ref?.id), 'tool images preserve content identity')
  const pending = new AcpTranslator('pending-image')
  pending.update({ sessionUpdate: 'tool_call', toolCallId: 'pending-image', kind: 'read', content: [{ type: 'content', content: image }] })
  check(pending.promptFailed('connection lost').some(e => e.type === 'tool.result' && e.isError && e.images?.length === 1), 'interrupted tool retains its observed image')
  const failedDiff = settle({ toolCallId: 'failed-edit', kind: 'edit' }, { status: 'failed', content: [diff] })
  check(failedDiff.some(e => e.type === 'tool.result' && e.isError && e.presentation?.card === 'diff'), 'failed result event retains a reported diff')
  const matches = settle({ toolCallId: 'matches', kind: 'search' }, { rawOutput: { files: [{ path: 'a.txt', matches: [{ lineNumber: 9, line: 'needle' }] }], total: 1, truncated: true } })
  check(matches.some(e => e.type === 'tool.result' && e.presentation?.card === 'search' && e.presentation.shape === 'matches' && e.presentation.truncated && e.presentation.files[0]?.matches[0]?.lineNumber === 9), 'structured search preserves reported lines and truncation')
  const invalid = new AcpTranslator('invalid-image')
  check(invalid.update({ sessionUpdate: 'agent_message_chunk', content: { ...image, data: 'not base64!' } }).length === 0, 'malformed base64 does not create a corrupt attachment')
  const unknown = new AcpTranslator('unknown-image')
  const unknownEvents = [...unknown.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', mimeType: 'image/avif', data: Buffer.from('opaque').toString('base64') } }), ...unknown.replayEnd()]
  check(unknownEvents.some(e => e.type === 'assistant.message' && e.images?.[0]?.width === 0 && e.images[0].height === 0 && e.images[0].mediaType === 'image/avif'), 'unmeasured dimensions remain unknown')
  return checks
}
