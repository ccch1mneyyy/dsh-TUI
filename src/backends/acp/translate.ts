/**
 * ACP `session/update` stream → Agent Domain events.
 *
 * ACP has no model-call boundaries, so a step is inferred: a turn opens step
 * 1, and the first assistant output after a tool call opens the next step.
 * Streamed message chunks become `assistant.delta`s of the step's attempt;
 * the attempt settles into one `assistant.message` when a tool call starts,
 * the turn ends, or (replay) the next user message arrives.
 * A tool settles once: in a live prompt as soon as its terminal status has
 * content; otherwise (a replay may send the status before the content) when
 * the agent moves on to other output, or at the prompt/replay boundary.
 */
import type { AgentEvent, ContentBlockView, PermissionRequestView, TurnEndReason, UsageDelta } from '../../agent/events.js'
import type { AcpContentBlock, AcpPermissionRequest, AcpPromptResult, AcpSessionUpdate, AcpToolCallContent, AcpToolCallFields, AcpToolStatus } from './protocol.js'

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
  status: AcpToolStatus
  output: string
  content?: readonly AcpToolCallContent[]
  rawOutput?: unknown
}

export class AcpTranslator {
  private seq = 0
  private turn = 0
  private step = 0
  private attempt: { id: string; text: string; reasoning: string; index: number } | undefined
  private afterTool = false
  private userText: string | undefined
  private readonly tools = new Map<string, OpenTool>()
  // ACP call ids are session-scoped. Retain only ids across turns so a late
  // duplicate cannot reopen a settled call; release its payload at the boundary.
  private readonly settledTools = new Set<string>()
  private turnOpen = false
  // Output without a user prompt has no reported turn completion reason.
  private autonomous = false
  /** The open turn is a live prompt (not a `session/load` replay). */
  private live = false

  constructor(private readonly sessionId: string) {}

  get currentTurn(): number { return this.turn }

