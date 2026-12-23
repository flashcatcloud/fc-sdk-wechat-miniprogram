import test from 'node:test'
import assert from 'node:assert/strict'
import { sanitize } from '../packages/core/src/tools/serialisation/sanitize'

test('sanitize keeps primitive values unchanged when prototype toJSON is defined', () => {
  const prototypes = [Number.prototype, String.prototype, Boolean.prototype] as Array<{ toJSON?: () => unknown }>
  const originals = prototypes.map((proto) => proto.toJSON)

  prototypes.forEach((proto) => {
    proto.toJSON = () => 'hijacked'
  })

  try {
    assert.deepEqual(sanitize({ count: 42, label: 'ok', active: true, empty: null }), {
      count: 42,
      label: 'ok',
      active: true,
      empty: null,
    })
  } finally {
    prototypes.forEach((proto, index) => {
      if (originals[index] === undefined) {
        delete proto.toJSON
      } else {
        proto.toJSON = originals[index]
      }
    })
  }
})

test('sanitize still invokes toJSON on objects such as Date and custom classes', () => {
  const date = new Date('2026-12-22T00:00:00.000Z')
  const custom = { toJSON: () => ({ id: 7 }) }

  assert.deepEqual(sanitize({ date, custom }), {
    date: '2026-12-22T00:00:00.000Z',
    custom: { id: 7 },
  })
})
