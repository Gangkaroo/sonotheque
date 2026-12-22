/// <reference lib="dom" />

import { expect, test, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'

const sampleRate = 48_000
const trackSamples = Math.round(2.013 * sampleRate)
const queue = [1, 2, 3].map(id => ({
  id,
  title: `Tone ${id}`,
  album: { id: 1, title: 'Continuous tone' },
  artists: [],
  streamUrl: `/api/tracks/${id}/stream`,
  playStatistics: { playCount: 0 },
}))

interface AudioMeasurement {
  audibleMs: number
  longestQuietMs: number
  maximumBoundarySampleError?: number
}

interface AudioMeasurementWindow extends Window {
  readTransitionSamples?: () => Promise<AudioMeasurement>
  readClockSamples?: () => AudioMeasurement
  decodedLead?: boolean
}

interface EncodedFixture { mimeType: string; tracks: Buffer[] }

async function openPlayer(
  page: Page, currentIndex = 0, playbackQueue = queue, gaplessPlayback = false,
  frames = trackSamples, encoded?: EncodedFixture,
) {
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname
    const match = /\/tracks\/(\d+)\/stream$/.exec(path)
    if (match) {
      const index = Number(match[1]) - 1
      const body = encoded?.tracks[index] ?? toneWav(index * frames, frames)
      const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '')
      const start = range ? Number(range[1]) : 0
      const end = range?.[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1
      await route.fulfill({
        status: range ? 206 : 200,
        contentType: encoded?.mimeType ?? 'audio/wav',
        headers: {
          'accept-ranges': 'bytes',
          ...(range ? { 'content-range': `bytes ${start}-${end}/${body.length}` } : {}),
        },
        body: body.subarray(start, end + 1),
      })
      return
    }
    const mockData: Record<string, unknown> = {
      '/api/settings/first-run': { completed: true, step: 5, hasLibraryRoots: true },
      '/api/favorites': { tracks: [], albums: [] },
      '/api/library_roots': { member: [] },
      '/api/catalog/metrics': { artists: 0, albums: 0, tracks: 0, genres: 0 },
    }
    await route.fulfill({ json: mockData[path] ?? {} })
  })
  await page.addInitScript(({ queue, currentIndex, gaplessPlayback }) => {
    localStorage.setItem('sonotheque.player', JSON.stringify({
      queue,
      currentIndex,
      playbackContext: 'album',
      gaplessPlayback,
      isPlaying: false,
      visualizerEnabled: false,
    }))
  }, { queue: playbackQueue.map(track => ({ ...track, durationMs: frames * 1000 / sampleRate })), currentIndex, gaplessPlayback })
  await page.goto('/')
  return page.locator('.player-footer')
}

test('prebuffers the second half of a continuous tone and measures the handoff', async ({ page }, testInfo) => {
  const player = await openPlayer(page)
  await page.evaluate(installTransitionMeasurement, { sampleRate })

  await player.getByRole('button', { name: 'Play', exact: true }).click()
  const standby = page.locator('audio[src$="/2/stream"]:not([data-play-key])')
  await expect.poll(() => standby.evaluate(audio => (audio as HTMLAudioElement).readyState)).toBeGreaterThanOrEqual(3)
  const prepared = await standby.elementHandle()

  const next = page.locator('audio[data-play-key][src$="/2/stream"]')
  await expect.poll(() => next.evaluate(audio => (audio as HTMLAudioElement).currentTime)).toBeGreaterThan(0.5)
  expect(await next.evaluate((audio, previouslyBuffered) => audio === previouslyBuffered, prepared)).toBe(true)
  const measurement = await page.evaluate(() => (window as AudioMeasurementWindow).readTransitionSamples!())
  expect(measurement.audibleMs).toBeGreaterThan(2200)
  expect(measurement.longestQuietMs).toBeLessThan(500)
  await testInfo.attach('transition measurement', { body: JSON.stringify(measurement), contentType: 'application/json' })
  console.log(`${testInfo.project.name} buffered media: ${measurement.longestQuietMs.toFixed(3)} ms maximum quiet interval`)
})

