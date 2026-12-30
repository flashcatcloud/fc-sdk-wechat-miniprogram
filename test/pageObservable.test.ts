import test from 'node:test'
import assert from 'node:assert/strict'
import { initPageObservable } from '../packages/miniprogram-platform/src/browser/pageObservable'
import type { PageEvent, UserActionEvent } from '../packages/miniprogram-platform/src/browser/pageObservable'

function setup(pageOptions: Record<string, any>) {
  const globals = globalThis as any
  let registeredOptions: Record<string, any> | undefined
  globals.Page = (options: Record<string, any>) => {
    registeredOptions = options
  }

  const { pageObservable, actionObservable, stop } = initPageObservable()

  const actions: UserActionEvent[] = []
  const pageEvents: PageEvent[] = []
  actionObservable.subscribe((event) => actions.push(event))
  pageObservable.subscribe((event) => pageEvents.push(event))

  globals.Page(pageOptions)

  return {
    actions,
    pageEvents,
    page: registeredOptions!,
    cleanup: () => {
      stop()
      delete globals.Page
    },
  }
}

test('pageObservable emits an action for tap events with dataset target name', () => {
  const { actions, page, cleanup } = setup({
    handleTap() {},
  })

  page.handleTap({ type: 'tap', currentTarget: { dataset: { name: 'buy-button' } }, detail: { x: 1, y: 2 } })
  cleanup()

  assert.equal(actions.length, 1)
  assert.equal(actions[0].type, 'tap')
  assert.equal(actions[0].targetName, 'buy-button')
  assert.equal(actions[0].x, 1)
  assert.equal(actions[0].y, 2)
})

test('pageObservable rounds fractional tap coordinates to integers', () => {
  const { actions, page, cleanup } = setup({
    handleTap() {},
  })

  // Real WeChat tap events carry fractional detail.x/y; the RUM action schema
  // requires integer position values.
  page.handleTap({ type: 'tap', currentTarget: { dataset: {} }, detail: { x: 123.4375, y: 267.8125 } })
  cleanup()

  assert.equal(actions.length, 1)
  assert.equal(actions[0].x, 123)
  assert.equal(actions[0].y, 268)
  assert.ok(Number.isInteger(actions[0].x))
  assert.ok(Number.isInteger(actions[0].y))
})

test('pageObservable emits actions for longpress and longtap events', () => {
  const { actions, page, cleanup } = setup({
    handlePress() {},
  })

  page.handlePress({ type: 'longpress', currentTarget: { dataset: { name: 'card' } } })
  page.handlePress({ type: 'longtap', currentTarget: { dataset: { name: 'card' } } })
  cleanup()

  assert.deepEqual(
    actions.map((action) => action.type),
    ['longpress', 'longtap'],
  )
})

test('pageObservable ignores non-interaction events such as image load', () => {
  const { actions, page, cleanup } = setup({
    eh() {},
  })

  // Taro routes every component event through a universal handler; image load/error
  // events must not be recorded as user actions.
  page.eh({ type: 'load', currentTarget: { dataset: {} } })
  page.eh({ type: 'error', currentTarget: { dataset: {} } })
  page.eh({ type: 'scroll', currentTarget: { dataset: {} } })
  page.eh({ type: 'touchmove', currentTarget: { dataset: {} } })
  cleanup()

  assert.equal(actions.length, 0)
})

test('pageObservable falls back to currentTarget.id when dataset has no name', () => {
  const { actions, page, cleanup } = setup({
    handleTap() {},
  })

  page.handleTap({ type: 'tap', currentTarget: { id: 'submit-btn', dataset: {} } })
  cleanup()

  assert.equal(actions.length, 1)
  assert.equal(actions[0].targetName, 'submit-btn')
})

test('pageObservable prefers mark.name over currentTarget.id', () => {
  const { actions, page, cleanup } = setup({
    handleTap() {},
  })

  page.handleTap({ type: 'tap', mark: { name: 'marked-btn' }, currentTarget: { id: 'submit-btn', dataset: {} } })
  cleanup()

  assert.equal(actions.length, 1)
  assert.equal(actions[0].targetName, 'marked-btn')
})

test('pageObservable falls back to the event target for delegated handlers', () => {
  const { actions, page, cleanup } = setup({
    handleTap() {},
  })

  // Native pages often delegate: the handler sits on an ancestor without
  // naming, while the tapped element carries the dataset or id.
  page.handleTap({
    type: 'tap',
    currentTarget: { dataset: {} },
    target: { dataset: { name: 'inner-item' } },
  })
  page.handleTap({
    type: 'tap',
    currentTarget: { dataset: {} },
    target: { id: 'inner-id', dataset: {} },
  })
  cleanup()

  assert.deepEqual(
    actions.map((action) => action.targetName),
    ['inner-item', 'inner-id'],
  )
})

