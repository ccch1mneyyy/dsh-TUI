/**
 * Comprehensive offline verification for the unified CLI discovery engine and
 * upgraded `claude` / `codex` / `acp` detection paths.
 *
 * Covers:
 *  - `splitPathEnv` (Windows quotes, empty/CWD exclusion, trailing slash, dedupe)
 *  - `normalizeEnv` / `getPathValue` (Windows `Path`/`PATH` merge, Proxy unset)
 *  - `getUserBinDirs` (Windows & POSIX dirs, fnm/nvm semver desc, nvm alias chain, .npmrc)
 *  - `isWindowsAppsDir` & `isGuiExecutable` (PE32/PE32+ Subsystem=2 vs 3, Electron asar,
 *    Claude Desktop Update.exe, .cmd GUI vs ELECTRON_RUN_AS_NODE=1, non-PE .exe text, macOS .app)
 *  - `locateExecutable` / `discoverExecutables` / `invalidateScanCache` (WindowsApps skip,
 *    GUI skip fallback, PATHEXT order, .ps1 sibling promotion, extensionless sh-shim handling,
 *    negative directory listing cache)
 *  - `parseShimTarget` & `readPackageVersion` (%~dp0, $basedir, $PSScriptRoot, Join-Path,
 *    .cjs, runtime decoy rejection, npm/pnpm/Volta/vendor zero-process version extraction)
 *  - End-to-end `claudeBackend`, `codexBackend`, and `createAcpBackend` `detect()`
 *    (process.execPath without node on PATH, needs-component, broken diagnostics,
 *    offPath provenance, quoted Windows absolute paths, executableOverride)
 *
 * Run: node --import tsx/esm scripts/verify-cli-discovery.ts
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, win32 } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as entry from '../src/agent-backends.js'
import {
  compareSemverDesc,
  discoverExecutable,
  discoverExecutables,
  getPathValue,
  getUserBinDirs,
  inferExecutableSource,
  invalidateScanCache,
  isGuiExecutable,
  isWindowsAppsDir,
  locateExecutable,
  normalizeEnv,
  parseShimTarget,
  readPackageVersion,
  splitPathEnv,
} from '../src/backends/shared/cli-discovery.js'
import { spawnCommand } from '../src/backends/shared/spawn-command.js'
import { readClaudeVersion, resolveClaudeExecutable } from '../src/backends/claude/process.js'
import { claudeBackend } from '../src/backends/claude/backend.js'
import { codexBackend } from '../src/backends/codex/backend.js'
import { MIN_CODEX_VERSION } from '../src/backends/codex/contract.js'
import { detectCodex } from '../src/backends/codex/detect.js'
import { resolveNpmShim } from '../src/backends/codex/rpc/binary.js'
import { createAcpBackend } from '../src/backends/acp/backend.js'

let passed = 0
const check = (label: string, ok: unknown, detail?: unknown): void => {
  assert.ok(ok, detail === undefined ? label : `${label}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
  passed += 1
  console.log(`PASS ${label}`)
}

const win = process.platform === 'win32'
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-tui-cli-discovery-')))

const mkDir = (...parts: string[]): string => {
  const dir = join(root, ...parts)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** Build a minimal valid PE32 (0x10b) or PE32+ (0x20b) binary buffer with a chosen Subsystem. */
function makeSyntheticPe(magic: 0x010b | 0x020b, subsystem: 2 | 3): Buffer {
  const peOffset = 0x80
  const buf = Buffer.alloc(peOffset + 128, 0)
  // DOS header 'MZ'
  buf[0] = 0x4d
  buf[1] = 0x5a
  buf.writeUInt32LE(peOffset, 0x3c)
  // PE signature 'PE\0\0'
  buf[peOffset + 0] = 0x50
  buf[peOffset + 1] = 0x45
  buf[peOffset + 2] = 0x00
  buf[peOffset + 3] = 0x00
  // COFF SizeOfOptionalHeader (at peOffset + 20)
  buf.writeUInt16LE(0xf0, peOffset + 20)
  // OptionalHeader Magic (at peOffset + 24)
  buf.writeUInt16LE(magic, peOffset + 24)
  // OptionalHeader Subsystem (at peOffset + 24 + 68 = peOffset + 92)
  buf.writeUInt16LE(subsystem, peOffset + 92)
  return buf
}

