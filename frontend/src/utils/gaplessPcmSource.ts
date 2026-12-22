const HEADER_BYTES = 64 * 1024
const ENCODED_CHUNK_BYTES = 64 * 1024
const DECODED_CHUNK_MS = 850

export interface PcmChunk {
  rate: number
  channels: Float32Array[]
}

export interface GaplessPcmSource {
  startFrame: number
  durationHint: number
  finalFrame?: number
  read(signal: AbortSignal): Promise<PcmChunk | null>
  close(): void
}

interface AudioRange {
  bytes: ArrayBuffer
  total: number
  mimeType: string
}

interface WaveFormat {
  rate: number
  channels: number
  sampleBytes: number
  dataOffset: number
  frames: number
}

interface EncodedFrame {
  data: Uint8Array
  duration: number
}

export async function openGaplessPcmSource(
  url: string,
  position: number,
  durationHint: number,
  signal: AbortSignal,
): Promise<GaplessPcmSource> {
  const header = await fetchRange(url, 0, HEADER_BYTES, signal)
  const view = new DataView(header.bytes)
  if (view.byteLength < 4) throw new Error('Empty audio header')
  const magic = view.getUint32(0)
  if (magic === 0x52494646) return openWave(url, view, position)

  const codec = magic === 0x664c6143 ? 'audio/flac'
    : ['audio/mpeg', 'audio/mp3', 'audio/x-mpeg'].includes(header.mimeType) ? 'audio/mpeg' : null
  // Cold compressed seeks still use native streaming instead of decoding from the beginning.
  if (!codec || position > 0) throw new Error('Unsupported gapless audio source or seek')
  return openCompressed(url, codec, header, durationHint, signal)
}

async function openCompressed(
  url: string,
  codec: 'audio/flac' | 'audio/mpeg',
  header: AudioRange,
  durationHint: number,
  signal: AbortSignal,
): Promise<GaplessPcmSource> {
  const [{ default: Parser }, createDecoder] = await Promise.all([
    import('codec-parser'),
    codec === 'audio/flac'
      ? import('@wasm-audio-decoders/flac').then(module => () => new module.FLACDecoderWebWorker())
      : import('mpg123-decoder').then(module => () => new module.MPEGDecoderWebWorker({ enableGapless: true })),
  ])
  signal.throwIfAborted()
  const parser = new Parser(codec, {
    enableFrameCRC32: false,
  })
  const decoder = createDecoder()
  // Both workers expose terminate(), but their package declarations omit it.
  if (!('terminate' in decoder) || typeof decoder.terminate !== 'function') {
    void decoder.free().catch(() => undefined)
    throw new Error('Audio decoder worker does not support termination')
  }
  const terminate = decoder.terminate.bind(decoder)
  const lifetime = new AbortController()
  let chunkFrames: Iterator<EncodedFrame> = parser.parseChunk(new Uint8Array(header.bytes))
  let byteOffset = header.bytes.byteLength
  let flushing = false
  let inputExhausted = false
  let decodedFrames = 0
  let finalFrame: number | undefined

  function close() {
    if (lifetime.signal.aborted) return
    lifetime.abort()
    terminate()
  }

  async function nextFrame(readSignal: AbortSignal): Promise<EncodedFrame | null> {
    while (!inputExhausted) {
      readSignal.throwIfAborted()
      const frame = chunkFrames.next()
      if (!frame.done) return frame.value
      if (flushing) {
        inputExhausted = true
        return null
      }

      if (byteOffset >= header.total) {
        flushing = true
        chunkFrames = parser.flush()
      } else {
        const range = await fetchRange(url, byteOffset, Math.min(ENCODED_CHUNK_BYTES, header.total - byteOffset), readSignal)
        if (range.total !== header.total) throw new Error('Audio file changed during playback')
        byteOffset += range.bytes.byteLength
        chunkFrames = parser.parseChunk(new Uint8Array(range.bytes))
      }
    }
    return null
  }

  try {
    await waitForDecoder(decoder.ready, signal)
    signal.throwIfAborted()
  } catch (error) {
    close()
    throw error
  }

  return {
    startFrame: 0,
    durationHint,
    get finalFrame() { return finalFrame },
    close,
    async read(readSignal) {
      if (lifetime.signal.aborted || finalFrame !== undefined) return null
      const signal = AbortSignal.any([readSignal, lifetime.signal])
      try {
        while (true) {
          // Bound by frame duration, not compressed byte count: silence can compress very well.
          const batch: Uint8Array[] = []
          let duration = 0
          while (duration < DECODED_CHUNK_MS && batch.length < 256) {
            const frame = await nextFrame(signal)
            if (!frame) break
            batch.push(frame.data)
            duration += frame.duration
          }
          signal.throwIfAborted()
          if (!batch.length) {
            finalFrame = decodedFrames
            return null
          }

          const decoded = await waitForDecoder(decoder.decodeFrames(batch), signal)
          signal.throwIfAborted()
          if (decoded.errors.length) throw new Error('Audio decoder could not read a frame')
          if (decoded.samplesDecoded && (decoded.sampleRate < 8000 || decoded.sampleRate > 192_000
            || !decoded.channelData.length || decoded.channelData.length > 2)) throw new Error('Unsupported decoded audio format')

          decodedFrames += decoded.samplesDecoded
          // Input EOF alone isn't the boundary: the worker may still be decoding the tail.
          if (inputExhausted) finalFrame = decodedFrames
          if (decoded.samplesDecoded) return { rate: decoded.sampleRate, channels: decoded.channelData }
          if (inputExhausted) return null
        }
      } catch (error) {
        close()
        throw error
      }
    },
  }
}

