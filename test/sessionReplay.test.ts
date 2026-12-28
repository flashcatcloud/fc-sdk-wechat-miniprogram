import test from 'node:test'
import assert from 'node:assert/strict'
import { inflate } from 'pako'
import {
  buildScreen,
  diffWireframes,
  toHexColor,
  toSafeImageUrl,
  WireframeIds,
} from '../packages/miniprogram-session-replay/src/domain/wireframes'
import type { QueriedNode, Screen, Wireframe } from '../packages/miniprogram-session-replay/src/domain/wireframes'
import { SegmentRecorder } from '../packages/miniprogram-session-replay/src/domain/segmentRecorder'
import type { RumView, Segment } from '../packages/miniprogram-session-replay/src/domain/segmentRecorder'
import { buildReplayBody, encodeUtf8 } from '../packages/miniprogram-session-replay/src/transport/segmentUploader'
import { createCaptureController, isSessionSampled, makeSessionReplayPublicApi } from '../packages/miniprogram-session-replay/src/sessionReplay'
import { startRumAssembly } from '../packages/miniprogram-rum/src/domain/assembly'
import { LifeCycle, LifeCycleEventType } from '../packages/miniprogram-rum/src/domain/lifeCycle'
import { startGlobalContext } from '../packages/miniprogram-rum/src/domain/contexts/globalContext'
import { startUserContext } from '../packages/miniprogram-rum/src/domain/contexts/userContext'
import type { RumEvent } from '../packages/miniprogram-rum/src/rumEvent.types'
import type { RumReplayState } from '../packages/miniprogram-rum/src/domain/assembly'
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { markWxml } = require('../packages/miniprogram-session-replay/bin/markWxml')

const VIEWPORT = { width: 390, height: 600 }

function node(fci: string, extra: Partial<QueriedNode> = {}): QueriedNode {
  return {
    dataset: { fci },
    left: 10,
    top: 20,
    width: 100,
    height: 40,
    'background-color': 'rgba(0, 0, 0, 0)',
    color: 'rgb(17, 17, 17)',
    'font-size': '16px',
    'border-top-width': '0px',
    'border-radius': '0px',
    opacity: '1',
    visibility: 'visible',
    ...extra,
  }
}

test('toHexColor converts css colors and drops transparent ones', () => {
  assert.equal(toHexColor('rgb(37, 99, 235)'), '#2563ebff')
  assert.equal(toHexColor('rgba(0, 0, 0, 0.5)'), '#00000080')
  assert.equal(toHexColor('rgba(0, 0, 0, 0)'), undefined)
  assert.equal(toHexColor('transparent'), undefined)
})

test('toSafeImageUrl accepts public HTTPS URLs and rejects local or unsafe values', () => {
  assert.equal(toSafeImageUrl('https://cdn.example.com/a.png?w=100'), 'https://cdn.example.com/a.png?w=100')
  assert.equal(toSafeImageUrl('/images/local.png'), undefined)
  assert.equal(toSafeImageUrl('http://insecure.example.com/a.png'), undefined)
  assert.equal(toSafeImageUrl('wxfile://tmp_123.png'), undefined)
  assert.equal(toSafeImageUrl('https://cdn.example.com/a"b.png'), undefined)
  assert.equal(toSafeImageUrl('https://cdn.example.com/a)b.png'), undefined)
})

test('buildScreen draws backgrounds, borders and text', () => {
  const screen = buildScreen([
    node('a-0', { 'background-color': 'rgb(13, 23, 40)', 'border-radius': '12px', 'border-top-width': '1px', 'border-top-color': 'rgb(1, 2, 3)' }),
    node('a-1', { dataset: { fci: 'a-1', fct: '已初始化' }, 'text-align': 'right' }),
  ], VIEWPORT, 'mask-sensitive-inputs', new WireframeIds())
  assert.equal(screen.width, 390)
  const [card, label] = screen.wireframes
  assert.equal(card.type, 'shape')
  assert.equal(card.shapeStyle?.backgroundColor, '#0d1728ff')
  assert.equal(card.shapeStyle?.cornerRadius, 12)
  assert.deepEqual(card.border, { color: '#010203ff', width: 1 })
  assert.equal(label.type, 'text')
  assert.equal(label.text, '已初始化')
  assert.equal(label.textPosition?.alignment.horizontal, 'right')
  assert.equal(screen.wireframes.length, 2)
})

