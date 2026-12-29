import { createAcpBackend } from './backend.js'
import { ACP_PRESETS } from './manifest.js'

const preset = (key: typeof ACP_PRESETS[number]['key']) =>
  createAcpBackend(ACP_PRESETS.find(spec => spec.key === key)!, `acp-${key}`)

export const agyBackend = preset('agy')
export const opencodeBackend = preset('opencode')
export const geminiBackend = preset('gemini')
export const qwenBackend = preset('qwen')
export const piBackend = preset('pi')
