/** Supplied permission details survive into the shared approval panel. */
import assert from 'node:assert/strict'
import type { AcpPermissionRequest } from '../../src/backends/acp/protocol.js'
import { AcpTranslator } from '../../src/backends/acp/translate.js'
import { PermissionStore } from '../../src/channel/permissions.js'

export function verifyAcpPermissionPreview(): number {
  let checks = 0
  const ok = (condition: unknown, message: string): void => { assert.ok(condition, message); checks += 1 }
  const translator = new AcpTranslator('permission-preview')
  const input = { path: '/project/a.txt', replacement: 'model input remains unchanged' }
  const params: AcpPermissionRequest = {
    sessionId: 'permission-preview',
    toolCall: {
      toolCallId: 'edit', title: 'Review two changes', rawInput: input,
      locations: [{ path: '/project/a.txt', line: 7 }, { path: 'C:\\目录\\b.txt', line: null }, { path: '/project/other.txt' }],
      content: [
        { type: 'content', content: { type: 'text', text: 'Proposed changes' } },
        { type: 'diff', path: '/project/a.txt', oldText: 'old one\nold two\n', newText: 'new one\nnew two\n' },
        { type: 'diff', path: '/project/a.txt', oldText: 'second before', newText: 'second after' },
        { type: 'diff', path: 'C:\\目录\\b.txt', newText: 'unknown before' },
      ],
    },
    options: [
      { optionId: 'allow-exact', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'keep-exact', name: 'Always for this scope', kind: 'allow_always' },
      { optionId: 'reject-exact', name: 'Reject', kind: 'reject_always' },
    ],
  }
  const event = translator.permission('preview', params)
  assert.equal(event.type, 'permission.request')
  const view = event.request
  const command = view.command ?? ''
  ok(command.includes('-old one\n-old two') && command.includes('+new one\n+new two'), 'approval previews show both supplied sides of a diff')
  ok(command.includes('-second before') && command.includes('+second after') && command.includes('+unknown before'), 'all diff entries survive, including repeated paths')
  ok(command.indexOf('-old one') < command.indexOf('-second before') && command.indexOf('-second before') < command.indexOf('+unknown before'), 'diff entries retain their reported order')
  ok(command.includes('/project/a.txt:7') && command.includes('C:\\目录\\b.txt') && command.includes('/project/other.txt') && !command.includes(':null'), 'all supplied locations retain full paths and optional line numbers')
  ok(command.includes('Proposed changes'), 'regular content remains in the preview alongside diffs')
  ok(view.input === input && view.callId === 'edit' && view.displayName === 'Review two changes', 'presentation leaves model input and call identity intact')
  ok(view.blockedPath === undefined && view.reason === undefined, 'affected locations do not invent a blocked path or permission reason')
  assert.deepEqual(view.options, [
    { id: 'allow-exact', label: 'Allow once', kind: 'allow-once' },
    { id: 'keep-exact', label: 'Always for this scope', kind: 'allow-always' },
    { id: 'reject-exact', label: 'Reject', kind: 'reject' },
  ])
  checks += 1

  let settlements = 0
  const store = new PermissionStore()
  store.park({ sessionId: params.sessionId, request: view, settle: () => { settlements += 1 } })
  ok(store.getSnapshot()?.command === command && settlements === 0, 'the actual approval-panel snapshot receives the preview without approving')

  for (const oldText of [undefined, null, '']) {
    const unknown = translator.permission('missing-before', {
      ...params,
      toolCall: { toolCallId: 'unknown', content: [{ type: 'diff', path: '/project/new.txt', ...(oldText === undefined ? {} : { oldText }), newText: 'new\n' }] },
    })
    assert.equal(unknown.type, 'permission.request')
    ok(unknown.request.command?.includes('Previous content was not provided') === (oldText == null), `unprovided old content is distinct from a known empty string (${String(oldText)})`)
    ok(unknown.request.command?.includes('+new') && !unknown.request.command.includes('-new'), 'new content is not invented as the before-image')
  }

  const noFinalNewline = translator.permission('no-newline', {
    ...params, toolCall: { toolCallId: 'endings', content: [{ type: 'diff', path: '/project/eof', oldText: 'before', newText: 'after\n' }] },
  })
  assert.equal(noFinalNewline.type, 'permission.request')
  ok(noFinalNewline.request.command?.includes('-before\n\\ No newline at end of file') && noFinalNewline.request.command?.endsWith('+after'), 'a missing final newline stays distinguishable from a supplied final newline')

  const literal = translator.permission('literal', {
    ...params, toolCall: { toolCallId: 'literal', content: [{ type: 'diff', path: '/project/literal', oldText: '\\ No newline at end of file\n', newText: '' }] },
  })
  assert.equal(literal.type, 'permission.request')
  ok(literal.request.command?.includes('-\\ No newline at end of file') && literal.request.command.endsWith('+++ /project/literal'), 'literal marker-like source remains content and a supplied empty replacement stays empty')

  const chinese = translator.permission('locale', {
    ...params, toolCall: { toolCallId: 'locale', content: [{ type: 'diff', path: '/project/new', oldText: null, newText: '新内容' }] },
  }, 'zh')
  assert.equal(chinese.type, 'permission.request')
  ok(chinese.request.command?.includes('未提供变更前内容') && chinese.request.command.includes('文件末尾无换行'), 'permission annotations follow the supplied host language')

  const location = translator.permission('location', { ...params, toolCall: { toolCallId: 'read', locations: [{ path: '/project/only.txt', line: 12 }] } })
  assert.equal(location.type, 'permission.request')
  ok(location.request.command === '/project/only.txt:12' && location.request.blockedPath === undefined, 'locations alone provide a visible action without claiming an out-of-bounds path')
  return checks
}
