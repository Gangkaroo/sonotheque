<script setup lang="ts">
import { computed, nextTick, onMounted, onScopeDispose, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import EmptyCatalogState from '@/components/EmptyCatalogState.vue'
import CatalogRating from '@/components/CatalogRating.vue'
import CatalogPagination from '@/components/CatalogPagination.vue'
import PageHeader from '@/components/PageHeader.vue'
import TooltipIconButton from '@/components/TooltipIconButton.vue'
import type { Track } from '@/stores/catalog'
import { useFavoritesStore } from '@/stores/favorites'
import { usePlayerStore } from '@/stores/player'
import { useStatisticsStore } from '@/stores/statistics'
import { formatDateTime, formatDuration as duration } from '@/utils/formatters'

const { locale, t } = useI18n()
const favorites = useFavoritesStore()
const player = usePlayerStore()
const statistics = useStatisticsStore()
const activeTab = ref<'recent' | 'most-played-tracks' | 'most-played-albums'>('recent')
const recentPage = ref(1)
const mostPlayedTrackPage = ref(1)
const mostPlayedAlbumPage = ref(1)
const visibleCounts = { recent: ref(2), tracks: ref(2), albums: ref(2) }
const visibleRecentPlays = computed(() => statistics.recentPlays.items.slice(0, visibleCounts.recent.value))
const visibleTracks = computed(() => statistics.mostPlayedTracks.items.slice(0, visibleCounts.tracks.value))
const visibleAlbums = computed(() => statistics.mostPlayedAlbums.items.slice(0, visibleCounts.albums.value))
let renderFrame: number | undefined

// Mount expensive row controls in small batches, yielding to browser input between batches.
watch(() => [activeTab.value, statistics.recentPlays.items, statistics.mostPlayedTracks.items, statistics.mostPlayedAlbums.items] as const,
  ([tab, recent, tracks, albums], previous) => {
    if (renderFrame !== undefined) cancelAnimationFrame(renderFrame)
    if (recent !== previous?.[1]) visibleCounts.recent.value = 2
    if (tracks !== previous?.[2]) visibleCounts.tracks.value = 2
    if (albums !== previous?.[3]) visibleCounts.albums.value = 2
    const count = tab === 'recent' ? visibleCounts.recent : tab === 'most-played-tracks' ? visibleCounts.tracks : visibleCounts.albums
    const total = tab === 'recent' ? recent.length : tab === 'most-played-tracks' ? tracks.length : albums.length
    function renderBatch() {
      renderFrame = undefined
      if (count.value >= total) return
      count.value += 2
      renderFrame = requestAnimationFrame(renderBatch)
    }
    renderFrame = requestAnimationFrame(renderBatch)
  }, { immediate: true })
onScopeDispose(() => {
  if (renderFrame !== undefined) cancelAnimationFrame(renderFrame)
})
const resultsTop = ref<HTMLElement | null>(null)
const loadedRevision = new Map<string, number>()
const currentPage = computed(() => activeTab.value === 'recent' ? recentPage.value
  : activeTab.value === 'most-played-tracks' ? mostPlayedTrackPage.value : mostPlayedAlbumPage.value)
const lastPage = computed(() => activeTab.value === 'recent' ? statistics.recentPlays.lastPage
  : activeTab.value === 'most-played-tracks' ? statistics.mostPlayedTracks.lastPage : statistics.mostPlayedAlbums.lastPage)

function changePage(page: number) {
  if (page === currentPage.value) return
  if (activeTab.value === 'recent') loadRecentPage(page)
  if (activeTab.value === 'most-played-tracks') loadMostPlayedTrackPage(page)
  if (activeTab.value === 'most-played-albums') loadMostPlayedAlbumPage(page)
  void nextTick(() => resultsTop.value?.scrollIntoView({ behavior: 'auto', block: 'start' }))
}

async function loadActiveTab() {
  const tab = activeTab.value
  const revision = statistics.historyRevision
  if (loadedRevision.get(tab) === revision) return
  loadedRevision.set(tab, revision)
  if (tab === 'recent') await statistics.loadRecentPlays(recentPage.value)
  if (tab === 'most-played-tracks') await statistics.loadMostPlayedTracks(mostPlayedTrackPage.value)
  if (tab === 'most-played-albums') await statistics.loadMostPlayedAlbums(mostPlayedAlbumPage.value)
  if (statistics.error) loadedRevision.delete(tab)
}

function formatDate(value?: string | null) {
  return formatDateTime(value, locale.value)
}

function toggleTrack(track: Track, tracks: Track[]) {
  if (player.currentTrack?.id === track.id) {
    if (player.isPlaying) {
      player.pause()
    } else {
      player.resume()
    }
    return
  }

  player.playTrack(track, tracks, 'track-list')
}

function loadRecentPage(page = recentPage.value) {
  recentPage.value = page
  void statistics.loadRecentPlays(page)
}

function loadMostPlayedTrackPage(page = mostPlayedTrackPage.value) {
  mostPlayedTrackPage.value = page
  void statistics.loadMostPlayedTracks(page)
}

function loadMostPlayedAlbumPage(page = mostPlayedAlbumPage.value) {
  mostPlayedAlbumPage.value = page
  void statistics.loadMostPlayedAlbums(page)
}

onMounted(() => {
  void favorites.loadIds()
  void loadActiveTab()
})

watch(
  () => [activeTab.value, statistics.historyRevision],
  () => { void loadActiveTab() },
)
</script>

<template>
  <PageHeader :title="t('history.title')" :description="t('history.description')" icon="mdi-history" />

  <v-alert v-if="statistics.error" class="mb-6" type="error" variant="tonal">{{ statistics.error }}</v-alert>

  <v-card border rounded="xl">
    <v-tabs v-model="activeTab" color="primary">
      <v-tab prepend-icon="mdi-clock-outline" value="recent">{{ t('history.recentPlays') }}</v-tab>
      <v-tab prepend-icon="mdi-headphones" value="most-played-tracks">{{ t('history.mostPlayedTracks') }}</v-tab>
      <v-tab prepend-icon="mdi-headphones-box" value="most-played-albums">{{ t('history.mostPlayedAlbums') }}</v-tab>
    </v-tabs>

    <v-divider />
    <div ref="resultsTop" />
    <CatalogPagination class="my-4" :model-value="currentPage" :length="lastPage" @update:model-value="changePage" />

    <v-window v-model="activeTab">
      <v-window-item value="recent" :transition="false" :reverse-transition="false">
        <v-skeleton-loader v-if="statistics.recentPlaysLoading" type="list-item-three-line@6" />
        <v-list v-else-if="statistics.recentPlays.items.length" lines="three">
          <v-list-item
            v-for="play in visibleRecentPlays"
            :key="play.id"
            v-memo="[play, play.track.rating, player.currentTrack?.id, player.isPlaying, favorites.trackIds, locale]"
            class="track-list-item"
            :class="{ 'current-track': player.currentTrack?.id === play.track.id }"
          >
            <template #prepend>
              <v-avatar class="me-4" rounded="lg" size="64">
                <v-img v-if="play.track.album?.artworkThumbnailUrl" :src="play.track.album.artworkThumbnailUrl" cover />
                <v-icon v-else icon="mdi-album" />
              </v-avatar>
            </template>
            <v-list-item-title class="font-weight-bold">
              <RouterLink class="history-link" :to="{ name: 'track-detail', params: { id: play.track.id } }">
                {{ play.track.title }}
              </RouterLink>
            </v-list-item-title>
            <v-list-item-subtitle>
              <template v-if="play.track.artists.length">
                <template v-for="(artist, index) in play.track.artists" :key="artist.id">
                  <span v-if="index > 0">, </span>
                  <RouterLink class="history-link" :to="{ name: 'artist-detail', params: { id: artist.id } }">
                    {{ artist.name }}
                  </RouterLink>
                </template>
              </template>
              <span v-else>{{ t('catalog.unknownArtist') }}</span>
            </v-list-item-subtitle>
            <v-list-item-subtitle>
              {{ t('history.playedAt', { value: formatDate(play.playedAt) }) }}
              <span aria-hidden="true"> · </span>
              <RouterLink
                v-if="play.track.album"
                class="history-link"
                :to="{ name: 'album-detail', params: { id: play.track.album.id } }"
              >
                {{ play.track.album.title }}
              </RouterLink>
              <span v-else>{{ t('catalog.unknownAlbum') }}</span>
            </v-list-item-subtitle>
            <template #append>
              <div class="track-actions">
                <span class="text-caption text-medium-emphasis">{{ duration(play.track.durationMs) }}</span>
                <CatalogRating
                  :entity-id="play.track.id"
                  entity-type="track"
                  compact
                  :model-value="play.track.rating"
                  responsive
                  size="18"
                  @update:model-value="play.track.rating = $event"
                />
                <TooltipIconButton
                  :text="player.currentTrack?.id === play.track.id && player.isPlaying ? t('player.pause') : t('player.play')"
                  :aria-label="player.currentTrack?.id === play.track.id && player.isPlaying ? t('player.pause') : t('player.play')"
                  :color="player.currentTrack?.id === play.track.id ? 'primary' : undefined"
                  density="comfortable"
                  :icon="player.currentTrack?.id === play.track.id && player.isPlaying ? 'mdi-pause' : 'mdi-play'"
                  variant="text"
                  @click="toggleTrack(play.track, statistics.recentPlays.items.map((item) => item.track))"
                />
                <TooltipIconButton
                  :text="t('tracks.queueTrack')"
                  :aria-label="t('tracks.queueTrack')"
                  density="comfortable"
                  icon="mdi-playlist-plus"
                  variant="text"
                  @click="player.queueTrack(play.track, 'track-list')"
                />
                <TooltipIconButton
                  :text="favorites.isTrackFavorite(play.track.id) ? t('favorites.removeTrack') : t('favorites.addTrack')"
                  :aria-label="favorites.isTrackFavorite(play.track.id) ? t('favorites.removeTrack') : t('favorites.addTrack')"
                  :color="favorites.isTrackFavorite(play.track.id) ? 'primary' : undefined"
                  density="comfortable"
                  :icon="favorites.isTrackFavorite(play.track.id) ? 'mdi-heart' : 'mdi-heart-outline'"
                  variant="text"
                  @click="void favorites.toggleTrack(play.track.id)"
                />
              </div>
            </template>
          </v-list-item>
        </v-list>
        <v-card-text v-else>
          <EmptyCatalogState :title="t('history.emptyRecentTitle')" :description="t('history.emptyRecentDescription')" icon="mdi-history" />
        </v-card-text>
      </v-window-item>

      <v-window-item value="most-played-tracks" :transition="false" :reverse-transition="false">
        <v-skeleton-loader v-if="statistics.mostPlayedTracksLoading" type="list-item-three-line@6" />
        <v-list v-else-if="statistics.mostPlayedTracks.items.length" lines="three">
          <v-list-item
            v-for="track in visibleTracks"
            :key="track.id"
            v-memo="[track, track.rating, track.playStatistics.playCount, player.currentTrack?.id, player.isPlaying, favorites.trackIds, locale]"
            class="track-list-item"
            :class="{ 'current-track': player.currentTrack?.id === track.id }"
          >
            <template #prepend>
              <v-avatar class="me-4" rounded="lg" size="64">
                <v-img v-if="track.album?.artworkThumbnailUrl" :src="track.album.artworkThumbnailUrl" cover />
                <v-icon v-else icon="mdi-album" />
              </v-avatar>
            </template>
            <v-list-item-title class="font-weight-bold">
              <RouterLink class="history-link" :to="{ name: 'track-detail', params: { id: track.id } }">
                {{ track.title }}
              </RouterLink>
            </v-list-item-title>
            <v-list-item-subtitle>
              <template v-if="track.artists.length">
                <template v-for="(artist, index) in track.artists" :key="artist.id">
                  <span v-if="index > 0">, </span>
                  <RouterLink class="history-link" :to="{ name: 'artist-detail', params: { id: artist.id } }">
                    {{ artist.name }}
                  </RouterLink>
                </template>
              </template>
              <span v-else>{{ t('catalog.unknownArtist') }}</span>
            </v-list-item-subtitle>
            <v-list-item-subtitle>
              {{ t('tracks.playCountTooltip', { count: track.playStatistics.playCount }) }}
              <span aria-hidden="true"> · </span>
              <RouterLink
                v-if="track.album"
                class="history-link"
                :to="{ name: 'album-detail', params: { id: track.album.id } }"
              >
                {{ track.album.title }}
              </RouterLink>
              <span v-else>{{ t('catalog.unknownAlbum') }}</span>
            </v-list-item-subtitle>
            <template #append>
              <div class="track-actions">
                <span class="text-caption text-medium-emphasis">{{ duration(track.durationMs) }}</span>
                <CatalogRating
                  :entity-id="track.id"
                  entity-type="track"
                  compact
                  :model-value="track.rating"
                  responsive
                  size="18"
                  @update:model-value="track.rating = $event"
                />
                <TooltipIconButton
                  :text="player.currentTrack?.id === track.id && player.isPlaying ? t('player.pause') : t('player.play')"
                  :aria-label="player.currentTrack?.id === track.id && player.isPlaying ? t('player.pause') : t('player.play')"
                  :color="player.currentTrack?.id === track.id ? 'primary' : undefined"
                  density="comfortable"
                  :icon="player.currentTrack?.id === track.id && player.isPlaying ? 'mdi-pause' : 'mdi-play'"
                  variant="text"
                  @click="toggleTrack(track, statistics.mostPlayedTracks.items)"
                />
                <TooltipIconButton
                  :text="t('tracks.queueTrack')"
                  :aria-label="t('tracks.queueTrack')"
                  density="comfortable"
                  icon="mdi-playlist-plus"
                  variant="text"
                  @click="player.queueTrack(track, 'track-list')"
                />
                <TooltipIconButton
                  :text="favorites.isTrackFavorite(track.id) ? t('favorites.removeTrack') : t('favorites.addTrack')"
                  :aria-label="favorites.isTrackFavorite(track.id) ? t('favorites.removeTrack') : t('favorites.addTrack')"
                  :color="favorites.isTrackFavorite(track.id) ? 'primary' : undefined"
                  density="comfortable"
                  :icon="favorites.isTrackFavorite(track.id) ? 'mdi-heart' : 'mdi-heart-outline'"
                  variant="text"
                  @click="void favorites.toggleTrack(track.id)"
                />
              </div>
            </template>
          </v-list-item>
        </v-list>
        <v-card-text v-else>
          <EmptyCatalogState :title="t('history.emptyMostPlayedTitle')" :description="t('history.emptyMostPlayedDescription')" icon="mdi-chart-bar" />
        </v-card-text>
      </v-window-item>

      <v-window-item value="most-played-albums" :transition="false" :reverse-transition="false">
        <v-skeleton-loader v-if="statistics.mostPlayedAlbumsLoading" type="list-item-three-line@6" />
        <v-list v-else-if="statistics.mostPlayedAlbums.items.length" lines="two">
          <v-list-item
            v-for="album in visibleAlbums"
            :key="album.id"
            v-memo="[album, locale]"
            class="track-list-item"
            :to="{ name: 'album-detail', params: { id: album.id } }"
          >
            <template #prepend>
              <v-avatar class="me-4" rounded="lg" size="64">
                <v-img v-if="album.artworkThumbnailUrl" :src="album.artworkThumbnailUrl" cover />
                <v-icon v-else icon="mdi-album" />
              </v-avatar>
            </template>
            <v-list-item-title class="font-weight-bold">{{ album.title }}</v-list-item-title>
            <v-list-item-subtitle>
              {{ album.primaryArtist?.name ?? t('catalog.unknownArtist') }}
            </v-list-item-subtitle>
            <v-list-item-subtitle>
              {{ t('history.albumPlayCount', { count: album.playCount }) }}
              <template v-if="album.lastPlayedAt">
                <span aria-hidden="true"> · </span>
                {{ t('tracks.lastPlayedAtTooltip', { value: formatDate(album.lastPlayedAt) }) }}
              </template>
            </v-list-item-subtitle>
          </v-list-item>
        </v-list>
        <v-card-text v-else>
          <EmptyCatalogState :title="t('history.emptyMostPlayedAlbumsTitle')" :description="t('history.emptyMostPlayedAlbumsDescription')" icon="mdi-album" />
        </v-card-text>
      </v-window-item>
    </v-window>
    <CatalogPagination class="my-4" :model-value="currentPage" :length="lastPage" @update:model-value="changePage" />
  </v-card>
</template>

<style scoped>
.history-link {
  color: inherit;
  text-decoration: none;
}

.history-link:hover {
  text-decoration: underline;
}

.current-track {
  background: rgba(var(--v-theme-primary), 0.08);
}

.track-list-item {
  transition: background-color 120ms ease;
}

.track-list-item:hover {
  background: rgba(var(--v-theme-on-surface), 0.04);
}

.track-list-item.current-track:hover {
  background: rgba(var(--v-theme-primary), 0.12);
}

.track-actions {
  align-items: center;
  display: flex;
  gap: 4px;
}

.track-actions :deep(.v-btn) {
  min-width: 34px;
  padding-inline: 0;
}
</style>
