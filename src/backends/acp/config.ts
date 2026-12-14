/** ACP's complete configuration snapshots, projected onto named capabilities. */
import type { ModeOption, SessionCapabilities } from '../../agent/capabilities.js'
import type { AgentEvent } from '../../agent/events.js'
import type { AcpModelState, AcpModeState, AcpSessionState, AcpSessionUpdate } from './protocol.js'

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

export class AcpConfig {
  private options: readonly Select[] | undefined
  private legacyModes: AcpModeState | null | undefined
  private legacyModels: AcpModelState | null | undefined
  private modeId: string | undefined
  private modelId: string | undefined

  constructor(
    private readonly request: (method: string, params: Record<string, unknown>, receive?: (result: unknown) => void) => Promise<unknown>,
    private readonly emit: (events: readonly AgentEvent[]) => void,
  ) {}

  /** The last observed model remains known even if its selector disappears. */
  get model(): string | undefined { return this.modelId }

  seed(state: AcpSessionState): readonly AgentEvent[] {
    // A later setup response may omit previously observed selectors.
    if (state.modes !== undefined) this.legacyModes = state.modes
    if (state.models !== undefined) this.legacyModels = state.models
    this.modeId = state.modes?.currentModeId ?? this.modeId
    this.modelId = state.models?.currentModelId ?? this.modelId
    const events = this.replace(state.configOptions, 'resume')
    const currentModel = this.find('model')
    if (currentModel !== undefined) this.modelId = currentModel.current
    if (this.options === undefined && this.modeId !== undefined) events.push({ type: 'mode.changed', modeId: this.modeId })
    return events
  }

  /** Undefined means this update belongs to the transcript translator. */
  update(update: AcpSessionUpdate): readonly AgentEvent[] | undefined {
    if (update.sessionUpdate === 'config_option_update') return this.replace(update.configOptions, 'settings')
    if (update.sessionUpdate !== 'current_mode_update') return undefined
    // Once config options are supplied, the older modes API is redundant.
    if (this.options !== undefined || typeof update.currentModeId !== 'string') return []
    this.modeId = update.currentModeId
    return [{ type: 'mode.changed', modeId: this.modeId }]
  }

  get modes(): SessionCapabilities['modes'] {
    if (this.find('mode') === undefined && (this.options !== undefined || !this.legacyModes)) return undefined
    return {
      list: () => this.find('mode')?.options ?? (this.options === undefined ? this.legacyModes?.availableModes.map(mode => ({
        id: mode.id, label: mode.name, ...(mode.description ? { description: mode.description } : {}),
      })) ?? [] : []),
      current: () => this.find('mode')?.current ?? (this.options === undefined ? this.modeId ?? '' : ''),
      set: async id => {
        if (this.options !== undefined) return this.set('mode', id)
        if (!this.legacyModes) throw new Error('ACP session modes are unavailable')
        await this.request('session/set_mode', { modeId: id }, () => {
          if (this.options !== undefined) return
          this.modeId = id
          this.emit([{ type: 'mode.changed', modeId: id }])
        })
      },
    }
  }

  get effort(): SessionCapabilities['effort'] {
    if (this.find('thought_level') === undefined) return undefined
    return {
      levelsAvailable: true,
      levels: () => this.find('thought_level')?.options ?? [],
      current: () => this.find('thought_level')?.current,
      set: id => {
        // ACP defines no reset/default value; initial currentValue is not one.
        if (id === null) return Promise.reject(new Error('ACP does not define a default reasoning-effort reset'))
        return this.set('thought_level', id)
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
          if (this.options !== undefined) await this.set('model', ref.model)
          else {
            if (!this.legacyModels) throw new Error('ACP session models are unavailable')
            await this.request('session/set_model', { modelId: ref.model }, () => {
              if (this.options !== undefined) return
              this.modelId = ref.model
              this.emit([{ type: 'model.changed', model: ref.model, source: 'user' }])
            })
          }
          return { kind: 'switched' }
        } catch (error) {
          return { kind: 'refused', reason: error instanceof Error ? error.message : String(error) }
        }
      },
    }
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
    if (mode !== undefined) events.push({ type: 'mode.changed', modeId: mode.current })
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
