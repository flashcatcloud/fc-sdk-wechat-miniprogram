import type { Context } from '../../domain/context/contextManager'
import { ONE_KIBI_BYTE } from '../utils/byteUtils'

// Ported from the browser SDK (packages/core/src/tools/serialisation/sanitize.ts). The `Event` branch is
// dropped: the miniprogram runtime has no `Event` global, and referencing it would make every object
// unserializable.

type ContextArray = unknown[]
type ContainerElementToProcess = {
  source: Record<string, unknown> | unknown[]
  target: ContextArray | Context
  path: string
}

interface ObjectWithToJsonMethod {
  toJSON?: () => unknown
}

// A single event is capped at 256KiB; keep user data well inside it, leaving room for the SDK's own fields.
const SANITIZE_DEFAULT_MAX_CHARACTER_COUNT = 220 * ONE_KIBI_BYTE

const JSON_PATH_ROOT_ELEMENT = '$'

// Serializing { key: 42 } wraps the key in quotes and adds a colon: 3 extra characters.
const KEY_DECORATION_LENGTH = 3

/**
 * Makes user-provided data safe to keep and serialize:
 * - deep clones it, so later changes by the caller do not leak into the event
 * - replaces cyclic references with `[Reference seen at <path>]`
 * - turns values JSON.stringify cannot handle (BigInt, functions, symbols) into strings
 * - drops or truncates data over `maxCharacterCount` serialized characters
 *
 * Own `__proto__` keys are dropped by the copy, which is what keeps a later deep merge of the result
 * from writing into `Object.prototype`.
 */
export function sanitize(source: Context, maxCharacterCount?: number): Context
export function sanitize(source: unknown, maxCharacterCount?: number): unknown
export function sanitize(source: unknown, maxCharacterCount = SANITIZE_DEFAULT_MAX_CHARACTER_COUNT) {
  // A toJSON on the shared prototypes would replace every object and array; ignore it while sanitizing.
  const restoreObjectPrototypeToJson = detachToJsonMethod(Object.prototype)
  const restoreArrayPrototypeToJson = detachToJsonMethod(Array.prototype)

  try {
    const containerQueue: ContainerElementToProcess[] = []
    const visitedObjectsWithPath = new WeakMap<object, string>()
    const sanitizedData = sanitizeProcessor(
      source,
      JSON_PATH_ROOT_ELEMENT,
      undefined,
      containerQueue,
      visitedObjectsWithPath,
    )
    const serializedSanitizedData = JSON.stringify(sanitizedData)
    let accumulatedCharacterCount = serializedSanitizedData ? serializedSanitizedData.length : 0

    if (accumulatedCharacterCount > maxCharacterCount) {
      warnOverCharacterLimit(maxCharacterCount, 'discarded', source)
      return undefined
    }

    while (containerQueue.length > 0 && accumulatedCharacterCount < maxCharacterCount) {
      const containerToProcess = containerQueue.shift()!
      let separatorLength = 0

      // Arrays are walked by index so that, like JSON.stringify, non-numerical properties are ignored.
      if (Array.isArray(containerToProcess.source)) {
        for (let key = 0; key < containerToProcess.source.length; key++) {
          const targetData = sanitizeProcessor(
            containerToProcess.source[key],
            containerToProcess.path,
            key,
            containerQueue,
            visitedObjectsWithPath,
          )

          // JSON.stringify([undefined]) => '[null]': an undefined element costs 4 characters.
          accumulatedCharacterCount += targetData !== undefined ? JSON.stringify(targetData).length : 4
          accumulatedCharacterCount += separatorLength
          separatorLength = 1
          if (accumulatedCharacterCount > maxCharacterCount) {
            warnOverCharacterLimit(maxCharacterCount, 'truncated', source)
            break
          }
          ;(containerToProcess.target as ContextArray)[key] = targetData
        }
      } else {
        for (const key in containerToProcess.source) {
          if (Object.prototype.hasOwnProperty.call(containerToProcess.source, key)) {
            const targetData = sanitizeProcessor(
              containerToProcess.source[key],
              containerToProcess.path,
              key,
              containerQueue,
              visitedObjectsWithPath,
            )
            // JSON.stringify({ a: undefined }) => '{}': an undefined property costs nothing.
            if (targetData !== undefined) {
              accumulatedCharacterCount +=
                JSON.stringify(targetData).length + separatorLength + key.length + KEY_DECORATION_LENGTH
              separatorLength = 1
            }
            if (accumulatedCharacterCount > maxCharacterCount) {
              warnOverCharacterLimit(maxCharacterCount, 'truncated', source)
              break
            }
            ;(containerToProcess.target as Context)[key] = targetData
          }
        }
      }
    }

    return sanitizedData
  } finally {
    restoreObjectPrototypeToJson()
    restoreArrayPrototypeToJson()
  }
}

