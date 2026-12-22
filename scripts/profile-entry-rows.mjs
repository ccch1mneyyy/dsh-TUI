/** Iterate Loader entries in the same order in which Include indexes nested groups for patches. */
export function* profileEntryRows(rows) {
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue
    yield row
    if (row.group === true && Array.isArray(row.config)) yield* profileEntryRows(row.config)
  }
}
