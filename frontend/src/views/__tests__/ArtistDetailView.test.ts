import { createPinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { expect, it, vi } from 'vitest'

import { i18n } from '@/plugins/i18n'
import { vuetify } from '@/plugins/vuetify'
import ArtistDetailView from '@/views/ArtistDetailView.vue'

it('renders album thumbnails while the artist header is still loading', async () => {
  const artist = Promise.withResolvers<Response>()
  const thumbnail = '/api/artwork/1/thumbnail'
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/catalog/artists/7') return artist.promise
    if (url.startsWith('/api/catalog/albums?')) {
      return Response.json({
        items: [{ id: 5, title: 'Test album', artworkThumbnailUrl: thumbnail, trackCount: 1 }],
        total: 1, page: 1, perPage: 24, lastPage: 1,
      })
    }
    throw new Error(`Unexpected request: ${url}`)
  }))

  const emptyView = { template: '<div />' }
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/artists', name: 'artists', component: emptyView },
      { path: '/artists/:id', name: 'artist-detail', component: emptyView },
      { path: '/albums/:id', name: 'album-detail', component: emptyView },
    ],
  })
  await router.push('/artists/7')
  const view = mount(ArtistDetailView, {
    global: { plugins: [createPinia(), router, i18n, vuetify] },
  })

  try {
    await flushPromises()
    expect(view.text()).toContain('Test album')
    expect(view.text()).not.toContain('Test artist')
    expect(view.getComponent({ name: 'VImg' }).props('src')).toBe(thumbnail)

    artist.resolve(Response.json({
      id: 7, name: 'Test artist', albumCount: 1, trackCount: 1,
      playStatistics: { playCount: 0, playedTrackCount: 0 },
    }))
    await flushPromises()
    expect(view.text()).toContain('Test artist')
    expect(view.getComponent({ name: 'VImg' }).props('src')).toBe(thumbnail)
  } finally {
    view.unmount()
    vi.unstubAllGlobals()
  }
})
