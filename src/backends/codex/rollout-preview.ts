/** Offline projection of an understood subset of native rollouts.
 * Identity rules follow Codex 0.177.4 (50c90d2), ThreadHistoryBuilder and
 * CoreTurnItem -> ThreadItemPayload. Unsupported identity-bearing records
 * make the preview unavailable; they never trigger a runtime fallback. */
import { createReadStream } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createZstdDecompress } from 'node:zlib'
import type { SessionPreview } from '../../agent/backend.js'
import { sessionPreview } from '../../agent/session-preview.js'
import { parseJsonl } from '../shared/jsonl.js'
import { arr, num, rec, str, text, type Rec } from './narrow.js'
import { createItemContext } from './translate/items.js'
import { replayTurns } from './translate/replay.js'

interface Item { type: string; id: string; [key: string]: unknown }
interface Turn {
  id: string; status: string; items: Item[]; explicit: boolean; compacted: boolean
  startedAt?: number; completedAt?: number; error?: unknown
}

async function filesIn(dir: string): Promise<string[]> {
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) }
  catch (error) { if (rec(error)?.code === 'ENOENT') return []; throw error }
  const files: string[] = []
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...await filesIn(path))
    else if (entry.isFile() && /^rollout-.*\.jsonl(?:\.zst)?$/u.test(entry.name)) files.push(path)
  }
  return files
}

/** Read only the first record while finding the canonical ID. A reverted
 * thread's physical filename need not contain that ID. */
async function readText(path: string, first = false): Promise<string | undefined> {
  const input = createReadStream(path)
  const stream = path.endsWith('.zst') ? input.pipe(createZstdDecompress()) : input
  const fail = (error: Error): void => { stream.destroy(error) }
  if (stream !== input) input.on('error', fail)
  const limit = (first ? 1 : 64) * 1024 * 1024
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for await (const chunk of stream) {
      const newline = first ? chunk.indexOf(10) : -1
      const part: Buffer = newline < 0 ? chunk : chunk.subarray(0, newline)
      // Count decoded bytes before retaining or concatenating them. For a
      // header only bytes before its newline belong to this read's budget.
      if (bytes + part.length > limit) return undefined
      chunks.push(part); bytes += part.length
      if (newline >= 0) break
    }
    return Buffer.concat(chunks, bytes).toString('utf8')
  } finally {
    stream.destroy(); input.destroy()
    input.removeListener('error', fail)
  }
}

const passiveRows = new Set(['session_meta', 'turn_context', 'token_usage_record', 'world_state', 'retained_context', 'security_risk_score', 'dynamic_tools_updated', 'inter_agent_communication', 'inter_agent_communication_metadata'])
const passiveEvents = new Set([
  'token_count', 'session_configured', 'thread_settings_applied', 'thread_goal_updated', 'thread_queue_changed',
  'warning', 'deprecation_notice', 'stream_error', 'model_reroute', 'model_verification', 'turn_moderation_metadata', 'safety_buffering',
  'agent_reasoning_section_break', 'agent_message_content_delta', 'plan_delta', 'reasoning_content_delta', 'reasoning_raw_content_delta',
  'exec_command_output_delta', 'terminal_interaction', 'exec_approval_request', 'request_permissions', 'request_user_input',
  'elicitation_request', 'elicitation_abandoned', 'patch_apply_updated', 'turn_diff', 'plan_update', 'shutdown_complete',
  'mcp_startup_update', 'mcp_startup_complete', 'environment_connected', 'environment_disconnected', 'hook_started', 'hook_completed',
  'raw_response_item', 'raw_response_completed',
])
const idless = new Set(['UserMessage', 'AgentMessage', 'Reasoning', 'ContextCompaction'])
const statusOf = (value: unknown): string | undefined => value === 'in_progress' ? 'inProgress'
  : value === 'completed' || value === 'failed' || value === 'declined' ? value : undefined