test('buildScreen masks text and inputs by privacy level', () => {
  const nodes = [
    node('a-0', { dataset: { fci: 'a-0', fct: 'Order 1001' } }),
    node('a-1', { dataset: { fci: 'a-1', fcn: 'input' }, value: 'alice' }),
    node('a-2', { dataset: { fci: 'a-2', fcn: 'input' }, value: 'hunter2', password: true }),
    node('a-3', { dataset: { fci: 'a-3', fcn: 'input' }, value: '', placeholder: 'Phone' }),
  ]
  const texts = (privacy: 'mask-all' | 'mask-sensitive-inputs' | 'mask-all-inputs') =>
    buildScreen(nodes, VIEWPORT, privacy, new WireframeIds()).wireframes.map((w) => w.text)
  assert.deepEqual(texts('mask-sensitive-inputs'), ['Order 1001', 'alice', '***', 'Phone'])
  assert.deepEqual(texts('mask-all-inputs'), ['Order 1001', '***', '***', 'Phone'])
  assert.deepEqual(texts('mask-all'), ['xxxxx xxxx', '***', '***', 'xxxxx'])
})

test('buildScreen renders public HTTPS images when unmasked and falls back to placeholder otherwise', () => {
  const nodes = [
    node('img-0', {
      dataset: { fci: 'img-0', fcn: 'image' },
      src: 'https://cdn.example.com/banner.jpg',
      mode: 'aspectFill',
      'border-radius': '8px',
    }),
    node('img-1', {
      dataset: { fci: 'img-1', fcn: 'image' },
      src: 'https://cdn.example.com/stretch.jpg',
      mode: 'scaleToFill',
    }),
    node('img-2', {
      dataset: { fci: 'img-2', fcn: 'image' },
      src: '/images/local-logo.png',
    }),
  ]

  const unmasked = buildScreen(nodes, VIEWPORT, 'mask-sensitive-inputs', new WireframeIds())
  assert.equal(unmasked.wireframes.length, 3)
  assert.equal(unmasked.wireframes[0].type, 'image')
  assert.equal(unmasked.wireframes[0].url, 'https://cdn.example.com/banner.jpg')
  assert.equal(unmasked.wireframes[0].imageMode, 'aspectFill')
  assert.equal(unmasked.wireframes[0].shapeStyle?.cornerRadius, 8)
  assert.equal(unmasked.wireframes[1].type, 'image')
  assert.equal(unmasked.wireframes[1].imageMode, undefined)
  assert.equal(unmasked.wireframes[2].type, 'placeholder')
  assert.equal(unmasked.wireframes[2].label, 'Image')

  const maskedAll = buildScreen(nodes, VIEWPORT, 'mask-all', new WireframeIds())
  assert.deepEqual(maskedAll.wireframes.map((w) => w.type), ['placeholder', 'placeholder', 'placeholder'])

  const explicitMasked = buildScreen(nodes, VIEWPORT, 'mask-sensitive-inputs', new WireframeIds(), { maskImages: true })
  assert.deepEqual(explicitMasked.wireframes.map((w) => w.type), ['placeholder', 'placeholder', 'placeholder'])
})

test('buildScreen draws media as placeholders and skips what does not show', () => {
  const screen = buildScreen([
    node('a-0', { dataset: { fci: 'a-0', fcn: 'image' } }),
    node('a-1', { 'background-color': 'rgb(1, 1, 1)', visibility: 'hidden' }),
    node('a-2', { 'background-color': 'rgb(1, 1, 1)', top: 700 }),
    node('a-3', { 'background-color': 'rgb(1, 1, 1)', top: 580 }),
  ], VIEWPORT, 'mask-all', new WireframeIds())
  assert.deepEqual(screen.wireframes.map((w) => w.type), ['placeholder', 'shape'])
  assert.equal(screen.wireframes[0].label, 'Image')
  assert.deepEqual(screen.wireframes[1].clip, { top: 0, bottom: 20, left: 0, right: 0 })
})

