import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { collectAdapterDiagnostics } from '../../adapter/kernel/diagnostics.js'
import { readGrantStore } from '../../adapter/standard/grants.js'
import type { AdapterRuntimeOptions } from '../../adapter/kernel/runtime.js'
import { fetchBalance } from '../../deepseekBalance.js'
import { t } from '../../i18n.js'
import { credentialRefDeclared, dshHomeDir } from '../../utils/credentials.js'
import { homeDir } from '../../utils/paths.js'
import { sessionsRoots } from '../compat/index.js'
import { snapshotLiveSessionEvents } from '../compat/liveSession.js'
import { getHostGrantStore } from '../host-grants.js'
import { getHostFacade } from '../plugin-host.js'
import { pluginDeclarationOf } from '../plugin-declaration.js'
import { isExtraBundle, pluginManagerOf, localizedPluginText } from '../plugin-manager.js'
import { pluginReport } from '../plugins-info.js'
import { TUI_EXPERIMENTAL_BUNDLES } from '../experimental-bundles.js'
import { cleanScalarText } from '../sanitize.js'
import { registeredTools } from '../tool-scope.js'
import type { PluginPanelBundle } from '../../adapter/ports/channel-ui.js'
import type { ChannelOwner } from './owner.js'
import { toolResultText } from './transcript.js'