function inputs(raw: unknown): unknown[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: unknown[] = []
  for (const entry of raw) {
    const value = rec(entry)
    if (value === undefined) return undefined
    switch (value.type) {
      case 'text': if (str(value.text) === undefined) return undefined; out.push(value); break
      case 'image': case 'audio': out.push({ ...value, ...(value.file_id === undefined ? {} : { fileId: value.file_id }) }); break
      case 'local_image': out.push({ ...value, type: 'localImage' }); break
      case 'local_audio': out.push({ ...value, type: 'localAudio' }); break
      case 'skill': case 'mention': out.push(value); break
      default: return undefined
    }
  }
  return out
}

function commandItem(raw: Rec, id: string, status: string): Item | undefined {
  if (!Array.isArray(raw.command) || !raw.command.every(part => typeof part === 'string')) return undefined
  const cwd = str(raw.cwd)
  if (cwd === undefined) return undefined
  let path: string
  try { path = fileURLToPath(cwd) } catch { return undefined }
  const source = raw.source === undefined || raw.source === 'agent' ? 'agent'
    : raw.source === 'user_shell' ? 'userShell' : raw.source === 'unified_exec_startup' ? 'unifiedExecStartup'
      : raw.source === 'unified_exec_interaction' ? 'unifiedExecInteraction' : undefined
  if (source === undefined) return undefined
  // A preview preserves the argv, without claiming native parsed-action or
  // secret-redaction presentation. Turn/item identities do not use this text.
  const command = raw.command.map(part => /^[A-Za-z0-9_./:@%+=,-]+$/u.test(part) ? part : `'${part.replaceAll("'", "'\\''")}'`).join(' ')
  const duration = rec(raw.duration)
  const seconds = num(duration?.secs), nanos = num(duration?.nanos)
  return { type: 'commandExecution', id, command, cwd: path, source, status, commandActions: [],
    aggregatedOutput: text(raw.aggregated_output), exitCode: num(raw.exit_code),
    durationMs: seconds === undefined || nanos === undefined ? undefined : seconds * 1000 + Math.floor(nanos / 1000000) }
}

function canonicalItem(raw: Rec): Item | undefined {
  const id = text(raw.id)
  if (id === undefined) return undefined
  switch (raw.type) {
    case 'UserMessage': {
      const content = inputs(raw.content)
      return content === undefined ? undefined : { type: 'userMessage', id, clientId: str(raw.client_id), content }
    }
    case 'AgentMessage': {
      const content = arr(raw.content).map(rec)
      if (!Array.isArray(raw.content) || content.some(part => part?.type !== 'Text' || str(part.text) === undefined)) return undefined
      return { type: 'agentMessage', id, text: content.map(part => str(part?.text)).join(''), phase: raw.phase }
    }
    case 'Reasoning':
      if (!Array.isArray(raw.summary_text) || !raw.summary_text.every(part => typeof part === 'string')
        || (raw.raw_content !== undefined && (!Array.isArray(raw.raw_content) || !raw.raw_content.every(part => typeof part === 'string')))) return undefined
      return { type: 'reasoning', id, summary: raw.summary_text, content: raw.raw_content ?? [] }
    case 'Plan': return str(raw.text) === undefined ? undefined : { type: 'plan', id, text: raw.text }
    case 'ContextCompaction': return { type: 'contextCompaction', id }
    case 'FunctionCallOutput': return { type: 'functionCallOutput', id, name: raw.name, namespace: raw.namespace, output: raw.output }
    case 'CommandExecution': {
      const status = statusOf(raw.status)
      return status === undefined ? undefined : commandItem(raw, id, status)
    }
    default: return undefined
  }
}

/** Materialize whole turns before applying the output window: legacy item-N
 * counters and implicit rollout-N turn IDs depend on the complete prefix. */
