import { createPinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import AlbumOnlineInformation from '@/components/AlbumOnlineInformation.vue'
import PlayerInformationPanel from '@/components/PlayerInformationPanel.vue'
import PlayerLyricsPanel from '@/components/PlayerLyricsPanel.vue'
import { i18n } from '@/plugins/i18n'
import { vuetify } from '@/plugins/vuetify'

describe('player enrichment panels', () => {
  beforeAll(() => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    })
  })

  beforeEach(() => {
    i18n.global.locale.value = 'en'
    vi.restoreAllMocks()
  })

  it('loads information only when the information pane becomes active', async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(
      jsonResponse(emptyTrackInformation()),
    ))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mount(PlayerInformationPanel, {
      props: {
        active: false,
        albumTitle: 'Album',
        artistName: 'Artist',
        trackId: 7,
      },
      global: { plugins: [createPinia(), i18n, vuetify] },
    })

    expect(fetchMock).not.toHaveBeenCalled()

    await wrapper.setProps({ active: true })
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/enrichment/tracks/7/identity')
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/enrichment/tracks/7/wikipedia?language=en')
  })

  it('renders MusicBrainz artist and album details with external source buttons', async () => {
    const artistUrl = 'https://musicbrainz.org/artist/5b11f4ce-a62d-471e-81fc-a69a8278c7da'
    const albumUrl = 'https://musicbrainz.org/release/18d5d0ca-1107-4df2-9d51-df1c5fe57490'
    const ready = { status: 'ready', cached: true, stale: false }
    const attribution = { provider: 'musicbrainz', label: 'MusicBrainz' }
    const identity = jsonResponse({
      artist: {
        ...ready,
        data: {
          name: 'Matched Artist',
          country: 'DE',
          attribution: { ...attribution, sourceUrl: artistUrl },
        },
      },
      album: {
        ...ready,
        data: {
          title: 'Matched Album',
          releaseDate: '2000-01-01',
          label: 'Example Records',
          attribution: { ...attribution, sourceUrl: albumUrl },
        },
      },
    })
    const wikipedia = Promise.withResolvers<Response>()
    vi.stubGlobal('fetch', vi.fn((url: string) => url.endsWith('/identity')
      ? Promise.resolve(identity)
      : wikipedia.promise,
    ))
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const wrapper = mount(PlayerInformationPanel, {
      props: { active: true, albumTitle: 'Local Album', artistName: 'Local Artist', trackId: 7 },
      global: { plugins: [createPinia(), i18n, vuetify] },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('Matched Artist')
    expect(wrapper.text()).toContain('Origin: DE')
    expect(wrapper.text()).toContain('Matched Album')
    expect(wrapper.text()).toContain('Released: 2000-01-01')
    expect(wrapper.text()).toContain('Label: Example Records')

    const sources = wrapper.findAll('button').filter((button) => button.text() === 'MusicBrainz')
    expect(sources).toHaveLength(2)
    await sources[0]!.trigger('click')
    await sources[1]!.trigger('click')
    expect(open).toHaveBeenNthCalledWith(1, artistUrl, '_blank', 'noopener,noreferrer')
    expect(open).toHaveBeenNthCalledWith(2, albumUrl, '_blank', 'noopener,noreferrer')

    const sourceUrl = 'https://en.wikipedia.org/wiki/Matched_Artist'
    const licenseUrl = 'https://creativecommons.org/licenses/by-sa/4.0/'
    const description = 'An artist biography. '.repeat(24) + 'End of biography.'
    wikipedia.resolve(jsonResponse({
      artist: {
        ...ready,
        data: {
          extract: description,
          language: 'en',
          licenseUrl,
          attribution: { provider: 'wikipedia', label: 'Wikipedia', sourceUrl },
        },
      },
      album: {
        ...ready,
        data: {
          extract: 'An album description.',
          language: 'en',
          licenseUrl,
          attribution: { provider: 'wikipedia', label: 'Wikipedia', sourceUrl: 'https://en.wikipedia.org/wiki/Matched_Album' },
        },
      },
    }))
    await flushPromises()

    expect(wrapper.text()).toContain('An album description.')
    expect(wrapper.text()).not.toContain('End of biography.')
    const readLink = wrapper.get(`a[href="${sourceUrl}"]`)
    expect(readLink.attributes('target')).toBe('_blank')
    expect(wrapper.get(`a[href="${licenseUrl}"]`).text()).toBe('CC BY-SA 4.0')
    const expand = wrapper.findAll('button').find((button) => button.text() === 'Show more')!
    await expand.trigger('click')
    expect(expand.attributes('aria-expanded')).toBe('true')
    expect(wrapper.text()).toContain('End of biography.')
  })

  it('recovers Wikipedia polling after a server error and a dropped request', async () => {
    vi.useFakeTimers()
    const wikipedia = vi.fn()
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(jsonResponse({
        ...emptyTrackInformation(),
        artist: {
          status: 'ready',
          cached: true,
          stale: false,
          data: {
            extract: 'Biography after retry.',
            language: 'en',
            licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
            attribution: { provider: 'wikipedia', label: 'Wikipedia', sourceUrl: 'https://en.wikipedia.org/wiki/Artist' },
          },
        },
      }))
    const identity = vi.fn(() => Promise.resolve(jsonResponse(emptyTrackInformation())))
    vi.stubGlobal('fetch', vi.fn((url: string) => url.endsWith('/identity') ? identity() : wikipedia()))
    const wrapper = mount(PlayerInformationPanel, {
      props: { active: true, albumTitle: 'Album', artistName: 'Artist', trackId: 7 },
      global: { plugins: [createPinia(), i18n, vuetify] },
    })

    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(wikipedia).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(6000)
      expect(wikipedia).toHaveBeenCalledTimes(3)
      expect(identity).toHaveBeenCalledTimes(1)
      expect(wrapper.text()).toContain('Biography after retry.')
      await vi.advanceTimersByTimeAsync(3000)
      expect(wikipedia).toHaveBeenCalledTimes(3)
    } finally {
      wrapper.unmount()
      vi.useRealTimers()
    }
  })

  it('loads the artist biography independently of identity on the artist page', async () => {
    const identity = Promise.withResolvers<Response>()
    const fetchMock = vi.fn((url: string) => {
      if (url.includes('/wikipedia?')) return Promise.resolve(jsonResponse({
        ...emptyTrackInformation(),
        artist: wikiResult('The performer biography.'),
      }))
      if (url.includes('/identity?')) return identity.promise
      return Promise.resolve(jsonResponse(emptyTrackInformation().artist))
    })
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mount(AlbumOnlineInformation, {
      props: { trackId: 7, artistId: 42, content: 'artist' },
      global: { plugins: [createPinia(), i18n, vuetify] },
    })
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/enrichment/tracks/7/wikipedia?language=en&artist=42', expect.any(Object),
    )
    expect(fetchMock).toHaveBeenCalledWith('/api/enrichment/tracks/7/identity?artist=42', expect.any(Object))
    expect(wrapper.text()).toContain('The performer biography.')
    identity.resolve(jsonResponse(emptyTrackInformation()))
    await flushPromises()
    expect(wrapper.text()).toContain('The performer biography.')
    wrapper.unmount()
  })

  it('ignores a late biography when navigating to another artist', async () => {
    const previous = Promise.withResolvers<Response>()
    let previousSignal: AbortSignal | undefined
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url.includes('/wikipedia?') && url.endsWith('artist=42')) {
        previousSignal = init?.signal ?? undefined
        return previous.promise
      }
      if (url.includes('/wikipedia?')) return Promise.resolve(jsonResponse({
        ...emptyTrackInformation(),
        artist: wikiResult('Current biography.'),
      }))
      if (url.includes('/identity?')) return Promise.resolve(jsonResponse(emptyTrackInformation()))
      return Promise.resolve(jsonResponse(emptyTrackInformation().artist))
    }))
    const wrapper = mount(AlbumOnlineInformation, {
      props: { trackId: 7, artistId: 42, content: 'artist' },
      global: { plugins: [createPinia(), i18n, vuetify] },
    })

    await wrapper.setProps({ artistId: 43 })
    expect(previousSignal?.aborted).toBe(true)
    previous.resolve(jsonResponse({
      ...emptyTrackInformation(),
      artist: wikiResult('Previous biography.'),
    }))
    await flushPromises()
    expect(wrapper.text()).toContain('Current biography.')
    expect(wrapper.text()).not.toContain('Previous biography.')
    wrapper.unmount()
  })

  it('shows cached Wikipedia summaries in the album and artist tabs', async () => {
    const wikipedia = Promise.withResolvers<Response>()
    const fetchMock = vi.fn((url: string) => {
      if (url.includes('/wikipedia?')) return wikipedia.promise
      if (url.endsWith('/identity')) return Promise.resolve(jsonResponse({
        ...emptyTrackInformation(),
        album: {
          status: 'ready',
          cached: true,
          stale: false,
          data: { releaseDate: '2000-01-01', attribution: { provider: 'musicbrainz', label: 'MusicBrainz' } },
        },
      }))
      return Promise.resolve(jsonResponse(emptyTrackInformation().artist))
    })
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mount(AlbumOnlineInformation, {
      props: { trackId: 7, albumId: 8 },
      global: { plugins: [createPinia(), i18n, vuetify] },
    })
    await flushPromises()

    expect(fetchMock).toHaveBeenCalledWith('/api/enrichment/tracks/7/wikipedia?language=en', expect.any(Object))
    expect(wrapper.text()).toContain('Released: 2000-01-01')
    wikipedia.resolve(jsonResponse({
      album: wikiResult('The album introduction.'),
      artist: wikiResult('The album artist biography.'),
    }))
    await flushPromises()
    expect(wrapper.text()).toContain('The album introduction.')

    const artistTab = wrapper.findAll('[role="tab"]').find((tab) => tab.text() === 'Artist information')!
    await artistTab.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('The album artist biography.')
    wrapper.unmount()
  })

  it('renders synchronized lyrics and emits a seek request', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      status: 'ready',
      provider: 'lrclib',
      cached: false,
      stale: false,
      data: {
        synchronizedLyrics: '[00:00.00]First line\n[00:12.50]Second line',
        instrumental: false,
        attribution: { provider: 'lrclib', label: 'LRCLIB' },
      },
    })))
    const wrapper = mount(PlayerLyricsPanel, {
      props: {
        active: true,
        currentTime: 0,
        isPlaying: false,
        trackId: 7,
      },
      global: { plugins: [createPinia(), i18n, vuetify] },
    })
    await flushPromises()

    const lines = wrapper.findAll('[data-lyric-index]')
    expect(lines).toHaveLength(2)
    expect(lines[0]!.attributes('aria-current')).toBe('true')

    await lines[1]!.trigger('click')
    expect(wrapper.emitted('seek')).toEqual([[12.5]])
  })
})

function emptyTrackInformation() {
  return {
    artist: { status: 'not_found', cached: false, stale: false },
    album: { status: 'not_found', cached: false, stale: false },
  }
}

function wikiResult(extract: string) {
  return {
    status: 'ready',
    cached: true,
    stale: false,
    data: {
      extract,
      language: 'en',
      licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
      attribution: { provider: 'wikipedia', label: 'Wikipedia', sourceUrl: 'https://en.wikipedia.org/wiki/Example' },
    },
  }
}

function jsonResponse(payload: unknown) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}
