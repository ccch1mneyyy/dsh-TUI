/**
 * Codex backend detection (docs/codex-backend-design.md §5.4): is a usable
 * `codex` installed, is it a supported version, and is there a credential
 * it could use — all without starting the app-server or touching the
 * network. Never throws.
 *
 * The credential check is cheap and conservative: an API key in the
 * environment, a `$CODEX_HOME/auth.json`, or a config that routes to a
 * provider of its own count as present; a keychain store is `unknown`.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { BackendDetection, BackendHost } from '../../agent/backend.js'
import { codexText } from './text.js'
import { CODEX_OAUTH_PROVIDER } from './auth/external-tokens.js'
import { activeProfileOf, codexChannelLaunch, fileCodexChannels, hasChannelConnection, memoryCodexChannels, type CodexChannelProfile } from './channels.js'
import type { ChannelTokenStore } from '../shared/channel-tokens.js'
import { codexVersionDrift, codexVersionSupported, MIN_CODEX_VERSION } from './contract.js'
import { errorText } from './narrow.js'
import { resolveCodexExecutable } from './rpc/binary.js'
import { normalizeEnv } from '../shared/cli-discovery.js'

/** The Codex home the app-server will use (`CODEX_HOME`, else `~/.codex`). */
export function codexHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CODEX_HOME
  return configured !== undefined && configured !== '' ? configured : join(homedir(), '.codex')
}

/** Whether a credential is visible without a network call. */
export function detectCodexAuth(env: NodeJS.ProcessEnv = process.env, options: { readonly channel?: CodexChannelProfile; readonly tokens?: ChannelTokenStore } = {}): 'ok' | 'missing' | 'unknown' {
  if (hasChannelConnection(options.channel)) {
    try { codexChannelLaunch(options.channel, options.tokens); return 'ok' } catch { return 'missing' }
  }
  if ((env.OPENAI_API_KEY ?? '') !== '' || (env.CODEX_API_KEY ?? '') !== '') return 'ok'
  const home = codexHomeDir(env)
  if (existsSync(join(home, 'auth.json'))) return 'ok'
  let config = ''
  try {
    config = readFileSync(join(home, 'config.toml'), 'utf8')
  } catch {
    config = ''
  }
  // A provider of its own (a relay, a local model) needs no OpenAI login.
  const provider = /^\s*model_provider\s*=\s*["']([^"']+)["']/mu.exec(config)?.[1]
  if (provider !== undefined && provider !== 'openai') return 'ok'
  if (/^\s*cli_auth_credentials_store\s*=\s*["'](?:keyring|auto)["']/mu.test(config)) return 'unknown'
  return 'missing'
}

export async function detectCodex(host: BackendHost & { readonly tokenStore?: ChannelTokenStore }, env: NodeJS.ProcessEnv = process.env): Promise<BackendDetection> {
  try {
    const effectiveEnv = host.env === undefined ? env : normalizeEnv(env, host.env)
    const executable = await resolveCodexExecutable(effectiveEnv, {
      ...(host.executableOverride === undefined ? {} : { executableOverride: host.executableOverride }),
      cwd: host.cwd,
    })
    if (executable === undefined) {
      return { installed: false, cliFound: false, status: 'not-installed', hint: codexText('codex-not-installed') }
    }
    const sourceMeta = {
      executablePath: executable.path,
      ...(executable.installSource === undefined ? {} : { source: executable.installSource }),
      ...(executable.offPath === undefined ? {} : { offPath: executable.offPath }),
    }
    if (executable.missing === true) {
      const diagnostic = executable.diagnostic ?? `Executable not found: ${executable.path}`
      return {
        installed: false,
        cliFound: false,
        status: 'broken',
        ...sourceMeta,
        diagnostic,
        hint: diagnostic,
      }
    }
    const version = executable.version
    if (executable.broken === true || version === undefined) {
      const diagnostic = executable.diagnostic ?? 'codex --version failed'
      return {
        installed: false,
        cliFound: true,
        status: 'broken',
        ...sourceMeta,
        diagnostic,
        hint: diagnostic,
      }
    }
    if (!codexVersionSupported(version)) {
      // `stale`: the binary is here, just older than this backend supports. The
      // picker says "too old / upgrade", not "not installed" (P0 D5-2) — the
      // knowledge stays here, where the version is actually known.
      const tooOld = codexText('codex-too-old', { version, min: MIN_CODEX_VERSION })
      return {
        installed: false,
        stale: true,
        cliFound: true,
        status: 'broken',
        ...sourceMeta,
        version,
        diagnostic: tooOld,
        hint: tooOld,
      }
    }
    const channel = activeProfileOf((host.dataDir === undefined ? memoryCodexChannels() : fileCodexChannels(host.dataDir, host.debug)).read())
    let auth = detectCodexAuth(effectiveEnv, { channel, tokens: host.tokenStore })
    if (!hasChannelConnection(channel)) {
      try { if (await host.oauthCredential?.(CODEX_OAUTH_PROVIDER)?.stored() === true) auth = 'ok' }
      catch { host.debug('codex: stored OAuth detection failed') }
    }
    const drift = codexVersionDrift(version)
    return {
      installed: true,
      cliFound: true,
      status: 'ready',
      ...sourceMeta,
      loginInSession: true,
      auth,
      version,
      ...(drift === undefined ? {} : { drift }),
      ...(auth === 'missing' ? { hint: codexText('codex-auth-missing-hint') } : {}),
    }
  } catch (error) {
    const message = errorText(error)
    host.debug(`codex: detection failed (${message})`)
    return { installed: false, status: 'broken', diagnostic: message }
  }
}