function turnsOf(rows: readonly Rec[], mode: 'legacy' | 'paginated'): Turn[] | undefined {
  const turns: Turn[] = []
  let current: Turn | undefined, counter = 1, ordinal = 0
  const finish = (): void => {
    if (current !== undefined && (current.items.length > 0 || current.explicit || current.compacted)) turns.push(current)
    current = undefined
  }
  const ensure = (): Turn => current ??= { id: `rollout-${ordinal}`, status: 'completed', items: [], explicit: false, compacted: false }
  const find = (id: string | undefined): Turn | undefined => id === undefined ? ensure() : current?.id === id ? current : turns.find(turn => turn.id === id)
  const next = (): string => `item-${counter++}`
  const upsert = (item: Item, turnId?: string): void => {
    const turn = find(turnId)
    if (turn === undefined) return // The native builder drops an unknown turn-scoped item.
    const at = turn.items.findIndex(old => old.id === item.id)
    if (at < 0) turn.items.push(item); else turn.items[at] = item
  }
  for (const row of rows) {
    const payload = rec(row.payload)
    if (payload === undefined) return undefined
    if (row.type === 'compacted') ensure().compacted = true
    else if (row.type === 'response_item') {
      // Ordinary model messages are not legacy display facts. Hook prompts
      // are, and their XML-derived identity is outside this reader's subset.
      if (payload.type === 'message' && payload.role === 'user'
        && arr(payload.content).some(part => str(rec(part)?.text)?.includes('hook_prompt'))) return undefined
    } else if (row.type === 'event_msg') {
      const type = str(payload.type)
      if (type === 'task_started' || type === 'turn_started') {
        const id = text(payload.turn_id)
        if (id === undefined) return undefined
        finish(); current = { id, status: 'inProgress', startedAt: num(payload.started_at), items: [], explicit: true, compacted: false }
      } else if (type === 'task_complete' || type === 'turn_complete' || type === 'turn_aborted') {
        const id = text(payload.turn_id)
        const matched = id === undefined ? undefined : find(id)
        const target = matched ?? (type !== 'turn_aborted' || id === undefined || current?.explicit === false ? current : undefined)
        if (target !== undefined) {
          target.status = type === 'turn_aborted' ? 'interrupted' : payload.error != null ? 'failed'
            : target.status === 'inProgress' || target.status === 'completed' ? 'completed' : target.status
          target.error = payload.error; target.completedAt = num(payload.completed_at)
          if (target === current) finish()
        }
      } else if (type === 'thread_rolled_back') {
        const count = num(payload.num_turns)
        if (count === undefined || !Number.isSafeInteger(count) || count < 0) return undefined
        finish(); turns.splice(Math.max(0, turns.length - count)); counter = 1 + turns.reduce((total, turn) => total + turn.items.length, 0)
      } else if (type === 'user_message' || type === 'agent_message' || type === 'agent_reasoning' || type === 'agent_reasoning_raw_content' || type === 'context_compacted') {
        if (mode === 'legacy') {
          if (type === 'user_message') {
            const message = str(payload.message)
            if (message === undefined || arr(payload.image_order).length > 0 || arr(payload.file_ids).length > 0 || arr(payload.audio).length > 0) return undefined
            if (current !== undefined && !current.explicit && !(current.compacted && current.items.length === 0)) finish()
            const content: unknown[] = message.trim() === '' ? [] : [{ type: 'text', text: message, text_elements: arr(payload.text_elements) }]
            content.push(...arr(payload.images).map(url => ({ type: 'image', url })), ...arr(payload.local_images).map(path => ({ type: 'localImage', path })))
            ensure().items.push({ type: 'userMessage', id: next(), clientId: str(payload.client_id), content })
          } else if (type === 'agent_message') {
            const message = str(payload.message)
            if (message === undefined) return undefined
            if (message !== '') {
              const id = next() // A moderation ID replaces the value, not the counter increment.
              ensure().items.push({ type: 'agentMessage', id: text(rec(payload.moderation)?.item_id) ?? id, text: message, phase: payload.phase })
            }
          } else if (type === 'context_compacted') ensure().items.push({ type: 'contextCompaction', id: next() })
          else {
            const value = str(payload.text)
            if (value === undefined) return undefined
            if (value !== '') {
              const turn = ensure(), last = turn.items.at(-1)
              const field = type === 'agent_reasoning' ? 'summary' : 'content'
              if (last?.type === 'reasoning') last[field] = [...arr(last[field]), value]
              else turn.items.push({ type: 'reasoning', id: next(), summary: [], content: [], [field]: [value] })
            }
          }
        }
      } else if (type === 'exec_command_begin' || type === 'exec_command_end') {
        const id = text(payload.call_id), status = type === 'exec_command_begin' ? 'inProgress' : statusOf(payload.status)
        if (id === undefined || status === undefined) return undefined
        const item = commandItem(payload, id, status)
        if (item === undefined) return undefined
        upsert(item, text(payload.turn_id))
      } else if (type === 'item_started' || type === 'item_completed') {
        const raw = rec(payload.item), turnId = text(payload.turn_id)
        if (raw === undefined || turnId === undefined) return undefined
        const kind = str(raw.type)
        if (!(idless.has(kind ?? '') && (mode === 'legacy' || type === 'item_started'))) {
          const item = canonicalItem(raw)
          if (item === undefined) return undefined
          if (!((item.type === 'agentMessage' || item.type === 'plan') && item.text === '')) upsert(item, turnId)
        }
      } else if (type === undefined || !passiveEvents.has(type)) return undefined
    } else if (!passiveRows.has(str(row.type) ?? '')) return undefined
    ordinal += 1
  }
  // The native implicit Completed default is not a recorded terminal fact.
  // Terminal events already finish their current turn; a remaining implicit
  // EOF cannot safely be presented as completed, even when it is text-only.
  if (current?.explicit === false) return undefined
  finish() // Explicit inProgress turns stay inProgress, including a partial tool tail.
  // Check after late command ends and rollback have updated retained turns.
  // Replay shares one context and can only keep the last turn open.
  if (turns.some((turn, index) => turn.status === 'inProgress' && index < turns.length - 1)) return undefined
  // A closed turn is not evidence that each tool has a recorded settlement.
  if (turns.some(turn => turn.status !== 'inProgress' && turn.items.some(item => item.status === 'inProgress'))) return undefined
  return turns
}

