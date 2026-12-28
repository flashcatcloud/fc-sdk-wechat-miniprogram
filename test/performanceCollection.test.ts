import test from 'node:test'
import assert from 'node:assert/strict'
import { Observable } from '../packages/core/src'
import type { PageEvent } from '../packages/miniprogram-platform/src'
import { LifeCycle, LifeCycleEventType } from '../packages/miniprogram-rum/src/domain/lifeCycle'
import { startPerformanceCollection } from '../packages/miniprogram-rum/src/domain/performance/performanceCollection'

type Entry = Record<string, unknown>

// Epoch-millisecond base, the way the mini program performance API reports entry times.
const T0 = 1_765_000_000_000

function setup() {
  let emit: (entries: Entry[]) => void = () => undefined
  const originalWx = (globalThis as any).wx
  ;(globalThis as any).wx = {
    getPerformance: () => ({
      createObserver: (callback: (list: { getEntries: () => Entry[] }) => void) => {
        emit = (entries) => callback({ getEntries: () => entries })
        return { observe: () => undefined, disconnect: () => undefined }
      },
    }),
  }

  const lifeCycle = new LifeCycle()
  const pageObservable = new Observable<PageEvent>()
  const collected: Array<{ route: string; metrics: any }> = []
  lifeCycle.subscribe(LifeCycleEventType.PERFORMANCE_ENTRY_COLLECTED, (event: any) => collected.push(event))
  const collection = startPerformanceCollection(lifeCycle, pageObservable)

  return {
    collected,
    pageObservable,
    emit: (entries: Entry[]) => emit(entries),
    cleanup: () => {
      collection.stop()
      ;(globalThis as any).wx = originalWx
    },
  }
}

function paints(collected: Array<{ metrics: any }>, name: 'fcp' | 'lcp') {
  return collected.map((event) => event.metrics.performance?.[name]?.timestamp).filter((value) => value !== undefined)
}

test('a later LCP candidate on the same page stays relative to the first render', () => {
  const { collected, emit, cleanup } = setup()
  try {
    const route = 'pages/search/index'
    emit([{ entryType: 'render', name: 'firstRender', path: route, startTime: T0, duration: 20 }])
    emit([{ entryType: 'render', name: 'largestContentfulPaint', path: route, startTime: T0 + 150 }])
    emit([{ entryType: 'render', name: 'largestContentfulPaint', path: route, startTime: T0 + 900 }])

    assert.deepEqual(paints(collected, 'lcp'), [150_000_000, 900_000_000])
  } finally {
    cleanup()
  }
})

test('FCP is relative to the first render, and paints before it are not reported', () => {
  const { collected, emit, cleanup } = setup()
  try {
    const route = 'pages/home/index'
    emit([{ entryType: 'render', name: 'firstRender', path: route, startTime: T0, duration: 20 }])
    emit([
      { entryType: 'render', name: 'firstContentfulPaint', path: route, startTime: T0 + 40 },
      { entryType: 'render', name: 'largestContentfulPaint', path: route, startTime: T0 - 5 },
    ])

    assert.deepEqual(paints(collected, 'fcp'), [40_000_000])
    assert.deepEqual(paints(collected, 'lcp'), [])
  } finally {
    cleanup()
  }
})

test('a new first render of the route replaces the baseline', () => {
  const { collected, emit, cleanup } = setup()
  try {
    const route = 'pages/list/index'
    emit([{ entryType: 'render', name: 'firstRender', path: route, startTime: T0, duration: 20 }])
    emit([{ entryType: 'render', name: 'firstRender', path: route, startTime: T0 + 5_000, duration: 20 }])
    emit([{ entryType: 'render', name: 'largestContentfulPaint', path: route, startTime: T0 + 5_300 }])

    assert.deepEqual(paints(collected, 'lcp'), [300_000_000])
  } finally {
    cleanup()
  }
})

test('paint entries without a first render baseline are not reported', () => {
  const { collected, emit, cleanup } = setup()
  try {
    const route = 'pages/home/index'
    emit([
      { entryType: 'render', name: 'firstContentfulPaint', path: route, startTime: T0 + 40 },
      { entryType: 'render', name: 'largestContentfulPaint', path: route, startTime: T0 + 60 },
    ])

    assert.deepEqual(paints(collected, 'fcp'), [])
    assert.deepEqual(paints(collected, 'lcp'), [])
  } finally {
    cleanup()
  }
})

test('the baseline is cleared when the page unloads', () => {
  const { collected, emit, pageObservable, cleanup } = setup()
  try {
    const route = 'pages/detail/index'
    emit([{ entryType: 'render', name: 'firstRender', path: route, startTime: T0, duration: 20 }])
    pageObservable.notify({ route, lifecycle: 'unload', time: T0 + 500 } as PageEvent)
    emit([{ entryType: 'render', name: 'largestContentfulPaint', path: route, startTime: T0 + 900 }])

    assert.deepEqual(paints(collected, 'lcp'), [])
  } finally {
    cleanup()
  }
})

test('first render detail drops times earlier than the render start', () => {
  const { collected, emit, cleanup } = setup()
  try {
    emit([
      {
        entryType: 'render',
        name: 'firstRender',
        path: 'pages/home/index',
        startTime: T0,
        duration: 30,
        viewLayerReadyTime: T0 - 12,
        initDataSendTime: T0 + 2,
        viewLayerRenderEndTime: T0 + 25,
      },
    ])

    assert.deepEqual(collected[0].metrics.first_render_detail, {
      view_layer_ready_time: undefined,
      init_data_send_time: 2_000_000,
      init_data_recv_time: undefined,
      view_layer_render_start_time: undefined,
      view_layer_render_end_time: 25_000_000,
    })
  } finally {
    cleanup()
  }
})
