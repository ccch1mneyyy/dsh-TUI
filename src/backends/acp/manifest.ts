/** Static ACP commands and picker entries. Importing this file starts nothing. */
import type { BackendManifest } from '../../agent/backend-manifest.js'
import type { AcpAgentSpec } from './backend.js'

/** Capabilities declared by every in-tree ACP preset. */
export const ACP_CAPABILITIES = [
  'permissions',
  'questions',
  'commands',
  'images',
  'models',
  'modes',
  'effort',
  'auth',
  'inventory',
  'fork',
  'diagnostics',
] as const

/** Agents known to serve ACP on stdio. */
export const ACP_PRESETS: readonly AcpAgentSpec[] = [
  { key: 'agy', label: 'Antigravity', command: 'agy', args: ['acp'], versionArgs: ['--version'], hint: 'Install the Antigravity CLI (agy) and run `agy login`.' },
  { key: 'opencode', label: 'OpenCode', command: 'opencode', args: ['acp'], versionArgs: ['--version'], hint: 'Install OpenCode: npm i -g opencode-ai' },
  { key: 'gemini', label: 'Gemini CLI', command: 'gemini', args: ['--experimental-acp'], versionArgs: ['--version'], hint: 'Install Gemini CLI: npm i -g @google/gemini-cli' },
  { key: 'qwen', label: 'Qwen Code', command: 'qwen', args: ['--experimental-acp'], versionArgs: ['--version'], hint: 'Install Qwen Code: npm i -g @qwen-code/qwen-code' },
  { key: 'pi', label: 'Pi', command: 'pi-acp', args: [], hint: 'Install Pi and its ACP adapter: npm i -g @earendil-works/pi-coding-agent pi-acp. Run `pi` to sign in.' },
]

/** Host ids remain valid Windows directory names. The headless factory keeps
 *  its existing `acp:<key>` identity unless its caller supplies a host id. */
export const manifest: readonly BackendManifest[] = ACP_PRESETS.map(spec => ({
  id: `acp-${spec.key}`,
  label: { kind: 'literal', text: `${spec.label} (ACP)` },
  shortLabel: spec.label,
  inTree: true,
  backendExport: `${spec.key}Backend`,
  capabilities: ACP_CAPABILITIES,
  grants: [],
}))