/** Local reports and filesystem actions, fenced to the originating binding. */
export function createReportActions(ctx: Context, deps: {
  owner: Pick<ChannelOwner, 'current'>
  capture(): { readonly agent: Agent; readonly generation: number }
  current(capture: { readonly agent: Agent; readonly generation: number }): boolean
  cwd(): string
  model(): string
  provider(): string
  contextWindow(): number | undefined
  sessionTitle(): string
  runtime: AdapterRuntimeOptions
  grantStore(): ReturnType<typeof readGrantStore>
}) {
  const current = (capture: ReturnType<typeof deps.capture>): boolean => deps.owner.current() && deps.current(capture)

  const balanceInfo = async () => {
    const capture = deps.capture()
    const credentials = ctx.get('credentials') as { resolve(ref: string): Promise<{ value: string } | undefined> } | undefined
    let apiKey = ''
    if (credentials) {
      try { apiKey = (await credentials.resolve('DEEPSEEK_API_KEY'))?.value ?? '' } catch { /* env fallback */ }
    }
    if (!current(capture)) return { ok: false as const, reason: 'network' as const }
    return fetchBalance(apiKey || process.env.DEEPSEEK_API_KEY || '')
  }

  const mcpStatus = (): string[] => {
    const runtime = ctx.get('tools') as {
      schemas?(scope?: unknown): readonly { name: string }[]
      getAll?(scope?: unknown): readonly { name: string }[]
    } | undefined
    const listed = (): readonly { name: string }[] => {
      if (typeof runtime?.schemas === 'function') return runtime.schemas()
      // 0.2.3+ reads the registrations, which a PTC root binds instead of
      // listing; without that read, the entries of the root the unscoped
      // context selects (a throw while none is selected lists nothing).
      try { return registeredTools(runtime) ?? runtime?.getAll?.() ?? [] } catch { return [] }
    }
    const byServer = new Map<string, string[]>()
    for (const schema of listed()) {
      const match = schema.name.match(/^mcp__([a-z0-9-]+)__(.+)$/)
      if (!match) continue
      const tools = byServer.get(match[1]) ?? []
      tools.push(match[2])
      byServer.set(match[1], tools)
    }
    if (byServer.size === 0) return [
      t('mcp-none-configured'), t('mcp-insert-hint'), '  - insert:',
      '      - id: mcp-context7', "        name: '@deepseek-ai/dsh-mcp-client'",
      '        config: { transport: stdio, serverName: context7, command: npx, args: ["-y", "@upstash/context7-mcp"] }',
      t('mcp-readme-hint'),
    ]
    return [...byServer].map(([server, tools]) => t('mcp-server-tools', { server, count: tools.length, tools: tools.join(', ') }))
  }

  const firstTextOf = (content: readonly unknown[] | undefined): string => {
    for (const block of content ?? []) {
      if (block === null || typeof block !== 'object') continue
      const record = block as { type?: unknown; text?: unknown }
      if (record.type === 'text' && typeof record.text === 'string') return record.text.trim()
    }
    return ''
  }
  const exportSession = (): string | null => {
    const capture = deps.capture()
    const agent = capture.agent
    const parts = [t('export-title'), '', t('export-time', { time: new Date().toLocaleString() }),
      t('export-model', { model: deps.model() }), t('export-session', { id: agent.id }), t('export-dir', { cwd: deps.cwd() }), '']
    for (const event of snapshotLiveSessionEvents(agent.session)) {
      switch (event.type) {
        case 'user/message': {
          if (event.data.source.kind !== 'user') break
          const text = firstTextOf(event.data.content)
          if (text) parts.push(`${t('export-user-section')}\n\n${text}\n`)
          break
        }
        case 'assistant/message':
          for (const block of event.data.message.content) {
            if (block.type === 'reasoning' && block.text) parts.push(`${t('export-thinking-section')}\n\n${block.text}\n`)
            else if (block.type === 'text' && block.text) parts.push(`${t('export-assistant-section')}\n\n${block.text}\n`)
          }
          break
        case 'tool/call': parts.push(`${t('export-tool-section', { name: event.data.name })}\n\n\`\`\`json\n${event.data.arguments}\n\`\`\`\n`); break
        case 'tool/result': {
          const text = toolResultText(event)
          if (text) parts.push(`${t('export-result-section')}\n\n\`\`\`\n${text}\n\`\`\`\n`)
          break
        }
      }
    }
    if (!current(capture)) return null
    try {
      const target = join(deps.cwd(), `dsh-tui-export-${Date.now()}.md`)
      writeFileSync(target, parts.join('\n'), 'utf8')
      return current(capture) ? target : null
    } catch { return null }
  }

  const initWorkspace = (): string | 'exists' | null => {
    const capture = deps.capture()
    const target = join(deps.cwd(), 'AGENTS.md')
    if (!current(capture)) return null
    if (existsSync(target)) return 'exists'
    const template = ['# AGENTS.md', '', t('agentsmd-project'), '', t('agentsmd-project-body'), '', t('agentsmd-conventions'), '', t('agentsmd-convention-read'), t('agentsmd-convention-style'), ''].join('\n')
    try {
      writeFileSync(target, template, 'utf8')
      return current(capture) ? target : null
    } catch { return null }
  }

  const doctorInfo = (): string[] => {
    const lines = [
      `Node ${process.version} · ${process.platform} ${process.arch}`,
      // Same predicate as the launcher's doctor (bin/dsh-tui.js): dsh resolves
      // credential-store refs into the session at launch, so an environment-only
      // check reports a working key as missing. The two doctors must not diverge.
      t('doctor-api-key', {
        state: process.env.DEEPSEEK_API_KEY
          ? t('doctor-key-configured-env')
          : credentialRefDeclared('DEEPSEEK_API_KEY')
            ? t('doctor-key-configured-store')
            : t('doctor-key-missing'),
      }),
      t('doctor-model', { model: deps.model(), provider: deps.provider() }),
      t('doctor-cwd', { cwd: deps.cwd() }),
      t('doctor-context-window', { window: deps.contextWindow() ?? t('doctor-unknown') }),
      `${t('doctor-session', { id: deps.capture().agent.id })}${deps.sessionTitle() ? ` · ${deps.sessionTitle()}` : ''}`,
    ]
    // The same two config candidates as the launcher's doctor, resolved the same
    // way. `~/.dsh-tui/cordis.yml` is the bare-composition root config
    // (`dsh --config cordis.yml`): a profile install does not use it and nothing
    // reads it, so its absence is normal — list it only when the user kept one.
    // The profile patch hangs off `$DSH_HOME ?? ~/.dsh` plus the launcher's own
    // profile name; a hardcoded `~/.dsh` named a different file whenever
    // `DSH_HOME` was set. The two doctors must not diverge.
    const legacyConfig = join(homeDir(), '.dsh-tui/cordis.yml')
    if (existsSync(legacyConfig)) lines.push(t('doctor-config', { candidate: legacyConfig, state: '✓' }))
    const profileConfig = join(dshHomeDir(), 'profiles', 'dsh-tui', 'cordis.patch.yml')
    lines.push(t('doctor-config', { candidate: profileConfig, state: existsSync(profileConfig) ? '✓' : t('doctor-config-missing') }))
    for (const dir of sessionsRoots()) lines.push(t('doctor-storage', { dir, state: existsSync(dir) ? '✓' : t('doctor-storage-uninit') }))
    const pluginHost = ctx.get('tuiPluginHost')
    lines.push(t('doctor-plugin-generation', { id: pluginHost?.generationId ?? t('doctor-plugin-host-missing') }))
    const violations = pluginHost?.selfCheck()
    lines.push(t('doctor-plugin-registry', { state: violations === undefined ? t('doctor-plugin-host-missing') : violations.length === 0 ? '✓' : `✗ ${violations.length}` }))
    const facade = getHostFacade(pluginHost)
    if (!facade) lines.push('Adapter kernel (P2): HostFacade unavailable')
    else {
      const diagnostics = collectAdapterDiagnostics(deps.runtime, facade.descriptor.snapshot(), getHostGrantStore(pluginHost)?.knownPermissions() ?? [])
      lines.push(`Adapter kernel (P2): mode=${diagnostics.runtime.mode} · contracts=${diagnostics.descriptor.contracts.length} · permissions=${diagnostics.permissions.length}`)
    }
    return lines
  }

  const pluginsInfo = async (args: string): Promise<string[]> => {
    const host = ctx.get('tuiPluginHost')
    // The profile plugin service is host-provided and optional (#183): the
    // report answers with the diagnostics plus a reason when it is absent.
    return pluginReport(args, {
      grants: getHostGrantStore(host) ?? deps.grantStore(),
      host: host?.describe(),
      declaration: packageName => pluginDeclarationOf(ctx, packageName),
    }, pluginManagerOf(ctx))
  }

  const experimentalOrder = new Map(TUI_EXPERIMENTAL_BUNDLES.map((entry, index) => [entry.name, index]))

  const pluginPanelBundles = async (): Promise<readonly PluginPanelBundle[]> => {
    const manager = pluginManagerOf(ctx)
    if (manager === undefined) return []
    const bundles = await manager.listBundles()
    const projected = bundles.map(bundle => {
      const isExtra = isExtraBundle(bundle)
      const isExperimental = !isExtra && bundle.optional && !bundle.installed && experimentalOrder.has(bundle.name)
      const group: PluginPanelBundle['group'] = isExtra ? 'extra' : isExperimental ? 'experimental' : 'base'
      return {
        name: cleanScalarText(bundle.name, 256),
        title: cleanScalarText(localizedPluginText(bundle, bundle.name), 200),
        version: bundle.version === undefined ? undefined : cleanScalarText(bundle.version, 64),
        enabled: bundle.enabled,
        installed: bundle.installed,
        removable: bundle.removable,
        optional: bundle.optional,
        readOnlyReason: bundle.readOnlyReason === undefined ? undefined : cleanScalarText(bundle.readOnlyReason, 200),
        error: bundle.error === undefined ? undefined : { code: cleanScalarText(bundle.error.code, 100) },
        group,
        rows: bundle.rows.length,
        overrides: bundle.overrides.length,
      }
    })
    // Keep experimental entries in the TUI's curated product order, matching `/plugin list`.
    const rank = (b: PluginPanelBundle): number => experimentalOrder.get(b.name) ?? 0
    const sortedExperimental = projected
      .filter(b => b.group === 'experimental')
      .sort((a, b) => rank(a) - rank(b))
    let expIndex = 0
    return projected.map(b => b.group === 'experimental' ? sortedExperimental[expIndex++]! : b)
  }

  return { balanceInfo, mcpStatus, exportSession, initWorkspace, doctorInfo, pluginsInfo, pluginPanelBundles }
}
