import { deflate } from 'pako'
import type { EndpointBuilder } from '@flashcatcloud/miniprogram-core'
import type { PlatformAdapter } from '@flashcatcloud/miniprogram-platform'
import { markInternalRequest } from '@flashcatcloud/miniprogram-platform'
import type { Segment } from '../domain/segmentRecorder'

const MAX_QUEUED = 20
const MAX_ATTEMPTS = 3
const RETRY_DELAY_MS = 3000

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : undefined

/** Encodes UTF-8 without growing a temporary JS number[] array on the logic thread. */
export function encodeUtf8(text: string): Uint8Array {
  if (textEncoder) {
    return textEncoder.encode(text)
  }
  const out = new Uint8Array(text.length * 3)
  let offset = 0
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00)
        i++
      }
    }
    if (code < 0x80) {
      out[offset++] = code
    } else if (code < 0x800) {
      out[offset++] = 0xc0 | (code >> 6)
      out[offset++] = 0x80 | (code & 0x3f)
    } else if (code < 0x10000) {
      out[offset++] = 0xe0 | (code >> 12)
      out[offset++] = 0x80 | ((code >> 6) & 0x3f)
      out[offset++] = 0x80 | (code & 0x3f)
    } else {
      out[offset++] = 0xf0 | (code >> 18)
      out[offset++] = 0x80 | ((code >> 12) & 0x3f)
      out[offset++] = 0x80 | ((code >> 6) & 0x3f)
      out[offset++] = 0x80 | (code & 0x3f)
    }
  }
  return out.subarray(0, offset)
}

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0
  for (const part of parts) {
    total += part.length
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/**
 * The multipart body `/api/v2/replay` takes: the zlib-compressed segment as `segment`,
 * and its metadata as a JSON object in `event`.
 */
export function buildReplayBody(segment: Segment, boundary: string): Uint8Array {
  const raw = encodeUtf8(`${JSON.stringify(segment)}\n`)
  const compressed = deflate(raw)
  const { records: _records, ...metadata } = segment
  const event = encodeUtf8(JSON.stringify({
    ...metadata,
    creation_reason: segment.index_in_view === 0 ? 'init' : 'segment_duration_limit',
    raw_segment_size: raw.length,
    compressed_segment_size: compressed.length,
  }))
  return concat([
    encodeUtf8(`--${boundary}\r\nContent-Disposition: form-data; name="segment"; filename="${segment.session.id}-${segment.start}"\r\n` +
      'Content-Type: application/octet-stream\r\n\r\n'),
    compressed,
    encodeUtf8(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="event"; filename="blob"\r\n` +
      'Content-Type: application/json\r\n\r\n'),
    event,
    encodeUtf8(`\r\n--${boundary}--\r\n`),
  ])
}

/** Sends segments one at a time, oldest first; a full queue drops its oldest unsent segment. */
export class SegmentUploader {
  private readonly queue: Segment[] = []
  private draining = false

  constructor(
    private readonly adapter: PlatformAdapter,
    private readonly endpoint: EndpointBuilder,
    private readonly debug = false,
  ) {}

  enqueue(segment: Segment): void {
    if (this.queue.length >= MAX_QUEUED) {
      this.queue.shift()
    }
    this.queue.push(segment)
    void this.drain()
  }

  private async drain(): Promise<void> {
    if (this.draining) {
      return
    }
    this.draining = true
    try {
      while (this.queue.length > 0) {
        // Taken off before sending, so dropping the oldest never drops the one on its way.
        const segment = this.queue.shift() as Segment
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
          const status = await this.send(segment)
          if (status >= 200 && status < 300) {
            break
          }
          const retryable = status === 0 || status === 408 || status === 429 || status >= 500
          if (!retryable || attempt === MAX_ATTEMPTS) {
            if (this.debug) {
              console.log('[FlashCat Session Replay][Debug] segment dropped', { status, attempt })
            }
            break
          }
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * attempt))
        }
      }
    } finally {
      this.draining = false
    }
  }

  private send(segment: Segment): Promise<number> {
    const boundary = `----flashcat${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`
    const body = buildReplayBody(segment, boundary)
    return new Promise((resolve) => {
      this.adapter.request(markInternalRequest({
        url: this.endpoint.build({}),
        method: 'POST',
        data: body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
        header: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        success: (res: { statusCode: number }) => resolve(res.statusCode),
        fail: () => resolve(0),
      }))
    })
  }
}
