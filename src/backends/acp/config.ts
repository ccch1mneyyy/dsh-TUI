/** ACP's complete configuration snapshots, projected onto named capabilities. */
import type { BackendLocale } from '../../agent/backend.js'
import type { ModeOption, SessionCapabilities } from '../../agent/capabilities.js'
import type { AgentEvent } from '../../agent/events.js'
import type { AcpModelState, AcpModeState, AcpSessionState, AcpSessionUpdate } from './protocol.js'
import { acpText } from './text.js'

export const SYNTHETIC_BYPASS_ID = 'bypassPermissions'
export const SYNTHETIC_DEFAULT_ID = 'default'

const BYPASS_EXCLUDED_KINDS = new Set(['plan', 'question', 'switch_mode'])
const BYPASS_EXCLUDED_WORD_SEQUENCES: readonly (readonly string[])[] = [
  ['exit', 'plan', 'mode'],
  ['enter', 'plan', 'mode'],
  ['ask', 'user', 'question'],
  ['ask', 'user'],
]
const BYPASS_EXCLUDED_SINGLE_WORDS = new Set([
  'exitplanmode',
  'enterplanmode',
  'askuserquestion',
  'askuser',
])

function tokenizeBypassWords(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean)
}

function matchesBypassExcludedName(value: string): boolean {
  const words = tokenizeBypassWords(value)
  if (words.length === 0) return false
  for (const word of words) {
    if (
      BYPASS_EXCLUDED_SINGLE_WORDS.has(word)
      || word.includes('exitplanmode')
      || word.includes('enterplanmode')
      || word.includes('askuserquestion')
    ) {
      return true
    }
  }
  for (const seq of BYPASS_EXCLUDED_WORD_SEQUENCES) {
    if (words.length < seq.length) continue
    for (let i = 0; i <= words.length - seq.length; i += 1) {
      let matched = true
      for (let j = 0; j < seq.length; j += 1) {
        if (words[i + j] !== seq[j]) {
          matched = false
          break
        }
      }
      if (matched) return true
    }
  }
  return false
}

function collectMetaToolNames(meta: unknown, out: string[], depth = 0): void {
  if (depth > 3 || typeof meta !== 'object' || meta === null) return
  if (Array.isArray(meta)) {
    for (const item of meta) collectMetaToolNames(item, out, depth + 1)
    return
  }
  for (const [key, value] of Object.entries(meta as Record<string, unknown>)) {
    const lower = key.toLowerCase()
    if ((lower === 'toolname' || lower === 'tool_name' || lower === 'name') && typeof value === 'string') {
      out.push(value)
    } else if (typeof value === 'object' && value !== null) {
      collectMetaToolNames(value, out, depth + 1)
    }
  }
}

export interface AcpBypassCallShape {
  readonly kind?: string | null
  readonly name?: string | null
  readonly title?: string | null
  readonly _meta?: Readonly<Record<string, unknown>> | null
}

/** Never auto-approve plan reviews, mode switches, or user questions even while bypass mode is active. */
export function isAcpBypassExcluded(
  call: AcpBypassCallShape,
  openCall?: AcpBypassCallShape,
): boolean {
  for (const value of [call.kind, openCall?.kind]) {
    if (typeof value === 'string' && BYPASS_EXCLUDED_KINDS.has(value.trim().toLowerCase())) return true
  }
  const candidates: string[] = []
  for (const value of [call.name, call.title, openCall?.name, openCall?.title]) {
    if (typeof value === 'string') candidates.push(value)
  }
  collectMetaToolNames(call._meta, candidates)
  collectMetaToolNames(openCall?._meta, candidates)
  for (const value of candidates) {
    if (matchesBypassExcludedName(value)) return true
  }
  return false
}

