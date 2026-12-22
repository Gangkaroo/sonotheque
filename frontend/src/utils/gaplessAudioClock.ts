import { openGaplessPcmSource, type GaplessPcmSource, type PcmChunk } from './gaplessPcmSource'

const BUFFER_AHEAD_SECONDS = 1.5
const NEXT_TRACK_LOOKAHEAD_SECONDS = 4

interface ClockTrack {
  source: GaplessPcmSource
  rate: number
  startAt: number
  startFrame: number
  bufferedThrough: number
  requesting: boolean
  transfer: AbortController
  sources: Set<AudioBufferSourceNode>
}

interface PreparedTrack {
  url: string
  source: GaplessPcmSource
  lead: PcmChunk
}

interface HeldStart {
  url: string
  controller: AbortController
  result: Promise<PreparedTrack>
  ready: boolean
}

interface ClockEvents {
  progress(position: number): void
  boundary(nextUrl?: string): void
  underrun(position: number): void
}

export class GaplessAudioClock {
  private context: AudioContext | null = null
  private volumeNode: GainNode | null = null
  private active: ClockTrack | null = null
  private upcoming: ClockTrack | null = null
  private prepared: PreparedTrack | null = null
  private upcomingRequest: AbortController | null = null
  private heldStart: HeldStart | null = null
  private nextUrl: string | undefined
  private nextDuration = 0
  private timer: number | undefined
  private lastProgress = 0
  private paused = false
  analyser: AnalyserNode | null = null

  constructor(private readonly events: ClockEvents) {}

  get duration() {
    const track = this.active
    if (!track) return 0
    return track.source.finalFrame === undefined ? track.source.durationHint : track.source.finalFrame / track.rate
  }

  get position() {
    if (!this.active || !this.context) return 0
    const { startAt, startFrame, rate, bufferedThrough } = this.active
    return Math.min(bufferedThrough / rate, startFrame / rate + Math.max(0, this.context.currentTime - startAt))
  }

  async start(url: string, position: number, durationHint: number, volume: number, signal: AbortSignal) {
    const held = position === 0 && this.heldStart?.url === url ? this.heldStart : null
    if (held) this.heldStart = null
    const abortHeld = () => {
      held?.controller.abort()
      void held?.result.then(track => track.source.close()).catch(() => undefined)
    }
    signal.addEventListener('abort', abortHeld, { once: true })
    let prepared: PreparedTrack | undefined
    try {
      signal.throwIfAborted()
      prepared = await (held?.result ?? this.prepareLead(url, position, durationHint, signal))
      signal.throwIfAborted()
      const { source, lead } = prepared
      const context = this.contextFor(lead.rate)
      await context.resume()
      signal.throwIfAborted()

      this.setVolume(volume)
      this.paused = false
      const startAt = Math.ceil((context.currentTime + 0.04) * lead.rate) / lead.rate
      const track = this.createTrack(source, lead.rate, startAt)
      this.schedule(track, lead)
      this.active = track
      this.lastProgress = 0
      this.timer = window.setInterval(() => this.tick(), 40)
    } catch (error) {
      if (signal.aborted) abortHeld()
      prepared?.source.close()
      throw error
    } finally {
      signal.removeEventListener('abort', abortHeld)
    }
  }

  primeStart(url: string, durationHint: number) {
    if (this.heldStart?.url === url) return
    this.retainPrimedStart(url)
    const controller = new AbortController()
    const result = this.prepareLead(url, 0, durationHint, controller.signal)
    const held = { url, controller, result, ready: false }
    this.heldStart = held
    void result.then(() => { held.ready = true }).catch(() => undefined)
  }

  isPrimed(url: string) {
    return this.heldStart?.url === url && this.heldStart.ready
  }

  retainPrimedStart(url?: string) {
    const held = this.heldStart
    if (!held || held.url === url) return
    this.heldStart = null
    held.controller.abort()
    void held.result.then(prepared => prepared.source.close()).catch(() => undefined)
  }

  setUpcoming(url: string | undefined, durationHint = 0) {
    this.nextDuration = durationHint
    if (url === this.nextUrl) return
    this.nextUrl = url
    this.discardUpcoming()
  }

  private discardUpcoming(keepSource = false) {
    this.upcomingRequest?.abort()
    this.upcomingRequest = null
    this.releaseTrack(this.upcoming, keepSource)
    if (!keepSource && !this.upcoming) this.prepared?.source.close()
    this.upcoming = null
    this.prepared = null
  }

  jumpToUpcoming(url: string) {
    const context = this.context
    const prepared = this.prepared
    if (!context || context.state !== 'running' || this.paused || prepared?.url !== url) return false

    this.releaseTrack(this.active)
    this.nextUrl = undefined
    this.discardUpcoming(true)
    const startAt = Math.ceil((context.currentTime + 0.02) * context.sampleRate) / context.sampleRate
    this.active = this.createTrack(prepared.source, prepared.lead.rate, startAt)
    this.schedule(this.active, prepared.lead)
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
    this.nextUrl = undefined
    this.discardUpcoming()
    this.releaseTrack(this.active)
    this.active = null
  }

