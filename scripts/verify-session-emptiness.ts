/**
 * Empty-session classification must never hide or offer to delete real history.
 * Run: node --import tsx/esm scripts/verify-session-emptiness.ts
 * Logs and preferences are isolated under a disposable temporary directory.
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { type Session, SessionId } from '@deepseek-ai/dsh-session'
import { createSession, freshHeader } from './lib/dsh-runtime.mjs'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as JsonlSessionPersistenceModule from '@deepseek-ai/dsh-session-persistence-jsonl'
import { settled } from './lib/term-test.mjs'

const JsonlSessionPersistence = 'default' in JsonlSessionPersistenceModule ? JsonlSessionPersistenceModule.default : JsonlSessionPersistenceModule

const root = mkdtempSync(join(tmpdir(), 'dsh-tui-empty-'))
process.env.HOME = root
process.env.USERPROFILE = root
process.env.DSH_HOME = join(root, 'dsh')
process.env.DSH_TUI_SESSION_ROOT = join(root, 'logs')
const cwd = join(root, 'project')
const indexFile = join(root, '.dsh-tui', 'session-index.json')
const { digestSession, recoverSessionTitle, HEAD_MAX_FRAMES, HEAD_WINDOW_BYTES } = await import('../src/dsh-adapter/sessions/digest.js')
const { listSummaries } = await import('../src/dsh-adapter/sessions/list.js')
const { noteBranch, readIndex } = await import('../src/dsh-adapter/sessions/store.js')
const { readListingSnapshot } = await import('../src/dsh-adapter/sessions/snapshot.js')
const { JSONL_PERSISTENCE } = await import('../src/dsh-adapter/sessions/jsonl-provider.js')
const { buildView, DEFAULT_FILTERS } = await import('../src/sessions/view.js')
const { createSessionMetadataActions } = await import('../src/dsh-adapter/channel/session-metadata.js')

let failures = 0
async function test(name: string, run: () => Promise<void> | void) {
  try {
    rmSync(indexFile, { force: true })
    await run()
    console.log(`PASS ${name}`)
  } catch (error) {
    failures++
    console.error(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

type Row = Record<string, unknown>
type CachedIndex = {
  version: number
  entries: Record<string, { branch?: string; derived: { hasPrompt?: boolean } }>
}
const frame = (rows: readonly unknown[]) => zstdCompressSync(Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n'))
const prompt = (content: unknown = [{ type: 'text', text: 'saved question' }]): Row => ({
  type: 'user/message', seq: 1, time: 1, data: { content, source: { kind: 'user' } },
})
const policy: Row = { type: 'sandbox/mode', seq: 0, time: 0, data: { mode: 'workspace-write' } }
const corruptFrame = zstdCompressSync(Buffer.from(JSON.stringify(prompt()) + '\n'), {
  params: { [constants.ZSTD_c_checksumFlag]: 1 },
})
corruptFrame[corruptFrame.length - 1] ^= 0xff

function fixture(id: string, frames: readonly Buffer[]) {
  const header = { type: 'session', version: 0, id, createdAt: 1, cwd }
  const path = join(root, `${id}.zstd`)
  writeFileSync(path, Buffer.concat([frame([header]), ...frames]))
  const source = {
    listSnapshots: async () => [{ header, revision: String(statSync(path).size) }],
    locate: () => ({ kind: 'jsonl', path }),
  }
  return { path, source }
}

async function assertVisible(source: Parameters<typeof listSummaries>[0]) {
  for (const cache of ['cold', 'warm']) {
    const summaries = await listSummaries(source)
    assert.equal(summaries.length, 1)
    assert.equal(summaries[0]!.hasPrompt, true, `${cache}: not proven empty`)
    const view = buildView(summaries, DEFAULT_FILTERS, {
      cwd, branch: undefined, currentId: 'new-launch', sameProject: (a, b) => a === b,
    })
    assert.equal(view.shown, 1, `${cache}: visible after reopening /resume`)
    assert.deepEqual(view.emptyIds, [], `${cache}: never a cleanup candidate`)
  }
}

try {
  await test('a complete boot-only log is still empty', async () => {
    const { path, source } = fixture('boot', [frame([policy])])
    assert.equal(digestSession(path, cwd).hasPrompt, false)
    assert.equal((await listSummaries(source))[0]!.hasPrompt, false)
  })
  await test('progressive recovery can still prove a long boot-only log empty', async () => {
    const { path, source } = fixture('long-boot', Array.from({ length: HEAD_MAX_FRAMES }, () => frame([policy])))
    assert.equal(digestSession(path, cwd).hasPrompt, true, 'bounded read is inconclusive')
    assert.equal((await listSummaries(source))[0]!.hasPrompt, true, 'foreground keeps incomplete evidence visible')
    assert.equal(await settled(() => readIndex().get('long-boot')?.derived?.hasPrompt === false), true, 'background recovery proves empty')
  })
  for (const titled of [false, true]) {
    await test(`frame limit, title=${titled}: a small log is not necessarily empty`, async () => {
      const { path, source } = fixture(`frame-limit-${titled}`, [
        ...Array.from({ length: HEAD_MAX_FRAMES }, () => frame([policy])),
        frame([prompt(), ...(titled ? [{ type: 'session/title', data: { title: 'real conversation' } }] : [])]),
      ])
      assert.ok(statSync(path).size < HEAD_WINDOW_BYTES)
      assert.equal(digestSession(path, cwd).hasPrompt, true)
      await assertVisible(source)
    })
  }
  for (const kind of ['user/message', 'agent/inbox/spliced']) {
    await test(`${kind}: image-only user input is not empty`, async () => {
      const content = [{ type: 'image', url: 'fixture.png' }]
      const row = kind === 'user/message' ? prompt(content) : {
        type: kind, data: { inserted: [{ role: 'user', source: { kind: 'user' }, content }] },
      }
      const { path, source } = fixture(kind.replaceAll('/', '-'), [frame([row])])
      assert.equal(digestSession(path, cwd).hasPrompt, true)
      assert.equal((await recoverSessionTitle(path, statSync(path).size)).hasPrompt, true)
      await assertVisible(source)
    })
  }
  for (const [name, bytes] of [
    ['torn tail', frame([prompt()]).subarray(0, -4)],
    ['undecodable frame', corruptFrame],
    ['invalid JSON', zstdCompressSync(Buffer.from('{broken json\n'))],
    ['non-object row', frame([null])],
  ] as const) {
    await test(`${name}: incomplete evidence cannot prove emptiness`, async () => {
      if (name === 'undecodable frame') assert.throws(() => zstdDecompressSync(bytes))
      const { path, source } = fixture(name.replaceAll(' ', '-'), [frame([policy]), bytes])
      assert.equal(digestSession(path, cwd).hasPrompt, true)
      await assertVisible(source)
    })
  }
  await test('an unreadable log cannot prove emptiness', () => {
    assert.equal(digestSession(join(root, 'missing'), cwd).hasPrompt, true)
  })
  await test('a zero-byte artifact is not a successfully scanned session', async () => {
    const { path, source } = fixture('zero-byte', [])
    writeFileSync(path, '')
    assert.equal(digestSession(path, cwd).hasPrompt, true)
    assert.equal((await recoverSessionTitle(path, 0)).complete, false)
    await assertVisible(source)
  })
  await test('appending conversation does not inherit the old empty cache', async () => {
    const { path, source } = fixture('appended', [frame([policy])])
    assert.equal((await listSummaries(source))[0]!.hasPrompt, false)
    appendFileSync(path, frame([prompt(), { type: 'session/title', data: { title: 'new title' } }]))
    // Keep the title outside the cheap tail so the append-only cache path runs.
    appendFileSync(path, Buffer.concat(Array.from({ length: 240 }, () => frame([
      { type: 'plugin/noise', data: { text: randomBytes(1200).toString('hex') } },
    ]))))
    await assertVisible(source)
  })
  await test('old empty classifications are invalidated without losing branch notes', async () => {
    const { source } = fixture('old-cache', [frame([prompt()])])
    await listSummaries(source)
    const cached = JSON.parse(readFileSync(indexFile, 'utf8')) as CachedIndex
    cached.version = 2
    cached.entries['old-cache'].branch = 'keep-this-branch'
    cached.entries['old-cache'].derived.hasPrompt = false
    writeFileSync(indexFile, JSON.stringify(cached))
    await assertVisible(source)
    assert.equal(readIndex().get('old-cache')?.branch, 'keep-this-branch')
  })
  await test('malformed cached hasPrompt is not treated as false', async () => {
    const { source } = fixture('bad-cache', [frame([prompt()])])
    await listSummaries(source)
    const cached = JSON.parse(readFileSync(indexFile, 'utf8')) as CachedIndex
    delete cached.entries['bad-cache'].derived.hasPrompt
    writeFileSync(indexFile, JSON.stringify(cached))
    await assertVisible(source)
  })
  await test('handle-based JSONL snapshots omit unmaterialized pending entries while keeping 0.2/0.3 and non-JSONL rows', async () => {
    const storedV3 = fixture('stored-v3', [frame([prompt()])])
    const storedV2 = fixture('stored-v2', [frame([prompt()])])
    const pending = fixture('pending-session', [frame([prompt()])])
    const v3Snapshot = (await storedV3.source.listSnapshots())[0]!
    const v2Snapshot = (await storedV2.source.listSnapshots())[0]!
    const pendingSnapshot = (await pending.source.listSnapshots())[0]!
    const v3Size = statSync(storedV3.path).size
    const v2Size = statSync(storedV2.path).size
    const pendingSize = statSync(pending.path).size
    let materialized = false
    const byId = new Map([
      ['stored-v3', storedV3.source],
      ['stored-v2', storedV2.source],
      ['pending-session', pending.source],
    ])
    const jsonlSource = {
      name: JSONL_PERSISTENCE,
      identity: Symbol('jsonl-source'),
      list: async () => [
        { ...v3Snapshot, sizeBytes: v3Size, location: storedV3.source.locate() },
        { ...v2Snapshot, sizeBytes: v2Size },
        materialized
          ? { ...pendingSnapshot, sizeBytes: pendingSize, location: pending.source.locate() }
          : { header: pendingSnapshot.header, revision: 'memory:session-persistence-jsonl:1' },
      ],
      locate: (raw: unknown) => byId.get((raw as { id: string }).id)?.locate(),
    }
    const hidden = await listSummaries(jsonlSource)
    assert.deepEqual(hidden.map(row => row.id).sort(), ['stored-v2', 'stored-v3'])
    assert.equal(readIndex().has('pending-session'), false, 'pending session never enters the session index')
    materialized = true
    const visible = await listSummaries(jsonlSource)
    assert.deepEqual(visible.map(row => row.id).sort(), ['pending-session', 'stored-v2', 'stored-v3'])
    assert.equal(visible.every(row => row.hasPrompt), true)

    // Storeless/non-JSONL backends omit location and sizeBytes by contract and remain unfiltered.
    const storeless = {
      name: 'session-persistence-sqlite',
      identity: Symbol('sqlite-source'),
      list: async () => [{ header: pendingSnapshot.header, revision: 'sqlite:1' }],
    }
    const nonJsonlRows = await listSummaries(storeless)
    assert.deepEqual(nonJsonlRows.map(row => row.id), ['pending-session'])
  })
  await test('real JSONL pending session stays hidden, preserves branch until materialized, and GCs abandoned branch on close', async () => {
    const storeRoot = join(root, 'backend-pending')
    const ctx = new Context()
    const plugin = ctx.plugin(JsonlSessionPersistence, { root: storeRoot, compression: 'zstd' })
    const id = SessionId('pending-real')
    const abandonedId = SessionId('pending-abandoned')
    const session = createSession(id, [], { ...freshHeader(id), createdAt: 1, cwd })
    const abandoned = createSession(abandonedId, [], { ...freshHeader(abandonedId), createdAt: 2, cwd })
    try {
      assert.ok(await settled(() => ctx.get('sessionPersistence') !== undefined))
      const service = ctx.get('sessionPersistence') as unknown as Parameters<typeof listSummaries>[0] & {
        create(header: unknown): Promise<{
          append(events: readonly unknown[]): Promise<void>
          flush(): Promise<void>
          close(): Promise<void>
        }>
        list(): Promise<readonly { header: { id: string }; location?: unknown; sizeBytes?: number }[]>
      }
      const writer = await service.create(session.header)
      const abandonedWriter = await service.create(abandoned.header)
      let abandonedClosed = false
      try {
        const raw = await service.list()
        assert.equal(
          raw.some(row => row.header.id === id && row.location === undefined && row.sizeBytes === undefined),
          true,
          'DSH list() reports the unmaterialized session without location or sizeBytes',
        )
        assert.equal((await listSummaries(service)).some(row => row.id === id), false, 'pending session is not history')
        assert.equal(readIndex().has(id), false, 'branchless pending session stays out of the session index')

        noteBranch(id, 'feat/pending-branch')
        noteBranch(abandonedId, 'feat/abandoned-branch')
        assert.equal((await listSummaries(service)).some(row => row.id === id || row.id === abandonedId), false)
        assert.equal(readIndex().get(id)?.branch, 'feat/pending-branch', 'pending session retains its branch note')

        session.append('user/message', createUserMessage({
          content: [{ type: 'text', text: 'first real prompt' }],
          source: { kind: 'user' },
        }), { surfaceOp: 'append' })
        await writer.append(session.snapshotEvents())
        await writer.flush()
        await abandonedWriter.close()
        abandonedClosed = true

        const listed = await listSummaries(service)
        const materializedRow = listed.find(row => row.id === id)
        assert.equal(materializedRow?.hasPrompt, true, 'after the first append the session becomes a visible conversation')
        assert.equal(materializedRow?.title.text, 'first real prompt', 'materialized zstd log is digested into its real prompt title')
        assert.equal(materializedRow?.branch, 'feat/pending-branch', 'materialized session inherits the branch noted while pending')
        assert.equal(listed.some(row => row.id === abandonedId), false, 'closed unmaterialized session is not listed')
        assert.equal(readIndex().has(abandonedId), false, 'abandoned pending session branch note is garbage-collected after close')
      } finally {
        if (!abandonedClosed) await abandonedWriter.close()
        await writer.close()
      }
    } finally { await plugin.dispose() }
  })
  await test('closing an unmaterialized pending session mid-list never leaks into summaries, disk snapshot, or cachedSessions', async () => {
    const storeRoot = join(root, 'backend-pending-race')
    const ctx = new Context()
    const plugin = ctx.plugin(JsonlSessionPersistence, { root: storeRoot, compression: 'zstd' })
    const storedId = SessionId('stored-before-race')
    const pendingId = SessionId('pending-closed-mid-list')
    const stored = createSession(storedId, [], { ...freshHeader(storedId), createdAt: 1000, cwd })
    const pending = createSession(pendingId, [], { ...freshHeader(pendingId), createdAt: 9999999999, cwd })
    try {
      assert.ok(await settled(() => ctx.get('sessionPersistence') !== undefined))
      const service = ctx.get('sessionPersistence') as unknown as Parameters<typeof listSummaries>[0] & {
        create(header: unknown): Promise<{
          append(events: readonly unknown[]): Promise<void>
          flush(): Promise<void>
          close(): Promise<void>
        }>
      }
      stored.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'existing conversation' }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      const storedWriter = await service.create(stored.header)
      try {
        await storedWriter.append(stored.snapshotEvents())
        await storedWriter.flush()
      } finally { await storedWriter.close() }

      const pendingWriter = await service.create(pending.header)
      const listing = listSummaries(service)
      await pendingWriter.close()
      const rows = await listing
      assert.deepEqual(rows.map(row => row.id), [storedId])
      assert.deepEqual(readListingSnapshot(service)?.map(row => row.id), [storedId])

      const metadata = createSessionMetadataActions(
        { get: (name: string) => name === 'sessionPersistence' ? service : undefined } as never,
        {
          owner: { current: () => true, signal: new AbortController().signal, own: () => () => {} },
          binding: { agent: { id: storedId, session: { id: storedId } }, capture: () => ({}), isCurrent: () => true } as never,
          provider: () => 'deepseek',
          model: () => 'model',
          emit: () => undefined,
          sessionTitle: () => '',
          setSessionTitle: () => undefined,
          setSessionColor: () => undefined,
          forgetAgentView: () => undefined,
          setPersistedSessions: () => undefined,
          skillRegistryFor: () => undefined,
          skillViewOptions: () => ({ scope: {} as never, cwd }),
        },
      )
      assert.deepEqual(metadata.cachedSessions()?.map(row => row.id), [storedId])
    } finally { await plugin.dispose() }
  })
  for (const compression of ['zstd', 'none'] as const) {
    await test(`real JSONL ${compression}: persisted conversation survives a fresh backend`, async () => {
      const storeRoot = join(root, `backend-${compression}`)
      const ctx = new Context()
      const plugin = ctx.plugin(JsonlSessionPersistence, { root: storeRoot, compression })
      const id = SessionId(`persisted-${compression}`)
      try {
        assert.ok(await settled(() => ctx.get('sessionPersistence') !== undefined))
        const session = createSession(id, [], { ...freshHeader(id), createdAt: 1, cwd })
        session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'durable input' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
        const writer = await ctx.sessionPersistence.create(session.header)
        try { await writer.append(session.snapshotEvents()); await writer.flush() }
        finally { await writer.close() }
      } finally { await plugin.dispose() }
      const reopened = new Context()
      const readerPlugin = reopened.plugin(JsonlSessionPersistence, { root: storeRoot, compression })
      try {
        assert.ok(await settled(() => reopened.get('sessionPersistence') !== undefined))
        const reader = await reopened.sessionPersistence.open(id, 'read')
        try { assert.ok((await reader.read()).events.some(event => event.type === 'user/message')) }
        finally { await reader.close() }
        await assertVisible(reopened.sessionPersistence as unknown as Parameters<typeof listSummaries>[0])
      } finally { await readerPlugin.dispose() }
    })
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
assert.equal(failures, 0, `${failures} empty-session regressions failed`)