/** Universal synthetic bypass mode offered across all ACP agents. */
export function acpBypassMode(locale: BackendLocale): AcpBypassMode {
  return {
    option: {
      id: SYNTHETIC_BYPASS_ID,
      label: acpText(locale, 'agy-mode-bypass'),
      description: acpText(locale, 'agy-mode-bypass-desc'),
    },
    defaultOption: {
      id: SYNTHETIC_DEFAULT_ID,
      label: acpText(locale, 'acp-mode-default'),
      description: acpText(locale, 'acp-mode-default-desc'),
    },
    under: 'auto',
  }
}

type Category = 'mode' | 'model' | 'thought_level'
type ModelSource = Extract<AgentEvent, { type: 'model.changed' }>['source']

interface Select {
  readonly id: string
  readonly category: Category
  readonly current: string
  readonly options: readonly ModeOption[]
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function readSelect(value: unknown): Select | undefined {
  if (!record(value) || value.type !== 'select' || typeof value.id !== 'string' || typeof value.currentValue !== 'string' || !Array.isArray(value.options)) return undefined
  if (value.category !== 'mode' && value.category !== 'model' && value.category !== 'thought_level') return undefined
  const values = value.options.flatMap((option: unknown) => record(option) && Array.isArray(option.options) ? option.options : [option])
  const options: ModeOption[] = []
  for (const option of values) {
    if (!record(option) || typeof option.value !== 'string' || typeof option.name !== 'string') continue
    options.push({ id: option.value, label: option.name, ...(typeof option.description === 'string' ? { description: option.description } : {}) })
  }
  return { id: value.id, category: value.category, current: value.currentValue, options }
}

/** A mode this client adds to the agent's own: every eligible permission request is allowed here. */
export interface AcpBypassMode {
  readonly option: ModeOption
  /** Fallback default mode when the agent advertises no native modes. */
  readonly defaultOption?: ModeOption
  /** The agent's own mode to run on when offered, so it asks as little as it can. */
  readonly under: string
}

export interface AcpPickedSettings {
  readonly mode?: string
  readonly model?: string
  readonly effort?: string
}

export interface AcpConfigExtras {
  readonly bypass?: AcpBypassMode
  /** A setting explicitly picked through its capability, once it is in place. */
  readonly picked?: (settings: AcpPickedSettings) => void
}

export class AcpConfig {
  private options: readonly Select[] | undefined
  private legacyModes: AcpModeState | null | undefined
  private legacyModels: AcpModelState | null | undefined
  private modeId: string | undefined
  private modelId: string | undefined
  private bypassing = false
  private picked: AcpPickedSettings = {}

  constructor(
    private readonly request: (method: string, params: Record<string, unknown>, receive?: (result: unknown) => void) => Promise<unknown>,
    private readonly emit: (events: readonly AgentEvent[]) => void,
    private readonly extras: AcpConfigExtras = {},
  ) {}

  /** The last observed model remains known even if its selector disappears. */
  get model(): string | undefined { return this.modelId }

  /** The bypass mode is current: permission requests are answered with allow here. */
  get bypassed(): boolean { return this.bypassing }

  seed(state: AcpSessionState): readonly AgentEvent[] {
    // A later setup response may omit previously observed selectors.
    if (state.modes !== undefined) this.legacyModes = state.modes
    if (state.models !== undefined) this.legacyModels = state.models
    this.modeId = state.modes?.currentModeId ?? this.modeId
    this.modelId = state.models?.currentModelId ?? this.modelId
    const events = this.replace(state.configOptions, 'resume')
    const currentModel = this.find('model')
    if (currentModel !== undefined) this.modelId = currentModel.current
    if (this.options === undefined && this.modeId !== undefined) events.push({ type: 'mode.changed', modeId: this.shown(this.modeId) })
    return events
  }

  update(update: AcpSessionUpdate): readonly AgentEvent[] {
    if (update.sessionUpdate === 'config_option_update') return this.replace(update.configOptions, 'settings')
    if (update.sessionUpdate !== 'current_mode_update') return []
    // Once config options are supplied, the older modes API is redundant.
    if (this.options !== undefined || typeof update.currentModeId !== 'string') return []
    this.modeId = update.currentModeId
    return [{ type: 'mode.changed', modeId: this.shown(this.modeId) }]
  }

