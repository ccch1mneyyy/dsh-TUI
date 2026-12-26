import React from 'react'
import { Box, Text, InputCaret } from '../ui.js'
import { t } from '../i18n.js'
import { isPlainReturnInput } from '../utils/modifiers.js'
import { agentMessageStateColor, agentMessageStateText, agentMessageViaText } from './messages/TranscriptLeaves.js'
import type {
  AgentComposeTarget,
  AgentMessageControl,
  AgentMessageState,
  AgentMessageSubmitResult,
  AgentMessageView,
} from './messages/agentTeam.js'

/** The notices this composer can show (the control's failure reasons,
 *  localized). */
type ComposerNoticeKey =
  | 'agent-message-unavailable'
  | 'agent-message-target-ambiguous'
  | 'agent-message-target-not-resumable'
  | 'agent-message-parent-unavailable'
  | 'agent-message-unauthorized'
  | 'agent-message-delivery-unavailable'
  | 'agent-message-dispatch-failed'
  | 'agent-message-unconfirmed'
  | 'agent-message-parent-interrupted'

/** The control's stable failure reason → the notice word. */
const NOTICE_OF_REASON: Readonly<Record<Extract<AgentMessageSubmitResult, { ok: false }>['reason'], ComposerNoticeKey>> = {
  unavailable: 'agent-message-unavailable',
  'target-ambiguous': 'agent-message-target-ambiguous',
  'not-resumable': 'agent-message-target-not-resumable',
  'parent-unavailable': 'agent-message-parent-unavailable',
  unauthorized: 'agent-message-unauthorized',
  'delivery-unavailable': 'agent-message-delivery-unavailable',
  cancelled: 'agent-message-parent-interrupted',
  unconfirmed: 'agent-message-unconfirmed',
  failed: 'agent-message-dispatch-failed',
}

interface ComposerState {
  draft: { text: string; caret: number }
  sending: boolean
  sent: { intentId: string; state: AgentMessageState } | null
  notice: ComposerNoticeKey | null
  unconfirmed?: string
}

/** A question or approval temporarily unmounts the scene. The active view
 *  owns the draft and in-flight receipt; only the editor subscribes. */
