import test from 'node:test'
import assert from 'node:assert/strict'
import { inflate } from 'pako'
import {
  buildScreen,
  diffWireframes,
  toGradientFallbackColor,
  toHexColor,
  toSafeImageUrl,
  WireframeIds,
} from '../packages/miniprogram-session-replay/src/domain/wireframes'
import type { QueriedNode, Screen, Wireframe } from '../packages/miniprogram-session-replay/src/domain/wireframes'
import { SegmentRecorder } from '../packages/miniprogram-session-replay/src/domain/segmentRecorder'
import type { RumView, Segment } from '../packages/miniprogram-session-replay/src/domain/segmentRecorder'
import { buildReplayBody, encodeUtf8 } from '../packages/miniprogram-session-replay/src/transport/segmentUploader'
import {
  createCaptureController,
  isSessionSampled,
  makeSessionReplayPublicApi,
  mapRemotePrivacyLevel,
} from '../packages/miniprogram-session-replay/src/sessionReplay'
import { startRumAssembly } from '../packages/miniprogram-rum/src/domain/assembly'
import { createRemoteConfigurationController } from '../packages/miniprogram-rum/src/domain/configuration/remoteConfiguration'
import { LifeCycle, LifeCycleEventType } from '../packages/miniprogram-rum/src/domain/lifeCycle'
import { startGlobalContext } from '../packages/miniprogram-rum/src/domain/contexts/globalContext'
import { startUserContext } from '../packages/miniprogram-rum/src/domain/contexts/userContext'
import type { RumEvent } from '../packages/miniprogram-rum/src/rumEvent.types'
import type { RumReplayState } from '../packages/miniprogram-rum/src/domain/assembly'
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { markWxml } = require('../packages/miniprogram-session-replay/bin/markWxml')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const flashcatReplayTaroPlugin = require('../packages/miniprogram-session-replay/plugins/taro')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { flashcatReplayVitePlugin } = require('../packages/miniprogram-session-replay/plugins/vite')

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
    getPrivacy: () => 'mask-all',
    getMaskImages: () => true,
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
    getPrivacy: () => 'mask-all',
    getMaskImages: () => true,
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
    getPrivacy: () => 'mask-all',
    getMaskImages: () => true,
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

  assert.match(marked, /<view class="card \{\{a > b \? 'x' : 'y'\}\} fc-r" data-fci="\w{6}-0" capture-bind:tap="__fcReplayTap">/)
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
  assert.match(tricky, /<view title="x class='y'" class="\{\{a\?"b":"c"\}\} fc-r" data-fci="\w{6}-0" capture-bind:tap="__fcReplayTap" data-fct="a < b">a < b<\/view>/)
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
    assert.deepEqual(provider('00000000-0000'), { hasReplay: true, sampledForReplay: true, replaySampleRate: 50 })
    assert.deepEqual(provider('ffffffff-0000'), { hasReplay: false, sampledForReplay: false, replaySampleRate: 50 })
  } finally {
    timers.forEach((id) => clearTimeout(id))
    Object.assign(globals, saved)
  }
})

