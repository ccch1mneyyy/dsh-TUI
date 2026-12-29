/**
 * Upstream compatibility contract.
 *
 * The TUI is validated against a set of upstream prerelease lines — the
 * current primary (0.4.0-rc.2) plus older lines kept in backward
 * compatibility across the 0.3.0 prereleases, 0.2.2, 0.2.1, 0.2.0, 0.1.7, 0.1.5, 0.1.3, 0.1.2,
 * 0.1.1 and 0.1.0 release families.
 * Every official package this adapter touches is blessed here; anything
 * else must go through upstream channels or the adapter, never the UI.
 *
 * `upstreamDrift()` powers the CI gate (scripts/verify-upstream-contract.ts)
 * so a mismatched install fails in CI before it fails on a user's machine.
 * `upstreamDriftSummary()` collapses the per-package entries into the
 * single natural-language boot notice the logo header shows (see LogoV2).
 */
import { readFileSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ADAPTER_TYPE_PACKAGES, HOST_MODULES, HOST_PACKAGE, HOST_TYPE_PACKAGES } from './host-contract.js'

/** Primary validated upstream line (newest). */
export const UPSTREAM_VALIDATED_VERSION = '0.4.0-rc.2'

/**
 * Node range the primary line's host CLI requires: mirrors `engines.node` of
 * `@deepseek-ai/dsh@0.4.0-rc.2`, which refuses to start outside it. Move
 * it with {@link UPSTREAM_VALIDATED_VERSION}.
 */
export const UPSTREAM_VALIDATED_NODE_RANGE = '^24.22.3 || >=26.13.1'

/**
 * The host CLI's `engines.node` by the first release that declared it, newest
 * first, mirrored from the published `@deepseek-ai/dsh` manifests (0.2.3-alpha.2
 * onward carries the primary's range, the 0.2.2 line `>=24.9.0`, earlier
 * releases none).
 */
const UPSTREAM_HOST_NODE_RANGES: readonly (readonly [since: string, node: string])[] = [
  ['0.2.3-alpha.2', UPSTREAM_VALIDATED_NODE_RANGE],
  ['0.2.2-alpha.2', '>=24.9.0'],
]

/**
 * The `engines.node` range the host CLI at `version` declares; undefined when
 * it declares none (or the version is not an upstream prerelease). Boot and an
 * offline `/update` cannot ask the registry, so they read this to keep a
 * repair command on an engine that starts. The caller tests it with semver
 * `satisfies` (`includePrerelease`): this module stays semver-free because the
 * standalone entry's first stage imports it.
 */
export function upstreamHostNodeRange(version: string): string | undefined {
  const parsed = parseUpstreamVersion(version)
  if (parsed === undefined) return undefined
  return UPSTREAM_HOST_NODE_RANGES.find(([since]) => compareVersions(parsed, parseUpstreamVersion(since)!) >= 0)?.[1]
}

/**
 * The host CLI package whose installation `/update` aligns with the TUI.
 * Re-exported here (the literal stays in host-contract.ts) so engine planning
 * can name it without importing the host-only module.
 */
export const UPSTREAM_HOST_PACKAGE = HOST_PACKAGE

const APP_BOOT_MODULE = HOST_MODULES.find(module => module.key === 'appBoot')
if (APP_BOOT_MODULE === undefined) {
  // A broken host contract is a build-time fault, not a runtime state: the
  // gate (verify:contract) fails on the same edit. Name it instead of letting
  // a bare TypeError crash every boot.
  throw new Error('host contract: HOST_MODULES has no appBoot entry (run pnpm verify:contract)')
}

/**
 * The host-side peer whose enumerated range defines the engine line a TUI
 * release validates (`@deepseek-ai/dsh-app-boot`, lockstep with the CLI).
 * Derived from the host contract: the literal lives only in host-contract.ts.
 */
export const UPSTREAM_HOST_PEER_PACKAGE = APP_BOOT_MODULE.specifier