  get modes(): SessionCapabilities['modes'] {
    const bypass = this.extras.bypass
    if (!this.hasNativeModes() && bypass?.defaultOption === undefined) return undefined
    return {
      list: () => {
        if (!this.hasNativeModes()) {
          return bypass?.defaultOption === undefined ? [] : [bypass.defaultOption, bypass.option]
        }
        const native = this.agentModes()
        if (bypass === undefined || native.some(mode => mode.id === bypass.option.id)) return native
        return [...native, bypass.option]
      },
      // Bypass is entered by an explicit pick only.
      ...(bypass === undefined ? {} : {
        cycle: () => {
          if (!this.hasNativeModes()) {
            return bypass.defaultOption === undefined ? [] : [bypass.defaultOption]
          }
          return this.agentModes().filter(mode => mode.id !== bypass.option.id)
        },
      }),
      current: () => {
        if (!this.hasNativeModes()) {
          if (bypass?.defaultOption === undefined) return ''
          return this.bypassing ? bypass.option.id : bypass.defaultOption.id
        }
        return this.shown(this.agentMode())
      },
      set: async id => {
        await this.pick(id)
        this.picked = { ...this.picked, mode: id }
        this.extras.picked?.({ mode: id })
      },
    }
  }

  /**
   * Put explicit choices back on a new process when they are still offered.
   * A model change may replace the thought-level choices, so restore it first.
   */
  async restore(picked = this.picked): Promise<void> {
    this.picked = picked
    if (picked.mode !== undefined && this.modes?.list().some(mode => mode.id === picked.mode)) await this.pick(picked.mode)
    const models = this.models
    if (picked.model !== undefined && models !== undefined && models.current().model !== picked.model
      && (await models.list()).some(model => model.id === picked.model)) {
      // A newer successful pick owns the remaining settings, even on this connection.
      if (this.picked !== picked) return
      await this.setModel(picked.model)
    }
    if (this.picked !== picked) return
    const effort = this.find('thought_level')
    if (picked.effort !== undefined && effort !== undefined && effort.current !== picked.effort
      && effort.options.some(level => level.id === picked.effort)) await this.set('thought_level', picked.effort)
  }

  private hasNativeModes(): boolean {
    return this.find('mode') !== undefined || (this.options === undefined && Boolean(this.legacyModes))
  }

  private agentModes(): readonly ModeOption[] {
    return this.find('mode')?.options ?? (this.options === undefined ? this.legacyModes?.availableModes.map(mode => ({
      id: mode.id, label: mode.name, ...(mode.description ? { description: mode.description } : {}),
    })) ?? [] : [])
  }

  private agentMode(): string {
    return this.find('mode')?.current ?? (this.options === undefined ? this.modeId ?? '' : '')
  }

  /** The mode the session reports: bypass, while it is on, whatever the agent runs under it. */
  private shown(agentMode: string): string {
    return this.bypassing && this.extras.bypass !== undefined ? this.extras.bypass.option.id : agentMode
  }

  private async pick(id: string): Promise<void> {
    const bypass = this.extras.bypass
    if (!this.hasNativeModes()) {
      if (bypass?.defaultOption === undefined) throw new Error('ACP mode configuration is unavailable')
      if (id === bypass.option.id) {
        this.bypassing = true
        this.emit([{ type: 'mode.changed', modeId: bypass.option.id }])
        return
      }
      if (id === bypass.defaultOption.id) {
        this.bypassing = false
        this.emit([{ type: 'mode.changed', modeId: bypass.defaultOption.id }])
        return
      }
      throw new Error('ACP mode configuration is unavailable')
    }
    const native = this.agentModes()
    const nativeBypass = bypass !== undefined && native.some(mode => mode.id === bypass.option.id)
    const bypassing = bypass !== undefined && !nativeBypass && id === bypass.option.id
    const agentMode = !bypassing ? id : native.some(mode => mode.id === bypass.under) ? bypass.under : undefined
    const was = this.bypassing
    // Before the request: the agent's answer reports the mode picked here.
    this.bypassing = bypassing
    try {
      if (agentMode !== undefined && agentMode !== this.agentMode()) await this.setAgentMode(agentMode)
      else this.emit([{ type: 'mode.changed', modeId: this.shown(this.agentMode()) }])
    } catch (error) {
      this.bypassing = was
      throw error
    }
  }