test('SegmentRecorder withholds segments for sessionReplayOnError, prunes past 60s, and releases on error', () => {
  const h = new Harness()
  h.view = { applicationId: 'app', sessionId: 's1', viewId: 'v1', withheld: true }

  // Segment 0 at t=1000..1100 (will expire past 60s window)
  h.time = 1000
  h.recorder.onScreen(screenOf('#1'))
  h.time = 1100
  h.recorder.flush()
  assert.equal(h.uploaded.length, 0)

  // Segment 1 at t=50000..50100 (within 60s window)
  h.time = 50_000
  h.recorder.onScreen(screenOf('#2'))
  h.time = 50_100
  h.recorder.flush()
  assert.equal(h.uploaded.length, 0)

  // Error fires at t=70000: segment 0 expired (70000 - 60000 = 10000 > 1100), segment 1 + pending ship cleanly
  h.time = 70_000
  h.recorder.onScreen(screenOf('#3'))
  h.view = { applicationId: 'app', sessionId: 's1', viewId: 'v1', withheld: false }
  assert.equal(h.recorder.release('s1'), true)
  assert.equal(h.uploaded.length, 2)
  assert.deepEqual(h.uploaded.map((s) => s.index_in_view), [0, 1])

  // Unreleased withheld segments are dropped when session changes without error
  const h2 = new Harness()
  h2.view = { applicationId: 'app', sessionId: 's-old', viewId: 'v1', withheld: true }
  h2.recorder.onScreen(screenOf('#a'))
  h2.recorder.flush()
  h2.view = { applicationId: 'app', sessionId: 's-new', viewId: 'v2', withheld: true }
  h2.recorder.onScreen(screenOf('#b'))
  assert.equal(h2.recorder.release('s-old'), false)
  assert.equal(h2.uploaded.length, 0)

  // When all buffered segments expired past 60s, the released pending segment still starts at index_in_view = 0
  const h3 = new Harness()
  h3.view = { applicationId: 'app', sessionId: 's3', viewId: 'v1', withheld: true }
  h3.time = 1000
  h3.recorder.onScreen(screenOf('#1'))
  h3.recorder.flush()
  h3.time = 80_000
  h3.recorder.onScreen(screenOf('#2'))
  assert.equal(h3.recorder.release('s3'), true)
  assert.equal(h3.uploaded.length, 1)
  assert.equal(h3.uploaded[0].index_in_view, 0)
})

test('startRumAssembly triggers onErrorAccepted only after beforeSend accepts and marks error has_replay', () => {
  const lifeCycle = new LifeCycle()
  const collected: RumEvent[] = []
  lifeCycle.subscribe(LifeCycleEventType.RUM_EVENT_COLLECTED, (e) => collected.push(e))

  let allowSend = false
  let released = 0
  const assembly = startRumAssembly({
    lifeCycle,
    configuration: {
      clientToken: 'token',
      applicationId: 'app',
      site: 'browser.flashcat.cloud',
      sessionSampleRate: 100,
      trackAnonymousUser: false,
      eventRateLimiterThreshold: 100,
      beforeSend: () => allowSend,
    } as any,
    sessionManager: {
      findSession: () => ({ id: 's1', isTracked: true, createdAt: 1000, lastActivity: 1000 }),
      renew: () => ({ id: 's1', isTracked: true, createdAt: 1000, lastActivity: 1000 }),
      expand: () => undefined,
      expire: () => undefined,
      setForcedSession: () => undefined,
    } as any,
    globalContext: startGlobalContext(),
    userContext: startUserContext(),
    getCurrentPage: () => ({ id: 'v1', name: 'pages/index/index', startTime: 1000 }),
    getReplayState: () => ({ hasReplay: false, sampledForReplay: false, replaySampleRate: 25 }),
    onErrorAccepted: () => {
      released++
      return true
    },
    adapter: { getNetworkType: () => undefined, onNetworkStatusChange: () => undefined } as any,
  })

  try {
    // Filtered error must not trigger replay release
    lifeCycle.notify(LifeCycleEventType.RAW_RUM_EVENT_COLLECTED, {
      date: 1000,
      type: 'error',
      error: { id: 'e1', message: 'ignored', source: 'custom' },
    })
    assert.equal(released, 0)
    assert.equal(collected.length, 0)

    // Accepted error triggers release and carries has_replay = true
    allowSend = true
    lifeCycle.notify(LifeCycleEventType.RAW_RUM_EVENT_COLLECTED, {
      date: 2000,
      type: 'error',
      error: { id: 'e2', message: 'real', source: 'custom' },
    })
    assert.equal(released, 1)
    assert.equal(collected.length, 1)
    assert.equal(collected[0].session.has_replay, true)

    // View event reports effective session_replay_sample_rate in _dd.configuration
    lifeCycle.notify(LifeCycleEventType.RAW_RUM_EVENT_COLLECTED, {
      date: 3000,
      type: 'view',
      _dd: {
        document_version: 1,
        format_version: 2,
        configuration: {
          session_sample_rate: 100,
          session_replay_sample_rate: 0,
          start_session_replay_recording_manually: false,
        },
      },
      view: { id: 'v1', url: 'pages/index/index', name: 'pages/index/index', is_active: true },
    } as any)
    assert.equal(collected.length, 2)
    assert.equal((collected[1] as any)._dd.configuration.session_replay_sample_rate, 25)
  } finally {
    assembly.stop()
  }
})

