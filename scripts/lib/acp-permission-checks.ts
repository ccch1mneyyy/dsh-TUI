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
  assert.equal(event.request.command, [
    '/project/a.txt',
    'Proposed changes',
    'edit /project/a.txt', '-one', '-two', '+uno',
    'create /project/new.txt', '+fresh',
  ].join('\n'), 'locations, text and every diff reach the preview, a new file without a before side')
  return 1
}