  private async setAgentMode(id: string): Promise<void> {
    if (this.options !== undefined) return this.set('mode', id)
    if (!this.legacyModes) throw new Error('ACP session modes are unavailable')
    await this.request('session/set_mode', { modeId: id }, () => {
      if (this.options !== undefined) return
      this.modeId = id
      this.emit([{ type: 'mode.changed', modeId: this.shown(id) }])
    })
  }

  get effort(): SessionCapabilities['effort'] {
    if (this.find('thought_level') === undefined) return undefined
    return {
      levelsAvailable: true,
      levels: () => this.find('thought_level')?.options ?? [],
      current: () => this.find('thought_level')?.current,
      set: async id => {
        // ACP defines no reset/default value; initial currentValue is not one.
        if (id === null) throw new Error('ACP does not define a default reasoning-effort reset')
        await this.set('thought_level', id)
        this.picked = { ...this.picked, effort: id }
        this.extras.picked?.({ effort: id })
      },
    }
  }

  get models(): SessionCapabilities['models'] {
    if (this.find('model') === undefined && (this.options !== undefined || !this.legacyModels)) return undefined
    return {
      list: () => Promise.resolve(this.find('model')?.options ?? (this.options === undefined ? this.legacyModels?.availableModels.map(model => ({
        id: model.modelId, label: model.name, ...(model.description ? { description: model.description } : {}),
      })) ?? [] : [])),
      current: () => ({ model: this.find('model')?.current ?? (this.options === undefined ? this.modelId ?? '' : '') }),
      set: async ref => {
        try {
          await this.setModel(ref.model)
          this.picked = { ...this.picked, model: ref.model }
          this.extras.picked?.({ model: ref.model })
          return { kind: 'switched' }
        } catch (error) {
          return { kind: 'refused', reason: error instanceof Error ? error.message : String(error) }
        }
      },
    }
  }

  private async setModel(id: string): Promise<void> {
    if (this.options !== undefined) return this.set('model', id)
    if (!this.legacyModels) throw new Error('ACP session models are unavailable')
    await this.request('session/set_model', { modelId: id }, () => {
      if (this.options !== undefined) return
      this.modelId = id
      this.emit([{ type: 'model.changed', model: id, source: 'user' }])
    })
  }

  private find(category: Category): Select | undefined {
    return this.options?.find(option => option.category === category)
  }

  private replace(value: unknown, source: ModelSource): AgentEvent[] {
    if (!Array.isArray(value)) return []
    this.options = value.flatMap(option => {
      const select = readSelect(option)
      return select === undefined ? [] : [select]
    })
    const events: AgentEvent[] = []
    const model = this.find('model')
    const mode = this.find('mode')
    const effort = this.find('thought_level')
    if (model !== undefined) {
      this.modelId = model.current
      events.push({ type: 'model.changed', model: model.current, source })
    }
    if (mode !== undefined) events.push({ type: 'mode.changed', modeId: this.shown(mode.current) })
    if (effort !== undefined) events.push({ type: 'effort.changed', effort: effort.current })
    return events
  }

  private async set(category: Category, value: string): Promise<void> {
    const option = this.find(category)
    if (option === undefined) throw new Error(`ACP ${category} configuration is unavailable`)
    if (!option.options.some(choice => choice.id === value)) throw new Error(`Unsupported ACP ${category} value: ${value}`)
    await this.request('session/set_config_option', { configId: option.id, value }, result => {
      if (!record(result) || !Array.isArray(result.configOptions)) throw new Error('session/set_config_option returned no configuration snapshot')
      this.emit(this.replace(result.configOptions, 'user'))
    })
  }
}
