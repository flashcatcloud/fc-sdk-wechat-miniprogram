import { createEndpointBuilder, monitor } from '@flashcatcloud/miniprogram-core'
import { getDefaultAdapter } from '@flashcatcloud/miniprogram-platform'
import type { RemotePrivacyLevel, RumPublicApi } from '@flashcatcloud/miniprogram-rum'
import { queryMarkedNodes, viewportSize } from './domain/capture'
import type { RumView } from './domain/segmentRecorder'
import { SegmentRecorder } from './domain/segmentRecorder'
import type { QueriedNode, TextAndInputPrivacy } from './domain/wireframes'
import { buildScreen, DEFAULT_MAX_WIREFRAMES, WireframeIds } from './domain/wireframes'
import { SegmentUploader } from './transport/segmentUploader'

declare let Page: (options: Record<string, any>) => void
declare let Component: (options: Record<string, any>) => void
declare function getCurrentPages(): any[]
declare const wx: {
  onAppHide?: (callback: () => void) => void
  onAppShow?: (callback: () => void) => void
}

export interface SessionReplayInitConfiguration {
  /** Share of RUM-tracked sessions to record, 0–100. Default 20. */
  sessionReplaySampleRate?: number
  /** Record unsampled sessions into a 60s local buffer and upload only if an error occurs. Default false. */
  sessionReplayOnError?: boolean
  /** How much text to hide. Default `mask-all`. */
  textAndInputPrivacy?: TextAndInputPrivacy
  /** Replace all images with placeholders even when text is unmasked. Defaults to `textAndInputPrivacy === 'mask-all'`. */
  maskImages?: boolean
  /** Base capture polling interval in milliseconds (100–5000). Default 400. */
  captureIntervalMs?: number
  /** Maximum number of wireframes emitted per frame (20–500). Default 250. */
  maxWireframes?: number
  debug?: boolean
}

export interface SessionReplayPublicApi {
  /** Starts recording. Call right after `flashcatRum.init()`, before any `Page()` or `Component()` runs. */
  init: (rum: RumPublicApi, configuration?: SessionReplayInitConfiguration) => void
}

const DEFAULT_SAMPLE_RATE = 20
const DEFAULT_CAPTURE_INTERVAL_MS = 400
const IDLE_CAPTURE_INTERVAL_MS = 1500
const IDLE_FRAMES_THRESHOLD = 3
const SLOW_QUERY_THRESHOLD_MS = 60
const MAX_BACKOFF_INTERVAL_MS = 3000
const QUERY_TIMEOUT_MS = 5000
const ACTIVITY_CAPTURE_DELAY_MS = 80
const PAGE_SHOW_CAPTURE_DELAY_MS = 50
const SEGMENT_DURATION_MS = 5000
const MAX_RELEASED_SESSIONS = 8
const TAP_EVENTS = new Set(['tap', 'longpress', 'longtap'])

function clampNumber(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  return Math.max(min, Math.min(max, Math.round(value)))
}

/** Maps remote configuration's cross-platform privacy levels onto miniprogram replay privacy. */
export function mapRemotePrivacyLevel(level: RemotePrivacyLevel | undefined): TextAndInputPrivacy | undefined {
  switch (level) {
    case 'mask':
      return 'mask-all'
    case 'mask-user-input':
      return 'mask-all-inputs'
    case 'allow':
      return 'mask-sensitive-inputs'
    default:
      return undefined
  }
}

/** Whether a session is recorded: drawn once from its id, so every launch agrees. */
export function isSessionSampled(sessionId: string, sampleRate: number): boolean {
  if (sampleRate <= 0) {
    return false
  }
  if (sampleRate >= 100) {
    return true
  }
  const draw = parseInt(sessionId.replace(/-/g, '').slice(0, 8), 16)
  return Number.isFinite(draw) && (draw / 0xffffffff) * 100 < sampleRate
}

type TimerId = ReturnType<typeof setTimeout> | number

export interface CaptureControllerDeps {
  getCurrentPage: () => { route?: string } | undefined
  getCurrentView: () => RumView | undefined
  getViewport: () => { width: number; height: number }
  queryNodes: (page: unknown, callback: (nodes: QueriedNode[]) => void) => void
  onScreen: (screen: ReturnType<typeof buildScreen>) => boolean
  flush: () => void
  getPrivacy: () => TextAndInputPrivacy
  getMaskImages: () => boolean
  captureIntervalMs: number
  maxWireframes: number
  now?: () => number
  schedule?: (fn: () => void, delayMs: number) => TimerId
  cancel?: (id: TimerId) => void
}

export interface CaptureController {
  start: () => void
  notifyPageChange: () => void
  notifyPageLeave: () => void
  notifyInteraction: () => void
  pause: () => void
  resume: () => void
}

