import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { apiRequest } from '@/api/client'
import { useCatalogStore, type TrackPlayStatistics } from '@/stores/catalog'
import { usePlayerStore } from '@/stores/player'
import { usePlaylistsStore } from '@/stores/playlists'
import { useStatisticsStore } from '@/stores/statistics'
import {
  playbackHandoffAction,
  playbackProgressHasStalled,
  releaseMediaSource,
} from '@/utils/mediaPlayback'
import {
  clearMediaSession,
  installMediaSessionHandlers,
  updateMediaSessionPlaybackState,
  updateMediaSessionPosition,
} from '@/utils/mediaSession'
import { PlaybackListenAccumulator } from '@/utils/playbackListenAccumulator'
import { GaplessAudioClock } from '@/utils/gaplessAudioClock'

const MINIMUM_COUNTED_TRACK_SECONDS = 30
const MAXIMUM_COUNTED_PLAY_THRESHOLD_SECONDS = 240
const PLAYBACK_HANDOFF_RETRY_MS = 2500
const PLAYBACK_HANDOFF_TIMEOUT_MS = 30000
const PLAYBACK_ERROR_RETRY_MS = 250
const PLAYBACK_PROGRESS_CHECK_MS = 2000
const PLAYBACK_STALL_TIMEOUT_MS = 10000
const MAXIMUM_STALL_RECOVERY_ATTEMPTS = 2
const PRELOAD_AHEAD_SECONDS = 15
const GAPLESS_STARTUP_TIMEOUT_MS = 350

interface TrackPlayResponse {
  counted: boolean
  statistics: TrackPlayStatistics
}

