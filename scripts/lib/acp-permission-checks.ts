/** The approval preview carries what the agent supplied with its permission request. */
import assert from 'node:assert/strict'
import { AcpTranslator } from '../../src/backends/acp/translate.js'

export function verifyAcpPermissionPreview(): number {
  const event = new AcpTranslator('permission-preview').permission('preview', {
    sessionId: 'permission-preview',
    toolCall: {
      toolCallId: 'edit', title: 'Review two changes',
      locations: [{ path: '/project/a.txt', line: null }],
      content: [
        { type: 'content', content: { type: 'text', text: 'Proposed changes' } },
        { type: 'diff', path: '/project/a.txt', oldText: 'one\ntwo\n', newText: 'uno\n' },
        { type: 'diff', path: '/project/new.txt', oldText: null, newText: 'fresh' },
      ],
    },
    options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
  })
  assert.ok(event.type === 'permission.request')
  assert.equal(event.request.command, 'Proposed changes', 'command keeps non-diff text without duplicating raw diff lines')
  assert.deepEqual(event.request.locations, [{ path: '/project/a.txt' }], 'locations are carried structurally without null lines')
  assert.deepEqual(event.request.diffs, [
    { path: '/project/a.txt', oldText: 'one\ntwo\n', newText: 'uno\n' },
    { path: '/project/new.txt', oldText: null, newText: 'fresh' },
  ], 'every diff reaches the approval structurally, a new file with null oldText')
  return 3
}
