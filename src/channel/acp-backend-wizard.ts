import type {
  CustomAcpBackendEntry,
  CustomAcpBackendInput,
  CustomAcpManagerHost,
} from '../adapter/ports/acp-backends.js'
import { t } from '../i18n.js'
import {
  isQuestionInterruption,
  type QuestionAnswer,
  type QuestionItem,
  type QuestionRequest,
} from './questions.js'

/**
 * Custom ACP backend management wizard (`~/.dsh-tui/acp-backends.json`),
 * driven headlessly by `QuestionStore.ask` (same pattern as `channel-wizard.ts`).
 *
 * React-free and backend-neutral (`verify:boundary`): tested headlessly via
 * scripted `QuestionStore` answers in `scripts/verify-acp-commands-ux.tsx`.
 */

export interface AcpBackendWizardDeps {
  readonly ask: (
    request: QuestionRequest,
    options?: { redact?: boolean },
  ) => Promise<QuestionAnswer>
  readonly notify: (
    text: string,
    options?: { color?: 'error' | 'warning' | 'success'; timeoutMs?: number },
  ) => void
  readonly pushLocal: (title: string, lines: readonly string[]) => void
  readonly host: CustomAcpManagerHost
}

export interface AcpBackendWizardOutcome {
  readonly kind: 'saved' | 'deleted' | 'cancelled' | 'failed'
  readonly id?: string
}

const MAX_RETRY = 3
const CLEAR = '-'

/**
 * Parse a shell-like argument line into individual arguments.
 * Supports single/double quotes and backslash escapes inside double quotes.
 */
export function parseArgsLine(raw: string): string[] {
  const args: string[] = []
  let current = ''
  let inToken = false
  let quote: '"' | '\'' | undefined
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!
    if (quote !== undefined) {
      if (quote === '"' && ch === '\\' && i + 1 < raw.length) {
        current += raw[i + 1]!
        i += 1
      } else if (ch === quote) {
        quote = undefined
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === '\'') {
      quote = ch
      inToken = true
      continue
    }
    if (/\s/u.test(ch)) {
      if (inToken) {
        args.push(current)
        current = ''
        inToken = false
      }
      continue
    }
    current += ch
    inToken = true
  }
  if (inToken) args.push(current)
  return args
}

/** Format an argument array back to a readable single-line string. */
export function formatArgsLine(args: readonly string[]): string {
  return args.map(arg => (/\s/u.test(arg) || arg === '' ? JSON.stringify(arg) : arg)).join(' ')
}

/**
 * Parse `KEY=VALUE` pairs (whitespace- or newline-separated, with quoted
 * values supported via `parseArgsLine`) into a clean string record.
 */
export function parseEnvLine(raw: string): Readonly<Record<string, string>> | undefined {
  const tokens = parseArgsLine(raw)
  const env: Record<string, string> = {}
  let count = 0
  for (const token of tokens) {
    const eq = token.indexOf('=')
    if (eq <= 0) continue
    const key = token.slice(0, eq).trim()
    if (key === '') continue
    env[key] = token.slice(eq + 1)
    count += 1
  }
  return count > 0 ? env : undefined
}

function answerText(answer: QuestionAnswer, id: string): string {
  return answer.answers.find(item => item.id === id)?.custom?.trim() ?? ''
}

function answerSelected(answer: QuestionAnswer, id: string): readonly string[] {
  return answer.answers.find(item => item.id === id)?.selected ?? []
}

function optionQuestion(
  id: string,
  question: string,
  options: readonly { label: string; description?: string }[],
  extra?: { detail?: string; hideCustomInput?: boolean },
): QuestionItem {
  return {
    id,
    question,
    header: '/acp',
    options: options.map(option => ({ ...option })),
    ...(extra?.detail !== undefined ? { detail: extra.detail } : {}),
    ...(extra?.hideCustomInput ? { hideCustomInput: true } : {}),
  }
}

function textQuestion(id: string, question: string, detail?: string): QuestionItem {
  return {
    id,
    question,
    header: '/acp',
    ...(detail !== undefined ? { detail } : {}),
  }
}

/** Run the custom ACP backend management wizard (add / edit / delete). */
export async function runAcpBackendWizard(
  deps: AcpBackendWizardDeps,
): Promise<AcpBackendWizardOutcome> {
  const { ask, notify } = deps
  try {
    const actionAnswer = await ask({
      questions: [optionQuestion('action', t('acp-wiz-q-action'), [
        { label: t('acp-wiz-opt-add'), description: t('acp-wiz-opt-add-desc') },
        { label: t('acp-wiz-opt-manage'), description: t('acp-wiz-opt-manage-desc') },
      ], { hideCustomInput: true })],
    })
    const picked = answerSelected(actionAnswer, 'action')[0]
    if (picked === t('acp-wiz-opt-manage')) return await runManageFlow(deps)
    if (picked === t('acp-wiz-opt-add')) return await runAddFlow(deps)
    return { kind: 'cancelled' }
  } catch (error) {
    if (isQuestionInterruption(error)) {
      notify(t('acp-wiz-cancelled'))
      return { kind: 'cancelled' }
    }
    const err = error instanceof Error ? error.message : String(error)
    notify(t('acp-wiz-save-failed', { err }), { color: 'error', timeoutMs: 8000 })
    return { kind: 'failed' }
  }
}

