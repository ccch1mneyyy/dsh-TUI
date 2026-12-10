/**
 * Known install-executor names supported by this host.
 *
 * Kept separate from `executors.ts` and its implementation modules so
 * `backend-registry.ts` can derive `RegisteredBackend.installable` without
 * statically pulling `pnpm-profile-add.ts`, `update.ts`, `semver`, or
 * `strip-ansi` during startup.
 */
export const PNPM_PROFILE_ADD = 'pnpm-profile-add'

/** Closed set of install executor names this host implements. */
export const KNOWN_INSTALL_EXECUTOR_NAMES: ReadonlySet<string> = new Set([PNPM_PROFILE_ADD])
