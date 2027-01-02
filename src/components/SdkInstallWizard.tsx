import React from 'react'
import { t } from '../i18n.js'
import { Box, Text } from '../ui.js'
import { HintLine } from './design-system/HintLine.js'
import { LoadingState } from './design-system/LoadingState.js'
import { Pane } from './design-system/Pane.js'

/**
 * The SDK install wizard (the kernel picker's installable row, Enter): one
 * pane, one step machine. The phase lives in Chat — it is async process
 * state, which stays out of the overlay union by design (chatOverlay.ts
 * note 3); this component renders it and never touches useInput, exactly
 * like the pickers. Keys (Chat): Enter confirms / returns, Esc backs out to
 * the kernel picker, `r` retries a failed install.
 */
export type SdkInstallPhase =
  | { readonly kind: 'idle' }
  | { readonly kind: 'confirm'; readonly dir: string; readonly version: string; readonly specifier: string; readonly foundCli?: string }
  | { readonly kind: 'checking' }
  | { readonly kind: 'running' }
  | { readonly kind: 'done'; readonly rebuiltStore?: boolean }
  | { readonly kind: 'failed'; readonly exitCode: number; readonly tail: readonly string[]; readonly dir: string; readonly version: string; readonly specifier: string }
  | { readonly kind: 'pnpm-missing'; readonly dir: string; readonly version: string; readonly specifier: string }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'no-target'; readonly reason: 'no-profile' }

/** The pnpm output tail we show on failure — enough to identify the error,
 *  not enough to push the pane past OverlayAbove's height budget. */
const TAIL_LINES = 6

function manualLine(dir: string, specifier: string): string {
  return `cd ${dir} && pnpm add ${specifier}`
}

/** Detection's first line is install guidance; only its optional note belongs
 *  in the confirmation pane. */
function noteAfterGuidance(hint: string | undefined): string | undefined {
  const note = hint?.split('\n').slice(1).join('\n').trim()
  return note === undefined || note === '' ? undefined : note
}

export function SdkInstallWizard({ phase }: { phase: SdkInstallPhase }): React.ReactNode {
  const cliNote = phase.kind === 'confirm' ? noteAfterGuidance(phase.foundCli) : undefined
  return (
    <Pane color="permission">
      <Box flexDirection="column">
        <Box marginBottom={1}>
          <Text color="remember" bold>
            {t('sdk-install-title')}
          </Text>
        </Box>
        {phase.kind === 'confirm' && (
          <Box flexDirection="column">
            <Text>{t('sdk-install-confirm-what', { specifier: phase.specifier, version: phase.version })}</Text>
            <Text>{t('sdk-install-confirm-where', { dir: phase.dir })}</Text>
            <Box marginTop={1} flexDirection="column">
              <Text dimColor>{t('sdk-install-confirm-note')}</Text>
              {cliNote !== undefined && <Text dimColor>{cliNote}</Text>}
            </Box>
          </Box>
        )}
        {(phase.kind === 'checking' || phase.kind === 'running') && (
          <Box flexDirection="column">
            <LoadingState
              message={phase.kind === 'checking' ? t('sdk-install-checking') : t('sdk-install-running')}
              subtitle={phase.kind === 'running' ? t('sdk-install-running-sub') : undefined}
            />
          </Box>
        )}
        {phase.kind === 'done' && (
          <Box flexDirection="column">
            <Text>{t('sdk-install-done')}</Text>
            {phase.rebuiltStore === true && <Text dimColor>{t('sdk-install-rebuilt')}</Text>}
          </Box>
        )}
        {phase.kind === 'failed' && (
          <Box flexDirection="column">
            <Text>{t('sdk-install-failed', { code: String(phase.exitCode) })}</Text>
            <Text dimColor>{t('sdk-install-manual', { command: manualLine(phase.dir, phase.specifier) })}</Text>
            {phase.tail.slice(-TAIL_LINES).map((line, index) => (
              <Text key={index} dimColor wrap="truncate-end">{line}</Text>
            ))}
          </Box>
        )}
        {phase.kind === 'pnpm-missing' && (
          <Box flexDirection="column">
            <Text>{t('sdk-install-pnpm-missing')}</Text>
            <Text dimColor>{t('sdk-install-manual', { command: manualLine(phase.dir, phase.specifier) })}</Text>
          </Box>
        )}
        {phase.kind === 'cancelled' && <Text>{t('sdk-install-cancelled')}</Text>}
        {phase.kind === 'no-target' && (
          <Text>{t('sdk-install-no-target-no-profile')}</Text>
        )}
      </Box>
      <Text dimColor italic>
        <HintLine
          text={
            phase.kind === 'confirm' ? t('sdk-install-confirm-hint')
            : phase.kind === 'done' ? t('sdk-install-done-hint')
            : phase.kind === 'failed' ? t('sdk-install-failed-hint')
            : t('sdk-install-exit-hint')
          }
        />
      </Text>
    </Pane>
  )
}