/**
 * Explicitly supported upstream prerelease lines, oldest first.
 *
 * 0.4.0-rc.2 = primary continuous-CI line (a release-train republish with
 * no adapter-facing seam moves: new text files created through `write` /
 * `apply_patch` / `ctx.fs.writeText` default to 0644 on POSIX subject to the
 * host umask while `writeBytes` stays 0600; Web-client turn-tail, layout and
 * sidebar updates and CI/test tooling change; framework packages, the Node
 * range, pi-ai 1.11.0 and the host/base/web-app patch surfaces are unchanged;
 * 0.4.0-rc.1 = previous 0.4.0 line (the first 0.4.0 release
 * candidate: `agents.create` starts only empty Sessions and seeded forks
 * move to `sessionData.create` + `agents.createFromData`; workspace storage
 * v3 removes `Workspace.path`/`status()` in favour of the default
 * environment's main directory; `MessageSourceMap` declarations move to
 * `@deepseek-ai/dsh-llm/types`; profiles gain `runtimeVersion`/
 * `telemetryModeEnv` and `readProfilePatches` a warning sink;
 * framework packages move to cordis 4.3.0, schemastery 3.21.0, loader 1.3.0,
 * timer 1.4.0 and cosmokit 1.11.0, with pi-ai 1.11.0; the retired
 * `tool-ralph`, `tool-workflow` and `workflow-ptc` packages leave the host
 * tree; every adapter seam degrades on older hosts by shape detection);
 * 0.3.0-rc.5 = previous 0.3.0 line (the fifth 0.3.0 release
 * candidate: pwsh accepts an omitted `description` for execution and replay
 * while the model schema still requires it, and the Web terminal card keeps
 * a shell result moved to a background job generic instead of reporting it
 * as done; no adapter-facing seam moves);
 * 0.3.0-rc.4 = previous 0.3.0 prerelease (the fourth release candidate:
 * bash accepts an omitted `description` for execution and replay while the
 * model schema still requires it, and the Web terminal card renders the
 * omission; no adapter-facing seam moves);
 * 0.3.0-rc.3 = previous 0.3.0 prerelease (the third release candidate:
 * the blocking-question deadline protocol, CUA first-use/approval timeout
 * and pointer overlays, optional working-directory context and native
 * tool-root `allow` filtering land, the shipped chat presets add those two
 * rows, and the framework packages move to their 4.2.1/3.20.1/1.2.1/1.3.1
 * /1.10.1 patch releases; no adapter-facing seam moves);
 * 0.3.0-rc.2 = earlier 0.3.0 release candidate (the second 0.3.0 release
 * candidate: Computer use moves from the retired `dsh-cua-bundle` into the
 * built-in `ui-cua` profile setting and `app-boot` migrates selected profiles
 * at load; `agent-loop` ignores the deprecated `agents` config, warning only
 * on non-empty values; `dsh-base` and the TUI's dependency source changes are
 * comments/logging only except the app-boot profile migration, whose `boot`
 * source is unchanged — its snapshot moves because `yaml` is now imported
 * instead of bundled; none of the surfaces this adapter reads move);
 * 0.3.0-rc.1 = previous 0.3.0 prerelease (the first 0.3.0 release
 * candidate: the framework packages leave their alpha builds — cordis 4.2.0,
 * schemastery 3.20.0 — and the experimental `client-ui-rewind` bundle with its
 * `rewind` Remote is removed; none of the surfaces this adapter reads move);
 * 0.3.0-alpha.1 = previous 0.3.0 prerelease (the renumbered 0.2.3 train:
 * `dsh-session` splits into the `dsh-session` library and the
 * `dsh-session-store` plugin, Sessions are built from `ctx.sessionData`
 * (`dsh-session-data`) whose State Map now owns projection state, agent-loop
 * drops its factory methods and the declarative `agents` config in favour of
 * `ctx.agents`, the tool executors become root tool registries, and the host
 * CLI requires Node ^24.22.3 || >=26.13.1; resolved pi-ai provider profiles
 * (`ResolvedPiAiProviderProfile`) omit the former required
 * `requestImageMaxBytes` field in favour of optional `maxImageBytes`, which
 * the TUI profile carries alongside the legacy spelling for ≤0.2.2 hosts);
 * 0.2.2-rc.5 = previous 0.2.2 prerelease (dsh-base stops pinning
 * `web.searchProvider`, so dsh-web selects per model provider route — legacy
 * Messages search on a DeepSeek model route, the Search API elsewhere — and
 * `WebSearchRequest` gains an optional `llmProvider`; the host lib files this
 * adapter reproduces are byte-identical to rc.3, and the web-app patch is
 * unchanged, so only the base patch surface moves);
 * 0.2.2-rc.4 = previous 0.2.2 prerelease (dsh-llm adds the `CONTENT_REFUSED`
 * finish code for a DeepSeek `refusal` stop reason in place of
 * `MALFORMED_RESPONSE`; the TUI classifies turns by `reason.kind`, not by
 * finish code, so no adapter change);
 * 0.2.2-rc.3 = earlier 0.2.2 line (a release-train republish: the
 * published code is identical to rc.2 apart from the web-only
 * deepseek-chat-import bundle and one Cordis API catalog entry, so the
 * replica and patch surfaces are unchanged);
 * 0.2.2-rc.2 = earlier 0.2.2 prerelease (AgentTeam moved into dsh-base
 * with a per-session switch and named subagents, account notifications
 * replaced the bonus API, DeepSeek Search/Fetch split their settings);
 * 0.2.2-rc.1 = earlier 0.2.2 prerelease (the model-selection projection,
 * Agent.model seam and PromptPresentation split land there); 0.2.1-rc.5 =
 * previous family still source-checked where CI covers it; 0.2.1-rc.4/rc.3/rc.2 = earlier
 * prereleases of the same family (published code compared with the primary);
 * 0.2.0-rc.2/rc.1 = previous family (mapped compatibility);
 * 0.1.7-rc.2/rc.1 = previous family (mapped compatibility);
 * 0.1.5-rc.1/alpha.2/alpha.1 = mapped
 * compatibility lines (source-checked when the primary line moves);
 * 0.1.3-alpha.2 = compatibility line (the only 0.1.3 build on npm);
 * 0.1.2-rc.1 = previous family (full CI coverage); 0.1.2-alpha.3–alpha.5 =
 * mapped compatibility lines; 0.1.1-rc.1/rc.2 = compatibility lines
 * (install- and type-level compatibility); 0.1.0-rc.7/rc.8 = full CI
 * coverage; 0.1.0-rc.6 = legacy line (install- and type-level
 * compatibility, feature surface may lack later additions — new features
 * must degrade gracefully there).
 * The peer range in package.json is deliberately wider than this list: an
 * install on an older or newer line is allowed but reports drift at boot.
 */
