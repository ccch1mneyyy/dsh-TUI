import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { constants, readdirSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const projectRoot = fileURLToPath(new URL('../', import.meta.url))
const nodeCommand = process.execPath
const npmCommand = 'npm'

const isExecutable = async path => {
  try {
    await access(path, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Optional `@deepseek-ai/*` peers that the published `lib/bundle` imports. */
const bundledHostPeers = () => {
  const manifest = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8'))
  const peers = new Set(Object.entries(manifest.peerDependenciesMeta ?? {})
    .filter(([name, meta]) => meta.optional === true && name.startsWith('@deepseek-ai/'))
    .map(([name]) => name))
  const used = new Set()
  const specifier = /(?:from|import)\s*\(?\s*['"](@deepseek-ai\/[a-z0-9-]+)(?:\/[^'"]*)?['"]/g
  const scan = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) scan(path)
      else if (/\.m?js$/.test(entry.name)) {
        for (const match of readFileSync(path, 'utf8').matchAll(specifier)) if (peers.has(match[1])) used.add(match[1])
      }
    }
  }
  scan(join(projectRoot, 'lib', 'bundle'))
  if (used.size === 0) throw new Error('lib/bundle imports no DSH host package; build before running this check')
  return [...used].sort()
}

const resolveBunCommand = async () => {
  const configured = process.env.DSH_TUI_BUN_COMMAND
  if (configured) {
    if (!isAbsolute(configured) || await isExecutable(configured)) return configured
    throw new Error(`Bun executable configured by DSH_TUI_BUN_COMMAND was not found: ${configured}`)
  }

  if (process.platform !== 'win32') return 'bun'

  const pathDirectories = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  const installRoots = [process.env.BUN_INSTALL, join(homedir(), '.bun')].filter(Boolean)
  const candidates = [
    ...pathDirectories.flatMap(directory => [
      join(directory, 'bun.exe'),
      // npm's global `bun.cmd` shim delegates to this executable.
      join(directory, 'node_modules', 'bun', 'bin', 'bun.exe'),
    ]),
    ...installRoots.map(root => join(root, 'bin', 'bun.exe')),
  ]
  for (const candidate of candidates) {
    if (await isExecutable(candidate)) return candidate
  }
  return 'bun'
}

const run = (command, args, cwd) => {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error?.code === 'ENOENT') {
    throw new Error(
      `Unable to start ${command}: executable not found. Install it or ensure its executable directory is on PATH.`,
      { cause: result.error },
    )
  }
  if (result.status !== 0) {
    const output = [result.stdout, result.stderr, result.error?.message]
      .filter(Boolean)
      .join('\n')
    throw new Error(`${command} ${args.join(' ')} failed (${result.status ?? 'no exit code'}):\n${output}`)
  }
  return result.stdout
}

const temporaryRoot = await mkdtemp(join(tmpdir(), 'dsh-tui-bun-package-'))
try {
  const packOutput = run(nodeCommand, [
    join(projectRoot, 'scripts', 'with-publish-manifest.mjs'),
    npmCommand,
    'pack',
    '--json',
    '--ignore-scripts',
    '--pack-destination',
    temporaryRoot,
  ], projectRoot)
  const reports = JSON.parse(packOutput)
  const report = Array.isArray(reports) ? reports[0] : Object.values(reports)[0]
  if (report === undefined || typeof report.filename !== 'string') {
    throw new Error('npm pack did not return a tarball filename')
  }

  await writeFile(join(temporaryRoot, 'package.json'), '{"private":true,"type":"module"}\n')
  const bunCommand = await resolveBunCommand()
  // The DSH host supplies the framework packages dsh-tui declares as optional
  // peers (`npm install -g @deepseek-ai/dsh @deepseek-harness-tui/dsh-tui`).
  // Stand in for it with every optional peer the shipped bundle imports, at the
  // versions this checkout resolves, instead of relying on another
  // dependency's peer to drag them in.
  const hostFramework = bundledHostPeers().map(name => {
    const { version } = JSON.parse(readFileSync(join(projectRoot, 'node_modules', name, 'package.json'), 'utf8'))
    return `${name}@${version}`
  })
  run(bunCommand, ['add', join(temporaryRoot, report.filename), ...hostFramework], temporaryRoot)
  run(bunCommand, [
    '-e',
    [
      "await import('@deepseek-harness-tui/dsh-tui')",
      "await import('@deepseek-harness-tui/dsh-tui/extensions')",
      "await import('./node_modules/@deepseek-harness-tui/dsh-tui/node_modules/@dsh-std/manifest')",
      // The math image backend's bundled MathJax must load and typeset.
      "{ const { createTexToSvg } = await import('./node_modules/@deepseek-harness-tui/dsh-tui/node_modules/@dsh-tui-vendor/mathjax-tex-svg'); if (!createTexToSvg().convert('x^2', false).svg.startsWith('<svg')) throw new Error('MathJax bundle did not typeset') }",
    ].join(';'),
  ], temporaryRoot)

  console.log('bun package install OK (root, extensions, bundled @dsh-std runtime and MathJax bundle imported)')
} finally {
  await rm(temporaryRoot, { recursive: true, force: true })
}