test('joins the same continuous tone on a shared audio clock with no inserted samples', async ({ page }, testInfo) => {
  await openPlayer(page)
  await page.evaluate(installTransitionMeasurement, {
    sampleRate,
    clockSources: queue.slice(0, 2).map(track => track.streamUrl),
  })
  const start = page.getByRole('button', { name: 'Play on shared audio clock', exact: true })
  await start.click()
  await expect(start).toHaveAttribute('data-measurement', 'finished', { timeout: 12_000 })
  const measurement = await page.evaluate(() => (window as AudioMeasurementWindow).readTransitionSamples!())

  expect(measurement.audibleMs).toBeGreaterThan(3650)
  // The unbroken 440 Hz tone itself crosses below the quiet threshold for up to two samples.
  expect(measurement.longestQuietMs).toBeLessThanOrEqual(3_000 / sampleRate)
  expect(measurement.maximumBoundarySampleError).toBeLessThan(1 / 32_768)
  await testInfo.attach('shared clock measurement', { body: JSON.stringify(measurement), contentType: 'application/json' })
  console.log(`${testInfo.project.name} shared clock: ${measurement.longestQuietMs.toFixed(3)} ms maximum quiet interval; boundary sample error ${measurement.maximumBoundarySampleError}`)
})

test('joins WAV tracks in the actual player using bounded ranges', async ({ page }, testInfo) => {
  const requestedRanges: Array<{ url: string; range: string | undefined }> = []
  page.on('request', request => {
    if (request.url().endsWith('/stream')) requestedRanges.push({ url: request.url(), range: request.headers().range })
  })
  const player = await openPlayer(page, 0, queue, true)
  await page.evaluate(capturePlayerClock)

  await player.getByRole('button', { name: 'Play', exact: true }).click()
  await expect(player.getByRole('link', { name: 'Tone 2', exact: true })).toBeVisible()
  const measure = () => page.evaluate(() => (window as AudioMeasurementWindow).readClockSamples?.())
  await expect.poll(async () => (await measure())?.audibleMs ?? 0).toBeGreaterThan(2250)
  const result = await measure()
  expect(result?.longestQuietMs).toBeLessThanOrEqual(3_000 / sampleRate)
  await expect(page.locator('audio[data-play-key]')).toHaveCount(0)
  // The initial paused native element may request metadata; all clock range reads are bounded.
  const clockRanges = requestedRanges.filter(({ range }) => /^bytes=\d+-\d+$/.test(range ?? ''))
  expect(clockRanges.filter(({ url }) => url.endsWith('/1/stream')).length).toBeGreaterThanOrEqual(4)
  expect(clockRanges.filter(({ url }) => url.endsWith('/2/stream')).length).toBeGreaterThanOrEqual(2)
  for (const { range } of clockRanges) {
    const [start, end] = range!.slice(6).split('-').map(Number)
    expect(end! - start! + 1).toBeLessThanOrEqual(sampleRate * 2)
  }
  await testInfo.attach('player clock measurement', { body: JSON.stringify(result), contentType: 'application/json' })
  console.log(`${testInfo.project.name} player clock: ${result?.longestQuietMs.toFixed(3)} ms maximum quiet interval`)
})

for (const codec of ['flac', 'mp3'] as const) {
  test(`joins ${codec.toUpperCase()} tracks with incremental decoding`, async ({ page }, testInfo) => {
    const frames = Math.round(4.013 * sampleRate)
    const fixture = encodeFixture(codec, frames)
    expect(fixture.tracks[0]!.length).toBeGreaterThan(65536)
    const firstRanges: string[] = []
    page.on('request', request => {
      const range = request.headers().range
      if (request.url().endsWith('/1/stream') && range) firstRanges.push(range)
    })
    await page.addInitScript(() => {
      const BrowserWorker = window.Worker
      window.Worker = class extends BrowserWorker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options)
          this.addEventListener('message', event => {
            if (event.data?.samplesDecoded > 0) (window as AudioMeasurementWindow).decodedLead = true
          })
        }
      }
    })
    const player = await openPlayer(page, 0, queue, true, frames, fixture)
    await page.evaluate(capturePlayerClock)
    await page.waitForFunction(() => (window as AudioMeasurementWindow).decodedLead)

    await player.getByRole('button', { name: 'Play', exact: true }).click()
    await expect(player.getByRole('link', { name: 'Tone 2', exact: true })).toBeVisible({ timeout: 10_000 })
    const measure = () => page.evaluate(() => (window as AudioMeasurementWindow).readClockSamples?.())
    await expect.poll(async () => (await measure())?.audibleMs ?? 0).toBeGreaterThan(4200)
    const result = await measure()
    expect(result?.longestQuietMs).toBeLessThanOrEqual(codec === 'flac' ? 3_000 / sampleRate : 1)
    await expect(page.locator('audio[data-play-key]')).toHaveCount(0)
    expect(firstRanges).toContain('bytes=0-65535')
    expect(firstRanges.some(range => /^bytes=65536-\d+$/.test(range))).toBe(true)
    await testInfo.attach(`${codec} clock measurement`, { body: JSON.stringify(result), contentType: 'application/json' })
    console.log(`${testInfo.project.name} ${codec.toUpperCase()} player clock: ${result?.longestQuietMs.toFixed(3)} ms maximum quiet interval`)
  })
}

