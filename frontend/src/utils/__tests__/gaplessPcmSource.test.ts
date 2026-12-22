import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { openGaplessPcmSource } from '@/utils/gaplessPcmSource'

const worker = vi.hoisted(() => ({
  create: vi.fn(),
  decode: vi.fn(),
  free: vi.fn(),
  ready: Promise.resolve(),
  terminate: vi.fn(),
}))

vi.mock('codec-parser', () => ({
  default: class {
    *parseChunk() {
      yield { data: new Uint8Array([0x11]), duration: 850 }
      yield { data: new Uint8Array([0x22]), duration: 200 }
    }

    *flush() { /* No additional frames. */ }
  },
}))

vi.mock('mpg123-decoder', () => ({
  MPEGDecoderWebWorker: class {
    constructor() { worker.create() }

    ready = worker.ready
    decodeFrames = worker.decode
    free = worker.free
    terminate = worker.terminate
  },
}))

function audio(samplesDecoded: number) {
  const channelData = samplesDecoded ? [new Float32Array(samplesDecoded)] : []
  return { errors: [], samplesDecoded, sampleRate: 48_000, channelData }
}

describe('gapless compressed sources', () => {
  beforeEach(() => {
    worker.ready = Promise.resolve()
    worker.create.mockReset()
    worker.decode.mockReset()
    worker.free.mockReset().mockResolvedValue(undefined)
    worker.terminate.mockReset()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([0x49, 0x44, 0x33, 0]), {
      status: 206,
      headers: { 'Content-Range': 'bytes 0-3/4', 'Content-Type': 'audio/mpeg' },
    })))
  })

  afterEach(() => vi.unstubAllGlobals())

  it('does not publish the join boundary while the last encoded batch is still decoding', async () => {
    const tail = Promise.withResolvers<ReturnType<typeof audio>>()
    worker.decode.mockResolvedValueOnce(audio(40_800)).mockReturnValueOnce(tail.promise)
    const { signal } = new AbortController()
    const source = await openGaplessPcmSource('/audio', 0, 1.05, signal)
    try {
      await source.read(signal)
      const lastRead = source.read(signal)
      await vi.waitFor(() => expect(worker.decode).toHaveBeenCalledTimes(2))
      expect(source.finalFrame).toBeUndefined()

      tail.resolve(audio(9600))
      expect((await lastRead)?.channels[0]?.length).toBe(9600)
      expect(source.finalFrame).toBe(50_400)
      await expect(source.read(signal)).resolves.toBeNull()
    } finally {
      source.close()
    }
  })

  it('publishes the decoded length when the final batch is entirely MP3 padding', async () => {
    worker.decode.mockResolvedValueOnce(audio(40_800)).mockResolvedValueOnce(audio(0))
    const { signal } = new AbortController()
    const source = await openGaplessPcmSource('/audio', 0, 1.05, signal)
    try {
      await source.read(signal)
      expect(source.finalFrame).toBeUndefined()
      await expect(source.read(signal)).resolves.toBeNull()
      expect(source.finalFrame).toBe(40_800)
    } finally {
      source.close()
    }
  })

  it('settles an aborted startup and terminates a decoder that never becomes ready', async () => {
    worker.ready = new Promise(() => undefined)
    const controller = new AbortController()
    const opening = openGaplessPcmSource('/audio', 0, 1.05, controller.signal)
    const rejected = expect(opening).rejects.toMatchObject({ name: 'AbortError' })

    await vi.waitFor(() => expect(worker.create).toHaveBeenCalledOnce())
    controller.abort()

    await vi.waitFor(() => expect(worker.terminate).toHaveBeenCalledOnce())
    await rejected
    expect(worker.free).not.toHaveBeenCalled()
  })

  it('settles an in-flight read when the source is closed and terminates only once', async () => {
    worker.decode.mockReturnValue(new Promise(() => undefined))
    const { signal } = new AbortController()
    const source = await openGaplessPcmSource('/audio', 0, 1.05, signal)
    const reading = source.read(signal)
    const rejected = expect(reading).rejects.toMatchObject({ name: 'AbortError' })

    await vi.waitFor(() => expect(worker.decode).toHaveBeenCalledOnce())
    source.close()
    source.close()

    await vi.waitFor(() => expect(worker.terminate).toHaveBeenCalledOnce())
    await rejected
  })
})
