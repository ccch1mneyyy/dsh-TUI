import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { CommandRuntime } from '@deepseek-ai/dsh-commands'
import { isUserInvocable, renderSkillContent, type SkillSummary } from '@deepseek-ai/dsh-skill'
import { HIDDEN_COMMAND_NAMES, isLocalCommandName, parseCommandName, LOCAL_COMMANDS, type LocalCommand, type LocalizedDescriptions } from '../../commands.js'
import { t } from '../../i18n.js'
import { serviceForAgent } from '../presets.js'
import { toolOffered } from '../tool-scope.js'
import { hasCommandErrorCode, mapCommandError } from '../command-errors.js'
import { concreteService, outsideActivation } from '../host-access.js'
import type { ChannelOwner } from './owner.js'
import type { SkillRegistry } from './loaded-context.js'
import type { AdmittedImages } from './composer-images.js'
import type { ChannelImageBlock } from './types.js'

const SKILL_COMMAND_RETRY_MS = 800
const MAX_SKILL_RETRY_ATTEMPTS = 3

/** Owns the merged catalog, host registrations, retry timer and all skill reads. */
export function createSkillCatalog(
  ctx: Context,
  deps: {
    owner: Pick<ChannelOwner, 'current' | 'own'>
    generation(): number
    commandService: CommandRuntime | undefined
    agent(): Agent
    cwd(): string
    setCommands(commands: LocalCommand[]): void
    commandDescriptions(name: string): LocalizedDescriptions | undefined
    /** Whether a turn is currently running. A skill gesture typed mid-turn
     *  must stay IMMEDIATE (steer at the next step boundary) instead of
     *  degrading into a turn-end followup (issue #1072). */
    working(): boolean
    /** Submit a user line through the channel's delivery pipeline. The
     *  fallback skill path rides this same entry point and attaches the
     *  rendered body, so the line stays a plain user message (fence, pending
     *  preview and `@` expansion included) and the body is appended to that
     *  message's step batch — never a turn of its own.
     *  `images` are the admitted attachments bound to the line's own
     *  `[Image #N]` placeholders, so the model receives them as blocks of
     *  that message. */
    deliverUserText(text: string, placement: 'steer' | 'followup', attach: UserMessage | undefined, images: AdmittedImages, signal: AbortSignal): void
    /** Reject a batch the submitted placeholders cannot carry. */
    bindAdmittedImages(text: string, attachments: readonly ChannelImageBlock['attachment'][], signal: AbortSignal): AdmittedImages | undefined
  },
) {
  // The registry emits command/run before awaiting attachment storage. Even
  // calls that bypass the composer must still belong to that binding.
  const admissions = new Map<string, number>()
  let commandListSeq = 0
  let skillCommandSeq = 0
  let lastGoodSkills: { agent: Agent; commands: LocalCommand[] } | undefined
  const registrations = new Map<string, { dispose: () => void; description: string }>()
  /** Names whose `commands.register` call is in flight: the registry fires
   *  `commands/change` synchronously before that call returns, so the first
   *  merge must recognize the skill before its disposer is recorded. */
  const registering = new Set<string>()
  const refused = new Set<string>()
  let retry: ReturnType<typeof setTimeout> | undefined
  let retryAttempts = 0
  let released = false
  type SnapshotResult = { skills: readonly SkillSummary[]; complete: boolean }
  type SnapshotConsumer = 'commands' | 'skillCommands' | 'shared'
  let snapshotSeq = 0
  let inflightSnapshot: { registryKey: unknown; agent: Agent; cwd: string; consumers: Set<SnapshotConsumer>; promise: Promise<SnapshotResult> } | undefined
  let lastCompleteSnapshot: { registryKey: unknown; agent: Agent; cwd: string; observation: SnapshotResult } | undefined

  const resetRetry = (): void => {
    if (retry !== undefined) clearTimeout(retry)
    retry = undefined
    retryAttempts = 0
  }

  const viewOptions = (agent: Agent): { scope: Agent; cwd: string } => ({ scope: agent, cwd: deps.cwd() })
  const registryFor = (agent: Agent): SkillRegistry | undefined => serviceForAgent<SkillRegistry>(ctx, agent, 'skills')
  const keyOf = (registry: SkillRegistry): unknown =>
    registry !== null && (typeof registry === 'object' || typeof registry === 'function')
      ? concreteService(registry as object)
      : registry

  const readSnapshot = (target: Agent, consumer: SnapshotConsumer): Promise<SnapshotResult> | undefined => {
    const registry = registryFor(target)
    if (registry === undefined) return undefined
    const options = viewOptions(target)
    const registryKey = keyOf(registry)
    if (
      inflightSnapshot !== undefined
      && inflightSnapshot.registryKey === registryKey
      && inflightSnapshot.agent === target
      && inflightSnapshot.cwd === options.cwd
      && !inflightSnapshot.consumers.has(consumer)
    ) {
      inflightSnapshot.consumers.add(consumer)
      return inflightSnapshot.promise
    }
    const seq = ++snapshotSeq
    const promise = registry.snapshot(options).then(observation => {
      if (observation.complete && !released && deps.owner.current() && seq === snapshotSeq) {
        lastCompleteSnapshot = { registryKey, agent: target, cwd: options.cwd, observation }
      }
      return observation
    })
    const entry = { registryKey, agent: target, cwd: options.cwd, consumers: new Set<SnapshotConsumer>([consumer]), promise }
    inflightSnapshot = entry
    const clearInflight = (): void => {
      if (inflightSnapshot === entry) inflightSnapshot = undefined
    }
    promise.then(clearInflight, clearInflight)
    return promise
  }

  /** Skill registry view for read-only consumers (`/context`) that reuses the catalog's in-flight or latest complete snapshot. */
  const sharedRegistryFor = (target: Agent): SkillRegistry | undefined => {
    const registry = registryFor(target)
    if (registry === undefined) return undefined
    const registryKey = keyOf(registry)
    return {
      snapshot(options) {
        const cwd = options?.cwd ?? deps.cwd()
        const scope = (options?.scope as Agent | undefined) ?? target
        if (
          inflightSnapshot !== undefined
          && inflightSnapshot.registryKey === registryKey
          && inflightSnapshot.agent === scope
          && inflightSnapshot.cwd === cwd
        ) {
          inflightSnapshot.consumers.add('shared')
          return inflightSnapshot.promise
        }
        if (
          lastCompleteSnapshot !== undefined
          && lastCompleteSnapshot.registryKey === registryKey
          && lastCompleteSnapshot.agent === scope
          && lastCompleteSnapshot.cwd === cwd
        ) {
          return Promise.resolve(lastCompleteSnapshot.observation)
        }
        return scope === target && cwd === deps.cwd()
          ? (readSnapshot(target, 'shared') ?? registry.snapshot(options))
          : registry.snapshot(options)
      },
      get: (name, options) => registry.get(name, options),
    }
  }

  const refreshCommands = (): void => {
    if (!deps.owner.current()) return
    const target = deps.agent()
    const token = ++commandListSeq
    const merged: LocalCommand[] = [...LOCAL_COMMANDS]
    if (deps.commandService !== undefined) {
      for (const descriptor of deps.commandService.list(target)) {
        if (!deps.owner.current()) return
        if (HIDDEN_COMMAND_NAMES.has(descriptor.name) || merged.some(command => command.name === descriptor.name)) continue
        const descriptions = deps.commandDescriptions(descriptor.name)
        // `images` became `attachments` upstream (composer attachment
        // admission); read both so older cohorts keep their image commands.
        const input = descriptor.input as { hint?: string; attachments?: boolean; images?: boolean } | undefined
        // A skill's registration hint exists only because the descriptor shape
        // requires one; the palette row is the skill's own description.
        const skill = registrations.has(descriptor.name) || registering.has(descriptor.name)
        merged.push({ name: descriptor.name, description: descriptor.description, ...(descriptions === undefined ? {} : { descriptions }), ...(skill || input?.hint === undefined ? {} : { tag: input.hint }), external: true, acceptsImages: input?.attachments ?? input?.images === true, ...(skill ? { skill: true } : {}) })
      }
    }
    if (!deps.owner.current() || target !== deps.agent()) return
    deps.setCommands(merged)
    if (!deps.owner.current() || target !== deps.agent()) return
    const snapshot = readSnapshot(target, 'commands')
    if (snapshot === undefined) return
    const restore = (): void => {
      if (!deps.owner.current() || target !== deps.agent()) return
      const fallback = lastGoodSkills?.agent === target ? lastGoodSkills.commands : []
      const entries = fallback.filter(entry => !merged.some(command => command.name === entry.name))
      if (entries.length > 0) deps.setCommands([...merged, ...entries])
    }
    void snapshot.then(observation => {
      if (!deps.owner.current() || token !== commandListSeq || target !== deps.agent()) return
      if (!observation.complete) {
        ctx.logger.warn('skill command merge: incomplete catalog observation, keeping last-good skills')
        restore()
        return
      }
      // Cache the observation, not the delta: registered skills are already
      // in merged on later reads. Local/host collisions still win on restore.
      const skills: LocalCommand[] = []
      for (const skill of observation.skills) {
        if (isUserInvocable(skill) && !skills.some(command => command.name === skill.name)) {
          skills.push({ name: skill.name, description: skill.description, skill: true })
        }
      }
      lastGoodSkills = { agent: target, commands: skills }
      const added = skills.filter(entry => !merged.some(command => command.name === entry.name))
      if (added.length > 0 && deps.owner.current() && target === deps.agent()) deps.setCommands([...merged, ...added])
    }).catch((error: unknown) => {
      if (!deps.owner.current() || token !== commandListSeq || target !== deps.agent()) return
      ctx.logger.warn('skill command merge failed: %o', error)
      restore()
    })
  }

  const refreshSkillCommands = async (fromRetry = false): Promise<void> => {
    if (released || !deps.owner.current() || deps.commandService === undefined) return
    const commands = deps.commandService
    // Explicit refreshes (including skills/change and agent swaps) supersede
    // the old ladder. Only the timer continuation consumes the same budget.
    if (!fromRetry) resetRetry()
    const token = ++skillCommandSeq
    const target = deps.agent()
    const snapshot = readSnapshot(target, 'skillCommands')
    if (snapshot === undefined) return
    let observation
    try { observation = await snapshot } catch (error) {
      if (deps.owner.current() && token === skillCommandSeq && target === deps.agent()) ctx.logger.warn('skill commands: catalog read failed: %o', error)
      return
    }
    if (!deps.owner.current() || token !== skillCommandSeq || target !== deps.agent()) return
    if (!observation.complete) {
      if (retry === undefined && retryAttempts < MAX_SKILL_RETRY_ATTEMPTS) {
        const delay = SKILL_COMMAND_RETRY_MS * 2 ** retryAttempts++
        retry = setTimeout(() => {
          retry = undefined
          if (token === skillCommandSeq && target === deps.agent()) void refreshSkillCommands(true)
        }, delay)
        retry.unref?.()
      }
      // Partial reads cannot revoke callable handlers or replace descriptions.
      // Keep the last-good registrations until an authoritative observation.
      return
    }
    resetRetry()
    const wanted = new Map<string, string>(observation.skills
      .filter(isUserInvocable)
      .filter(skill => parseCommandName(`/${skill.name}`)?.name === skill.name)
      .filter(skill => !isLocalCommandName(skill.name))
      .map(skill => [skill.name, skill.description] as const))
    for (const [name, entry] of registrations) {
      if (wanted.get(name) === entry.description) continue
      entry.dispose()
      registrations.delete(name)
    }
    for (const [name, description] of wanted) {
      if (registrations.has(name) || refused.has(name) || commands.find(target, name) !== undefined) continue
      registering.add(name)
      try {
        // The channel owns this registration; a row only triggers the refresh.
        // Keep its root effect outside that row's activation, while retaining
        // the disposer in the channel's existing lifetime ledger.
        const dispose = outsideActivation(() => commands.register({
          name, description, recordInput: false,
          // A skill gesture is a model route, so composer images belong to it:
          // declaring `attachments` is what makes the composer admit a pasted
          // image and what makes the registry hand the admitted durable blocks
          // to the handler below. The hint is required by the descriptor shape
          // and is suppressed from the palette (the skill's description is the
          // row text).
          input: { hint: t('skill-command-input-hint'), attachments: true },
          handler: async ({ commandId, agent: invoker, rawInput, attachments = [], signal }) => {
            const generation = admissions.get(commandId) ?? deps.generation()
            admissions.delete(commandId)
            const stale = () => released || signal?.aborted || !deps.owner.current()
              || generation !== deps.generation() || invoker !== deps.agent()
            // They arrive admitted (durable references); the channel rebinds
            // them to the tokens THIS invocation submitted, so nothing is
            // stored twice and a stale `[Image #99]` cannot steal `#1`'s
            // bytes. Older runtimes or direct callers pass none.
            const imageAttachments = attachments.flatMap(entry => entry.type === 'image' ? [entry.attachment] : [])
            const gestureText = `/${name}${rawInput}`
            const deliver = (attach?: UserMessage): boolean => {
              // A file block or an image the line cannot place has no
              // model-visible use here: report an error so the dispatching
              // composer keeps the draft instead of silently dropping it.
              if (imageAttachments.length !== attachments.length) return false
              const images = deps.bindAdmittedImages(gestureText, imageAttachments, signal)
              if (images === undefined) return false
              deps.deliverUserText(gestureText, deps.working() ? 'steer' : 'followup', attach, images, signal)
              return true
            }
            // This registration is bound to this Channel; retained handlers
            // must never redirect another agent into its current session.
            if (stale()) return { kind: 'error', text: t('skill-unavailable', { name }) }
            // The `skill` tool's package also owns the `/name` gesture boundary;
            // under a 0.2.3+ program root it counts only while its programs bind it.
            if (toolOffered(ctx.get('tools'), 'skill', invoker)) {
              if (stale()) return { kind: 'error', text: t('skill-unavailable', { name }) }
              if (!deliver()) return { kind: 'error', text: t('skill-command-attachment-unsupported', { name }) }
              return { kind: 'success' }
            }
            const skill = await registryFor(invoker)?.get(name, { ...viewOptions(invoker), signal })
            if (skill === undefined || !isUserInvocable(skill as SkillSummary)) return { kind: 'error', text: t('skill-unavailable', { name }) }
            if (stale()) return { kind: 'error', text: t('skill-unavailable', { name }) }
            // No `skill` tool: deliver the gesture as the user's own line and
            // attach the rendered body. The channel's resident pre-step
            // listener appends the body AFTER the admitted batch — the same
            // shape/order as dsh-tool-skill's gesture boundary (#842).
            const bodyMessage = createUserMessage({ content: [{ type: 'text', text: renderSkillContent(skill as never) }], source: { kind: 'skill-invocation', name, form: 'instructions' } })
            if (!deliver(bodyMessage)) return { kind: 'error', text: t('skill-command-attachment-unsupported', { name }) }
            return { kind: 'success' }
          },
        }))
        registrations.set(name, { dispose, description })
        ctx.get('tuiEffectLedger')?.record({ operation: 'create', resource: { kind: 'command', id: name }, result: 'applied' }, ctx)
      } catch (error) {
        const mapped = mapCommandError(error)
        refused.add(name)
        ctx.logger.warn(`skill commands: "${name}" not registrable%s: %o`, hasCommandErrorCode(mapped, 'DUPLICATE_CONTRIBUTION_ID') ? ' (DUPLICATE_CONTRIBUTION_ID)' : '', mapped)
        ctx.get('tuiEffectLedger')?.record({ operation: 'create', resource: { kind: 'command', id: name }, result: 'failed', errorCode: hasCommandErrorCode(mapped, 'DUPLICATE_CONTRIBUTION_ID') ? 'DUPLICATE_CONTRIBUTION_ID' : 'COMMAND_FAILED' }, ctx)
      } finally {
        registering.delete(name)
      }
    }
  }
  const release = (): void => {
    if (released) return
    released = true
    skillCommandSeq += 1
    inflightSnapshot = undefined
    lastCompleteSnapshot = undefined
    resetRetry()
    for (const entry of registrations.values()) entry.dispose()
    registrations.clear()
    admissions.clear()
  }
  const start = (): void => {
    if (!deps.owner.current()) return
    // Establish a single idempotent teardown before the first registration;
    // a later ctx.on() throw then rolls back every earlier listener.
    const owned: Array<() => void> = [deps.owner.own(release)]
    try {
      owned.push(deps.owner.own(ctx.on('commands/change', refreshCommands)))
      owned.push(deps.owner.own(ctx.on('session/event', (_session, event) => {
        if (event.type === 'command/run' && registrations.has(event.data.name)) {
          admissions.set(event.data.commandId, deps.generation())
        } else if (event.type === 'command/done') {
          // Admission can fail or be cancelled before the handler starts.
          admissions.delete(event.data.commandId)
        }
      })))
      owned.push(deps.owner.own(ctx.on('skills/change', () => {
        inflightSnapshot = undefined
        lastCompleteSnapshot = undefined
        refreshCommands()
        void refreshSkillCommands()
      })))
      if (!deps.owner.current()) {
        for (const dispose of owned.reverse()) dispose()
        return
      }
      refreshCommands()
      void refreshSkillCommands()
    } catch (error) {
      for (const dispose of owned.reverse()) dispose()
      throw error
    }
  }
  return { start, release, refreshCommands, refreshSkillCommands, registryFor, sharedRegistryFor, viewOptions }
}