export async function codexRolloutPreview(sessionId: string, limit: number, home = process.env.CODEX_HOME || join(homedir(), '.codex')): Promise<SessionPreview | undefined> {
  if (!isAbsolute(home)) return undefined
  const paths = [...await filesIn(join(home, 'sessions')), ...await filesIn(join(home, 'archived_sessions'))]
  let selected: string | undefined
  for (const path of paths) {
    const header = await readText(path, true)
    if (header === undefined) return undefined // Its canonical ID is unknown.
    const first = parseJsonl(header).records[0]
    if (first?.type !== 'session_meta' || rec(first.payload)?.id !== sessionId) continue
    if (selected !== undefined) return undefined
    selected = path
  }
  if (selected === undefined) return undefined
  const raw = await readText(selected)
  if (raw === undefined) return undefined
  const parsed = parseJsonl(raw)
  const meta = rec(parsed.records[0]?.payload)
  if (parsed.badLines > 0 || parsed.records[0]?.type !== 'session_meta' || meta?.id !== sessionId
    || meta.history_base != null || meta.forked_from_id != null || meta.subagent_history_start_ordinal != null) return undefined
  const mode = meta.history_mode ?? 'legacy', cwd = str(meta.cwd)
  if ((mode !== 'legacy' && mode !== 'paginated') || cwd === undefined) return undefined
  const turns = turnsOf(parsed.records, mode)
  return turns === undefined ? undefined : sessionPreview(replayTurns(turns, createItemContext({ cwd })), limit, false)
}