test('buildScreen enforces maxWireframes after skipping off-screen nodes', () => {
  const nodes = [
    node('off-0', { 'background-color': 'rgb(1, 1, 1)', top: 900 }),
    node('vis-0', { 'background-color': 'rgb(1, 1, 1)', top: 10 }),
    node('vis-1', { 'background-color': 'rgb(2, 2, 2)', top: 60 }),
    node('vis-2', { 'background-color': 'rgb(3, 3, 3)', top: 110 }),
  ]
  const screen = buildScreen(nodes, VIEWPORT, 'mask-all', new WireframeIds(), { maxWireframes: 2 })
  assert.equal(screen.wireframes.length, 2)
  assert.deepEqual(screen.wireframes.map((w) => w.y), [10, 60])
})

test('buildScreen keeps ids stable for repeated template nodes', () => {
  const ids = new WireframeIds()
  const bg = { 'background-color': 'rgb(1, 1, 1)' }
  const first = buildScreen([node('row', bg), node('row', { ...bg, top: 80 })], VIEWPORT, 'mask-all', ids)
  const again = buildScreen([node('row', bg), node('row', { ...bg, top: 80 })], VIEWPORT, 'mask-all', ids)
  assert.notEqual(first.wireframes[0].id, first.wireframes[1].id)
  assert.deepEqual(again.wireframes.map((w) => w.id), first.wireframes.map((w) => w.id))
})

function shape(id: number, color: string): Wireframe {
  return { id, type: 'shape', x: 0, y: id, width: 10, height: 10, shapeStyle: { backgroundColor: color } }
}

test('diffWireframes returns undefined when screens match', () => {
  const a = [shape(2, '#111111ff'), shape(4, '#222222ff')]
  assert.equal(diffWireframes(a, [shape(2, '#111111ff'), shape(4, '#222222ff')]), undefined)
})

test('diffWireframes separates adds, removes, updates, type changes and field removals', () => {
  const before: Wireframe[] = [
    shape(2, '#111111ff'),
    { ...shape(4, '#222222ff'), border: { color: '#000000ff', width: 1 } },
    { id: 6, type: 'placeholder', x: 0, y: 20, width: 50, height: 50, label: 'Image' },
  ]
  const after: Wireframe[] = [
    shape(2, '#333333ff'),
    shape(4, '#222222ff'), // lost border → remove + add
    { id: 6, type: 'image', x: 0, y: 20, width: 50, height: 50, url: 'https://cdn.example.com/a.png' }, // type changed → remove + add
    shape(8, '#444444ff'),
  ]
  const diff = diffWireframes(before, after)
  assert.ok(diff)
  assert.deepEqual(diff.updates.map((w) => w.id), [2])
  assert.deepEqual(diff.removes.map((r) => r.id), [4, 6])
  assert.deepEqual(diff.adds.map((a) => a.wireframe.id), [4, 6, 8])
})

class Harness {
  time = 1000
  view: RumView | undefined = { applicationId: 'app', sessionId: 's1', viewId: 'v1' }
  uploaded: Segment[] = []
  recorder = new SegmentRecorder(() => this.view, (s) => this.uploaded.push(s), () => this.time)
}

function screenOf(color: string): Screen {
  return { width: 390, height: 600, wireframes: [shape(2, color)] }
}

const kinds = (segment: Segment) =>
  segment.records.map((r) => (r.type === 11 ? `11/${String(r.data.source)}` : String(r.type))).join(',')

test('SegmentRecorder starts each segment with a full snapshot', () => {
  const h = new Harness()
  assert.equal(h.recorder.onScreen(screenOf('#a')), true)
  assert.equal(h.recorder.onScreen(screenOf('#a')), false)
  h.time = 1100
  assert.equal(h.recorder.onScreen(screenOf('#b')), true)
  h.time = 1200
  h.recorder.onTap(5.4, 6.6)
  h.recorder.flush()
  assert.equal(h.uploaded.length, 1)
  const [segment] = h.uploaded
  assert.equal(kinds(segment), '4,6,10,11/0,11/9,11/9')
  assert.deepEqual([segment.start, segment.end, segment.records_count, segment.index_in_view], [1000, 1200, 6, 0])
  assert.equal(segment.source, 'miniprogram')
  assert.deepEqual(segment.records[4].data, { source: 9, pointerEventType: 'down', pointerType: 'touch', pointerId: 0, x: 5, y: 7 })
  // Nothing new since: nothing to send.
  h.recorder.flush()
  assert.equal(h.uploaded.length, 1)
})

