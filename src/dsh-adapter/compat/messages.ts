import type { ContentBlock, MessageId, ReasoningEffortId, ToolCallId } from '@deepseek-ai/dsh-llm'

/**
 * Compile-time nominal brands matching `@deepseek-ai/dsh-llm/brand`
 * (`brandString(id)` returns `id` unchanged at runtime). Avoiding static value
 * imports keeps the plugin loadable on 0.1.x hosts whose `@deepseek-ai/dsh-llm`
 * does not export these branded constructors (#2181).
 */
export function asToolCallId(id: string): ToolCallId {
  return id as ToolCallId
}

export function asMessageId(id: string): MessageId {
  return id as MessageId
}

export function asReasoningEffortId(id: string): ReasoningEffortId {
  return id as ReasoningEffortId
}

/** 0.1.7 puts tool output on the message; older logs wrap it in one block. */
export function toolResultPayload(message: {
  readonly content?: readonly ContentBlock[]
  readonly isError?: boolean
} | undefined): { content: readonly ContentBlock[]; isError: boolean } {
  const first = message?.content?.[0] as {
    type?: string
    content?: readonly ContentBlock[]
    isError?: boolean
  } | undefined
  if (first?.type === 'tool-result') {
    return {
      content: Array.isArray(first.content) ? first.content : [],
      isError: first.isError === true,
    }
  }
  return { content: message?.content ?? [], isError: message?.isError === true }
}

/** Tool-call ids one message answers: 0.1.7 tool-role messages, or older result blocks. */
export function answeredToolCallIds(message: {
  readonly role: string
  readonly toolCallId?: string
  readonly content: readonly ContentBlock[]
}): string[] {
  const ids = message.role === 'tool' && typeof message.toolCallId === 'string' ? [message.toolCallId] : []
  for (const block of message.content as readonly { type?: string; toolCallId?: unknown }[]) {
    if (block.type === 'tool-result' && typeof block.toolCallId === 'string') ids.push(block.toolCallId)
  }
  return ids
}

/** Full and partial checkpoints share transcript cards, not replacement scope. */
export function isCompactionCheckpointSource(source: { kind: string; plugin?: string }): boolean {
  return source.kind === 'spine-checkpoint' || source.kind === 'compact-checkpoint' || (source.kind === 'plugin' && source.plugin === 'compact')
}
