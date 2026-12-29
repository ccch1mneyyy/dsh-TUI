/**
 * ACP `session/update` stream → Agent Domain events.
 *
 * ACP has no model-call boundaries, so a step is inferred: a turn opens step
 * 1, and the first assistant output after a tool call opens the next step.
 * Streamed message chunks become `assistant.delta`s of the step's attempt;
 * the attempt settles into one `assistant.message` when a tool call starts,
 * the turn ends, or (replay) the next user message arrives.
 * A tool settles once: in live delivery as soon as its terminal status has
 * content; otherwise (a replay may send the status before the content) when
 * the agent moves on to other output, or at the prompt/replay boundary.
 */
import type { AgentEvent, AgentEventType, ContentBlockView, CostReport, ImageRef, PermissionLocationView, PermissionRequestView, TurnEndReason, UsageDelta } from '../../agent/events.js'
import type { AcpContentBlock, AcpPermissionRequest, AcpPromptResult, AcpSessionUpdate, AcpToolCallContent, AcpToolCallFields } from './protocol.js'
import { acpImage } from './images.js'
import { acpCallPresentation, acpDiffs, acpResultPresentation, acpToolInput, acpToolName, type AcpPresentationPaths } from './presentation.js'
import { acpCost, acpPromptUsage, tokenCount } from './usage.js'
import { agyTodoItems } from './agy.js'

/**
 * The ACP backend's decision for every Agent Domain event type (checked by
 * `verify:agent-domain`): a new `AgentEvent` variant fails `tsc` here until
 * this backend decides whether it emits it.
 */
export function acpEmits(type: AgentEventType): boolean {
  switch (type) {
    case 'session.ready':
    case 'session.title':
    case 'session.status':
    case 'turn.start':
    case 'turn.end':
    case 'step.start':
    case 'step.end':
    case 'user.message':
    case 'pending.changed':
    case 'assistant.attempt.start':
    case 'assistant.delta':
    case 'assistant.attempt.end':
    case 'assistant.message':
    case 'usage':
    case 'tool.call':
    case 'tool.result':
    case 'tool.output':
    case 'permission.request':
    case 'permission.settled':
    case 'question.request':
    case 'question.settled':
    case 'context.usage':
    case 'model.changed':
    case 'effort.changed':
    case 'mode.changed':
    case 'commands.changed':
    case 'todo.write':
    case 'notice':
      return true
    case 'session.color':
    case 'session.cwd':
    case 'session.reset':
    case 'tool.progress':
    case 'subagent.start':
    case 'subagent.progress':
    case 'subagent.end':
    case 'task.start':
    case 'task.update':
    case 'task.output':
    case 'task.end':
    case 'tasks.snapshot':
    case 'compaction.start':
    case 'compaction.progress':
    case 'compaction.end':
    case 'context.capacity':
    case 'goal.change':
    case 'preset.selected':
    case 'system.prompt':
    case 'request.header':
    case 'agent.message':
    case 'rate-limit':
    case 'custom':
      return false
    default: {
      const unhandled: never = type
      return unhandled
    }
  }
}

const now = (): number => Date.now()

function blockText(block: AcpContentBlock): string {
  if (block.type === 'text' && typeof block.text === 'string') return block.text
  if (block.type === 'resource_link' && typeof block.uri === 'string') return typeof block.name === 'string' ? `${block.name} — ${block.uri}` : `[${block.uri}]`
  if (block.type === 'resource') {
    const resource = block.resource as { readonly text?: unknown; readonly uri?: unknown } | undefined
    return typeof resource?.text === 'string' ? resource.text : typeof resource?.uri === 'string' ? `[${resource.uri}]` : ''
  }
  return ''
}

function toolContentText(content: readonly AcpToolCallContent[] | null | undefined): string {
  if (content == null) return ''
  return content.map(item => {
    if (item.type === 'content') return blockText(item.content)
    if (item.type === 'diff') return `${item.oldText == null ? 'create' : 'edit'} ${item.path}`
    return ''
  }).filter(text => text !== '').join('\n')
}

