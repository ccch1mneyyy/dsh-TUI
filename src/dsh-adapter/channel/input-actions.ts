/** Input actions own cancellation/requeue convergence, not session binding. */
import { randomUUID } from 'node:crypto'
import type { AgentSession, CancelOutcome } from '../../agent/session.js'
import { t } from '../../i18n.js'
import { touchSession } from '../../sessionHistory.js'
import type { createInputDelivery } from './input-delivery.js'
import type { ChannelState, ComposerImageRef, ComposerSubmission, PendingMessage } from './types.js'

export interface InputConvergence {
  cancelInFlight: boolean
  interruptSeq: number
  /** Cause of the abort currently converging, written by whoever fires the
   *  cancel and read to decide whether a queued-input drop is still needed
   *  (a 'user' cancel kept the backend queue; an 'interrupt' drops it). */
  cancelCause?: 'user' | 'interrupt'
  /** True while an interrupt cancel's receipt has not settled yet: rows
   *  docked in that window sit outside the receipt's queue snapshot. */
  interruptReceiptPending?: boolean
  /** The docked-row ids parked while the current receipt was in flight.
   *  Its snapshot predates them, so it cannot vouch for their backend
   *  copies; they are un-docked (with the unconfirmed notice) when it
   *  settles. Owned by the pending request; undefined when none is. */
  uncoveredDockIds?: string[]
  /** Docked-row ids whose vouching interrupt receipt has not settled yet.
   *  They still render as docked, but edit / re-send / swap are held: a
   *  late failed/unknown/still_queued answer can only revoke rows still on
   *  the pending list, so anything already delivered, edited out or
   *  swapped under a new id would double with the backend copy that
   *  receipt says may still run. A confirmed receipt graduates its rows;
   *  every other answer revokes them. Owned by the pending request;
   *  undefined when none is. */
  provisionalDockIds?: string[]
}
type InputActions = Pick<ChannelState, 'submit' | 'steer' | 'removePending' | 'cancel' | 'interruptAndDeliver' | 'interruptAndDock' | 'deliverDocked' | 'swapDockedForDraft' | 'holdInputs'>

