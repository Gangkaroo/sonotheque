import { computed, ref, watch } from 'vue'
import { defineStore } from 'pinia'

import { apiRequest } from '@/api/client'
import { withLibraryRootScope } from '@/stores/libraryRootScope'
import type { AlbumDetail, AlbumPlaybackPayload, Track } from '@/stores/catalog'

export type PlayableTrack = Track
export type PlaybackContext = 'album' | 'playlist' | 'track-list' | null
export type PlaybackState = 'idle' | 'loading' | 'playing' | 'paused' | 'ended' | 'error'
export type AlbumPlaybackSort = 'artist' | 'title' | 'year_asc' | 'year_desc' | 'plays' | 'last_played' | 'added'
export type TrackPlaybackSort = 'album' | 'title' | 'year_asc' | 'year_desc' | 'plays' | 'last_played' | 'added'
export type PlaybackPhysicalCopyFilter = 'owned' | 'not_owned' | null

export interface AlbumPlaybackScope {
  type: 'albums'
  libraryRootId: number | null
  libraryRootName: string | null
  search: string
  initial: string | null
  year: number | null
  genreId: number | null
  genreName: string
  labelId: number | null
  labelName: string
  musicianId: number | null
  musicianName: string
  physicalCopy: PlaybackPhysicalCopyFilter
  sort: AlbumPlaybackSort
}

export interface TrackPlaybackScope {
  type: 'tracks'
  libraryRootId: number | null
  libraryRootName: string | null
  search: string
  artistId: number | null
  artistName: string
  genreId: number | null
  genreName: string
  musicianId: number | null
  musicianName: string
  playStatus: 'never' | null
  physicalCopy: PlaybackPhysicalCopyFilter
  sort: TrackPlaybackSort
}

export type CatalogPlaybackScope = AlbumPlaybackScope | TrackPlaybackScope

const PLAYER_STORAGE_KEY = 'sonotheque.player'
const PLAYBACK_PROGRESS_STORAGE_KEY = 'sonotheque.player.progress'
const MAX_PERSISTED_LISTENING_OVERFLOW_MS = 5000
const ALBUM_PLAYBACK_SORTS: AlbumPlaybackSort[] = [
  'artist',
  'title',
  'year_asc',
  'year_desc',
  'plays',
  'last_played',
  'added',
]
const TRACK_PLAYBACK_SORTS: TrackPlaybackSort[] = [
  'album',
  'title',
  'year_asc',
  'year_desc',
  'plays',
  'last_played',
  'added',
]

interface PersistedPlayerState {
  queue?: PlayableTrack[]
  currentIndex?: number
  isPlaying?: boolean
  volume?: number
  continuousPlay?: boolean
  randomPlay?: boolean
  repeatPlay?: boolean
  shufflePlay?: boolean
  gaplessPlayback?: boolean
  queueOrder?: number[] | null
  visualizerEnabled?: boolean
  playbackContext?: PlaybackContext
  playbackScope?: CatalogPlaybackScope | null
}

interface PersistedPlaybackProgress {
  trackId?: number | null
  playbackPosition?: number
  playbackSessionKey?: string | null
  countedPlaySessionKey?: string | null
  listenedPlaybackMs?: number
  playbackStartedAt?: string | null
}

type RestoredPlayerState = PersistedPlayerState & PersistedPlaybackProgress