export function useAudioPlaybackController() {
  const { t } = useI18n()
  const catalog = useCatalogStore()
  const player = usePlayerStore()
  const playlists = usePlaylistsStore()
  const statistics = useStatisticsStore()
  const listenedPlayback = new PlaybackListenAccumulator(player.listenedPlaybackMs)
  const audio = shallowRef<HTMLAudioElement | null>(null)
  const clockAnalyser = shallowRef<AnalyserNode | null>(null)
  const audioSlots: Array<HTMLAudioElement | null> = [null, null, null]
  const currentTime = ref(player.playbackPosition)
  const duration = ref(0)
  const restoredTrackId = ref<number | null>(null)
  const resumeAfterMetadata = ref(player.isPlaying)
  const isRestoringPlayback = ref(player.isPlaying)
  const isRestoringPosition = ref(player.playbackPosition > 0)
  const isSeeking = ref(false)
  const showSeekLoading = ref(false)
  const reportedPlayKey = ref<string | null>(null)
  const currentPlayKey = computed(() => player.currentTrack
    ? `${player.currentTrack.id}:${player.playbackSessionKey}`
    : null)
  const previousUrl = computed(() => player.queue[player.currentIndex - 1]?.streamUrl)
  const nextUrl = computed(() => player.upcomingTrack?.streamUrl)
  const playbackStateText = computed(() => {
    if (player.error) return player.error
    if (player.playbackState === 'ended') return t('player.states.ended')

    return null
  })
  let nextPlayReportListenedMs = 0
  let seekLoadingTimer: ReturnType<typeof window.setTimeout> | null = null
  let seekLoadingClearTimer: ReturnType<typeof window.setTimeout> | null = null
  let playbackHandoffRetryTimer: ReturnType<typeof window.setTimeout> | null = null
  let playbackHandoffTimeoutTimer: ReturnType<typeof window.setTimeout> | null = null
  let playbackErrorRetryTimer: ReturnType<typeof window.setTimeout> | null = null
  let playbackErrorRetryKey: string | null = null
  let playbackProgressTimer: ReturnType<typeof window.setInterval> | null = null
  let lastPlaybackProgressAt = Date.now()
  let lastPlaybackMediaTime = player.playbackPosition
  let stallRecoveryAttempts = 0
  let reloadOnNextResume = false
  let removeMediaSessionHandlers: () => void = () => undefined
  let playbackAttemptId = 0
  let clockActive = false
  let clockStartup: AbortController | null = null
  let clockHandoff: string | undefined
  const clock = new GaplessAudioClock({
    progress: updateClockProgress,
    boundary: finishClockTrack,
    underrun: fallBackFromClock,
  })

  watch(currentPlayKey, (key) => switchAudioSource(key))
  watch([previousUrl, nextUrl], refreshStandbyAudio, { flush: 'post' })
  watch(() => player.gaplessPlayback, () => {
    if (!clockIsEnabled()) clock.retainPrimedStart()
    else primePausedClock()
    refreshStandbyAudio()
  })

  function switchAudioSource(playKey: string | null, allowClock = true) {
    const previous = audio.value
    const url = player.currentTrack?.streamUrl
    clock.retainPrimedStart(allowClock && clockIsEnabled() ? url : undefined)
    const promoteClock = !!url && clockActive && (clockHandoff === url
      || (allowClock && player.isPlaying && clockIsEnabled() && player.playbackPosition === 0 && clock.jumpToUpcoming(url)))
    clockHandoff = undefined
    clockStartup?.abort()
    clockStartup = null
    if (!promoteClock) stopClock()
    const buffered = url ? findStandbyAudio(url) : undefined
    const element = buffered ?? findFreeAudioSlot()
    audio.value = null
    if (previous) {
      delete previous.dataset.playKey
      previous.pause()
    }
    playbackAttemptId += 1
    clearPlaybackHandoffTimers()
    clearPlaybackErrorRetry()
    playbackErrorRetryKey = null
    clearSeekFeedback()
    restoredTrackId.value = null
    reportedPlayKey.value = null
    nextPlayReportListenedMs = 0
    listenedPlayback.reset(player.listenedPlaybackMs)
    currentTime.value = player.playbackPosition
    resetPlaybackProgressWatchdog(player.playbackPosition)
    duration.value = 0
    isRestoringPosition.value = player.playbackPosition > 0
    if (previous) isRestoringPlayback.value = false

    if (!playKey || !url) {
      releaseUnusedStandbyAudio()
      return
    }

    if (promoteClock) {
      activateClock()
      return
    }
    if (allowClock && player.isPlaying && clockIsEnabled()
      && (clock.isPrimed(url) || !buffered || buffered.readyState < buffered.HAVE_FUTURE_DATA)) {
      startClockOrFallback(playKey, url)
      return
    }
    if (!element) return

    audio.value = element
    element.dataset.playKey = playKey
    element.volume = player.volume
    resumeAfterMetadata.value = player.isPlaying && isRestoringPosition.value
    if (!buffered) {
      element.preload = player.isPlaying ? 'auto' : 'metadata'
      if (element.getAttribute('src') === url) element.load()
      else element.src = url
    } else {
      if (element.currentTime > 0) element.currentTime = 0
      syncAudioProgress(false)
    }
    releaseUnusedStandbyAudio()

    if (!player.isPlaying) {
      primePausedClock()
      return
    }
    schedulePlaybackHandoff(playKey)
    // Let the browser start as soon as it has enough data, without waiting for a full buffer.
    if (!resumeAfterMetadata.value) {
      const showError = !isRestoringPlayback.value
      isRestoringPlayback.value = false
      void playAudio(showError)
    } else if (element.readyState >= element.HAVE_METADATA) {
      onLoadedMetadata()
    }
  }

  function setAudioSlot(index: number, element: HTMLAudioElement | null) {
    audioSlots[index] = element
  }

  function findStandbyAudio(url: string) {
    return audioSlots.find(element => element && element !== audio.value
      && !element.error && element.getAttribute('src') === url) ?? undefined
  }

  function findFreeAudioSlot() {
    const inactive = audioSlots.filter(element => element && element !== audio.value)
    return inactive.find(element => !isAdjacentAudio(element)) ?? inactive[0]
  }

  function isAdjacentAudio(element: HTMLAudioElement | null) {
    const source = element?.getAttribute('src')
    return !!source && (source === previousUrl.value || source === nextUrl.value)
  }

  function releaseUnusedStandbyAudio() {
    for (const element of audioSlots) {
      if (element && element !== audio.value && element.hasAttribute('src') && !isAdjacentAudio(element)) {
        releasePlayerMediaSource(element)
      }
    }
  }

  function refreshStandbyAudio() {
    if (clockActive) clock.setUpcoming(clockIsEnabled() ? nextUrl.value : undefined, (player.upcomingTrack?.durationMs ?? 0) / 1000)
    else if (player.isPlaying) clock.retainPrimedStart(clockIsEnabled() ? nextUrl.value : undefined)
    releaseUnusedStandbyAudio()
    prepareUpcomingAudio()
  }

  function clockIsEnabled() {
    return player.gaplessPlayback && typeof AudioContext !== 'undefined'
      && (player.playbackContext === 'album' || player.playbackContext === 'playlist')
  }

  function primePausedClock() {
    const track = player.currentTrack
    if (track && !clockActive && !player.isPlaying && player.playbackPosition === 0 && clockIsEnabled()) {
      clock.primeStart(track.streamUrl, (track.durationMs ?? 0) / 1000)
    }
  }

  function startClockOrFallback(playKey: string, url: string) {
    const attempt = new AbortController()
    clockStartup = attempt
    player.setPlaybackState('loading')
    const fallback = () => {
      if (clockStartup !== attempt || currentPlayKey.value !== playKey) return
      switchAudioSource(playKey, false)
    }
    const deadline = window.setTimeout(fallback, GAPLESS_STARTUP_TIMEOUT_MS)
    attempt.signal.addEventListener('abort', () => window.clearTimeout(deadline), { once: true })
    void clock.start(url, player.playbackPosition, (player.currentTrack?.durationMs ?? 0) / 1000, player.volume, attempt.signal).then(() => {
      if (clockStartup !== attempt || currentPlayKey.value !== playKey) return
      clockStartup = null
      clearTimeout(deadline)
      if (!player.isPlaying) clock.pause()
      activateClock()
    }).catch(fallback)
  }

  function activateClock() {
    clockActive = true
    clockAnalyser.value = clock.analyser
    refreshStandbyAudio()
    duration.value = clock.duration
    currentTime.value = clock.position
    if (player.isPlaying) activatePlayback(null)
  }

  function stopClock() {
    clock.stop()
    clockActive = false
    clockAnalyser.value = null
  }

  function updateClockProgress(position: number) {
    if (!clockActive || !player.isPlaying) return
    duration.value = clock.duration
    currentTime.value = position
    player.setPlaybackPosition(position)
    player.setListenedPlaybackMs(listenedPlayback.observe(position))
    maybeRecordCountedPlay()
  }

  function finishClockTrack(upcomingUrl?: string) {
    if (!clockActive) return
    suspendListenedPlayback(currentTime.value)
    maybeRecordCountedPlay()
    if (upcomingUrl && upcomingUrl === nextUrl.value && clockIsEnabled()) clockHandoff = upcomingUrl
    else stopClock()
    player.setPlaybackPosition(0)
    void player.finishTrack().finally(() => {
      if (clockHandoff) {
        clockHandoff = undefined
        stopClock()
      }
    })
  }

  function fallBackFromClock(position: number) {
    suspendListenedPlayback(position)
    player.setPlaybackPosition(position)
    player.setPlaybackState('loading')
    switchAudioSource(currentPlayKey.value, false)
  }

  function prepareUpcomingAudio() {
    if (player.playbackState !== 'playing') return

    const active = audio.value
    if (!active || !Number.isFinite(active.duration)) return

    const next = nextUrl.value
    const nearEnd = active.duration - active.currentTime <= PRELOAD_AHEAD_SECONDS
    if (next && nearEnd) {
      if (clockIsEnabled()) clock.primeStart(next, (player.upcomingTrack?.durationMs ?? 0) / 1000)
      preloadStandbyAudio(next)
      const prepared = findStandbyAudio(next)
      if (prepared && prepared.readyState < prepared.HAVE_FUTURE_DATA) return
    }

    if (previousUrl.value) preloadStandbyAudio(previousUrl.value)
  }

  function preloadStandbyAudio(url: string) {
    // Keep failed standby sources parked until a real attempt or a queue change.
    if (audioSlots.some(element => element && element !== audio.value && element.getAttribute('src') === url)) return
    const standby = audioSlots.find(element => element && element !== audio.value && !isAdjacentAudio(element))
    if (!standby) return

    standby.preload = 'auto'
    standby.src = url
  }

  watch(
    () => player.isPlaying,
    async (isPlaying) => {
      if (!player.currentTrack) return
      if (clockActive) {
        if (!isPlaying) {
          suspendListenedPlayback(clock.position)
          player.setPlaybackPosition(clock.position)
          clock.pause()
        } else {
          const key = currentPlayKey.value
          try {
            await clock.resume()
            if (clockActive && player.isPlaying && currentPlayKey.value === key) activatePlayback(null)
          } catch {
            if (clockActive && player.isPlaying && currentPlayKey.value === key) fallBackFromClock(clock.position)
          }
        }
        return
      }
      if (clockStartup) return
      if (isPlaying && (!audio.value || (clockIsEnabled() && player.playbackPosition === 0 && audio.value.paused))) {
        switchAudioSource(currentPlayKey.value)
        return
      }
      if (!audio.value) return

      if (isPlaying) {
        if (currentPlayKey.value) schedulePlaybackHandoff(currentPlayKey.value)
        if (resumeAfterMetadata.value || !audio.value.paused) return
        if (reloadOnNextResume) {
          recoverStalledPlayback()
          return
        }
        await playAudio()
      } else {
        playbackAttemptId += 1
        clearPlaybackHandoffTimers()
        audio.value.pause()
      }
    },
  )

  watch(
    () => player.volume,
    (volume) => {
      clock.setVolume(volume)
      if (audio.value) audio.value.volume = volume
    },
    { immediate: true },
  )

  watch(
    [() => Boolean(player.currentTrack), () => player.isPlaying],
    ([hasTrack, isPlaying]) => updateMediaSessionPlaybackState(hasTrack, isPlaying),
    { immediate: true },
  )

  watch(
    [currentTime, duration],
    ([position, mediaDuration]) => updateMediaSessionPosition(position, mediaDuration),
  )

  async function playAudio(showError = true) {
    const element = audio.value
    const playKey = currentPlayKey.value
    const attemptId = ++playbackAttemptId

    if (!element || !playKey) return

    try {
      player.setPlaybackState('loading')
      await element.play()
      if (isCurrentPlaybackAttempt(playKey, element, attemptId) && !element.paused) {
        activatePlayback(element)
      }
    } catch {
      if (!isCurrentPlaybackAttempt(playKey, element, attemptId)) return

      if (showError) {
        player.setError(t('player.playbackError'))
      } else {
        player.pause()
      }
    }
  }

  function togglePlayback() {
    if (player.isPlaying) {
      reloadOnNextResume = reloadOnNextResume || playbackProgressIsStalled(3000)
      player.pause()
    } else if (player.playbackState === 'error') {
      retryPlaybackAfterError()
    } else {
      player.resume()
    }
  }

  function retryPlaybackAfterError() {
    if (!audio.value || !player.currentTrack) return

    clearPlaybackErrorRetry()
    playbackErrorRetryKey = null
    restoredTrackId.value = null
    isRestoringPosition.value = player.playbackPosition > 0
    resumeAfterMetadata.value = true
    isRestoringPlayback.value = false
    resetPlaybackProgressWatchdog(player.playbackPosition)
    player.resume()
    audio.value.load()
  }

  function updateProgress(event?: Event) {
    if (!isCurrentMediaEvent(event)) return

    syncAudioProgress(!isRestoringPosition.value)
    observePlaybackProgress()
    observeListenedPlayback()
    maybeRecordCountedPlay()
    prepareUpcomingAudio()
  }

  function updateDuration(event?: Event) {
    if (!isCurrentMediaEvent(event)) return

    syncAudioProgress(false)
  }

  function syncAudioProgress(persist: boolean) {
    const audioCurrentTime = audio.value?.currentTime ?? 0
    currentTime.value = isRestoringPosition.value && !audioCurrentTime && player.playbackPosition
      ? player.playbackPosition
      : audioCurrentTime
    duration.value = Number.isFinite(audio.value?.duration) ? audio.value?.duration ?? 0 : 0
    if (persist) player.setPlaybackPosition(currentTime.value)
  }

  function seekTo(value: number) {
    if ((!audio.value && !clockActive) || !duration.value || !Number.isFinite(value)) return

    suspendListenedPlayback()
    beginSeekFeedback()
    const target = Math.min(duration.value, Math.max(0, value))
    currentTime.value = target
    player.setPlaybackPosition(target, true)
    if (clockActive) switchAudioSource(currentPlayKey.value)
    else if (audio.value) audio.value.currentTime = target
  }

  function onEnded(event?: Event) {
    if (!isCurrentMediaEvent(event)) return

    suspendListenedPlayback(audio.value?.currentTime)
    maybeRecordCountedPlay()
    player.setPlaybackPosition(0)
    void player.finishTrack()
  }

  function onLoadedMetadata(event?: Event) {
    if (!isCurrentMediaEvent(event)) return

    syncAudioProgress(false)
    restorePlaybackPosition()
    maybeRecordCountedPlay()
    startRequestedPlayback()
  }

  function onCanPlay(event?: Event) {
    if (!isCurrentMediaEvent(event)) return

    if (isRestoringPosition.value) {
      syncAudioProgress(false)
      restorePlaybackPosition()
    }
    startRequestedPlayback()
  }

  function startRequestedPlayback() {
    if (resumeAfterMetadata.value && player.isPlaying) {
      resumeAfterMetadata.value = false
      const showResumeError = !isRestoringPlayback.value
      isRestoringPlayback.value = false
      void playAudio(showResumeError)
    }
  }

  function onError(event?: Event) {
    if (!isCurrentMediaEvent(event)) return

    suspendListenedPlayback(audio.value?.currentTime)
    clearPlaybackHandoffTimers()
    if (retryTransientPlaybackError()) return

    resumeAfterMetadata.value = false
    isRestoringPlayback.value = false
    isRestoringPosition.value = false
    player.setError(t('player.playbackError'))
  }

  function retryTransientPlaybackError() {
    const element = audio.value
    const playKey = currentPlayKey.value
    if (
      !element
      || !playKey
      || !player.isPlaying
      || playbackErrorRetryKey === playKey
    ) return false

    playbackErrorRetryKey = playKey
    playbackAttemptId += 1
    restoredTrackId.value = null
    isRestoringPosition.value = player.playbackPosition > 0
    resumeAfterMetadata.value = true
    isRestoringPlayback.value = false
    player.setPlaybackState('loading')
    playbackErrorRetryTimer = window.setTimeout(() => {
      playbackErrorRetryTimer = null
      if (
        playKey !== currentPlayKey.value
        || element !== audio.value
        || !player.isPlaying
      ) return

      element.load()
      schedulePlaybackHandoff(playKey)
    }, PLAYBACK_ERROR_RETRY_MS)

    return true
  }

  function onLoading(event: Event) {
    if (!isCurrentMediaEvent(event)) return

    if (event.type === 'waiting' && (isSeeking.value || audio.value?.seeking)) {
      suspendListenedPlayback()
      beginSeekFeedback()
      return
    }

    suspendListenedPlayback(audio.value?.currentTime)
    if (event.type === 'waiting' || event.type === 'stalled') {
      reloadOnNextResume = true
    }
    if (player.isPlaying) {
      persistMediaPosition()
      player.setPlaybackState('loading')
      if (
        (event.type === 'waiting' || event.type === 'stalled')
        && currentPlayKey.value
      ) {
        if (playbackHandoffTimeoutTimer) {
          schedulePlaybackHandoffRetry(currentPlayKey.value)
        } else {
          schedulePlaybackHandoff(currentPlayKey.value)
        }
      }
    }
  }

  function onPause(event?: Event) {
    if (!isCurrentMediaEvent(event)) return
    suspendListenedPlayback(audio.value?.currentTime)
    if (!player.currentTrack || player.playbackState === 'ended' || player.playbackState === 'error') return
    if (player.playbackState === 'loading' && resumeAfterMetadata.value) return

    clearPlaybackHandoffTimers()
    player.setPlaybackState('paused')
  }

  function onPlaying(event?: Event) {
    if (!isCurrentMediaEvent(event)) return

    activatePlayback(audio.value)
  }

  function activatePlayback(element: HTMLAudioElement | null) {
    clearPlaybackHandoffTimers()
    endSeekFeedback()
    player.setPlaybackState('playing')
    lastPlaybackProgressAt = Date.now()
    listenedPlayback.resume(element?.currentTime ?? currentTime.value)
    maybeRecordCountedPlay()
    prepareUpcomingAudio()
  }

  function onSeeking(event?: Event) {
    if (!isCurrentMediaEvent(event)) return

    suspendListenedPlayback()
    beginSeekFeedback()
  }

  function onSeeked(event?: Event) {
    if (!isCurrentMediaEvent(event)) return

    syncAudioProgress(true)
    setPlaybackProgressBaseline(audio.value?.currentTime ?? currentTime.value)
    endSeekFeedback()
    if (player.isPlaying && audio.value && !audio.value.paused && !audio.value.seeking) {
      listenedPlayback.resume(audio.value.currentTime)
    }
  }

  function persistCurrentPlaybackState() {
    if (clockActive) {
      suspendListenedPlayback(clock.position)
      player.setPlaybackPosition(clock.position)
      return
    }
    if (!audio.value || !player.currentTrack) return

    suspendListenedPlayback(audio.value.currentTime)
    persistMediaPosition()
  }

  function persistMediaPosition() {
    if (!audio.value) return

    const position = audio.value.currentTime
    if (position > 0 || player.playbackPosition === 0) {
      player.setPlaybackPosition(position)
    }
  }

  function observeListenedPlayback() {
    if (
      !audio.value
      || audio.value.paused
      || audio.value.seeking
      || player.playbackState !== 'playing'
    ) return

    player.setListenedPlaybackMs(listenedPlayback.observe(audio.value.currentTime))
  }

  function suspendListenedPlayback(positionSeconds?: number) {
    player.setListenedPlaybackMs(listenedPlayback.suspend(positionSeconds))
  }

  function maybeRecordCountedPlay() {
    const playKey = currentPlayKey.value
    if (
      !playKey
      || reportedPlayKey.value === playKey
      || player.countedPlaySessionKey === player.playbackSessionKey
      || !player.currentTrack
      || !player.isPlaying
      || !duration.value
    ) return

    if (duration.value <= MINIMUM_COUNTED_TRACK_SECONDS) return

    const requiredMs = Math.min(
      duration.value / 2,
      MAXIMUM_COUNTED_PLAY_THRESHOLD_SECONDS,
    ) * 1000
    const listenedMs = player.listenedPlaybackMs
    if (listenedMs < requiredMs || listenedMs < nextPlayReportListenedMs) return

    reportedPlayKey.value = playKey
    const trackId = player.currentTrack.id
    const sessionKey = player.playbackSessionKey
    void apiRequest<TrackPlayResponse>(`/tracks/${trackId}/plays`, {
      method: 'POST',
      body: JSON.stringify({
        listenedMs,
        durationMs: Math.max(0, Math.round(duration.value * 1000)),
        playedAt: player.playbackStartedAt,
        context: player.playbackContext,
        sessionKey,
      }),
    }).then((result) => {
      if (!result.counted) {
        deferPlayReportRetry(playKey, listenedMs, 1000)
        return
      }

      player.markCurrentPlayCounted(sessionKey)
      catalog.updateTrackPlayStatistics(trackId, result.statistics)
      playlists.updateTrackPlayStatistics(trackId, result.statistics)
      statistics.markHistoryStale()
    }).catch(() => {
      deferPlayReportRetry(playKey, listenedMs, 5000)
    })
  }

  function deferPlayReportRetry(playKey: string, listenedMs: number, delayMs: number) {
    if (currentPlayKey.value !== playKey) return

    if (reportedPlayKey.value === playKey) reportedPlayKey.value = null
    nextPlayReportListenedMs = listenedMs + delayMs
  }

  function restorePlaybackPosition() {
    if (!audio.value || !player.currentTrack || restoredTrackId.value === player.currentTrack.id) {
      isRestoringPosition.value = false
      return
    }

    restoredTrackId.value = player.currentTrack.id
    const position = player.playbackPosition
    if (!position || !Number.isFinite(position)) {
      isRestoringPosition.value = false
      return
    }

    audio.value.currentTime = Math.min(position, duration.value || position)
    currentTime.value = audio.value.currentTime
    isRestoringPosition.value = false
  }

  function beginSeekFeedback() {
    isSeeking.value = true
    if (seekLoadingClearTimer) {
      window.clearTimeout(seekLoadingClearTimer)
      seekLoadingClearTimer = null
    }
    if (!showSeekLoading.value && !seekLoadingTimer) {
      seekLoadingTimer = window.setTimeout(() => {
        showSeekLoading.value = true
        seekLoadingTimer = null
      }, 120)
    }
  }

  function endSeekFeedback() {
    isSeeking.value = false
    if (seekLoadingTimer) {
      window.clearTimeout(seekLoadingTimer)
      seekLoadingTimer = null
    }
    if (!showSeekLoading.value) return

    seekLoadingClearTimer = window.setTimeout(() => {
      showSeekLoading.value = false
      seekLoadingClearTimer = null
    }, 180)
  }

  function clearSeekFeedback() {
    isSeeking.value = false
    showSeekLoading.value = false
    if (seekLoadingTimer) {
      window.clearTimeout(seekLoadingTimer)
      seekLoadingTimer = null
    }
    if (seekLoadingClearTimer) {
      window.clearTimeout(seekLoadingClearTimer)
      seekLoadingClearTimer = null
    }
  }

  function schedulePlaybackHandoff(playKey: string) {
    clearPlaybackHandoffTimers()
    if (
      playKey !== currentPlayKey.value
      || !player.isPlaying
      || player.playbackState !== 'loading'
    ) return

    schedulePlaybackHandoffRetry(playKey)
    playbackHandoffTimeoutTimer = window.setTimeout(() => {
      playbackHandoffTimeoutTimer = null
      failStalledPlaybackHandoff(playKey)
    }, PLAYBACK_HANDOFF_TIMEOUT_MS)
  }

  function schedulePlaybackHandoffRetry(playKey: string) {
    if (playbackHandoffRetryTimer) {
      window.clearTimeout(playbackHandoffRetryTimer)
    }
    playbackHandoffRetryTimer = window.setTimeout(() => {
      playbackHandoffRetryTimer = null
      recoverPlaybackHandoff(playKey)
    }, PLAYBACK_HANDOFF_RETRY_MS)
  }

  function recoverPlaybackHandoff(playKey: string) {
    const element = audio.value
    if (!isPendingPlaybackHandoff(playKey, element)) return

    const action = playbackHandoffAction(element)
    if (action === 'playing') {
      activatePlayback(element)
    } else if (action === 'play') {
      void playAudio()
    } else if (action === 'reload') {
      playbackAttemptId += 1
      resumeAfterMetadata.value = true
      restoredTrackId.value = null
      isRestoringPosition.value = player.playbackPosition > 0
      element.load()
    } else {
      schedulePlaybackHandoffRetry(playKey)
    }
  }

  function failStalledPlaybackHandoff(playKey: string) {
    const element = audio.value
    if (!isPendingPlaybackHandoff(playKey, element)) return

    clearPlaybackHandoffTimers()
    if (playbackHandoffAction(element) === 'playing') {
      activatePlayback(element)
      return
    }

    player.setError(t('player.playbackError'))
  }

  function isPendingPlaybackHandoff(
    playKey: string,
    element: HTMLAudioElement | null,
  ): element is HTMLAudioElement {
    return element !== null
      && playKey === currentPlayKey.value
      && element.dataset.playKey === playKey
      && player.isPlaying
      && player.playbackState === 'loading'
  }

  function clearPlaybackHandoffTimers() {
    if (playbackHandoffRetryTimer) {
      window.clearTimeout(playbackHandoffRetryTimer)
      playbackHandoffRetryTimer = null
    }
    if (playbackHandoffTimeoutTimer) {
      window.clearTimeout(playbackHandoffTimeoutTimer)
      playbackHandoffTimeoutTimer = null
    }
  }

  function clearPlaybackErrorRetry() {
    if (!playbackErrorRetryTimer) return

    window.clearTimeout(playbackErrorRetryTimer)
    playbackErrorRetryTimer = null
  }

  function observePlaybackProgress() {
    const mediaTime = audio.value?.currentTime ?? currentTime.value
    if (mediaTime <= lastPlaybackMediaTime + 0.05) return

    lastPlaybackMediaTime = mediaTime
    lastPlaybackProgressAt = Date.now()
    stallRecoveryAttempts = 0
    reloadOnNextResume = false
  }

  function resetPlaybackProgressWatchdog(mediaTime = 0) {
    setPlaybackProgressBaseline(mediaTime)
    stallRecoveryAttempts = 0
  }

  function setPlaybackProgressBaseline(mediaTime: number) {
    lastPlaybackMediaTime = mediaTime
    lastPlaybackProgressAt = Date.now()
    reloadOnNextResume = false
  }

  function playbackProgressIsStalled(timeoutMs = PLAYBACK_STALL_TIMEOUT_MS) {
    const element = audio.value
    if (!element || !player.isPlaying) return false

    return playbackProgressHasStalled(
      element,
      Date.now() - lastPlaybackProgressAt,
      timeoutMs,
    )
  }

  function checkPlaybackProgress() {
    if (!playbackProgressIsStalled()) return

    recoverStalledPlayback()
  }

  function recoverStalledPlayback() {
    const element = audio.value
    const playKey = currentPlayKey.value
    if (!element || !playKey || !player.isPlaying) return

    if (stallRecoveryAttempts >= MAXIMUM_STALL_RECOVERY_ATTEMPTS) {
      clearPlaybackHandoffTimers()
      player.setError(t('player.playbackError'))
      return
    }

    const recoveryPosition = Number.isFinite(element.currentTime)
      ? element.currentTime
      : currentTime.value

    stallRecoveryAttempts += 1
    reloadOnNextResume = false
    lastPlaybackMediaTime = recoveryPosition
    lastPlaybackProgressAt = Date.now()
    suspendListenedPlayback(recoveryPosition)
    player.setPlaybackPosition(recoveryPosition)
    playbackAttemptId += 1
    clearPlaybackHandoffTimers()
    clearPlaybackErrorRetry()
    playbackErrorRetryKey = null
    restoredTrackId.value = null
    isRestoringPosition.value = recoveryPosition > 0
    resumeAfterMetadata.value = true
    isRestoringPlayback.value = true
    player.setPlaybackState('loading')
    element.load()
    schedulePlaybackHandoff(playKey)
  }

  function releasePlayerMediaSource(element: HTMLAudioElement) {
    delete element.dataset.playKey
    releaseMediaSource(element)
  }

  function isCurrentPlaybackAttempt(
    playKey: string,
    element: HTMLAudioElement,
    attemptId: number,
  ) {
    return playKey === currentPlayKey.value
      && element === audio.value
      && attemptId === playbackAttemptId
  }

  function isCurrentMediaEvent(event?: Event) {
    if (!event) return true
    const target = event.currentTarget

    return target instanceof HTMLAudioElement
      && target === audio.value
      && target.dataset.playKey === currentPlayKey.value
  }

  onBeforeUnmount(() => {
    persistCurrentPlaybackState()
    clockStartup?.abort()
    clockStartup = null
    clock.close()
    window.removeEventListener('beforeunload', persistCurrentPlaybackState)
    clearPlaybackHandoffTimers()
    clearPlaybackErrorRetry()
    if (playbackProgressTimer) window.clearInterval(playbackProgressTimer)
    clearSeekFeedback()
    removeMediaSessionHandlers()
    clearMediaSession()
    for (const element of audioSlots) {
      if (element?.hasAttribute('src')) releasePlayerMediaSource(element)
    }
  })

  onMounted(() => {
    if (currentPlayKey.value) switchAudioSource(currentPlayKey.value)
    window.addEventListener('beforeunload', persistCurrentPlaybackState)
    playbackProgressTimer = window.setInterval(checkPlaybackProgress, PLAYBACK_PROGRESS_CHECK_MS)
    removeMediaSessionHandlers = installMediaSessionHandlers({
      nextTrack: () => void player.next(),
      pause: () => player.pause(),
      play: () => player.playbackState === 'error' ? retryPlaybackAfterError() : player.resume(),
      previousTrack: () => player.previous(),
    })
  })

  return {
    audio,
    clockAnalyser,
    currentTime,
    duration,
    onCanPlay,
    onEnded,
    onError,
    onLoadedMetadata,
    onLoading,
    onPause,
    onPlaying,
    onSeeked,
    onSeeking,
    prepareUpcomingAudio,
    playbackStateText,
    seekTo,
    setAudioSlot,
    showSeekLoading,
    togglePlayback,
    updateDuration,
    updateProgress,
  }
}
