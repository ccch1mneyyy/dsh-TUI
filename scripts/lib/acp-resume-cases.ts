import assert from 'node:assert/strict'
import { execFileSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resumeTargetFromArgv } from '../../src/sessionHistory.js'

/** Reference argv rules, not a cmd interpreter: environment expansion and
 * PowerShell are outside this model. See Microsoft's "Parsing C command-line
 * arguments". Native cmd below also exercises an npm-style .cmd forwarder. */
function windowsArgv(line: string): string[] {
  const args: string[] = []
  let index = 0
  while (index < line.length) {
    while (/[ \t]/u.test(line[index] ?? '')) index += 1
    if (index === line.length) break
    let value = ''
    let quoted = false
    while (index < line.length && (quoted || !/[ \t]/u.test(line[index]!))) {
      let slashes = 0
      while (line[index] === '\\') { slashes += 1; index += 1 }
      if (line[index] === '"') {
        value += '\\'.repeat(Math.floor(slashes / 2))
        if (slashes % 2 !== 0) value += '"'
        else if (quoted && line[index + 1] === '"') { value += '"'; index += 1 }
        else quoted = !quoted
      } else {
        value += '\\'.repeat(slashes)
        if (index === line.length || (!quoted && /[ \t]/u.test(line[index]!))) break
        value += line[index]
      }
      index += 1
    }
    args.push(value)
  }
  return args
}

/** Ordinary opaque ids, including spaces, quotes and Windows path spelling.
 * This does not claim universal quoting for cmd/PowerShell metacharacters. */
export function verifyAcpResumeCommand(resumeCommand: (id: string) => string, directory: string): number {
  let checks = 0
  const ids = ['s1', 'session with space 中文', "one'quote", 'a"b c', 'a\\"b c', 'C:\\sessions\\tail\\', '-leading']
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
  const lines = new Map<string, string>()
  try {
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' })
    for (const id of ids) lines.set(id, resumeCommand(id))
  } finally {
    Object.defineProperty(process, 'platform', descriptor)
  }
  assert.deepEqual(windowsArgv('"a b c" d e'), ['a b c', 'd', 'e'])
  assert.deepEqual(windowsArgv('a"b"" c d'), ['ab" c d'])
  checks += 2
  for (const [id, line] of lines) {
    const argv = windowsArgv(line)
    assert.deepEqual(argv.slice(0, 3), ['dsh-tui', '--backend', 'acp-fake'])
    assert.equal(resumeTargetFromArgv(argv, () => undefined), id)
    checks += 1
  }

  if (process.platform === 'win32') {
    const bin = join(directory, 'resume cmd probe')
    mkdirSync(bin)
    const probe = join(bin, 'argv.mjs')
    writeFileSync(probe, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))\n')
    writeFileSync(join(bin, 'dsh-tui.cmd'), `@echo off\r\n"${process.execPath}" "${probe}" %*\r\n`)
    // Only the probe may answer to `dsh-tui`: cmd may skip the current
    // directory (NoDefaultCurrentDirectoryInExePath) and reach a real install.
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH')), PATH: bin }
    // execFileSync honours windowsVerbatimArguments; only its option type omits it.
    const options: SpawnSyncOptionsWithStringEncoding = { cwd: bin, env, encoding: 'utf8', windowsVerbatimArguments: true }
    for (const [id, line] of lines) {
      const stdout = execFileSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', line], options)
      const argv: string[] = JSON.parse(stdout.trim())
      assert.equal(resumeTargetFromArgv(argv, () => undefined), id)
      checks += 1
    }
  } else {
    // Run the actual POSIX shell's parser without launching dsh-tui.
    for (const id of ids) {
      const line = resumeCommand(id)
      const stdout = execFileSync('/bin/sh', ['-c', `set -- ${line}; printf '%s\\0' "$@"`], { encoding: 'utf8' })
      const argv = stdout.split('\0').slice(0, -1)
      assert.equal(resumeTargetFromArgv(argv, () => undefined), id)
      checks += 1
    }
    console.log('verify:acp-resume native Windows cmd NOT_RUN (non-Windows host)')
  }
  return checks
}