function toolImages(call: AcpToolCallFields): ImageRef[] {
  return (call.content ?? []).flatMap(item => item.type === 'content' ? acpImage(item.content) ?? [] : [])
}

function toolStructured(call: AcpToolCallFields): { diffs?: ReturnType<typeof acpDiffs>; terminals?: string[] } | undefined {
  const diffs = acpDiffs(call)
  const terminals = (call.content ?? []).flatMap(item => item.type === 'terminal' ? [item.terminalId] : [])
  return diffs.length === 0 && terminals.length === 0 ? undefined : {
    ...(diffs.length > 0 ? { diffs } : {}),
    ...(terminals.length > 0 ? { terminals } : {}),
  }
}

function stopReason(reason: string): TurnEndReason {
  switch (reason) {
    case 'end_turn': return { kind: 'completed' }
    case 'cancelled': return { kind: 'interrupted' }
    case 'refusal': return { kind: 'blocked', detail: 'refusal' }
    default: return { kind: 'other', label: reason.replace(/_/gu, '-') }
  }
}

interface OpenTool {
  readonly step: number
  readonly name: string
  readonly todo: boolean
  /** Every non-null field reported so far; later reports replace earlier ones. */
  call: AcpToolCallFields
  output: string
}

const isTerminal = (call: AcpToolCallFields): boolean => call.status === 'completed' || call.status === 'failed'

export class AcpTranslator {
  private seq = 0
  private turn = 0
  private step = 0
  private attempt: { id: string; text: string; reasoning: string; index: number; images: ImageRef[] } | undefined
  private afterTool = false
  private userText: string | undefined
  private userImages: ImageRef[] = []
  private readonly tools = new Map<string, OpenTool>()
  // ACP call ids are session-scoped. Retain only ids across turns so a late
  // duplicate cannot reopen a settled call; release its payload at the boundary.
  private readonly settledTools = new Set<string>()
  private turnOpen = false
  /** Live delivery continues after a prompt reply; replayed user chunks reset it. */
  private live = false
  /** The last cumulative session cost the agent reported. */
  private cost: CostReport | undefined

  constructor(private readonly sessionId: string, private readonly paths?: AcpPresentationPaths, private readonly agentKey?: string) {}

  get currentTurn(): number { return this.turn }

  /** Read-only view of an open tool call, used for permission metadata lookups. */
  toolCallOf(toolCallId: string): AcpToolCallFields | undefined {
    return this.tools.get(toolCallId)?.call
  }

  /** A live user prompt opens a turn. */
  userPrompt(id: string, text: string, blocks: readonly ContentBlockView[], images: readonly ImageRef[] = [], live = true): AgentEvent[] {
    const events = this.closeTurn({ kind: 'completed' })
    this.turn += 1
    this.step = 0
    this.turnOpen = true
    this.live = live
    const time = now()
    events.push({ type: 'turn.start', turn: this.turn, origin: 'user', userMessageId: id, time })
    events.push({ type: 'user.message', id, anchor: `${this.sessionId}#${this.turn}`, seq: ++this.seq, turn: this.turn, time, source: 'user', text, blocks, ...(images.length === 0 ? {} : { images }) })
    return events
  }