test('remoteConfiguration parses and persists replay knobs and mapRemotePrivacyLevel maps values', () => {
  assert.equal(mapRemotePrivacyLevel('mask'), 'mask-all')
  assert.equal(mapRemotePrivacyLevel('mask-user-input'), 'mask-all-inputs')
  assert.equal(mapRemotePrivacyLevel('allow'), 'mask-sensitive-inputs')
  assert.equal(mapRemotePrivacyLevel(undefined), undefined)

  const storage = new Map<string, unknown>()
  const requests: any[] = []
  const adapter = {
    request: (opts: any) => { requests.push(opts); return { abort: () => undefined } },
    getStorageSync: (k: string) => storage.get(k),
    setStorageSync: (k: string, v: unknown) => storage.set(k, v),
    removeStorageSync: (k: string) => storage.delete(k),
  } as any
  const config = {
    clientToken: 'tok',
    applicationId: 'app-rc',
    env: 'prod',
    version: '1.0.0',
    sessionSampleRate: 100,
    remoteConfigurationEnabled: true,
    remoteConfigurationSource: { site: 'browser.flashcat.cloud' },
  } as any

  const ctrl1 = createRemoteConfigurationController(adapter, config)
  ctrl1.fetch(0)
  assert.equal(requests.length, 1)
  requests[0].success({
    statusCode: 200,
    header: { ETag: '"v2"' },
    data: {
      schema_version: 1,
      version: 2,
      enabled: true,
      rum: {
        sessionSampleRate: 80,
        sessionReplaySampleRate: 15,
        sessionReplayOnError: true,
        defaultPrivacyLevel: 'mask-user-input',
      },
      custom: null,
    },
  })
  assert.deepEqual(ctrl1.getReplayConfiguration(), {
    sessionReplaySampleRate: 15,
    sessionReplayOnError: true,
    defaultPrivacyLevel: 'mask-user-input',
  })
  ctrl1.stop()

  // Re-reading from persisted storage preserves replay knobs across launches
  const ctrl2 = createRemoteConfigurationController(adapter, config)
  assert.deepEqual(ctrl2.getReplayConfiguration(), {
    sessionReplaySampleRate: 15,
    sessionReplayOnError: true,
    defaultPrivacyLevel: 'mask-user-input',
  })
  ctrl2.stop()

  // Legacy v2 cache (predating replay knobs) drops ETag so upgrade fetches fresh 200 payload
  const cacheKey = [...storage.keys()].find((k) => k.includes('_config_v2_'))!
  storage.set(cacheKey, JSON.stringify({ formatVersion: 2, sessionSampleRate: 80, rcVersion: 2, etag: '"v2"' }))
  const reqBefore = requests.length
  const ctrl3 = createRemoteConfigurationController(adapter, config)
  ctrl3.fetch(2)
  assert.equal(requests.length, reqBefore + 1)
  assert.equal(requests[reqBefore].header?.['If-None-Match'], undefined)
  ctrl3.stop()
})

