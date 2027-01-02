/**
 * Which kernel the package's entry boots (docs/standalone-host-design.md).
 * The launcher repeats the cheap half inline; the entry decides again here
 * with the profile patch's Config row, which only it can afford to read.
 */
import { existsSync, readFileSync } from 'node:fs'
import { ACP_BUILTIN_PRESET_IDS } from './adapter/ports/acp-backends.js'
import { isBackendIdSyntax } from './agent/backend-manifest.js'
import { readCustomAcpBackendIds } from './acpBackendsStore.js'
import { BUILTIN_BACKEND_IDS, KERNEL_SWITCH_HANDOFF_ENV, parseBackendId, readKernelPrefs, resolveRememberedBackend, type KernelBackendId } from './kernelPrefs.js'
import { profilePatchPath, readProfileTuiSettings } from './tuiSettingsFile.js'

type BackendMembershipCheck = (value: unknown) => value is KernelBackendId

const STATIC_STAGE1_BACKEND_IDS: ReadonlySet<string> = new Set<string>([
  ...BUILTIN_BACKEND_IDS,
  ...ACP_BUILTIN_PRESET_IDS,
])

function createStage1BackendCheck(customAcpFile?: string): BackendMembershipCheck {
  let customIds: ReadonlySet<string> | undefined
  return (value: unknown): value is KernelBackendId => {
    if (typeof value !== 'string') return false
    if (STATIC_STAGE1_BACKEND_IDS.has(value)) return true
    if (!isBackendIdSyntax(value)) return false
    customIds ??= new Set(readCustomAcpBackendIds(customAcpFile))
    return customIds.has(value)
  }
}

/** A plugin-provided backend must not outlive a failed profile audit. */
export function isLocalBackend(id: KernelBackendId): boolean {
  return id !== 'dsh' && createStage1BackendCheck()(id)
}

let registeredBackendCheck: BackendMembershipCheck | undefined

/**
 * Installed by `src/dsh-adapter/backend-registry.ts` once loaded so post-assembly
 * routing observes registered plugin backends without statically pulling the
 * full backend registry into pre-hijack Stage 1 boot.
 */
export function setBackendMembershipCheck(check: BackendMembershipCheck): void {
  registeredBackendCheck = check
}

function membershipCheck(customAcpFile?: string): BackendMembershipCheck {
  if (customAcpFile !== undefined) return createStage1BackendCheck(customAcpFile)
  return registeredBackendCheck ?? createStage1BackendCheck()
}

function parseRegisteredBackendChoice(value: unknown, isKnown: BackendMembershipCheck): KernelBackendId | undefined {
  if (typeof value !== 'string') return undefined
  const id = value.trim().toLowerCase()
  return isKnown(id) ? id : undefined
}

/** The profile the launcher would have started (`dsh --profile <name>`). */
const HOST_PROFILE_ENV = 'DSH_TUI_PROFILE'

export function hostProfile(env: NodeJS.ProcessEnv = process.env): string {
  const name = env[HOST_PROFILE_ENV]?.trim()
  return name === undefined || name === '' ? 'dsh-tui' : name
}

/** An expression that only forwards DSH_TUI_BACKEND (the bundle row's own
 *  form): the entry already ranks that variable, right below the row. */
const ENV_BACKEND_EXPRESSION = /^\s*process\.env\.DSH_TUI_BACKEND\s*(?:(?:\|\||\?\?)\s*undefined\s*)?$/u

/** The `backend` the profile patch's dsh-tui row pins, if any (the Config
 *  row a DSH composition would read). `'dynamic'`: a `!!js` expression only
 *  the profile's own Loader can evaluate; one that only forwards
 *  DSH_TUI_BACKEND is no pin. */
export function configuredBackend(
  profile: string,
  patchFile: string = profilePatchPath(profile),
  customAcpFile?: string,
): KernelBackendId | 'dynamic' | undefined {
  // Most patches never mention it: skip the YAML parse then.
  try {
    if (!existsSync(patchFile) || !readFileSync(patchFile, 'utf8').includes('backend')) return undefined
  } catch {
    return undefined
  }
  const expressions = new Map<string, string>()
  const backend = readProfileTuiSettings(patchFile, ['backend'], expressions)?.backend
  const expression = expressions.get('backend')
  if (expression !== undefined) return ENV_BACKEND_EXPRESSION.test(expression) ? undefined : 'dynamic'
  return parseRegisteredBackendChoice(backend, membershipCheck(customAcpFile))
}

/** Whether the entry hands this launch to `dsh --profile`: a dynamic Config
 *  row decides the kernel there, unless a kernel-switch handoff outranks it. */
export function delegatesToProfile(configured: KernelBackendId | 'dynamic' | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return configured === 'dynamic' && parseBackendId(env[KERNEL_SWITCH_HANDOFF_ENV]) === undefined
}

/** The kernel this launch boots on, ranked as in the plugin (handoff → Config
 *  row → DSH_TUI_BACKEND → kernel.json → dsh). An id that is not installed
 *  falls back to dsh like a typo, so the entry never mounts an unloadable kernel. */
export function entryKernel(env: NodeJS.ProcessEnv = process.env, input: {
  readonly configured?: KernelBackendId | 'dynamic'
  readonly memoryFile?: string
  readonly customAcpFile?: string
} = {}): KernelBackendId {
  const handoff = parseBackendId(env[KERNEL_SWITCH_HANDOFF_ENV])
  const memory = readKernelPrefs(input.memoryFile).backend
  const isKnown = membershipCheck(input.customAcpFile)
  return resolveRememberedBackend({
    ...(handoff === undefined ? {} : { handoff }),
    ...(input.configured === undefined || input.configured === 'dynamic' ? {} : { configured: input.configured }),
    envRaw: env.DSH_TUI_BACKEND,
    envKnown: isKnown,
    memory: isKnown(memory) ? memory : undefined,
  })
}
