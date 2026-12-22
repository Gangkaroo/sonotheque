const HEADER_BYTES = 64 * 1024
const CHUNK_SECONDS = 1
const BUFFER_AHEAD_SECONDS = 1.5
const NEXT_TRACK_LOOKAHEAD_SECONDS = 3

interface WaveFormat {
  rate: number
  channels: number
  sampleBytes: number
  dataOffset: number
  frames: number
}

interface ClockTrack {
  url: string
  format: WaveFormat
  startAt: number
  startFrame: number
  bufferedThrough: number
  requesting: boolean
  transfer: AbortController
  sources: Set<AudioBufferSourceNode>
}

interface ClockEvents {
  progress(position: number): void
  boundary(nextUrl?: string): void
  underrun(position: number): void
}

export class WaveAudioClock {
  private context: AudioContext | null = null
  private volumeNode: GainNode | null = null
  private active: ClockTrack | null = null
  private upcoming: ClockTrack | null = null
  private upcomingLead: AudioBuffer | null = null
  private upcomingRequest: AbortController | null = null
  private nextUrl: string | undefined
  private timer: number | undefined
  private lastProgress = 0
  private paused = false
  analyser: AnalyserNode | null = null

  constructor(private readonly events: ClockEvents) {}

  get duration() {
    return this.active ? this.active.format.frames / this.active.format.rate : 0
  }

  get position() {
    if (!this.active || !this.context) return 0
    const { startAt, startFrame, format } = this.active
    return Math.min(this.duration, startFrame / format.rate + Math.max(0, this.context.currentTime - startAt))
  }

  async start(url: string, position: number, volume: number, signal: AbortSignal) {
    const format = parseWaveHeader(await fetchRange(url, 0, HEADER_BYTES, signal))
    signal.throwIfAborted()
    const context = this.contextFor(format.rate)
    // Load only the first chunk, not the whole track. Resume under the same startup deadline.
    const frame = Math.min(format.frames - 1, Math.max(0, Math.round(position * format.rate)))
    const [buffer] = await Promise.all([
      readWaveChunk(context, url, format, frame, signal),
      context.resume(),
    ])
    signal.throwIfAborted()

    this.setVolume(volume)
    this.paused = false
    const startAt = Math.ceil((context.currentTime + 0.04) * format.rate) / format.rate
    this.active = this.createTrack(url, format, startAt, frame)
    this.schedule(this.active, buffer)
    this.lastProgress = 0
    this.timer = window.setInterval(() => this.tick(), 40)
  }

  setUpcoming(url: string | undefined) {
    if (url === this.nextUrl) return
    this.nextUrl = url
    this.upcomingRequest?.abort()
    this.upcomingRequest = null
    this.releaseTrack(this.upcoming)
    this.upcoming = null
    this.upcomingLead = null
  }

  jumpToUpcoming(url: string) {
    const context = this.context
    const upcoming = this.upcoming
    const lead = this.upcomingLead
    if (!context || context.state !== 'running' || this.paused || upcoming?.url !== url || !lead) return false

    this.releaseTrack(this.active)
    this.setUpcoming(undefined)
    const startAt = Math.ceil((context.currentTime + 0.02) * context.sampleRate) / context.sampleRate
    this.active = this.createTrack(url, upcoming.format, startAt, 0)
    this.schedule(this.active, lead)
    return true
  }

  setVolume(volume: number) {
    if (this.volumeNode) this.volumeNode.gain.value = volume
  }

  pause() {
    this.paused = true
    void this.context?.suspend().catch(() => undefined)
  }

  async resume() {
    await this.context?.resume()
    this.paused = false
  }

  stop() {
    if (this.timer !== undefined) window.clearInterval(this.timer)
    this.timer = undefined
    this.setUpcoming(undefined)
    this.upcomingRequest?.abort()
    this.upcomingRequest = null
    this.releaseTrack(this.active)
    this.active = null
  }

  close() {
    this.stop()
    void this.context?.close().catch(() => undefined)
    this.context = null
  }

  private contextFor(rate: number) {
    if (this.context?.sampleRate === rate) return this.context
    if (this.context) void this.context.close().catch(() => undefined)
    this.context = null
    const context = new AudioContext({ sampleRate: rate })
    if (context.sampleRate !== rate) {
      void context.close().catch(() => undefined)
      throw new Error('Unsupported audio sample rate')
    }
    this.context = context
    this.volumeNode = context.createGain()
    this.analyser = context.createAnalyser()
    this.analyser.fftSize = 1024
    this.analyser.smoothingTimeConstant = 0.82
    this.volumeNode.connect(this.analyser).connect(context.destination)
    return context
  }

  private createTrack(url: string, format: WaveFormat, startAt: number, frame: number): ClockTrack {
    return {
      url, format, startAt, startFrame: frame, bufferedThrough: frame, requesting: false,
      transfer: new AbortController(), sources: new Set(),
    }
  }

  private timeAt(track: ClockTrack, frame: number) {
    return track.startAt + (frame - track.startFrame) / track.format.rate
  }

  private schedule(track: ClockTrack, buffer: AudioBuffer) {
    const source = this.context!.createBufferSource()
    source.buffer = buffer
    source.connect(this.volumeNode!)
    source.onended = () => {
      track.sources.delete(source)
      source.disconnect()
    }
    track.sources.add(source)
    source.start(this.timeAt(track, track.bufferedThrough))
    track.bufferedThrough += buffer.length
  }