try {
  // ── 0. Public entry surface (`src/agent-backends.ts`) ────────────────────
  {
    const requiredExports = [
      'discoverExecutable',
      'discoverExecutables',
      'locateExecutable',
      'getUserBinDirs',
      'invalidateScanCache',
      'readPackageVersion',
      'isGuiExecutable',
      'isWindowsAppsDir',
      'splitPathEnv',
      'getPathValue',
      'normalizeEnv',
      'parseShimTarget',
      'inferExecutableSource',
      'spawnCommand',
      'claudeBackend',
      'codexBackend',
      'createAcpBackend',
    ] as const
    const missing = requiredExports.filter(name => typeof (entry as Record<string, unknown>)[name] !== 'function' && typeof (entry as Record<string, unknown>)[name] !== 'object')
    check('agent-backends.ts exports every unified discovery helper and backend', missing.length === 0, missing)
    check('discoverExecutable aliases locateExecutable', entry.discoverExecutable === entry.locateExecutable)
  }

  // ── 1. splitPathEnv ──────────────────────────────────────────────────────
  {
    const winSplit = splitPathEnv(' "C:\\Program Files\\nodejs\\" ; ; . ; .\\ ; C:\\bin\\ ; c:\\BIN ; C:\\ ', 'win32')
    assert.deepEqual(winSplit, ['C:\\Program Files\\nodejs', 'C:\\bin', 'C:\\'])
    check('splitPathEnv(win32): strips quotes, skips empty & CWD, trims trailing slash, preserves root, dedupes case-insensitively', true)

    const posixSplit = splitPathEnv('/usr/local/bin/::.:./:bin:/usr/local/bin:/:/Bin', 'linux')
    assert.deepEqual(posixSplit, ['/usr/local/bin', 'bin', '/', '/Bin'])
    check('splitPathEnv(posix): skips empty & CWD, preserves root and non-dot relative dirs, dedupes case-sensitively', true)
  }

  // ── 2. normalizeEnv & getPathValue ───────────────────────────────────────
  {
    const merged = normalizeEnv({ Path: 'C:\\Windows;C:\\Tools', PATH: 'C:\\Tools;C:\\Extra', FOO: '1' }, { path: 'C:\\Override', foo: '2' }, 'win32')
    check('normalizeEnv(win32): merges/replaces Path & PATH case-insensitively into canonical PATH',
      merged.PATH === 'C:\\Override' && !('Path' in merged) && !('path' in merged) && merged.foo === '2' && !('FOO' in merged), merged)

    const proxyTarget: Record<string, string | undefined> = { PATH: 'C:\\FromProxy', SECRET_TOKEN: undefined }
    const proxyOverrides = new Proxy(proxyTarget, {
      ownKeys: target => Reflect.ownKeys(target),
      getOwnPropertyDescriptor: (target, prop) => ({ enumerable: true, configurable: true, value: target[String(prop)] }),
      get: (target, prop) => target[String(prop)],
    })
    const withProxy = normalizeEnv({ Path: 'C:\\Base', secret_token: 'leak', KEEP: 'ok' }, proxyOverrides, 'win32')
    check('normalizeEnv(win32): honors Proxy undefined unsets case-insensitively',
      withProxy.PATH === 'C:\\FromProxy' && !('secret_token' in withProxy) && !('SECRET_TOKEN' in withProxy) && withProxy.KEEP === 'ok', withProxy)

    check('getPathValue returns undefined when absent and empty string when explicitly empty',
      getPathValue({ FOO: '1' }, 'win32') === undefined && getPathValue({ Path: '' }, 'win32') === '')
  }

  // ── 3. compareSemverDesc & getUserBinDirs (Windows + POSIX) ──────────────
  {
    const sorted = ['v9.11.2', 'v22.12.0', 'v20.18.1', 'v18.20.4', '22.4.0'].sort(compareSemverDesc)
    assert.deepEqual(sorted, ['v22.12.0', '22.4.0', 'v20.18.1', 'v18.20.4', 'v9.11.2'])
    check('compareSemverDesc: orders numeric semver descending (v22 > v20 > v9)', true)

    // Windows layout with real fnm & nvm folders + .npmrc prefix
    const winHome = mkDir('win-home')
    const winAppData = mkDir('win-home', 'AppData', 'Roaming')
    const winLocalAppData = mkDir('win-home', 'AppData', 'Local')
    const customNpmPrefix = mkDir('win-custom-npm')
    writeFileSync(join(winHome, '.npmrc'), `# comment\nprefix = "${customNpmPrefix}"\n`)
    // fnm versions
    for (const ver of ['v9.11.2', 'v22.12.0', 'v20.18.1']) {
      mkDir('win-home', 'AppData', 'Roaming', 'fnm', 'node-versions', ver, 'installation')
    }
    mkDir('win-home', 'AppData', 'Roaming', 'fnm', 'aliases', 'default')
    // nvm-windows versions
    const nvmHome = mkDir('win-nvm')
    for (const ver of ['v9.0.0', 'v22.11.0', 'v20.10.0']) {
      mkdirSync(join(nvmHome, ver), { recursive: true })
    }
    const winDirs = getUserBinDirs({
      USERPROFILE: winHome,
      APPDATA: winAppData,
      LOCALAPPDATA: winLocalAppData,
      PNPM_HOME: join(root, 'win-pnpm'),
      BUN_INSTALL: join(root, 'win-bun'),
      VOLTA_HOME: join(root, 'win-volta'),
      NVM_SYMLINK: join(root, 'win-nvm-symlink'),
      NVM_HOME: nvmHome,
      SCOOP: join(root, 'win-scoop'),
      SCOOP_GLOBAL: join(root, 'win-scoop-global'),
      ChocolateyInstall: join(root, 'win-choco'),
      ProgramData: join(root, 'win-programdata'),
      ProgramFiles: join(root, 'win-programfiles'),
    }, { platform: 'win32' })
    const dirList = winDirs.map(entry => entry.dir.toLowerCase())
    const idxOf = (target: string): number => dirList.indexOf(win32.normalize(target).toLowerCase())
    check('getUserBinDirs(win32): covers npm, .npmrc, pnpm, yarn, bun, volta, scoop, winget, choco, cargo, deno, native, nodejs',
      idxOf(join(winHome, '.local', 'bin')) >= 0
      && idxOf(customNpmPrefix) >= 0
      && idxOf(join(winAppData, 'npm')) >= 0
      && idxOf(join(root, 'win-pnpm')) >= 0
      && idxOf(join(winLocalAppData, 'pnpm')) >= 0
      && idxOf(join(winHome, '.yarn', 'bin')) >= 0
      && idxOf(join(root, 'win-bun', 'bin')) >= 0
      && idxOf(join(root, 'win-volta', 'bin')) >= 0
      && idxOf(join(root, 'win-scoop', 'shims')) >= 0
      && idxOf(join(winLocalAppData, 'Microsoft', 'WinGet', 'Links')) >= 0
      && idxOf(join(root, 'win-choco', 'bin')) >= 0
      && idxOf(join(winHome, '.cargo', 'bin')) >= 0
      && idxOf(join(winHome, '.deno', 'bin')) >= 0
      && idxOf(join(winLocalAppData, 'Programs', 'claude')) >= 0
      && idxOf(join(winLocalAppData, 'Programs', 'OpenAI', 'Codex', 'bin')) >= 0
      && idxOf(join(winLocalAppData, 'Programs', 'agy', 'bin')) >= 0
      && idxOf(join(winHome, '.gemini', 'bin')) >= 0
      && idxOf(join(winHome, '.opencode', 'bin')) >= 0
      && idxOf(join(winHome, '.pi', 'agent', 'bin')) >= 0
      && idxOf(join(root, 'win-programfiles', 'nodejs')) >= 0)
    const fnmDefaultIdx = idxOf(join(winAppData, 'fnm', 'aliases', 'default'))
    const fnm22Idx = idxOf(join(winAppData, 'fnm', 'node-versions', 'v22.12.0', 'installation'))
    const fnm20Idx = idxOf(join(winAppData, 'fnm', 'node-versions', 'v20.18.1', 'installation'))
    const fnm9Idx = idxOf(join(winAppData, 'fnm', 'node-versions', 'v9.11.2', 'installation'))
    check('getUserBinDirs(win32): fnm places aliases\\default first, then semver descending (v22 > v20 > v9)',
      fnmDefaultIdx >= 0 && fnmDefaultIdx < fnm22Idx && fnm22Idx < fnm20Idx && fnm20Idx < fnm9Idx,
      { fnmDefaultIdx, fnm22Idx, fnm20Idx, fnm9Idx })
    const nvmSymIdx = idxOf(join(root, 'win-nvm-symlink'))
    const nvm22Idx = idxOf(join(nvmHome, 'v22.11.0'))
    const nvm9Idx = idxOf(join(nvmHome, 'v9.0.0'))
    check('getUserBinDirs(win32): nvm places NVM_SYMLINK first, then semver descending (v22 > v9)',
      nvmSymIdx >= 0 && nvmSymIdx < nvm22Idx && nvm22Idx < nvm9Idx, { nvmSymIdx, nvm22Idx, nvm9Idx })

    // POSIX layout with nvm alias/default chain & mise/fnm
    const posixHome = mkDir('posix-home')
    const posixHomeSlash = posixHome.replace(/\\/gu, '/')
    mkdirSync(join(posixHome, '.nvm', 'alias', 'lts'), { recursive: true })
    writeFileSync(join(posixHome, '.nvm', 'alias', 'default'), 'lts/*\n')
    writeFileSync(join(posixHome, '.nvm', 'alias', 'lts', 'jod'), 'v20.18.0\n')
    for (const ver of ['v9.11.2', 'v22.12.0', 'v20.18.0']) {
      mkdirSync(join(posixHome, '.nvm', 'versions', 'node', ver, 'bin'), { recursive: true })
    }
    writeFileSync(join(posixHome, '.npmrc'), 'prefix=~/.my-npm-prefix\n')
    const macDirs = getUserBinDirs({ HOME: posixHomeSlash }, { platform: 'darwin' })
    const macPaths = macDirs.map(entry => entry.dir)
    const nvmDefIdx = macPaths.indexOf(posix.join(posixHomeSlash, '.nvm', 'versions', 'node', 'v20.18.0', 'bin'))
    const nvmMaxIdx = macPaths.indexOf(posix.join(posixHomeSlash, '.nvm', 'versions', 'node', 'v22.12.0', 'bin'))
    const nvmOldIdx = macPaths.indexOf(posix.join(posixHomeSlash, '.nvm', 'versions', 'node', 'v9.11.2', 'bin'))
    check('getUserBinDirs(darwin): follows nvm alias/default chain first, then semver desc, plus Homebrew/Library/pnpm/.npmrc',
      nvmDefIdx >= 0 && nvmDefIdx < nvmMaxIdx && nvmMaxIdx < nvmOldIdx
      && macPaths.includes('/opt/homebrew/bin')
      && macPaths.includes('/usr/local/bin')
      && macPaths.includes(posix.join(posixHomeSlash, 'Library', 'pnpm'))
      && macPaths.includes(posix.join(posixHomeSlash, '.my-npm-prefix', 'bin')),
      { nvmDefIdx, nvmMaxIdx, nvmOldIdx })
  }

  // ── 4. isWindowsAppsDir & isGuiExecutable ────────────────────────────────
  {
    check('isWindowsAppsDir detects Microsoft\\WindowsApps case-insensitively',
      isWindowsAppsDir('C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps')
      && isWindowsAppsDir('c:/users/demo/appdata/local/microsoft/windowsapps/')
      && !isWindowsAppsDir('C:\\Users\\demo\\AppData\\Local\\npm'))

    const peDir = mkDir('pe-checks')
    const pe32Gui = join(peDir, 'app32-gui.exe')
    const pe32Cui = join(peDir, 'app32-cui.exe')
    const pe64Gui = join(peDir, 'app64-gui.exe')
    const pe64Cui = join(peDir, 'app64-cui.exe')
    const textExe = join(peDir, 'fake-text.exe')
    writeFileSync(pe32Gui, makeSyntheticPe(0x010b, 2))
    writeFileSync(pe32Cui, makeSyntheticPe(0x010b, 3))
    writeFileSync(pe64Gui, makeSyntheticPe(0x020b, 2))
    writeFileSync(pe64Cui, makeSyntheticPe(0x020b, 3))
    writeFileSync(textExe, '@echo off\r\n"%dp0%cli.js" %*\r\n')
    check('isGuiExecutable: PE32 Subsystem=2 GUI is true, Subsystem=3 CUI is false',
      isGuiExecutable(pe32Gui, { platform: 'win32' }) === true && isGuiExecutable(pe32Cui, { platform: 'win32' }) === false)
    check('isGuiExecutable: PE32+ Subsystem=2 GUI is true, Subsystem=3 CUI is false',
      isGuiExecutable(pe64Gui, { platform: 'win32' }) === true && isGuiExecutable(pe64Cui, { platform: 'win32' }) === false)
    check('isGuiExecutable: non-PE text file named .exe returns false safely',
      isGuiExecutable(textExe, { platform: 'win32' }) === false)

    // Electron resources/app.asar & Claude Desktop Update.exe
    const electronDir = mkDir('electron-desktop')
    mkdirSync(join(electronDir, 'resources'), { recursive: true })
    writeFileSync(join(electronDir, 'resources', 'app.asar'), 'asar-stub')
    const electronExe = join(electronDir, 'opencode.exe')
    writeFileSync(electronExe, makeSyntheticPe(0x020b, 3))
    check('isGuiExecutable: detects Electron resources/app.asar even for CUI binary',
      isGuiExecutable(electronExe, { platform: 'win32' }) === true)

    const claudeDesktopDir = mkDir('AnthropicClaude', 'app-1.0.0')
    mkdirSync(join(claudeDesktopDir, 'resources'), { recursive: true })
    writeFileSync(join(dirname(claudeDesktopDir), 'Update.exe'), 'stub')
    const claudeDesktopExe = join(claudeDesktopDir, 'claude.exe')
    writeFileSync(claudeDesktopExe, makeSyntheticPe(0x020b, 3))
    check('isGuiExecutable: detects Claude Desktop Squirrel/Update.exe layout',
      isGuiExecutable(claudeDesktopExe, { platform: 'win32' }) === true)

    const guiCmd = join(peDir, 'launch-gui.cmd')
    const electronCliCmd = join(peDir, 'launch-node.cmd')
    writeFileSync(guiCmd, `@echo off\r\n"${pe64Gui}" %*\r\n`)
    writeFileSync(electronCliCmd, `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${pe64Gui}" %*\r\n`)
    check('isGuiExecutable: .cmd launching GUI .exe is filtered unless ELECTRON_RUN_AS_NODE=1 is set',
      isGuiExecutable(guiCmd, { platform: 'win32' }) === true && isGuiExecutable(electronCliCmd, { platform: 'win32' }) === false)

    // macOS .app bundle
    const macAppBinDir = mkDir('Claude.app', 'Contents', 'MacOS')
    mkdirSync(join(root, 'Claude.app', 'Contents', 'Resources'), { recursive: true })
    writeFileSync(join(root, 'Claude.app', 'Contents', 'Resources', 'app.asar'), 'asar')
    const macAppBin = join(macAppBinDir, 'Claude')
    writeFileSync(macAppBin, 'stub')
    check('isGuiExecutable(darwin): detects macOS .app bundle with Resources/app.asar',
      isGuiExecutable(macAppBin.replace(/\\/gu, '/'), { platform: 'darwin' }) === true)
  }

  // ── 5. locateExecutable / discoverExecutables / PATHEXT / cache ──────────
  {
    const winApps = mkDir('scan-case', 'Microsoft', 'WindowsApps')
    const guiDir = mkDir('scan-case', 'gui-first')
    const cwdDir = mkDir('scan-case', 'cwd-trap')
    const realDir = mkDir('scan-case', 'real-bin')
    const fallbackHome = mkDir('scan-case', 'home')
    const fallbackNpm = mkDir('scan-case', 'home', 'AppData', 'Roaming', 'npm')

    writeFileSync(join(winApps, 'mycli.exe'), makeSyntheticPe(0x020b, 3))
    writeFileSync(join(guiDir, 'mycli.exe'), makeSyntheticPe(0x020b, 2))
    writeFileSync(join(cwdDir, 'mycli.exe'), makeSyntheticPe(0x020b, 3))
    const realCli = join(realDir, 'mycli.exe')
    writeFileSync(realCli, makeSyntheticPe(0x020b, 3))

    const located = locateExecutable('mycli', {
      platform: 'win32',
      cwd: cwdDir,
      env: {
        PATH: `${winApps};.;${guiDir};"${realDir}"`,
        USERPROFILE: fallbackHome,
        APPDATA: join(fallbackHome, 'AppData', 'Roaming'),
      },
    })
    check('locateExecutable(win32): skips WindowsApps, CWD, and GUI PE, finds quoted real CLI',
      located !== undefined && located.executablePath === realCli && located.offPath === false && located.source === 'path', located)

    // Off-PATH fallback discovery
    const offPathCmd = join(fallbackNpm, 'only-fallback.cmd')
    writeFileSync(offPathCmd, '@echo off\r\necho 1.2.3\r\n')
    invalidateScanCache()
    const locatedOff = locateExecutable('only-fallback', {
      platform: 'win32',
      env: {
        PATH: realDir,
        USERPROFILE: fallbackHome,
        APPDATA: join(fallbackHome, 'AppData', 'Roaming'),
      },
    })
    check('locateExecutable(win32): discovers off-PATH npm fallback with source=npm and offPath=true',
      locatedOff !== undefined && locatedOff.executablePath === offPathCmd && locatedOff.source === 'npm' && locatedOff.offPath === true, locatedOff)

    // PATHEXT ordering & .ps1 sibling promotion
    const pathextDir = mkDir('pathext-case')
    const peExe = join(pathextDir, 'tool.exe')
    const peCmd = join(pathextDir, 'tool.cmd')
    const pePs1 = join(pathextDir, 'tool.ps1')
    writeFileSync(peExe, makeSyntheticPe(0x020b, 3))
    writeFileSync(peCmd, '@echo off\r\necho cmd\r\n')
    writeFileSync(pePs1, 'Write-Output "ps1"\r\n')

    const cmdFirst = locateExecutable('tool', { platform: 'win32', env: { PATH: pathextDir, PATHEXT: '.CMD;.EXE;.PS1' }, includeUserBinDirs: false })
    const exeFirst = locateExecutable('tool', { platform: 'win32', env: { PATH: pathextDir, PATHEXT: '.EXE;.CMD;.PS1' }, includeUserBinDirs: false })
    const ps1InPathext = locateExecutable('tool', { platform: 'win32', env: { PATH: pathextDir, PATHEXT: '.PS1;.CMD;.EXE' }, includeUserBinDirs: false })
    check('locateExecutable(win32): honors PATHEXT order (.CMD vs .EXE) and promotes siblings before .PS1',
      cmdFirst?.executablePath === peCmd && exeFirst?.executablePath === peExe && ps1InPathext?.executablePath === peExe,
      { cmdFirst: cmdFirst?.executablePath, exeFirst: exeFirst?.executablePath, ps1InPathext: ps1InPathext?.executablePath })

    // Pure .ps1 fallback + spawnCommand powershell.exe handling
    const ps1OnlyDir = mkDir('ps1-only')
    const ps1OnlyFile = join(ps1OnlyDir, 'psonly.ps1')
    writeFileSync(ps1OnlyFile, 'Write-Output "1.0.0"\r\n')
    const foundPs1 = locateExecutable('psonly', { platform: 'win32', env: { PATH: ps1OnlyDir, PATHEXT: '.EXE;.CMD;.BAT' }, includeUserBinDirs: false })
    check('locateExecutable(win32): discovers .ps1 even when omitted from PATHEXT',
      foundPs1?.executablePath === ps1OnlyFile, foundPs1)
    if (win) {
      const psSpawn = spawnCommand(ps1OnlyFile, ['--version'])
      check('spawnCommand(win32): invokes powershell.exe with Bypass -File for .ps1 without siblings',
        psSpawn.file === 'powershell.exe' && psSpawn.args.includes('-ExecutionPolicy') && psSpawn.args.includes('Bypass') && psSpawn.args.includes('-File'), psSpawn)
    }

    // Dead extensionless POSIX sh-shim on Windows is never returned
    const deadShimDir = mkDir('dead-sh-shim')
    writeFileSync(join(deadShimDir, 'ghost'), '#!/bin/sh\nexec /nonexistent/ghost "$@"\n')
    const ghostHit = locateExecutable('ghost', { platform: 'win32', env: { PATH: deadShimDir }, includeUserBinDirs: false })
    check('locateExecutable(win32): never returns a dead extensionless sh-shim', ghostHit === undefined, ghostHit)

    // Directory listing cache tracks dir mtime + settle window and honors invalidateScanCache()
    const cacheDir = mkDir('cache-dir')
    const firstMiss = locateExecutable('late-tool', { platform: 'win32', env: { PATH: cacheDir }, includeUserBinDirs: false })
    writeFileSync(join(cacheDir, 'late-tool.cmd'), '@echo off\r\necho 1.0.0\r\n')
    const afterFreshWrite = locateExecutable('late-tool', { platform: 'win32', env: { PATH: cacheDir }, includeUserBinDirs: false })
    invalidateScanCache()
    const afterInvalidate = locateExecutable('late-tool', { platform: 'win32', env: { PATH: cacheDir }, includeUserBinDirs: false })
    check('directory listing cache detects freshly written executables and honors invalidateScanCache()',
      firstMiss === undefined && afterFreshWrite?.executablePath === join(cacheDir, 'late-tool.cmd') && afterInvalidate?.executablePath === join(cacheDir, 'late-tool.cmd'),
      { firstMiss, afterFreshWrite, afterInvalidate })
  }

  // ── 6. parseShimTarget & readPackageVersion (zero child processes) ───────
  {
    const npmRoot = mkDir('pkg-npm')
    const pkgDir = mkDir('pkg-npm', 'node_modules', '@scope', 'demo-cli')
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@scope/demo-cli', version: '4.5.6' }))
    const cjsEntry = join(pkgDir, 'bin', 'run.cjs')
    mkdirSync(dirname(cjsEntry), { recursive: true })
    writeFileSync(cjsEntry, 'console.log("4.5.6")\n')
    writeFileSync(join(npmRoot, 'node.exe'), makeSyntheticPe(0x020b, 3))

    const cmdShim = join(npmRoot, 'demo-cli.cmd')
    writeFileSync(cmdShim, '@echo off\r\n"%~dp0node.exe" "%~dp0node_modules\\@scope\\demo-cli\\bin\\run.cjs" %*\r\n')
    const ps1Shim = join(npmRoot, 'demo-cli.ps1')
    writeFileSync(ps1Shim, '$target = Join-Path "$PSScriptRoot" "node_modules/@scope/demo-cli/bin/run.cjs"\r\n& node $target $args\r\n')
    const shShim = join(npmRoot, 'demo-cli')
    writeFileSync(shShim, '#!/bin/sh\nbasedir=$(dirname "$0")\nexec node "$basedir/node_modules/@scope/demo-cli/bin/run.cjs" "$@"\n')

    check('parseShimTarget: unwraps %~dp0 .cmd to .cjs and rejects node.exe decoy',
      parseShimTarget(cmdShim, { platform: 'win32' }) === win32.normalize(cjsEntry), parseShimTarget(cmdShim, { platform: 'win32' }))
    check('parseShimTarget: unwraps PowerShell $PSScriptRoot Join-Path to .cjs',
      parseShimTarget(ps1Shim, { platform: 'win32' }) === win32.normalize(cjsEntry), parseShimTarget(ps1Shim, { platform: 'win32' }))
    check('parseShimTarget: unwraps $basedir sh wrapper to .cjs',
      parseShimTarget(shShim, { platform: 'win32' }) === win32.normalize(cjsEntry))
    check('readPackageVersion: extracts version from .cmd / .ps1 / sh shims with zero child processes',
      readPackageVersion(cmdShim, { platform: 'win32' }) === '4.5.6'
      && readPackageVersion(ps1Shim, { platform: 'win32' }) === '4.5.6'
      && readPackageVersion(shShim, { platform: 'win32' }) === '4.5.6')

    // Volta layout
    const voltaHome = mkDir('pkg-volta')
    mkdirSync(join(voltaHome, 'bin'), { recursive: true })
    mkdirSync(join(voltaHome, 'tools', 'user', 'bins'), { recursive: true })
    mkdirSync(join(voltaHome, 'tools', 'image', 'packages', '@openai', 'codex'), { recursive: true })
    const voltaShim = join(voltaHome, 'bin', 'codex.exe')
    writeFileSync(voltaShim, makeSyntheticPe(0x020b, 3))
    writeFileSync(join(voltaHome, 'tools', 'user', 'bins', 'codex.json'), JSON.stringify({ package: '@openai/codex' }))
    writeFileSync(join(voltaHome, 'tools', 'image', 'packages', '@openai', 'codex', 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.120.0' }))
    check('readPackageVersion: reads Volta package version from tools/user/bins metadata without spawning',
      readPackageVersion(voltaShim, { platform: 'win32' }) === '0.120.0')

    // Native vendor layout
    const vendorPkg = mkDir('pkg-vendor', 'node_modules', '@openai', 'codex-win32-x64')
    writeFileSync(join(vendorPkg, 'package.json'), JSON.stringify({ name: '@openai/codex-win32-x64', version: '0.121.0' }))
    const vendorBin = join(vendorPkg, 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe')
    mkdirSync(dirname(vendorBin), { recursive: true })
    writeFileSync(vendorBin, makeSyntheticPe(0x020b, 3))
    check('readPackageVersion: reads version from native @openai/codex vendor package tree',
      readPackageVersion(vendorBin, { platform: 'win32' }) === '0.121.0')

    // Ancestor package.json outside node_modules/vendor without `bin` must NOT be misread
    const nonPkgApp = mkDir('user-app-no-bin')
    writeFileSync(join(nonPkgApp, 'package.json'), JSON.stringify({ name: 'user-home-project', version: '9.9.9' }))
    const nonPkgScript = join(nonPkgApp, 'scripts', 'mytool.js')
    mkdirSync(dirname(nonPkgScript), { recursive: true })
    writeFileSync(nonPkgScript, 'console.log("1.0.0")\n')
    const nonPkgCmd = join(nonPkgApp, 'mytool.cmd')
    writeFileSync(nonPkgCmd, '@echo off\r\n"%~dp0scripts\\mytool.js" %*\r\n')
    check('readPackageVersion: ignores unrelated ancestor package.json lacking bin outside node_modules/vendor',
      readPackageVersion(nonPkgCmd, { platform: 'win32' }) === undefined && readPackageVersion(nonPkgScript, { platform: 'win32' }) === undefined)

    // Local CLI package with explicit `bin` field IS recognized
    const localCliPkg = mkDir('local-cli-with-bin')
    writeFileSync(join(localCliPkg, 'package.json'), JSON.stringify({ name: 'local-cli', version: '2.3.4', bin: { 'local-cli': './bin/cli.js' } }))
    const localCliScript = join(localCliPkg, 'bin', 'cli.js')
    mkdirSync(dirname(localCliScript), { recursive: true })
    writeFileSync(localCliScript, 'console.log("2.3.4")\n')
    check('readPackageVersion: accepts local CLI package.json declaring bin',
      readPackageVersion(localCliScript, { platform: 'win32' }) === '2.3.4')

    // Dollar-sign paths ($&, $$) + Scoop unquoted Join-Path $PSScriptRoot in spaced dirs
    const dollarDir = mkDir('dir $& scoop', 'shims')
    const scoopAppExe = join(root, 'dir $& scoop', 'apps', 'demo', 'current', 'demo.exe')
    mkdirSync(dirname(scoopAppExe), { recursive: true })
    writeFileSync(scoopAppExe, makeSyntheticPe(0x020b, 3))
    const scoopPs1 = join(dollarDir, 'demo.ps1')
    writeFileSync(scoopPs1, '$path = join-path $PSScriptRoot "..\\apps\\demo\\current\\demo.exe"\r\n& $path @args\r\n')
    const dollarCmd = join(dollarDir, 'demo.cmd')
    writeFileSync(dollarCmd, '@echo off\r\n"%~dp0..\\apps\\demo\\current\\demo.exe" %*\r\n')
    check('parseShimTarget: preserves $& in dir paths and unwraps Scoop unquoted Join-Path $PSScriptRoot',
      parseShimTarget(scoopPs1, { platform: 'win32' }) === win32.normalize(scoopAppExe)
      && parseShimTarget(dollarCmd, { platform: 'win32' }) === win32.normalize(scoopAppExe),
      { ps1: parseShimTarget(scoopPs1, { platform: 'win32' }), cmd: parseShimTarget(dollarCmd, { platform: 'win32' }) })

    // Windows executableOverride pointing to an extensionless #! POSIX sh-shim upgrades to sibling .cmd or shim target
    const ovShimDir = mkDir('override-sh-shim')
    const ovSh = join(ovShimDir, 'myagent')
    const ovSiblingCmd = join(ovShimDir, 'myagent.cmd')
    writeFileSync(ovSh, '#!/bin/sh\nexec node "$0.js" "$@"\n')
    writeFileSync(ovSiblingCmd, '@echo off\r\necho 1.0.0\r\n')
    const upgradedSibling = locateExecutable('myagent', { platform: 'win32', executableOverride: ovSh })
    check('locateExecutable(win32): upgrades extensionless #! executableOverride to same-directory .cmd sibling',
      upgradedSibling?.executablePath === win32.normalize(ovSiblingCmd), upgradedSibling)

    const ovTargetOnlyDir = mkDir('override-sh-target-only')
    const ovRealExe = join(ovTargetOnlyDir, 'agent-real.exe')
    const ovForwardSh = join(ovTargetOnlyDir, 'myagent')
    writeFileSync(ovRealExe, makeSyntheticPe(0x020b, 3))
    writeFileSync(ovForwardSh, '#!/bin/sh\nbasedir=$(dirname "$0")\nexec "$basedir/agent-real.exe" "$@"\n')
    const upgradedTarget = locateExecutable('myagent', { platform: 'win32', executableOverride: ovForwardSh })
    check('locateExecutable(win32): upgrades extensionless #! executableOverride to parseShimTarget .exe when no sibling exists',
      upgradedTarget?.executablePath === win32.normalize(ovRealExe), upgradedTarget)
  }

  // ── 7. Claude backend: process.execPath without global node + override + needs-component ──
  {
    const scriptDir = mkDir('claude-no-node-path')
    const scriptEntry = join(scriptDir, 'claude-entry.cjs')
    writeFileSync(scriptEntry, 'console.log("2.1.300 (Claude Code)")\n')
    // Empty PATH proves readClaudeVersion uses process.execPath, NOT bare 'node'!
    const version = await readClaudeVersion(scriptEntry, 'test', { PATH: '' })
    check('Claude readClaudeVersion executes .cjs script via process.execPath even when PATH is empty',
      version === '2.1.300', version)

    const missingOverride = join(root, 'does-not-exist-claude.exe')
    const hostBase = { cwd: root, locale: () => 'en' as const, debug: () => undefined, warn: () => undefined }
    const brokenOverride = await claudeBackend.detect({ ...hostBase, executableOverride: missingOverride })
    check('Claude detect(): missing executableOverride reports status=broken, cliFound=false, source=override',
      brokenOverride.installed === false && brokenOverride.status === 'broken' && brokenOverride.cliFound === false
      && brokenOverride.source === 'override' && brokenOverride.executablePath === missingOverride
      && typeof brokenOverride.diagnostic === 'string' && brokenOverride.diagnostic.length > 0,
      brokenOverride)

    const resolvedOverride = await resolveClaudeExecutable({ HOME: root, USERPROFILE: root, PATH: '' }, { executableOverride: scriptEntry })
    check('Claude resolveClaudeExecutable(): executableOverride resolves script entry with version and source=override',
      resolvedOverride.path === scriptEntry && resolvedOverride.version === '2.1.300' && resolvedOverride.installSource === 'override',
      resolvedOverride)

    // SDK-missing branch with CLI found must report status='needs-component', cliFound=true, executablePath, source, offPath
    const checkout = fileURLToPath(new URL('..', import.meta.url))
    const nosdkRoot = mkDir('claude-nosdk-status')
    cpSync(join(checkout, 'src'), join(nosdkRoot, 'src'), { recursive: true })
    writeFileSync(join(nosdkRoot, 'package.json'), JSON.stringify({ type: 'module' }))
    mkdirSync(join(nosdkRoot, 'node_modules'), { recursive: true })
    symlinkSync(realpathSync(join(checkout, 'node_modules', 'yaml')), join(nosdkRoot, 'node_modules', 'yaml'), 'junction')
    const fakeHome = mkDir('claude-nosdk-home')
    const fakeNpm = mkDir('claude-nosdk-home', 'AppData', 'Roaming', 'npm')
    const fakePkg = join(fakeNpm, 'node_modules', '@anthropic-ai', 'claude-code')
    mkdirSync(fakePkg, { recursive: true })
    const fakeCliJs = join(fakePkg, 'cli.js')
    writeFileSync(fakeCliJs, 'console.log("2.1.310 (Claude Code)")\n')
    if (win) {
      writeFileSync(join(fakeNpm, 'claude.cmd'), '@echo off\r\n"%~dp0node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n')
    } else {
      const localBin = mkDir('claude-nosdk-home', '.local', 'bin')
      const sh = join(localBin, 'claude')
      writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${fakeCliJs}" "$@"\n`)
      chmodSync(sh, 0o755)
    }
    const probeFile = join(nosdkRoot, 'probe.mjs')
    const backendUrl = pathToFileURL(join(nosdkRoot, 'src', 'backends', 'claude', 'index.ts')).href
    writeFileSync(probeFile, [
      `const { claudeBackend } = await import(${JSON.stringify(backendUrl)})`,
      `const host = {`,
      `  cwd: ${JSON.stringify(fakeHome)},`,
      `  locale: () => 'en',`,
      `  debug: () => undefined,`,
      `  warn: () => undefined,`,
      `  env: {`,
      `    HOME: ${JSON.stringify(fakeHome)},`,
      `    USERPROFILE: ${JSON.stringify(fakeHome)},`,
      `    APPDATA: ${JSON.stringify(join(fakeHome, 'AppData', 'Roaming'))},`,
      `    LOCALAPPDATA: ${JSON.stringify(join(fakeHome, 'AppData', 'Local'))},`,
      `    PATH: '',`,
      `    CLAUDE_CODE_EXECUTABLE: undefined,`,
      `  },`,
      `}`,
      `const result = await claudeBackend.detect(host)`,
      `console.log('@@CLAUDE@@' + JSON.stringify(result))`,
    ].join('\n'))
    const childOut = await new Promise<string>((resolve, reject) => {
      execFile(process.execPath, ['--import', 'tsx/esm', probeFile], {
        cwd: checkout,
        timeout: 30_000,
        killSignal: 'SIGKILL',
        windowsHide: true,
      }, (error, stdout, stderr) => {
        if (error !== null) reject(new Error(`${error.message}\n${String(stderr)}`))
        else resolve(String(stdout))
      })
    })
    const marker = childOut.split(/\r?\n/u).find(l => l.startsWith('@@CLAUDE@@'))
    const claudeResult = marker === undefined ? undefined : JSON.parse(marker.slice('@@CLAUDE@@'.length)) as Record<string, unknown>
    check('Claude detect() without SDK + off-PATH CLI returns installed=false, status=needs-component, cliFound=true, version, executablePath, offPath=true',
      claudeResult?.installed === false
      && claudeResult?.status === 'needs-component'
      && claudeResult?.cliFound === true
      && claudeResult?.version === '2.1.310'
      && claudeResult?.offPath === true
      && typeof claudeResult?.executablePath === 'string'
      && (win ? claudeResult?.source === 'npm' : claudeResult?.source === 'local-bin'),
      claudeResult)
  }

  // ── 8. Codex backend: off-PATH readPackageVersion + broken diagnostic + override ──
  {
    const hostBase = { cwd: root, locale: () => 'en' as const, debug: () => undefined, warn: () => undefined }
    const codexHome = mkDir('codex-fallback-home')
    const codexAppData = mkDir('codex-fallback-home', 'AppData', 'Roaming')
    const codexLocalAppData = mkDir('codex-fallback-home', 'AppData', 'Local')
    const codexNpm = mkDir('codex-fallback-home', 'AppData', 'Roaming', 'npm')
    const codexPkgDir = join(codexNpm, 'node_modules', '@openai', 'codex')
    mkdirSync(join(codexPkgDir, 'bin'), { recursive: true })
    writeFileSync(join(codexPkgDir, 'package.json'), JSON.stringify({ name: '@openai/codex', version: MIN_CODEX_VERSION }))
    writeFileSync(join(codexPkgDir, 'bin', 'codex.js'), 'process.exit(1)\n') // never spawned if readPackageVersion works!
    if (win) {
      const triple = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc'
      const platPkg = process.arch === 'arm64' ? 'codex-win32-arm64' : 'codex-win32-x64'
      const nativeCodex = join(codexNpm, 'node_modules', '@openai', platPkg, 'vendor', triple, 'bin', 'codex.exe')
      mkdirSync(dirname(nativeCodex), { recursive: true })
      writeFileSync(join(codexNpm, 'node_modules', '@openai', platPkg, 'package.json'), JSON.stringify({ name: `@openai/${platPkg}`, version: MIN_CODEX_VERSION }))
      writeFileSync(nativeCodex, makeSyntheticPe(0x020b, 3)) // non-runnable PE proves zero-process readPackageVersion!
      writeFileSync(join(codexNpm, 'codex.cmd'), '@echo off\r\n"%~dp0node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n')
    } else {
      const localBin = mkDir('codex-fallback-home', '.local', 'bin')
      const sh = join(localBin, 'codex')
      writeFileSync(sh, `#!/bin/sh\nexec node "${join(codexPkgDir, 'bin', 'codex.js')}" "$@"\n`)
      chmodSync(sh, 0o755)
    }
    invalidateScanCache()
    const codexReady = await detectCodex({
      ...hostBase,
      env: {
        HOME: codexHome,
        USERPROFILE: codexHome,
        APPDATA: codexAppData,
        LOCALAPPDATA: codexLocalAppData,
        PATH: '',
        CODEX_EXECUTABLE: undefined,
      },
    }, {})
    check('Codex detect(): discovers off-PATH install and extracts version via readPackageVersion (zero child processes)',
      codexReady.installed === true
      && codexReady.status === 'ready'
      && codexReady.cliFound === true
      && codexReady.version === MIN_CODEX_VERSION
      && codexReady.offPath === true
      && (win ? codexReady.source === 'npm' : codexReady.source === 'local-bin')
      && typeof codexReady.executablePath === 'string',
      codexReady)

    // Broken codex binary reports status='broken', cliFound=true, executablePath, diagnostic (never silently dropped)
    const brokenCodexDir = mkDir('codex-broken')
    const brokenCodexBin = join(brokenCodexDir, win ? 'codex.cmd' : 'codex')
    if (win) {
      writeFileSync(brokenCodexBin, '@echo off\r\necho missing runtime library 1>&2\r\nexit /b 42\r\n')
    } else {
      writeFileSync(brokenCodexBin, '#!/bin/sh\necho missing runtime library >&2\nexit 42\n')
      chmodSync(brokenCodexBin, 0o755)
    }
    const emptyHome = mkDir('codex-empty-home')
    invalidateScanCache()
    const codexBroken = await detectCodex({
      ...hostBase,
      env: {
        HOME: emptyHome,
        USERPROFILE: emptyHome,
        APPDATA: join(emptyHome, 'AppData', 'Roaming'),
        LOCALAPPDATA: join(emptyHome, 'AppData', 'Local'),
        PATH: brokenCodexDir,
        CODEX_EXECUTABLE: undefined,
      },
    }, {})
    check('Codex detect(): failing --version returns status=broken, cliFound=true, executablePath, and diagnostic',
      codexBroken.installed === false
      && codexBroken.status === 'broken'
      && codexBroken.cliFound === true
      && codexBroken.executablePath === brokenCodexBin
      && typeof codexBroken.diagnostic === 'string' && codexBroken.diagnostic.includes('missing runtime library'),
      codexBroken)

    // Missing executableOverride on codexBackend.detect()
    const missingCodex = join(root, 'missing-codex.exe')
    const codexOverrideMissing = await codexBackend.detect({ ...hostBase, executableOverride: missingCodex })
    check('Codex detect(): missing executableOverride returns status=broken, cliFound=false, source=override',
      codexOverrideMissing.installed === false
      && codexOverrideMissing.status === 'broken'
      && codexOverrideMissing.cliFound === false
      && codexOverrideMissing.source === 'override'
      && codexOverrideMissing.executablePath === missingCodex,
      codexOverrideMissing)

    // resolveNpmShim: pnpm "%~dp0global\..." (no slash after %~dp0) + $& in shim dir
    {
      const pnpmDir = 'C:\\$pnpm&dir'
      const expectedNative = win32.join(pnpmDir, 'global', 'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe')
      const resolvedPnpm = resolveNpmShim(win32.join(pnpmDir, 'codex.cmd'), {
        platform: 'win32',
        arch: 'x64',
        exists: p => p === expectedNative,
        read: () => '@node "%~dp0global\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
      })
      check('Codex resolveNpmShim(win32): handles %~dp0 without trailing slash and $& in dir path',
        resolvedPnpm === expectedNative, { resolvedPnpm, expectedNative })
    }

    // Windows codex.cmd with package.json but MISSING native codex.exe must NOT false-positive ready
    if (win) {
      const brokenPkgHome = mkDir('codex-missing-native-home')
      const brokenPkgAppData = mkDir('codex-missing-native-home', 'AppData', 'Roaming')
      const brokenPkgNpm = mkDir('codex-missing-native-home', 'AppData', 'Roaming', 'npm')
      const brokenCodexPkg = join(brokenPkgNpm, 'node_modules', '@openai', 'codex')
      mkdirSync(join(brokenCodexPkg, 'bin'), { recursive: true })
      writeFileSync(join(brokenCodexPkg, 'package.json'), JSON.stringify({ name: '@openai/codex', version: MIN_CODEX_VERSION }))
      writeFileSync(join(brokenCodexPkg, 'bin', 'codex.js'), 'console.error("missing platform package"); process.exit(1)\n')
      writeFileSync(join(brokenPkgNpm, 'codex.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n`)
      invalidateScanCache()
      const missingNativeRes = await detectCodex({
        ...hostBase,
        env: {
          HOME: brokenPkgHome,
          USERPROFILE: brokenPkgHome,
          APPDATA: brokenPkgAppData,
          LOCALAPPDATA: join(brokenPkgHome, 'AppData', 'Local'),
          PATH: '',
          CODEX_EXECUTABLE: undefined,
        },
      }, {})
      check('Codex detect(win32): missing native platform binary behind codex.cmd is probed and reported broken (not ready)',
        missingNativeRes.installed === false
        && missingNativeRes.status === 'broken'
        && missingNativeRes.cliFound === true
        && typeof missingNativeRes.diagnostic === 'string' && missingNativeRes.diagnostic.includes('missing platform package'),
        missingNativeRes)
    }
  }

  // ── 9. ACP backend: quoted path, ext completion, Path/PATH merge, broken & override ──
  {
    const hostBase = { cwd: root, locale: () => 'en' as const, debug: () => undefined, warn: () => undefined }
    const acpDir = mkDir('acp-cases')

    if (win) {
      // Quoted Windows absolute path without .cmd extension + directory trap of same name? Test quoted path & .cmd completion
      const spaceDir = mkDir('acp-cases', 'my agent dir')
      const cmdFile = join(spaceDir, 'custom-acp.cmd')
      writeFileSync(cmdFile, '@echo off\r\necho custom-acp 3.4.5\r\n')
      const quotedBackend = createAcpBackend({
        key: 'quoted',
        label: 'Quoted',
        command: `"${join(spaceDir, 'custom-acp')}"`,
        args: [],
        versionArgs: ['--version'],
      })
      const res = await quotedBackend.detect(hostBase)
      check('ACP detect(win32): strips quotes and completes .cmd extension on absolute path',
        res.installed === true && res.status === 'ready' && res.cliFound === true && res.executablePath === cmdFile && res.version === '3.4.5',
        res)

      // Directory with same path must be rejected (isFile check!)
      const dirTrap = mkDir('acp-cases', 'dir-as-cmd')
      const dirBackend = createAcpBackend({ key: 'dirtrap', label: 'DirTrap', command: dirTrap, args: [] })
      const dirRes = await dirBackend.detect(hostBase)
      check('ACP detect(win32): rejects directory path via isFile() check',
        dirRes.installed === false && dirRes.status === 'not-installed' && dirRes.cliFound === false, dirRes)

      // Extensionless sh-shim on Windows is NEVER treated as spawnable ACP executable
      const shOnlyDir = mkDir('acp-cases', 'sh-only')
      writeFileSync(join(shOnlyDir, 'my-sh-agent'), '#!/bin/sh\necho 1.0.0\n')
      const shBackend = createAcpBackend({ key: 'shonly', label: 'ShOnly', command: 'my-sh-agent', args: [] })
      const shRes = await shBackend.detect({ ...hostBase, env: { PATH: shOnlyDir, USERPROFILE: mkDir('acp-empty-home'), APPDATA: mkDir('acp-empty-app'), LOCALAPPDATA: mkDir('acp-empty-local') } })
      check('ACP detect(win32): never reports an extensionless POSIX sh-shim as installed',
        shRes.installed === false && shRes.status === 'not-installed', shRes)
    }

    // Off-PATH fallback dir + zero-process package.json version
    const acpHome = mkDir('acp-fallback-home')
    const acpAppData = mkDir('acp-fallback-home', 'AppData', 'Roaming')
    const acpNpm = mkDir('acp-fallback-home', 'AppData', 'Roaming', 'npm')
    const acpPkg = join(acpNpm, 'node_modules', '@example', 'acp-tool')
    mkdirSync(acpPkg, { recursive: true })
    writeFileSync(join(acpPkg, 'package.json'), JSON.stringify({ name: '@example/acp-tool', version: '7.8.9' }))
    writeFileSync(join(acpPkg, 'index.js'), 'process.exit(1)\n') // proves zero-process readPackageVersion!
    if (win) {
      writeFileSync(join(acpNpm, 'acp-tool.cmd'), '@echo off\r\n"%~dp0node_modules\\@example\\acp-tool\\index.js" %*\r\n')
    } else {
      const localBin = mkDir('acp-fallback-home', '.local', 'bin')
      const link = join(localBin, 'acp-tool')
      symlinkSync(join(acpPkg, 'index.js'), link)
      chmodSync(join(acpPkg, 'index.js'), 0o755)
    }
    invalidateScanCache()
    const fallbackAcp = createAcpBackend({ key: 'acptool', label: 'AcpTool', command: 'acp-tool', args: [], versionArgs: ['--version'] })
    const fbRes = await fallbackAcp.detect({
      ...hostBase,
      env: {
        HOME: acpHome,
        USERPROFILE: acpHome,
        APPDATA: acpAppData,
        LOCALAPPDATA: join(acpHome, 'AppData', 'Local'),
        PATH: '',
      },
    })
    check('ACP detect(): discovers off-PATH CLI and reads package.json version without spawning',
      fbRes.installed === true && fbRes.status === 'ready' && fbRes.version === '7.8.9'
      && fbRes.offPath === true && (win ? fbRes.source === 'npm' : fbRes.source === 'local-bin'),
      fbRes)

    // Broken ACP binary (exits non-zero) -> status='broken', cliFound=true, diagnostic
    const brokenAcpBin = join(acpDir, win ? 'broken-acp.cmd' : 'broken-acp')
    if (win) {
      writeFileSync(brokenAcpBin, '@echo off\r\necho fatal acp startup error 1>&2\r\nexit /b 2\r\n')
    } else {
      writeFileSync(brokenAcpBin, '#!/bin/sh\necho fatal acp startup error >&2\nexit 2\n')
      chmodSync(brokenAcpBin, 0o755)
    }
    const brokenAcp = createAcpBackend({ key: 'brokenacp', label: 'BrokenAcp', command: brokenAcpBin, args: [], versionArgs: ['--version'] })
    const brokenAcpRes = await brokenAcp.detect(hostBase)
    check('ACP detect(): failing --version returns status=broken, cliFound=true, executablePath, diagnostic',
      brokenAcpRes.installed === false && brokenAcpRes.status === 'broken' && brokenAcpRes.cliFound === true
      && brokenAcpRes.executablePath === brokenAcpBin
      && typeof brokenAcpRes.diagnostic === 'string' && brokenAcpRes.diagnostic.includes('fatal acp startup error'),
      brokenAcpRes)

    // executableOverride: missing -> broken, valid -> ready with source='override'
    const validOverrideBin = join(acpDir, win ? 'override-acp.cmd' : 'override-acp')
    if (win) {
      writeFileSync(validOverrideBin, '@echo off\r\necho 9.9.1\r\n')
    } else {
      writeFileSync(validOverrideBin, '#!/bin/sh\necho 9.9.1\n')
      chmodSync(validOverrideBin, 0o755)
    }
    const presetAcp = createAcpBackend({ key: 'presetdemo', label: 'PresetDemo', command: 'nonexistent-preset-cmd', args: [], versionArgs: ['--version'] })
    const missingOvRes = await presetAcp.detect({ ...hostBase, executableOverride: join(acpDir, 'no-such-bin.exe') })
    const validOvRes = await presetAcp.detect({ ...hostBase, executableOverride: validOverrideBin })
    check('ACP detect(): executableOverride handles missing (status=broken) and valid (status=ready, source=override)',
      missingOvRes.installed === false && missingOvRes.status === 'broken' && missingOvRes.cliFound === false && missingOvRes.source === 'override'
      && validOvRes.installed === true && validOvRes.status === 'ready' && validOvRes.source === 'override' && validOvRes.version === '9.9.1',
      { missingOvRes, validOvRes })

    // ACP spawn error (e.g. Windows UNKNOWN/EINVAL/ENOEXEC on invalid .exe) -> status='broken', cliFound=true
    if (win) {
      const invalidExe = join(acpDir, 'corrupt-acp.exe')
      writeFileSync(invalidExe, 'not a valid PE executable\r\n')
      const corruptAcp = createAcpBackend({ key: 'corrupt', label: 'Corrupt', command: invalidExe, args: [], versionArgs: ['--version'], hint: 'Reinstall corrupt agent' })
      const corruptRes = await corruptAcp.detect(hostBase)
      check('ACP detect(win32): spawn error (UNKNOWN/EINVAL/ENOEXEC) returns status=broken, cliFound=true, diagnostic, hint',
        corruptRes.installed === false && corruptRes.status === 'broken' && corruptRes.cliFound === true
        && corruptRes.executablePath === invalidExe && typeof corruptRes.diagnostic === 'string' && corruptRes.hint === 'Reinstall corrupt agent',
        corruptRes)
    }

    // ACP timed-out --version probe -> installed=false, status=broken, cliFound=true, diagnostic=/timed out/, hint preserved
    const hungScript = join(acpDir, 'hung-acp-version.cjs')
    writeFileSync(hungScript, 'process.stdout.write("8.8.8\\n"); setInterval(() => {}, 1000)\n')
    const hungAcp = createAcpBackend({
      key: 'hungacp',
      label: 'HungAcp',
      command: process.execPath,
      args: [],
      versionArgs: [hungScript],
      hint: 'Check hung agent installation',
    })
    const hungRes = await hungAcp.detect(hostBase)
    check('ACP detect(): timed-out --version probe returns installed=false, status=broken, cliFound=true, version=undefined, diagnostic, hint',
      hungRes.installed === false && hungRes.status === 'broken' && hungRes.cliFound === true
      && hungRes.version === undefined && /timed out/iu.test(hungRes.diagnostic ?? '')
      && hungRes.hint === 'Check hung agent installation',
      hungRes)
  }

  // ── 10. inferExecutableSource heuristics ─────────────────────────────────
  {
    check('inferExecutableSource identifies package managers from path patterns',
      inferExecutableSource('C:\\Users\\demo\\AppData\\Roaming\\npm\\codex.cmd', {}, { platform: 'win32' }) === 'npm'
      && inferExecutableSource('C:\\Users\\demo\\scoop\\shims\\codex.exe', {}, { platform: 'win32' }) === 'scoop'
      && inferExecutableSource('C:\\Users\\demo\\.bun\\bin\\opencode.exe', {}, { platform: 'win32' }) === 'bun'
      && inferExecutableSource('/opt/homebrew/bin/codex', {}, { platform: 'darwin' }) === 'homebrew'
      && inferExecutableSource('/home/demo/.local/bin/claude', {}, { platform: 'linux' }) === 'local-bin')
  }
} finally {
  invalidateScanCache()
  rmSync(root, { recursive: true, force: true })
}

console.log(`\nverify-cli-discovery OK (${passed} checks)`)
