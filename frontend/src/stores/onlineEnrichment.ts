import { defineStore } from 'pinia'
import { ref } from 'vue'

import { apiRequest } from '@/api/client'

export type EnrichmentStatus = 'ambiguous' | 'disabled' | 'error' | 'not_configured' | 'not_found' | 'pending' | 'ready'
export type EnrichmentErrorCode =
  | 'connection'
  | 'invalid_response'
  | 'provider_error'
  | 'provider_unavailable'
  | 'rate_limited'
  | 'timeout'
  | 'tls_certificate'

interface Attribution {
  provider: string
  label: string
  sourceUrl?: string | null
}

export interface ArtistInformation {
  name: string
  country?: string | null
  activeFrom?: string | null
  activeTo?: string | null
  tags: string[]
  attribution: Attribution
  providerReference?: string | null
  matchMethod?: 'search' | 'tag' | null
  matchConfidence?: number | null
}

export interface ArtistImageInformation {
  imageUrl: string
  width?: number | null
  height?: number | null
  author?: string | null
  licenseName?: string | null
  licenseUrl?: string | null
  attribution: Attribution
  providerReference?: string | null
}

export interface AlbumInformation {
  title: string
  artistName: string
  releaseDate?: string | null
  label?: string | null
  recordLabels?: Array<{
    name: string
    catalogNumber?: string | null
  }>
  releaseType?: string | null
  tags: string[]
  attribution: Attribution
  providerReference?: string | null
  matchMethod?: 'search' | 'tag' | null
  matchConfidence?: number | null
}

export interface LyricsInformation {
  plainLyrics?: string | null
  synchronizedLyrics?: string | null
  language?: string | null
  instrumental: boolean
  attribution: Attribution
}

export interface EnrichmentResult<T> {
  status: EnrichmentStatus
  provider?: string | null
  cached: boolean
  stale: boolean
  data?: T | null
  errorCode?: EnrichmentErrorCode | null
}

export interface TrackIdentity {
  artist: EnrichmentResult<ArtistInformation>
  album: EnrichmentResult<AlbumInformation>
}

export interface WikipediaSummary {
  extract: string
  language: string
  licenseUrl: string
  attribution: Attribution
}

export interface TrackWikipediaSummaries {
  artist: EnrichmentResult<WikipediaSummary>
  album: EnrichmentResult<WikipediaSummary>
}

export const useOnlineEnrichmentStore = defineStore('onlineEnrichment', () => {
  const identity = ref<TrackIdentity | null>(null)
  const lyrics = ref<EnrichmentResult<LyricsInformation> | null>(null)
  const identityLoading = ref(false)
  const lyricsLoading = ref(false)
  const identityError = ref<string | null>(null)
  const lyricsError = ref<string | null>(null)
  let identityRequest = 0
  let lyricsRequest = 0

  async function loadLyrics(trackId: number) {
    const request = ++lyricsRequest
    lyrics.value = null
    lyricsError.value = null
    lyricsLoading.value = true

    try {
      const result = await apiRequest<EnrichmentResult<LyricsInformation>>(
        `/enrichment/tracks/${trackId}/lyrics`,
      )
      if (request === lyricsRequest) lyrics.value = result
    } catch (cause) {
      if (request === lyricsRequest) lyricsError.value = errorMessage(cause)
    } finally {
      if (request === lyricsRequest) lyricsLoading.value = false
    }
  }

  async function loadIdentity(trackId: number) {
    const request = ++identityRequest
    identity.value = null
    identityError.value = null
    identityLoading.value = true

    try {
      const result = await apiRequest<TrackIdentity>(`/enrichment/tracks/${trackId}/identity`)
      if (request === identityRequest) identity.value = result
    } catch (cause) {
      if (request === identityRequest) identityError.value = errorMessage(cause)
    } finally {
      if (request === identityRequest) identityLoading.value = false
    }
  }

  return {
    identity,
    lyrics,
    identityLoading,
    lyricsLoading,
    identityError,
    lyricsError,
    loadIdentity,
    loadLyrics,
  }
})

function errorMessage(cause: unknown) {
  return cause instanceof Error ? cause.message : 'Online information could not be loaded.'
}
