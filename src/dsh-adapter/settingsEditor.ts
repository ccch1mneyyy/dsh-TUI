import type { SettingsHost, SettingsNamespaceView, SettingsPathOp } from '../adapter/ports/channel-settings.js'
export type { SettingsHost, SettingsNamespaceView, SettingsPathOp } from '../adapter/ports/channel-settings.js'
/**
 * React-free form model behind the `/settings` screen (issue #165), mirroring
 * the web front door's card-form.ts semantics: a section stages what the user
 * types and writes it only on save — every settings write is a durable,
 * revision-fenced `settings.mutate`, so a control that committed as it
 * settled turned one edit into a write the user never asked for and could
 * not preview; staged text makes what is on screen exactly what a save would
 * store.
 *
 * A field shows its effective value — the user layer over the composition
 * layer over the schema default — and whether the user layer carries it. That
 * presence, not a value comparison, is what marks a field overridden: an
 * override equal to the composition default is still an override.
 *
 * The kernel side (storage, schema validation, layering, revision fencing)
 * stays with the dsh settings / credentials services; this module only
 * translates between drafts and `mutate` path ops.
 */

import { isDeepStrictEqual } from 'node:util'
import type { TuiSettingsField, TuiSettingsFieldWrite } from './settings-sections.js'

/** One field as the screen renders it. */
export interface SettingsFieldState {
  /** Draft text the control renders. */
  text: string
  /** Whether saving would leave a user-layer entry for this field. */
  overridden: boolean
  /** Whether the draft is not a value this field accepts, blocking the save. */
  invalid: boolean
}

/** Form state every settings section shares. */
export interface SettingsSectionShell {
  /** False while the settings service serves no such namespace. */
  available: boolean
  /** Whether the form holds edits that a save would write. */
  dirty: boolean
  /** Whether any staged draft is invalid, which blocks the save. */
  invalid: boolean
  /** Whether a save is in flight. */
  saving: boolean
  /** Whether the last save failed; cleared by the next edit or save. */
  failed: boolean
  /** Why the last save failed, when the writer said so (e.g. a reserved
   * credential ref); shown verbatim so refusals are not just "failed". */
  failureMessage?: string
}