test('a slow compressed-audio probe does not hold a manual switch or prevent the next track from using the clock', async ({ page }) => {
  const frames = Math.round(3.013 * sampleRate)
  const player = await openPlayer(page, 1, queue, true, frames, encodeFixture('mp3', frames))
  const probeStarted = Promise.withResolvers<void>()
  const releaseProbe = Promise.withResolvers<void>()
  await page.route('**/api/tracks/1/stream', async route => {
    if (route.request().headers().range !== 'bytes=0-65535') {
      await route.fallback()
      return
    }
    probeStarted.resolve()
    await releaseProbe.promise
    await route.abort().catch(() => undefined)
  })

  try {
    await player.getByRole('button', { name: 'Previous track' }).click()
    await probeStarted.promise
    const audio = page.locator('audio[data-play-key][src$="/1/stream"]')
    await expect.poll(() => audio.evaluate(element => (element as HTMLAudioElement).currentTime)).toBeGreaterThan(0)
    await expect(player.getByRole('link', { name: 'Tone 2', exact: true })).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('audio[data-play-key]')).toHaveCount(0)
  } finally {
    releaseProbe.resolve()
  }
})

test('pauses, resumes, seeks and reuses the clock buffer for a manual next', async ({ page }) => {
  const player = await openPlayer(page, 0, queue, true, sampleRate * 8)
  const slider = player.getByRole('slider', { name: 'Seek in track' })
  const atSeconds = async () => Number(await slider.getAttribute('aria-valuenow'))
  const nextLead = page.waitForResponse(response => response.url().endsWith('/2/stream')
    && response.request().headers().range === 'bytes=44-96043')
  const nextHeaders: string[] = []
  page.on('request', request => {
    if (request.url().endsWith('/2/stream') && request.headers().range === 'bytes=0-65535') {
      nextHeaders.push(request.url())
    }
  })

  await player.getByRole('button', { name: 'Play', exact: true }).click()
  await expect.poll(atSeconds).toBeGreaterThan(0)
  await player.getByRole('button', { name: 'Pause', exact: true }).click()
  await expect(player.getByRole('button', { name: 'Play', exact: true })).toBeVisible()
  const pausedAt = await atSeconds()
  await page.waitForTimeout(300)
  expect(await atSeconds()).toBe(pausedAt)
  await player.getByRole('button', { name: 'Play', exact: true }).click()
  await expect.poll(atSeconds).toBeGreaterThan(pausedAt)

  const progressTrack = player.locator('.v-slider-track')
  const bounds = await progressTrack.boundingBox()
  if (!bounds) throw new Error('No seek slider track')
  await progressTrack.click({ position: { x: bounds.width * 0.7, y: bounds.height / 2 } })
  await expect.poll(atSeconds).toBeGreaterThanOrEqual(5)
  await (await nextLead).finished()

  await player.getByRole('button', { name: 'Next track' }).click()
  await expect(player.getByRole('link', { name: 'Tone 2', exact: true })).toBeVisible()
  await expect.poll(atSeconds).toBeGreaterThan(0)
  await expect(page.locator('audio[data-play-key]')).toHaveCount(0)
  expect(nextHeaders).toHaveLength(1)
})

