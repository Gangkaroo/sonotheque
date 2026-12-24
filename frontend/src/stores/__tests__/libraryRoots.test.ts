import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useLibraryRootsStore } from '@/stores/libraryRoots'

describe('library roots store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.unstubAllGlobals()
  })

  it('loads, creates, and updates library roots', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ member: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 1, name: 'Main', path: 'D:/Music', coverImagePaths: ['cover.jpg'], excludedDirectories: [], enabled: true, lastScannedAt: null,
      }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 1, name: 'Archive', path: 'D:/Music', coverImagePaths: ['artwork/front.jpg', 'Disc 1/front.jpg'], excludedDirectories: ['Incoming'], enabled: true, lastScannedAt: null,
      }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const store = useLibraryRootsStore()
    await store.load()
    await store.create({ name: 'Main', path: 'D:/Music', coverImagePaths: ['cover.jpg'], excludedDirectories: [] })
    await store.update(1, { name: 'Archive', coverImagePaths: ['artwork/front.jpg', 'Disc 1/front.jpg'], excludedDirectories: ['Incoming'] })

    expect(store.roots).toHaveLength(1)
    expect(store.roots[0]?.name).toBe('Archive')
    expect(fetchMock).toHaveBeenLastCalledWith('/api/library_roots/1', expect.objectContaining({ method: 'PATCH' }))
    const request = fetchMock.mock.lastCall?.[1] as RequestInit
    expect(new Headers(request.headers).get('Content-Type')).toBe('application/merge-patch+json')
  })

  it('keeps a newly created root when an older list request finishes afterward', async () => {
    let finishLoad!: (response: Response) => void
    const pendingLoad = new Promise<Response>((resolve) => { finishLoad = resolve })
    const input = {
      name: 'Main', path: '/music/root-1', coverImagePaths: ['cover.jpg'], excludedDirectories: [],
    }
    const root = { id: 1, ...input }
    const fetchMock = vi.fn()
      .mockReturnValueOnce(pendingLoad)
      .mockResolvedValueOnce(Response.json(root, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ member: [root] }))
    vi.stubGlobal('fetch', fetchMock)

    const store = useLibraryRootsStore()
    const initialLoad = store.load()
    await store.create(input)
    finishLoad(Response.json({ member: [] }))
    await initialLoad

    expect(store.roots).toEqual([root])
    expect(store.loading).toBe(false)
    await store.load()
    expect(store.roots).toEqual([root])
  })
})
