import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { getExpectedVersion, getNpmDistTag, buildPublishArgs } = require('../scripts/release/publish-options')
const { isTransientPublishError, publishWithRetry } = require('../scripts/release/publish-npm')

test('getExpectedVersion returns tag version for GitHub tag releases', () => {
  assert.equal(
    getExpectedVersion({
      GITHUB_REF_TYPE: 'tag',
      GITHUB_REF_NAME: 'v1.2.3',
    }),
    '1.2.3'
  )
})

test('getExpectedVersion ignores non-tag GitHub refs', () => {
  assert.equal(
    getExpectedVersion({
      GITHUB_REF_TYPE: 'branch',
      GITHUB_REF_NAME: 'main',
    }),
    undefined
  )
})

test('getNpmDistTag publishes stable versions as latest', () => {
  assert.equal(getNpmDistTag('1.2.3'), 'latest')
})

test('getNpmDistTag publishes prerelease versions as next', () => {
  assert.equal(getNpmDistTag('1.2.3-alpha.1'), 'next')
})

test('buildPublishArgs includes npm dist-tag', () => {
  assert.deepEqual(buildPublishArgs({ dryRun: true, distTag: 'next' }), [
    'publish',
    '--access',
    'public',
    '--registry',
    'https://registry.npmjs.org/',
    '--tag',
    'next',
    '--dry-run',
  ])
})

test('isTransientPublishError matches Sigstore Rekor 409 and transient registry errors', () => {
  assert.equal(
    isTransientPublishError(
      new Error('npm error code TLOG_CREATE_ENTRY_ERROR\nnpm error 409 Conflict creating transparency log entry')
    ),
    true
  )
  assert.equal(isTransientPublishError(new Error('npm error code E503\nnpm error Service Unavailable')), true)
  assert.equal(isTransientPublishError(new Error('socket hang up')), true)
})

test('isTransientPublishError rejects permanent errors even when earlier non-error output mentions transient codes', () => {
  assert.equal(isTransientPublishError(new Error('npm error code E403\nnpm error 403 Forbidden')), false)
  assert.equal(
    isTransientPublishError(
      new Error('npm notice retry after E503\nnpm error code E403\nnpm error 403 Forbidden')
    ),
    false
  )
  assert.equal(isTransientPublishError('TLOG_CREATE_ENTRY_ERROR'), false)
})

test('publishWithRetry retries transient errors with linear backoff and succeeds', async () => {
  let attempts = 0
  const delays: number[] = []

  const result = await publishWithRetry(
    async () => {
      attempts += 1
      if (attempts < 3) {
        throw new Error('npm error code TLOG_CREATE_ENTRY_ERROR')
      }
      return 'ok'
    },
    {
      wait: async (ms: number) => {
        delays.push(ms)
      },
    }
  )

  assert.equal(result, 'ok')
  assert.equal(attempts, 3)
  assert.deepEqual(delays, [5000, 10000])
})

test('publishWithRetry does not retry permanent errors', async () => {
  let attempts = 0
  const delays: number[] = []

  await assert.rejects(
    () =>
      publishWithRetry(
        async () => {
          attempts += 1
          throw new Error('npm error code E403')
        },
        {
          wait: async (ms: number) => {
            delays.push(ms)
          },
        }
      ),
    /E403/
  )

  assert.equal(attempts, 1)
  assert.deepEqual(delays, [])
})

test('publishWithRetry rethrows after exhausting attempts on persistent transient errors', async () => {
  let attempts = 0
  const delays: number[] = []

  await assert.rejects(
    () =>
      publishWithRetry(
        async () => {
          attempts += 1
          throw new Error('npm error code E503')
        },
        {
          wait: async (ms: number) => {
            delays.push(ms)
          },
        }
      ),
    /E503/
  )

  assert.equal(attempts, 3)
  assert.deepEqual(delays, [5000, 10000])
})