test('SegmentRecorder starts a new view from its own first capture', () => {
  const h = new Harness()
  h.recorder.onScreen(screenOf('#a'))
  h.view = { applicationId: 'app', sessionId: 's1', viewId: 'v2' }
  // Before the new page is captured there is nothing of it to show.
  h.recorder.onTap(1, 1)
  h.recorder.flush()
  assert.deepEqual(h.uploaded.map((s) => s.view.id), ['v1'])
  h.recorder.onScreen(screenOf('#b'))
  h.recorder.flush()
  assert.deepEqual(h.uploaded.map((s) => s.view.id), ['v1', 'v2'])
  const snapshot = h.uploaded[1].records[2].data.wireframes as Wireframe[]
  assert.equal(snapshot[0].shapeStyle?.backgroundColor, '#b')
  assert.equal(h.uploaded[1].index_in_view, 0)
})

test('SegmentRecorder records nothing while RUM does not track the session', () => {
  const h = new Harness()
  h.view = undefined
  assert.equal(h.recorder.onScreen(screenOf('#a')), false)
  h.recorder.onTap(1, 1)
  h.recorder.flush()
  assert.equal(h.uploaded.length, 0)
})

test('encodeUtf8 and buildReplayBody handle multi-byte UTF-8 and zlib framing', () => {
  const sample = '你好世界🚀'
  assert.deepEqual(Buffer.from(encodeUtf8(sample)), Buffer.from(sample, 'utf8'))

  const h = new Harness()
  h.recorder.onScreen(screenOf('#a'))
  h.recorder.onTap(1, 1)
  h.recorder.flush()
  const body = Buffer.from(buildReplayBody(h.uploaded[0], 'XX'))
  const text = body.toString('latin1')
  assert.match(text, /name="segment"; filename="s1-1000"/)
  const eventJson = text.slice(text.indexOf('filename="blob"'))
  const event = JSON.parse(Buffer.from(eventJson.slice(eventJson.indexOf('\r\n\r\n') + 4, eventJson.indexOf('\r\n--XX--')), 'latin1').toString('utf8'))
  assert.equal(Array.isArray(event), false)
  assert.equal(event.records, undefined)
  assert.equal(event.view.id, 'v1')
  assert.equal(event.creation_reason, 'init')
  const start = body.indexOf('\r\n\r\n') + 4
  const end = body.indexOf('\r\n--XX\r\n')
  assert.equal(event.compressed_segment_size, end - start)
  const segment = JSON.parse(Buffer.from(inflate(body.subarray(start, end))).toString('utf8'))
  assert.equal(segment.records.length, 5)
  assert.equal(event.raw_segment_size, Buffer.byteLength(`${JSON.stringify(segment)}\n`))
})

test('isSessionSampled draws once per session id', () => {
  assert.equal(isSessionSampled('00000000-0000', 1), true)
  assert.equal(isSessionSampled('ffffffff-0000', 99), false)
  assert.equal(isSessionSampled('ffffffff-0000', 100), true)
  assert.equal(isSessionSampled('00000000-0000', 0), false)
})

class FakeClock {
  nowMs = 1000
  private nextId = 1
  timers = new Map<number, { fn: () => void; at: number; delay: number }>()

  schedule = (fn: () => void, delayMs: number) => {
    const id = this.nextId++
    this.timers.set(id, { fn, at: this.nowMs + delayMs, delay: delayMs })
    return id as unknown as ReturnType<typeof setTimeout>
  }

  cancel = (id: ReturnType<typeof setTimeout>) => {
    this.timers.delete(id as unknown as number)
  }

  lastDelay(): number | undefined {
    const entries = [...this.timers.values()]
    return entries.length > 0 ? entries[entries.length - 1].delay : undefined
  }

  advance(ms: number): void {
    const target = this.nowMs + ms
    while (true) {
      let earliestId: number | undefined
      let earliestAt = Infinity
      for (const [id, t] of this.timers) {
        if (t.at <= target && t.at < earliestAt) {
          earliestAt = t.at
          earliestId = id
        }
      }
      if (earliestId === undefined) {
        break
      }
      const entry = this.timers.get(earliestId)!
      this.timers.delete(earliestId)
      this.nowMs = entry.at
      entry.fn()
    }
    this.nowMs = target
  }
}