function waitForDecoder<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    void operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

function openWave(url: string, header: DataView, position: number): GaplessPcmSource {
  const format = parseWaveHeader(header)
  const startFrame = Math.min(format.frames - 1, Math.max(0, Math.round(position * format.rate)))
  const stride = format.channels * format.sampleBytes
  let cursor = startFrame
  return {
    startFrame,
    durationHint: format.frames / format.rate,
    finalFrame: format.frames,
    close() {},
    async read(signal) {
      const frames = Math.min(format.frames - cursor, format.rate)
      if (!frames) return null

      const length = frames * stride
      const { bytes } = await fetchRange(url, format.dataOffset + cursor * stride, length, signal)
      if (bytes.byteLength !== length) throw new Error('Incomplete WAV range')
      const view = new DataView(bytes)
      const channels = Array.from({ length: format.channels }, (_, channel) => {
        const output = new Float32Array(frames)
        for (let index = 0; index < frames; index++) {
          const offset = index * stride + channel * format.sampleBytes
          output[index] = format.sampleBytes === 2
            ? view.getInt16(offset, true) / 32768
            : ((view.getInt16(offset + 1, true) << 8) | view.getUint8(offset)) / 8388608
        }
        return output
      })
      cursor += frames
      return { rate: format.rate, channels }
    },
  }
}

function parseWaveHeader(view: DataView): WaveFormat {
  const wave = 0x57415645
  const fmt = 0x666d7420
  const data = 0x64617461
  if (view.byteLength < 44 || view.getUint32(8) !== wave) throw new Error('Unsupported WAV stream')

  let format: Pick<WaveFormat, 'channels' | 'rate' | 'sampleBytes'> | undefined
  for (let offset = 12; offset + 8 <= view.byteLength;) {
    const tag = view.getUint32(offset)
    const size = view.getUint32(offset + 4, true)
    const start = offset + 8
    if (tag === fmt && size >= 16 && start + 16 <= view.byteLength) {
      const encoding = view.getUint16(start, true)
      const channels = view.getUint16(start + 2, true)
      const rate = view.getUint32(start + 4, true)
      const alignment = view.getUint16(start + 12, true)
      const sampleBytes = view.getUint16(start + 14, true) / 8
      if (encoding !== 1 || ![1, 2].includes(channels) || ![2, 3].includes(sampleBytes)
        || rate < 8000 || rate > 192_000 || alignment !== channels * sampleBytes) break
      format = { channels, rate, sampleBytes }
    } else if (tag === data && format) {
      const frames = Math.floor(size / (format.channels * format.sampleBytes))
      if (frames > 0) return { ...format, dataOffset: start, frames }
      break
    }
    offset = start + size + size % 2
  }
  throw new Error('Unsupported WAV encoding')
}

async function fetchRange(url: string, start: number, length: number, signal: AbortSignal): Promise<AudioRange> {
  const response = await fetch(url, { signal, headers: { Range: `bytes=${start}-${start + length - 1}` } })
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') ?? '')
  const end = Number(range?.[2])
  const total = Number(range?.[3])
  if (response.status !== 206 || Number(range?.[1]) !== start || end < start || end >= start + length
    || !Number.isSafeInteger(total) || total <= end) {
    void response.body?.cancel().catch(() => undefined)
    throw new Error('Audio stream does not support byte ranges')
  }
  const bytes = await response.arrayBuffer()
  if (bytes.byteLength !== end - start + 1) throw new Error('Unexpected audio range size')
  return { bytes, total, mimeType: response.headers.get('Content-Type')?.split(';')[0]?.trim() ?? '' }
}
