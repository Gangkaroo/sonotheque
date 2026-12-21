import { createPinia, setActivePinia } from 'pinia'
import { nextTick, watch } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AlbumDetail, Track } from '@/stores/catalog'
import {
  usePlayerStore,
  type AlbumPlaybackScope,
  type TrackPlaybackScope,
} from '@/stores/player'

const tracks: Track[] = [
  {
    id: 1,
    title: 'First',
    streamUrl: '/api/tracks/1/stream',
    album: { id: 10, title: 'Album' },
    artists: [{ id: 100, name: 'Artist' }],
  },
  {
    id: 2,
    title: 'Second',
    streamUrl: '/api/tracks/2/stream',
    album: { id: 10, title: 'Album' },
    artists: [{ id: 100, name: 'Artist' }],
  },
]
const shuffleTracks = [...tracks, { ...tracks[0]!, id: 3, title: 'Third', streamUrl: '/api/tracks/3/stream' }]
const emptyAlbumTechnical = {
  fileTypes: [],
  bitrateMinimum: null,
  bitrateMaximum: null,
  bitrateModes: [],
  encoderSettings: [],
}

describe('player store', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    setActivePinia(createPinia())
    localStorage.clear()
    vi.unstubAllGlobals()
  })

  it('plays a track with its page queue and moves through the queue', async () => {
    const player = usePlayerStore()

    player.playTrack(tracks[0], tracks)

    expect(player.currentTrack?.title).toBe('First')
    expect(player.isPlaying).toBe(true)
    expect(player.playbackState).toBe('loading')
    expect(player.hasNext).toBe(true)

    await player.next()
    expect(player.currentTrack?.title).toBe('Second')
    expect(player.playbackState).toBe('loading')
    expect(player.hasPrevious).toBe(true)

    player.previous()
    expect(player.currentTrack?.title).toBe('First')
    expect(player.playbackState).toBe('loading')
  })

  it('refreshes queued metadata without restarting playback', () => {
    const player = usePlayerStore()
    player.playTrack(tracks[0], tracks)
    const sessionKey = player.playbackSessionKey

    player.refreshQueuedTracks([{
      ...tracks[0],
      title: 'Updated title',
      album: { id: 10, title: 'Updated album' },
    }])

    expect(player.currentTrack?.title).toBe('Updated title')
    expect(player.currentTrack?.album?.title).toBe('Updated album')
    expect(player.queue[1].title).toBe('Second')
    expect(player.playbackSessionKey).toBe(sessionKey)
  })

  it('publishes one settled playback identity when replacing an album queue', async () => {
    const player = usePlayerStore()
    const identities: string[] = []
    watch(
      () => `${player.currentTrack?.id ?? 'none'}:${player.playbackSessionKey}`,
      identity => identities.push(identity),
    )
    player.playAlbum({
      id: 10,
      title: 'Album',
      primaryArtist: { id: 100, name: 'Artist' },
      libraryRoot: null,
      trackCount: tracks.length,
      personalMetadata: { hasPhysicalCopy: false },
      genres: [],
      recordLabels: [],
      technical: emptyAlbumTechnical,
      additionalTags: [],
      tracks,
    })
    await nextTick()
    identities.length = 0

    const nextTrack: Track = {
      id: 3,
      title: 'Next album',
      streamUrl: '/api/tracks/3/stream',
      album: { id: 11, title: 'Next album' },
      artists: [{ id: 100, name: 'Artist' }],
    }
    player.playAlbum({
      id: 11,
      title: 'Next album',
      primaryArtist: { id: 100, name: 'Artist' },
      libraryRoot: null,
      trackCount: 1,
      personalMetadata: { hasPhysicalCopy: false },
      genres: [],
      recordLabels: [],
      technical: emptyAlbumTechnical,
      additionalTags: [],
      tracks: [nextTrack],
    })
    await nextTick()

    expect(identities).toEqual([`${nextTrack.id}:${player.playbackSessionKey}`])
  })

  it('loads and plays an album by id', async () => {
    const album: AlbumDetail = {
      id: 10,
      title: 'Album',
      primaryArtist: { id: 100, name: 'Artist' },
      libraryRoot: null,
      trackCount: tracks.length,
      personalMetadata: { hasPhysicalCopy: false },
      genres: [],
      recordLabels: [],
      technical: emptyAlbumTechnical,
      additionalTags: [],
      tracks,
    }
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(album), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const player = usePlayerStore()

    await player.playAlbumById(album.id)

    expect(fetchMock).toHaveBeenCalledWith('/api/catalog/albums/10', expect.any(Object))
    expect(player.queue).toHaveLength(2)
    expect(player.currentTrack?.title).toBe('First')
    expect(player.playbackContext).toBe('album')
  })

  it('keeps a frozen album filter scope for continuous random playback', async () => {
    const nextTrack: Track = {
      id: 3,
      title: 'Scoped next',
      streamUrl: '/api/tracks/3/stream',
      album: { id: 11, title: 'Scoped next album' },
      artists: [{ id: 100, name: 'Artist' }],
    }
    const firstAlbum: AlbumDetail = {
      id: 10,
      title: 'Album',
      primaryArtist: { id: 100, name: 'Artist' },
      libraryRoot: null,
      trackCount: 1,
      personalMetadata: { hasPhysicalCopy: true },
      genres: [],
      recordLabels: [],
      technical: emptyAlbumTechnical,
      additionalTags: [],
      tracks: [tracks[0]],
    }
    const nextAlbum: AlbumDetail = {
      id: 11,
      title: 'Scoped next album',
      primaryArtist: { id: 100, name: 'Artist' },
      libraryRoot: null,
      trackCount: 1,
      personalMetadata: { hasPhysicalCopy: true },
      genres: [],
      recordLabels: [],
      technical: emptyAlbumTechnical,
      additionalTags: [],
      tracks: [nextTrack],
    }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(firstAlbum), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(nextAlbum), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const player = usePlayerStore()
    const scope: AlbumPlaybackScope = {
      type: 'albums',
      libraryRootId: 7,
      libraryRootName: 'Archive',
      search: 'Alpha Artist',
      initial: 'A',
      year: 2001,
      genreId: 12,
      genreName: 'Rock',
      labelId: 14,
      labelName: 'Scoped Label',
      musicianId: null,
      musicianName: '',
      physicalCopy: 'owned',
      sort: 'year_desc',
    }

    await player.playRandomAlbum(scope)
    player.setContinuousPlay(true)
    player.setRandomPlay(true)
    await player.next()

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/catalog/playback/albums/random?libraryRoot=7&search=Alpha+Artist&genre=12&label=14&physicalCopy=owned&initial=A&year=2001&sort=year_desc',
      expect.any(Object),
    )
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/catalog/playback/albums/random?exclude=10&libraryRoot=7&search=Alpha+Artist&genre=12&label=14&physicalCopy=owned&initial=A&year=2001&sort=year_desc',
      expect.any(Object),
    )
    expect(player.currentTrack?.title).toBe('Scoped next')
    expect(player.playbackScope).toEqual(scope)

    setActivePinia(createPinia())
    expect(usePlayerStore().playbackScope).toEqual(scope)
  })

  it('keeps a frozen track filter scope for continuous random playback', async () => {
    const nextTrack: Track = {
      id: 3,
      title: 'Scoped random track',
      streamUrl: '/api/tracks/3/stream',
      album: { id: 11, title: 'Other Album' },
      artists: [{ id: 101, name: 'Other Artist' }],
    }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(tracks[0]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(nextTrack), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const player = usePlayerStore()
    const scope: TrackPlaybackScope = {
      type: 'tracks',
      libraryRootId: 7,
      libraryRootName: 'Archive',
      search: 'Alpha Track',
      artistId: 101,
      artistName: 'Alpha Artist',
      genreId: 12,
      genreName: 'Rock',
      musicianId: null,
      musicianName: '',
      playStatus: 'never',
      physicalCopy: 'owned',
      sort: 'year_desc',
    }

    await player.playRandomTrack(scope)
    player.setContinuousPlay(true)
    player.setRandomPlay(true)
    await player.next()

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/catalog/playback/tracks/random?libraryRoot=7&search=Alpha+Track&artist=101&genre=12&physicalCopy=owned&playStatus=never&sort=year_desc',
      expect.any(Object),
    )
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/catalog/playback/tracks/random?exclude=1&libraryRoot=7&search=Alpha+Track&artist=101&genre=12&physicalCopy=owned&playStatus=never&sort=year_desc',
      expect.any(Object),
    )
    expect(player.currentTrack?.title).toBe('Scoped random track')
    expect(player.playbackScope).toEqual(scope)
  })

  it('loads a random next track when continuous random track-list playback is enabled', async () => {
    const nextTrack: Track = {
      id: 3,
      title: 'Random next',
      streamUrl: '/api/tracks/3/stream',
      album: { id: 11, title: 'Other Album' },
      artists: [{ id: 101, name: 'Other Artist' }],
    }
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(nextTrack), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const player = usePlayerStore()

    player.playTrack(tracks[0], tracks, 'track-list')
    player.setContinuousPlay(true)
    player.setRandomPlay(true)
    await player.next()

    expect(player.currentTrack?.title).toBe('Random next')
    expect(player.playbackContext).toBe('track-list')
    expect(fetchMock).toHaveBeenCalledWith('/api/catalog/playback/tracks/random?exclude=1', expect.any(Object))
  })

  it('queues tracks without interrupting the current track', () => {
    const player = usePlayerStore()
    const queuedTrack: Track = {
      id: 3,
      title: 'Queued',
      streamUrl: '/api/tracks/3/stream',
      album: { id: 11, title: 'Other Album' },
      artists: [{ id: 101, name: 'Other Artist' }],
    }

    player.playTrack(tracks[0], tracks, 'track-list')
    player.setPlaybackState('playing')
    player.queueTrack(queuedTrack)

    expect(player.queue.map((track) => track.title)).toEqual(['First', 'Second', 'Queued'])
    expect(player.currentTrack?.title).toBe('First')
    expect(player.playbackState).toBe('playing')
  })

  it('continues with reviewed tracks without interrupting the current track', () => {
    const player = usePlayerStore()
    const matches: Track[] = [
      {
        id: 3,
        title: 'First match',
        streamUrl: '/api/tracks/3/stream',
        album: { id: 11, title: 'Other Album' },
        artists: [{ id: 101, name: 'Other Artist' }],
      },
      {
        id: 4,
        title: 'Second match',
        streamUrl: '/api/tracks/4/stream',
        album: { id: 12, title: 'Another Album' },
        artists: [{ id: 102, name: 'Another Artist' }],
      },
    ]

    player.playTrack(tracks[1], tracks, 'album')
    player.setPlaybackState('playing')
    const playbackSessionKey = player.playbackSessionKey

    player.continueWithTracks(matches)

    expect(player.queue.map((track) => track.title)).toEqual([
      'First',
      'Second',
      'First match',
      'Second match',
    ])
    expect(player.currentTrack?.title).toBe('Second')
    expect(player.currentIndex).toBe(1)
    expect(player.playbackState).toBe('playing')
    expect(player.playbackSessionKey).toBe(playbackSessionKey)
    expect(player.playbackContext).toBe('track-list')
  })

  it('prepares queued tracks paused when the queue is empty', () => {
    const player = usePlayerStore()

    player.queueTracks(tracks, 'album')

    expect(player.queue).toHaveLength(2)
    expect(player.currentTrack?.title).toBe('First')
    expect(player.isPlaying).toBe(false)
    expect(player.playbackState).toBe('paused')
    expect(player.playbackContext).toBe('album')
  })

  it('jumps to queued tracks and removes queue entries', () => {
    const player = usePlayerStore()

    player.playTrack(tracks[0], tracks)
    player.playQueueIndex(1)
    expect(player.currentTrack?.title).toBe('Second')
    expect(player.playbackState).toBe('loading')

    player.removeQueuedTrack(0)
    expect(player.queue.map((track) => track.title)).toEqual(['Second'])
    expect(player.currentTrack?.title).toBe('Second')

    player.removeQueuedTrack(0)
    expect(player.queue).toEqual([])
    expect(player.currentTrack).toBeNull()
    expect(player.playbackState).toBe('idle')
  })

  it('removes the current queue entry and continues with the next track', () => {
    const player = usePlayerStore()

    player.playTrack(tracks[0], tracks)
    player.setPlaybackState('playing')

    player.removeQueuedTrack(0)

    expect(player.queue.map((track) => track.title)).toEqual(['Second'])
    expect(player.currentTrack?.title).toBe('Second')
    expect(player.isPlaying).toBe(true)
    expect(player.playbackState).toBe('loading')
  })

  it('moves queued tracks to a target position without changing the active track', () => {
    const player = usePlayerStore()

    player.playTrack(tracks[0], tracks)
    player.playQueueIndex(1)

    player.moveQueuedTrack(1, 0)

    expect(player.queue.map((track) => track.title)).toEqual(['Second', 'First'])
    expect(player.currentTrack?.title).toBe('Second')
    expect(player.currentIndex).toBe(0)
  })

  it('clears the queue', () => {
    const player = usePlayerStore()

    player.playTrack(tracks[0], tracks)
    player.clearQueue()

    expect(player.queue).toEqual([])
    expect(player.currentTrack).toBeNull()
    expect(player.playbackState).toBe('idle')
  })

  it('stops playback and records playback errors', () => {
    const player = usePlayerStore()

    player.playTrack(tracks[0], tracks)
    player.setError('Nope')

    expect(player.error).toBe('Nope')
    expect(player.isPlaying).toBe(false)
    expect(player.playbackState).toBe('error')

    player.stop()
    expect(player.currentTrack).toBeNull()
    expect(player.queue).toEqual([])
    expect(player.playbackState).toBe('idle')
  })

  it('keeps volume between silent and full volume', () => {
    const player = usePlayerStore()

    player.setVolume(0.42)
    expect(player.volume).toBe(0.42)

    player.setVolume(2)
    expect(player.volume).toBe(1)

    player.setVolume(-1)
    expect(player.volume).toBe(0)
  })

  it('persists player settings, queue, context, position, and active playback between store instances', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-23T10:00:00Z'))
    const player = usePlayerStore()

    player.setVolume(0.42)
    player.setContinuousPlay(true)
    player.setRandomPlay(true)
    player.setVisualizerEnabled(false)
    player.playTrack(tracks[1], tracks, 'album')
    vi.advanceTimersByTime(45_000)
    player.setPlaybackPosition(73)
    player.setListenedPlaybackMs(42_500)
    const playbackStartedAt = player.playbackStartedAt

    setActivePinia(createPinia())
    const restoredPlayer = usePlayerStore()

    expect(restoredPlayer.volume).toBe(0.42)
    expect(restoredPlayer.continuousPlay).toBe(true)
    expect(restoredPlayer.randomPlay).toBe(true)
    expect(restoredPlayer.visualizerEnabled).toBe(false)
    expect(restoredPlayer.currentTrack?.title).toBe('Second')
    expect(restoredPlayer.queue).toHaveLength(2)
    expect(restoredPlayer.playbackContext).toBe('album')
    expect(restoredPlayer.playbackPosition).toBe(73)
    expect(restoredPlayer.listenedPlaybackMs).toBe(42_500)
    expect(restoredPlayer.playbackStartedAt).toBe(playbackStartedAt)
    expect(restoredPlayer.isPlaying).toBe(true)
    expect(restoredPlayer.playbackState).toBe('loading')
  })

  it('persists playback progress without rewriting the queue', () => {
    const player = usePlayerStore()
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    player.playTrack(tracks[0], tracks, 'album')
    setItem.mockClear()

    player.setPlaybackPosition(12)
    player.setListenedPlaybackMs(10_000)
    player.setPlaybackPosition(13)

    expect(setItem).toHaveBeenCalled()
    expect(setItem.mock.calls.every(([key]) => key === 'sonotheque.player.progress')).toBe(true)
    const progress = JSON.parse(localStorage.getItem('sonotheque.player.progress') ?? '{}')
    expect(progress).toMatchObject({ trackId: 1, playbackPosition: 13, listenedPlaybackMs: 10_000 })
    expect(progress).not.toHaveProperty('queue')
  })

  it('preserves accumulated listening across multiple page refreshes', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-28T12:00:00Z'))
    const player = usePlayerStore()

    player.playTrack(tracks[0], tracks, 'album')
    const sessionKey = player.playbackSessionKey
    vi.advanceTimersByTime(60_000)
    player.setListenedPlaybackMs(30_000)

    setActivePinia(createPinia())
    const firstRefresh = usePlayerStore()
    expect(firstRefresh.playbackSessionKey).toBe(sessionKey)
    expect(firstRefresh.listenedPlaybackMs).toBe(30_000)

    vi.advanceTimersByTime(60_000)
    firstRefresh.setListenedPlaybackMs(70_000)

    setActivePinia(createPinia())
    const secondRefresh = usePlayerStore()
    expect(secondRefresh.playbackSessionKey).toBe(sessionKey)
    expect(secondRefresh.listenedPlaybackMs).toBe(70_000)
  })

  it('resets accumulated listening time for a new playback session', () => {
    const player = usePlayerStore()
    const listenedTimeAtPlaybackChange: number[] = []
    watch(
      () => `${player.currentTrack?.id ?? 'none'}:${player.playbackSessionKey}`,
      () => listenedTimeAtPlaybackChange.push(player.listenedPlaybackMs),
      { flush: 'sync' },
    )

    player.playTrack(tracks[0], tracks)
    player.setListenedPlaybackMs(42_500)
    const firstSessionKey = player.playbackSessionKey
    listenedTimeAtPlaybackChange.length = 0

    player.playQueueIndex(1)

    expect(player.playbackSessionKey).not.toBe(firstSessionKey)
    expect(player.listenedPlaybackMs).toBe(0)
    expect(listenedTimeAtPlaybackChange.length).toBeGreaterThan(0)
    expect(listenedTimeAtPlaybackChange.every(value => value === 0)).toBe(true)
    expect(player.playbackStartedAt).not.toBeNull()
  })

  it('restores paused playback as paused between store instances', () => {
    const player = usePlayerStore()

    player.playTrack(tracks[1], tracks, 'album')
    player.setPlaybackPosition(73)
    player.pause()

    setActivePinia(createPinia())
    const restoredPlayer = usePlayerStore()

    expect(restoredPlayer.currentTrack?.title).toBe('Second')
    expect(restoredPlayer.playbackPosition).toBe(73)
    expect(restoredPlayer.isPlaying).toBe(false)
    expect(restoredPlayer.playbackState).toBe('paused')
  })

  it('discards an impossible persisted listening duration', () => {
    localStorage.setItem('sonotheque.player', JSON.stringify({
      queue: tracks,
      currentIndex: 0,
      isPlaying: true,
    }))
    localStorage.setItem('sonotheque.player.progress', JSON.stringify({
      trackId: 1,
      playbackSessionKey: 'corrupted-session',
      countedPlaySessionKey: 'corrupted-session',
      listenedPlaybackMs: 9_000_000,
      playbackStartedAt: new Date(Date.now() - 2000).toISOString(),
    }))

    const player = usePlayerStore()

    expect(player.currentTrack?.title).toBe('First')
    expect(player.listenedPlaybackMs).toBe(0)
    expect(player.playbackSessionKey).not.toBe('corrupted-session')
    expect(player.countedPlaySessionKey).toBeNull()
  })

  it('does not restore progress saved for another track', () => {
    localStorage.setItem('sonotheque.player', JSON.stringify({
      queue: tracks,
      currentIndex: 1,
      isPlaying: false,
    }))
    localStorage.setItem('sonotheque.player.progress', JSON.stringify({
      trackId: 1,
      playbackPosition: 73,
      playbackSessionKey: 'stale-session',
      listenedPlaybackMs: 30_000,
      playbackStartedAt: new Date(Date.now() - 60_000).toISOString(),
    }))

    const player = usePlayerStore()

    expect(player.currentTrack?.id).toBe(2)
    expect(player.playbackPosition).toBe(0)
    expect(player.listenedPlaybackMs).toBe(0)
    expect(player.playbackSessionKey).not.toBe('stale-session')
  })

  it('keeps the saved queue when the progress record is invalid', () => {
    localStorage.setItem('sonotheque.player', JSON.stringify({
      queue: tracks,
      currentIndex: 1,
      isPlaying: false,
      volume: 0.4,
    }))
    localStorage.setItem('sonotheque.player.progress', '{invalid')

    const player = usePlayerStore()

    expect(player.currentTrack?.id).toBe(2)
    expect(player.volume).toBe(0.4)
    expect(player.playbackPosition).toBe(0)
  })

  it('clears the persisted queue on stop without resetting player settings', () => {
    const player = usePlayerStore()

    player.setVolume(0.3)
    player.setContinuousPlay(true)
    player.playTrack(tracks[0], tracks, 'track-list')
    player.setPlaybackPosition(11)
    player.stop()

    setActivePinia(createPinia())
    const restoredPlayer = usePlayerStore()

    expect(restoredPlayer.currentTrack).toBeNull()
    expect(restoredPlayer.queue).toEqual([])
    expect(restoredPlayer.playbackPosition).toBe(0)
    expect(restoredPlayer.volume).toBe(0.3)
    expect(restoredPlayer.continuousPlay).toBe(true)
  })

  it('moves into ended state when the queue finishes without continuous play', async () => {
    const player = usePlayerStore()

    player.playTrack(tracks[1], tracks, 'track-list')
    await player.next()

    expect(player.isPlaying).toBe(false)
    expect(player.playbackState).toBe('ended')
    expect(player.currentTrack?.title).toBe('Second')
  })

  it('makes repeat mutually exclusive with continuous and random playback', () => {
    const player = usePlayerStore()
    expect(player.repeatPlay).toBe(false)
    player.setContinuousPlay(true)
    player.setRandomPlay(true)

    player.setRepeatPlay(true)
    expect(player.repeatPlay).toBe(true)
    expect(player.continuousPlay).toBe(false)
    expect(player.randomPlay).toBe(false)

    player.setContinuousPlay(true)
    expect(player.repeatPlay).toBe(false)
    player.setRepeatPlay(true)
    player.setRandomPlay(true)
    expect(player.repeatPlay).toBe(false)
    expect(player.randomPlay).toBe(true)
  })

  it.each(['album', 'playlist'] as const)('plays a shuffled %s once per pass and reshuffles on repeat', async (context) => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    const player = usePlayerStore()
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    expect(player.shufflePlay).toBe(false)
    player.setShufflePlay(true)
    player.setRepeatPlay(true)
    player.playTracks(shuffleTracks, context)

    const played = [player.currentTrack?.id]
    for (let index = 1; index < shuffleTracks.length; index++) {
      await player.finishTrack()
      played.push(player.currentTrack?.id)
    }
    expect(played).toEqual([2, 3, 1])

    random.mockReturnValue(0.5)
    await player.finishTrack()
    expect(player.currentIndex).toBe(0)
    expect(player.queue.map(track => track.id)).toEqual([2, 1, 3])
    expect(player.isPlaying).toBe(true)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('starts on an explicitly selected playlist entry and retains duplicate entries', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const player = usePlayerStore()
    const duplicate = { ...tracks[0]!, title: 'Duplicate entry' }
    player.setShufflePlay(true)
    player.playTrack(duplicate, [...tracks, duplicate], 'playlist')

    expect(player.currentTrack?.title).toBe('Duplicate entry')
    expect(player.queue.map(track => track.title)).toEqual(['Duplicate entry', 'Second', 'First'])
  })

  it('changes the repeat order even if the shuffle draws the same order', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.99)
    const player = usePlayerStore()
    player.setRepeatPlay(true)
    player.setShufflePlay(true)
    player.playTracks(tracks, 'album')
    expect(player.queue.map(track => track.id)).toEqual([1, 2])

    await player.finishTrack()
    await player.finishTrack()
    expect(player.queue.map(track => track.id)).toEqual([2, 1])
  })

  it('keeps the active session and restores upcoming order after refreshing', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const player = usePlayerStore()
    player.playTracks(shuffleTracks, 'album')
    player.setPlaybackPosition(27)
    const sessionKey = player.playbackSessionKey

    player.setShufflePlay(true)
    expect(player.queue.map(track => track.id)).toEqual([1, 3, 2])
    expect(player.playbackSessionKey).toBe(sessionKey)
    expect(player.playbackPosition).toBe(27)

    setActivePinia(createPinia())
    const restored = usePlayerStore()
    expect(restored.shufflePlay).toBe(true)
    expect(restored.queue.map(track => track.id)).toEqual([1, 3, 2])
    restored.setShufflePlay(false)
    expect(restored.queue.map(track => track.id)).toEqual([1, 2, 3])
    expect(restored.playbackPosition).toBe(27)
    await restored.finishTrack()
    expect(restored.currentTrack?.id).toBe(2)
  })

  it('finishes a shuffled playlist before selecting a random catalog track', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const player = usePlayerStore()
    const randomTrack = { ...tracks[0]!, id: 4 }
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(randomTrack)))
    vi.stubGlobal('fetch', fetch)
    player.setContinuousPlay(true)
    player.setRandomPlay(true)
    player.setShufflePlay(true)
    player.playTracks(shuffleTracks, 'playlist')

    await player.finishTrack()
    expect(player.currentTrack?.id).toBe(3)
    await player.finishTrack()
    expect(player.currentTrack?.id).toBe(1)
    expect(fetch).not.toHaveBeenCalled()

    await player.finishTrack()
    expect(fetch).toHaveBeenCalledWith('/api/catalog/playback/tracks/random?exclude=1', expect.any(Object))
    expect(player.currentTrack?.id).toBe(4)
    expect(player.shufflePlay).toBe(true)
  })

  it('continues the playlist when shuffle is enabled during a pending random handoff', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const request = Promise.withResolvers<Response>()
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(() => request.promise)
    vi.stubGlobal('fetch', fetch)
    const player = usePlayerStore()
    player.setContinuousPlay(true)
    player.setRandomPlay(true)
    player.playTracks(shuffleTracks, 'playlist')

    const finishing = player.finishTrack()
    expect(player.loadingNext).toBe(true)
    player.setShufflePlay(true)

    expect(fetch.mock.calls[0]?.[1].signal?.aborted).toBe(true)
    expect(player.loadingNext).toBe(false)
    expect(player.currentTrack?.id).toBe(3)

    request.resolve(new Response(JSON.stringify({ ...tracks[0], id: 4 })))
    await finishing
    expect(player.playbackContext).toBe('playlist')
    expect(player.currentTrack?.id).toBe(3)
    await player.finishTrack()
    expect(player.currentTrack?.id).toBe(2)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('preserves a pending catalog handoff when shuffle is enabled on the last playlist track', async () => {
    const request = Promise.withResolvers<Response>()
    vi.stubGlobal('fetch', vi.fn(() => request.promise))
    const player = usePlayerStore()
    player.setContinuousPlay(true)
    player.setRandomPlay(true)
    player.playTrack(tracks[1]!, tracks, 'playlist')

    const finishing = player.finishTrack()
    player.setShufflePlay(true)
    expect(player.loadingNext).toBe(true)
    request.resolve(new Response(JSON.stringify({ ...tracks[0], id: 4 })))
    await finishing

    expect(player.currentTrack?.id).toBe(4)
    expect(player.shufflePlay).toBe(true)
  })

  it('restores untouched tracks and retains a manual move after refreshing a shuffled queue', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const player = usePlayerStore()
    const fourth = { ...tracks[0]!, id: 4, title: 'Fourth' }
    const fifth = { ...tracks[0]!, id: 5, title: 'Fifth' }
    player.playTracks([...shuffleTracks, fourth, fifth], 'playlist')
    player.setShufflePlay(true)
    expect(player.queue.map(track => track.id)).toEqual([1, 3, 4, 5, 2])

    player.moveQueuedTrack(2, 4)
    expect(player.queue.map(track => track.id)).toEqual([1, 3, 5, 2, 4])
    setActivePinia(createPinia())
    const restored = usePlayerStore()
    restored.setShufflePlay(false)

    expect(restored.currentTrack?.id).toBe(1)
    expect(restored.queue.map(track => track.id)).toEqual([1, 2, 3, 5, 4])
  })

  it.each([false, true])('shuffles each new album during continuous playback (random: %s)', async (random) => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const player = usePlayerStore()
    const nextTracks = shuffleTracks.map(track => ({ ...track, album: { id: 11, title: 'Next album' } }))
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ tracks: nextTracks })))
    vi.stubGlobal('fetch', fetch)
    player.setShufflePlay(true)
    player.setContinuousPlay(true)
    player.setRandomPlay(random)
    player.playAlbum({ id: 10, title: 'Album', tracks: [tracks[0]!] })

    await player.finishTrack()
    expect(fetch).toHaveBeenCalledWith(random
      ? '/api/catalog/playback/albums/random?exclude=10'
      : '/api/catalog/playback/albums/10/next', expect.any(Object))
    expect(player.currentTrack?.album.id).toBe(11)
    expect(player.queue.map(track => track.id)).toEqual([2, 3, 1])
  })

  it('restarts the current track with a fresh play session without trapping manual Next', async () => {
    const player = usePlayerStore()
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    player.playTrack(tracks[0], tracks, 'track-list')
    player.setRepeatPlay(true)
    const sessionKey = player.playbackSessionKey
    player.markCurrentPlayCounted(sessionKey)
    player.setListenedPlaybackMs(60_000)
    player.setPlaybackPosition(60)

    await player.finishTrack()

    expect(player.currentTrack?.id).toBe(tracks[0].id)
    expect(player.playbackSessionKey).not.toBe(sessionKey)
    expect(player.countedPlaySessionKey).toBeNull()
    expect(player.listenedPlaybackMs).toBe(0)
    expect(player.playbackPosition).toBe(0)
    expect(player.playbackState).toBe('loading')

    await player.next()
    expect(player.currentTrack?.id).toBe(tracks[1].id)
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(['album', 'playlist'] as const)('loops the current %s queue in order', async (context) => {
    const player = usePlayerStore()
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    player.playTrack(tracks[0], tracks, context)
    player.setRepeatPlay(true)
    expect(player.repeatTarget).toBe(context)

    await player.finishTrack()
    expect(player.currentIndex).toBe(1)
    expect(player.hasNext).toBe(true)
    await player.finishTrack()
    expect(player.currentIndex).toBe(0)
    expect(player.isPlaying).toBe(true)
    expect(player.queue.map((track) => track.id)).toEqual([1, 2])
    expect(fetch).not.toHaveBeenCalled()
  })

  it('restores repeat and playlist context after refreshing', async () => {
    const player = usePlayerStore()
    player.playTrack(tracks[1], tracks, 'playlist')
    player.setRepeatPlay(true)

    setActivePinia(createPinia())
    const restored = usePlayerStore()
    expect(restored.repeatPlay).toBe(true)
    expect(restored.repeatTarget).toBe('playlist')
    await restored.finishTrack()
    expect(restored.currentIndex).toBe(0)
  })

  it('ignores a pending catalog continuation if repeat is enabled as the album ends', async () => {
    const request = Promise.withResolvers<Response>()
    vi.stubGlobal('fetch', vi.fn(() => request.promise))
    const player = usePlayerStore()
    player.playTrack(tracks[1], tracks, 'album')
    player.setContinuousPlay(true)

    const finishing = player.finishTrack()
    expect(player.loadingNext).toBe(true)
    player.setRepeatPlay(true)
    request.resolve(new Response(JSON.stringify({ tracks: [{ ...tracks[0], id: 3 }] })))
    await finishing

    expect(player.currentTrack?.id).toBe(tracks[0].id)
    expect(player.playbackState).toBe('loading')
  })

  it('allows media events to update playback state', () => {
    const player = usePlayerStore()

    player.playTrack(tracks[0], tracks)
    player.setPlaybackState('playing')

    expect(player.isPlaying).toBe(true)
    expect(player.playbackState).toBe('playing')

    player.setPlaybackState('paused')

    expect(player.isPlaying).toBe(false)
    expect(player.playbackState).toBe('paused')
  })
})