export function createAgentMessageDraft() {
  let state: ComposerState = { draft: { text: '', caret: 0 }, sending: false, sent: null, notice: null }
  const listeners = new Set<() => void>()
  return {
    get: () => state,
    update(patch: Partial<ComposerState>) {
      state = { ...state, ...patch }
      for (const listener of listeners) listener()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

export interface AgentMessageSession {
  readonly editor?: ReturnType<typeof createAgentMessageDraft>
  /** Resolved target: unique name, or the stable id when ambiguous. */
  readonly target: AgentComposeTarget
  /** The channel's message control (`subagentControl.message`); the wiring
   *  already proved the member exists. */
  readonly control: AgentMessageControl
}

export interface AgentMessageComposerProps extends AgentMessageSession {
  /** The durable feed for this child — later facts about our intents. */
  readonly messages: readonly AgentMessageView[]
  /** Keyboard focus; the scene yields plain typing here while true. */
  readonly focused: boolean
  onBlur(): void
  /** The scene routes keys, including focus changes within one stdin batch. */
  readonly keyHandlerRef: React.MutableRefObject<ComposerKeyHandler | null>
}

/** Ink's key flags as the composer reads them (the panel dispatcher passes
 *  the same runtime object, with `return_` added). */
type ComposerKey = {
  readonly escape?: boolean
  readonly return?: boolean
  readonly return_?: boolean
  readonly ctrl?: boolean
  readonly meta?: boolean
  readonly shift?: boolean
  readonly backspace?: boolean
  readonly delete?: boolean
  readonly leftArrow?: boolean
  readonly rightArrow?: boolean
  readonly home?: boolean
  readonly end?: boolean
}

/** true = the composer consumed the key. */
export type ComposerKeyHandler = (input: string, key: ComposerKey) => boolean

/** Paint focus from React state, but route each key against the preceding
 *  key's decision, even if React hasn't committed a frame in between. */
export function useAgentSceneFocus(hasComposer: boolean, initial: 'scene' | 'composer') {
  const [focus, setFocus] = React.useState<'scene' | 'composer' | 'rail'>(initial)
  const focusRef = React.useRef(focus)
  const composerKeys = React.useRef<ComposerKeyHandler | null>(null)
  const focusOn = (next: typeof focus): void => {
    focusRef.current = next
    setFocus(next)
  }
  const editsText = React.useCallback(() => hasComposer && focusRef.current === 'composer', [hasComposer])
  return { focus, focusRef, focusOn, editsText, composerKeys }
}

/** Caret steps over whole code points, so an emoji is never split. */
export function previousCodePoint(text: string, caret: number): number {
  if (caret <= 0) return 0
  const low = text.charCodeAt(caret - 1)
  const high = caret >= 2 ? text.charCodeAt(caret - 2) : 0
  return low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff ? caret - 2 : caret - 1
}

export function nextCodePoint(text: string, caret: number): number {
  if (caret >= text.length) return text.length
  return (text.codePointAt(caret) ?? 0) > 0xffff ? caret + 2 : caret + 1
}

/**
 * The user→child send box. It owns its own draft (never the parent's
 * PromptInput, dock or queue) and submits only through the channel's
 * AgentMessageControl (Claude: relayed by the parent; DSH: a direct prompt
 * to a continuable child). A failure keeps the draft and says why.
 */
export function AgentMessageComposer({ target, control, editor, messages, focused, onBlur, keyHandlerRef }: AgentMessageComposerProps): React.ReactNode {
  const store = React.useMemo(() => editor ?? createAgentMessageDraft(), [editor, target.agentId])
  const { draft: { text, caret }, sending, sent, notice, unconfirmed } = React.useSyncExternalStore(store.subscribe, store.get)
  const blocked = !sending && unconfirmed !== undefined && text.trim() === unconfirmed
  const setDraft = (draft: ComposerState['draft']): void => {
    store.update({ draft, ...(draft.text !== store.get().draft.text ? { notice: null } : {}) })
  }

  // The display name: the unique name, the stable id when ambiguous, or the
  // short id when the backend reports no name at all.
  const shownName = target.ambiguous === true ? target.agentId.slice(0, 8) : target.name ?? target.agentId.slice(0, 8)

  // Later channel facts about our newest intent advance the status line.
  const latestIntentState = React.useMemo<AgentMessageState | undefined>(() => {
    if (sent === null) return undefined
    const advance = [...messages].reverse().find(message => message.intentId === sent.intentId)
    return advance?.state ?? sent.state
  }, [messages, sent])

  const submit = async (delivery: 'queue' | 'steer'): Promise<void> => {
    const { draft, sending, unconfirmed } = store.get()
    const text = draft.text.trim()
    if (target.name === undefined || sending || text === '' || text === unconfirmed) return
    store.update({ sending: true, notice: null })
    let outcome: AgentMessageSubmitResult
    try {
      // The UI lease or shadow policy can refuse before a promise is returned.
      outcome = await control.submit({ targetId: target.agentId, targetName: target.name, text: draft.text, delivery })
    } catch {
      store.update({ sending: false, notice: 'agent-message-dispatch-failed' })
      return
    }
    if (!outcome.ok) {
      // A lost acknowledgement may hide a running parent turn. Fence only
      // that text, not edits made while the submit was in flight.
      store.update({
        sending: false,
        notice: NOTICE_OF_REASON[outcome.reason],
        ...(outcome.reason === 'unconfirmed' ? { unconfirmed: text } : {}),
      })
      return
    }
    // Text typed while the submit was in flight stays in the box.
    store.update({
      sending: false,
      unconfirmed: undefined,
      sent: { intentId: outcome.intentId, state: outcome.state },
      ...(store.get().draft.text === draft.text ? { draft: { text: '', caret: 0 } } : {}),
    })
  }

  const handleKey: ComposerKeyHandler = (input, key) => {
    // Esc: the editor layer consumes it first — hand focus back to the scene
    // with the draft retained (the next Esc leaves the Agent View).
    if (key.escape === true) {
      onBlur()
      return true
    }
    const returnKey = key.return === true || key.return_ === true
    if (isPlainReturnInput(input, { ...key, return: returnKey })) {
      void submit('queue')
      return true
    }
    // Ctrl+Enter steers ONLY under an explicit capability; Claude mediation
    // keeps the followup placement (never interruptAndDeliver).
    if (returnKey && key.ctrl === true) {
      void submit(control.steer === true ? 'steer' : 'queue')
      return true
    }
    const current = store.get().draft
    if (key.backspace === true || key.delete === true) {
      if (current.caret > 0) {
        const at = previousCodePoint(current.text, current.caret)
        setDraft({ text: current.text.slice(0, at) + current.text.slice(current.caret), caret: at })
      }
      return true
    }
    if (key.leftArrow === true) {
      setDraft({ ...current, caret: previousCodePoint(current.text, current.caret) })
      return true
    }
    if (key.rightArrow === true) {
      setDraft({ ...current, caret: nextCodePoint(current.text, current.caret) })
      return true
    }
    if (key.home === true || (key.ctrl === true && input === 'a')) {
      setDraft({ ...current, caret: 0 })
      return true
    }
    if (key.end === true || (key.ctrl === true && input === 'e')) {
      setDraft({ ...current, caret: current.text.length })
      return true
    }
    if (input !== '' && key.ctrl !== true && key.meta !== true) {
      setDraft({ text: current.text.slice(0, current.caret) + input + current.text.slice(current.caret), caret: current.caret + input.length })
      return true
    }
    return false
  }
  keyHandlerRef.current = handleKey

  const viaLabel = agentMessageViaText(control.via)
  const afterCaret = nextCodePoint(text, caret)
  return (
    <Box flexDirection="column">
      <Text>
        <Text color="accent">{'› '}</Text>
        <Text bold>{t('agent-message-compose-title', { name: shownName })}</Text>
        <Text dimColor>{` · ${viaLabel}`}</Text>
      </Text>
      {target.ambiguous === true && (
        <Text dimColor>{t('agent-message-target-ambiguous', { id: target.agentId.slice(0, 8) })}</Text>
      )}
      {target.name === undefined && (
        <Text color="warning">{t('agent-message-target-nameless')}</Text>
      )}
      <Box flexDirection="row">
        <Text>{text.slice(0, caret)}</Text>
        <InputCaret active={focused}>{text.slice(caret, afterCaret) || ' '}</InputCaret>
        <Text>{text.slice(afterCaret)}</Text>
      </Box>
      {!blocked && notice !== null && (
        <Text color="error">{`${t(notice)} · ${t('agent-message-draft-retained')}`}</Text>
      )}
      {latestIntentState !== undefined && sent !== null && (
        <Text>
          <Text dimColor>{`${t('agent-message-submitted')}: `}</Text>
          <Text color={agentMessageStateColor(latestIntentState)}>{agentMessageStateText(latestIntentState)}</Text>
          {latestIntentState === 'queued' && <Text dimColor>{` · ${t('agent-message-inbox-note')}`}</Text>}
        </Text>
      )}
      {blocked ? <Text color="warning">{t('agent-message-unconfirmed')}</Text> : (
        <Text dimColor>
          {sending ? t('agent-message-sending')
            : target.name === undefined ? t('agent-message-hint-nameless')
            : control.steer ? t('agent-message-hint-queue-steer')
            : t('agent-message-hint-queue')}
        </Text>
      )}
    </Box>
  )
}