test('reuses the next and previous media elements for manual navigation', async ({ page }) => {
  const player = await openPlayer(page)
  await player.getByRole('button', { name: 'Play', exact: true }).click()
  const first = page.locator('audio[data-play-key][src$="/1/stream"]')
  const second = page.locator('audio[data-play-key][src$="/2/stream"]')
  const standby = page.locator('audio:not([data-play-key])[src$="/2/stream"]')
  await expect.poll(() => standby.evaluate(audio => (audio as HTMLAudioElement).readyState)).toBeGreaterThanOrEqual(3)
  const firstElement = await first.elementHandle()
  const secondElement = await standby.elementHandle()

  await player.getByRole('button', { name: 'Next track' }).click()
  await expect.poll(() => second.evaluate(audio => (audio as HTMLAudioElement).currentTime)).toBeGreaterThan(0)
  expect(await second.evaluate((audio, prepared) => audio === prepared, secondElement)).toBe(true)
  await expect(page.locator('audio:not([data-play-key])[src$="/1/stream"]')).toBeAttached()
  await player.getByRole('button', { name: 'Previous track' }).click()
  await expect.poll(() => first.evaluate(audio => (audio as HTMLAudioElement).currentTime)).toBeGreaterThan(0)
  expect(await first.evaluate((audio, retained) => audio === retained, firstElement)).toBe(true)
})