export const UPSTREAM_VALIDATED_VERSIONS = [
  '0.1.0-rc.6',
  '0.1.0-rc.7',
  '0.1.0-rc.8',
  '0.1.1-rc.1',
  '0.1.1-rc.2',
  '0.1.2-alpha.3',
  '0.1.2-alpha.4',
  '0.1.2-alpha.5',
  '0.1.2-rc.1',
  '0.1.3-alpha.2',
  '0.1.5-alpha.1',
  '0.1.5-alpha.2',
  '0.1.5-rc.1',
  '0.1.7-rc.1',
  '0.1.7-rc.2',
  '0.2.0-rc.1',
  '0.2.0-rc.2',
  '0.2.1-rc.2',
  '0.2.1-rc.3',
  '0.2.1-rc.4',
  '0.2.1-rc.5',
  '0.2.2-rc.1',
  '0.2.2-rc.2',
  '0.2.2-rc.3',
  '0.2.2-rc.4',
  '0.2.2-rc.5',
  '0.3.0-alpha.1',
  '0.3.0-rc.1',
  '0.3.0-rc.2',
  '0.3.0-rc.3',
  '0.3.0-rc.4',
  '0.3.0-rc.5',
  '0.4.0-rc.1',
  '0.4.0-rc.2',
] as const

/**
 * Framework packages version on their own lines; the contract validates
 * their MAJOR (breaking surface), not the harness prerelease number.
 */
export const UPSTREAM_FRAMEWORK_MAJORS: Record<string, number> = {
  '@deepseek-ai/cordis': 4,
  '@deepseek-ai/schemastery': 3,
}

/** Official packages the adapter consumes at runtime or as types. */
export const UPSTREAM_BLESSED_PACKAGES = [
  '@deepseek-ai/cordis',
  '@deepseek-ai/schemastery',
  '@deepseek-ai/dsh-agent',
  '@deepseek-ai/dsh-agent-instructions',
  '@deepseek-ai/dsh-agent-preset-registry',
  '@deepseek-ai/dsh-atomic-write',
  '@deepseek-ai/dsh-ptc-runtime-node',
  '@deepseek-ai/dsh-commands',
  '@deepseek-ai/dsh-cordis-host-runner',
  '@deepseek-ai/dsh-deepseek-account',
  '@deepseek-ai/dsh-host-webserver',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-llm-pi-ai',
  '@deepseek-ai/dsh-persona',
  '@deepseek-ai/dsh-scope',
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-session-persistence-jsonl',
  '@deepseek-ai/dsh-session-data',
  '@deepseek-ai/dsh-session-store',
  '@deepseek-ai/dsh-settings',
  '@deepseek-ai/dsh-skill',
  '@deepseek-ai/dsh-storage',
  '@deepseek-ai/dsh-storage-domain',
  '@deepseek-ai/dsh-storage-json',
  '@deepseek-ai/dsh-workspace',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-system-prompt',
  '@deepseek-ai/dsh-terminal',
  '@deepseek-ai/dsh-terminal-bash',
  '@deepseek-ai/dsh-tool-ask-user',
  '@deepseek-ai/dsh-tool-bash-persistent',
  '@deepseek-ai/dsh-tool-cordis',
  '@deepseek-ai/dsh-tool-subagent',
  '@deepseek-ai/dsh-user-approval',
  '@deepseek-ai/dsh-user-questions',
  // The packages the standalone entry's host boot takes types from
  // (./host-contract.ts; loaded from the host by realpath).
  ...HOST_TYPE_PACKAGES,
  // The packages the adapter takes types from for host services it reaches
  // through `ctx` (./host-contract.ts; the host CLI supplies them).
  ...ADAPTER_TYPE_PACKAGES,
] as const

