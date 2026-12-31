/**
 * Redirect HOME/USERPROFILE to a fresh temp dir BEFORE any lib import, so
 * DATA_DIR-derived prefs (`~/.dsh-tui/session-pins.json`, …) resolve inside
 * a throwaway sandbox instead of the real user home. Import this module
 * FIRST: `DATA_DIR` and friends are module-level constants resolved at
 * import time (same isolation trick as verify-data-file-perms.tsx).
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const fakeHome = mkdtempSync(join(tmpdir(), 'verify-session-browser-'))
process.env.HOME = fakeHome
process.env.USERPROFILE = fakeHome

// Terminal identity must not leak into tests either: an agent or IDE
// terminal sets TERMINAL_EMULATOR/ZELLIJ (e.g. JetBrains terminals), and
// the Ink renderer switches to its JediTerm/zellij rewrite modes on those,
// while the verify suites assert xterm-model behavior against fake
// streams. The fake HOME above isolates DATA_DIR the same way.
delete process.env.TERMINAL_EMULATOR
delete process.env.ZELLIJ

export default fakeHome
