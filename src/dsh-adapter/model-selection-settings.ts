import type { Context } from '@deepseek-ai/cordis'

// The configured host owns these types, including when it has its own installation of Loader.
type Entry = NonNullable<Context['fiber']['entry']>
type Fiber = Pick<Context['fiber'], 'uid' | 'inertia'>
type EntryGroup = Entry['parent']
type Rows = EntryGroup['data']

const specifier = '@deepseek-ai/dsh-tool-subagent/model-selection-settings'
const isOfficial = (entry: Entry) => entry.options.id === 'subagent-model-selection-settings' && entry.options.name === specifier
const departing = new WeakMap<Entry, Fiber>()

async function finishDisposal(fiber: Fiber | undefined) {
  while (fiber?.inertia) await fiber.inertia
}

async function* modelSelectionDefaults(ctx: Context) {
  const self = ctx.fiber.entry!
  const retired = departing.get(self)
  if (retired) {
    await finishDisposal(retired)
    if (departing.get(self) === retired) departing.delete(self)
  }

  // Use the native EntryGroup constructor of this Loader, including in strict package layouts.
  const NativeGroup = ctx.loader.root.constructor as new (ctx: Context, tree: EntryGroup['tree']) => EntryGroup
  const group = new NativeGroup(ctx, self.parent.tree)
  let closed = false
  let official: Fiber | undefined
  let pending = Promise.resolve()

  function setRows(rows: Rows) {
    const apply = async () => {
      const next = closed ? [] : rows
      const remaining = new Set(next.map(row => row.id))
      const retiring = group.data.filter(row => !remaining.has(row.id)).map(row => group.tree.store[row.id]?.fiber)
      if (closed) {
        await group.stop()
        group.data = []
      } else {
        await group.update(next)
      }
      await Promise.all(retiring.map(finishDisposal))
    }
    return pending = pending.then(apply, apply)
  }

  async function update(rows: Rows) {
    const entry = [...ctx.loader.entries()].find(isOfficial)
    if (entry?._initTask) await entry._initTask
    if (official?.uid === null) await finishDisposal(official)
    official = entry?.fiber
    await setRows(official?.uid ? [] : rows)
  }

  const offUpdate = ctx.on('internal/update', update)
  const offDispose = ctx.on('internal/plugin', fiber => {
    if (fiber.uid !== null || !fiber.entry || fiber.parent.fiber.entry === fiber.entry ||
      !isOfficial(fiber.entry) || !ctx.fiber.uid || closed) return
    departing.set(self, fiber)
    void ctx.fiber.restart().catch(error => ctx.logger.error(error))
  })
  const offPatch = ctx.on('loader/patch-context', async (entry, next) => {
    if (isOfficial(entry)) await setRows([])
    await next()
  })
  yield () => {
    closed = true
    offUpdate()
    offDispose()
    offPatch()
    return setRows([])
  }
  // An old Cordis fiber can restart with its first config. The entry holds the profile's current rows.
  await update(self.options.config)
}

// The group marker leaves each child row's expressions for the child's own Loader entry.
export default Object.assign(modelSelectionDefaults, { [Symbol.for('cordis.group')]: true })