test('markWxml tags scroll-view with mark:fcsv and buildScreen clips descendants to scroll-view bounds', () => {
  const marked: string = markWxml(
    '<view><scroll-view scroll-y><view class="item">Row</view></scroll-view></view>',
    'pages/list.wxml',
  )
  assert.match(marked, /<view class="fc-r" data-fci="(\w{6})-0" capture-bind:tap="__fcReplayTap">/)
  assert.match(marked, /<scroll-view scroll-y class="fc-r" data-fci="(\w{6})-1" data-fcn="scroll-view" mark:fcsv="\1-1">/)
  // Nested child must not get duplicate capture-bind:tap
  assert.doesNotMatch(marked, /class="item fc-r"[^>]*capture-bind:tap/)

  // Elements inside <template> do not get capture-bind:tap, and nested scroll-view gets data-fcp
  const tmplMarked: string = markWxml(
    '<template name="t"><scroll-view><scroll-view><view>Hi</view></scroll-view></scroll-view></template>',
    'base.wxml',
  )
  assert.doesNotMatch(tmplMarked, /__fcReplayTap/)
  assert.match(tmplMarked, /data-fci="(\w{6})-0" data-fcn="scroll-view" mark:fcsv="\1-0">.*data-fci="\1-1" data-fcn="scroll-view" mark:fcsv="\1-1" data-fcp="\1-0"/)

  // Preserve existing capture-bind:tap on root
  const existingCapture: string = markWxml('<view capture-bind:tap="myTap"><text>hi</text></view>', 'pages/tap.wxml')
  assert.doesNotMatch(existingCapture, /__fcReplayTap/)

  const screen = buildScreen([
    node('sv-1', {
      dataset: { fci: 'sv-1', fcn: 'scroll-view' },
      mark: { fcsv: 'sv-1' },
      left: 0,
      top: 100,
      width: 390,
      height: 200,
      'background-color': 'rgb(255, 255, 255)',
    }),
    // Partially scrolled above scroll-view top (top=80, height=50 → top 20px clipped)
    node('row-partial', {
      mark: { fcsv: 'sv-1' },
      left: 0,
      top: 80,
      width: 390,
      height: 50,
      'background-color': 'rgb(10, 20, 30)',
    }),
    // Completely scrolled above scroll-view (top=20, height=50 → dropped even though inside viewport)
    node('row-hidden', {
      mark: { fcsv: 'sv-1' },
      left: 0,
      top: 20,
      width: 390,
      height: 50,
      'background-color': 'rgb(40, 50, 60)',
    }),
  ], VIEWPORT, 'mask-all', new WireframeIds())

  assert.equal(screen.wireframes.length, 2)
  assert.deepEqual(screen.wireframes[1].clip, { top: 20, bottom: 0, left: 0, right: 0 })
})

test('Taro 4 and uni-app Vite plugins mark only matching WXML assets', () => {
  // Taro 4 plugin: marks weapp WXML, skips non-weapp
  let taroHook: ((args: { assets: Record<string, any> }) => void) | undefined
  flashcatReplayTaroPlugin(
    {
      runOpts: { options: { platform: 'weapp' } },
      modifyBuildAssets: (fn: any) => { taroHook = fn },
    },
    { exclude: ['components/skip/'] },
  )
  assert.ok(taroHook)
  const taroAssets: Record<string, any> = {
    'pages/index/index.wxml': { source: () => '<view><text>Hello</text></view>', size: () => 31 },
    'components/skip/a.wxml': { source: () => '<view>Skip</view>', size: () => 17 },
    'pages/index/index.js': { source: () => 'Page({})', size: () => 8 },
  }
  taroHook({ assets: taroAssets })
  assert.match(taroAssets['pages/index/index.wxml'].source(), /data-fci=/)
  assert.ok(Buffer.isBuffer(taroAssets['pages/index/index.wxml'].buffer()))
  assert.doesNotMatch(taroAssets['components/skip/a.wxml'].source(), /data-fci=/)
  assert.equal(taroAssets['pages/index/index.js'].source(), 'Page({})')

  // Taro 4 plugin skips h5 builds
  let h5Hook: ((args: { assets: Record<string, any> }) => void) | undefined
  flashcatReplayTaroPlugin(
    { runOpts: { options: { platform: 'h5' } }, modifyBuildAssets: (fn: any) => { h5Hook = fn } },
  )
  const h5Assets = { 'pages/index/index.wxml': { source: () => '<view>Hi</view>', size: () => 15 } }
  h5Hook!({ assets: h5Assets })
  assert.doesNotMatch(h5Assets['pages/index/index.wxml'].source(), /data-fci=/)

  // uni-app Vite plugin: marks matching WXML assets (accepts optional .wxml suffix in pages)
  const vitePlugin = flashcatReplayVitePlugin({ pages: ['pages/home/index.wxml'] })
  const bundle: Record<string, any> = {
    'pages/home/index.wxml': { type: 'asset', source: '<view><text>Home</text></view>' },
    'pages/other/index.wxml': { type: 'asset', source: '<view><text>Other</text></view>' },
    'pages/home/index.js': { type: 'chunk', code: 'Page({})' },
  }
  vitePlugin.generateBundle({}, bundle)
  assert.match(bundle['pages/home/index.wxml'].source, /data-fci=/)
  assert.doesNotMatch(bundle['pages/other/index.wxml'].source, /data-fci=/)
})

