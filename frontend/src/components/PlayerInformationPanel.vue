<script setup lang="ts">
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { ApiError, apiRequest } from '@/api/client'
import WikipediaSummary from '@/components/WikipediaSummary.vue'
import {
  useOnlineEnrichmentStore,
  type EnrichmentErrorCode,
  type EnrichmentStatus,
  type TrackWikipediaSummaries,
} from '@/stores/onlineEnrichment'
import { openExternalUrl } from '@/utils/externalLinks'

const props = defineProps<{
  active: boolean
  albumTitle: string
  artistName: string
  trackId: number | null
}>()

const { locale, t } = useI18n()
const enrichment = useOnlineEnrichmentStore()
const summaries = ref<TrackWikipediaSummaries | null>(null)
watch(
  [() => props.active, () => props.trackId],
  ([active, trackId]) => {
    if (active && trackId) void enrichment.loadIdentity(trackId)
  },
  { immediate: true },
)

watch(
  [() => props.active, () => props.trackId, () => locale.value],
  ([active, trackId, language], _previous, onCleanup) => {
    summaries.value = null
    if (!active || !trackId) return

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
          `/enrichment/tracks/${trackId}/wikipedia?language=${language === 'de' ? 'de' : 'en'}`,
          { signal: controller.signal },
        )
        if (controller.signal.aborted) return

        summaries.value = result
        const pending = result.artist.status === 'pending' || result.album.status === 'pending'
        if (pending) schedulePoll()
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

function enrichmentStateText(status: EnrichmentStatus | undefined, errorCode?: EnrichmentErrorCode | null) {
  if (status === 'error' && errorCode) return t(`player.enrichmentErrors.${errorCode}`)

  return status ? t(`player.enrichmentStates.${status}`) : ''
}

function identityMatchText(method?: 'search' | 'tag' | null, confidence?: number | null) {
  if (method === 'tag') return t('player.matchFromTags')
  if (method === 'search' && confidence) return t('player.matchFromSearch', { confidence })

  return null
}

function activePeriod(from?: string | null, to?: string | null) {
  if (!from && !to) return null

  return `${from ?? '?'} - ${to ?? t('player.present')}`
}
</script>

<template>
  <div class="now-playing-tab-content pa-4">
    <v-alert
      v-if="enrichment.identityError"
      class="mb-4"
      type="warning"
      variant="tonal"
    >
      {{ enrichment.identityError }}
    </v-alert>

    <template v-if="trackId">
      <v-alert
        v-if="
          enrichment.identity?.artist.stale
            || enrichment.identity?.album.stale
        "
        class="mb-4"
        icon="mdi-cached"
        :text="t('player.enrichmentStale')"
        type="info"
        variant="tonal"
      />
      <v-alert
        v-if="enrichment.identity?.artist.status === 'disabled'"
        class="mb-4"
        icon="mdi-cloud-off-outline"
        :text="t('player.enrichmentDisabledDescription')"
        :title="t('player.enrichmentDisabledTitle')"
        variant="tonal"
      />

      <v-card class="mb-4" rounded="lg" variant="outlined">
        <v-card-item prepend-icon="mdi-account-music-outline">
          <v-card-title>{{ t('player.artistInformation') }}</v-card-title>
          <v-card-subtitle>
            {{ enrichment.identity?.artist.data?.name ?? artistName }}
          </v-card-subtitle>
        </v-card-item>
        <v-card-text>
          <v-progress-linear
            v-if="enrichment.identityLoading"
            class="mb-4"
            color="primary"
            indeterminate
          />
          <div
            v-if="enrichment.identity?.artist.status === 'ready'"
            class="d-flex flex-wrap align-center ga-2 mb-4"
          >
            <v-chip
              v-if="identityMatchText(
                enrichment.identity.artist.data?.matchMethod,
                enrichment.identity.artist.data?.matchConfidence,
              )"
              prepend-icon="mdi-check-decagram-outline"
              size="small"
              variant="tonal"
            >
              {{ identityMatchText(
                enrichment.identity.artist.data?.matchMethod,
                enrichment.identity.artist.data?.matchConfidence,
              ) }}
            </v-chip>
            <v-chip v-if="enrichment.identity.artist.data?.country" size="small" variant="outlined">
              {{ t('player.country') }}: {{ enrichment.identity.artist.data.country }}
            </v-chip>
            <v-chip
              v-if="activePeriod(
                enrichment.identity.artist.data?.activeFrom,
                enrichment.identity.artist.data?.activeTo,
              )"
              size="small"
              variant="outlined"
            >
              {{ t('player.activePeriod') }}:
              {{ activePeriod(
                enrichment.identity.artist.data?.activeFrom,
                enrichment.identity.artist.data?.activeTo,
              ) }}
            </v-chip>
            <v-btn
              v-if="enrichment.identity.artist.data?.attribution.sourceUrl"
              append-icon="mdi-open-in-new"
              size="small"
              variant="text"
              @click="openExternalUrl(enrichment.identity.artist.data.attribution.sourceUrl)"
            >
              MusicBrainz
            </v-btn>
          </div>
          <v-alert
            v-else-if="enrichment.identity?.artist.status === 'ambiguous'"
            class="mb-4"
            density="compact"
            type="warning"
            variant="tonal"
          >
            {{ t('player.enrichmentStates.ambiguous') }}
          </v-alert>
          <div
            v-else-if="enrichment.identity && enrichment.identity.artist.status !== 'disabled'"
            class="text-medium-emphasis"
          >
            {{ enrichmentStateText(
              enrichment.identity?.artist.status,
              enrichment.identity?.artist.errorCode,
            ) }}
          </div>
          <WikipediaSummary
            v-if="summaries?.artist.status === 'ready' && summaries.artist.data"
            :key="summaries.artist.data.attribution.sourceUrl ?? summaries.artist.data.language"
            :summary="summaries.artist.data"
          />
        </v-card-text>
      </v-card>

      <v-card rounded="lg" variant="outlined">
        <v-card-item prepend-icon="mdi-album">
          <v-card-title>{{ t('player.albumInformation') }}</v-card-title>
          <v-card-subtitle>
            {{ enrichment.identity?.album.data?.title ?? albumTitle }}
          </v-card-subtitle>
        </v-card-item>
        <v-card-text>
          <v-progress-linear
            v-if="enrichment.identityLoading"
            class="mb-4"
            color="primary"
            indeterminate
          />
          <div
            v-if="enrichment.identity?.album.status === 'ready'"
            class="d-flex flex-wrap align-center ga-2 mb-4"
          >
            <v-chip
              v-if="identityMatchText(
                enrichment.identity.album.data?.matchMethod,
                enrichment.identity.album.data?.matchConfidence,
              )"
              prepend-icon="mdi-check-decagram-outline"
              size="small"
              variant="tonal"
            >
              {{ identityMatchText(
                enrichment.identity.album.data?.matchMethod,
                enrichment.identity.album.data?.matchConfidence,
              ) }}
            </v-chip>
            <v-chip v-if="enrichment.identity.album.data?.releaseDate" size="small" variant="outlined">
              {{ t('player.releaseDate') }}: {{ enrichment.identity.album.data.releaseDate }}
            </v-chip>
            <v-chip v-if="enrichment.identity.album.data?.label" size="small" variant="outlined">
              {{ t('player.label') }}: {{ enrichment.identity.album.data.label }}
            </v-chip>
            <v-chip v-if="enrichment.identity.album.data?.releaseType" size="small" variant="outlined">
              {{ t('player.releaseType') }}: {{ enrichment.identity.album.data.releaseType }}
            </v-chip>
            <v-btn
              v-if="enrichment.identity.album.data?.attribution.sourceUrl"
              append-icon="mdi-open-in-new"
              size="small"
              variant="text"
              @click="openExternalUrl(enrichment.identity.album.data.attribution.sourceUrl)"
            >
              MusicBrainz
            </v-btn>
          </div>
          <v-alert
            v-else-if="enrichment.identity?.album.status === 'ambiguous'"
            class="mb-4"
            density="compact"
            type="warning"
            variant="tonal"
          >
            {{ t('player.enrichmentStates.ambiguous') }}
          </v-alert>
          <div
            v-else-if="enrichment.identity && enrichment.identity.album.status !== 'disabled'"
            class="text-medium-emphasis"
          >
            {{ enrichmentStateText(
              enrichment.identity?.album.status,
              enrichment.identity?.album.errorCode,
            ) }}
          </div>
          <WikipediaSummary
            v-if="summaries?.album.status === 'ready' && summaries.album.data"
            :key="summaries.album.data.attribution.sourceUrl ?? summaries.album.data.language"
            :summary="summaries.album.data"
          />
        </v-card-text>
      </v-card>
    </template>
  </div>
</template>

<style scoped>
.now-playing-tab-content {
  max-width: 100%;
}
</style>
