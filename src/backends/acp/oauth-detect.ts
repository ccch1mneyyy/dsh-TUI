/**
 * Pure read-only credential file and environment detection for built-in ACP
 * presets (`pi`, `gemini`, `qwen`, `opencode`, `agy`). Zero child processes
 * and zero network calls: malformed or missing files degrade safely to
 * `'missing'`, and unknown/custom agent keys return `'unknown'`.
 */
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type AcpAuthDetection = 'ok' | 'missing' | 'unknown'

const CREDENTIAL_KEYS = [
  'access_token',
  'refresh_token',
  'id_token',
  'accessToken',
  'refreshToken',
  'access',
  'refresh',
  'token',
  'key',
  'apiKey',
  'api_key',
] as const

const GEMINI_ENV_KEYS = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS'] as const
const QWEN_ENV_KEYS = ['OPENAI_API_KEY', 'DASHSCOPE_API_KEY', 'QWEN_API_KEY'] as const
const OPENCODE_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'OPENROUTER_API_KEY',
  'DEEPSEEK_API_KEY',
  'GROQ_API_KEY',
  'XAI_API_KEY',
  'MISTRAL_API_KEY',
  'OPENCODE_API_KEY',
  'AZURE_OPENAI_API_KEY',
  'AWS_ACCESS_KEY_ID',
] as const
const PI_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'OPENROUTER_API_KEY',
  'DEEPSEEK_API_KEY',
  'GROQ_API_KEY',
  'XAI_API_KEY',
  'MISTRAL_API_KEY',
  'CEREBRAS_API_KEY',
  'PI_API_KEY',
] as const

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function envValue(env: Readonly<Record<string, string | undefined>>, key: string): string | undefined {
  const direct = nonEmpty(env[key])
  if (direct !== undefined) return direct
  if (process.platform === 'win32') {
    const lower = key.toLowerCase()
    for (const existing of Object.getOwnPropertyNames(env)) {
      if (existing.toLowerCase() === lower) return nonEmpty(env[existing])
    }
  }
  return undefined
}

function hasAnyEnv(env: Readonly<Record<string, string | undefined>>, keys: readonly string[]): boolean {
  return keys.some(key => envValue(env, key) !== undefined)
}

function resolveHome(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const home = envValue(env, 'HOME')
  const userProfile = envValue(env, 'USERPROFILE')
  if (home !== undefined && userProfile !== undefined) {
    if (process.platform === 'win32') {
      if (home !== nonEmpty(process.env.HOME) && userProfile === nonEmpty(process.env.USERPROFILE)) return home
      return userProfile
    }
    return home
  }
  return home ?? userProfile ?? nonEmpty(homedir())
}

function resolveXdgDir(
  env: Readonly<Record<string, string | undefined>>,
  envKey: 'XDG_DATA_HOME' | 'XDG_CONFIG_HOME' | 'LOCALAPPDATA',
  home: string | undefined,
  fallbackSegments: readonly string[],
): string | undefined {
  const explicit = envValue(env, envKey)
  const realHome = nonEmpty(homedir())
  const homeRedirected = home !== undefined && realHome !== undefined && home !== realHome
  if (explicit !== undefined && !(homeRedirected && explicit === nonEmpty(process.env[envKey]))) {
    return explicit
  }
  return home === undefined ? undefined : join(home, ...fallbackSegments)
}

function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  try {
    if (!statSync(filePath).isFile()) return undefined
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

function hasCredentialFields(record: Record<string, unknown>): boolean {
  return CREDENTIAL_KEYS.some(key => nonEmpty(record[key]) !== undefined)
}

function hasOAuthCredsFile(filePath: string): boolean {
  const data = readJsonObject(filePath)
  if (data === undefined) return false
  return hasCredentialFields(data)
}

function hasProviderAuthFile(filePath: string): boolean {
  const data = readJsonObject(filePath)
  if (data === undefined) return false
  if (hasCredentialFields(data)) return true
  for (const value of Object.values(data)) {
    if (nonEmpty(value) !== undefined) return true
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      if (hasCredentialFields(value as Record<string, unknown>)) return true
    }
  }
  return false
}

function isTruthyFlag(value: string | undefined): boolean {
  return value !== undefined && /^(?:1|true|yes)$/iu.test(value.trim())
}