test('pageObservable leaves targetName undefined when nothing identifies the target', () => {
  const { actions, page, cleanup } = setup({
    handleTap() {},
  })

  page.handleTap({ type: 'tap', currentTarget: { dataset: {} } })
  cleanup()

  assert.equal(actions.length, 1)
  assert.equal(actions[0].targetName, undefined)
})

test('pageObservable still notifies page lifecycle events', () => {
  const { pageEvents, actions, page, cleanup } = setup({
    onLoad() {},
    onShow() {},
  })

  page.onLoad.call({ route: 'pages/index/index' }, {})
  page.onShow.call({ route: 'pages/index/index' })
  cleanup()

  assert.deepEqual(
    pageEvents.map((event) => event.lifecycle),
    ['load', 'show'],
  )
  assert.equal(actions.length, 0)
})

test('pageObservable keeps calling the original handler', () => {
  let called = 0
  const { page, cleanup } = setup({
    handleTap() {
      called += 1
    },
  })

  page.handleTap({ type: 'tap', currentTarget: { dataset: {} } })
  cleanup()

  assert.equal(called, 1)
})

test('pageObservable tracks Component-based pages (e.g. uni-app Vue 3) while ignoring regular components', () => {
  const globals = globalThis as any
  const registeredComponents: Record<string, any>[] = []
  globals.Page = () => {}
  globals.Component = (options: Record<string, any>) => {
    registeredComponents.push(options)
  }

  const { pageObservable, actionObservable, stop } = initPageObservable()
  const pageEvents: PageEvent[] = []
  const actions: UserActionEvent[] = []
  pageObservable.subscribe((event) => pageEvents.push(event))
  actionObservable.subscribe((event) => actions.push(event))

  // Component-based page (defines onLoad in methods, has this.route at runtime)
  globals.Component({
    methods: {
      onLoad() {},
      e0() {},
    },
  })
  // Regular UI component (no onLoad/onShow in methods)
  globals.Component({
    methods: {
      onTap() {},
    },
  })

  const pageMethods = registeredComponents[0].methods
  const pageInstance = { route: 'pages/index/index' }
  pageMethods.onLoad.call(pageInstance, {})
  pageMethods.onShow.call(pageInstance)
  pageMethods.onReady.call(pageInstance)
  pageMethods.e0.call(pageInstance, { type: 'tap', currentTarget: { dataset: { name: 'inc' } }, detail: { x: 10, y: 20 } })
  // Calling onShow without a page route must not emit a page event
  pageMethods.onShow.call({})
  // Regular component tap handler is not wrapped by pageObservable
  registeredComponents[1].methods.onTap.call({}, { type: 'tap', currentTarget: { dataset: { name: 'btn' } } })

  stop()
  delete globals.Page
  delete globals.Component

  assert.deepEqual(
    pageEvents.map((e) => `${e.route}:${e.lifecycle}`),
    ['pages/index/index:load', 'pages/index/index:show', 'pages/index/index:ready'],
  )
  assert.equal(actions.length, 1)
  assert.equal(actions[0].route, 'pages/index/index')
  assert.equal(actions[0].targetName, 'inc')
})

test('pageObservable skips __fcReplayTap so replay capture-bind:tap does not hijack RUM actions', () => {
  const { actions, page, cleanup } = setup({
    __fcReplayTap() {},
    handleBuy() {},
  })

  page.__fcReplayTap({ type: 'tap', currentTarget: { dataset: {} }, detail: { x: 10, y: 20 } })
  page.handleBuy({ type: 'tap', currentTarget: { dataset: { name: 'buy-button' } }, detail: { x: 10, y: 20 } })
  cleanup()

  assert.equal(actions.length, 1)
  assert.equal(actions[0].targetName, 'buy-button')
})

test('pageObservable preserves static properties on global Component and avoids shadowing behavior hooks', () => {
  const globals = globalThis as any
  const originalPage = globals.Page
  const originalComponent = globals.Component
  const registeredComponents: Array<Record<string, any>> = []

  globals.Page = (options: Record<string, any>) => options
  const mockComponent: any = (options: Record<string, any>) => {
    registeredComponents.push(options)
    return options
  }
  mockComponent.typeWith = (tag: string) => `typed:${tag}`
  globals.Component = mockComponent

  const { stop } = initPageObservable()
  try {
    assert.equal(typeof globals.Component.typeWith, 'function')
    assert.equal(globals.Component.typeWith('card'), 'typed:card')

    // Component with behaviors defines only onShow; onLoad/onHide/onReady/onUnload must NOT be injected.
    const opts = {
      behaviors: [{ methods: { onLoad() {} } }],
      methods: {
        onShow() {},
      },
    }
    globals.Component(opts)
    assert.equal(typeof registeredComponents[0].methods.onShow, 'function')
    assert.equal('onLoad' in registeredComponents[0].methods, false)
    assert.equal('onHide' in registeredComponents[0].methods, false)
    assert.equal('onReady' in registeredComponents[0].methods, false)
    assert.equal('onUnload' in registeredComponents[0].methods, false)
  } finally {
    stop()
    globals.Page = originalPage
    globals.Component = originalComponent
  }
})
