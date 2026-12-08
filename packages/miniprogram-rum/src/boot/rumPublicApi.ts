import type { Context } from '@flashcatcloud/miniprogram-core'
import { monitor } from '@flashcatcloud/miniprogram-core'
import { getDefaultAdapter } from '@flashcatcloud/miniprogram-platform'
import type { RumInitConfiguration } from '../domain/configuration/configuration'
import type { ErrorSource } from '../rawRumEvent.types'
import { startRum } from './startRum'
import { createPreStartStrategy } from './preStartRum'

export interface Strategy {
  init: (initConfiguration: RumInitConfiguration, publicApi: RumPublicApi) => void
  initConfiguration: RumInitConfiguration | undefined
  addAction: (name: string, type?: string) => void
  addError: (message: string, source: ErrorSource, stack?: string) => void
  addProvidedError: (error: unknown, context?: Context) => void
  addTiming: (name: string, time?: number) => void
  addCustomEvent: (name: string, context?: Record<string, unknown>) => void
  setGlobalContext: (context: Context) => void
  setUser: (context: Context) => void
  startPage: (name?: string) => void
  stopSession: () => void
  setForcedSession: () => void
  getRemoteConfig: () => Record<string, unknown> | undefined
  getInitConfiguration: () => RumInitConfiguration | undefined
}

export interface RumPublicApi {
  init: (initConfiguration: RumInitConfiguration) => void
  addAction: (name: string, type?: string) => void
  addError: {
    /**
     * Reports an error handled by the application, with source `custom`.
     *
     * @param error The error. For an `Error` instance (or subclass) its `name` becomes the error type
     * (`error.type`); any other value is reported without a type.
     * @param context Attributes merged into the error event's `context`, over the global context.
     */
    (error: unknown, context?: Context): void
    /** Earlier form, kept for compatibility: reports `message` with an optional stack string and no type. */
    (message: string, source?: 'custom', stack?: string): void
  }
  addTiming: (name: string, time?: number) => void
  addCustomEvent: (name: string, context?: Record<string, unknown>) => void
  setGlobalContext: (context: Context) => void
  setUser: (context: Context) => void
  startPage: (name?: string) => void
  stopSession: () => void
  setForcedSession: () => void
  getRemoteConfig: () => Record<string, unknown> | undefined
  getInitConfiguration: () => RumInitConfiguration | undefined
}

export function makeRumPublicApi(): RumPublicApi {
  const adapter = getDefaultAdapter()
  let strategy: Strategy = createPreStartStrategy(adapter, (configuration, adapterInstance) => {
    const started = startRum(configuration, adapterInstance)
    const nextStrategy: Strategy = {
      init: () => undefined,
      initConfiguration: strategy.initConfiguration,
      addAction: started.addAction,
      addError: started.addError,
      addProvidedError: started.addProvidedError,
      addTiming: started.addTiming,
      addCustomEvent: started.addCustomEvent,
      setGlobalContext: (context) => started.globalContext.setContext(context),
      setUser: (context) => started.userContext.setContext(context),
      startPage: started.startPage,
      stopSession: () => started.sessionManager.expire(),
      setForcedSession: started.sessionManager.setForcedSession,
      getRemoteConfig: started.getRemoteConfig,
      getInitConfiguration: () => strategy.initConfiguration,
    }
    strategy = nextStrategy
    return nextStrategy
  })

  const rumPublicApi: RumPublicApi = {
    init: monitor((initConfiguration) => strategy.init(initConfiguration, rumPublicApi)),
    addAction: monitor((name, type) => strategy.addAction(name, type)),
    addError: monitor((error: unknown, contextOrSource?: Context | ErrorSource, stack?: string) => {
      if (typeof contextOrSource === 'string' || (contextOrSource === undefined && stack !== undefined)) {
        strategy.addError(error as string, contextOrSource || 'custom', stack)
      } else {
        strategy.addProvidedError(error, contextOrSource)
      }
    }),
    addTiming: monitor((name, time) => strategy.addTiming(name, time)),
    addCustomEvent: monitor((name, context) => strategy.addCustomEvent(name, context)),
    setGlobalContext: monitor((context) => strategy.setGlobalContext(context)),
    setUser: monitor((context) => strategy.setUser(context)),
    startPage: monitor((name) => strategy.startPage(name)),
    stopSession: monitor(() => strategy.stopSession()),
    setForcedSession: monitor(() => strategy.setForcedSession()),
    getRemoteConfig: monitor(() => strategy.getRemoteConfig()),
    getInitConfiguration: monitor(() => strategy.getInitConfiguration()),
  }

  return rumPublicApi
}
