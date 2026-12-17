/**
 * The application root of a Cordis context on every supported Cordis line.
 * Up to 4.1 it is the `root` property; 4.2 (DSH 0.2.3+) keeps it only under
 * the registered symbol `Context.root` (`Symbol.for('cordis.root')`), which
 * 4.1 does not define. The symbol is read first so a 4.2 context is never
 * asked for the retired property name.
 */
import type { Context } from '@deepseek-ai/cordis'

const ROOT = Symbol.for('cordis.root')

export function rootContext(ctx: Context): Context {
  const holder = ctx as unknown as { readonly [ROOT]?: Context; readonly root?: Context }
  return (holder[ROOT] ?? holder.root) as Context
}
