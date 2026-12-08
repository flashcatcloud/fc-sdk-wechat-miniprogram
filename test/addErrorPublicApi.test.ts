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
