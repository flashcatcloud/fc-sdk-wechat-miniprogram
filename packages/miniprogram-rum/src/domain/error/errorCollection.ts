import type { Context } from '@flashcatcloud/miniprogram-core'
import { generateUUID, jsonStringify } from '@flashcatcloud/miniprogram-core'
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
    let fingerprint: string | undefined

    if (typeof error === 'string') {
      message = error
      stack = typeof stackOrOptions === 'string' ? stackOrOptions : undefined
      fingerprint = options?.fingerprint
    } else {
      message = error.message
      stack = error.stack
      fingerprint = error.dd_fingerprint ?? options?.fingerprint
    }

    const stackTrace = computeStackTraceFromStackString(stack || message, error instanceof Error ? error.name : 'Error', message)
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
   * Reports an error provided by the application through the public `addError(error, context)` API.
   * The error type is the `name` of an Error instance; any other value has no type. A value that is
   * neither a string, an Error nor an error-like object with a string `message` is serialized into
   * the message, so the event always carries a readable one.
   */
  function addProvidedError(error: unknown, context?: Context) {
    const isErrorInstance = error instanceof Error
    const reported: string | ErrorWithFingerprint =
      typeof error === 'string' || isErrorInstance || hasStringMessage(error)
        ? (error as string | ErrorWithFingerprint)
        : `Provided ${jsonStringify(error)}`
    addError(reported, 'custom', {
      type: isErrorInstance ? error.name : undefined,
      context: isPlainContext(context) ? context : undefined,
    })
  }

  return {
    addError,
    addProvidedError,
  }
}

function hasStringMessage(value: unknown): value is ErrorWithFingerprint {
  return typeof value === 'object' && value !== null && typeof (value as { message?: unknown }).message === 'string'
}

function isPlainContext(value: unknown): value is Context {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