export const usePlayerStore = defineStore('player', () => {
  const persistedState = readPersistedState()
  const queue = ref<PlayableTrack[]>(persistedState.queue ?? [])
  const currentIndex = ref(normalizeCurrentIndex(persistedState.currentIndex, queue.value))
  const shouldRestorePlayback = currentIndex.value >= 0 && persistedState.isPlaying === true
  const isPlaying = ref(shouldRestorePlayback)
  const playbackState = ref<PlaybackState>(currentIndex.value >= 0 ? shouldRestorePlayback ? 'loading' : 'paused' : 'idle')
  const error = ref<string | null>(null)
  const volume = ref(clampVolume(persistedState.volume ?? 1))
  const repeatPlay = ref(persistedState.repeatPlay === true)
  const continuousPlay = ref(!repeatPlay.value && (persistedState.continuousPlay ?? false))
  const randomPlay = ref(!repeatPlay.value && (persistedState.randomPlay ?? false))
  const shufflePlay = ref(persistedState.shufflePlay === true)
  const gaplessPlayback = ref(persistedState.gaplessPlayback === true)
  const queueOrder = ref(persistedState.queueOrder ?? null)
  const visualizerEnabled = ref(persistedState.visualizerEnabled ?? true)
  const playbackContext = ref<PlaybackContext>(persistedState.playbackContext ?? null)
  const playbackScope = ref<CatalogPlaybackScope | null>(persistedState.playbackScope ?? null)
  const playbackPosition = ref(normalizePlaybackPosition(persistedState.playbackPosition))
  const playbackSessionKey = ref(persistedState.playbackSessionKey ?? createPlaybackSessionKey())
  const countedPlaySessionKey = ref(persistedState.countedPlaySessionKey ?? null)
  const listenedPlaybackMs = ref(normalizeListenedPlaybackMs(persistedState.listenedPlaybackMs))
  const playbackStartedAt = ref(
    currentIndex.value >= 0
      ? persistedState.playbackStartedAt ?? new Date().toISOString()
      : null,
  )
  const loadingNext = ref(false)
  let pendingTrackContinuation: { sessionKey: string; controller: AbortController } | null = null

  const currentTrack = computed(() => {
    return currentIndex.value >= 0 ? queue.value[currentIndex.value] ?? null : null
  })
  const hasPrevious = computed(() => currentIndex.value > 0)
  const repeatTarget = computed(() => {
    const context = playbackContext.value
    return context === 'album' || context === 'playlist' ? context : 'track'
  })
  const shufflesQueue = computed(() => shufflePlay.value && repeatTarget.value !== 'track')
  const repeatsQueue = computed(() => repeatPlay.value && repeatTarget.value !== 'track')
  const skipsQueueForRandomTrack = computed(() => (
    (playbackContext.value === 'track-list' || playbackContext.value === 'playlist')
      && !shufflesQueue.value && continuousPlay.value && randomPlay.value
  ))
  const upcomingTrack = computed(() => {
    if (currentIndex.value < 0 || skipsQueueForRandomTrack.value) return null

    return queue.value[currentIndex.value + 1]
      ?? (repeatsQueue.value && !shufflesQueue.value ? queue.value[0] ?? null : null)
  })
  const hasNext = computed(() => currentIndex.value >= 0 && (
    currentIndex.value < queue.value.length - 1 || continuousPlay.value || repeatsQueue.value
  ))

  function playTrack(
    track: PlayableTrack,
    tracks: PlayableTrack[] = [track],
    context: PlaybackContext = null,
    scope: CatalogPlaybackScope | null = null,
  ) {
    const nextQueue = tracks.length ? [...tracks] : [track]
    const index = nextQueue.indexOf(track)
    const selectedIndex = index >= 0 ? index : nextQueue.findIndex(item => item.id === track.id)
    startQueue(nextQueue, context, scope, Math.max(0, selectedIndex))
  }

  function playTracks(
    tracks: PlayableTrack[],
    context: 'album' | 'playlist',
    scope: AlbumPlaybackScope | null = null,
  ) {
    if (tracks.length) startQueue([...tracks], context, scope)
  }

  function startQueue(
    tracks: PlayableTrack[],
    context: PlaybackContext,
    scope: CatalogPlaybackScope | null,
    selectedIndex?: number,
  ) {
    const shuffled = shufflePlay.value && (context === 'album' || context === 'playlist')
    const order = shuffled ? shuffledIndices(tracks.length, selectedIndex) : null

    startNewPlaybackSession()
    queueOrder.value = order
    queue.value = order ? order.map(index => tracks[index]!) : tracks
    currentIndex.value = order ? 0 : selectedIndex ?? 0
    isPlaying.value = true
    playbackState.value = 'loading'
    error.value = null
    playbackContext.value = context
    playbackScope.value = normalizePlaybackScope(scope)
    playbackPosition.value = 0
  }

  function playAlbum(album: AlbumPlaybackPayload, scope: AlbumPlaybackScope | null = null) {
    playTracks(album.tracks, 'album', scope)
  }

  async function playAlbumById(albumId: number) {
    try {
      const album = await apiRequest<AlbumDetail>(withLibraryRootScope(`/catalog/albums/${albumId}`))
      playAlbum(album)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  function queueTracks(tracks: PlayableTrack[], context: PlaybackContext = null) {
    if (!tracks.length) return

    const wasEmpty = queue.value.length === 0 || currentIndex.value < 0
    if (queueOrder.value) {
      const start = queueOrder.value.reduce((max, index) => Math.max(max, index), -1) + 1
      queueOrder.value = [...queueOrder.value, ...tracks.map((_, index) => start + index)]
    }
    queue.value = [...queue.value, ...tracks]

    if (wasEmpty) {
      currentIndex.value = 0
      isPlaying.value = false
      playbackState.value = 'paused'
      playbackContext.value = context
      playbackScope.value = null
      playbackPosition.value = 0
      if (shufflesQueue.value) shuffleUpcoming(0)
    }
  }

  function queueTrack(track: PlayableTrack, context: PlaybackContext = null) {
    queueTracks([track], context)
  }

  function continueWithTracks(tracks: PlayableTrack[]) {
    const [firstTrack] = tracks
    if (!firstTrack) return

    if (!currentTrack.value) {
      playTrack(firstTrack, tracks, 'track-list')
      return
    }

    queueOrder.value = null
    queue.value = [
      ...queue.value.slice(0, currentIndex.value + 1),
      ...tracks,
    ]
    playbackContext.value = 'track-list'
    playbackScope.value = null
  }

  function queueAlbum(album: AlbumDetail) {
    queueTracks(album.tracks, 'album')
  }

  function refreshQueuedTracks(tracks: PlayableTrack[]) {
    const refreshedById = new Map(tracks.map((track) => [track.id, track]))
    if (!queue.value.some((track) => refreshedById.has(track.id))) return

    queue.value = queue.value.map((track) => refreshedById.get(track.id) ?? track)
  }

  function playQueueIndex(index: number) {
    if (!Number.isInteger(index) || index < 0 || index >= queue.value.length) return

    startNewPlaybackSession()
    currentIndex.value = index
    isPlaying.value = true
    playbackState.value = 'loading'
    error.value = null
    playbackPosition.value = 0
  }

  function removeQueuedTrack(index: number) {
    if (!Number.isInteger(index) || index < 0 || index >= queue.value.length) return

    const removedCurrentTrack = index === currentIndex.value
    const wasPlaying = isPlaying.value
    const nextQueue = queue.value.filter((_, itemIndex) => itemIndex !== index)

    if (!nextQueue.length) {
      stop()
      return
    }

    if (removedCurrentTrack) startNewPlaybackSession()
    queueOrder.value = queueOrder.value?.filter((_, itemIndex) => itemIndex !== index) ?? null
    queue.value = nextQueue

    if (!removedCurrentTrack) {
      if (index < currentIndex.value) currentIndex.value -= 1
      return
    }

    currentIndex.value = Math.min(index, queue.value.length - 1)
    playbackPosition.value = 0
    error.value = null
    isPlaying.value = wasPlaying
    playbackState.value = wasPlaying ? 'loading' : 'paused'
  }

  function moveQueuedTrack(index: number, targetIndex: number) {
    if (
      !Number.isInteger(index)
      || !Number.isInteger(targetIndex)
      || index < 0
      || targetIndex < 0
      || index >= queue.value.length
      || targetIndex >= queue.value.length
      || index === targetIndex
    ) return

    const current = currentIndex.value
    const nextQueue = [...queue.value]
    const item = nextQueue[index]
    if (!item) return

    nextQueue.splice(index, 1)
    nextQueue.splice(targetIndex, 0, item)
    if (queueOrder.value) queueOrder.value = moveInUnshuffledOrder(queueOrder.value, index, targetIndex)
    queue.value = nextQueue
    if (index === current) currentIndex.value = targetIndex
    else if (index < current && targetIndex >= current) currentIndex.value -= 1
    else if (index > current && targetIndex <= current) currentIndex.value += 1
  }

  function clearQueue() {
    stop()
  }

  async function playRandomAlbum(scope: AlbumPlaybackScope | null = null) {
    try {
      const frozenScope = normalizeAlbumPlaybackScope(scope)
      const path = catalogPlaybackPath('/catalog/playback/albums/random', frozenScope)
      const album = await apiRequest<AlbumPlaybackPayload>(path)
      playAlbum(album, frozenScope)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  async function playRandomTrack(scope: TrackPlaybackScope | null = null) {
    try {
      const frozenScope = normalizeTrackPlaybackScope(scope)
      const path = catalogPlaybackPath('/catalog/playback/tracks/random', frozenScope)
      const track = await apiRequest<PlayableTrack>(path)
      playTrack(track, [track], 'track-list', frozenScope)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  function previous() {
    if (!hasPrevious.value) return
    startNewPlaybackSession()
    currentIndex.value -= 1
    isPlaying.value = true
    playbackState.value = 'loading'
    error.value = null
    playbackPosition.value = 0
  }

  async function next() {
    if (!currentTrack.value) {
      isPlaying.value = false
      return
    }

    if (skipsQueueForRandomTrack.value) {
      await loadNextTrack(true)
      return
    }

    if (currentIndex.value < queue.value.length - 1) {
      playQueueIndex(currentIndex.value + 1)
      return
    }

    if (repeatsQueue.value) {
      repeatQueue()
      return
    }

    if (!continuousPlay.value) {
      isPlaying.value = false
      playbackState.value = 'ended'
      return
    }

    if (playbackContext.value === 'album') {
      await loadNextAlbum(randomPlay.value)
      return
    }

    await loadNextTrack(randomPlay.value)
  }

  async function finishTrack() {
    if (repeatPlay.value && repeatTarget.value === 'track') {
      playQueueIndex(currentIndex.value)
      return
    }

    const sessionKey = playbackSessionKey.value
    await next()
    // Repeat can be switched on while a catalog continuation is in flight.
    if (repeatPlay.value && sessionKey === playbackSessionKey.value) {
      if (repeatsQueue.value) repeatQueue()
      else playQueueIndex(currentIndex.value)
    }
  }

  function repeatQueue() {
    if (shufflesQueue.value) shuffleUpcoming(0, true)
    playQueueIndex(0)
  }

  function pause() {
    isPlaying.value = false
    playbackState.value = currentTrack.value ? 'paused' : 'idle'
  }

  function resume() {
    if (!currentTrack.value) return
    isPlaying.value = true
    playbackState.value = 'loading'
    error.value = null
  }

  function stop() {
    currentIndex.value = -1
    queueOrder.value = null
    queue.value = []
    isPlaying.value = false
    playbackState.value = 'idle'
    error.value = null
    playbackContext.value = null
    playbackScope.value = null
    playbackPosition.value = 0
    playbackSessionKey.value = createPlaybackSessionKey()
    countedPlaySessionKey.value = null
    listenedPlaybackMs.value = 0
    playbackStartedAt.value = null
  }

  function setError(message: string) {
    error.value = message
    isPlaying.value = false
    playbackState.value = 'error'
  }

  function setVolume(value: number) {
    volume.value = clampVolume(value)
  }

  function setContinuousPlay(value: boolean) {
    if (value) repeatPlay.value = false
    continuousPlay.value = value
  }

  function setRandomPlay(value: boolean) {
    if (value) repeatPlay.value = false
    randomPlay.value = value
  }

  function setRepeatPlay(value: boolean) {
    if (value) {
      continuousPlay.value = false
      randomPlay.value = false
    }
    repeatPlay.value = value
  }

  function setShufflePlay(value: boolean) {
    if (value === shufflePlay.value) return
    shufflePlay.value = value
    if (!value) {
      restoreUpcomingOrder()
      return
    }
    if (!shufflesQueue.value) return

    const nextIndex = currentIndex.value + 1
    shuffleUpcoming(nextIndex)
    if (nextIndex < queue.value.length && pendingTrackContinuation?.sessionKey === playbackSessionKey.value) {
      const { controller } = pendingTrackContinuation
      pendingTrackContinuation = null
      loadingNext.value = false
      controller.abort()
      playQueueIndex(nextIndex)
    }
  }

  function shuffleUpcoming(start: number, requireNewOrder = false) {
    const count = queue.value.length - start
    if (count < 2) return

    const indices = shuffledIndices(count).map(index => start + index)
    if (requireNewOrder && indices.every((index, offset) => index === start + offset)) {
      const first = indices[0]!
      indices[0] = indices[1]!
      indices[1] = first
    }
    applyUpcomingOrder(start, indices)
  }

  function restoreUpcomingOrder() {
    const order = queueOrder.value
    if (!order) return

    const start = currentIndex.value + 1
    const indices = order.slice(start).map((_, index) => start + index)
      .sort((left, right) => order[left]! - order[right]!)
    applyUpcomingOrder(start, indices)
    queueOrder.value = null
  }

  function applyUpcomingOrder(start: number, indices: number[]) {
    // Keep an ordinal per queue entry so duplicate tracks can be restored independently.
    const order = queueOrder.value ?? queue.value.map((_, index) => index)
    queueOrder.value = [...order.slice(0, start), ...indices.map(index => order[index]!)]
    queue.value = [...queue.value.slice(0, start), ...indices.map(index => queue.value[index]!)]
  }

  function setVisualizerEnabled(value: boolean) {
    visualizerEnabled.value = value
  }

  function setPlaybackPosition(value: number, force = false) {
    const nextPosition = normalizePlaybackPosition(value)
    if (!force && Math.abs(nextPosition - playbackPosition.value) < 0.5) return

    playbackPosition.value = nextPosition
  }

  function setPlaybackState(state: PlaybackState) {
    if (state === 'playing') {
      isPlaying.value = true
      error.value = null
    }

    if (state === 'paused' || state === 'ended' || state === 'idle') {
      isPlaying.value = false
    }

    playbackState.value = state
  }

  function markCurrentPlayCounted(sessionKey: string) {
    if (sessionKey === playbackSessionKey.value) countedPlaySessionKey.value = sessionKey
  }

  function setListenedPlaybackMs(value: number) {
    const normalized = normalizeListenedPlaybackMs(value)
    if (normalized > listenedPlaybackMs.value) {
      listenedPlaybackMs.value = normalized
    }
  }

  function startNewPlaybackSession() {
    listenedPlaybackMs.value = 0
    playbackStartedAt.value = new Date().toISOString()
    countedPlaySessionKey.value = null
    playbackSessionKey.value = createPlaybackSessionKey()
  }

  async function loadNextAlbum(random: boolean) {
    if (!currentTrack.value?.album?.id || loadingNext.value) return

    loadingNext.value = true
    const sessionKey = playbackSessionKey.value
    try {
      const scope = playbackScope.value?.type === 'albums' ? playbackScope.value : null
      const path = random
        ? catalogPlaybackPath('/catalog/playback/albums/random', scope, { exclude: currentTrack.value.album.id })
        : catalogPlaybackPath(`/catalog/playback/albums/${currentTrack.value.album.id}/next`, scope)
      const album = await apiRequest<AlbumPlaybackPayload>(path)
      if (!repeatPlay.value && sessionKey === playbackSessionKey.value) playAlbum(album, scope)
    } catch (cause) {
      if (!repeatPlay.value && sessionKey === playbackSessionKey.value) setError(errorMessage(cause))
    } finally {
      loadingNext.value = false
    }
  }

  async function loadNextTrack(random: boolean) {
    if (!currentTrack.value || loadingNext.value) return

    const request = { sessionKey: playbackSessionKey.value, controller: new AbortController() }
    pendingTrackContinuation = request
    loadingNext.value = true
    const canApply = () => pendingTrackContinuation === request
      && !repeatPlay.value && request.sessionKey === playbackSessionKey.value
    try {
      const scope = playbackScope.value?.type === 'tracks' ? playbackScope.value : null
      const path = random
        ? catalogPlaybackPath('/catalog/playback/tracks/random', scope, { exclude: currentTrack.value.id })
        : catalogPlaybackPath(`/catalog/playback/tracks/${currentTrack.value.id}/next`, scope)
      const track = await apiRequest<PlayableTrack>(path, { signal: request.controller.signal })
      if (canApply()) playTrack(track, [track], 'track-list', scope)
    } catch (cause) {
      if (canApply()) setError(errorMessage(cause))
    } finally {
      if (pendingTrackContinuation === request) {
        pendingTrackContinuation = null
        loadingNext.value = false
      }
    }
  }

  watch(
    () => ({
      queue: queue.value,
      currentIndex: currentIndex.value,
      isPlaying: isPlaying.value,
      volume: volume.value,
      continuousPlay: continuousPlay.value,
      randomPlay: randomPlay.value,
      repeatPlay: repeatPlay.value,
      shufflePlay: shufflePlay.value,
      gaplessPlayback: gaplessPlayback.value,
      queueOrder: queueOrder.value,
      visualizerEnabled: visualizerEnabled.value,
      playbackContext: playbackContext.value,
      playbackScope: playbackScope.value,
    }),
    persistPlayerState,
    { deep: true, flush: 'sync' },
  )

  watch(
    () => ({
      trackId: currentTrack.value?.id ?? null,
      playbackPosition: playbackPosition.value,
      playbackSessionKey: playbackSessionKey.value,
      countedPlaySessionKey: countedPlaySessionKey.value,
      listenedPlaybackMs: listenedPlaybackMs.value,
      playbackStartedAt: playbackStartedAt.value,
    }),
    persistPlaybackProgress,
    { flush: 'sync' },
  )

  return {
    queue,
    currentIndex,
    currentTrack,
    upcomingTrack,
    isPlaying,
    playbackState,
    error,
    volume,
    continuousPlay,
    randomPlay,
    repeatPlay,
    shufflePlay,
    gaplessPlayback,
    repeatTarget,
    visualizerEnabled,
    playbackContext,
    playbackScope,
    playbackPosition,
    playbackSessionKey,
    countedPlaySessionKey,
    listenedPlaybackMs,
    playbackStartedAt,
    loadingNext,
    hasPrevious,
    hasNext,
    playTrack,
    playTracks,
    playAlbum,
    playAlbumById,
    queueTracks,
    queueTrack,
    continueWithTracks,
    queueAlbum,
    refreshQueuedTracks,
    playQueueIndex,
    removeQueuedTrack,
    moveQueuedTrack,
    clearQueue,
    playRandomAlbum,
    playRandomTrack,
    previous,
    next,
    finishTrack,
    pause,
    resume,
    stop,
    setError,
    setVolume,
    setContinuousPlay,
    setRandomPlay,
    setRepeatPlay,
    setShufflePlay,
    setVisualizerEnabled,
    setPlaybackPosition,
    setPlaybackState,
    markCurrentPlayCounted,
    setListenedPlaybackMs,
  }
})

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : 'Playback could not continue.'
}

function moveInUnshuffledOrder(order: number[], index: number, targetIndex: number) {
  const shuffled = [...order]
  const [moved] = shuffled.splice(index, 1)
  // Insert before the same successor in both orders, leaving all other ranks relative to each other.
  const successor = shuffled[targetIndex]
  const unshuffled = [...shuffled].sort((left, right) => left - right)
  const insertion = successor === undefined ? unshuffled.length : unshuffled.indexOf(successor)
  unshuffled.splice(insertion, 0, moved!)
  shuffled.splice(targetIndex, 0, moved!)
  const ranks = new Map(unshuffled.map((rank, newRank) => [rank, newRank]))
  return shuffled.map(rank => ranks.get(rank)!)
}

function shuffledIndices(length: number, first?: number) {
  const indices = Array.from({ length }, (_, index) => index).filter(index => index !== first)
  for (let index = indices.length - 1; index > 0; index--) {
    const target = Math.floor(Math.random() * (index + 1))
    const item = indices[index]!
    indices[index] = indices[target]!
    indices[target] = item
  }
  return first === undefined ? indices : [first, ...indices]
}

function readPersistedState(): RestoredPlayerState {
  try {
    const playerState = readStorage<PersistedPlayerState>(PLAYER_STORAGE_KEY)
    const progress = readStorage<PersistedPlaybackProgress>(PLAYBACK_PROGRESS_STORAGE_KEY)
    const currentIndex = normalizeCurrentIndex(playerState.currentIndex, playerState.queue ?? [])
    const progressMatchesTrack = currentIndex >= 0
      && progress.trackId === playerState.queue?.[currentIndex]?.id
    const listenedPlaybackMs = normalizeListenedPlaybackMs(progress.listenedPlaybackMs)
    const playbackStartedAt = typeof progress.playbackStartedAt === 'string'
      && Number.isFinite(Date.parse(progress.playbackStartedAt))
      ? progress.playbackStartedAt
      : null
    const elapsedSessionMs = playbackStartedAt === null
      ? null
      : Math.max(0, Date.now() - Date.parse(playbackStartedAt))
    const listeningStateValid = progressMatchesTrack
      && (
        listenedPlaybackMs === 0
        || (
          elapsedSessionMs !== null
          && listenedPlaybackMs <= elapsedSessionMs + MAX_PERSISTED_LISTENING_OVERFLOW_MS
        )
      )

    return {
      queue: Array.isArray(playerState.queue) ? playerState.queue : [],
      currentIndex,
      isPlaying: playerState.isPlaying === true,
      volume: playerState.volume,
      continuousPlay: playerState.continuousPlay,
      randomPlay: playerState.randomPlay,
      repeatPlay: playerState.repeatPlay,
      shufflePlay: playerState.shufflePlay,
      gaplessPlayback: playerState.gaplessPlayback,
      queueOrder: playerState.shufflePlay === true
        && Array.isArray(playerState.queueOrder)
        && playerState.queueOrder.length === playerState.queue?.length
        && playerState.queueOrder.every(index => Number.isSafeInteger(index) && index >= 0)
        ? playerState.queueOrder : null,
      visualizerEnabled: playerState.visualizerEnabled,
      playbackContext: playerState.playbackContext === 'album'
        || playerState.playbackContext === 'playlist'
        || playerState.playbackContext === 'track-list'
        ? playerState.playbackContext
        : null,
      playbackScope: normalizePlaybackScope(playerState.playbackScope),
      playbackPosition: progressMatchesTrack ? progress.playbackPosition : 0,
      playbackSessionKey: listeningStateValid && typeof progress.playbackSessionKey === 'string'
        ? progress.playbackSessionKey
        : null,
      countedPlaySessionKey: listeningStateValid && typeof progress.countedPlaySessionKey === 'string'
        ? progress.countedPlaySessionKey
        : null,
      listenedPlaybackMs: listeningStateValid ? listenedPlaybackMs : 0,
      playbackStartedAt: listeningStateValid ? playbackStartedAt : null,
    }
  } catch {
    return {}
  }
}

function readStorage<T extends object>(key: string): T {
  try {
    const value = localStorage.getItem(key)
    return value ? JSON.parse(value) as T : {} as T
  } catch {
    return {} as T
  }
}

function persistPlayerState(state: PersistedPlayerState) {
  try {
    localStorage.setItem(PLAYER_STORAGE_KEY, JSON.stringify({
      queue: state.queue ?? [],
      currentIndex: normalizeCurrentIndex(state.currentIndex, state.queue ?? []),
      isPlaying: state.isPlaying === true && normalizeCurrentIndex(state.currentIndex, state.queue ?? []) >= 0,
      volume: clampVolume(state.volume ?? 1),
      continuousPlay: state.continuousPlay ?? false,
      randomPlay: state.randomPlay ?? false,
      repeatPlay: state.repeatPlay ?? false,
      shufflePlay: state.shufflePlay ?? false,
      gaplessPlayback: state.gaplessPlayback ?? false,
      queueOrder: state.queueOrder ?? null,
      visualizerEnabled: state.visualizerEnabled ?? true,
      playbackContext: state.playbackContext ?? null,
      playbackScope: normalizePlaybackScope(state.playbackScope),
    }))
  } catch {
    // Persistence is a convenience. Playback should keep working when storage is unavailable.
  }
}

function persistPlaybackProgress(progress: PersistedPlaybackProgress) {
  try {
    localStorage.setItem(PLAYBACK_PROGRESS_STORAGE_KEY, JSON.stringify({
      trackId: progress.trackId ?? null,
      playbackPosition: normalizePlaybackPosition(progress.playbackPosition),
      playbackSessionKey: progress.playbackSessionKey ?? null,
      countedPlaySessionKey: progress.countedPlaySessionKey ?? null,
      listenedPlaybackMs: normalizeListenedPlaybackMs(progress.listenedPlaybackMs),
      playbackStartedAt: progress.playbackStartedAt ?? null,
    }))
  } catch {
    // Persistence is a convenience. Playback should keep working when storage is unavailable.
  }
}

function normalizeCurrentIndex(index: number | undefined, queue: PlayableTrack[]) {
  return Number.isInteger(index) && index !== undefined && index >= 0 && index < queue.length ? index : -1
}

function clampVolume(value: number) {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 1))
}

function normalizePlaybackPosition(value: number | undefined) {
  return Number.isFinite(value) && value !== undefined && value > 0 ? value : 0
}

function normalizeListenedPlaybackMs(value: number | undefined) {
  return Number.isFinite(value) && value !== undefined && value > 0 ? Math.round(value) : 0
}

function createPlaybackSessionKey() {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID()

  return `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function catalogPlaybackPath(
  path: string,
  scope: CatalogPlaybackScope | null,
  extraParameters: Record<string, string | number> = {},
) {
  const url = new URL(path, 'http://sonotheque.local')

  for (const [key, value] of Object.entries(extraParameters)) {
    url.searchParams.set(key, String(value))
  }

  if (scope === null) {
    return withLibraryRootScope(`${url.pathname}${url.search}`)
  }

  if (scope.libraryRootId !== null) url.searchParams.set('libraryRoot', String(scope.libraryRootId))
  if (scope.search) url.searchParams.set('search', scope.search)
  if (scope.type === 'tracks' && scope.artistId !== null) {
    url.searchParams.set('artist', String(scope.artistId))
  }
  if (scope.genreId !== null) url.searchParams.set('genre', String(scope.genreId))
  if (scope.type === 'albums' && scope.labelId !== null) {
    url.searchParams.set('label', String(scope.labelId))
  }
  if (scope.musicianId !== null) url.searchParams.set('musician', String(scope.musicianId))
  if (scope.physicalCopy !== null) url.searchParams.set('physicalCopy', scope.physicalCopy)
  if (scope.type === 'albums') {
    if (scope.initial) url.searchParams.set('initial', scope.initial)
    if (scope.year !== null) url.searchParams.set('year', String(scope.year))
  } else if (scope.playStatus !== null) {
    url.searchParams.set('playStatus', scope.playStatus)
  }
  url.searchParams.set('sort', scope.sort)

  return `${url.pathname}${url.search}`
}

function normalizePlaybackScope(scope: unknown): CatalogPlaybackScope | null {
  if (!scope || typeof scope !== 'object') return null

  const value = scope as Partial<CatalogPlaybackScope>

  if (value.type === 'albums') return normalizeAlbumPlaybackScope(value)
  if (value.type === 'tracks') return normalizeTrackPlaybackScope(value)

  return null
}

function normalizeAlbumPlaybackScope(scope: unknown): AlbumPlaybackScope | null {
  if (!scope || typeof scope !== 'object') return null

  const value = scope as Partial<AlbumPlaybackScope>
  if (value.type !== 'albums') return null

  const initial = typeof value.initial === 'string' && /^(#|[A-Z])$/.test(value.initial)
    ? value.initial
    : null
  const physicalCopy = value.physicalCopy === 'owned' || value.physicalCopy === 'not_owned'
    ? value.physicalCopy
    : null
  const sort = ALBUM_PLAYBACK_SORTS.includes(value.sort as AlbumPlaybackSort)
    ? value.sort as AlbumPlaybackSort
    : 'artist'

  return {
    type: 'albums',
    libraryRootId: positiveInteger(value.libraryRootId),
    libraryRootName: typeof value.libraryRootName === 'string' && value.libraryRootName.trim()
      ? value.libraryRootName.trim()
      : null,
    search: typeof value.search === 'string' ? value.search.trim() : '',
    initial,
    year: positiveInteger(value.year),
    genreId: positiveInteger(value.genreId),
    genreName: typeof value.genreName === 'string' ? value.genreName.trim() : '',
    labelId: positiveInteger(value.labelId),
    labelName: typeof value.labelName === 'string' ? value.labelName.trim() : '',
    musicianId: positiveInteger(value.musicianId),
    musicianName: typeof value.musicianName === 'string' ? value.musicianName.trim() : '',
    physicalCopy,
    sort,
  }
}

function normalizeTrackPlaybackScope(scope: unknown): TrackPlaybackScope | null {
  if (!scope || typeof scope !== 'object') return null

  const value = scope as Partial<TrackPlaybackScope>
  if (value.type !== 'tracks') return null

  const physicalCopy = value.physicalCopy === 'owned' || value.physicalCopy === 'not_owned'
    ? value.physicalCopy
    : null
  const sort = TRACK_PLAYBACK_SORTS.includes(value.sort as TrackPlaybackSort)
    ? value.sort as TrackPlaybackSort
    : 'album'

  return {
    type: 'tracks',
    libraryRootId: positiveInteger(value.libraryRootId),
    libraryRootName: typeof value.libraryRootName === 'string' && value.libraryRootName.trim()
      ? value.libraryRootName.trim()
      : null,
    search: typeof value.search === 'string' ? value.search.trim() : '',
    artistId: positiveInteger(value.artistId),
    artistName: typeof value.artistName === 'string' ? value.artistName.trim() : '',
    genreId: positiveInteger(value.genreId),
    genreName: typeof value.genreName === 'string' ? value.genreName.trim() : '',
    musicianId: positiveInteger(value.musicianId),
    musicianName: typeof value.musicianName === 'string' ? value.musicianName.trim() : '',
    playStatus: value.playStatus === 'never' ? 'never' : null,
    physicalCopy,
    sort,
  }
}

function positiveInteger(value: unknown): number | null {
  return Number.isInteger(value) && Number(value) > 0 ? Number(value) : null
}