test('starts a cold manual switch before the complete audio response arrives', async ({ page }) => {
  const tone = toneWav(0, sampleRate * 20)
  const sendTail = Promise.withResolvers<void>()
  const server = createServer((_request, response) => {
    response.writeHead(200, {
      'access-control-allow-origin': '*', 'content-type': 'audio/wav', 'content-length': tone.length,
    })
    response.write(tone.subarray(0, 44 + sampleRate * 2 * 5))
    void sendTail.promise.then(() => {
      if (!response.destroyed) response.end(tone.subarray(44 + sampleRate * 2 * 5))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No audio fixture port')
    const player = await openPlayer(page, 1, queue.map(track => track.id === 1
      ? { ...track, streamUrl: `http://127.0.0.1:${address.port}/slow.wav` }
      : track), true)
    await expect(page.locator('audio[src$="/slow.wav"]')).toHaveCount(0)

    await player.getByRole('button', { name: 'Previous track' }).click()
    await expect.poll(() => page.locator('audio[data-play-key][src$="/slow.wav"]').evaluate(audio => (
      (audio as HTMLAudioElement).currentTime
    ))).toBeGreaterThan(0)
  } finally {
    sendTail.resolve()
    server.close()
    server.closeAllConnections()
  }
})

function installTransitionMeasurement(options: { sampleRate: number; clockSources?: string[] }) {
  const context = new AudioContext({ sampleRate: options.sampleRate })
  // Capture the rendered signal without sending the test tone to the host speakers.
  const sampler = context.createScriptProcessor(1024, 1, 1)
  const blocks: Float32Array[] = []
  sampler.onaudioprocess = event => blocks.push(new Float32Array(event.inputBuffer.getChannelData(0)))
  sampler.connect(context.destination)

  let completion: Promise<number | undefined> = Promise.resolve(undefined)
  if (options.clockSources) {
    const sources = options.clockSources
    const button = document.createElement('button')
    button.textContent = 'Play on shared audio clock'
    Object.assign(button.style, { position: 'fixed', top: '8px', left: '8px', zIndex: '10000' })
    document.body.prepend(button)
    button.addEventListener('click', () => {
      button.dataset.measurement = 'running'
      completion = runClockExperiment(sources)
      void completion.then(
        () => { button.dataset.measurement = 'finished' },
        (error: unknown) => { button.dataset.measurement = String(error) },
      )
    }, { once: true })
  } else {
    for (const element of document.querySelectorAll('audio')) {
      context.createMediaElementSource(element).connect(sampler)
    }
    document.addEventListener('click', () => void context.resume(), { once: true, capture: true })
  }

  const measurementWindow = window as AudioMeasurementWindow
  measurementWindow.readTransitionSamples = async () => {
    const maximumBoundarySampleError = await completion
    await context.close()
    let heardAudio = false
    let quietSamples = 0
    let longestQuiet = 0
    let audioSamples = 0
    for (const block of blocks) {
      for (const sample of block) {
        if (Math.abs(sample) < 0.02) {
          if (heardAudio) quietSamples++
        } else {
          heardAudio = true
          audioSamples++
          longestQuiet = Math.max(longestQuiet, quietSamples)
          quietSamples = 0
        }
      }
    }
    return {
      audibleMs: 1000 * audioSamples / context.sampleRate,
      longestQuietMs: 1000 * longestQuiet / context.sampleRate,
      maximumBoundarySampleError,
    }
  }

  function schedule(
    clock: BaseAudioContext,
    output: AudioNode,
    decoded: AudioBuffer[],
    startFrame: number,
  ) {
    // Queue every start against the same sample clock, not a JS timer or an ended event.
    return decoded.map(buffer => {
      const source = clock.createBufferSource()
      source.buffer = buffer
      source.connect(output)
      source.start(startFrame / clock.sampleRate)
      startFrame += buffer.length
      return source
    })
  }

  async function runClockExperiment(sources: string[]) {
    await context.resume()
    const decoded = await Promise.all(sources.map(async url => {
      const response = await fetch(url)
      if (!response.ok) throw new Error(`Could not load audio fixture: ${response.status}`)
      return context.decodeAudioData(await response.arrayBuffer())
    }))

    const startFrame = Math.ceil((context.currentTime + 0.1) * context.sampleRate)
    const scheduled = schedule(context, sampler, decoded, startFrame)
    const ended = new Promise<void>(resolve => scheduled.at(-1)!.onended = () => resolve())

    // Verify the exact PCM samples on both sides of the split independently of capture timing.
    const first = decoded[0]!
    const second = decoded[1]!
    const offline = new OfflineAudioContext(1, first.length + second.length, context.sampleRate)
    schedule(offline, offline.destination, decoded, 0)
    const recorded = (await offline.startRendering()).getChannelData(0)
    let maximumError = 0
    for (let offset = -256; offset < 256; offset++) {
      const original = offset < 0
        ? first.getChannelData(0)[first.length + offset]!
        : second.getChannelData(0)[offset]!
      maximumError = Math.max(maximumError, Math.abs(recorded[first.length + offset]! - original))
    }
    await ended
    return maximumError
  }
}

function capturePlayerClock() {
  const createAnalyser = AudioContext.prototype.createAnalyser
  AudioContext.prototype.createAnalyser = function (this: AudioContext) {
    const analyser = createAnalyser.call(this)
    const sampler = this.createScriptProcessor(1024, 1, 1)
    let heardAudio = false
    let quietSamples = 0
    let longestQuiet = 0
    let audioSamples = 0
    sampler.onaudioprocess = event => {
      for (const sample of event.inputBuffer.getChannelData(0)) {
        if (Math.abs(sample) < 0.02) {
          if (heardAudio) quietSamples++
        } else {
          heardAudio = true
          audioSamples++
          longestQuiet = Math.max(longestQuiet, quietSamples)
          quietSamples = 0
        }
      }
    }
    analyser.connect(sampler).connect(this.destination)
    const measurementWindow = window as AudioMeasurementWindow
    measurementWindow.readClockSamples = () => ({
      audibleMs: 1000 * audioSamples / this.sampleRate,
      longestQuietMs: 1000 * longestQuiet / this.sampleRate,
    })
    return analyser
  }
}

function encodeFixture(codec: 'flac' | 'mp3', frames: number): EncodedFixture {
  const fixtureDirectory = mkdtempSync(path.join(tmpdir(), 'sonotheque-gapless-'))
  const output = path.join(fixtureDirectory, `tone.${codec}`)
  try {
    const tracks = queue.map((_, index) => {
      const encoder = codec === 'flac'
        ? ['-c:a', 'flac', '-compression_level', '0']
        : ['-c:a', 'libmp3lame', '-b:a', '192k', '-write_xing', '1']
      execFileSync(process.env.FFMPEG_BINARY ?? 'ffmpeg', [
        '-v', 'error', '-y', '-f', 'wav', '-i', 'pipe:0', ...encoder, output,
      ], { input: toneWav(index * frames, frames), windowsHide: true })
      return readFileSync(output)
    })
    return { mimeType: codec === 'flac' ? 'audio/flac' : 'audio/mpeg', tracks }
  } finally {
    rmSync(output, { force: true })
    rmdirSync(fixtureDirectory)
  }
}

function toneWav(offset: number, samples: number) {
  const bytes = Buffer.alloc(44 + samples * 2)
  bytes.write('RIFF', 0)
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(sampleRate, 24)
  bytes.writeUInt32LE(sampleRate * 2, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(samples * 2, 40)
  for (let index = 0; index < samples; index++) {
    bytes.writeInt16LE(Math.round(12_000 * Math.sin(2 * Math.PI * 440 * (offset + index) / sampleRate)), 44 + 2 * index)
  }
  return bytes
}
