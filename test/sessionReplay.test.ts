import test from 'node:test'
import assert from 'node:assert/strict'
import { inflate } from 'pako'
import {
  buildScreen,
  diffWireframes,
  toHexColor,
  WireframeIds,
} from '../packages/miniprogram-session-replay/src/domain/wireframes'
import type { QueriedNode, Screen, Wireframe } from '../packages/miniprogram-session-replay/src/domain/wireframes'
import { SegmentRecorder } from '../packages/miniprogram-session-replay/src/domain/segmentRecorder'
import type { RumView, Segment } from '../packages/miniprogram-session-replay/src/domain/segmentRecorder'
import { buildReplayBody } from '../packages/miniprogram-session-replay/src/transport/segmentUploader'
import { isSessionSampled } from '../packages/miniprogram-session-replay/src/sessionReplay'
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

test('diffWireframes reports adds, removes and updates', () => {
  const before = [shape(1, '#a'), shape(2, '#b'), shape(3, '#c')]
  assert.equal(diffWireframes(before, before), undefined)
  const m = diffWireframes(before, [shape(1, '#a'), shape(4, '#d'), shape(2, '#e')])
  assert.deepEqual(m?.removes, [{ id: 3 }])
  assert.deepEqual(m?.adds.map((a) => [a.previousId, a.wireframe.id]), [[1, 4]])
  assert.deepEqual(m?.updates.map((w) => w.id), [2])
})

test('diffWireframes re-adds wireframes that changed order', () => {
  const m = diffWireframes([shape(1, '#a'), shape(2, '#b'), shape(3, '#c')], [shape(2, '#b'), shape(1, '#a'), shape(3, '#c')])
  assert.deepEqual(m?.removes, [{ id: 2 }])
  assert.deepEqual(m?.adds.map((a) => [a.previousId, a.wireframe.id]), [[undefined, 2]])
})

test('diffWireframes re-adds a wireframe that lost a field', () => {
  const clipped = { ...shape(1, '#a'), clip: { top: 5, bottom: 0, left: 0, right: 0 } }
  const m = diffWireframes([clipped, shape(2, '#b')], [shape(1, '#a'), shape(2, '#b')])
  assert.deepEqual(m?.removes, [{ id: 1 }])
  assert.deepEqual(m?.adds.map((a) => [a.previousId, a.wireframe.id]), [[undefined, 1]])
  assert.deepEqual(m?.updates, [])
  const bordered = { ...shape(3, '#c'), border: { color: '#000000ff', width: 1 } }
  const n = diffWireframes([bordered], [shape(3, '#c')])
  assert.deepEqual([n?.removes, n?.adds.length], [[{ id: 3 }], 1])
})

class Harness {
  view: RumView | undefined = { applicationId: 'app', sessionId: 's1', viewId: 'v1' }
  time = 1000
  readonly uploaded: Segment[] = []
  readonly recorder = new SegmentRecorder(() => this.view, (s) => this.uploaded.push(s), () => this.time)
}

function screenOf(color: string): Screen {
  return { width: 390, height: 600, wireframes: [shape(2, color)] }
}

const kinds = (segment: Segment) =>
  segment.records.map((r) => (r.type === 11 ? `11/${String(r.data.source)}` : String(r.type))).join(',')

test('SegmentRecorder starts each segment with a full snapshot', () => {
  const h = new Harness()
  h.recorder.onScreen(screenOf('#a'))
  h.time = 1100
  h.recorder.onScreen(screenOf('#b'))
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
  h.recorder.onScreen(screenOf('#a'))
  h.recorder.onTap(1, 1)
  h.recorder.flush()
  assert.equal(h.uploaded.length, 0)
})

test('buildReplayBody sends a zlib segment and a metadata object', () => {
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

test('markWxml marks elements, copies text and leaves templates alone', () => {
  const marked: string = markWxml([
    '<view class="card {{a > b ? \'x\' : \'y\'}}">',
    '  <text>{{ok ? \'已\' : \'未\'}}</text>',
    '  <input value="{{v}}" />',
    '  <block wx:if="{{show}}"><image src="a.png"></image></block>',
    '  <!-- <view>comment</view> -->',
    '</view>',
  ].join('\n'), 'pages/index.wxml')
  assert.match(marked, /<view class="card \{\{a > b \? 'x' : 'y'\}\} fc-r" data-fci="\w{6}-0">/)
  assert.match(marked, /<text class="fc-r" data-fci="\w{6}-1" data-fct="\{\{ok \? '已' : '未'\}\}">/)
  assert.match(marked, /<input value="\{\{v\}\}"\s* class="fc-r" data-fci="\w{6}-2" data-fcn="input"\/>/)
  assert.match(marked, /<block wx:if="\{\{show\}\}"><image src="a.png" class="fc-r" data-fci="\w{6}-3" data-fcn="image">/)
  assert.match(marked, /<!-- <view>comment<\/view> -->/)
  const tricky: string = markWxml('<wxs module="m">function f(a,b){return a<b}</wxs>\n<view title="x class=\'y\'" class="{{a?"b":"c"}}">a < b</view>', 'k')
  assert.match(tricky, /<wxs module="m">function f\(a,b\)\{return a<b\}<\/wxs>/)
  assert.match(tricky, /<view title="x class='y'" class="\{\{a\?"b":"c"\}\} fc-r" data-fci="\w{6}-0">a < b<\/view>/)
  assert.equal(markWxml(marked, 'pages/index.wxml'), marked)
})
