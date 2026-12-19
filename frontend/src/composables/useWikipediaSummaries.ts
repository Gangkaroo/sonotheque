import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { ApiError, apiRequest } from '@/api/client'
import type { TrackWikipediaSummaries } from '@/stores/onlineEnrichment'

export function useWikipediaSummaries(
  source: () => { trackId: number | null; artistId?: number; revision?: number },
) {
  const { locale } = useI18n()
  const summaries = ref<TrackWikipediaSummaries | null>(null)

  watch(
    () => {
      const { trackId, artistId, revision } = source()
      return [trackId, artistId, revision, locale.value] as const
    },
    ([trackId, artistId, , language], _previous, onCleanup) => {
      summaries.value = null
      if (!trackId) return

      const query = new URLSearchParams({ language: language === 'de' ? 'de' : 'en' })
      if (artistId) query.set('artist', String(artistId))
      const controller = new AbortController()
      const pollUntil = Date.now() + 120_000
      let timer: ReturnType<typeof setTimeout> | undefined
      onCleanup(() => {
        controller.abort()
        clearTimeout(timer)
      })

      function schedulePoll() {
        if (!controller.signal.aborted && Date.now() < pollUntil) {
          timer = setTimeout(loadSummaries, 3000)
        }
      }

      async function loadSummaries() {
        try {
          const result = await apiRequest<TrackWikipediaSummaries>(
            `/enrichment/tracks/${trackId}/wikipedia?${query}`,
            { signal: controller.signal },
          )
          if (controller.signal.aborted) return

          summaries.value = result
          if (result.artist.status === 'pending' || result.album.status === 'pending') schedulePoll()
        } catch (error) {
          const transient = error instanceof ApiError
            ? error.status >= 500 || error.status === 408 || error.status === 429
            : error instanceof TypeError
          if (transient) schedulePoll()
        }
      }

      void loadSummaries()
    },
    { immediate: true },
  )

  return summaries
}