/**
 * Coordinates single in-flight SelectorQuery polling with stale-frame protection,
 * idle backoff on static screens, and slow-query backoff on low-end devices.
 */
export function createCaptureController(deps: CaptureControllerDeps): CaptureController {
  const now = deps.now ?? Date.now
  const schedule = deps.schedule ?? ((fn: () => void, delayMs: number): TimerId => setTimeout(fn, delayMs))
  const cancel = deps.cancel ?? ((id: TimerId) => clearTimeout(id as ReturnType<typeof setTimeout>))

  let ids = new WireframeIds()
  let idsRoute: string | undefined
  let idsViewId: string | undefined

  let paused = false
  let inFlight = false
  let activeQueryId = 0
  let generation = 0
  let unchangedFrames = 0
  let lastQueryDurationMs = 0
  let captureTimer: TimerId | undefined
  let inFlightTimer: TimerId | undefined

  const clearTimers = () => {
    if (captureTimer !== undefined) {
      cancel(captureTimer)
      captureTimer = undefined
    }
    if (inFlightTimer !== undefined) {
      cancel(inFlightTimer)
      inFlightTimer = undefined
    }
  }

  const nextDelay = (): number => {
    let delay = unchangedFrames >= IDLE_FRAMES_THRESHOLD
      ? Math.max(deps.captureIntervalMs, IDLE_CAPTURE_INTERVAL_MS)
      : deps.captureIntervalMs
    if (lastQueryDurationMs > SLOW_QUERY_THRESHOLD_MS) {
      delay = Math.max(delay, Math.min(MAX_BACKOFF_INTERVAL_MS, lastQueryDurationMs * 4))
    }
    return delay
  }

  const scheduleNext = (delayMs: number) => {
    if (paused || inFlight) {
      return
    }
    if (captureTimer !== undefined) {
      cancel(captureTimer)
    }
    captureTimer = schedule(capture, delayMs)
  }

  const sameView = (a: RumView | undefined, b: RumView): boolean =>
    a !== undefined && a.sessionId === b.sessionId && a.viewId === b.viewId

  const capture = () => {
    captureTimer = undefined
    if (paused || inFlight) {
      return
    }
    const page = deps.getCurrentPage()
    const view = deps.getCurrentView()
    if (!page || !view) {
      scheduleNext(Math.max(deps.captureIntervalMs, IDLE_CAPTURE_INTERVAL_MS))
      return
    }

    // Snapshot page, view, generation and queryId so an async callback that finishes after
    // a route change, pause, or timeout is dropped instead of leaking into the next view.
    const expectedPage = page
    const expectedView = view
    const expectedGeneration = generation
    const queryId = ++activeQueryId
    const startedAt = now()
    inFlight = true

    inFlightTimer = schedule(() => {
      inFlightTimer = undefined
      if (queryId !== activeQueryId || !inFlight) {
        return
      }
      activeQueryId++
      inFlight = false
      lastQueryDurationMs = QUERY_TIMEOUT_MS
      scheduleNext(nextDelay())
    }, QUERY_TIMEOUT_MS)

    deps.queryNodes(page, (nodes) => {
      if (queryId !== activeQueryId || !inFlight) {
        return
      }
      if (inFlightTimer !== undefined) {
        cancel(inFlightTimer)
        inFlightTimer = undefined
      }
      inFlight = false
      lastQueryDurationMs = Math.max(0, now() - startedAt)

      if (paused) {
        return
      }
      const activePage = deps.getCurrentPage()
      const activeView = deps.getCurrentView()
      if (
        expectedGeneration !== generation ||
        activePage !== expectedPage ||
        !sameView(activeView, expectedView)
      ) {
        // Page or view changed while the query was in flight; capture the new page promptly.
        unchangedFrames = 0
        scheduleNext(PAGE_SHOW_CAPTURE_DELAY_MS)
        return
      }

      if (expectedPage.route !== idsRoute || expectedView.viewId !== idsViewId) {
        ids = new WireframeIds()
        idsRoute = expectedPage.route
        idsViewId = expectedView.viewId
      }

      const screen = buildScreen(nodes, deps.getViewport(), deps.getPrivacy(), ids, {
        maskImages: deps.getMaskImages(),
        maxWireframes: deps.maxWireframes,
      })
      const changed = deps.onScreen(screen)
      unchangedFrames = changed ? 0 : unchangedFrames + 1
      scheduleNext(nextDelay())
    })
  }

  return {
    start: () => {
      if (!paused) {
        scheduleNext(PAGE_SHOW_CAPTURE_DELAY_MS)
      }
    },
    notifyPageChange: () => {
      generation++
      unchangedFrames = 0
      if (!paused) {
        scheduleNext(PAGE_SHOW_CAPTURE_DELAY_MS)
      }
    },
    notifyPageLeave: () => {
      generation++
    },
    notifyInteraction: () => {
      unchangedFrames = 0
      if (!paused && !inFlight) {
        scheduleNext(ACTIVITY_CAPTURE_DELAY_MS)
      }
    },
    pause: () => {
      paused = true
      generation++
      activeQueryId++
      inFlight = false
      clearTimers()
      deps.flush()
    },
    resume: () => {
      if (!paused) {
        return
      }
      paused = false
      unchangedFrames = 0
      scheduleNext(PAGE_SHOW_CAPTURE_DELAY_MS)
    },
  }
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
  const localSampleRate = clampNumber(configuration.sessionReplaySampleRate, DEFAULT_SAMPLE_RATE, 0, 100)
  const localReplayOnError = configuration.sessionReplayOnError ?? false
  const localPrivacy = configuration.textAndInputPrivacy ?? 'mask-all'
  const captureIntervalMs = clampNumber(configuration.captureIntervalMs, DEFAULT_CAPTURE_INTERVAL_MS, 100, 5000)
  const maxWireframes = clampNumber(configuration.maxWireframes, DEFAULT_MAX_WIREFRAMES, 20, 500)

  const effectiveConfig = () => {
    const remote = rum.getReplayRemoteConfig?.()
    const sampleRate = clampNumber(remote?.sessionReplaySampleRate, localSampleRate, 0, 100)
    const replayOnError = typeof remote?.sessionReplayOnError === 'boolean'
      ? remote.sessionReplayOnError
      : localReplayOnError
    const remotePrivacy = mapRemotePrivacyLevel(remote?.defaultPrivacyLevel)
    const privacy = remotePrivacy ?? localPrivacy
    // A remote `mask` override always masks images too so emergency privacy switches cannot be bypassed.
    const maskImages = remotePrivacy === 'mask-all' ? true : (configuration.maskImages ?? privacy === 'mask-all')
    return { sampleRate, replayOnError, privacy, maskImages }
  }

  const releasedSessions = new Set<string>()
  const markReleased = (sessionId: string) => {
    releasedSessions.add(sessionId)
    if (releasedSessions.size > MAX_RELEASED_SESSIONS) {
      const oldest = releasedSessions.values().next().value
      if (oldest !== undefined) {
        releasedSessions.delete(oldest)
      }
    }
  }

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
    if (!context || !context.view) {
      return undefined
    }
    const cfg = effectiveConfig()
    // Kill-switch: when both sampleRate is 0 and replayOnError is disabled, stop even previously released sessions.
    if (cfg.sampleRate <= 0 && !cfg.replayOnError) {
      return undefined
    }
    const sampled = isSessionSampled(context.session_id, cfg.sampleRate)
    const released = releasedSessions.has(context.session_id)
    if (!sampled && !released && !cfg.replayOnError) {
      return undefined
    }
    return {
      applicationId: context.application_id,
      sessionId: context.session_id,
      viewId: context.view.id,
      withheld: !sampled && !released,
    }
  }
  const recorder = new SegmentRecorder(currentView, (segment) => uploader.enqueue(segment))

  // Mark RUM events (views, errors, actions, resources) with replay status so console
  // replay timelines and error-to-replay links include events from sampled or released sessions.
  rum.setReplayStateProvider?.((sessionId) => {
    const cfg = effectiveConfig()
    if (cfg.sampleRate <= 0 && !cfg.replayOnError) {
      return { hasReplay: false, sampledForReplay: false, replaySampleRate: 0 }
    }
    const sampled = isSessionSampled(sessionId, cfg.sampleRate)
    return {
      hasReplay: sampled || releasedSessions.has(sessionId),
      sampledForReplay: sampled,
      replaySampleRate: cfg.sampleRate,
    }
  })

  // Release the 60s rolling buffer when an accepted error occurs in a withheld session.
  rum.setReplayErrorHandler?.((sessionId) => {
    const cfg = effectiveConfig()
    if (cfg.sampleRate <= 0 && !cfg.replayOnError) {
      return false
    }
    if (isSessionSampled(sessionId, cfg.sampleRate) || releasedSessions.has(sessionId)) {
      return true
    }
    if (!cfg.replayOnError) {
      return false
    }
    // Release before marking so expired historical sessions that hold no buffer do not get phantom has_replay.
    if (!recorder.release(sessionId)) {
      return false
    }
    markReleased(sessionId)
    return true
  })

  let appHidden = false
  const controller = createCaptureController({
    getCurrentPage: () => getCurrentPages().slice(-1)[0],
    getCurrentView: currentView,
    getViewport: viewportSize,
    queryNodes: (page, cb) => queryMarkedNodes(page, monitor(cb)),
    onScreen: (screen) => recorder.onScreen(screen),
    flush: () => recorder.flush(),
    getPrivacy: () => effectiveConfig().privacy,
    getMaskImages: () => effectiveConfig().maskImages,
    captureIntervalMs,
    maxWireframes,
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
      controller.notifyInteraction()
    }
  })

  const captureTapHandler = function (this: unknown, event: unknown) {
    onEvent(event)
  }
  ;(captureTapHandler as any).__flashcatReplay = true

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

  const wrapHook = (options: Record<string, any>, name: string, run: () => void, requireRoute = false) => {
    const original = options[name]
    if (typeof original === 'function' && (original as any).__flashcatReplay) {
      return
    }
    const wrapped = function (this: any, ...args: any[]) {
      if (!requireRoute || this?.route) {
        run()
      }
      // A lifetime may name one of the component's methods instead of being a function.
      const target = typeof original === 'string' ? this[original] : original
      return typeof target === 'function' ? target.apply(this, args) : undefined
    }
    ;(wrapped as any).__flashcatReplay = true
    options[name] = wrapped
  }

  // Avoid hooking onPageScroll or wrapping setData: both force extra view↔logic IPC on
  // every frame/update. Adaptive single in-flight polling captures scrolls and state updates
  // uniformly for Page(), Component() pages, and scroll-view containers.
  const PAGE_HOOKS = new Set(['onLoad', 'onShow', 'onReady', 'onHide', 'onUnload', 'onPageScroll', 'data'])
  const onPageChange = monitor(() => controller.notifyPageChange())
  const onPageLeave = monitor(() => controller.notifyPageLeave())
  const PAGE_LIFECYCLE_HOOKS: ReadonlyArray<readonly [string, () => void]> = [
    ['onShow', onPageChange],
    ['onReady', onPageChange],
    ['onHide', onPageLeave],
    ['onUnload', onPageLeave],
  ]

  const preserveStaticProperties = <T extends (...args: any[]) => any>(wrapper: T, original: T): T => {
    const descriptors = Object.getOwnPropertyDescriptors(original)
    for (const key of Object.keys(descriptors)) {
      if (key === 'length' || key === 'name' || key === 'prototype') {
        continue
      }
      try {
        Object.defineProperty(wrapper, key, descriptors[key])
      } catch {
        // Ignore non-configurable properties.
      }
    }
    for (const sym of Object.getOwnPropertySymbols(descriptors)) {
      try {
        Object.defineProperty(wrapper, sym, (descriptors as Record<symbol, PropertyDescriptor>)[sym])
      } catch {
        // Ignore non-configurable symbol properties.
      }
    }
    const proto = Object.getPrototypeOf(original)
    if (proto && proto !== Function.prototype) {
      try {
        Object.setPrototypeOf(wrapper, proto)
      } catch {
        // Ignore frozen prototypes.
      }
    }
    return wrapper
  }

  const originalPage = Page
  // eslint-disable-next-line no-global-assign
  Page = preserveStaticProperties((options: Record<string, any>) => {
    wrapHandlers(options, PAGE_HOOKS)
    if (!('__fcReplayTap' in options)) {
      options.__fcReplayTap = captureTapHandler
    }
    for (const [hook, run] of PAGE_LIFECYCLE_HOOKS) {
      wrapHook(options, hook, run)
    }
    return originalPage(options)
  }, originalPage)

  const originalComponent = Component
  // eslint-disable-next-line no-global-assign
  Component = preserveStaticProperties((options: Record<string, any>) => {
    if (!options.methods || typeof options.methods !== 'object') {
      options.methods = {}
    }
    wrapHandlers(options.methods, PAGE_HOOKS)
    if (!('__fcReplayTap' in options.methods)) {
      options.methods.__fcReplayTap = captureTapHandler
    }
    const hasBehaviors = Array.isArray(options.behaviors) && options.behaviors.length > 0
    const isComponentPage =
      typeof options.methods.onLoad === 'function' || typeof options.methods.onShow === 'function'
    for (const [hook, run] of PAGE_LIFECYCLE_HOOKS) {
      if ((!hasBehaviors && isComponentPage) || typeof options.methods[hook] === 'function') {
        wrapHook(options.methods, hook, run, true)
      }
    }
    return originalComponent(options)
  }, originalComponent)

  controller.start()

  setInterval(monitor(() => {
    if (!appHidden) {
      recorder.flush()
    }
  }), SEGMENT_DURATION_MS)

  if (wx.onAppHide) {
    wx.onAppHide(monitor(() => {
      appHidden = true
      controller.pause()
    }))
  }
  if (wx.onAppShow) {
    wx.onAppShow(monitor(() => {
      appHidden = false
      controller.resume()
    }))
  }
}
