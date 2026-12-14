/**
 * ACP `session/update` stream → Agent Domain events.
 *
 * ACP has no model-call boundaries, so a step is inferred: a turn opens step
 * 1, and the first assistant output after a tool call opens the next step.
 * Streamed message chunks become `assistant.delta`s of the step's attempt;
 * the attempt settles into one `assistant.message` when a tool call starts,
 * the turn ends, or (replay) the next user message arrives.
 */
import type { AgentEvent, ContentBlockView, ImageRef, PermissionRequestView, TurnEndReason, UsageDelta } from '../../agent/events.js'
import type { AcpContentBlock, AcpPermissionRequest, AcpPromptResult, AcpSessionUpdate, AcpToolCallContent, AcpToolCallFields } from './protocol.js'
import { acpImage } from './images.js'
import { acpCallPresentation, acpDiffs, acpResultPresentation, acpToolInput, acpToolName } from './presentation.js'

const now = (): number => Date.now()

function blockText(block: AcpContentBlock): string {
  if (block.type === 'text' && typeof block.text === 'string') return block.text
  if (block.type === 'resource_link' && typeof block.uri === 'string') return `[${typeof block.name === 'string' ? block.name : block.uri}]`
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
  name: string
  input: unknown
  settled: boolean
  call: AcpToolCallFields
}

export class AcpTranslator {
  private seq = 0
  private turn = 0
  private step = 0
  private attempt: { id: string; text: string; reasoning: string; index: number; images: ImageRef[] } | undefined
  private afterTool = false
  private userText: string | undefined
  private userImages: ImageRef[] = []
  private readonly tools = new Map<string, OpenTool>()
  private turnOpen = false

  constructor(private readonly sessionId: string) {}

  get currentTurn(): number { return this.turn }

