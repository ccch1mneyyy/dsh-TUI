/**
 * Claude inventory from real session controls over a scripted SDK, plus
 * instruction-file I/O in temporary directories. No CLI or network.
 * Run: node --import tsx/esm scripts/verify-claude-inventory.ts
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openClaudeSession } from '../src/backends/claude/session.js'
import { memoryChannelTokens } from '../src/backends/shared/channel-tokens.js'
import { claudeDeps, fakeClaudeSdk, tick } from './lib/claude-fake-sdk.js'

const root = mkdtempSync(join(tmpdir(), 'dsh-tui-inventory-'))
const cwd = join(root, 'project')
const configDir = join(root, 'user')
mkdirSync(join(cwd, '.claude'), { recursive: true })
mkdirSync(configDir)
writeFileSync(join(cwd, 'CLAUDE.md'), 'project instructions\n')
writeFileSync(join(cwd, '.claude', 'CLAUDE.md'), 'nested instructions\n')
const outside = join(root, 'outside.txt')
writeFileSync(outside, 'untouched')
let servers: unknown[] = [
  { name: 'project-mcp', status: 'connected', tools: [{ name: 'read' }, { name: 'write' }] },
  { name: 'user-mcp', status: 'needs-auth', scope: 'user' },
]
let commands = [
  { name: 'compact', description: 'Compact the conversation', argumentHint: '', builtin: true },
  { name: 'release', description: 'Prepare a release', argumentHint: '' },
]
const fake = fakeClaudeSdk(undefined, { mcpServerStatus: () => servers, supportedCommands: () => commands })
const session = await openClaudeSession(claudeDeps(fake.sdk, {
  cwd,
  env: { CLAUDE_CONFIG_DIR: configDir },
  channelTokens: memoryChannelTokens(),
}))
Object.assign(fake.queries[0]!, {
  supportedAgents: async () => [{ name: 'Explore', description: 'Inspect the codebase' }],
})
let passed = 0
const check = (label: string): void => { passed += 1; console.log(`PASS ${label}`) }

try {
  const { inventory, instructionFile, instructionFileSave } = await import('../src/backends/shared/inventory.js')
  const initial = await inventory(session)
  assert.deepEqual(initial.skills, [])
  assert.deepEqual(initial.subagents, [])
  check('inventory before init invents no skill or subagent catalog')

  let announcedInventory: ReturnType<typeof inventory> | undefined
  const unsubscribe = session.subscribe(events => {
    if (events.some(event => event.type === 'session.ready')) announcedInventory = inventory(session)
  })
  fake.queries[0]!.emit({
    type: 'system', subtype: 'init', session_id: session.ref.sessionId,
    model: 'claude-fixture', cwd,
    mcp_servers: [{ name: 'project-mcp', status: 'pending', source: 'project' }],
    skills: ['missing', 'release'], agents: ['unknown-agent', 'Explore'], slash_commands: ['release', 'compact'],
  })
  await tick()
  unsubscribe()
  assert.ok(announcedInventory, 'init announces the session')
  const view = await announcedInventory
  assert.deepEqual(view.mcpServers, [
    { name: 'project-mcp', status: 'connected', toolCount: 2, scope: 'project' },
    { name: 'user-mcp', status: 'needs-auth', scope: 'user' },
  ])
  check('live MCP status and count, init scope, unknown count omitted')
  assert.deepEqual(view.skills, [
    { name: 'missing', description: '', scope: null },
    { name: 'release', description: 'Prepare a release', scope: null },
  ])
  assert.deepEqual(view.subagents, [
    { name: 'unknown-agent', description: '' },
    { name: 'Explore', description: 'Inspect the codebase' },
  ])
  check('same-name descriptions enrich the init roster without adding commands or reordering it')
  assert.deepEqual(view.instructionFiles, [
    { path: join(cwd, 'CLAUDE.md'), scope: 'project', exists: true },
    { path: join(cwd, '.claude', 'CLAUDE.md'), scope: 'project', exists: true },
    { path: join(configDir, 'CLAUDE.md'), scope: 'user', exists: false },
  ])
  check('instruction paths and existence follow the session directories')

  servers = [{ name: 'project-mcp', status: 'disabled', source: 'local', tools: [] }]
  assert.deepEqual((await inventory(session)).mcpServers, [{ name: 'project-mcp', status: 'disabled', toolCount: 0, scope: 'local' }])
  check('each inventory call reads current MCP state')
  assert.deepEqual(await instructionFile(session, join(cwd, 'CLAUDE.md')), { path: join(cwd, 'CLAUDE.md'), text: 'project instructions\n' })
  check('listed instruction text is returned verbatim')
  const userFile = join(configDir, 'CLAUDE.md')
  assert.deepEqual(await instructionFileSave(session, userFile, '用户说明\n'), { path: userFile })
  assert.equal(readFileSync(userFile, 'utf8'), '用户说明\n')
  assert.equal((await inventory(session)).instructionFiles.find(file => file.path === userFile)?.exists, true)
  check('saving a listed missing file updates the real file and existence')

  await assert.rejects(instructionFile(session, outside), /not listed/u)
  await assert.rejects(instructionFileSave(session, outside, 'forbidden'), /not listed/u)
  assert.equal(readFileSync(outside, 'utf8'), 'untouched')
  check('unlisted paths are refused for both read and write')
  const nested = join(cwd, '.claude', 'CLAUDE.md')
  rmSync(nested)
  await assert.rejects(instructionFileSave(session, nested, 'stale selection'), /not listed/u)
  check('writes recheck the current inventory rather than an old selection')
  const unsupported = { ...session, capabilities: { native: {} } }
  await assert.rejects(inventory(unsupported), /^Error: unsupported$/u)
  check('a missing inventory capability reports unsupported')

  commands = []
  await session.capabilities.auth!.reconnect()
  const renewed = await inventory(session)
  assert.deepEqual(renewed.skills, [])
  assert.deepEqual(renewed.subagents, [])
  check('a replacement query does not inherit the old init catalogs')
  fake.queries[1]!.emit({ type: 'system', subtype: 'init', session_id: session.ref.sessionId, model: 'claude-fixture', cwd, skills: ['release'], agents: ['Explore'] })
  await tick()
  const replacement = await inventory(session)
  assert.deepEqual(replacement.skills, [{ name: 'release', description: '', scope: null }])
  assert.deepEqual(replacement.subagents, [{ name: 'Explore', description: '' }])
  check('the replacement query supplies its own catalog without the old descriptions')
} finally {
  await session.dispose()
  rmSync(root, { recursive: true, force: true })
}
console.log(`${passed} Claude inventory checks passed`)