/** Read a nested value by path (array indexes as strings). */
export function getPath(value: unknown, path: readonly string[]): unknown {
  let current: unknown = value
  for (const key of path) {
    if (Array.isArray(current)) {
      current = current[Number(key)]
      continue
    }
    if (typeof current !== 'object' || current === null) return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return current
}

/**
 * Whether a value explicitly carries the path — its presence marks a user
 * override, independent of the value stored there.
 */
export function hasPath(value: unknown, path: readonly string[]): boolean {
  if (path.length === 0) return value !== undefined
  const parent = getPath(value, path.slice(0, -1))
  const key = path[path.length - 1] as string
  if (Array.isArray(parent)) return Number(key) < parent.length
  if (typeof parent !== 'object' || parent === null) return false
  return key in parent
}

/** Default draft text for a kind; the empty string when the section carries none. */
function defaultFormat(field: TuiSettingsField, value: unknown): string {
  if (field.format) return field.format(value)
  if (value === undefined || value === null) return ''
  switch (field.kind) {
    case 'number':
      return typeof value === 'number' ? String(value) : ''
    case 'boolean':
      return value === true ? 'true' : 'false'
    default:
      return typeof value === 'string' ? value : String(value)
  }
}

/** Default write for a kind: an empty text/number draft stages a clear. */
function defaultParse(field: TuiSettingsField, text: string): TuiSettingsFieldWrite | undefined {
  if (field.parse) return field.parse(text)
  const trimmed = text.trim()
  switch (field.kind) {
    case 'number': {
      if (trimmed === '') return { kind: 'clear' }
      const value = Number(trimmed)
      return Number.isFinite(value) ? { kind: 'set', value } : undefined
    }
    case 'boolean':
      return { kind: 'set', value: trimmed === 'true' }
    case 'select':
      return field.options?.some(option => option.value === trimmed)
        ? { kind: 'set', value: trimmed }
        : undefined
    default:
      return trimmed === '' ? { kind: 'clear' } : { kind: 'set', value: text }
  }
}

/** Key addressing one field inside a form: its path joined. */
function fieldKey(field: TuiSettingsField): string {
  return field.path.join('.')
}

interface StagedEdit {
  /** Draft text the control renders. */
  text: string
  /** True when this edit clears the field whatever text it shows. */
  clear: boolean
  /** Monotonic user-edit sequence used to order dependent writes. */
  seq: number
}

/**
 * The staged form over one settings namespace's declared fields. The screen
 * re-seeds it from a fresh namespace view after every save and whenever the
 * underlying document changes.
 */
export class SettingsForm {
  private readonly edits = new Map<string, StagedEdit>()
  private editSeq = 0
  saving = false
  failed = false
  failureMessage: string | undefined = undefined

  constructor(
    private readonly host: SettingsHost,
    private view: SettingsNamespaceView | undefined,
    private fields: readonly TuiSettingsField[],
  ) {}

  get available(): boolean {
    return this.view !== undefined
  }

  /** The namespace view the form was seeded from (undefined = not served). */
  get namespace(): SettingsNamespaceView | undefined {
    return this.view
  }

  /**
   * Replace field metadata without dropping staged drafts. The screen reuses a
   * form while a namespace view is unchanged; async catalogs can still swap
   * field options and parse closures, so the form must validate against the
   * same field definitions it renders.
   */
  syncFields(fields: readonly TuiSettingsField[]): void {
    this.fields = fields
  }

  field(field: TuiSettingsField): SettingsFieldState {
    const key = fieldKey(field)
    const staged = this.edits.get(key)
    if (field.secret !== undefined) {
      // A credential literal never seeds a draft: blank until typed, and a
      // blank draft writes nothing.
      return { text: staged?.text ?? '', overridden: false, invalid: false }
    }
    if (staged !== undefined) {
      const write = defaultParse(field, staged.text)
      return {
        text: staged.text,
        overridden: write?.kind === 'set',
        invalid: write === undefined,
      }
    }
    return {
      text: defaultFormat(field, this.view ? getPath(this.view.value, field.path) : undefined),
      overridden: this.view !== undefined && hasPath(this.view.user, field.path),
      invalid: false,
    }
  }

  shell(): SettingsSectionShell {
    let invalid = false
    for (const field of this.fields) {
      if (this.field(field).invalid) invalid = true
    }
    return {
      available: this.available,
      dirty: this.edits.size > 0,
      invalid,
      saving: this.saving,
      failed: this.failed,
      failureMessage: this.failed ? this.failureMessage : undefined,
    }
  }

  /** Whether the field holds a staged (unsaved) edit. */
  isStaged(field: TuiSettingsField): boolean {
    return this.edits.has(fieldKey(field))
  }

  /** Stage draft text for one field. */
  edit(field: TuiSettingsField, text: string): void {
    this.edits.set(fieldKey(field), { text, clear: false, seq: ++this.editSeq })
    this.clearFailure()
  }

  /** Stage a clear, so saving lets the field re-inherit the composition layer. */
  resetField(field: TuiSettingsField): void {
    this.edits.set(fieldKey(field), { text: '', clear: true, seq: ++this.editSeq })
    this.clearFailure()
  }

  /** Drop every staged edit. */
  discard(): void {
    this.edits.clear()
    this.clearFailure()
  }

  /** A new edit or save cycle retires the last failure's explanation. */
  private clearFailure(): void {
    this.failed = false
    this.failureMessage = undefined
  }

  /** Whether any staged draft is invalid, which blocks the save. */
  get invalid(): boolean {
    return this.shell().invalid
  }

  /**
   * Whether a staged model write is a no-op relative to the effective value.
   * Re-confirming model text or cycling a single-option model must not clear
   * the dependent reasoning effort; only real model changes carry `extraOps`.
   * A write is a no-op only when the staged model still matches the form's
   * baseline AND the latest persisted value. If the user switched the model
   * relative to the baseline (A → B) while another writer already persisted B
   * and cleared its effort, this remains a model switch: the stale effort
   * draft must be dropped and the clear must not be skipped.
   */
  private matchesModelView(
    field: TuiSettingsField,
    write: TuiSettingsFieldWrite,
    staged: StagedEdit,
    view: SettingsNamespaceView | undefined,
  ): boolean {
    const current = view === undefined ? undefined : getPath(view.value, field.path)
    if (staged.text === defaultFormat(field, current)) return true
    if (write.kind === 'clear') return current === undefined || current === null
    return isDeepStrictEqual(current, write.value)
  }

  private isUnchangedModelWrite(
    field: TuiSettingsField,
    write: TuiSettingsFieldWrite,
    staged: StagedEdit,
    latest: SettingsNamespaceView | undefined,
    baseline: SettingsNamespaceView | undefined,
  ): boolean {
    return this.matchesModelView(field, write, staged, latest)
      && this.matchesModelView(field, write, staged, baseline)
  }

  /** Latest persisted namespace view, falling back to the seeded one. */
  private latestView(): SettingsNamespaceView | undefined {
    const seeded = this.view
    if (seeded === undefined) return undefined
    try {
      return this.host.listNamespaces().find(entry => entry.ns === seeded.ns) ?? seeded
    } catch {
      return seeded
    }
  }

  /** Update the revision/value baseline after a successful save. */
  private refreshView(): void {
    const latest = this.latestView()
    if (latest !== undefined) this.view = latest
  }

  /**
   * Write every staged edit. Settings fields land as one revision-fenced
   * `mutate` (one retry on a stale-revision conflict); credential fields
   * write through the credentials seam. Resolves to whether every write
   * landed — the caller re-seeds from a fresh namespace view afterwards.
   *
   * Only the edits THIS save snapshotted are cleared on success, and only
   * when they are still the same edit: a draft typed while the write was in
   * flight is a newer object and survives — it was never written, so it must
   * not be silently dropped.
   */
  async save(): Promise<boolean> {
    if (this.view === undefined || this.invalid || this.saving) return false
    const baseView = this.view
    const latest = this.latestView() ?? baseView
    const ns = baseView.ns
    const snapshot = new Map(this.edits)
    const secrets: { ref: string; text: string; field: TuiSettingsField }[] = []
    const entries: { field: TuiSettingsField; staged: StagedEdit; write: TuiSettingsFieldWrite; seq: number }[] = []
    for (const field of this.fields) {
      const staged = snapshot.get(fieldKey(field))
      if (staged === undefined) continue
      if (field.secret !== undefined) {
        // Blank drafts write nothing; typed drafts replace the credential.
        if (staged.text !== '') secrets.push({ ref: field.secret.ref, text: staged.text, field })
        continue
      }
      const write: TuiSettingsFieldWrite | undefined = staged.clear ? { kind: 'clear' } : defaultParse(field, staged.text)
      if (write === undefined) return false
      entries.push({ field, staged, write, seq: staged.seq })
    }
    const skipped = new Set<TuiSettingsField>()
    for (const entry of entries) {
      if (entry.write.extraOps !== undefined
        && this.isUnchangedModelWrite(entry.field, entry.write, entry.staged, latest, baseView)) {
        skipped.add(entry.field)
      }
    }
    // A model change atomically unsets its dependent effort. Only effort
    // drafts OLDER than that model edit are stale and must be dropped; a
    // newer effort pick (e.g. after a failed model save left a model draft)
    // must land AFTER the unset so the user's latest choice wins.
    const extraUnsetOwnerSeq = new Map<string, number>()
    for (const entry of entries) {
      if (skipped.has(entry.field)) continue
      for (const op of entry.write.extraOps ?? []) {
        if (op.op !== 'unset') continue
        const path = op.path.join('.')
        const current = extraUnsetOwnerSeq.get(path)
        if (current === undefined || entry.seq > current) extraUnsetOwnerSeq.set(path, entry.seq)
      }
    }
    const seenExtra = new Set<string>()
    const ops: SettingsPathOp[] = []
    for (const entry of [...entries].sort((a, b) => a.seq - b.seq)) {
      if (skipped.has(entry.field)) continue
      if (entry.write.extraOps === undefined) {
        const ownerSeq = extraUnsetOwnerSeq.get(fieldKey(entry.field))
        if (ownerSeq !== undefined && entry.seq < ownerSeq) continue
      }
      ops.push(entry.write.kind === 'clear'
        ? { op: 'unset', path: entry.field.path }
        : { op: 'set', path: entry.field.path, value: entry.write.value })
      // Attach dependents right after the field that owns them, before any
      // newer staged draft for the same path.
      for (const op of entry.write.extraOps ?? []) {
        const key = `${op.op}:${op.path.join('.')}`
        if (seenExtra.has(key)) continue
        seenExtra.add(key)
        ops.push(op)
      }
    }
    this.saving = true
    this.clearFailure()
    try {
      if (ops.length > 0) {
        try {
          await this.host.write(ns, ops, baseView.revision)
        } catch (error) {
          // One retry on a stale-revision conflict (a concurrent write landed
          // between seed and save); anything else propagates.
          if ((error as { code?: unknown })?.code !== 'SETTINGS_CONFLICT') throw error
          const fresh = this.host.listNamespaces().find(entry => entry.ns === ns)
          await this.host.write(ns, ops, fresh?.revision)
        }
      }
      for (const secret of secrets) {
        await this.host.writeCredential(secret.ref, secret.text, secret.field.secret?.authorization)
      }
      this.refreshView()
      for (const [key, edit] of snapshot) {
        if (this.edits.get(key) === edit) this.edits.delete(key)
      }
      this.failed = false
      return true
    } catch (error) {
      this.failed = true
      // Guarded rejections (reserved credential refs, …) carry their own
      // localized explanation — keep it for the screen to show verbatim
      // instead of a generic "save failed".
      this.failureMessage = error instanceof Error && error.message !== '' ? error.message : undefined
      return false
    } finally {
      this.saving = false
    }
  }

  /** Whether any layer supplies the credential a secret field addresses. */
  credentialConfigured(field: TuiSettingsField): Promise<boolean> {
    return field.secret === undefined ? Promise.resolve(false) : this.host.credentialConfigured(field.secret.ref)
  }
}
