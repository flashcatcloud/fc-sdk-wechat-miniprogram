import type { Context } from '@flashcatcloud/miniprogram-core'
import { generateUUID, jsonStringify, sanitize } from '@flashcatcloud/miniprogram-core'
import type { ErrorSource } from '../../rawRumEvent.types'
import type { LifeCycle } from '../lifeCycle'
import { LifeCycleEventType } from '../lifeCycle'
import { computeStackTraceFromStackString, toStackTraceString } from './stackTrace'

export interface ErrorWithFingerprint extends Error {
  dd_fingerprint?: string
}

export interface AddErrorOptions {
  fingerprint?: string
  type?: string
  context?: Context
}

export function startErrorCollection(lifeCycle: LifeCycle) {
  function addError(
    error: string | ErrorWithFingerprint,
    source: ErrorSource,
    stackOrOptions?: string | AddErrorOptions,
  ) {
    const options = typeof stackOrOptions === 'object' ? stackOrOptions : undefined
    let message: string
    let stack: string | undefined
    let name: string | undefined
    let fingerprint: string | undefined

    if (typeof error === 'string') {
      message = error
      stack = typeof stackOrOptions === 'string' ? stackOrOptions : undefined
      fingerprint = options?.fingerprint
    } else {
      // An Error's properties are writable. As in the browser SDK, a non-string value counts as absent
      // instead of being parsed or reported as is.
      message = tryToGetString(error, 'message') || 'Empty message'
      stack = tryToGetString(error, 'stack')
      name = tryToGetString(error, 'name')
      fingerprint = error.dd_fingerprint ?? options?.fingerprint
    }

    const stackTrace = computeStackTraceFromStackString(stack || message, name, message)
    if (stackTrace) {
      message = stackTrace.message
      stack = toStackTraceString(stackTrace)
    }

    lifeCycle.notify(LifeCycleEventType.ERROR_COLLECTED, { message, stack, source })
    lifeCycle.notify(LifeCycleEventType.RAW_RUM_EVENT_COLLECTED, {
      date: Date.now(),
      type: 'error',
      error: {
        id: generateUUID(),
        message,
        stack,
        source,
        fingerprint,
        ...(options?.type !== undefined && { type: options.type }),
      },
      ...(options?.context !== undefined && { context: options.context }),
    })
  }

  /**
   * Reports an error provided by the application through the public `addError(error, context)` API,
   * following the browser SDK's `computeRawError`: an Error instance keeps its message and stack and its
   * `name` becomes the error type; a string is the message; any other value has no type and is
   * serialized into the message. `context` must already be sanitized by the caller.
   */
  function addProvidedError(error: unknown, context?: Context) {
    const isErrorInstance = isError(error)
    const reported: string | ErrorWithFingerprint =
      typeof error === 'string' || isErrorInstance ? error : `Provided ${jsonStringify(sanitize(error))}`
    addError(reported, 'custom', {
      type: isErrorInstance ? tryToGetString(error, 'name') : undefined,
      context: isPlainContext(context) ? context : undefined,
    })
  }

  return {
    addError,
    addProvidedError,
  }
}

function isError(value: unknown): value is ErrorWithFingerprint {
  return value instanceof Error || Object.prototype.toString.call(value) === '[object Error]'
}

function tryToGetString(candidate: object, property: string): string | undefined {
  const value = (candidate as Record<string, unknown>)[property]
  return typeof value === 'string' ? value : undefined
}

function isPlainContext(value: unknown): value is Context {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