export interface UpstreamDriftEntry {
  package: string
  installed: string | undefined
  validated: string
}

// These capabilities are loaded dynamically and did not exist on every
// supported host line. Their absence is valid at runtime, not in the CI tree.
const OPTIONAL_RUNTIME_PACKAGES = new Set<string>([
  '@deepseek-ai/dsh-agent-preset-registry',
  '@deepseek-ai/dsh-ptc-runtime-node',
  '@deepseek-ai/dsh-deepseek-account',
  '@deepseek-ai/dsh-host-webserver',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-session-persistence-jsonl',
  // The Session class and Session data moved out of dsh-session at
  // 0.2.3-alpha.3; older lines have neither package, and the migration
  // sessionizer only imports them when dsh-session lacks Session.create.
  '@deepseek-ai/dsh-session-data',
  '@deepseek-ai/dsh-session-store',
  // Never resolved from this package at run time: the standalone entry loads
  // them from the installed dsh by realpath (./host-dsh.ts), and a profile
  // has no copy of them (peers are not auto-installed there).
  ...HOST_TYPE_PACKAGES,
  // Same reason, a different route: these are reached through `ctx` inside a
  // booted profile, where the package the dsh CLI ships resolves through the
  // loader. The consumer answers with a degradation notice when it is absent.
  ...ADAPTER_TYPE_PACKAGES,
])

/** Supported upstream prerelease channels in ascending precedence order. */
export type UpstreamPrereleaseChannel = 'alpha' | 'beta' | 'rc'

/** A parsed upstream prerelease version, e.g. `0.1.2-alpha.1` → `[0, 1, 2, 'alpha', 1]`. */
export type UpstreamVersionTuple = readonly [number, number, number, UpstreamPrereleaseChannel, number]

/** Parse an upstream prerelease version; undefined when unparseable. */
export function parseUpstreamVersion(version: string | undefined): UpstreamVersionTuple | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)-(alpha|beta|rc)\.(\d+)$/u.exec(version ?? '')
  return match === null
    ? undefined
    : [Number(match[1]), Number(match[2]), Number(match[3]), match[4] as UpstreamPrereleaseChannel, Number(match[5])]
}

/** Order two parsed versions: negative/positive/zero as a `<`/`>`/`=`. */
export function compareVersions(a: UpstreamVersionTuple, b: UpstreamVersionTuple): number {
  for (const index of [0, 1, 2] as const) {
    if (a[index] > b[index]) return 1
    if (a[index] < b[index]) return -1
  }
  const channelRank: Record<UpstreamPrereleaseChannel, number> = { alpha: 0, beta: 1, rc: 2 }
  const channelOrder = channelRank[a[3]] - channelRank[b[3]]
  return channelOrder !== 0 ? channelOrder : a[4] - b[4]
}

/** Collapse validated versions into per-release and per-channel groups. */
function validatedLinesLabel(): string {
  const groups: { release: string; channel: UpstreamPrereleaseChannel; numbers: number[] }[] = []
  for (const version of UPSTREAM_VALIDATED_VERSIONS) {
    const [major, minor, patch, channel, number] = parseUpstreamVersion(version)!
    const release = `${major}.${minor}.${patch}`
    let group = groups.find(candidate => candidate.release === release && candidate.channel === channel)
    if (group === undefined) {
      group = { release, channel, numbers: [] }
      groups.push(group)
    }
    group.numbers.push(number)
  }
  return groups.map(({ release, channel, numbers }) => `${release}-${channel}.${numbers.join('/')}`).join(', ')
}