function detectGemini(env: Readonly<Record<string, string | undefined>>, home: string | undefined): AcpAuthDetection {
  if (hasAnyEnv(env, GEMINI_ENV_KEYS)) return 'ok'
  if (isTruthyFlag(envValue(env, 'GOOGLE_GENAI_USE_VERTEXAI'))) {
    if (envValue(env, 'GOOGLE_CLOUD_PROJECT') !== undefined || envValue(env, 'GCLOUD_PROJECT') !== undefined) return 'ok'
    const xdgConfig = resolveXdgDir(env, 'XDG_CONFIG_HOME', home, ['.config'])
    const appData = envValue(env, 'APPDATA')
    const adcCandidates = new Set<string>()
    if (xdgConfig !== undefined) adcCandidates.add(join(xdgConfig, 'gcloud', 'application_default_credentials.json'))
    if (home !== undefined) adcCandidates.add(join(home, '.config', 'gcloud', 'application_default_credentials.json'))
    if (appData !== undefined) adcCandidates.add(join(appData, 'gcloud', 'application_default_credentials.json'))
    for (const file of adcCandidates) {
      if (readJsonObject(file) !== undefined) return 'ok'
    }
  }
  const roots = new Set<string>()
  const cliHome = envValue(env, 'GEMINI_CLI_HOME')
  if (cliHome !== undefined) roots.add(cliHome)
  if (home !== undefined) roots.add(home)
  for (const root of roots) {
    if (hasOAuthCredsFile(join(root, '.gemini', 'oauth_creds.json'))) return 'ok'
    const accounts = readJsonObject(join(root, '.gemini', 'google_accounts.json'))
    if (accounts !== undefined && nonEmpty(accounts.active) !== undefined) return 'ok'
  }
  return 'missing'
}

function detectQwen(env: Readonly<Record<string, string | undefined>>, home: string | undefined): AcpAuthDetection {
  if (hasAnyEnv(env, QWEN_ENV_KEYS)) return 'ok'
  if (home !== undefined && hasOAuthCredsFile(join(home, '.qwen', 'oauth_creds.json'))) return 'ok'
  return 'missing'
}

function detectOpenCode(env: Readonly<Record<string, string | undefined>>, home: string | undefined): AcpAuthDetection {
  if (hasAnyEnv(env, OPENCODE_ENV_KEYS)) return 'ok'
  const candidates = new Set<string>()
  const xdgData = resolveXdgDir(env, 'XDG_DATA_HOME', home, ['.local', 'share'])
  const localAppData = resolveXdgDir(env, 'LOCALAPPDATA', home, ['AppData', 'Local'])
  if (xdgData !== undefined) candidates.add(join(xdgData, 'opencode', 'auth.json'))
  if (localAppData !== undefined) candidates.add(join(localAppData, 'opencode', 'auth.json'))
  if (home !== undefined) candidates.add(join(home, '.local', 'share', 'opencode', 'auth.json'))
  for (const file of candidates) {
    if (hasProviderAuthFile(file)) return 'ok'
  }
  return 'missing'
}

function detectPi(env: Readonly<Record<string, string | undefined>>, home: string | undefined): AcpAuthDetection {
  if (hasAnyEnv(env, PI_ENV_KEYS)) return 'ok'
  const piDir = envValue(env, 'PI_CODING_AGENT_DIR') ?? (home === undefined ? undefined : join(home, '.pi', 'agent'))
  if (piDir !== undefined && hasProviderAuthFile(join(piDir, 'auth.json'))) return 'ok'
  return 'missing'
}

function detectAgy(env: Readonly<Record<string, string | undefined>>, home: string | undefined): AcpAuthDetection {
  if (envValue(env, 'GEMINI_API_KEY') !== undefined) return 'ok'
  const candidates = new Set<string>()
  if (home !== undefined) {
    candidates.add(join(home, '.gemini', 'antigravity', 'oauth_creds.json'))
    candidates.add(join(home, '.gemini', 'antigravity', 'auth.json'))
    candidates.add(join(home, '.gemini', 'oauth_creds.json'))
    candidates.add(join(home, '.agy', 'auth.json'))
  }
  const xdgConfig = resolveXdgDir(env, 'XDG_CONFIG_HOME', home, ['.config'])
  const xdgData = resolveXdgDir(env, 'XDG_DATA_HOME', home, ['.local', 'share'])
  const localAppData = resolveXdgDir(env, 'LOCALAPPDATA', home, ['AppData', 'Local'])
  if (xdgConfig !== undefined) candidates.add(join(xdgConfig, 'agy', 'auth.json'))
  if (xdgData !== undefined) candidates.add(join(xdgData, 'agy', 'auth.json'))
  if (localAppData !== undefined) candidates.add(join(localAppData, 'agy', 'auth.json'))
  for (const file of candidates) {
    if (hasProviderAuthFile(file)) return 'ok'
  }
  // Native agy installations may store OAuth sessions in OS credential storage
  // outside plaintext JSON files, so absence of these files is inconclusive.
  return 'unknown'
}

/** Detect local auth readiness for built-in ACP presets without spawning any CLI. */
export function detectAcpAuth(key: string, env: Readonly<Record<string, string | undefined>> = process.env): AcpAuthDetection {
  const home = resolveHome(env)
  switch (key) {
    case 'gemini': return detectGemini(env, home)
    case 'qwen': return detectQwen(env, home)
    case 'opencode': return detectOpenCode(env, home)
    case 'pi': return detectPi(env, home)
    case 'agy': return detectAgy(env, home)
    default: return 'unknown'
  }
}