  update(update: AcpSessionUpdate): AgentEvent[] {
    if (update.sessionUpdate !== 'user_message_chunk' && this.userText !== undefined) {
      const events = this.flushUser()
      return [...events, ...this.update(update)]
    }
    switch (update.sessionUpdate) {
      case 'user_message_chunk': {
        // Replay (`session/load`): consecutive chunks are one message.
        const content = (update as { content: AcpContentBlock }).content
        this.userText = (this.userText ?? '') + blockText(content)
        const image = acpImage(content)
        if (image !== undefined) this.userImages.push(image)
        return []
      }
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const content = (update as { content: AcpContentBlock }).content
        const text = blockText(content)
        const image = acpImage(content)
        if (text === '' && image === undefined) return []
        const events = [...this.settleFinished(), ...this.ensureAttempt()]
        const attempt = this.attempt!
        if (image !== undefined) attempt.images.push(image)
        if (text === '') return events
        const reasoning = update.sessionUpdate === 'agent_thought_chunk'
        if (reasoning) attempt.reasoning += text
        else attempt.text += text
        events.push({ type: 'assistant.delta', attemptId: attempt.id, index: attempt.index++, time: now(), delta: { kind: reasoning ? 'reasoning' : 'text', text } })
        return events
      }
      case 'tool_call': return this.toolCall(update as AcpToolCallFields)
      case 'tool_call_update': return this.toolUpdate(update as AcpToolCallFields)
      case 'plan': {
        const entries = (update as { entries?: unknown }).entries
        // A damaged plan keeps the last valid one instead of replacing it.
        if (!Array.isArray(entries) || !entries.every((entry: { content?: unknown; status?: unknown } | null) => typeof entry?.content === 'string' && typeof entry.status === 'string')) return []
        return [{ type: 'todo.write', items: (entries as { content: string; status: string }[]).map(entry => ({ content: entry.content, status: entry.status === 'completed' || entry.status === 'in_progress' ? entry.status : 'pending' })) }]
      }
      case 'available_commands_update': {
        const commands = (update as { availableCommands: readonly { name: string; description?: string; input?: { hint?: string } | null }[] }).availableCommands
        return [{ type: 'commands.changed', commands: commands.map(command => ({ name: command.name, ...(command.description ? { description: command.description } : {}), ...(command.input?.hint ? { argumentHint: command.input.hint } : {}) })) }]
      }
      case 'session_info_update': {
        const title = (update as { title?: string | null }).title
        return title === null || typeof title === 'string' ? [{ type: 'session.title', title: title ?? '', source: 'auto' }] : []
      }
      case 'usage_update': {
        const sample = update as { used?: unknown; size?: unknown; cost?: unknown }
        this.cost = acpCost(sample.cost) ?? this.cost
        const used = tokenCount(sample.used)
        const max = tokenCount(sample.size)
        return used === undefined ? [] : [{ type: 'context.usage', used, ...(max === undefined ? {} : { max }) }]
      }
      default: return []
    }
  }

  permission(requestId: string, params: AcpPermissionRequest): AgentEvent {
    const call = params.toolCall
    const open = this.tools.get(call.toolCallId)
    const title = call.title ?? open?.call.title ?? open?.name ?? 'tool'
    const diffs = acpDiffs(call)
    const locations: PermissionLocationView[] = (call.locations ?? [])
      .filter(location => typeof location.path === 'string' && location.path !== '')
      .map(location => ({
        path: location.path,
        ...(typeof location.line === 'number' && Number.isFinite(location.line) ? { line: location.line } : {}),
      }))
    const rawRecord = call.rawInput !== undefined && typeof call.rawInput === 'object' && call.rawInput !== null && !Array.isArray(call.rawInput)
      ? call.rawInput as Record<string, unknown>
      : undefined
    const contentText = toolContentText(call.content?.filter(item => item.type !== 'diff'))
    const execCommand = contentText === '' && (call.kind ?? open?.call.kind) === 'execute'
      ? (typeof rawRecord?.command === 'string' ? rawRecord.command : typeof rawRecord?.cmd === 'string' ? rawRecord.cmd : '')
      : ''
    const command = contentText || execCommand
    const request: PermissionRequestView = {
      requestId,
      toolName: title,
      callId: call.toolCallId,
      displayName: title,
      ...(rawRecord === undefined ? {} : { input: rawRecord }),
      ...(command === '' ? {} : { command }),
      ...(diffs.length === 0 ? {} : { diffs }),
      ...(locations.length === 0 ? {} : { locations }),
      options: params.options.map(option => ({
        id: option.optionId,
        kind: option.kind === 'allow_once' ? 'allow-once' : option.kind === 'allow_always' ? 'allow-always' : 'reject',
        label: option.name,
      })),
    }
    return { type: 'permission.request', request }
  }

  /** The `session/prompt` answer (or the replay's end) closes the turn. */
  promptEnd(result: AcpPromptResult): AgentEvent[] {
    return this.closeTurn(stopReason(result.stopReason), acpPromptUsage(result.usage))
  }

  promptFailed(message: string): AgentEvent[] {
    return this.closeTurn({ kind: 'error', message })
  }

  /** Seal the old connection before authentication adopts a replacement.
   * Buffered user chunks and unfinished tools cannot cross that boundary. */
  connectionReplaced(): AgentEvent[] {
    return [...this.flushUser(), ...this.closeTurn({ kind: 'interrupted' })]
  }

  /** End of a `session/load` replay: settle whatever is still open. */
  replayEnd(): AgentEvent[] {
    return [...this.flushUser(), ...this.closeTurn({ kind: 'completed' })]
  }

  private flushUser(): AgentEvent[] {
    const text = this.userText
    if (text === undefined) return []
    this.userText = undefined
    const images = this.userImages
    this.userImages = []
    const id = `${this.sessionId}#u${this.turn + 1}`
    return this.userPrompt(id, text, text === '' ? [] : [{ type: 'text', text }], images, false)
  }

  private ensureAttempt(): AgentEvent[] {
    if (this.attempt !== undefined && !this.afterTool) return []
    const events = this.settleAttempt()
    if (!this.turnOpen) {
      // Output without a prompt of ours (a replay that starts mid-turn).
      this.turn += 1
      this.turnOpen = true
      events.push({ type: 'turn.start', turn: this.turn, origin: 'system', time: now() })
    }
    if (this.step > 0) events.push({ type: 'step.end', turn: this.turn, step: this.step })
    this.step += 1
    this.afterTool = false
    events.push({ type: 'step.start', turn: this.turn, step: this.step })
    const id = `${this.sessionId}#${this.turn}.${this.step}`
    this.attempt = { id, text: '', reasoning: '', index: 0, images: [] }
    events.push({ type: 'assistant.attempt.start', attemptId: id, turn: this.turn, step: this.step })
    return events
  }

  private settleAttempt(): AgentEvent[] {
    const attempt = this.attempt
    if (attempt === undefined) return []
    this.attempt = undefined
    const blocks: ContentBlockView[] = []
    if (attempt.reasoning !== '') blocks.push({ type: 'reasoning', text: attempt.reasoning })
    if (attempt.text !== '') blocks.push({ type: 'text', text: attempt.text })
    return [
      { type: 'assistant.message', seq: ++this.seq, anchor: attempt.id, turn: this.turn, step: this.step, attemptId: attempt.id, time: now(), blocks, canonical: true, ...(attempt.images.length === 0 ? {} : { images: attempt.images }) },
      { type: 'assistant.attempt.end', attemptId: attempt.id, outcome: 'committed' },
    ]
  }

  private toolCall(call: AcpToolCallFields): AgentEvent[] {
    if (this.settledTools.has(call.toolCallId)) return []
    if (this.tools.has(call.toolCallId)) return this.toolUpdate(call)
    const events = [...this.settleFinished(), ...this.settleAttempt()]
    if (!this.turnOpen) {
      this.turn += 1
      this.turnOpen = true
      events.push({ type: 'turn.start', turn: this.turn, origin: 'system', time: now() })
    }
    if (this.step === 0) {
      this.step = 1
      events.push({ type: 'step.start', turn: this.turn, step: this.step })
    }
    this.afterTool = true
    const todo = this.agentKey === 'agy' && call.name === 'update_steps'
    const name = todo ? 'update_steps' : acpToolName(call)
    this.tools.set(call.toolCallId, { step: this.step, name, todo, call: { toolCallId: call.toolCallId }, output: '' })
    events.push({ type: 'tool.call', seq: ++this.seq, turn: this.turn, step: this.step, callId: call.toolCallId, name, argsJson: JSON.stringify(acpToolInput(call)), presentation: todo ? { card: 'todo' } : acpCallPresentation(call, this.paths), time: now() })
    events.push(...this.toolUpdate(call))
    return events
  }

  private toolUpdate(call: AcpToolCallFields): AgentEvent[] {
    if (this.settledTools.has(call.toolCallId)) return []
    const tool = this.tools.get(call.toolCallId)
    if (tool === undefined) return call.status == null ? [] : this.toolCall({ ...call, status: call.status })
    tool.call = { ...tool.call, ...Object.fromEntries(Object.entries(call).filter(([, value]) => value != null)) }
    // The wire replaces content, whereas tool.output only appends. Send
    // actual growth once; non-prefix replacements wait for the final result.
    const text = toolContentText(tool.call.content)
    const appended = text.startsWith(tool.output) ? text.slice(tool.output.length) : ''
    if (appended !== '') tool.output = text
    const events: AgentEvent[] = appended === '' ? [] : [{ type: 'tool.output', callId: call.toolCallId, text: appended, time: now() }]
    // Raw output alone may still be followed by the formatted content (pi-acp).
    // Todo snapshots settle at the same boundaries live and in replay, so
    // interleaved completions cannot reverse their replacement order.
    if (this.live && !tool.todo && isTerminal(tool.call) && (tool.call.content?.length ?? 0) > 0) {
      events.push(...this.settle(call.toolCallId, tool, { kind: 'completed' }))
      this.tools.delete(call.toolCallId)
    }
    return events
  }

  /** Terminal tools still waiting for late content settle once the agent moves on. */
  private settleFinished(): AgentEvent[] {
    const events: AgentEvent[] = []
    for (const [callId, tool] of this.tools) {
      if (!isTerminal(tool.call)) continue
      events.push(...this.settle(callId, tool, { kind: 'completed' }))
      this.tools.delete(callId)
    }
    return events
  }

  private settle(callId: string, tool: OpenTool, reason: TurnEndReason): AgentEvent[] {
    const call = tool.call
    const isError = call.status !== 'completed'
    const text = toolContentText(call.content) || (typeof call.rawOutput === 'string' ? call.rawOutput : call.rawOutput === undefined ? '' : JSON.stringify(call.rawOutput))
    const structured = toolStructured(call)
    const images = toolImages(call)
    this.settledTools.add(callId)
    const result: AgentEvent = {
      type: 'tool.result', seq: ++this.seq, turn: this.turn, step: tool.step, callId, isError, time: now(),
      content: text === '' ? [] : [{ type: 'text', text }], text,
      ...(isError ? { errorText: call.status === 'failed' ? text : reason.kind === 'completed' ? '' : reason.kind } : {}),
      ...(structured === undefined ? {} : { structured }),
      ...(images.length === 0 ? {} : { images }),
      presentation: acpResultPresentation(call, text, isError, this.paths),
    }
    const items = tool.todo && !isError ? agyTodoItems(call.rawInput) : undefined
    return items === undefined ? [result] : [result, { type: 'todo.write', items }]
  }

  private closeTurn(reason: TurnEndReason, usage?: UsageDelta): AgentEvent[] {
    if (!this.turnOpen) return []
    const events = this.settleAttempt()
    for (const [callId, tool] of this.tools) events.push(...this.settle(callId, tool, reason))
    this.tools.clear()
    if (this.step > 0) events.push({ type: 'step.end', turn: this.turn, step: this.step })
    this.step = 0
    this.turnOpen = false
    this.afterTool = false
    // The shared ledger consumes usage events; this report spans the whole turn.
    if (usage !== undefined) events.push({ type: 'usage', seq: ++this.seq, turn: this.turn, usage, time: now() })
    events.push({ type: 'turn.end', turn: this.turn, reason, time: now(), ...(usage === undefined ? {} : { usage }), ...(this.cost === undefined ? {} : { cost: this.cost }) })
    return events
  }
}
