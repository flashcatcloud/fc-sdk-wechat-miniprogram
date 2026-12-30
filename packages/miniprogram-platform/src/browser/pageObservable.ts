import { Observable } from '@flashcatcloud/miniprogram-core'

export type PageLifecycle = 'load' | 'show' | 'ready' | 'hide' | 'unload'

export interface PageEvent {
  route: string
  lifecycle: PageLifecycle
  time: number
}

export interface UserActionEvent {
  route: string
  type: string
  time: number
  targetName?: string
  x?: number
  y?: number
}

export interface SetDataEvent {
  route: string
  duration: number
  time: number
}

interface SetDataPerformanceResult {
  pendingStartTimestamp?: number
  updateEndTimestamp?: number
}

interface PageInstance {
  route?: string
  __flashcatSetDataListenerRegistered?: boolean
  setUpdatePerformanceListener?: (
    options: { withDataPaths?: boolean },
    callback: (result: SetDataPerformanceResult) => void,
  ) => void
}

declare let Page: (options: Record<string, any>) => void
declare let Component: ((options: Record<string, any>) => void) | undefined

const PAGE_LIFECYCLE_HOOK_NAMES = new Set(['onLoad', 'onShow', 'onReady', 'onHide', 'onUnload'])
// Replay attaches a root capture-bind:tap handler to sample tap coordinates; never treat it as a RUM action.
const INTERNAL_HANDLER_NAMES = new Set(['__fcReplayTap'])

