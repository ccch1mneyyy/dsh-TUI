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
// The stores behind a backend's relay channels and remembered picks, for a
// host that edits them before any session (an API key set up from a phone).
export { fileClaudeChannels } from './backends/claude/channels.js'
export { fileClaudePrefs } from './backends/claude/prefs.js'
export { fileCodexChannels, validateCodexBaseUrl } from './backends/codex/channels.js'
export { fileCodexPrefs } from './backends/codex/prefs.js'
export { channelProfileSlug } from './backends/shared/channel-slug.js'
export { channelTokenRef, fileChannelTokens } from './backends/shared/channel-tokens.js'
export { openAgyAuthentication } from './backends/acp/backend.js'
export type { AgyAuthentication, AgyAuthMethodView } from './backends/acp/agy-auth.js'
export { inventory, instructionFile, instructionFileSave } from './backends/shared/inventory.js'
export {
  discoverExecutable,
  discoverExecutables,
  locateExecutable,
  getUserBinDirs,
  invalidateScanCache,
  readPackageVersion,
  isGuiExecutable,
  isWindowsAppsDir,
  splitPathEnv,
  getPathValue,
  normalizeEnv,
  parseShimTarget,
  inferExecutableSource,
  type BinDirEntry,
  type LocatedExecutable,
  type LocateExecutableOptions,
  type GetUserBinDirsOptions,
} from './backends/shared/cli-discovery.js'
export { spawnCommand } from './backends/shared/spawn-command.js'
