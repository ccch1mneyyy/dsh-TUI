/** Conservative local history preview; never starts the SDK or an agent. */
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { SessionPreview } from '../../agent/backend.js'
import { sessionPreview } from '../../agent/session-preview.js'
import { parseJsonl, type JsonRecord } from '../shared/jsonl.js'
import { rec, str } from './narrow.js'
import { replayClaudeTranscript } from './replay.js'
import { claudeConfigDir, isCompactBoundary, MAX_TRANSCRIPT_BYTES, olderSlice, preservedUuids } from './transcript-file.js'

/** A duplicate or uninspectable candidate cannot establish a unique file. */
function uniqueTranscript(sessionId: string): string | undefined {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(sessionId)) return undefined
  const configDir = claudeConfigDir(process.env)
  if (!isAbsolute(configDir)) return undefined
  const projects = join(configDir, 'projects')
  let directories: string[]
  try {
    directories = readdirSync(projects, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name)
  } catch {
    return undefined
  }
  let found: string | undefined
  for (const directory of directories) {
    const path = join(projects, directory, `${sessionId}.jsonl`)
    try {
      if (!statSync(path).isFile()) continue
    } catch (error) {
      if (rec(error)?.code === 'ENOENT') continue
      return undefined
    }
    if (found !== undefined) return undefined
    found = path
  }
  return found
}

/** Selected-file I/O errors propagate. A size change or partial JSONL declines
 * the snapshot. The extra byte detects growth without an unbounded read. */
function readPreview(path: string): readonly JsonRecord[] | undefined {
  const fd = openSync(path, 'r')
  try {
    const size = fstatSync(fd).size
    if (size > MAX_TRANSCRIPT_BYTES) return undefined
    const bytes = Buffer.alloc(size + 1)
    let used = 0
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, used)
      if (count === 0) break
      used += count
    }
    if (used !== size) return undefined
    const raw = bytes.subarray(0, used).toString('utf8')
    if (raw.trim() === '') return []
    const parsed = parseJsonl(raw)
    return parsed.badLines === 0 && parsed.records.length > 0 ? parsed.records : undefined
  } finally {
    closeSync(fd)
  }
}

const main = (entry: JsonRecord): boolean => (entry.type === 'user' || entry.type === 'assistant')
  && entry.isSidechain !== true && entry.parent_tool_use_id == null

/** Require one complete mainline. Unknown forks, missing links and cycles are
 * unavailable; file order or timestamps do not choose between branch leaves. */