function preserveStaticProperties<T extends (...args: any[]) => any>(wrapper: T, original: T): T {
  const descriptors = Object.getOwnPropertyDescriptors(original)
  for (const key of Object.keys(descriptors)) {
    if (key === 'length' || key === 'name' || key === 'prototype') {
      continue
    }
    try {
      Object.defineProperty(wrapper, key, descriptors[key])
    } catch {
      // Ignore non-configurable properties on host wrappers.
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

// Only genuine user interactions qualify as auto-collected actions. Component
// events (image load/error, scroll, touchmove, ...) flow through the same page
// handlers — frameworks like Taro even route every event through a single
// universal handler — and must not be recorded as user behavior.
const USER_INTERACTION_EVENT_TYPES = new Set(['tap', 'longpress', 'longtap'])

// WeChat reports fractional tap coordinates (logical pixels), but the RUM
// action schema types _dd.action.position.x/y as integers and the ingest
// decoder rejects floats — round at the collection boundary.
function toIntegerCoordinate(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : undefined
}

// The event object carries no element text, class, or tag name (there is no DOM
// to query), so naming relies on what integrators annotate: dataset attributes,
// mark:name, or an element id — on the handler's element first, then on the
// tapped element (delegated handlers). Anything beyond that stays unnamed.
function resolveTargetName(event: any): string | undefined {
  const nameFromDataset = (element: { dataset?: Record<string, string> } | undefined) => {
    const dataset = element?.dataset
    return dataset && (dataset.name || dataset.content || dataset.type)
  }
  return (
    nameFromDataset(event.currentTarget) ||
    event.mark?.name ||
    event.currentTarget?.id ||
    nameFromDataset(event.target) ||
    event.target?.id ||
    undefined
  )
}

export function initPageObservable() {
  const pageObservable = new Observable<PageEvent>()
  const actionObservable = new Observable<UserActionEvent>()
  const setDataObservable = new Observable<SetDataEvent>()
  const originalPage = Page
  const originalComponent = typeof Component === 'function' ? Component : undefined

  function registerSetDataListener(page: PageInstance | undefined) {
    if (
      !page ||
      page.__flashcatSetDataListenerRegistered ||
      typeof page.setUpdatePerformanceListener !== 'function'
    ) {
      return
    }

    try {
      page.setUpdatePerformanceListener({ withDataPaths: true }, (result) => {
        const pendingStart = result.pendingStartTimestamp
        const updateEnd = result.updateEndTimestamp
        const route = page.route || ''

        if (typeof pendingStart === 'number' && typeof updateEnd === 'number' && updateEnd >= pendingStart) {
          setDataObservable.notify({
            route,
            duration: updateEnd - pendingStart,
            time: Date.now(),
          })
        }
      })
      page.__flashcatSetDataListenerRegistered = true
    } catch {
      // ignore unsupported runtimes
    }
  }

  function wrapHook(
    options: Record<string, any>,
    hookName: string,
    lifecycle: PageLifecycle,
    requireRoute = false,
  ) {
    const original = options[hookName]
    if (typeof original === 'function' && (original as any).__flashcatPageObserved) {
      return
    }
    const wrapped = function (this: any, ...args: any[]) {
      const page = this as PageInstance | undefined
      const route = page?.route || ''
      if (!requireRoute || route) {
        if (hookName === 'onLoad' || hookName === 'onShow') {
          registerSetDataListener(page)
        }
        pageObservable.notify({ route, lifecycle, time: Date.now() })
      }
      return original?.apply(this, args)
    }
    ;(wrapped as any).__flashcatPageObserved = true
    options[hookName] = wrapped
  }

  function wrapActionHandlers(options: Record<string, any>, requireRoute = false) {
    Object.keys(options).forEach((key) => {
      const value = options[key]
      if (
        typeof value !== 'function' ||
        PAGE_LIFECYCLE_HOOK_NAMES.has(key) ||
        INTERNAL_HANDLER_NAMES.has(key) ||
        (value as any).__flashcatActionObserved
      ) {
        return
      }
      const wrapped = function (this: any, ...args: any[]) {
        const event = args[0]
        const route = this?.route || ''
        if (
          (!requireRoute || route) &&
          event &&
          typeof event.type === 'string' &&
          USER_INTERACTION_EVENT_TYPES.has(event.type)
        ) {
          actionObservable.notify({
            route,
            type: event.type,
            time: Date.now(),
            targetName: resolveTargetName(event),
            x: toIntegerCoordinate(event.detail?.x),
            y: toIntegerCoordinate(event.detail?.y),
          })
        }
        return value.apply(this, args)
      }
      ;(wrapped as any).__flashcatActionObserved = true
      options[key] = wrapped
    })
  }

  // eslint-disable-next-line no-global-assign
  Page = preserveStaticProperties((options: Record<string, any>) => {
    wrapHook(options, 'onLoad', 'load')
    wrapHook(options, 'onShow', 'show')
    wrapHook(options, 'onReady', 'ready')
    wrapHook(options, 'onHide', 'hide')
    wrapHook(options, 'onUnload', 'unload')
    wrapActionHandlers(options)
    return originalPage(options)
  }, originalPage)

  if (originalComponent) {
    // Frameworks such as uni-app Vue 3 (and native Component-based WeChat pages) register pages
    // through Component({ methods: { onLoad, onShow, ... } }) instead of Page().
    // eslint-disable-next-line no-global-assign
    Component = preserveStaticProperties((options: Record<string, any>) => {
      const methods = options?.methods
      if (
        methods &&
        typeof methods === 'object' &&
        (typeof methods.onLoad === 'function' || typeof methods.onShow === 'function')
      ) {
        const hasBehaviors = Array.isArray(options.behaviors) && options.behaviors.length > 0
        const hooks: ReadonlyArray<readonly [string, PageLifecycle]> = [
          ['onLoad', 'load'],
          ['onShow', 'show'],
          ['onReady', 'ready'],
          ['onHide', 'hide'],
          ['onUnload', 'unload'],
        ]
        for (const [hookName, lifecycle] of hooks) {
          // Do not inject empty lifecycle stubs onto components with behaviors,
          // which would shadow same-named hooks provided by those behaviors.
          if (!hasBehaviors || typeof methods[hookName] === 'function') {
            wrapHook(methods, hookName, lifecycle, true)
          }
        }
        wrapActionHandlers(methods, true)
      }
      return originalComponent(options)
    }, originalComponent)
  }

  return {
    pageObservable,
    actionObservable,
    setDataObservable,
    stop: () => {
      // eslint-disable-next-line no-global-assign
      Page = originalPage
      if (originalComponent) {
        // eslint-disable-next-line no-global-assign
        Component = originalComponent
      }
    },
  }
}
