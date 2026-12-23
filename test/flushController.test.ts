import test from 'node:test'
import assert from 'node:assert/strict'
import { createFlushController } from '../packages/core/src/transport/flushController'

test('flushController notifies on timer', async () => {
  const controller = createFlushController({ flushInterval: 50, batchBytesLimit: 1000 })
  const events: string[] = []

  controller.flushObservable.subscribe((event) => {
    events.push(event.reason)
  })

  controller.notifyAfterAddMessage(1)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.ok(events.includes('timer'))
})

test('flushController notifies on size limit', () => {
  const controller = createFlushController({ flushInterval: 10000, batchBytesLimit: 100 })
  const events: string[] = []

  controller.flushObservable.subscribe((event) => {
    events.push(event.reason)
  })

  controller.notifyAfterAddMessage(60)
  controller.notifyBeforeAddMessage(50)
  assert.ok(events.includes('size'))
})

test('flushController accumulates bytes', () => {
  const controller = createFlushController({ flushInterval: 10000, batchBytesLimit: 100 })
  const events: string[] = []

  controller.flushObservable.subscribe((event) => {
    events.push(event.reason)
  })

  controller.notifyBeforeAddMessage(30)
  controller.notifyAfterAddMessage(30)
  assert.equal(events.length, 0)

  controller.notifyBeforeAddMessage(30)
  controller.notifyAfterAddMessage(30)
  assert.equal(events.length, 0)

  controller.notifyBeforeAddMessage(50)
  assert.ok(events.includes('size'))
})

test('flushController does not reset timer on subsequent messages', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const controller = createFlushController({ flushInterval: 15_000, batchBytesLimit: 1000 })
  const events: string[] = []

  const subscription = controller.flushObservable.subscribe((event) => {
    events.push(event.reason)
  })

  try {
    controller.notifyAfterAddMessage(10)
    t.mock.timers.tick(3_000)
    controller.notifyAfterAddMessage(10)
    t.mock.timers.tick(3_000)
    controller.notifyAfterAddMessage(10)
    t.mock.timers.tick(3_000)
    controller.notifyAfterAddMessage(10)
    t.mock.timers.tick(3_000)
    controller.notifyAfterAddMessage(10)
    assert.equal(events.length, 0)

    // Total elapsed reaches 15s since the first message: the batch must flush despite 3s arrivals.
    t.mock.timers.tick(3_000)
    assert.deepEqual(events, ['timer'])

    // No extra flush fires while the batch stays empty.
    t.mock.timers.tick(30_000)
    assert.deepEqual(events, ['timer'])

    // Adding a new message after the flush starts a fresh timer for the next batch.
    controller.notifyAfterAddMessage(10)
    t.mock.timers.tick(15_000)
    assert.deepEqual(events, ['timer', 'timer'])
  } finally {
    subscription.unsubscribe()
  }
})

test('flushController cancels timer after flushing on messages limit', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const controller = createFlushController({ flushInterval: 15_000, batchBytesLimit: 1000, messagesLimit: 2 })
  const events: string[] = []

  const subscription = controller.flushObservable.subscribe((event) => {
    events.push(event.reason)
  })

  try {
    controller.notifyAfterAddMessage(10)
    controller.notifyAfterAddMessage(10)
    assert.deepEqual(events, ['messages_limit'])

    t.mock.timers.tick(30_000)
    assert.deepEqual(events, ['messages_limit'])
  } finally {
    subscription.unsubscribe()
  }
})

test('flushController notifyAfterAddMessage adds delta bytes', () => {
  const controller = createFlushController({ flushInterval: 10000, batchBytesLimit: 100 })
  const events: string[] = []

  controller.flushObservable.subscribe((event) => {
    events.push(event.reason)
  })

  controller.notifyBeforeAddMessage(100)
  controller.notifyAfterAddMessage(100)

  // Total is now 100, should trigger size flush on next add
  controller.notifyBeforeAddMessage(1)
  assert.ok(events.includes('size'))
})

test('flushController notifies on messages limit', () => {
  const controller = createFlushController({ flushInterval: 10000, batchBytesLimit: 1000, messagesLimit: 3 })
  const events: string[] = []

  controller.flushObservable.subscribe((event) => {
    events.push(event.reason)
  })

  controller.notifyAfterAddMessage()
  controller.notifyAfterAddMessage()
  assert.equal(events.length, 0)

  controller.notifyAfterAddMessage()
  assert.ok(events.includes('messages_limit'))
})
