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
  let foregroundLoads = 0

  async function load({ silent = false } = {}) {
    const version = ++listVersion
    if (!silent) {
      foregroundLoads++
      loading.value = true
    }
    error.value = null
    try {
      const { member } = await apiRequest<HydraCollection<LibraryRoot>>('/library_roots')
      if (version === listVersion) roots.value = member
    } catch (cause) {
      if (version === listVersion) {
        error.value = cause instanceof Error ? cause.message : 'Unable to load library roots.'
      }
    } finally {
      if (!silent) loading.value = --foregroundLoads > 0
    }
  }

  function applySavedRoot(root: LibraryRoot) {
    // A list request started before the save may still return the old catalog.
    listVersion++
    roots.value = [...roots.value.filter((existing) => existing.id !== root.id), root]
      .sort((left, right) => left.name.localeCompare(right.name))
  }

  async function create(input: CreateLibraryRootInput) {
    saving.value = true
    error.value = null
    try {
      const root = await apiRequest<LibraryRoot>('/library_roots', {
        method: 'POST',
        body: JSON.stringify(input),
      })
      applySavedRoot(root)
      return root
    } finally {
      saving.value = false
    }
  }

  async function update(id: number, input: UpdateLibraryRootInput) {
    saving.value = true
    error.value = null
    try {
      const root = await apiRequest<LibraryRoot>(`/library_roots/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/merge-patch+json' },
        body: JSON.stringify(input),
      })
      applySavedRoot(root)
      return root
    } finally {
      saving.value = false
    }
  }

  async function remove(id: number) {
    await apiRequest<void>(`/library_roots/${id}`, { method: 'DELETE' })
    listVersion++
    roots.value = roots.value.filter((root) => root.id !== id)
  }

  function clear() {
    listVersion++
    roots.value = []
    error.value = null
  }

  return { roots, loading, saving, error, hasRoots, load, create, update, remove, clear }
})
