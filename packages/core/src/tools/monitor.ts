/**
 * As in the browser SDK, a failure inside the SDK is logged and swallowed so it never interrupts the
 * calling application; the wrapped call then returns undefined. Unlike the browser SDK there is no
 * telemetry to carry it, so it is always logged rather than only in debug mode.
 */
export function monitor<T extends (...args: any[]) => any>(fn: T): T {
  return ((...args: Parameters<T>) => {
    try {
      return fn(...args)
    } catch (error) {
      monitorError(error)
      return undefined
    }
  }) as T
}

export function callMonitored(fn: () => void) {
  monitor(fn)()
}

export function monitorError(error: unknown) {
  // eslint-disable-next-line no-console
  console.error(error)
}
