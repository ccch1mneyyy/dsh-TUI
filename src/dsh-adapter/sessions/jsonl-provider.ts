/** Recognize the official JSONL session backend behind `ctx.sessionPersistence`. */
import { concreteService } from '../host-access.js'

/**
 * The JSONL backend plugin's name. Up to 0.2.2 the service carries it as its
 * own `name`; from 0.2.3 the service has none and is published by a child of
 * the plugin so named, which also owns live event routing.
 */
export const JSONL_PERSISTENCE = 'session-persistence-jsonl'

/**
 * Whether a mounted session persistence is the official JSONL backend, by its
 * own name or its publishing plugin's.
 * @param service - The `sessionPersistence` service, as `ctx.get` returns it.
 */
export function isJsonlPersistence(service: unknown): boolean {
  if (service === null || typeof service !== 'object') return false
  if ((service as { readonly name?: unknown }).name === JSONL_PERSISTENCE) return true
  try {
    const providerFiber = concreteService(concreteService(service as { readonly ctx: { readonly fiber: object } }).ctx.fiber) as {
      readonly parent: { readonly fiber: object }
    }
    return (concreteService(providerFiber.parent.fiber) as { readonly name?: unknown }).name === JSONL_PERSISTENCE
  } catch {
    return false
  }
}