async function runAddFlow(deps: AcpBackendWizardDeps): Promise<AcpBackendWizardOutcome> {
  const { ask, notify, pushLocal, host } = deps
  let id = ''
  for (let attempt = 0; attempt < MAX_RETRY && id === ''; attempt += 1) {
    const answer = await ask({
      questions: [textQuestion('id', t('acp-wiz-q-id'), t('acp-wiz-q-id-detail'))],
    })
    id = answerText(answer, 'id').toLowerCase()
    if (id === '') notify(t('acp-wiz-id-required'), { color: 'warning' })
  }
  if (id === '') return { kind: 'cancelled' }

  const labelAnswer = await ask({
    questions: [textQuestion('label', t('acp-wiz-q-label'))],
  })
  const label = answerText(labelAnswer, 'label') || id

  let command = ''
  for (let attempt = 0; attempt < MAX_RETRY && command === ''; attempt += 1) {
    const answer = await ask({
      questions: [textQuestion('command', t('acp-wiz-q-command'), t('acp-wiz-q-command-detail'))],
    })
    command = answerText(answer, 'command')
    if (command === '') notify(t('acp-wiz-command-required'), { color: 'warning' })
  }
  if (command === '') return { kind: 'cancelled' }

  const argsAnswer = await ask({
    questions: [textQuestion('args', t('acp-wiz-q-args'), t('acp-wiz-q-args-detail'))],
  })
  const args = parseArgsLine(answerText(argsAnswer, 'args'))

  const envAnswer = await ask(
    { questions: [textQuestion('env', t('acp-wiz-q-env'), t('acp-wiz-q-env-detail'))] },
    { redact: true },
  )
  const env = parseEnvLine(answerText(envAnswer, 'env'))

  const cwdAnswer = await ask({
    questions: [textQuestion('cwd', t('acp-wiz-q-cwd'))],
  })
  const cwd = answerText(cwdAnswer, 'cwd')

  const payload: CustomAcpBackendInput = {
    id,
    label,
    command,
    args,
    ...(env === undefined ? {} : { env }),
    ...(cwd === '' ? {} : { cwd }),
  }
  const saved = host.save(payload)
  if (!saved.ok) {
    notify(t('acp-wiz-save-failed', { err: saved.error }), { color: 'error', timeoutMs: 8000 })
    return { kind: 'failed' }
  }
  pushLocal('/acp', buildSummary(saved.entry))
  notify(t('acp-wiz-saved', { name: saved.entry.label }), { color: 'success' })
  return { kind: 'saved', id: saved.entry.id }
}

