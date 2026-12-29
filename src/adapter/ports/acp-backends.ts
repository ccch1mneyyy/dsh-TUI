/**
 * Host-owned port types and static built-in preset constants for custom ACP
 * backends (`~/.dsh-tui/acp-backends.json`).
 *
 * Pure declarations + static preset id list: zero external or cross-directory imports.
 */

/** Built-in in-tree ACP preset backend ids (`src/backends/acp/manifest.ts`). */
export const ACP_BUILTIN_PRESET_IDS = [
  'acp-agy',
  'acp-opencode',
  'acp-gemini',
  'acp-qwen',
  'acp-pi',
] as const

export type AcpBuiltinPresetId = (typeof ACP_BUILTIN_PRESET_IDS)[number]

/** Structural mirror of `KernelLabel` so `ports/` never imports outside itself. */
export type CustomAcpKernelLabel =
  | { readonly kind: 'key'; readonly key: string }
  | { readonly kind: 'literal'; readonly text: string }

/** One validated custom ACP backend entry stored in `~/.dsh-tui/acp-backends.json`. */
export interface CustomAcpBackendEntry {
  readonly id: string
  readonly label: string
  readonly shortLabel?: string
  readonly command: string
  readonly args: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly versionArgs?: readonly string[]
  readonly hint?: string
}

/** Input payload for adding or updating a custom ACP backend entry. */
export interface CustomAcpBackendInput {
  readonly id: string
  readonly label: string
  readonly shortLabel?: string
  readonly command: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly versionArgs?: readonly string[]
  readonly hint?: string
}

/** Result of persisting a custom ACP backend entry. */
export type CustomAcpSaveResult =
  | { readonly ok: true; readonly entry: CustomAcpBackendEntry }
  | { readonly ok: false; readonly error: string }

/**
 * Kernel row shape returned by `CustomAcpManagerHost.listKernelEntries()`.
 * Structurally compatible with `KernelEntry` (`src/components/kernelCatalog.ts`).
 */
export interface CustomAcpKernelEntry {
  readonly id: string
  readonly label: CustomAcpKernelLabel
  readonly shortLabel: string
  readonly alwaysAvailable: boolean
  readonly product?: string
  readonly installable: boolean
  readonly custom?: boolean
  readonly acp?: boolean
}

/** Host manager seam handed to Chat for listing, saving and removing custom ACP backends. */
export interface CustomAcpManagerHost<TKernelEntry extends CustomAcpKernelEntry = CustomAcpKernelEntry> {
  list(): readonly CustomAcpBackendEntry[]
  save(input: CustomAcpBackendInput): CustomAcpSaveResult
  remove(id: string): boolean
  listKernelEntries(): readonly TKernelEntry[]
}
