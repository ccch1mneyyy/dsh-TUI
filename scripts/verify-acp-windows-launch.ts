/**
 * Real ACP child launch through .cmd/.bat shims. No installed agent is used.
 * Run on Windows: node --import tsx/esm scripts/verify-acp-windows-launch.ts
 * Other hosts run the direct-Node control and explicitly report Windows NOT_RUN.
 */
import { verifyAcpWindowsLaunch } from './lib/acp-windows-launch-checks.js'

const checks = await verifyAcpWindowsLaunch()
console.log(`verify:acp-windows-launch OK (${checks} checks)`)
