import test from 'node:test'
import assert from 'node:assert/strict'
import { makeRumPublicApi } from '../packages/miniprogram-rum/src/boot/rumPublicApi'
import type { RumEvent } from '../packages/miniprogram-rum/src/rumEvent.types'

/** Runs the public API against stubbed miniprogram globals and returns the error events it assembles. */
function collectErrorEvents(
  report: (api: ReturnType<typeof makeRumPublicApi>) => void,
  reportBeforeInit?: (api: ReturnType<typeof makeRumPublicApi>) => void,
) {
  const globals = globalThis as any
  const originalWx = globals.wx
  const originalPage = globals.Page
  const storage = new Map<string, unknown>()
  globals.wx = {
    request: () => ({ abort: () => undefined }),
    uploadFile: () => ({ abort: () => undefined }),
    downloadFile: () => ({ abort: () => undefined }),
    setStorageSync: (key: string, data: unknown) => storage.set(key, data),
    getStorageSync: (key: string) => storage.get(key),
    removeStorageSync: (key: string) => storage.delete(key),
    getSystemInfoSync: () => ({}),
    getNetworkType: ({ success }: { success: (res: { networkType: string }) => void }) =>
      success({ networkType: 'wifi' }),
    onNetworkStatusChange: () => undefined,
    onAppShow: () => undefined,
    onAppHide: () => undefined,
    onError: () => undefined,
    onUnhandledRejection: () => undefined,
    getPerformance: () => undefined,
  }
  globals.Page = (options: Record<string, unknown>) => options

  try {
    const events: RumEvent[] = []
    const api = makeRumPublicApi()
    reportBeforeInit?.(api)
    api.init({
      clientToken: 'token',
      applicationId: 'app',
      trackPages: false,
      trackActions: false,
      trackPerformance: false,
      trackRequests: false,
      flushInterval: 100_000,
      beforeSend: (event) => {
        const rumEvent = event as RumEvent
        if (rumEvent.type === 'error') {
          events.push(rumEvent)
        }
        return false
      },
    })
    report(api)
    return events as Array<Extract<RumEvent, { type: 'error' }>>
  } finally {
    globals.wx = originalWx
    globals.Page = originalPage
  }
}

class PaymentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PaymentError'
  }
}

test('addError(error, context) merges the context into the event context and sets the error type', () => {
  const [event] = collectErrorEvents((api) => {
    api.setGlobalContext({ channel: 'official', pay: { currency: 'CNY' } })
    api.addError(new PaymentError('card declined'), { pay: { order_id: 'order-1', method: 'wechat' } })
  })

  assert.equal(event.error.type, 'PaymentError')
  assert.equal(event.error.source, 'custom')
  assert.equal(event.error.message, 'card declined')
  assert.deepEqual(event.context, {
    channel: 'official',
    pay: { currency: 'CNY', order_id: 'order-1', method: 'wechat' },
  })
})

test('addError context overrides global context values with the same key', () => {
  const [event] = collectErrorEvents((api) => {
    api.setGlobalContext({ channel: 'official', step: 'cart' })
    api.addError(new Error('boom'), { step: 'pay' })
  })

  assert.deepEqual(event.context, { channel: 'official', step: 'pay' })
})

test('addError context cannot overwrite reserved event fields', () => {
  const [event] = collectErrorEvents((api) => {
    api.addError(new Error('boom'), {
      type: 'view',
      error: { message: 'overwritten', source: 'app' },
      session: { id: 'forged' },
      source: 'browser',
    })
  })

  assert.equal(event.type, 'error')
  assert.equal(event.error.message, 'boom')
  assert.equal(event.error.source, 'custom')
  assert.equal(event.error.type, 'Error')
  assert.notEqual(event.session.id, 'forged')
  assert.equal(event.source, 'miniprogram')
  assert.deepEqual(event.context, {
    type: 'view',
    error: { message: 'overwritten', source: 'app' },
    session: { id: 'forged' },
    source: 'browser',
  })
})

test('addError with one argument reports the error as before, with only the global context', () => {
  const [stringEvent, errorEvent] = collectErrorEvents((api) => {
    api.setGlobalContext({ channel: 'official' })
    api.addError('Load failed')
    api.addError(new PaymentError('card declined'))
  })

  assert.equal(stringEvent.error.message, 'Load failed')
  assert.equal(stringEvent.error.source, 'custom')
  assert.equal(stringEvent.error.stack, undefined)
  assert.equal('type' in stringEvent.error, false)
  assert.deepEqual(stringEvent.context, { channel: 'official' })

  assert.equal(errorEvent.error.type, 'PaymentError')
  assert.deepEqual(errorEvent.context, { channel: 'official' })
})

