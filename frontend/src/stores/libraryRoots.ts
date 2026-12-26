import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

import { apiRequest } from '@/api/client'

export interface LibraryRoot {
  id: number
  name: string
  path: string
  coverImagePaths: string[]
  excludedDirectories: string[]
  enabled: boolean
  lastScannedAt: string | null
  watchEnabled: boolean
  watchPollIntervalMinutes: number
  watchReconcileIntervalMinutes: number
  watchStatus: 'disabled' | 'pending' | 'watching' | 'scanning' | 'unavailable' | 'error'
  watchCheckedAt: string | null
  watchLastEventAt: string | null
  watchLastScanAt: string | null
  watchLastPath: string | null
  watchError: string | null
}

interface HydraCollection<T> { member: T[] }

export interface CreateLibraryRootInput {
  name: string
  path: string
  coverImagePaths: string[]
  excludedDirectories: string[]
  watchEnabled?: boolean
  watchPollIntervalMinutes?: number
  watchReconcileIntervalMinutes?: number
}

export interface UpdateLibraryRootInput {
  name: string
  coverImagePaths: string[]
  excludedDirectories: string[]
  watchEnabled?: boolean
  watchPollIntervalMinutes?: number
  watchReconcileIntervalMinutes?: number
}

export const useLibraryRootsStore = defineStore('libraryRoots', () => {
  const roots = ref<LibraryRoot[]>([])
  const loading = ref(false)
  const saving = ref(false)
  const error = ref<string | null>(null)
  const hasRoots = computed(() => roots.value.length > 0)
  let listVersion = 0
  let pendingList: Promise<void> | null = null
  let foregroundLoads = 0

  async function requestList(version: number) {
    error.value = null
    try {
      const { member } = await apiRequest<HydraCollection<LibraryRoot>>('/library_roots')
      if (version === listVersion) roots.value = member
    } catch (cause) {
      if (version === listVersion) {
        error.value = cause instanceof Error ? cause.message : 'Unable to load library roots.'
      }
    } finally {
      if (version === listVersion) pendingList = null
    }
  }

  async function load({ silent = false } = {}) {
    if (!silent) {
      foregroundLoads++
      loading.value = true
    }
    try {
      pendingList ??= requestList(listVersion)
      await pendingList
    } finally {
      if (!silent) loading.value = --foregroundLoads > 0
    }
  }

  function invalidateList() {
    // Let new callers fetch fresh data, but do not apply a pre-mutation response.
    listVersion++
    pendingList = null
  }

  async function saveRoot(path: string, request: RequestInit) {
    saving.value = true
    error.value = null
    try {
      const root = await apiRequest<LibraryRoot>(path, request)
      request.signal?.throwIfAborted()
      invalidateList()
      roots.value = [...roots.value.filter((existing) => existing.id !== root.id), root]
        .sort((left, right) => left.name.localeCompare(right.name))
      return root
    } finally {
      saving.value = false
    }
  }

  function create(input: CreateLibraryRootInput, signal?: AbortSignal) {
    return saveRoot('/library_roots', { method: 'POST', body: JSON.stringify(input), signal })
  }

  function update(id: number, input: UpdateLibraryRootInput, signal?: AbortSignal) {
    return saveRoot(`/library_roots/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/merge-patch+json' },
      body: JSON.stringify(input),
      signal,
    })
  }

  async function remove(id: number) {
    await apiRequest<void>(`/library_roots/${id}`, { method: 'DELETE' })
    invalidateList()
    roots.value = roots.value.filter((root) => root.id !== id)
  }

  function clear() {
    invalidateList()
    roots.value = []
    error.value = null
  }

  return { roots, loading, saving, error, hasRoots, load, create, update, remove, clear }
})