test('createCaptureController drops stale async capture after route change', () => {
  const clock = new FakeClock()
  const pageA = { route: 'pages/a/index' }
  const pageB = { route: 'pages/b/index' }
  let activePage = pageA
  let activeView: RumView = { applicationId: 'app', sessionId: 's1', viewId: 'vA' }
  const pending: Array<{ page: unknown; cb: (nodes: QueriedNode[]) => void }> = []
  const screens: Array<{ viewId: string; color?: string }> = []

  const ctrl = createCaptureController({
    getCurrentPage: () => activePage,
    getCurrentView: () => activeView,
    getViewport: () => VIEWPORT,
    queryNodes: (page, cb) => pending.push({ page, cb }),
    onScreen: (screen) => {
      screens.push({ viewId: activeView.viewId, color: screen.wireframes[0]?.shapeStyle?.backgroundColor })
      return true
    },
    flush: () => {},
    privacy: 'mask-all',
    maskImages: true,
    captureIntervalMs: 400,
    maxWireframes: 250,
    now: () => clock.nowMs,
    schedule: clock.schedule,
    cancel: clock.cancel,
  })

  ctrl.start()
  clock.advance(50)
  assert.equal(pending.length, 1)

  // Switch to page B while page A's async query is still in flight.
  activePage = pageB
  activeView = { applicationId: 'app', sessionId: 's1', viewId: 'vB' }
  ctrl.notifyPageChange()

  // Page A's query finishes late: must be discarded, never recorded under vB.
  pending.shift()!.cb([node('a-0', { 'background-color': 'rgb(255, 0, 0)' })])
  assert.equal(screens.length, 0)

  // Next scheduled capture queries page B and records it under vB.
  clock.advance(50)
  assert.equal(pending.length, 1)
  assert.equal(pending[0].page, pageB)
  pending.shift()!.cb([node('b-0', { 'background-color': 'rgb(0, 255, 0)' })])
  assert.deepEqual(screens, [{ viewId: 'vB', color: '#00ff00ff' }])
})

test('createCaptureController enforces single in-flight, idle backoff, and slow-query backoff', () => {
  const clock = new FakeClock()
  const page = { route: 'pages/list/index' }
  const view: RumView = { applicationId: 'app', sessionId: 's1', viewId: 'v1' }
  const pending: Array<(nodes: QueriedNode[]) => void> = []
  let changed = false

  const ctrl = createCaptureController({
    getCurrentPage: () => page,
    getCurrentView: () => view,
    getViewport: () => VIEWPORT,
    queryNodes: (_p, cb) => pending.push(cb),
    onScreen: () => changed,
    flush: () => {},
    privacy: 'mask-all',
    maskImages: true,
    captureIntervalMs: 400,
    maxWireframes: 250,
    now: () => clock.nowMs,
    schedule: clock.schedule,
    cancel: clock.cancel,
  })

  ctrl.start()
  clock.advance(50)
  assert.equal(pending.length, 1)

  // Interaction while query is in flight must not spawn a second concurrent query.
  ctrl.notifyInteraction()
  clock.advance(100)
  assert.equal(pending.length, 1)

  // Fast unchanged captures back off to 1500ms after 3 unchanged frames.
  pending.shift()!([node('n-0')])
  assert.equal(clock.lastDelay(), 400)
  clock.advance(400)
  pending.shift()!([node('n-0')])
  assert.equal(clock.lastDelay(), 400)
  clock.advance(400)
  pending.shift()!([node('n-0')])
  assert.equal(clock.lastDelay(), 1500)

  // Interaction immediately resets idle backoff and captures promptly.
  ctrl.notifyInteraction()
  assert.equal(clock.lastDelay(), 80)
  clock.advance(80)
  assert.equal(pending.length, 1)

  // Slow query (200ms) stretches next delay to 200 * 4 = 800ms even when screen changed.
  changed = true
  clock.nowMs += 200
  pending.shift()!([node('n-0')])
  assert.equal(clock.lastDelay(), 800)
})