  close() {
    this.stop()
    this.retainPrimedStart()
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

  private createTrack(source: GaplessPcmSource, rate: number, startAt: number): ClockTrack {
    return {
      source, rate, startAt, startFrame: source.startFrame, bufferedThrough: source.startFrame, requesting: false,
      transfer: new AbortController(), sources: new Set(),
    }
  }

  private timeAt(track: ClockTrack, frame: number) {
    return track.startAt + (frame - track.startFrame) / track.rate
  }

  private schedule(track: ClockTrack, chunk: PcmChunk) {
    if (chunk.rate !== track.rate) throw new Error('Audio sample rate changed')
    const frames = chunk.channels[0]!.length
    const buffer = this.context!.createBuffer(chunk.channels.length, frames, chunk.rate)
    chunk.channels.forEach((channel, index) => buffer.getChannelData(index).set(channel))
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
    const finalFrame = track.source.finalFrame
    const boundary = finalFrame === undefined ? Infinity : this.timeAt(track, finalFrame)
    const bufferedUntil = this.timeAt(track, track.bufferedThrough)
    if (now >= bufferedUntil && (finalFrame === undefined || track.bufferedThrough < finalFrame)) {
      this.fail(track.bufferedThrough / track.rate)
    } else if (now >= boundary) {
      this.events.progress(this.duration)
      const upcoming = this.upcoming
      const nextUrl = this.prepared?.url
      this.active = upcoming
      this.upcoming = null
      this.nextUrl = undefined
      this.discardUpcoming(!!upcoming)
      this.releaseTrack(track)
      if (!upcoming) this.stop()
      this.events.boundary(upcoming ? nextUrl : undefined)
    } else {
      if (now - this.lastProgress >= 0.15) {
        this.lastProgress = now
        this.events.progress(this.position)
      }
      if (bufferedUntil - now < BUFFER_AHEAD_SECONDS) this.fill(track, context)
      if (!track.source.durationHint || this.duration - this.position < NEXT_TRACK_LOOKAHEAD_SECONDS) {
        this.prepareNext(track, context)
      }
      this.armUpcoming(track, context)
    }
  }

  private fill(track: ClockTrack, context: AudioContext) {
    if (track.requesting || track.bufferedThrough >= (track.source.finalFrame ?? Infinity)) return

    track.requesting = true
    const { signal } = track.transfer
    void track.source.read(signal).then(chunk => {
      if (signal.aborted || !chunk) return
      const when = this.timeAt(track, track.bufferedThrough)
      if (context.currentTime < when) this.schedule(track, chunk)
      else if (track === this.active) this.fail(track.bufferedThrough / track.rate)
    }).catch(() => {
      if (!signal.aborted && track === this.active) this.fail(this.position)
    }).finally(() => { track.requesting = false })
  }

  private prepareNext(track: ClockTrack, context: AudioContext) {
    const url = this.nextUrl
    if (!url || this.upcomingRequest || this.prepared) return

    const request = new AbortController()
    this.upcomingRequest = request
    const { signal } = request
    void (async () => {
      const prepared = await this.prepareLead(url, 0, this.nextDuration, signal)
      if (signal.aborted || this.active !== track || prepared.lead.rate !== context.sampleRate) {
        prepared.source.close()
        return
      }
      this.prepared = prepared
      this.armUpcoming(track, context)
    })().catch(() => undefined)
  }

  private async prepareLead(url: string, position: number, durationHint: number, signal: AbortSignal) {
    const source = await openGaplessPcmSource(url, position, durationHint, signal)
    const abort = () => source.close()
    signal.addEventListener('abort', abort, { once: true })
    try {
      signal.throwIfAborted()
      const lead = await source.read(signal)
      signal.throwIfAborted()
      if (!lead) throw new Error('Empty audio stream')
      return { url, source, lead }
    } catch (error) {
      source.close()
      throw error
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  private armUpcoming(track: ClockTrack, context: AudioContext) {
    const finalFrame = track.source.finalFrame
    const prepared = this.prepared
    if (this.upcoming || !prepared || finalFrame === undefined) return

    const boundary = this.timeAt(track, finalFrame)
    if (context.currentTime + 0.02 >= boundary) return
    this.upcoming = this.createTrack(prepared.source, prepared.lead.rate, boundary)
    this.schedule(this.upcoming, prepared.lead)
  }

  private fail(position: number) {
    this.stop()
    this.events.underrun(position)
  }

  private releaseTrack(track: ClockTrack | null, keepSource = false) {
    if (!track) return
    track.transfer.abort()
    if (!keepSource) track.source.close()
    for (const source of track.sources) {
      source.onended = null
      source.stop()
      source.disconnect()
    }
    track.sources.clear()
  }
}
