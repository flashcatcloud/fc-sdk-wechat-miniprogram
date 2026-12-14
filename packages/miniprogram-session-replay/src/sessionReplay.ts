import { createEndpointBuilder, monitor } from '@flashcatcloud/miniprogram-core'
import { getDefaultAdapter } from '@flashcatcloud/miniprogram-platform'
import type { RumPublicApi } from '@flashcatcloud/miniprogram-rum'
import { queryMarkedNodes, viewportSize } from './domain/capture'
import type { RumView } from './domain/segmentRecorder'
import { SegmentRecorder } from './domain/segmentRecorder'
import type { TextAndInputPrivacy } from './domain/wireframes'
import { buildScreen, WireframeIds } from './domain/wireframes'
import { SegmentUploader } from './transport/segmentUploader'

declare let Page: (options: Record<string, any>) => void
declare let Component: (options: Record<string, any>) => void
declare function getCurrentPages(): any[]
declare const wx: { onAppHide?: (callback: () => void) => void }

export interface SessionReplayInitConfiguration {
  /** Share of RUM-tracked sessions to record, 0–100. Default 100. */
  sessionReplaySampleRate?: number
  /** How much text to hide. Default `mask-all`. */
  textAndInputPrivacy?: TextAndInputPrivacy
  debug?: boolean
}

export interface SessionReplayPublicApi {
  /** Starts recording. Call right after `flashcatRum.init()`, before any `Page()` or `Component()` runs. */
  init: (rum: RumPublicApi, configuration?: SessionReplayInitConfiguration) => void
}

const CAPTURE_INTERVAL_MS = 100
const SEGMENT_DURATION_MS = 5000
const TAP_EVENTS = new Set(['tap', 'longpress', 'longtap'])

/** Whether a session is recorded: drawn once from its id, so every launch agrees. */
export function isSessionSampled(sessionId: string, sampleRate: number): boolean {
  if (sampleRate >= 100) {
    return true
  }
  const draw = parseInt(sessionId.replace(/-/g, '').slice(0, 8), 16)
  return Number.isFinite(draw) && (draw / 0xffffffff) * 100 < sampleRate
}

export function makeSessionReplayPublicApi(): SessionReplayPublicApi {
  let started = false
  return {
    init: monitor((rum: RumPublicApi, configuration: SessionReplayInitConfiguration = {}) => {
      const initConfiguration = rum.getInitConfiguration()
      if (started || !initConfiguration) {
        return
      }
      started = true
      startSessionReplay(rum, initConfiguration, configuration)
    }),
  }
}