test('createCaptureController recovers from dropped query callback and respects pause/resume', () => {
  const clock = new FakeClock()
  const page = { route: 'pages/home/index' }
  const view: RumView = { applicationId: 'app', sessionId: 's1', viewId: 'v1' }
  const pending: Array<(nodes: QueriedNode[]) => void> = []
  let flushed = 0
  let recorded = 0

  const ctrl = createCaptureController({
    getCurrentPage: () => page,
    getCurrentView: () => view,
    getViewport: () => VIEWPORT,
    queryNodes: (_p, cb) => pending.push(cb),
    onScreen: () => { recorded++; return true },
    flush: () => { flushed++ },
    privacy: 'mask-all',
    maskImages: true,
    captureIntervalMs: 400,
    maxWireframes: 250,
    now: () => clock.nowMs,
    schedule: clock.schedule,
    cancel: clock.cancel,
  })

  ctrl.start()
  clock.advance(50)
  const droppedCallback = pending.shift()!
  // Host never invokes callback; after 5000ms safety timeout, controller recovers.
  clock.advance(5000)
  clock.advance(3000)
  assert.equal(pending.length, 1)
  // Late dropped callback from timed-out query must be ignored.
  droppedCallback([node('stale')])
  assert.equal(recorded, 0)

  // Pause invalidates the new in-flight query and flushes.
  ctrl.pause()
  assert.equal(flushed, 1)
  pending.shift()!([node('pre-pause')])
  assert.equal(recorded, 0)

  // Resume restarts polling cleanly.
  ctrl.resume()
  clock.advance(50)
  assert.equal(pending.length, 1)
  pending.shift()!([node('resumed', { 'background-color': 'rgb(1, 2, 3)' })])
  assert.equal(recorded, 1)
})

test('markWxml marks elements, copies text including double quotes and leaves templates alone', () => {
  const marked: string = markWxml([
    '<view class="card {{a > b ? \'x\' : \'y\'}}">',
    '  <text>{{ok ? \'已\' : \'未\'}}</text>',
    '  <text>{{ok ? "yes" : "no"}}</text>',
    '  <text>{{a<b ? "lt" : "ge"}}</text>',
    '  <text>{{ok ? "it\'s" : \'no\'}}</text>',
    '  <text><!-- comment -->Hello</text>',
    '  <view class=bare>总价 <text>{{p}}</text> 元</view>',
    '  <input value="{{v}}" />',
    '  <block wx:if="{{show}}"><image src="a.png"></image></block>',
    '  <!-- <view>comment</view> -->',
    '</view>',
  ].join('\n'), 'pages/index.wxml')

  assert.match(marked, /<view class="card \{\{a > b \? 'x' : 'y'\}\} fc-r" data-fci="\w{6}-0">/)
  assert.match(marked, /<text class="fc-r" data-fci="\w{6}-1" data-fct="\{\{ok \? '已' : '未'\}\}">/)
  assert.match(marked, /<text class="fc-r" data-fci="\w{6}-2" data-fct='\{\{ok \? "yes" : "no"\}\}'>/)
  assert.match(marked, /<text class="fc-r" data-fci="\w{6}-3" data-fct='\{\{a<b \? "lt" : "ge"\}\}'>/)
  assert.match(marked, /<text class="fc-r" data-fci="\w{6}-4" data-fct="\{\{ok \? 'it\\'s' : 'no'\}\}">/)
  assert.match(marked, /<text class="fc-r" data-fci="\w{6}-5" data-fct="Hello">/)
  // Mixed text + child element: parent keeps unquoted class normalized without overlapping data-fct, child gets data-fct.
  assert.match(marked, /<view class="bare fc-r" data-fci="\w{6}-6">总价 <text class="fc-r" data-fci="\w{6}-7" data-fct="\{\{p\}\}">/)
  assert.match(marked, /<input value="\{\{v\}\}"\s* class="fc-r" data-fci="\w{6}-8" data-fcn="input"\/>/)
  assert.match(marked, /<block wx:if="\{\{show\}\}"><image src="a.png" class="fc-r" data-fci="\w{6}-9" data-fcn="image">/)
  assert.match(marked, /<!-- <view>comment<\/view> -->/)

  const tricky: string = markWxml('<wxs module="m">function f(a,b){return a<b}</wxs>\n<view title="x class=\'y\'" class="{{a?"b":"c"}}">a < b</view>', 'k')
  assert.match(tricky, /<wxs module="m">function f\(a,b\)\{return a<b\}<\/wxs>/)
  assert.match(tricky, /<view title="x class='y'" class="\{\{a\?"b":"c"\}\} fc-r" data-fci="\w{6}-0" data-fct="a < b">a < b<\/view>/)
  assert.equal(markWxml(marked, 'pages/index.wxml'), marked)
})