export function createInputActions(
  getState: () => Pick<ChannelState, 'agentId' | 'agentBindingGeneration' | 'pending' | 'cancelPending' | 'emit' | 'notify' | 'backendCapabilities' | 'status'>,
  getSession: () => AgentSession,
  owner: { assertActive(): void },
  input: InputConvergence,
  composer: { includeLegacyImageRefs(text: string, images: readonly ComposerImageRef[]): readonly ComposerImageRef[] },
  delivery: Pick<ReturnType<typeof createInputDelivery>, 'dispatchUserText' | 'deliverGeneratedText' | 'submittingRelayId'>,
  runLocalCommand: (command: string, includeInContext: boolean) => Promise<void>,
  /** Move the used session to the front of the `/resume` MRU (DSH session
   *  history); a backend whose sessions that list cannot open passes a no-op. */
  touch: (sessionId: string) => void = touchSession,
  onCancelPending?: (session: AgentSession) => void,
  /** Channel-side FIFO follow-up queue for `inputConcurrency === 'serial'` sessions. */
  serialQueue?: {
    readonly size: number
    remove(id: string): { readonly id: string } | undefined
    takeAll(only?: ReadonlySet<string>): readonly { readonly id: string }[]
  },
  retireSerialAttachment?: (id: string) => void,
): InputActions {
  const { dispatchUserText, deliverGeneratedText } = delivery
  const redeliver = (entry: Pick<PendingMessage, 'text' | 'images' | 'contexts' | 'generated' | 'relayGeneration'>): void => {
    if (entry.generated) void deliverGeneratedText(entry.text, 'followup', entry.relayGeneration === undefined ? undefined : 'retry')
    else dispatchUserText(entry.text, 'followup', entry.images, undefined, entry.contexts)
  }
  // Both Enter and Ctrl+Enter drain the dock. Ordinary drafts can travel
  // across sessions, but the child address in an old relay cannot.
  const takeDocked = (state: ReturnType<typeof getState>, warnPending: boolean): PendingMessage[] => {
    const ready: PendingMessage[] = []
    let waiting = 0
    const kept = state.pending.filter(item => {
      if (!item.docked) return true
      if (item.relayGeneration !== undefined && item.relayGeneration !== state.agentBindingGeneration) return true
      if (item.id === delivery.submittingRelayId) {
        if (warnPending) state.notify(t('input-relay-confirming'), { color: 'warning', timeoutMs: 4000 })
        return true
      }
      if (input.provisionalDockIds?.includes(item.id)) {
        waiting += 1
        return true
      }
      ready.push(item)
      return false
    })
    if (ready.length > 0) {
      state.pending = kept
      state.emit()
    }
    if (warnPending && waiting > 0) state.notify(t('input-dock-confirming', { n: waiting }), { color: 'warning', timeoutMs: 4000 })
    return ready
  }
  const actions = {
    submit(text, images = []) {
      owner.assertActive()
      const state = getState()
      const trimmed = text.trim()
      if (!trimmed) return
      const submittedImages = composer.includeLegacyImageRefs(trimmed, images)
      // Non-UI callers do not pass through PromptInput's admission guard.
      // Shell routes have no image grammar: reject loudly before spawning
      // anything rather than silently ignoring the supplied capabilities.
      if (submittedImages.length > 0 && trimmed.startsWith('!')) {
        state.notify(t('shell-images-unsupported'), { color: 'warning', timeoutMs: 4000 })
        return
      }
      // Local shell mode: `!cmd` runs locally and only shows the output;
      // `!!cmd` additionally sends the output to the model as a user
      // message wrapped in `<bash-stdout>`.
      if (trimmed.startsWith('!!')) {
        void runLocalCommand(trimmed.slice(2).trim(), true)
        return
      }
      if (trimmed.startsWith('!')) {
        void runLocalCommand(trimmed.slice(1).trim(), false)
        return
      }
      // The current session is being used — move it to the MRU front
      // (/resume sorts by last-used).
      touch(state.agentId)
      dispatchUserText(trimmed, 'followup', submittedImages)
    },

    /** Steer a message into the RUNNING turn (Codex/pi semantics): it is
     *  injected at the next step boundary of the current turn and the agent
     *  continues without stopping — faster than followup, never an abort. */
    steer(text, images = []) {
      owner.assertActive()
      const state = getState()
      const trimmed = text.trim()
      if (!trimmed) return
      touch(state.agentId)
      // Same tui/input decision pass as submit; the delivery re-validates
      // the live agent after the await. Official dsh-agent rc.6: steer() is
      // synchronous void — the message enters the next-step inbox; a
      // rejected step leaves it parked for the next wake, and the inbox
      // events retire the preview (claimed → turn boundary, discarded →
      // cancel).
      dispatchUserText(trimmed, 'steer', images)
    },

    /** Pull a pending message back out of the inbox (Alt+Up): it returns to
     *  the input for editing instead of being delivered. */
    removePending(id: string): boolean {
      owner.assertActive()
      const state = getState()
      const session = getSession()
      const index = state.pending.findIndex(item => item.id === id)
      if (index === -1 || id === delivery.submittingRelayId) return false
      // A docked preview is a channel-side asset: the backend dropped its
      // queued copy with the aborted turn, so pulling it back is purely
      // local and works on every backend, including backends without
      // pending-message withdrawal; the gate below only governs live queue items.
      if (state.pending[index]!.docked === true) {
        // A dock the pending receipt has not vouched for is view-only:
        // its backend copy may still run, so editing the row out now would
        // strand a copy the late revocation can no longer reach. The caller
        // keeps the row queued and says it cannot be retracted.
        if (input.provisionalDockIds?.includes(id) === true) return false
        state.pending = state.pending.filter(item => item.id !== id)
        state.emit()
        return true
      }
      // Serial follow-up queue entries live on the channel side until the
      // session goes idle, so they can always be retracted synchronously.
      if (serialQueue?.remove(id) !== undefined) {
        retireSerialAttachment?.(id)
        state.pending = state.pending.filter(item => item.id !== id)
        state.emit()
        return true
      }
      const retraction = session.capabilities.pendingRetraction
      if (retraction === undefined) return false
      const removed = retraction.remove(id)
      if (!removed) return false
      state.pending = state.pending.filter(item => item.id !== id)
      state.emit()
      return true
    },

    cancel() {
      owner.assertActive()
      const state = getState()
      const session = getSession()
      // On a serial-concurrency session, aborting withdraws channel-queued
      // follow-ups into the dock so a subsequent `idle` never auto-sends them
      // while preserving the user's text for editing or manual resend.
      if (serialQueue !== undefined && serialQueue.size > 0) {
        const withdrawn = serialQueue.takeAll()
        if (withdrawn.length > 0) {
          const withdrawnIds = new Set(withdrawn.map(entry => entry.id))
          for (const id of withdrawnIds) retireSerialAttachment?.(id)
          state.pending = state.pending.map(item =>
            withdrawnIds.has(item.id) ? { ...item, docked: true } : item,
          )
          if (input.cancelInFlight) state.emit()
        }
      }
      // Keep the staged queue: an interrupt aborts the running turn but the
      // queued/steered messages are delivered as the next turn (web parity).
      // Cancellation converges asynchronously; ignore a repeated Esc/Ctrl+C
      // until the aborted turn has produced its terminal event. `cancelPending`
      // mirrors that window for the UI, where a repeated press force-exits.
      if (input.cancelInFlight) return
      input.cancelInFlight = true
      input.cancelCause = 'user'
      state.cancelPending = true
      // Publish the window: the UI needs to show that the interrupt was
      // received (and its watchdog needs the state change) even when the
      // abort never converges and no backend event follows.
      state.emit()
      void session.cancel('user')
      onCancelPending?.(session)
    },

    /** Esc with queued input while a turn runs (Claude Code parity: "Press
     *  up to select a queued message to edit, or Enter to send them now"):
     *  the abort drops the backend's queued copies and the channel parks its
     *  previews as a dock, which nothing re-delivers until the user sends it
     *  (⏎ / deliverDocked) or retracts items (Alt+↑ / the ↑ editor).
     *  Docking assumes the backend dropped its copies, so only a confirmed
     *  cancel receipt keeps the dock (minus the ids it says it kept); an
     *  unknown or failed receipt, and rows docked after the request fired,
     *  un-dock with a notice so the still-live backend copy is not sent
     *  twice. Returns the count docked; 0 means nothing new was parked
     *  (already-docked rows stay put; the caller may still plain-cancel). */
    interruptAndDock(only?: ReadonlySet<string>): number {
      owner.assertActive()
      const state = getState()
      const session = getSession()
      const abortTurn = !input.cancelInFlight
      const retraction = session.capabilities.pendingRetraction
      const targeted = retraction?.interrupt !== undefined
      // An interrupt can snapshot the backend queue before a reconnecting
      // submit registers the relay. Only a later drop can park that copy.
      const shouldDock = (item: PendingMessage): boolean => item.docked !== true
        && item.id !== delivery.submittingRelayId && (only === undefined || only.has(item.id))
      const dockable = state.pending.filter(shouldDock)
      const dockedNow = dockable.map(item => item.id)
      if (dockable.length > 0) {
        // Mark before the cancel fires: the discard events the backend's
        // queue drop produces must not delete the previews (binding-feed
        // keeps `docked` rows alive on discard; the dock owns them now).
        state.pending = state.pending.map(item => shouldDock(item) ? { ...item, docked: true } : item)
      }
      const serialWithdrawnIds = new Set<string>()
      if (serialQueue !== undefined && dockedNow.length > 0) {
        const withdrawn = serialQueue.takeAll(new Set(dockedNow))
        for (const entry of withdrawn) {
          serialWithdrawnIds.add(entry.id)
          retireSerialAttachment?.(entry.id)
        }
      }
      if (
        session.inputConcurrency === 'serial'
        && serialWithdrawnIds.size > 0
        && serialWithdrawnIds.size === dockedNow.length
      ) {
        // Every docked row came from the channel-side serial queue and never
        // reached the backend: they are immediately confirmed docked while the
        // running turn is aborted cleanly.
        state.cancelPending = true
        state.emit()
        if (abortTurn || input.cancelCause === 'user') {
          input.cancelInFlight = true
          input.cancelCause = 'interrupt'
          void session.cancel('interrupt').catch(() => {
            if (getSession() === session && session.status !== 'disposed') {
              state.notify(t('interrupt-failed'), { color: 'warning', timeoutMs: 6000 })
            }
          })
          onCancelPending?.(session)
        }
        return dockable.length
      }
      state.cancelPending = true
      if (!targeted && input.cancelInFlight && input.cancelCause === 'interrupt' && input.interruptReceiptPending === true) {
        // The in-flight receipt's queue snapshot predates these rows: it
        // cannot vouch for their backend copies. They join its uncovered
        // set and are un-docked when it settles rather than riding a
        // receipt that never saw them.
        input.uncoveredDockIds?.push(...dockedNow)
        // They are provisional dock rows for exactly the same reason (the
        // receipt cannot vouch for them yet): view-only until it settles.
        // Mutate, never replace: settle() clears this exact array.
        if (input.provisionalDockIds === undefined) input.provisionalDockIds = [...dockedNow]
        else input.provisionalDockIds.push(...dockedNow)
        if (dockedNow.length > 0) state.emit()
        return dockable.length
      }
      // A 'user' cancel already converging kept the backend queue
      // (keepInbox); docking over it must still drop that queue or the
      // parked previews would double with the backend's own next-turn run.
      // An 'interrupt' abort whose receipt already settled is no longer
      // dropping anything: the new rows need their own request.
      input.cancelInFlight = true
      input.cancelCause = 'interrupt'
      input.interruptReceiptPending = true
      const uncovered: string[] = []
      input.uncoveredDockIds = uncovered
      // Every row this request parks is provisional until its receipt
      // vouches for it: the batch that fired the request (the receipt's
      // own snapshot covers it) and every later joiner above alike.
      // Rows an earlier request still holds stay held: that receipt can be
      // outlived by this request (the aborted turn ended before it came
      // back), and this one's later queue snapshot vouches for them too.
      const enclosing = input.provisionalDockIds
      const provisional: string[] = [...enclosing ?? [], ...dockedNow]
      input.provisionalDockIds = provisional
      // Emitting can itself start another interrupt. Publish the receipt and
      // fence edits before any observer can act on the newly parked rows.
      if (dockedNow.length > 0) state.emit()
      let settled = false
      const settle = (outcome: CancelOutcome, stillQueued: readonly string[]): void => {
        if (settled) return
        settled = true
        // A newer request owns the bookkeeping once it replaced ours.
        if (input.uncoveredDockIds === uncovered) {
          input.uncoveredDockIds = undefined
          input.interruptReceiptPending = false
        }
        // Synchronous targeted withdrawals can nest inside an inbox discard.
        // Each invocation confirms only its own ids; the enclosing receipt
        // still fences its rows until the earlier call returns.
        if (input.provisionalDockIds === provisional) input.provisionalDockIds = targeted ? enclosing : undefined
        // The channel moved to another session: its dock and its queue are
        // not the ones this receipt speaks about.
        if (getSession() !== session) return
        // The session ended meanwhile: its end held every row and their
        // backend copies went with it, so this answer neither un-docks them
        // nor reports a queue that will still run.
        if (session.status === 'disposed') return
        // Every docked row this receipt cannot confirm dropped: the ids the
        // backend says it kept, plus every row docked after the request
        // fired (outside its snapshot). Those copies are still live: their
        // previews go back to the normal claim/discard retirement and the
        // dock never offers a second send on top of them. Only a confirmed
        // answer graduates the provisional rows; any other verdict un-docks
        // them too, so nothing keeps edit/re-send rights a late revocation
        // could no longer reach.
        const revoke = new Set([...stillQueued, ...uncovered])
        if (outcome !== 'confirmed') for (const id of provisional) revoke.add(id)
        // A separate discard can land synchronously during withdrawal. That
        // copy is now known lost to the backend and owned by the orphan dock.
        for (const item of state.pending) if (item.orphaned === true) revoke.delete(item.id)
        // A newer request that carried our rows over holds them no longer
        // than this answer needs.
        const held = input.provisionalDockIds
        if (!targeted && outcome === 'confirmed' && held !== undefined && held !== provisional) {
          for (const id of provisional) {
            const index = held.indexOf(id)
            if (index !== -1 && !revoke.has(id)) held.splice(index, 1)
          }
        }
        if (revoke.size > 0) {
          let undocked = false
          state.pending = state.pending.map(item => {
            if (item.docked !== true || !revoke.has(item.id)) return item
            undocked = true
            return { ...item, docked: undefined }
          })
          if (undocked) state.emit()
        }
        // The unconfirmed legs are loud: a failed or answerless interrupt
        // must not leave a success-shaped dock (or a silently failed Esc).
        const notice = outcome === 'failed' ? t('interrupt-failed')
          : revoke.size === 0 ? undefined
          : t('interrupt-unconfirmed')
        if (notice !== undefined) state.notify(notice, { color: 'warning', timeoutMs: 6000 })
      }
      if (retraction?.interrupt !== undefined) {
        const withdrawn = retraction.interrupt(dockedNow, { abortTurn })
        const unconfirmed = new Set(dockedNow.filter(id => !withdrawn.has(id)))
        // Claims retire their previews synchronously; they need no notice.
        settle('confirmed', state.pending.filter(item => unconfirmed.has(item.id)).map(item => item.id))
      } else {
        void session.cancel('interrupt')
          .then(receipt => { settle(receipt.outcome, receipt.stillQueued) })
          .catch(() => { settle('failed', dockedNow) })
      }
      onCancelPending?.(session)
      return dockable.length
    },

    /** Send every docked message now (⏎ on an empty draft, or the clickable
     *  dock hint): FIFO through the same dispatch chain a typed submit uses,
     *  exactly once; the docked rows leave first and their deliveries
     *  enqueue fresh pending previews. Rows still awaiting their interrupt
     *  receipt are held (their backend copies may yet run) and stay parked,
     *  with a notice, until the receipt confirms. Returns the count sent. */
    deliverDocked(): number {
      owner.assertActive()
      const state = getState()
      if (state.status === 'disposed') {
        if (state.pending.some(item => item.docked)) state.notify(t('input-dock-session-disposed'), { color: 'warning', timeoutMs: 6000 })
        return 0
      }
      const ready = takeDocked(state, true)
      for (const entry of ready) {
        touch(state.agentId)
        redeliver(entry)
      }
      return ready.length
    },

    /**
     * Lossless swap: retract the docked row `id` and park the live draft
     * (text + staged images) at the pending tail as a new docked row, in one
     * queue write; nothing sends. The draft's id is prefixed and purely
     * local: the backend never saw this text, so no inbox event can match
     * it, and the row stays out of the in-flight interrupt receipt's
     * uncovered set (that fence is for rows the backend may still hold).
     * False when `id` is no longer docked (the receipt un-docked it, a claim
     * retired it, another editor took it) or while an unsettled interrupt
     * receipt holds it: the caller keeps its draft and says so.
     */
    swapDockedForDraft(id: string, draft: { text: string; images?: readonly ComposerImageRef[] }): boolean {
      owner.assertActive()
      const state = getState()
      const index = state.pending.findIndex(item => item.id === id)
      if (index === -1 || state.pending[index]!.docked !== true || id === delivery.submittingRelayId) return false
      // The clicked row's backend copy may still run while its receipt
      // is in flight; swapping its text into the composer now would hand
      // the user a second copy the late revocation cannot reach.
      if (input.provisionalDockIds?.includes(id) === true) return false
      // The draft takes the swapped row's place: held for the next session
      // when that row was (its own session ended), so `/new` keeps it too.
      const orphaned = state.pending[index]!.orphaned === true
      // A docked retract is purely local on every backend (see removePending).
      // The swap row carries the DRAFT's text, so it must not inherit the
      // retracted row's contexts: the caller re-stages those into the composer
      // (PromptInput's restageContexts), and keeping a copy here would send the
      // same panel body with this draft's later dock delivery.
      state.pending = [
        ...state.pending.filter(item => item.id !== id),
        {
          id: `dock-swap-${randomUUID()}`,
          text: draft.text,
          images: [...(draft.images ?? [])],
          placement: 'followup',
          docked: true,
          ...(orphaned ? { orphaned: true } : {}),
        },
      ]
      state.emit()
      return true
    },

    holdInputs(inputs: readonly (string | ComposerSubmission)[]): number {
      owner.assertActive()
      const state = getState()
      // Local ids like the swap's: no backend copy exists, so no inbox event
      // can match these rows and no interrupt receipt covers them.
      const held = inputs
        .map(input => typeof input === 'string' ? { text: input } : input)
        .filter(input => input.text.trim() !== '')
        .map((input): PendingMessage => ({
          id: `dock-held-${randomUUID()}`,
          text: input.text,
          images: [...(input.images ?? [])],
          ...(input.contexts === undefined || input.contexts.length === 0 ? {} : { contexts: [...input.contexts] }),
          placement: 'followup',
          docked: true,
          orphaned: true,
        }))
      if (held.length === 0) return 0
      state.pending = [...state.pending, ...held]
      // The rows are on the pending list now: a listener throwing out of the
      // emit (or a disposed owner in notify) must not read as "nothing was
      // held", or the caller releases the claim and another pass holds the
      // same inputs a second time.
      try {
        state.emit()
        state.notify(t('input-orphans-held', { count: held.length }), { color: 'warning', timeoutMs: 8000 })
      } catch {
      }
      return held.length
    },

    interruptAndDeliver(inputs: readonly (string | ComposerSubmission)[]): number {
      owner.assertActive()
      const state = getState()
      const session = getSession()
      // Capture the origin before cancellation withdraws the pending rows.
      const pending = new Map(state.pending.map(item => [item.id, item]))
      // Until the backend registers a relay, a cancel cannot cover it.
      if (delivery.submittingRelayId !== undefined && pending.has(delivery.submittingRelayId)) {
        state.notify(t('input-relay-confirming'), { color: 'warning', timeoutMs: 4000 })
        return 0
      }
      const queued = inputs
        .map(input => typeof input === 'string'
          ? { text: input.trim(), images: [] as readonly ComposerImageRef[], contexts: undefined, pendingId: undefined }
          : {
              text: input.text.trim(), images: [...(input.images ?? [])], contexts: input.contexts, pendingId: input.pendingId,
              generated: input.pendingId === undefined ? undefined : pending.get(input.pendingId)?.generated,
              relayGeneration: input.pendingId === undefined ? undefined : pending.get(input.pendingId)?.relayGeneration,
            })
        .filter(input => input.text !== '' && (input.relayGeneration === undefined || input.relayGeneration === state.agentBindingGeneration))
      if (queued.length === 0) return 0
      // An `interrupt` cancel drops the parked copies (their discard events
      // retire the preview), then each message is re-queued as a fresh
      // followup. dsh-agent's cancel-convergence wake latch accepts this
      // wake immediately after cancel and starts it once the aborted turn
      // retires; waiting for whenIdle is unsafe because it also follows
      // replacement work and may never settle. If cancellation is already
      // in flight, keep the existing abort and still replace the pending
      // interrupt delivery; fake/embedded agents may not emit turn/end.
      // (Exception: an in-flight 'user' cancel kept the backend queue, so
      // drop it now or the re-queue below would double with its own run.)
      // The cancellation observer captures this sequence. Publish the new
      // owner before docking, observation, or any synchronous inbox callback.
      const token = ++input.interruptSeq
      const scoped = session.capabilities.pendingRetraction?.interrupt !== undefined
      // A parent may keep its queue even after an interrupt (e.g. a CLI
      // without cancel-queued support). Abort just the turn and keep the
      // accepted FIFO in place instead of submitting its relays twice.
      const keepQueue = !scoped && session.inputConcurrency !== 'serial'
        && state.pending.some(item => !item.docked && item.relayGeneration !== undefined)
      const needsCancel = !input.cancelInFlight || input.cancelCause === 'user'
      if (serialQueue !== undefined && serialQueue.size > 0) {
        // On the initial interrupt (or upgrading a 'user' cancel), withdraw
        // prior serial-queued items so they re-enter cleanly in FIFO order.
        // On a repeated Ctrl+Enter during an in-flight 'interrupt' convergence,
        // keep earlier re-delivered items intact and only withdraw explicitly
        // named `pendingId` replacements so no queued input is silently lost.
        const selectedIds = new Set(queued.flatMap(entry => entry.pendingId === undefined ? [] : [entry.pendingId]))
        const removed = needsCancel
          ? serialQueue.takeAll()
          : selectedIds.size > 0 ? serialQueue.takeAll(selectedIds) : []
        if (removed.length > 0) {
          const removedIds = new Set(removed.map(entry => entry.id))
          for (const id of removedIds) retireSerialAttachment?.(id)
          state.pending = state.pending.filter(item => !removedIds.has(item.id))
          state.emit()
        }
      }
      if (keepQueue) {
        actions.cancel()
      } else if (scoped) {
        // Use the same confirmed dock as Esc. It holds the withdrawn rows
        // even if another Ctrl+Enter supersedes this draft before deliver().
        const selected = new Set(queued.flatMap(entry => entry.pendingId === undefined ? [] : [entry.pendingId]))
        actions.interruptAndDock(selected)
      } else {
        if (needsCancel) {
          input.cancelInFlight = true
          input.cancelCause = 'interrupt'
          void session.cancel('interrupt')
        }
        state.cancelPending = true
        onCancelPending?.(session)
      }
      const deliver = (): void => {
        // A second interrupt while the abort is still settling must not
        // double-deliver: only the latest request's re-queue runs.
        if (input.interruptSeq !== token) return
        // The dock's rows ride this batch too: take them off the pending
        // list first (their re-deliveries enqueue fresh previews), ahead
        // of the given inputs, since docked rows are the oldest texts (FIFO).
        // Rows still awaiting their receipt stay parked for the verdict:
        // their backend copies may still run.
        const docked = takeDocked(state, false)
        // On a targeted backend the confirmed dock already owns the
        // withdrawn inputs. A racing claim removed its row and cannot be
        // re-sent from the composer's older snapshot.
        const send = scoped || keepQueue ? queued.filter(entry => entry.pendingId === undefined) : queued
        for (const entry of [...docked, ...send]) {
          touch(state.agentId)
          // Same tui/input decision pass as a typed submit: Ctrl+Enter must
          // not bypass a plugin's cancel/transform policy, and re-queued
          // texts keep submission order through the one FIFO chain. A docked
          // row carries the "send to Chat" contexts its original submission
          // did, and their chips are gone: forward them or the model loses
          // that context.
          redeliver(entry)
        }
      }
      // Let cancel finish its synchronous inbox bookkeeping before waking.
      // A microtask also coalesces two same-tick interrupts: only the latest
      // token survives, so the user's text is never sent twice.
      queueMicrotask(deliver)
      return queued.length
    },
  } satisfies InputActions
  return actions
}