  private tick() {
    const context = this.context
    const track = this.active
    if (!track || !context || this.paused) return

    const now = context.currentTime
    const boundary = this.timeAt(track, track.format.frames)
    const bufferedUntil = this.timeAt(track, track.bufferedThrough)
    if (now >= bufferedUntil && track.bufferedThrough < track.format.frames) {
      this.fail(track.bufferedThrough / track.format.rate)
    } else if (now >= boundary) {
      this.events.progress(this.duration)
      const upcoming = this.upcoming
      this.active = upcoming
      this.upcoming = null
      this.upcomingLead = null
      this.nextUrl = undefined
      this.upcomingRequest?.abort()
      this.upcomingRequest = null
      this.releaseTrack(track)
      if (!upcoming) this.stop()
      this.events.boundary(upcoming?.url)
    } else {
      if (now - this.lastProgress >= 0.15) {
        this.lastProgress = now
        this.events.progress(this.position)
      }
      if (bufferedUntil - now < BUFFER_AHEAD_SECONDS) this.fill(track, context)
      if (boundary - now < NEXT_TRACK_LOOKAHEAD_SECONDS) this.prepareNext(track, context, boundary)
    }
  }

  private fill(track: ClockTrack, context: AudioContext) {
    if (track.requesting || track.bufferedThrough >= track.format.frames) return

    track.requesting = true
    const { signal } = track.transfer
    void readWaveChunk(context, track.url, track.format, track.bufferedThrough, signal).then(buffer => {
      if (signal.aborted) return
      const when = this.timeAt(track, track.bufferedThrough)
      if (context.currentTime < when) this.schedule(track, buffer)
      else if (track === this.active) this.fail(track.bufferedThrough / track.format.rate)
    }).catch(() => {
      if (!signal.aborted && track === this.active) this.fail(this.position)
    }).finally(() => { track.requesting = false })
  }

  private prepareNext(track: ClockTrack, context: AudioContext, boundary: number) {
    const url = this.nextUrl
    if (!url || this.upcomingRequest || this.upcoming) return

    const request = new AbortController()
    this.upcomingRequest = request
    const { signal } = request
    void (async () => {
      const format = parseWaveHeader(await fetchRange(url, 0, HEADER_BYTES, signal))
      if (format.rate !== context.sampleRate) return
      const buffer = await readWaveChunk(context, url, format, 0, signal)
      if (signal.aborted || this.active !== track || context.currentTime + 0.02 >= boundary) return
      this.upcoming = this.createTrack(url, format, boundary, 0)
      this.upcomingLead = buffer
      this.schedule(this.upcoming, buffer)
    })().catch(() => undefined)
  }

  private fail(position: number) {
    this.stop()
    this.events.underrun(position)
  }

  private releaseTrack(track: ClockTrack | null) {
    if (!track) return
    track.transfer.abort()
    for (const source of track.sources) {
      source.onended = null
      source.stop()
      source.disconnect()
    }
    track.sources.clear()
  }
}

function parseWaveHeader(bytes: ArrayBuffer): WaveFormat {
  const view = new DataView(bytes)
  const riff = 0x52494646
  const wave = 0x57415645
  const fmt = 0x666d7420
  const data = 0x64617461
  if (bytes.byteLength < 44 || view.getUint32(0) !== riff || view.getUint32(8) !== wave) {
    throw new Error('Unsupported WAV stream')
  }

  let format: Pick<WaveFormat, 'channels' | 'rate' | 'sampleBytes'> | undefined
  for (let offset = 12; offset + 8 <= bytes.byteLength;) {
    const tag = view.getUint32(offset)
    const size = view.getUint32(offset + 4, true)
    const start = offset + 8
    if (tag === fmt && size >= 16 && start + 16 <= bytes.byteLength) {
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

async function fetchRange(url: string, start: number, length: number, signal: AbortSignal) {
  const response = await fetch(url, { signal, headers: { Range: `bytes=${start}-${start + length - 1}` } })
  const range = /^bytes (\d+)-(\d+)\/\d+$/.exec(response.headers.get('Content-Range') ?? '')
  if (response.status !== 206 || Number(range?.[1]) !== start || Number(range?.[2]) >= start + length) {
    void response.body?.cancel().catch(() => undefined)
    throw new Error('Audio stream does not support byte ranges')
  }
  const bytes = await response.arrayBuffer()
  if (bytes.byteLength > length) throw new Error('Unexpected audio range size')
  return bytes
}

async function readWaveChunk(
  context: AudioContext,
  url: string,
  format: WaveFormat,
  frame: number,
  signal: AbortSignal,
) {
  const frames = Math.min(format.frames - frame, format.rate * CHUNK_SECONDS)
  const stride = format.channels * format.sampleBytes
  const length = frames * stride
  const bytes = await fetchRange(url, format.dataOffset + frame * stride, length, signal)
  if (bytes.byteLength !== length) throw new Error('Incomplete audio range')

  const view = new DataView(bytes)
  const buffer = context.createBuffer(format.channels, frames, format.rate)
  for (let channel = 0; channel < format.channels; channel++) {
    const output = buffer.getChannelData(channel)
    for (let index = 0; index < frames; index++) {
      const offset = index * stride + channel * format.sampleBytes
      output[index] = format.sampleBytes === 2
        ? view.getInt16(offset, true) / 32768
        : ((view.getInt16(offset + 1, true) << 8) | view.getUint8(offset)) / 8388608
    }
  }
  return buffer
}