test('addError keeps the earlier (message, source, stack) form', () => {
  const stack = 'Error: Load failed\n  at load @ pages/index/index.js:3:5'
  const [withSource, withStack] = collectErrorEvents((api) => {
    api.addError('Load failed', 'custom')
    api.addError('Load failed', 'custom', stack)
  })

  assert.equal(withSource.error.message, 'Load failed')
  assert.equal(withSource.error.source, 'custom')
  assert.equal('type' in withSource.error, false)
  assert.deepEqual(withSource.context, {})

  assert.equal(withStack.error.message, 'Load failed')
  assert.equal(withStack.error.stack, stack)
  assert.equal('type' in withStack.error, false)
})

test('addError calls made before init are reported with their context once started', () => {
  const [event] = collectErrorEvents(
    () => undefined,
    (api) => api.addError(new PaymentError('card declined'), { pay: { order_id: 'order-1' } }),
  )

  assert.equal(event.error.type, 'PaymentError')
  assert.deepEqual(event.context, { pay: { order_id: 'order-1' } })
})

test('addError keeps the earlier form with a null source and a stack', () => {
  const stack = 'Error: Load failed\n  at load @ pages/index/index.js:3:5'
  const [event] = collectErrorEvents((api) => {
    ;(api.addError as (...args: unknown[]) => void)('Load failed', null, stack)
  })

  assert.equal(event.error.stack, stack)
})

test('addError reports the type of an Error passed with the earlier custom source', () => {
  const [event] = collectErrorEvents((api) => {
    api.addError(new PaymentError('card declined') as unknown as string, 'custom')
  })

  assert.equal(event.error.type, 'PaymentError')
  assert.equal(event.error.message, 'card declined')
})

test('addError reports an error whose context has a cycle or a BigInt', () => {
  const context: Record<string, unknown> = { amount: 10n }
  context.self = context
  const [event] = collectErrorEvents((api) => api.addError(new Error('boom'), context))

  assert.deepEqual(event.context, { amount: '[BigInt] 10', self: '[Reference seen at $]' })
})

test('addError keeps a copy of the context, not the caller object', () => {
  const context = { pay: { order_id: 'order-1' } }
  const [event] = collectErrorEvents(
    () => undefined,
    (api) => {
      api.addError(new Error('boom'), context)
      // Changed while the call waits in the pre-init buffer.
      context.pay.order_id = 'changed after the call'
    },
  )

  assert.deepEqual(event.context, { pay: { order_id: 'order-1' } })
})

test('addError context with an own __proto__ key does not pollute Object.prototype', () => {
  const context = JSON.parse('{"__proto__":{"polluted":true},"ok":1}') as Record<string, unknown>
  const [event] = collectErrorEvents((api) => {
    api.setGlobalContext({ channel: 'official' })
    api.addError(new Error('boom'), context)
  })

  assert.deepEqual(event.context, { channel: 'official', ok: 1 })
  assert.equal(({} as Record<string, unknown>).polluted, undefined)
})

test('addError merges a global context with a nested own __proto__ key without polluting Object.prototype', () => {
  // Nested: the global context's shallow copy only drops a top-level __proto__ key.
  const [event] = collectErrorEvents((api) => {
    api.setGlobalContext(JSON.parse('{"nested":{"__proto__":{"polluted":true},"kept":1},"channel":"official"}'))
    api.addError(new Error('boom'), { ok: 1 })
  })

  assert.equal(({} as Record<string, unknown>).polluted, undefined)
  assert.deepEqual(event.context, { nested: { kept: 1 }, channel: 'official', ok: 1 })
})

test('addError does not forward a non-string third argument as internal options', () => {
  const [event] = collectErrorEvents((api) => {
    ;(api.addError as (...args: unknown[]) => void)('Load failed', 'custom', { type: 'Injected', context: { a: 1 } })
  })

  assert.equal('type' in event.error, false)
  assert.equal(event.error.message, 'Load failed')
})

test('addError keeps a global context object referenced twice in both places', () => {
  const shared = { x: 1 }
  const [event] = collectErrorEvents((api) => {
    api.setGlobalContext({ a: shared, b: shared })
    api.addError(new Error('boom'), { c: 1 })
  })

  assert.deepEqual(event.context, { a: { x: 1 }, b: { x: 1 }, c: 1 })
})

test('addError keeps the source a JS caller passes with the earlier form', () => {
  const [event] = collectErrorEvents((api) => {
    ;(api.addError as (...args: unknown[]) => void)('timeout', 'network')
  })

  assert.equal(event.error.source, 'network')
})

test('addError does not throw into the caller when the SDK fails, like the browser SDK', () => {
  const context = {
    get broken() {
      throw new Error('getter failed')
    },
  }
  const originalError = console.error
  const logged: unknown[] = []
  console.error = (msg: unknown) => {
    logged.push(msg)
  }
  try {
    const events = collectErrorEvents((api) => {
      assert.doesNotThrow(() => api.addError(new Error('boom'), context))
    })

    assert.equal(events.length, 0)
    assert.equal((logged[0] as Error).message, 'getter failed')
  } finally {
    console.error = originalError
  }
})