test('markWxml wraps pure-text custom component slots in <text> without touching built-in hyphenated tags', () => {
  const input = '<view><t-button theme="danger">\n  Submit {{label}}\n</t-button><t-card><view>Body</view></t-card><cover-view>Overlay</cover-view></view>'
  const marked = markWxml(input, 'pages/custom/index.wxml')
  // Multi-line whitespace around slot text is collapsed so `<text>` does not render stray line breaks
  assert.match(marked, /<t-button theme="danger" class="fc-r" data-fci="[0-9a-f]+-1"><text class="fc-r" data-fci="[0-9a-f]+-2" data-fct="Submit \{\{label\}\}">Submit \{\{label\}\}<\/text><\/t-button>/)
  // Custom component with child elements keeps children untouched
  assert.match(marked, /<t-card class="fc-r" data-fci="[0-9a-f]+-3"><view class="fc-r" data-fci="[0-9a-f]+-4" data-fct="Body">Body<\/view><\/t-card>/)
  // Built-in cover-view must never get a nested <text>
  assert.match(marked, /<cover-view class="fc-r" data-fci="[0-9a-f]+-5" data-fct="Overlay">Overlay<\/cover-view>/)
  // Idempotent on second run
  assert.equal(markWxml(marked, 'pages/custom/index.wxml'), marked)
})

test('toGradientFallbackColor and buildScreen fall back to gradient color when background-color is transparent', () => {
  assert.equal(
    toGradientFallbackColor('linear-gradient(135deg, rgb(157, 140, 255) 0%, rgb(111, 90, 240) 100%)'),
    '#9d8cffff',
  )
  assert.equal(toGradientFallbackColor('radial-gradient(circle, rgba(0, 0, 0, 0), #ff00aa)'), '#ff00aaff')
  // First visible stop wins even when hex precedes rgb, and trailing url(#hash) is ignored
  assert.equal(toGradientFallbackColor('linear-gradient(#ff0000, rgb(0, 0, 255))'), '#ff0000ff')
  assert.equal(
    toGradientFallbackColor('linear-gradient(rgba(0, 0, 0, 0), rgba(0, 0, 0, 0)), url("https://cdn.example.com/a.svg#ff0000")'),
    undefined,
  )
  assert.equal(toGradientFallbackColor('url("https://cdn.example.com/bg.png")'), undefined)
  assert.equal(toGradientFallbackColor('none'), undefined)
  // Malformed alpha in toHexColor is rejected rather than emitting NaN
  assert.equal(toHexColor('rgba(1, 2, 3, 1.2.3)'), undefined)

  const screen = buildScreen([
    node('btn-0', {
      'background-color': 'rgba(0, 0, 0, 0)',
      'background-image': 'linear-gradient(135deg, rgb(157, 140, 255), rgb(111, 90, 240))',
      'border-radius': '8px',
      dataset: { fci: 'btn-0', fct: 'Save' },
    }),
    node('btn-1', {
      'background-color': 'rgb(10, 20, 30)',
      'background-image': 'linear-gradient(135deg, rgb(255, 0, 0), rgb(0, 0, 255))',
    }),
  ], VIEWPORT, 'mask-sensitive-inputs', new WireframeIds())

  assert.equal(screen.wireframes[0].type, 'shape')
  assert.equal(screen.wireframes[0].shapeStyle?.backgroundColor, '#9d8cffff')
  assert.equal(screen.wireframes[1].type, 'text')
  assert.equal(screen.wireframes[1].text, 'Save')
  // Solid background-color takes precedence over background-image
  assert.equal(screen.wireframes[2].shapeStyle?.backgroundColor, '#0a141eff')
})