  /** A live user prompt opens a turn. */
  userPrompt(id: string, text: string, blocks: readonly ContentBlockView[], images: readonly ImageRef[] = []): AgentEvent[] {
    const events = this.closeTurn({ kind: 'completed' })
    this.turn += 1
    this.step = 0
    this.turnOpen = true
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
        const events = this.ensureAttempt()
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
        const entries = (update as { entries: readonly { content: string; status: string }[] }).entries
        return [{ type: 'todo.write', items: entries.map(entry => ({ content: entry.content, status: entry.status === 'completed' || entry.status === 'in_progress' ? entry.status : 'pending' })) }]
      }
      case 'available_commands_update': {
        const commands = (update as { availableCommands: readonly { name: string; description?: string; input?: { hint?: string } | null }[] }).availableCommands
        return [{ type: 'commands.changed', commands: commands.map(command => ({ name: command.name, ...(command.description ? { description: command.description } : {}), ...(command.input?.hint ? { argumentHint: command.input.hint } : {}) })) }]
      }
      case 'current_mode_update': return [{ type: 'mode.changed', modeId: (update as { currentModeId: string }).currentModeId }]
      case 'session_info_update': {
        const title = (update as { title?: string | null }).title
        return typeof title === 'string' && title !== '' ? [{ type: 'session.title', title, source: 'auto' }] : []
      }
      case 'usage_update': {
        const { used, size } = update as { used?: number; size?: number }
        return typeof used === 'number' ? [{ type: 'context.usage', used, ...(typeof size === 'number' ? { max: size } : {}) }] : []
      }
      default: return []
    }
  }

  permission(requestId: string, params: AcpPermissionRequest): AgentEvent {
    const call = params.toolCall
    const open = this.tools.get(call.toolCallId)
    const title = call.title ?? open?.name ?? 'tool'
    const request: PermissionRequestView = {
      requestId,
      toolName: title,
      callId: call.toolCallId,
      displayName: title,
      ...(call.rawInput !== undefined && typeof call.rawInput === 'object' && call.rawInput !== null ? { input: call.rawInput as Record<string, unknown> } : {}),
      ...(call.content ? { command: toolContentText(call.content) || undefined } : {}),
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
    const usage: UsageDelta | undefined = result.usage === undefined ? undefined : {
      ...(result.usage.inputTokens === undefined ? {} : { input: result.usage.inputTokens }),
      ...(result.usage.outputTokens === undefined ? {} : { output: result.usage.outputTokens }),
      ...(result.usage.cachedReadTokens === undefined ? {} : { cacheRead: result.usage.cachedReadTokens }),
      ...(result.usage.cachedWriteTokens === undefined ? {} : { cacheWrite: result.usage.cachedWriteTokens }),
    }
    return this.closeTurn(stopReason(result.stopReason), usage)
  }

  promptFailed(message: string): AgentEvent[] {
    return this.closeTurn({ kind: 'error', message })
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
    return this.userPrompt(id, text, text === '' ? [] : [{ type: 'text', text }], images)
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
    if (this.tools.has(call.toolCallId)) return this.toolUpdate(call)
    const events = this.settleAttempt()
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
    const name = acpToolName(call)
    const tool: OpenTool = { step: this.step, name, input: acpToolInput(call), settled: false, call }
    this.tools.set(call.toolCallId, tool)
    events.push({ type: 'tool.call', seq: ++this.seq, turn: this.turn, step: this.step, callId: call.toolCallId, name, argsJson: JSON.stringify(tool.input), presentation: acpCallPresentation(call), time: now() })
    if (call.status === 'completed' || call.status === 'failed') events.push(...this.toolUpdate(call))
    return events
  }

  private toolUpdate(call: AcpToolCallFields): AgentEvent[] {
    const tool = this.tools.get(call.toolCallId)
    if (tool === undefined) return call.status == null ? [] : this.toolCall({ ...call, status: call.status })
    tool.call = { ...tool.call, ...Object.fromEntries(Object.entries(call).filter(([, value]) => value != null)) }
    tool.input = acpToolInput(tool.call)
    if (tool.settled || (call.status !== 'completed' && call.status !== 'failed')) {
      const text = toolContentText(call.content)
      return text === '' || tool.settled ? [] : [{ type: 'tool.output', callId: call.toolCallId, text, time: now() }]
    }
    tool.settled = true
    const isError = call.status === 'failed'
    const complete = tool.call
    const text = toolContentText(complete.content) || (typeof complete.rawOutput === 'string' ? complete.rawOutput : complete.rawOutput == null ? '' : JSON.stringify(complete.rawOutput))
    const structured = toolStructured(complete)
    const images = toolImages(complete)
    return [{
      type: 'tool.result',
      seq: ++this.seq,
      turn: this.turn,
      step: tool.step,
      callId: call.toolCallId,
      isError,
      time: now(),
      content: text === '' ? [] : [{ type: 'text', text }],
      text,
      ...(isError ? { errorText: text } : {}),
      ...(structured === undefined ? {} : { structured }),
      ...(images.length > 0 ? { images } : {}),
      presentation: acpResultPresentation(complete, text, isError),
    }]
  }

  private closeTurn(reason: TurnEndReason, usage?: UsageDelta): AgentEvent[] {
    if (!this.turnOpen) return []
    const events = this.settleAttempt()
    for (const [callId, tool] of this.tools) {
      if (tool.settled) continue
      tool.settled = true
      const images = toolImages(tool.call)
      const structured = toolStructured(tool.call)
      events.push({ type: 'tool.result', seq: ++this.seq, turn: this.turn, step: tool.step, callId, isError: true, time: now(), content: [], text: '', errorText: reason.kind === 'completed' ? '' : reason.kind, presentation: acpResultPresentation(tool.call, '', true), ...(images.length === 0 ? {} : { images }), ...(structured === undefined ? {} : { structured }) })
    }
    this.tools.clear()
    if (this.step > 0) events.push({ type: 'step.end', turn: this.turn, step: this.step })
    this.turnOpen = false
    this.afterTool = false
    events.push({ type: 'turn.end', turn: this.turn, reason, time: now(), ...(usage === undefined ? {} : { usage }) })
    return events
  }
}
