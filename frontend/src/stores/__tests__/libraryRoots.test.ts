import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useLibraryRootsStore } from '@/stores/libraryRoots'
import { useLibraryRootScopeStore } from '@/stores/libraryRootScope'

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

  it('shares an overlapping root load so startup validation keeps the selected root', async () => {
    const response = Promise.withResolvers<Response>()
    const fetchMock = vi.fn().mockReturnValue(response.promise)
    vi.stubGlobal('fetch', fetchMock)
    const store = useLibraryRootsStore()
    const scope = useLibraryRootScopeStore()
    scope.select(7)
    try {
      const shellLoad = store.load()
      const refresh = store.load({ silent: true })
      expect(store.loading).toBe(true)
      response.resolve(Response.json({ member: [{ id: 7, enabled: true }] }))
      await shellLoad
      scope.ensureValid(store.roots)
      await refresh

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(scope.selectedRootId).toBe(7)
      expect(store.loading).toBe(false)
    } finally {
      scope.select(null)
    }
  })

  it('starts a fresh read after a save even when the previous read has not finished', async () => {
    const previous = Promise.withResolvers<Response>()
    const fresh = Promise.withResolvers<Response>()
    const input = {
      name: 'Main', path: '/music/root-1', coverImagePaths: ['cover.jpg'], excludedDirectories: [],
    }
    const root = { id: 1, ...input }
    const fetchMock = vi.fn()
      .mockReturnValueOnce(previous.promise)
      .mockResolvedValueOnce(Response.json(root, { status: 201 }))
      .mockReturnValueOnce(fresh.promise)
    vi.stubGlobal('fetch', fetchMock)

    const store = useLibraryRootsStore()
    const oldLoad = store.load()
    await store.create(input)
    const newLoad = store.load()
    previous.resolve(Response.json({ member: [] }))
    await oldLoad
    expect(store.roots).toEqual([root])
    expect(store.loading).toBe(true)
    fresh.resolve(Response.json({ member: [root] }))
    await newLoad
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(store.loading).toBe(false)
  })
})