test('buildScreen orders position:fixed subtrees by z-index across split query order and intervening components', () => {
  const screen = buildScreen([
    // Negative z-index fixed backdrop must stay behind normal flow
    node('bg-0', { left: 0, top: 0, width: 390, height: 600, position: 'fixed', 'z-index': '-1', 'background-color': 'rgb(5, 5, 5)' }),
    // Top-level fixed navbar bar in `own` pass before normal-flow page body
    node('page-0', { left: 0, top: 0, width: 390, height: 600, 'background-color': 'rgb(246, 247, 251)' }),
    node('nav-0', { left: 0, top: 0, width: 390, height: 87, position: 'fixed', 'z-index': '5000' }),
    node('nav-1', { left: 0, top: 0, width: 390, height: 87, 'background-color': 'rgb(255, 255, 255)' }),
    // Intervening child component (different fci prefix, e.g. icon inside navbar) must not break nav's fixed region
    node('icon-0', { left: 12, top: 52, width: 24, height: 24, 'background-color': 'rgb(0, 0, 0)' }),
    node('nav-2', { left: 150, top: 50, width: 90, height: 24, dataset: { fci: 'nav-2', fct: 'Navbar' } }),
    // Unrelated normal-flow header overlapping y=0..48 (different template prefix `hdr`)
    node('hdr-0', { left: 0, top: 0, width: 390, height: 48, 'background-color': 'rgb(240, 240, 255)' }),
    // Higher z-index modal fixed on top of navbar
    node('modal-0', { left: 40, top: 200, width: 310, height: 180, position: 'fixed', 'z-index': '6000', 'background-color': 'rgb(255, 255, 255)' }),
    // Scrolled tall card in same `nav` prefix that extends past navbar bottom must NOT be lifted
    node('nav-99', { left: 16, top: 30, width: 358, height: 120, 'background-color': 'rgb(200, 200, 200)' }),
  ], VIEWPORT, 'mask-sensitive-inputs', new WireframeIds())

  const order = screen.wireframes.map((w) => (w.type === 'text' ? w.text : `${w.x},${w.y}:${w.height}`))
  // Order: fixed z=-1 backdrop -> normal flow (page, icon, hdr, scrolled card) -> fixed z=5000 navbar (bar, title) -> fixed z=6000 modal
  assert.deepEqual(order, ['0,0:600', '0,0:600', '12,52:24', '0,0:48', '16,30:120', '0,0:87', 'Navbar', '40,200:180'])
})

test('markWxml promotes unattributed text-only <block> (Taro text template) to marked <text> while keeping conditional <block> untouched', () => {
  const taroBase = [
    '<template name="tmpl_0_9"><block>{{i.v}}</block></template>',
    '<template name="tmpl_15_container"><block wx:if="{{i.nn === \'9\'}}"><template is="tmpl_0_9" data="{{i:i}}" /></block></template>',
    '<view><block>\n  Trimmed\n</block><cover-view><block>KeepInsideCover</block></cover-view></view>',
  ].join('\n')
  const marked = markWxml(taroBase, 'base.wxml')
  assert.match(marked, /<template name="tmpl_0_9"><text class="fc-r" data-fci="[0-9a-f]+-0" data-fct="\{\{i\.v\}\}">\{\{i\.v\}\}<\/text><\/template>/)
  assert.match(marked, /<block wx:if="\{\{i\.nn === '9'\}\}">/)
  assert.match(marked, /<text class="fc-r" data-fci="[0-9a-f]+-2" data-fct="Trimmed">Trimmed<\/text>/)
  assert.match(marked, /<cover-view class="fc-r" data-fci="[0-9a-f]+-3"><block>KeepInsideCover<\/block><\/cover-view>/)
  // Idempotent on second run
  assert.equal(markWxml(marked, 'base.wxml'), marked)
})