function startSessionReplay(
  rum: RumPublicApi,
  rumConfiguration: NonNullable<ReturnType<RumPublicApi['getInitConfiguration']>>,
  configuration: SessionReplayInitConfiguration,
) {
  const sampleRate = configuration.sessionReplaySampleRate ?? 100
  const privacy = configuration.textAndInputPrivacy ?? 'mask-all'
  const tags = (['service', 'env', 'version'] as const)
    .filter((name) => rumConfiguration[name])
    .map((name) => `${name}:${String(rumConfiguration[name])}`)
  const uploader = new SegmentUploader(
    getDefaultAdapter(),
    createEndpointBuilder(rumConfiguration, 'replay', tags),
    configuration.debug,
  )

  const currentView = (): RumView | undefined => {
    const context = rum.getInternalContext()
    if (!context || !context.view || !isSessionSampled(context.session_id, sampleRate)) {
      return undefined
    }
    return { applicationId: context.application_id, sessionId: context.session_id, viewId: context.view.id }
  }
  const recorder = new SegmentRecorder(currentView, (segment) => uploader.enqueue(segment))
  let ids = new WireframeIds()
  let idsRoute: string | undefined

  let captureTimer: ReturnType<typeof setTimeout> | undefined
  let lastCapture = 0
  const capture = monitor(() => {
    captureTimer = undefined
    lastCapture = Date.now()
    const page = getCurrentPages().slice(-1)[0]
    if (!page || currentView() === undefined) {
      return
    }
    queryMarkedNodes(page, monitor((nodes) => {
      // Ids are only compared within a page, so each page numbers its nodes afresh.
      if (page.route !== idsRoute) {
        ids = new WireframeIds()
        idsRoute = page.route
      }
      recorder.onScreen(buildScreen(nodes, viewportSize(), privacy, ids))
    }))
  })
  // Everything below runs inside the app's own handlers and hooks: wrapped in monitor()
  // so a failure here never stops the app's code from running.
  const scheduleCapture = monitor(() => {
    if (captureTimer === undefined) {
      captureTimer = setTimeout(capture, Math.max(16, CAPTURE_INTERVAL_MS - (Date.now() - lastCapture)))
    }
  })

  // A tap that bubbles through several handlers is one tap.
  let lastTap: unknown
  const onEvent = monitor((event: any) => {
    if (event && typeof event.type === 'string' && TAP_EVENTS.has(event.type)) {
      const stamp = event.timeStamp ?? event
      if (stamp === lastTap) {
        return
      }
      lastTap = stamp
      const touch = (event.changedTouches && event.changedTouches[0]) || (event.touches && event.touches[0])
      const x = touch ? touch.clientX : event.detail?.x
      const y = touch ? touch.clientY : event.detail?.y
      if (typeof x === 'number' && typeof y === 'number') {
        recorder.onTap(x, y)
      }
      scheduleCapture()
    }
  })

  /** Captures again once a setData has been rendered. */
  const watchSetData = monitor((instance: any) => {
    if (!instance || instance.__flashcatReplaySetData) {
      return
    }
    const original = instance.setData
    if (typeof original !== 'function') {
      return
    }
    instance.__flashcatReplaySetData = true
    instance.setData = function (data: unknown, callback?: () => void) {
      return original.call(this, data, () => {
        scheduleCapture()
        if (typeof callback === 'function') {
          callback.call(instance)
        }
      })
    }
  })

  const wrapHandlers = (methods: Record<string, any> | undefined, skip: Set<string>) => {
    if (!methods) {
      return
    }
    Object.keys(methods).forEach((name) => {
      const handler = methods[name]
      // A methods object shared by several definitions is wrapped once.
      if (typeof handler !== 'function' || skip.has(name) || handler.__flashcatReplay) {
        return
      }
      const wrapped = function (this: unknown, ...args: any[]) {
        onEvent(args[0])
        return handler.apply(this, args)
      }
      ;(wrapped as any).__flashcatReplay = true
      methods[name] = wrapped
    })
  }

  const wrapHook = (options: Record<string, any>, name: string, run: (instance: any) => void) => {
    const original = options[name]
    options[name] = function (this: any, ...args: any[]) {
      run(this)
      // A lifetime may name one of the component's methods instead of being a function.
      const target = typeof original === 'string' ? this[original] : original
      return typeof target === 'function' ? target.apply(this, args) : undefined
    }
  }

  const PAGE_HOOKS = new Set(['onLoad', 'onShow', 'onReady', 'onHide', 'onUnload', 'onPageScroll', 'data'])
  const originalPage = Page
  // eslint-disable-next-line no-global-assign
  Page = (options: Record<string, any>) => {
    wrapHandlers(options, PAGE_HOOKS)
    wrapHook(options, 'onLoad', watchSetData)
    wrapHook(options, 'onShow', scheduleCapture)
    wrapHook(options, 'onReady', scheduleCapture)
    wrapHook(options, 'onPageScroll', scheduleCapture)
    return originalPage(options)
  }

  const originalComponent = Component
  // eslint-disable-next-line no-global-assign
  Component = (options: Record<string, any>) => {
    wrapHandlers(options.methods, PAGE_HOOKS)
    // lifetimes.attached wins over a top-level attached, so wrap the one in use.
    if (options.lifetimes && options.lifetimes.attached !== undefined) {
      wrapHook(options.lifetimes, 'attached', watchSetData)
    } else {
      wrapHook(options, 'attached', watchSetData)
    }
    return originalComponent(options)
  }

  setInterval(monitor(() => {
    scheduleCapture()
    recorder.flush()
  }), SEGMENT_DURATION_MS)
  if (wx.onAppHide) {
    wx.onAppHide(monitor(() => recorder.flush()))
  }
}