function visibleChain(entries: readonly JsonRecord[]): { entries: readonly JsonRecord[]; omitted: readonly JsonRecord[] } | undefined {
  const byUuid = new Map<string, JsonRecord>()
  const messages = new Map<string, JsonRecord>()
  for (const entry of entries) {
    const uuid = str(entry.uuid)
    if (main(entry) && (uuid === undefined || uuid === '' || (entry.type === 'assistant' && !str(rec(entry.message)?.id)))) return undefined
    if (uuid === undefined || uuid === '') continue
    if (byUuid.has(uuid)) return undefined
    byUuid.set(uuid, entry)
    if (main(entry)) messages.set(uuid, entry)
  }
  if (messages.size === 0) return entries.length === 0 ? { entries: [], omitted: [] } : undefined

  const parents = new Map<string, string | null>()
  const referenced = new Set<string>()
  const bridges = new Map<string, string | null>()
  for (const [uuid, entry] of messages) {
    let parent: unknown = entry.parentUuid
    const visited = new Set<string>([uuid])
    const path: string[] = []
    while (parent !== null) {
      if (typeof parent !== 'string' || visited.has(parent)) return undefined
      visited.add(parent)
      const ancestor = byUuid.get(parent)
      if (ancestor === undefined || ancestor.isSidechain === true || ancestor.parent_tool_use_id != null) return undefined
      if (messages.has(parent)) break
      if (bridges.has(parent)) { parent = bridges.get(parent)!; break }
      path.push(parent)
      parent = isCompactBoundary(ancestor) && ancestor.parentUuid === null
        ? ancestor.logicalParentUuid ?? null : ancestor.parentUuid
    }
    const preceding = parent as string | null
    for (const bridge of path) bridges.set(bridge, preceding)
    parents.set(uuid, preceding)
    if (preceding !== null) referenced.add(preceding)
  }
  const leaves = [...messages.keys()].filter(uuid => !referenced.has(uuid))
  if (leaves.length !== 1) return undefined
  const tail = leaves[0]!
  const connected = new Set<string>()
  let cursor: string | null = tail
  while (cursor !== null && !connected.has(cursor)) {
    connected.add(cursor)
    cursor = parents.get(cursor) ?? null
  }
  if (cursor !== null || connected.size !== messages.size) return undefined

  const current = new Set<string>()
  let entry: JsonRecord | undefined = byUuid.get(tail)
  while (entry !== undefined) {
    const uuid = str(entry.uuid)!
    if (current.has(uuid)) return undefined
    current.add(uuid)
    if (entry.parentUuid === null) break
    if (typeof entry.parentUuid !== 'string') return undefined
    entry = byUuid.get(entry.parentUuid)
  }
  if (entry === undefined) return undefined
  if (isCompactBoundary(entry)) {
    const meta = rec(entry.compactMetadata)
    if (entry.compactMetadata === undefined && entry.compact_metadata !== undefined) return undefined
    const listed = rec(meta?.preservedMessages)
    const segment = rec(meta?.preservedSegment)
    if (meta?.preservedMessages !== undefined && (!Array.isArray(listed?.uuids) || !listed.uuids.every(id => typeof id === 'string'))) return undefined
    const preserved = preservedUuids(entry, byUuid)
    if (meta?.preservedSegment !== undefined && (segment === undefined || !str(segment.headUuid) || !str(segment.tailUuid) || preserved.length === 0)) return undefined
    if (new Set(preserved).size !== preserved.length || preserved.some(uuid => !messages.has(uuid) || current.has(uuid))) return undefined
    if (preserved.length > 0) {
      // olderSlice's anchor contract is the recorded camel-case metadata.
      if (meta === undefined) return undefined
      const anchor = str(listed?.anchorUuid) ?? str(segment?.anchorUuid)
      if (anchor !== undefined ? !current.has(anchor) || !messages.has(anchor)
        : ![...current].some(uuid => byUuid.get(uuid)?.isCompactSummary === true)) return undefined
    }
  }
  // Never apply the older-history default 1000-entry cut before event replay.
  const visible = olderSlice(byUuid, { end: tail, exclude: new Set() }, Number.MAX_SAFE_INTEGER).entries
  const shown = new Set(visible.map(item => str(item.uuid)))
  return { entries: visible, omitted: [...messages].filter(([uuid]) => !shown.has(uuid)).map(([, value]) => value) }
}

export function previewClaudeSession(sessionId: string, cwd: string, limit: number): SessionPreview | undefined {
  const path = uniqueTranscript(sessionId)
  if (path === undefined) return undefined
  const entries = readPreview(path)
  if (entries === undefined) return undefined
  const chain = visibleChain(entries)
  if (chain === undefined) return undefined
  const directory = str(chain.entries.at(-1)?.cwd) || cwd
  const replay = replayClaudeTranscript(chain.entries, { cwd: directory })
  const calls = new Set<string>()
  const settled = new Set<string>()
  for (const event of replay.events) {
    if (event.type === 'tool.call') {
      if (calls.has(event.callId)) return undefined
      calls.add(event.callId)
    } else if (event.type === 'tool.result') {
      // Compaction can retain a result whose call is no longer present.
      if (!calls.has(event.callId) || settled.has(event.callId)) return undefined
      settled.add(event.callId)
    }
  }
  const prior = replayClaudeTranscript(chain.omitted, { cwd: directory }).events
  const hasEarlier = prior.some(event => event.type === 'tool.call' || event.type === 'tool.result'
    || (event.type === 'user.message' && event.source !== 'injected')
    || (event.type === 'assistant.message' && event.canonical && ((event.images?.length ?? 0) > 0 || event.blocks.some(block => (block.text?.trim() ?? '') !== '' || block.type === 'image'))))
  return sessionPreview(replay.events, limit, hasEarlier)
}