test('toSafeImageUrl rejects bare scheme, credentials, and private or local hosts', () => {
  assert.equal(toSafeImageUrl('https://'), undefined)
  assert.equal(toSafeImageUrl('https:///path.png'), undefined)
  assert.equal(toSafeImageUrl('https://user:pass@cdn.example.com/a.png'), undefined)
  assert.equal(toSafeImageUrl('https://localhost/a.png'), undefined)
  assert.equal(toSafeImageUrl('https://127.0.0.1/a.png'), undefined)
  assert.equal(toSafeImageUrl('https://10.0.0.5/a.png'), undefined)
  assert.equal(toSafeImageUrl('https://172.16.1.2/a.png'), undefined)
  assert.equal(toSafeImageUrl('https://192.168.1.1/a.png'), undefined)
  assert.equal(toSafeImageUrl('https://[::1]/a.png'), undefined)
  assert.equal(toSafeImageUrl('https://service.internal/a.png'), undefined)
  assert.equal(toSafeImageUrl('https://cdn.example.com:8443/a.png?sign=ok'), 'https://cdn.example.com:8443/a.png?sign=ok')
})

test('remoteConfiguration rejects invalid defaultPrivacyLevel and preserves prior mask configuration', () => {
  const storage = new Map<string, unknown>()
  const requests: any[] = []
  const adapter = {
    request: (opts: any) => {
      requests.push(opts)
      return { abort: () => undefined }
    },
    setStorageSync: (k: string, v: unknown) => storage.set(k, v),
    getStorageSync: (k: string) => storage.get(k),
    removeStorageSync: (k: string) => storage.delete(k),
  } as any
  const config = {
    clientToken: 'tok-1',
    applicationId: 'app-1',
    env: 'prod',
    version: '1.0.0',
    sessionSampleRate: 100,
    remoteConfigurationEnabled: true,
    remoteConfigurationSource: { site: 'browser.flashcat.cloud' },
  } as any

  const ctrl = createRemoteConfigurationController(adapter, config)
  ctrl.fetch(0)
  requests[0].success({
    statusCode: 200,
    header: { ETag: '"v1"' },
    data: {
      schema_version: 1,
      enabled: true,
      version: 1,
      rum: { sessionSampleRate: 100, sessionReplaySampleRate: 50, defaultPrivacyLevel: 'mask' },
      custom: null,
    },
  })
  assert.equal(ctrl.getReplayConfiguration()?.defaultPrivacyLevel, 'mask')

  // Second response has an invalid defaultPrivacyLevel -> must be rejected while keeping prior mask & rate.
  ctrl.fetch(1)
  requests[1].success({
    statusCode: 200,
    header: { ETag: '"v2"' },
    data: {
      schema_version: 1,
      enabled: true,
      version: 2,
      rum: { sessionSampleRate: 100, sessionReplaySampleRate: 0, defaultPrivacyLevel: 'invalid-level' },
      custom: null,
    },
  })
  assert.equal(ctrl.getReplayConfiguration()?.defaultPrivacyLevel, 'mask')
  assert.equal(ctrl.getReplayConfiguration()?.sessionReplaySampleRate, 50)
  ctrl.stop()
})