function sanitizeProcessor(
  source: unknown,
  parentPath: string,
  key: string | number | undefined,
  queue: ContainerElementToProcess[],
  visitedObjectsWithPath: WeakMap<object, string>,
): unknown {
  const sourceToSanitize = tryToApplyToJSON(source)

  if (!sourceToSanitize || typeof sourceToSanitize !== 'object') {
    return sanitizePrimitivesAndFunctions(sourceToSanitize)
  }

  const sanitizedSource = sanitizeObjects(sourceToSanitize)
  if (sanitizedSource !== '[Object]' && sanitizedSource !== '[Array]' && sanitizedSource !== '[Error]') {
    return sanitizedSource
  }

  // Track the original reference: toJSON may have returned a fresh object.
  const sourceAsObject = source as object
  if (visitedObjectsWithPath.has(sourceAsObject)) {
    return `[Reference seen at ${visitedObjectsWithPath.get(sourceAsObject)!}]`
  }

  const currentPath = key !== undefined ? `${parentPath}.${key}` : parentPath
  const target = Array.isArray(sourceToSanitize) ? ([] as ContextArray) : ({} as Context)
  visitedObjectsWithPath.set(sourceAsObject, currentPath)
  queue.push({ source: sourceToSanitize as Record<string, unknown> | unknown[], target, path: currentPath })

  return target
}

function sanitizePrimitivesAndFunctions(value: unknown) {
  if (typeof value === 'bigint') {
    return `[BigInt] ${value.toString()}`
  }
  if (typeof value === 'function') {
    return `[Function] ${(value as { name?: string }).name || 'unknown'}`
  }
  if (typeof value === 'symbol') {
    // symbol.description is ES2019, above this package's lib target.
    return `[Symbol] ${(value as symbol & { description?: string }).description || value.toString()}`
  }
  return value
}

/**
 * Plain objects, arrays and errors are enumerated; any other object is reduced to its `[Tag]`.
 * A class defining Symbol.toStringTag falls in the latter case unless it defines toJSON.
 */
function sanitizeObjects(value: object): string {
  try {
    if (value instanceof RegExp) {
      return `[RegExp] ${value.toString()}`
    }
    const match = Object.prototype.toString.call(value).match(/\[object (.*)\]/)
    if (match && match[1]) {
      return `[${match[1]}]`
    }
  } catch {
    // fall through: the value cannot even be tagged
  }
  return '[Unserializable]'
}

function tryToApplyToJSON(value: unknown) {
  const object = value as ObjectWithToJsonMethod
  if (object && typeof object.toJSON === 'function') {
    try {
      return object.toJSON()
    } catch {
      // A failing toJSON falls back to sanitizing the value itself.
    }
  }
  return value
}

function detachToJsonMethod(value: object) {
  const object = value as ObjectWithToJsonMethod
  const objectToJson = object.toJSON
  if (objectToJson) {
    delete object.toJSON
    return () => {
      object.toJSON = objectToJson
    }
  }
  return () => undefined
}

function warnOverCharacterLimit(maxCharacterCount: number, changeType: 'discarded' | 'truncated', source: unknown) {
  console.warn(
    `[FlashCat RUM] The data provided has been ${changeType} as it is over the limit of ${maxCharacterCount} characters:`,
    source,
  )
}
