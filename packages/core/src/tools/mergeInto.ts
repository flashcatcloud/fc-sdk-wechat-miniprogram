// Ported from the browser SDK (packages/core/src/tools/mergeInto.ts), with two differences: only the
// current ancestors count as a cycle, so an object referenced twice is kept in both places; and own
// `__proto__` keys are skipped. The global context reaches here without going through sanitize; today
// its copy drops such a key only because the ES2017 build turns object spread into Object.assign.
// Reading `merged['__proto__']` on a plain object would return Object.prototype and merge into it.

/**
 * Merges `source` into `destination` recursively and returns the result: objects are merged by key,
 * arrays index by index, other values replace the destination unless they are undefined. Circular
 * references in `source` are dropped. If the two cannot be merged, a copy of `source` is returned.
 */
export function mergeInto(destination: unknown, source: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (source === undefined) {
    return destination
  }
  if (typeof source !== 'object' || source === null) {
    return source
  }
  if (source instanceof Date) {
    return new Date(source.getTime())
  }
  if (source instanceof RegExp) {
    return new RegExp(source.source, source.flags)
  }

  if (seen.has(source)) {
    return undefined
  }
  seen.add(source)
  try {
    if (Array.isArray(source)) {
      const merged: unknown[] = Array.isArray(destination) ? destination : []
      for (let i = 0; i < source.length; ++i) {
        merged[i] = mergeInto(merged[i], source[i], seen)
      }
      return merged
    }

    const merged: Record<string, unknown> =
      typeof destination === 'object' && destination !== null && !Array.isArray(destination)
        ? (destination as Record<string, unknown>)
        : {}
    for (const key in source) {
      if (key !== '__proto__' && Object.prototype.hasOwnProperty.call(source, key)) {
        merged[key] = mergeInto(merged[key], (source as Record<string, unknown>)[key], seen)
      }
    }
    return merged
  } finally {
    seen.delete(source)
  }
}

/**
 * Deep-merges the sources from left to right into a new value (later sources win); the arguments are
 * not mutated. undefined and null sources are skipped.
 */
export function combine(...sources: unknown[]): unknown {
  let destination: unknown
  for (const source of sources) {
    if (source === undefined || source === null) {
      continue
    }
    destination = mergeInto(destination, source)
  }
  return destination
}