/** Human-readable summary of the exact validated prerelease lines. */
export const UPSTREAM_VALIDATED_LABEL = `${UPSTREAM_VALIDATED_VERSION} (${validatedLinesLabel()})`

function resolvePackageJson(packageName: string): string | undefined {
  try {
    const path = import.meta.resolve(`${packageName}/package.json`)
    return path.startsWith('file:') ? fileURLToPath(path) : path
  } catch {
    return undefined
  }
}

let cachedVersions: Record<string, string | undefined> | undefined
export function installedUpstreamVersions(): Record<string, string | undefined> {
  // Package manifests do not change mid-process; memoize so per-call gates
  // (e.g. the command-images line check) stay cheap. Frozen so callers can
  // never corrupt the shared cache.
  if (cachedVersions !== undefined) return cachedVersions
  const result: Record<string, string | undefined> = {}
  for (const packageName of UPSTREAM_BLESSED_PACKAGES) {
    let version: string | undefined
    const path = resolvePackageJson(packageName)
    if (path !== undefined) {
      try {
        const manifest = JSON.parse(readFileSync(path, 'utf8')) as { version?: string }
        version = manifest.version
      } catch {
        version = undefined
      }
    }
    result[packageName] = version
  }
  cachedVersions = Object.freeze(result)
  return cachedVersions
}

/**
 * The installed upstream version of one blessed package, parsed; undefined
 * when missing or not on a supported `x.y.z-(alpha|beta|rc).n` line. Feature gates
 * compare this against the line a behavior was introduced on, so the
 * adapter degrades on older installs instead of calling APIs they do not
 * have.
 */
export function installedUpstreamVersion(packageName: string): UpstreamVersionTuple | undefined {
  return parseUpstreamVersion(installedUpstreamVersions()[packageName])
}

/**
 * 内核（dsh）版本的铭牌来源（第七版：落地页右下角双版本号）。
 *
 * 真实来源两级，都不造假：
 * 1. **宿主 CLI** `@deepseek-ai/dsh` 的 package.json——TUI 作为插件跑在 dsh
 *    宿主进程里时它一定可解析（`bin/dsh-tui.js` 委托 `dsh --profile` 启动）；
 *    孤立回归/源码 checkout 里解析不到就落到第 2 级。
 * 2. **内核线包** `@deepseek-ai/dsh-agent`（与内核同线发版、由本仓直接依赖，
 *    `installedUpstreamVersions` 的既有清单成员）的已装版本——它就是
 *    upstreamDriftSummary 用来判定「内核在不在验证线」的同一份数据。
 *
 * 两级都读不到 → undefined（调用方只画 TUI 版本，不编造）。
 */
