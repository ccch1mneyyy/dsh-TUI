/**
 * The agent backends without the terminal UI: a narrow entry for hosts that
 * run sessions headless and render them elsewhere (dsh-Go's host bridge
 * bundles this file). Only the neutral contract and the backends themselves
 * are reachable from here — nothing of ink, the channel or the DSH adapter.
 */
export type * from './agent/backend.js'
export type * from './agent/capabilities.js'
export type * from './agent/events.js'
export type * from './agent/refs.js'
export type * from './agent/session.js'
export { claudeBackend } from './backends/claude/backend.js'
export { VALIDATED_SDK_VERSION as CLAUDE_SDK_VERSION } from './backends/claude/contract.js'
export { useClaudeSdkModule } from './backends/claude/sdk.js'
export { codexBackend } from './backends/codex/backend.js'
export { closeAllCodexHubs } from './backends/codex/rpc/hub.js'
export { ACP_PRESETS, createAcpBackend, type AcpAgentSpec } from './backends/acp/backend.js'
