import test from 'node:test'
import assert from 'node:assert/strict'
import { createEndpointBuilder, loadAndClearPersistedPayloads } from '../packages/core/src'
import { createHttpRequest } from '../packages/miniprogram-platform/src/transport/httpRequest'
import type { PlatformAdapter, RequestOptions } from '../packages/miniprogram-platform/src/platform/types'

function createAdapter(onRequest: (options: RequestOptions) => void): PlatformAdapter {
  const storage = new Map<string, unknown>()
  return {
    request: (options) => {
      onRequest(options)
      return { abort: () => undefined }
    },
    uploadFile: () => ({ abort: () => undefined }),
    downloadFile: () => ({ abort: () => undefined }),
    setStorageSync: (key, data) => {
      storage.set(key, data)
    },
    getStorageSync: (key) => storage.get(key),
    removeStorageSync: (key) => {
      storage.delete(key)
    },
    getSystemInfoSync: () => ({}),
    getNetworkType: ({ success }) => success({ networkType: 'wifi' }),
    onNetworkStatusChange: () => undefined,
    onAppShow: () => undefined,
    onAppHide: () => undefined,
    onError: () => undefined,
    onUnhandledRejection: () => undefined,
    onPageNotFound: () => undefined,
    onLazyLoadError: () => undefined,
  }
}

const endpointBuilder = createEndpointBuilder({
  clientToken: 'token',
  applicationId: 'app',
  site: 'flashcat.cloud',
})

test('sendOnExit persists payload when the exit request fails with a network error', () => {
  const adapter = createAdapter((options) => {
    options.fail?.({ errMsg: 'request:fail interrupted' })
  })
  const httpRequest = createHttpRequest(adapter, endpointBuilder)

  httpRequest.sendOnExit({ data: '{"type":"view"}', bytesCount: 15 })

  const persisted = loadAndClearPersistedPayloads(adapter)
  assert.equal(persisted.length, 1)
  assert.equal(persisted[0].data, '{"type":"view"}')
})

test('sendOnExit persists payload on retryable server status codes', () => {
  const adapter = createAdapter((options) => {
    options.success?.({ statusCode: 503, data: '', header: {} })
  })
  const httpRequest = createHttpRequest(adapter, endpointBuilder)

  httpRequest.sendOnExit({ data: '{"type":"view"}', bytesCount: 15 })

  const persisted = loadAndClearPersistedPayloads(adapter)
  assert.equal(persisted.length, 1)
})

test('sendOnExit does not persist payload on success or non-retryable 4xx responses', () => {
  for (const statusCode of [202, 400]) {
    const adapter = createAdapter((options) => {
      options.success?.({ statusCode, data: '', header: {} })
    })
    const httpRequest = createHttpRequest(adapter, endpointBuilder)

    httpRequest.sendOnExit({ data: '{"type":"view"}', bytesCount: 15 })

    assert.equal(loadAndClearPersistedPayloads(adapter).length, 0)
  }
})