test('startRumAssembly populates session.has_replay and sampled_for_replay from replay state provider', () => {
  const lifeCycle = new LifeCycle()
  const collected: RumEvent[] = []
  lifeCycle.subscribe(LifeCycleEventType.RUM_EVENT_COLLECTED, (e) => collected.push(e))

  let currentSessionId = '00000000-0000-4000-8000-000000000000'
  const assembly = startRumAssembly({
    lifeCycle,
    configuration: {
      clientToken: 'token',
      applicationId: 'app',
      site: 'browser.flashcat.cloud',
      sessionSampleRate: 100,
      trackAnonymousUser: false,
      eventRateLimiterThreshold: 100,
      trackPages: true,
      trackActions: true,
      trackRequests: true,
      trackErrors: true,
      trackPerformance: true,
      tracing: { enabled: false, sampleRate: 0, headerName: 'traceparent' },
      flushInterval: 15000,
      batchBytesLimit: 16384,
      batchMessagesLimit: 50,
      debug: false,
      remoteConfigurationEnabled: false,
    } as any,
    sessionManager: {
      findSession: () => ({ id: currentSessionId, isTracked: true, createdAt: 1000, lastActivity: 1000 }),
      renew: () => ({ id: currentSessionId, isTracked: true, createdAt: 1000, lastActivity: 1000 }),
      expand: () => undefined,
      expire: () => undefined,
      setForcedSession: () => undefined,
    } as any,
    globalContext: startGlobalContext(),
    userContext: startUserContext(),
    getCurrentPage: () => ({ id: 'v1', name: 'pages/index/index', startTime: 1000 }),
    getReplayState: (sessionId): RumReplayState => {
      const sampled = isSessionSampled(sessionId, 50)
      return { hasReplay: sampled, sampledForReplay: sampled }
    },
    adapter: {
      getNetworkType: () => undefined,
      onNetworkStatusChange: () => undefined,
    } as any,
  })

  try {
    lifeCycle.notify(LifeCycleEventType.RAW_RUM_EVENT_COLLECTED, {
      date: 1000,
      type: 'error',
      error: { id: 'e1', message: 'boom', source: 'custom' },
    })
    currentSessionId = 'ffffffff-0000-4000-8000-000000000000'
    lifeCycle.notify(LifeCycleEventType.RAW_RUM_EVENT_COLLECTED, {
      date: 2000,
      type: 'error',
      error: { id: 'e2', message: 'boom2', source: 'custom' },
    })
  } finally {
    assembly.stop()
  }

  assert.equal(collected.length, 2)
  assert.equal(collected[0].session.has_replay, true)
  assert.equal(collected[0].session.sampled_for_replay, true)
  assert.equal(collected[1].session.has_replay, false)
  assert.equal(collected[1].session.sampled_for_replay, false)
})

test('sessionReplay.init registers replay state provider on RUM API', () => {
  const globals = globalThis as any
  const saved = { Page: globals.Page, Component: globals.Component, getCurrentPages: globals.getCurrentPages, wx: globals.wx, setInterval: globals.setInterval, setTimeout: globals.setTimeout }
  const timers: Array<ReturnType<typeof setTimeout>> = []
  let provider: ((sessionId: string) => RumReplayState) | undefined

  globals.Page = (opts: any) => opts
  globals.Component = (opts: any) => opts
  globals.getCurrentPages = () => []
  globals.wx = { onAppHide: () => undefined, onAppShow: () => undefined }
  globals.setInterval = () => 0
  globals.setTimeout = (fn: () => void, ms: number) => {
    const id = saved.setTimeout(fn, ms)
    timers.push(id)
    return id
  }

  try {
    const replayApi = makeSessionReplayPublicApi()
    replayApi.init(
      {
        getInitConfiguration: () => ({ clientToken: 't', applicationId: 'a' }),
        getInternalContext: () => undefined,
        setReplayStateProvider: (p: (sessionId: string) => RumReplayState) => {
          provider = p
        },
      } as any,
      { sessionReplaySampleRate: 50 },
    )
    assert.ok(provider)
    assert.deepEqual(provider('00000000-0000'), { hasReplay: true, sampledForReplay: true })
    assert.deepEqual(provider('ffffffff-0000'), { hasReplay: false, sampledForReplay: false })
  } finally {
    timers.forEach((id) => clearTimeout(id))
    Object.assign(globals, saved)
  }
})
