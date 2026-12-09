import test from 'node:test'
import assert from 'node:assert/strict'
import { LifeCycle, LifeCycleEventType } from '../packages/miniprogram-rum/src/domain/lifeCycle'
import { startErrorCollection } from '../packages/miniprogram-rum/src/domain/error/errorCollection'

test('errorCollection addError with string message', () => {
  const lifeCycle = new LifeCycle()
  const collected: any[] = []

  lifeCycle.subscribe(LifeCycleEventType.RAW_RUM_EVENT_COLLECTED, (event) => {
    collected.push(event)
  })

  const { addError } = startErrorCollection(lifeCycle)
  addError('Test error message', 'custom')

  assert.equal(collected.length, 1)
  assert.equal(collected[0].type, 'error')
  assert.equal(collected[0].error.message, 'Test error message')
  assert.equal(collected[0].error.source, 'custom')
})

test('errorCollection addError with Error object', () => {
  const lifeCycle = new LifeCycle()
  const collected: any[] = []

  lifeCycle.subscribe(LifeCycleEventType.RAW_RUM_EVENT_COLLECTED, (event) => {
    collected.push(event)
  })

  const { addError } = startErrorCollection(lifeCycle)
  const error = new Error('Error object message')
  addError(error, 'app')

  assert.equal(collected.length, 1)
  assert.equal(collected[0].error.message, 'Error object message')
  assert.equal(collected[0].error.source, 'app')
  assert.ok(collected[0].error.stack)
})

test('errorCollection addError with stack string', () => {
  const lifeCycle = new LifeCycle()
  const collected: any[] = []

  lifeCycle.subscribe(LifeCycleEventType.RAW_RUM_EVENT_COLLECTED, (event) => {
    collected.push(event)
  })

  const { addError } = startErrorCollection(lifeCycle)
  addError('Error with stack', 'promise', 'at line 1\nat line 2')

  assert.equal(collected.length, 1)
  assert.equal(collected[0].error.stack, 'at line 1\nat line 2')
})

test('errorCollection addError with fingerprint option', () => {
  const lifeCycle = new LifeCycle()
  const collected: any[] = []

  lifeCycle.subscribe(LifeCycleEventType.RAW_RUM_EVENT_COLLECTED, (event) => {
    collected.push(event)
  })

  const { addError } = startErrorCollection(lifeCycle)
  addError('Error with fingerprint', 'custom', { fingerprint: 'custom-fingerprint-123' })

  assert.equal(collected.length, 1)
  assert.equal(collected[0].error.fingerprint, 'custom-fingerprint-123')
})

test('errorCollection addError with dd_fingerprint on Error', () => {
  const lifeCycle = new LifeCycle()
  const collected: any[] = []

  lifeCycle.subscribe(LifeCycleEventType.RAW_RUM_EVENT_COLLECTED, (event) => {
    collected.push(event)
  })

  const { addError } = startErrorCollection(lifeCycle)
  const error = new Error('Error with dd_fingerprint') as any
  error.dd_fingerprint = 'dd-fingerprint-456'
  addError(error, 'app')

  assert.equal(collected.length, 1)
  assert.equal(collected[0].error.fingerprint, 'dd-fingerprint-456')
})

test('errorCollection notifies ERROR_COLLECTED event', () => {
  const lifeCycle = new LifeCycle()
  const errorEvents: any[] = []

  lifeCycle.subscribe(LifeCycleEventType.ERROR_COLLECTED, (event) => {
    errorEvents.push(event)
  })

  const { addError } = startErrorCollection(lifeCycle)
  addError('Test error', 'custom')

  assert.equal(errorEvents.length, 1)
  assert.equal(errorEvents[0].message, 'Test error')
  assert.equal(errorEvents[0].source, 'custom')
})

test('errorCollection supports different error sources', () => {
  const lifeCycle = new LifeCycle()
  const collected: any[] = []

  lifeCycle.subscribe(LifeCycleEventType.RAW_RUM_EVENT_COLLECTED, (event) => {
    collected.push(event)
  })

  const { addError } = startErrorCollection(lifeCycle)
  addError('App error', 'app')
  addError('Promise error', 'promise')
  addError('Custom error', 'custom')

  assert.equal(collected.length, 3)
  assert.equal(collected[0].error.source, 'app')
  assert.equal(collected[1].error.source, 'promise')
  assert.equal(collected[2].error.source, 'custom')
})