test('SegmentRecorder release after >60s idle emits a fresh snapshot and returns true', () => {
  let now = 1_000
  const uploaded: Segment[] = []
  let activeView: { applicationId: string; sessionId: string; viewId: string; withheld: boolean } | undefined = {
    applicationId: 'app-1',
    sessionId: 's-1',
    viewId: 'v-1',
    withheld: true,
  }
  const makeScreen = (label: string) =>
    buildScreen([node('a-0', { dataset: { fci: 'a-0', fct: label } })], VIEWPORT, 'mask-sensitive-inputs', new WireframeIds())
  const recorder = new SegmentRecorder(() => activeView, (seg) => uploaded.push(seg), () => now)

  recorder.onScreen(makeScreen('IdlePage'))
  recorder.flush()
  assert.equal(uploaded.length, 0)

  // Advance past 60s without any new changes, then release on error.
  now += 75_000
  assert.equal(recorder.release('s-1'), true)
  assert.equal(uploaded.length, 1)
  assert.equal(uploaded[0].start, now)
  assert.equal(uploaded[0].index_in_view, 0)

  // Release for an unrelated session with no buffered segments returns false.
  assert.equal(recorder.release('s-other'), false)
})

test('SegmentRecorder refreshes expired withheld base before tap and releases previous session on rollover', () => {
  let now = 1_000
  const uploaded: Segment[] = []
  let activeView: { applicationId: string; sessionId: string; viewId: string; withheld: boolean } | undefined = {
    applicationId: 'app-1',
    sessionId: 's-old',
    viewId: 'v-1',
    withheld: true,
  }
  const makeScreen = (label: string) =>
    buildScreen([node('a-0', { dataset: { fci: 'a-0', fct: label } })], VIEWPORT, 'mask-sensitive-inputs', new WireframeIds())
  const recorder = new SegmentRecorder(() => activeView, (seg) => uploaded.push(seg), () => now)

  recorder.onScreen(makeScreen('PageA'))
  recorder.flush()

  // Stay idle for 70s, then tap -> base snapshot must move forward to `now` instead of keeping t=1000.
  now += 70_000
  recorder.onTap(50, 80)
  // Simulate session rollover before old session's error triggers release.
  activeView = { applicationId: 'app-1', sessionId: 's-new', viewId: 'v-2', withheld: true }
  assert.equal(recorder.release('s-old'), true)
  assert.equal(uploaded.length, 1)
  assert.equal(uploaded[0].session.id, 's-old')
  assert.equal(uploaded[0].start, now)
})

test('markWxml handles nested mustache braces, preserves expression spaces, ignores comment markers, and treats swiper-item as built-in', () => {
  const input = [
    '<!-- note: data-fci= is injected at build time -->',
    '<view>{{ {a: {b: 1}}.a.b > 0 ? "ok" : "no" }}</view>',
    '<view>{{dict[\'a  b\']}}</view>',
    '<swiper-item>Slide 1</swiper-item>',
    '<cover-view><custom-badge>3</custom-badge></cover-view>',
  ].join('')
  const marked = markWxml(input, 'pages/edge/index.wxml')
  assert.match(marked, /<view class="fc-r" data-fci="[0-9a-f]+-0"/)
  assert.match(marked, /data-fct="\{\{dict\['a  b'\]\}\}"/)
  assert.match(marked, /<swiper-item class="fc-r" data-fci="[0-9a-f]+-2"[^>]*data-fct="Slide 1">Slide 1<\/swiper-item>/)
  assert.doesNotMatch(marked, /<swiper-item[^>]*><text/)
  assert.doesNotMatch(marked, /<cover-view[^>]*>.*<text/)
})

test('plugin filter normalizes ./ prefixes and enforces directory boundaries', () => {
  const { shouldMarkWxml } = require('../packages/miniprogram-session-replay/plugins/filter')
  assert.equal(shouldMarkWxml('pages/home/index.wxml', { pages: ['./pages/home'] }), true)
  assert.equal(shouldMarkWxml('pages/homepage/index.wxml', { pages: ['./pages/home'] }), false)
  assert.equal(shouldMarkWxml('pages/home/index.wxml', { exclude: ['./pages/home'] }), false)
  assert.equal(shouldMarkWxml('pages/homepage/index.wxml', { exclude: ['./pages/home'] }), true)
})
