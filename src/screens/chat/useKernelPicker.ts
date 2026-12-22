import React from 'react'
import type { CustomAcpManagerHost } from '../../adapter/ports/acp-backends.js'
import type { ChannelUi } from '../../adapter/ports/channel-ui.js'
import { buildKernelCatalog, type KernelEntry, type KernelOption, type KernelStatus } from '../../components/kernelCatalog.js'
import { WORKING_GATE_NOTICES } from '../../commands.js'
import { t } from '../../i18n.js'
import type { KernelBackendId } from '../../kernelPrefs.js'
import type { ChatOverlayAction } from '../chatOverlay.js'

export function useKernelPicker({ channel, kernelVersion, kernelEntries, customAcp, launchpadShown, onProbeKernels, onSwitchBackend, canInstallSdk, dispatchOverlay }: {
  channel: ChannelUi
  kernelVersion: string | undefined
  /** The host's registry projection, in picker order (P0: the UI renders the
   *  entry list it is handed and never imports the registry). */
  kernelEntries: readonly KernelEntry[]
  /** Optional custom ACP backend manager seam (`~/.dsh-tui/acp-backends.json`). */
  customAcp?: CustomAcpManagerHost<KernelEntry>
  launchpadShown: boolean
  onProbeKernels: (() => Promise<Record<string, KernelStatus>>) | undefined
  onSwitchBackend: ((id: KernelBackendId) => void) | undefined
  /** The host wires the SDK install wizard (resolve target / start pnpm).
   *  Absent = no install path: the dim row keeps its dead-end reason. */
  canInstallSdk: boolean
  dispatchOverlay: React.Dispatch<ChatOverlayAction>
}) {
  const currentId = channel.backendCapabilities?.backendId ?? 'dsh'
  const [entries, setEntries] = React.useState<readonly KernelEntry[]>(kernelEntries)
  const entriesRef = React.useRef<readonly KernelEntry[]>(entries)
  entriesRef.current = entries
  React.useEffect(() => {
    setEntries(kernelEntries)
  }, [kernelEntries])
  const [probe, setProbe] = React.useState<Record<string, KernelStatus> | undefined>(undefined)
  const probeRequest = React.useRef<Promise<Record<string, KernelStatus>> | undefined>(undefined)
  const pendingPick = React.useRef(0)
  React.useEffect(() => () => { pendingPick.current += 1 }, [])
  const requestProbe = React.useCallback((): Promise<Record<string, KernelStatus>> | undefined => {
    if (probeRequest.current !== undefined || onProbeKernels === undefined) return probeRequest.current
    probeRequest.current = onProbeKernels().catch(() => {
      // A failed probe leaves every optional backend "not installed" rather than
      // "checking" forever; dsh needs no status (it is always available).
      return Object.fromEntries(entriesRef.current.map(entry => [entry.id, { installed: false }]))
    })
    void probeRequest.current.then(setProbe)
    return probeRequest.current
  }, [onProbeKernels])
  /** Force a fresh probe (the once-guard stays for the automatic paths): the
   *  SDK install wizard and custom ACP manager call this after changes so the
   *  picker updates without a process restart. */
  const reprobe = React.useCallback((): void => {
    probeRequest.current = undefined
    void requestProbe()
  }, [requestProbe])
  /** Reload the kernel entry list from `customAcp` and trigger a fresh probe. */
  const refresh = React.useCallback((next?: readonly KernelEntry[]): void => {
    const fresh = next ?? customAcp?.listKernelEntries()
    if (fresh !== undefined) {
      entriesRef.current = fresh
      setEntries(fresh)
    }
    reprobe()
  }, [customAcp, reprobe])
  const options = React.useMemo(() => buildKernelCatalog({
    current: currentId,
    entries,
    ...(kernelVersion === undefined ? {} : { dshVersion: kernelVersion }),
    ...(probe === undefined ? {} : { statuses: probe }),
    canInstallSdk,
  }), [currentId, entries, kernelVersion, probe, canInstallSdk])
  React.useEffect(() => {
    if (launchpadShown) void requestProbe()
  }, [launchpadShown, requestProbe])
  const currentIndex = Math.max(0, options.findIndex(option => option.current))
  const open = React.useCallback((index?: number): void => {
    pendingPick.current += 1
    void requestProbe()
    dispatchOverlay({ type: 'open', overlay: { kind: 'kernel', index: index ?? currentIndex } })
  }, [currentIndex, requestProbe, dispatchOverlay])
  const pickOption = (option: KernelOption | undefined, wasWorking = channel.working, onTransition?: () => void, requestedId?: string): void => {
    if (option === undefined) {
      channel.notify(
        requestedId !== undefined && requestedId !== ''
          ? t('kernel-unknown', { id: requestedId })
          : t('kernel-switch-unavailable'),
        { color: 'warning' },
      )
      return
    }
    if (!option.selectable) {
      if (option.installable === true) {
        // The installable row opens the wizard instead of a dead-end toast;
        // the wizard owns its own keys (Enter/Esc) from here on. It carries the
        // row's id: the surface the wizard acts on is looked up per backend at
        // open time, not assumed (Stage B / §6 item 12).
        onTransition?.()
        dispatchOverlay({
          type: 'open',
          overlay: {
            kind: 'sdk-install',
            backendId: option.id,
            ...(option.hint === undefined ? {} : { foundCli: option.hint }),
          },
        })
        return
      }
      // Detection's own guidance (how to install or upgrade) beats the bare reason.
      channel.notify(option.hint ?? (option.reasonKey === undefined ? t('kernel-switch-unavailable') : t(option.reasonKey)), { color: 'warning' })
      return
    }
    if (option.current) {
      dispatchOverlay({ type: 'close' })
      channel.notify(t('kernel-already-current'))
      return
    }
    if (onSwitchBackend === undefined) {
      channel.notify(t('kernel-switch-unavailable'), { color: 'warning' })
      return
    }
    if (wasWorking || channel.working) {
      channel.notify(t(WORKING_GATE_NOTICES.kernel), { color: 'warning' })
      return
    }
    onTransition?.()
    dispatchOverlay({ type: 'close' })
    onSwitchBackend(option.id)
  }
  const pick = (index: number): void => {
    pendingPick.current += 1
    if (options[index] !== undefined) pickOption(options[index])
  }
  const pickById = async (id: string, onTransition?: () => void): Promise<void> => {
    const generation = ++pendingPick.current
    const wasWorking = channel.working
    let option = options.find(option => option.id === id)
    if (option?.reasonKey === 'kernel-probing') {
      const statuses = await requestProbe()
      // A newer pick, opening the picker, or unmounting cancels a waiting shortcut.
      if (generation !== pendingPick.current) return
      option = buildKernelCatalog({
        current: channel.backendCapabilities?.backendId ?? 'dsh',
        entries: entriesRef.current,
        dshVersion: kernelVersion,
        statuses,
        canInstallSdk,
      }).find(option => option.id === id)
    }
    pickOption(option, wasWorking, onTransition, id)
  }
  return { currentId, entries, options, open, pick, pickById, reprobe, refresh }
}
