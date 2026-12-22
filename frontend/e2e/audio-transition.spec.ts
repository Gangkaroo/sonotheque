/// <reference lib="dom" />

import { expect, test, type Page } from '@playwright/test'
import { once } from 'node:events'
import { createServer } from 'node:http'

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

async function openPlayer(page: Page, currentIndex = 0, playbackQueue = queue) {
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname
    const match = /\/tracks\/(\d+)\/stream$/.exec(path)
    if (match) {
      const body = toneWav((Number(match[1]) - 1) * trackSamples, trackSamples)
      const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '')
      const start = range ? Number(range[1]) : 0
      const end = range?.[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1
      await route.fulfill({
        status: range ? 206 : 200,
        contentType: 'audio/wav',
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
  await page.addInitScript(({ queue, currentIndex }) => {
    localStorage.setItem('sonotheque.player', JSON.stringify({
      queue,
      currentIndex,
      playbackContext: 'album',
      isPlaying: false,
      visualizerEnabled: false,
    }))
  }, { queue: playbackQueue, currentIndex })
  await page.goto('/')
  return page.locator('.player-footer')
}

test('prebuffers the second half of a continuous tone and measures the handoff', async ({ page }, testInfo) => {
  const player = await openPlayer(page)
  await page.evaluate(() => {
    const context = new AudioContext()
    // Sample both real media sources on a shared output clock, without playing the tone on the host.
    const sampler = context.createScriptProcessor(1024, 1, 1)
    const blocks: Float32Array[] = []
    sampler.onaudioprocess = event => blocks.push(new Float32Array(event.inputBuffer.getChannelData(0)))
    for (const element of document.querySelectorAll('audio')) {
      context.createMediaElementSource(element).connect(sampler)
    }
    sampler.connect(context.destination)
    document.addEventListener('click', () => void context.resume(), { once: true, capture: true })

    Object.assign(window, { readTransitionSamples: async () => {
      await context.close()
      let heardAudio = false
      let quietSamples = 0
      let longestGap = 0
      let audioSamples = 0
      for (const block of blocks) {
        for (const sample of block) {
          if (Math.abs(sample) < 0.02) {
            if (heardAudio) quietSamples++
          } else {
            heardAudio = true
            audioSamples++
            longestGap = Math.max(longestGap, quietSamples)
            quietSamples = 0
          }
        }
      }
      return {
        audibleMs: 1000 * audioSamples / context.sampleRate,
        longestGapMs: 1000 * longestGap / context.sampleRate,
      }
    } })
  })

  await player.getByRole('button', { name: 'Play', exact: true }).click()
  const standby = page.locator('audio[src$="/2/stream"]:not([data-play-key])')
  await expect.poll(() => standby.evaluate(audio => (audio as HTMLAudioElement).readyState)).toBeGreaterThanOrEqual(3)
  const prepared = await standby.elementHandle()

  const next = page.locator('audio[data-play-key][src$="/2/stream"]')
  await expect.poll(() => next.evaluate(audio => (audio as HTMLAudioElement).currentTime)).toBeGreaterThan(0.5)
  expect(await next.evaluate((audio, previouslyBuffered) => audio === previouslyBuffered, prepared)).toBe(true)
  const measurement = await page.evaluate(() => (
    window as Window & { readTransitionSamples?: () => Promise<{ audibleMs: number; longestGapMs: number }> }
  ).readTransitionSamples!())
  expect(measurement.audibleMs).toBeGreaterThan(2200)
  expect(measurement.longestGapMs).toBeLessThan(500)
  await testInfo.attach('transition measurement', { body: JSON.stringify(measurement), contentType: 'application/json' })
  console.log(`${testInfo.project.name} longest silence across the split: ${measurement.longestGapMs.toFixed(1)} ms`)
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
    response.writeHead(200, { 'content-type': 'audio/wav', 'content-length': tone.length })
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
      : track))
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