  /** A live user prompt opens a turn. */
  userPrompt(id: string, text: string, blocks: readonly ContentBlockView[], live = true): AgentEvent[] {
    const events = this.closeTurn(this.autonomous ? { kind: 'other', label: 'unknown' } : { kind: 'completed' })
    this.turn += 1
    this.step = 0
    this.turnOpen = true
    this.live = live
    const time = now()
    events.push({ type: 'turn.start', turn: this.turn, origin: 'user', userMessageId: id, time })
    events.push({ type: 'user.message', id, anchor: `${this.sessionId}#${this.turn}`, seq: ++this.seq, turn: this.turn, time, source: 'user', text, blocks })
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
        this.userText = (this.userText ?? '') + blockText((update as { content: AcpContentBlock }).content)
        return []
      }
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const text = blockText((update as { content: AcpContentBlock }).content)
        if (text === '') return []
        const events = [...this.settleFinished(), ...this.ensureAttempt()]
        const attempt = this.attempt!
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
    return [...this.flushUser(), ...this.closeTurn(this.autonomous ? { kind: 'other', label: 'unknown' } : { kind: 'completed' })]
  }

  private flushUser(): AgentEvent[] {
    const text = this.userText
    if (text === undefined) return []
    this.userText = undefined
    const id = `${this.sessionId}#u${this.turn + 1}`
    return this.userPrompt(id, text, [{ type: 'text', text }], false)
  }

  private ensureAttempt(): AgentEvent[] {
    if (this.attempt !== undefined && !this.afterTool) return []
    const events = this.settleAttempt()
    if (!this.turnOpen) {
      // Output without a prompt of ours (a replay that starts mid-turn).
      this.turn += 1
      this.turnOpen = true
      this.autonomous = true
      events.push({ type: 'turn.start', turn: this.turn, origin: 'system', time: now() })
    }
    if (this.step > 0) events.push({ type: 'step.end', turn: this.turn, step: this.step })
    this.step += 1
    this.afterTool = false
    events.push({ type: 'step.start', turn: this.turn, step: this.step })
    const id = `${this.sessionId}#${this.turn}.${this.step}`
    this.attempt = { id, text: '', reasoning: '', index: 0 }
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
      { type: 'assistant.message', seq: ++this.seq, anchor: attempt.id, turn: this.turn, step: this.step, attemptId: attempt.id, time: now(), blocks, canonical: true },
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
      this.autonomous = true
      events.push({ type: 'turn.start', turn: this.turn, origin: 'system', time: now() })
    }
    if (this.step === 0) {
      this.step = 1
      events.push({ type: 'step.start', turn: this.turn, step: this.step })
    }
    this.afterTool = true
    const name = call.title ?? call.kind ?? 'tool'
    const tool: OpenTool = { step: this.step, name, input: call.rawInput ?? {}, status: 'pending', output: '' }
    this.tools.set(call.toolCallId, tool)
    events.push({ type: 'tool.call', seq: ++this.seq, turn: this.turn, step: this.step, callId: call.toolCallId, name, argsJson: JSON.stringify(tool.input), time: now() })
    events.push(...this.toolUpdate(call))
    return events
  }

  private toolUpdate(call: AcpToolCallFields): AgentEvent[] {
    if (this.settledTools.has(call.toolCallId)) return []
    const tool = this.tools.get(call.toolCallId)
    if (tool === undefined) return call.status == null ? [] : this.toolCall({ ...call, status: call.status })
    if (typeof call.title === 'string') tool.name = call.title
    if (call.rawInput != null) tool.input = call.rawInput
    if (call.rawOutput != null) tool.rawOutput = call.rawOutput
    if (call.status != null) tool.status = call.status
    if (call.content != null) tool.content = call.content
    // The wire replaces content, whereas tool.output only appends. Send
    // actual growth once; non-prefix replacements wait for the final result.
    const text = toolContentText(tool.content)
    const appended = text.startsWith(tool.output) ? text.slice(tool.output.length) : ''
    if (appended !== '') tool.output = text
    const events: AgentEvent[] = appended === '' ? [] : [{ type: 'tool.output', callId: call.toolCallId, text: appended, time: now() }]
    const terminal = tool.status === 'completed' || tool.status === 'failed'
    // Raw output alone may still be followed by the formatted content (pi-acp).
    if (this.live && terminal && text !== '') {
      events.push(this.settle(call.toolCallId, tool, { kind: 'completed' }))
      this.tools.delete(call.toolCallId)
    }
    return events
  }

  /** Terminal tools still waiting for late content settle once the agent moves on. */
  private settleFinished(): AgentEvent[] {
    const events: AgentEvent[] = []
    for (const [callId, tool] of this.tools) {
      if (tool.status !== 'completed' && tool.status !== 'failed') continue
      events.push(this.settle(callId, tool, { kind: 'completed' }))
      this.tools.delete(callId)
    }
    return events
  }

  private settle(callId: string, tool: OpenTool, reason: TurnEndReason): AgentEvent {
    const isError = tool.status !== 'completed'
    const text = toolContentText(tool.content) || (typeof tool.rawOutput === 'string' ? tool.rawOutput : tool.rawOutput === undefined ? '' : JSON.stringify(tool.rawOutput))
    const diffs = (tool.content ?? []).filter(item => item.type === 'diff')
    this.settledTools.add(callId)
    return {
      type: 'tool.result', seq: ++this.seq, turn: this.turn, step: tool.step, callId, isError, time: now(),
      content: text === '' ? [] : [{ type: 'text', text }], text,
      ...(isError ? { errorText: tool.status === 'failed' ? text : reason.kind === 'completed' ? '' : reason.kind } : {}),
      ...(diffs.length > 0 ? { structured: { diffs } } : {}),
    }
  }

  private closeTurn(reason: TurnEndReason, usage?: UsageDelta): AgentEvent[] {
    if (!this.turnOpen) return []
    const events = this.settleAttempt()
    for (const [callId, tool] of this.tools) events.push(this.settle(callId, tool, reason))
    this.tools.clear()
    if (this.step > 0) events.push({ type: 'step.end', turn: this.turn, step: this.step })
    this.step = 0
    this.turnOpen = false
    this.autonomous = false
    this.live = false
    this.afterTool = false
    events.push({ type: 'turn.end', turn: this.turn, reason, time: now(), ...(usage === undefined ? {} : { usage }) })
    return events
  }
}
