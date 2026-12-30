import type { Context } from '@flashcatcloud/miniprogram-core'
import { monitor, sanitize } from '@flashcatcloud/miniprogram-core'
import { getDefaultAdapter } from '@flashcatcloud/miniprogram-platform'
import type { RumInitConfiguration } from '../domain/configuration/configuration'
import type { ErrorSource } from '../rawRumEvent.types'
import type { RumReplayState } from '../domain/assembly'
import type { RemoteReplayConfiguration } from '../domain/configuration/remoteConfiguration'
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
  getReplayRemoteConfig: () => RemoteReplayConfiguration
  getInitConfiguration: () => RumInitConfiguration | undefined
  getInternalContext: () => RumInternalContext | undefined
  setReplayStateProvider: (provider: (sessionId: string) => RumReplayState) => void
  setReplayErrorHandler: (handler: (sessionId: string) => boolean) => void
}

/** Identifiers of what RUM is recording right now; undefined when the session is not tracked. */
export interface RumInternalContext {
  application_id: string
  session_id: string
  view?: { id: string; name: string }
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
  /** Internal hook returning replay-related fields from remote configuration. */
  getReplayRemoteConfig: () => RemoteReplayConfiguration
  getInitConfiguration: () => RumInitConfiguration | undefined
  getInternalContext: () => RumInternalContext | undefined
  /** Internal hook used by @flashcatcloud/miniprogram-session-replay to mark RUM events with replay status. */
  setReplayStateProvider: (provider: (sessionId: string) => RumReplayState) => void
  /** Internal hook used by @flashcatcloud/miniprogram-session-replay to release on-error replay buffers. */
  setReplayErrorHandler: (handler: (sessionId: string) => boolean) => void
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
      getReplayRemoteConfig: started.getReplayRemoteConfig,
      getInitConfiguration: () => strategy.initConfiguration,
      getInternalContext: started.getInternalContext,
      setReplayStateProvider: started.setReplayStateProvider,
      setReplayErrorHandler: started.setReplayErrorHandler,
    }
    strategy = nextStrategy
    return nextStrategy
  })

  const rumPublicApi: RumPublicApi = {
    init: monitor((initConfiguration) => strategy.init(initConfiguration, rumPublicApi)),
    addAction: monitor((name, type) => strategy.addAction(name, type)),
    addError: monitor((error: unknown, contextOrSource?: Context | ErrorSource, stack?: string) => {
      // The earlier form is a string message with a source string or a stack; it keeps the given source
      // for JS callers. Every other call, including an Error passed with a source, takes the provided-error
      // path so it carries its type.
      // Only a string stack is forwarded: the internal addError also accepts an options object there.
      if (typeof error === 'string' && (typeof contextOrSource === 'string' || typeof stack === 'string')) {
        const legacyStack = typeof stack === 'string' ? stack : undefined
        strategy.addError(error, (typeof contextOrSource === 'string' && contextOrSource) || 'custom', legacyStack)
      } else {
        // Sanitized here, before the pre-init buffer, so the event keeps a copy, not the caller's object.
        const context = typeof contextOrSource === 'string' ? undefined : sanitize(contextOrSource)
        strategy.addProvidedError(error, context as Context | undefined)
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
    getReplayRemoteConfig: monitor(() => strategy.getReplayRemoteConfig()),
    getInitConfiguration: monitor(() => strategy.getInitConfiguration()),
    getInternalContext: monitor(() => strategy.getInternalContext()),
    setReplayStateProvider: monitor((provider) => strategy.setReplayStateProvider(provider)),
    setReplayErrorHandler: monitor((handler) => strategy.setReplayErrorHandler(handler)),
  }

  return rumPublicApi
}