export function installedKernelVersion(): string | undefined {
  try {
    const hostManifest = JSON.parse(readFileSync(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh/package.json')), 'utf8')) as { version?: unknown }
    if (typeof hostManifest.version === 'string' && hostManifest.version !== '') return hostManifest.version
  } catch {
    // 宿主包不在解析半径内（孤立测试/源码运行）——落到内核线包。
  }
  return installedUpstreamVersions()['@deepseek-ai/dsh-agent']
}

/**
 * 已装宿主（`@deepseek-ai/dsh`）包的真实目录；源码 checkout（宿主不是本包
 * 依赖）下为 undefined。
 *
 * `/update` 只在「本进程启动的宿主」和 PATH 都给不出目录时用它做最后回退：
 * profile 副本的 `node_modules/@deepseek-ai/dsh` 是模块回退链接，可能指向另一
 * 个安装（例如旧 npx 缓存，issue #2028），不能当作当前引擎的唯一真源。拿到
 * 目录后仍由 `src/updateHost.ts` 的 `detectHostInstall` 判定安装布局。
 */
export function installedKernelPackageDir(): string | undefined {
  try {
    return realpathSync(dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh/package.json'))))
  } catch {
    return undefined
  }
}

/**
 * Whether the installed version of `packageName` is at or beyond `minimum`
 * (a literal like `'0.1.0-rc.8'`). Unparseable or older installs return
 * false so features introduced on the minimum line degrade gracefully.
 */
export function installedMeetsVersion(packageName: string, minimum: string): boolean {
  const installed = installedUpstreamVersion(packageName)
  const floor = parseUpstreamVersion(minimum)
  if (installed === undefined || floor === undefined) return false
  return compareVersions(installed, floor) >= 0
}

/**
 * The distinct installed prerelease versions across the blessed harness
 * packages (framework packages excluded). One entry = coherent install;
 * several = a mixed tree, which the per-package drift check cannot see.
 * Empty when nothing (or no harness package) is installed.
 */
export function installedUpstreamLines(
  installedVersions: Readonly<Record<string, string | undefined>> = installedUpstreamVersions(),
): string[] {
  const lines = new Set<string>()
  for (const packageName of UPSTREAM_BLESSED_PACKAGES) {
    if (UPSTREAM_FRAMEWORK_MAJORS[packageName] !== undefined) continue
    const version = installedVersions[packageName]
    if (version !== undefined && parseUpstreamVersion(version) !== undefined) lines.add(version)
  }
  return [...lines].sort((a, b) => compareVersions(parseUpstreamVersion(a)!, parseUpstreamVersion(b)!))
}

/**
 * Report every blessed package whose installed version is NOT one of the
 * validated release lines. Empty array = the running install matches the
 * contract.
 */
export function upstreamDrift(
  installedVersions: Readonly<Record<string, string | undefined>> = installedUpstreamVersions(),
): UpstreamDriftEntry[] {
  const validated = new Set<string>(UPSTREAM_VALIDATED_VERSIONS)
  const drift: UpstreamDriftEntry[] = []
  for (const [packageName, installed] of Object.entries(installedVersions)) {
    const expected = UPSTREAM_BLESSED_PACKAGES.includes(packageName as never)
    if (!expected) continue
    let matches: boolean
    const frameworkMajor = UPSTREAM_FRAMEWORK_MAJORS[packageName]
    if (frameworkMajor !== undefined) {
      const installedMajor = Number((installed ?? '').split('.')[0])
      matches = installedMajor === frameworkMajor
    } else {
      matches = installed !== undefined && validated.has(installed)
    }
    if (!matches) {
      drift.push({
        package: packageName,
        installed,
        validated: frameworkMajor !== undefined ? `major ${frameworkMajor}` : UPSTREAM_VALIDATED_LABEL,
      })
    }
  }
  return drift
}

/**
 * Classification of a drifted install for the one-line boot notice:
 * `newer` / `older` — every drifted harness package sits on a single
 * parseable version off one end of the validated window; `mixed` — several
 * distinct versions coexist (unstable tree); `broken` — something is
 * missing or unparseable and wording cannot get more specific.
 */
export type UpstreamDriftKind = 'newer' | 'older' | 'mixed' | 'broken'

/** Merged drift verdict consumed by the logo header notice (LogoV2). */
export interface UpstreamDriftSummary {
  kind: UpstreamDriftKind
  /** Distinct installed versions among drifted packages ('missing' for absent ones). */
  versions: string[]
}

/**
 * Collapse {@link upstreamDrift} into a single summary for the boot notice:
 * undefined when the install matches the contract. Only harness prerelease packages
 * decide newer/older/mixed; a framework-only drift (e.g. a cordis major
 * bump) reports `broken`, since its version line is not comparable.
 */
export function upstreamDriftSummary(
  installedVersions: Readonly<Record<string, string | undefined>> = installedUpstreamVersions(),
): UpstreamDriftSummary | undefined {
  const installedLines = installedUpstreamLines(installedVersions)
  if (installedLines.length > 1) return { kind: 'mixed', versions: installedLines }
  const drift = upstreamDrift(installedVersions).filter(entry =>
    entry.installed !== undefined || !OPTIONAL_RUNTIME_PACKAGES.has(entry.package))
  if (drift.length === 0) return undefined
  const harness = drift.filter(entry => UPSTREAM_FRAMEWORK_MAJORS[entry.package] === undefined)
  const versions = [...new Set(drift.map(entry => entry.installed ?? 'missing'))]
  if (harness.some(entry => entry.installed === undefined)) {
    return { kind: 'broken', versions }
  }
  const harnessVersions = [...new Set(harness.map(entry => entry.installed!))]
  if (harnessVersions.length > 1) {
    return { kind: 'mixed', versions }
  }
  const installed = parseUpstreamVersion(harnessVersions[0] ?? '')
  const validated = parseUpstreamVersion(UPSTREAM_VALIDATED_VERSION)!
  if (installed === undefined) {
    return { kind: 'broken', versions }
  }
  const order = compareVersions(installed, validated)
  if (order > 0) return { kind: 'newer', versions }
  if (order < 0) return { kind: 'older', versions }
  // Identical to the primary validated version — cannot happen (it would
  // not be drift); report broken rather than staying silent.
  return { kind: 'broken', versions }
}
