/**
 * The slice of the Agent Client Protocol (https://agentclientprotocol.com,
 * protocol version 1) this client speaks. Hand-written on purpose: the wire
 * subset is small and stable, and keeping `@agentclientprotocol/sdk` out
 * keeps this backend free of a runtime dependency (and of its schema layer).
 * Fields the client never reads are left out; unknown ones pass through.
 */

export const ACP_PROTOCOL_VERSION = 1

export type AcpContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string; readonly uri?: string }
  | { readonly type: 'resource_link'; readonly uri: string; readonly name?: string; readonly title?: string }
  | { readonly type: 'resource'; readonly resource: { readonly uri: string; readonly text?: string; readonly mimeType?: string } }
  | { readonly type: string; readonly [key: string]: unknown }

export interface AcpAuthMethod {
  readonly id: string
  readonly name: string
  readonly description?: string
  /** Missing type means agent-owned authenticate; terminal methods use a separate process. */
  readonly type?: string
  /** CLI arguments for `type === 'terminal'` methods. */
  readonly args?: readonly string[]
  readonly _meta?: Readonly<Record<string, unknown>> | null
}

export interface AcpInitializeResult {
  readonly protocolVersion: number
  readonly agentCapabilities?: {
    readonly loadSession?: boolean
    readonly promptCapabilities?: { readonly image?: boolean; readonly audio?: boolean; readonly embeddedContext?: boolean }
    readonly sessionCapabilities?: { readonly list?: unknown; readonly resume?: unknown; readonly fork?: unknown }
    readonly auth?: { readonly logout?: unknown }
  }
  readonly authMethods?: readonly AcpAuthMethod[]
  readonly agentInfo?: { readonly name?: string; readonly title?: string; readonly version?: string }
}

export interface AcpModeState {
  readonly currentModeId: string
  readonly availableModes: readonly { readonly id: string; readonly name: string; readonly description?: string }[]
}

export interface AcpModelState {
  readonly currentModelId: string
  readonly availableModels: readonly { readonly modelId: string; readonly name: string; readonly description?: string }[]
}

/** `session/new` and `session/load` answer with the same session state. */
export interface AcpSessionState {
  readonly sessionId?: string
  readonly modes?: AcpModeState | null
  readonly models?: AcpModelState | null
  /** Config selectors are validated at the boundary; unknown types are ignored. */
  readonly configOptions?: readonly unknown[] | null
}

export type AcpStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled'

export interface AcpPromptResult {
  readonly stopReason: AcpStopReason | string
  /** Optional agent extension; not a required field of ACP v1 PromptResponse. */
  readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number; readonly cachedReadTokens?: number; readonly cachedWriteTokens?: number }
}

export type AcpToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed'

export type AcpToolCallContent =
  | { readonly type: 'content'; readonly content: AcpContentBlock }
  | { readonly type: 'diff'; readonly path: string; readonly oldText?: string | null; readonly newText: string }
  | { readonly type: 'terminal'; readonly terminalId: string }

export interface AcpToolCallFields {
  readonly toolCallId: string
  readonly name?: string | null
  readonly title?: string | null
  readonly kind?: string | null
  readonly status?: AcpToolStatus | null
  readonly content?: readonly AcpToolCallContent[] | null
  readonly locations?: readonly { readonly path: string; readonly line?: number | null }[] | null
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
  readonly _meta?: Readonly<Record<string, unknown>> | null
}

export type AcpSessionUpdate =
  | { readonly sessionUpdate: 'user_message_chunk' | 'agent_message_chunk' | 'agent_thought_chunk'; readonly content: AcpContentBlock }
  | ({ readonly sessionUpdate: 'tool_call' | 'tool_call_update' } & AcpToolCallFields)
  | { readonly sessionUpdate: 'plan'; readonly entries: readonly { readonly content: string; readonly status: string; readonly priority?: string }[] }
  | { readonly sessionUpdate: 'available_commands_update'; readonly availableCommands: readonly { readonly name: string; readonly description?: string; readonly input?: { readonly hint?: string } | null }[] }
  | { readonly sessionUpdate: 'current_mode_update'; readonly currentModeId: string }
  | { readonly sessionUpdate: 'config_option_update'; readonly configOptions: readonly unknown[] }
  | { readonly sessionUpdate: 'session_info_update'; readonly title?: string | null }
  | { readonly sessionUpdate: 'usage_update'; readonly used?: number; readonly size?: number; readonly cost?: { readonly amount: number; readonly currency: string } | null }
  | { readonly sessionUpdate: string; readonly [key: string]: unknown }

export type AcpPermissionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'

export interface AcpPermissionRequest {
  readonly sessionId: string
  readonly toolCall: AcpToolCallFields
  readonly options: readonly { readonly optionId: string; readonly name: string; readonly kind: AcpPermissionKind | string }[]
}

export type AcpPermissionOutcome =
  | { readonly outcome: 'cancelled' }
  | { readonly outcome: 'selected'; readonly optionId: string }