async function runManageFlow(deps: AcpBackendWizardDeps): Promise<AcpBackendWizardOutcome> {
  const { ask, notify, host } = deps
  const entries = host.list()
  if (entries.length === 0) {
    notify(t('acp-wiz-empty'), { color: 'warning' })
    return { kind: 'cancelled' }
  }
  const pickLabel = (entry: CustomAcpBackendEntry): string => `${entry.label} (${entry.id})`
  const pickAnswer = await ask({
    questions: [optionQuestion(
      'pick',
      t('acp-wiz-q-pick'),
      entries.map(entry => ({
        label: pickLabel(entry),
        description: entry.args.length > 0
          ? `${entry.command} ${formatArgsLine(entry.args)}`
          : entry.command,
      })),
      { hideCustomInput: true },
    )],
  })
  const selected = answerSelected(pickAnswer, 'pick')[0]
  const target = entries.find(entry => pickLabel(entry) === selected || entry.id === selected || entry.label === selected)
  if (target === undefined) return { kind: 'cancelled' }

  const envCount = target.env === undefined ? 0 : Object.keys(target.env).length
  const menuAnswer = await ask({
    questions: [optionQuestion('edit', t('acp-wiz-q-edit', { name: target.label }), [
      { label: t('acp-wiz-opt-edit-label'), description: target.label },
      { label: t('acp-wiz-opt-edit-command'), description: target.command },
      { label: t('acp-wiz-opt-edit-args'), description: target.args.length > 0 ? formatArgsLine(target.args) : t('acp-wiz-none') },
      { label: t('acp-wiz-opt-edit-env'), description: envCount > 0 ? t('acp-wiz-env-count', { n: String(envCount) }) : t('acp-wiz-none') },
      { label: t('acp-wiz-opt-edit-cwd'), description: target.cwd ?? t('acp-wiz-none') },
      { label: t('acp-wiz-opt-edit-delete'), description: t('acp-wiz-opt-edit-delete-desc') },
      { label: t('acp-wiz-opt-edit-done') },
    ], { hideCustomInput: true })],
  })
  const choice = answerSelected(menuAnswer, 'edit')[0]

  if (choice === t('acp-wiz-opt-edit-delete')) {
    const confirmAnswer = await ask({
      questions: [optionQuestion('confirm', t('acp-wiz-q-delete', { name: target.label }), [
        { label: t('acp-wiz-opt-delete-yes') },
        { label: t('acp-wiz-opt-delete-no') },
      ], { hideCustomInput: true })],
    })
    if (answerSelected(confirmAnswer, 'confirm')[0] !== t('acp-wiz-opt-delete-yes')) {
      return { kind: 'cancelled' }
    }
    if (!host.remove(target.id)) {
      notify(t('acp-wiz-delete-failed'), { color: 'error', timeoutMs: 8000 })
      return { kind: 'failed' }
    }
    notify(t('acp-wiz-deleted', { name: target.label }), { color: 'success' })
    return { kind: 'deleted', id: target.id }
  }

  const baseInput = (): CustomAcpBackendInput => ({
    id: target.id,
    label: target.label,
    ...(target.shortLabel === undefined ? {} : { shortLabel: target.shortLabel }),
    command: target.command,
    args: [...target.args],
    ...(target.env === undefined ? {} : { env: { ...target.env } }),
    ...(target.cwd === undefined ? {} : { cwd: target.cwd }),
    ...(target.versionArgs === undefined ? {} : { versionArgs: [...target.versionArgs] }),
    ...(target.hint === undefined ? {} : { hint: target.hint }),
  })

  const persistUpdate = (next: CustomAcpBackendInput): AcpBackendWizardOutcome => {
    const saved = host.save(next)
    if (!saved.ok) {
      notify(t('acp-wiz-save-failed', { err: saved.error }), { color: 'error', timeoutMs: 8000 })
      return { kind: 'failed' }
    }
    notify(t('acp-wiz-saved', { name: saved.entry.label }), { color: 'success' })
    return { kind: 'saved', id: saved.entry.id }
  }

  if (choice === t('acp-wiz-opt-edit-label')) {
    const answer = await ask({
      questions: [textQuestion('value', t('acp-wiz-q-label'), t('acp-wiz-q-edit-required-hint'))],
    })
    const value = answerText(answer, 'value')
    if (value === '') return { kind: 'cancelled' }
    return persistUpdate({ ...baseInput(), label: value })
  }

  if (choice === t('acp-wiz-opt-edit-command')) {
    const answer = await ask({
      questions: [textQuestion('value', t('acp-wiz-q-command'), t('acp-wiz-q-edit-required-hint'))],
    })
    const value = answerText(answer, 'value')
    if (value === '') return { kind: 'cancelled' }
    return persistUpdate({ ...baseInput(), command: value })
  }

  if (choice === t('acp-wiz-opt-edit-args')) {
    const answer = await ask({
      questions: [textQuestion('value', t('acp-wiz-q-args'), t('acp-wiz-q-edit-value-hint'))],
    })
    const value = answerText(answer, 'value')
    if (value === '') return { kind: 'cancelled' }
    return persistUpdate({ ...baseInput(), args: value === CLEAR ? [] : parseArgsLine(value) })
  }

  if (choice === t('acp-wiz-opt-edit-env')) {
    const answer = await ask(
      { questions: [textQuestion('value', t('acp-wiz-q-env'), t('acp-wiz-q-edit-value-hint'))] },
      { redact: true },
    )
    const value = answerText(answer, 'value')
    if (value === '') return { kind: 'cancelled' }
    const next = baseInput()
    if (value === CLEAR) {
      const { env: _drop, ...withoutEnv } = next
      return persistUpdate(withoutEnv)
    }
    const parsed = parseEnvLine(value)
    if (parsed === undefined) return { kind: 'cancelled' }
    return persistUpdate({ ...next, env: parsed })
  }

  if (choice === t('acp-wiz-opt-edit-cwd')) {
    const answer = await ask({
      questions: [textQuestion('value', t('acp-wiz-q-cwd'), t('acp-wiz-q-edit-value-hint'))],
    })
    const value = answerText(answer, 'value')
    if (value === '') return { kind: 'cancelled' }
    const next = baseInput()
    if (value === CLEAR) {
      const { cwd: _drop, ...withoutCwd } = next
      return persistUpdate(withoutCwd)
    }
    return persistUpdate({ ...next, cwd: value })
  }

  return { kind: 'cancelled' }
}

function buildSummary(entry: CustomAcpBackendEntry): readonly string[] {
  const cmd = entry.args.length > 0 ? `${entry.command} ${formatArgsLine(entry.args)}` : entry.command
  const lines = [
    t('acp-wiz-summary-heading', { name: entry.label, id: entry.id }),
    t('acp-wiz-summary-cmd', { cmd }),
  ]
  if (entry.env !== undefined && Object.keys(entry.env).length > 0) {
    lines.push(t('acp-wiz-summary-env', { n: String(Object.keys(entry.env).length) }))
  }
  if (entry.cwd !== undefined && entry.cwd !== '') {
    lines.push(t('acp-wiz-summary-cwd', { cwd: entry.cwd }))
  }
  lines.push(t('acp-wiz-summary-hint', { id: entry.id }))
  return lines
}