function collectProvidedError(error: unknown, context?: Record<string, unknown>) {
  const lifeCycle = new LifeCycle()
  const collected: any[] = []
  lifeCycle.subscribe(LifeCycleEventType.RAW_RUM_EVENT_COLLECTED, (event) => {
    collected.push(event)
  })

  startErrorCollection(lifeCycle).addProvidedError(error, context)

  assert.equal(collected.length, 1)
  return collected[0]
}

class PaymentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PaymentError'
  }
}

test('addProvidedError takes the error type from the name of an Error subclass', () => {
  const event = collectProvidedError(new PaymentError('card declined'))

  assert.equal(event.error.type, 'PaymentError')
  assert.equal(event.error.message, 'card declined')
  assert.equal(event.error.source, 'custom')
  assert.ok(event.error.stack)
})

test('addProvidedError takes the error type from a plain Error', () => {
  assert.equal(collectProvidedError(new Error('boom')).error.type, 'Error')
})

test('addProvidedError attaches the provided context to the raw event', () => {
  const context = { pay: { order_id: 'order-1', method: 'wechat' } }
  const event = collectProvidedError(new PaymentError('card declined'), context)

  assert.deepEqual(event.context, context)
})

test('addProvidedError reports a string without a type, as before', () => {
  const event = collectProvidedError('Load failed')

  assert.equal(event.error.message, 'Load failed')
  assert.equal(event.error.source, 'custom')
  assert.equal(event.error.stack, undefined)
  assert.equal('type' in event.error, false)
  assert.equal('context' in event, false)
})

test('addProvidedError reports a one-argument call like the earlier addError', () => {
  const legacy: any[] = []
  const provided: any[] = []
  const error = new Error('same error') as any
  error.dd_fingerprint = 'fp-1'
  for (const [target, report] of [
    [legacy, (collection: ReturnType<typeof startErrorCollection>) => collection.addError(error, 'custom')],
    [provided, (collection: ReturnType<typeof startErrorCollection>) => collection.addProvidedError(error)],
  ] as const) {
    const lifeCycle = new LifeCycle()
    lifeCycle.subscribe(LifeCycleEventType.RAW_RUM_EVENT_COLLECTED, (event) => target.push(event))
    report(startErrorCollection(lifeCycle))
  }

  const { id: _legacyId, ...legacyError } = legacy[0].error
  const { id: _providedId, type, ...providedError } = provided[0].error
  assert.deepEqual(providedError, legacyError)
  assert.equal(type, 'Error')
})

test('addProvidedError serializes a non-Error value into the message and sets no type', () => {
  const event = collectProvidedError({ code: 42 })

  assert.equal(event.error.message, 'Provided {"code":42}')
  assert.equal(event.error.source, 'custom')
  assert.equal('type' in event.error, false)
})

test('addProvidedError serializes an error-like object that is not an Error, like the browser SDK', () => {
  // A non-string stack on such an object used to reach the stack parser and throw.
  const event = collectProvidedError({ message: 'request failed', stack: 123 })

  assert.equal(event.error.message, 'Provided {"message":"request failed","stack":123}')
  assert.equal('type' in event.error, false)
})

test('addProvidedError serializes a value with a cycle or a BigInt instead of losing it', () => {
  const cyclic: Record<string, unknown> = { code: 1n }
  cyclic.self = cyclic
  const event = collectProvidedError(cyclic)

  assert.equal(event.error.message, 'Provided {"code":"[BigInt] 1","self":"[Reference seen at $]"}')
})

test('addProvidedError ignores a stack that is not a string on an Error', () => {
  const error = new Error('boom') as Error & { stack: unknown }
  error.stack = 123
  const event = collectProvidedError(error)

  assert.equal(event.error.message, 'boom')
  assert.equal(event.error.type, 'Error')
})

test('addProvidedError reports an Error whose message is not a string as an empty message, like the browser SDK', () => {
  // Without a stack, the message used to reach the stack parser and throw.
  const error = new Error('boom') as Error & { message: unknown }
  error.message = { code: 1 }
  error.stack = undefined
  const event = collectProvidedError(error)

  assert.equal(event.error.message, 'Empty message')
  assert.equal(event.error.type, 'Error')
})

test('addProvidedError sets no type for an Error whose name is not a string, like the browser SDK', () => {
  const error = new Error('boom') as Error & { name: unknown }
  error.name = 42
  const event = collectProvidedError(error)

  assert.equal(event.error.message, 'boom')
  assert.equal('type' in event.error, false)
})

test('addProvidedError ignores a context that is not an object', () => {
  const event = collectProvidedError(new Error('boom'), 42 as unknown as Record<string, unknown>)

  assert.equal('context' in event, false)
})
