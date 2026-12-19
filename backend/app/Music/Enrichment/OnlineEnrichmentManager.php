<?php

namespace App\Music\Enrichment;

use App\Enums\OnlineContentStatus;
use App\Enums\OnlineContentType;
use App\Jobs\RefreshOnlineEnrichment;
use App\Models\Album;
use App\Models\ApplicationSetting;
use App\Models\Artist;
use App\Models\OnlineContentCache;
use App\Models\Track;
use App\Music\Enrichment\Contracts\CacheableLookup;
use App\Music\Enrichment\Data\AlbumLookup;
use App\Music\Enrichment\Data\ArtistLookup;
use App\Music\Enrichment\Data\LyricsLookup;
use App\Music\Enrichment\Data\WikipediaLookup;
use App\Music\Enrichment\Providers\LrclibLyricsProvider;
use App\Music\Enrichment\Providers\MusicBrainzInformationProvider;
use App\Music\Enrichment\Providers\WikimediaArtistImageProvider;
use App\Music\Enrichment\Providers\WikipediaSummaryProvider;
use Illuminate\Contracts\Cache\LockTimeoutException;
use Illuminate\Support\Facades\Cache;
use InvalidArgumentException;

class OnlineEnrichmentManager
{
    private const MUSICBRAINZ_ALBUM_CACHE_VARIANT = 'punctuation-tolerant-labels-v3';

    private const MUSICBRAINZ_ALBUM_RELEASE_CACHE_VARIANT = 'album-release-with-group-v1';

    private const MUSICBRAINZ_RELEASE_LABEL_CACHE_VARIANT = 'exact-release-labels-v1';

    public function __construct(
        private readonly OnlineContentCacheRepository $cache,
        private readonly ProviderRequestGate $requestGate,
        private readonly MusicBrainzTagIdentifierReader $musicBrainzTags,
        private readonly MusicBrainzInformationProvider $identityProvider,
        private readonly LrclibLyricsProvider $lyricsProvider,
        private readonly WikimediaArtistImageProvider $artistImageProvider,
        private readonly WikipediaSummaryProvider $wikipediaProvider,
    ) {
    }

    /** @return array{artist: array<string, mixed>, album: array<string, mixed>} */
    public function identityForTrack(Track $track, bool $cachedOnly = false, ?int $artistId = null): array
    {
        if (! ApplicationSetting::current()->online_information_enabled) {
            return [
                'artist' => $this->state('disabled'),
                'album' => $this->state('disabled'),
            ];
        }

        $track->loadMissing([
            'album.musicianEnrichment',
            'album.primaryArtist:id,name',
            'artists:id,name',
            'mediaFile:id,raw_metadata',
        ]);
        $album = $track->album;
        $artist = $this->trackArtist($track, $artistId);
        if ($artist === null) {
            return [
                'artist' => $this->state('not_found', $this->identityProvider->key()),
                'album' => $this->state('not_found', $this->identityProvider->key()),
            ];
        }

        $identifiers = $this->musicBrainzTags->read($track->mediaFile?->raw_metadata ?? []);
        $artistIdentifier = $this->artistIdentifier($track, $artist, $identifiers);
        $artistLookup = new ArtistLookup(
            $artist->id,
            $artist->name,
            array_filter(['musicbrainz_artist' => $artistIdentifier]),
        );
        $artistResult = $this->resolveIdentity(
            OnlineContentType::Artist,
            $artistLookup,
            $cachedOnly,
        );

        if ($album === null || $artistId !== null) {
            return [
                'artist' => $artistResult,
                'album' => $this->state('not_found', $this->identityProvider->key()),
            ];
        }

        return [
            'artist' => $artistResult,
            'album' => $this->albumIdentityForTrack($track, $cachedOnly),
        ];
    }

    /** @return array<string, mixed> */
    public function albumIdentityForTrack(Track $track, bool $cachedOnly = false): array
    {
        if (! ApplicationSetting::current()->online_information_enabled) {
            return $this->state('disabled');
        }

        $track->loadMissing([
            'album.musicianEnrichment',
            'album.primaryArtist:id,name',
            'artists:id,name',
            'mediaFile:id,raw_metadata',
        ]);
        $album = $track->album;
        $artist = $album?->primaryArtist ?? $track->artists->first();
        if ($album === null || $artist === null) {
            return $this->state('not_found', $this->identityProvider->key());
        }

        $identifiers = $this->musicBrainzTags->read($track->mediaFile?->raw_metadata ?? []);
        $releaseIdentifier = $this->selectedReleaseIdentifier($album) ?? $identifiers['release'] ?? null;
        $albumLookup = new AlbumLookup(
            $album->id,
            $album->title,
            $artist->name,
            $album->original_release_year,
            array_filter([
                'musicbrainz_release' => $releaseIdentifier,
                'musicbrainz_release_group' => $identifiers['releaseGroup'] ?? null,
            ]),
            cacheVariant: $releaseIdentifier === null
                ? self::MUSICBRAINZ_ALBUM_CACHE_VARIANT
                : self::MUSICBRAINZ_ALBUM_RELEASE_CACHE_VARIANT,
        );

        return $this->resolveIdentity(
            OnlineContentType::Album,
            $albumLookup,
            $cachedOnly,
        );
    }

    private function selectedReleaseIdentifier(?Album $album): ?string
    {
        return $album?->musicianEnrichment?->selected_release_id
            ?? $album?->musicianEnrichment?->provider_release_id;
    }

    private function trackArtist(Track $track, ?int $artistId): ?Artist
    {
        $albumArtist = $track->album?->primaryArtist;
        if ($artistId === null || $albumArtist?->id === $artistId) {
            return $albumArtist ?? $this->firstCreditedArtist($track);
        }

        return $track->artists->find($artistId);
    }

    /** @param array<string, string> $identifiers */
    private function artistIdentifier(Track $track, Artist $artist, array $identifiers): ?string
    {
        if ($track->album?->primary_artist_id === $artist->id && isset($identifiers['albumArtist'])) {
            return $identifiers['albumArtist'];
        }

        return $this->firstCreditedArtist($track)?->id === $artist->id ? ($identifiers['artist'] ?? null) : null;
    }

    private function firstCreditedArtist(Track $track): ?Artist
    {
        return $track->artists->sortBy('pivot.position')->first();
    }

    /** @return array<string, mixed> */
    private function resolveIdentity(OnlineContentType $type, CacheableLookup $lookup, bool $cachedOnly): array
    {
        $provider = $this->identityProvider->key();
        if (! $cachedOnly) {
            return $this->resolve($provider, $type, $lookup, fn () => $this->fetch($provider, $lookup));
        }

        $cached = $this->cache->find($provider, $type, $lookup);
        if ($this->isFresh($cached) || $this->isStale($cached)) {
            return $this->cachedState($cached, true, $this->isStale($cached));
        }

        return $this->state('pending', $provider);
    }

    /** @return array{artist: array<string, mixed>, album: array<string, mixed>} */
    public function wikipediaForTrack(Track $track, string $language, ?int $artistId = null): array
    {
        if (! ApplicationSetting::current()->online_information_enabled) {
            return ['artist' => $this->state('disabled'), 'album' => $this->state('disabled')];
        }

        $identity = $this->identityForTrack($track, cachedOnly: true, artistId: $artistId);
        $tags = $this->musicBrainzTags->read($track->mediaFile?->raw_metadata ?? []);
        $artist = $this->trackArtist($track, $artistId);
        $artistMbid = ($artist === null ? null : $this->artistIdentifier($track, $artist, $tags))
            ?? $identity['artist']['data']['providerReference'] ?? null;
        $artistSummary = $this->wikipediaResult(OnlineContentType::Artist, 'artist', $artistMbid, $language, $identity['artist']['status']);
        if ($artistId !== null) {
            return ['artist' => $artistSummary, 'album' => $this->state('not_found', WikipediaSummaryProvider::KEY)];
        }

        $releaseId = $this->selectedReleaseIdentifier($track->album) ?? $tags['release'] ?? null;
        $groupId = $identity['album']['data']['releaseGroupId'] ?? null;
        if ($releaseId === null) {
            $groupId ??= $tags['releaseGroup'] ?? $identity['album']['data']['providerReference'] ?? null;
        }

        return [
            'artist' => $artistSummary,
            'album' => $this->wikipediaResult(
                OnlineContentType::Album,
                'release-group',
                $track->album === null ? null : $groupId,
                $language,
                $identity['album']['status'],
            ),
        ];
    }

    /** @return array<string, mixed> */
    private function wikipediaResult(
        OnlineContentType $type,
        string $entity,
        ?string $id,
        string $language,
        string $identityStatus,
    ): array {
        $provider = WikipediaSummaryProvider::KEY;
        if ($id === null) {
            return $this->state($identityStatus === 'pending' ? 'pending' : 'not_found', $provider);
        }

        $lookup = new WikipediaLookup($entity, $id, $language);
        $cached = $this->cache->find($provider, $type, $lookup);
        if ($this->isFresh($cached)) {
            return $this->cachedState($cached);
        }

        if ($cached?->retry_after?->isFuture() !== true) {
            $this->queueRefresh($provider, $type, $lookup);
        }

        return $this->isStale($cached)
            ? $this->cachedState($cached, true, true)
            : $this->state('pending', $provider);
    }

    /** @return array<string, mixed> */
    public function albumIdentityForRelease(Album $album, string $releaseIdentifier): array
    {
        if (! ApplicationSetting::current()->online_information_enabled) {
            return $this->state('disabled');
        }

        $album->loadMissing('primaryArtist:id,name');
        $artist = $album->primaryArtist;
        if ($artist === null) {
            return $this->state('not_found', $this->identityProvider->key());
        }

        $albumLookup = new AlbumLookup(
            $album->id,
            $album->title,
            $artist->name,
            $album->original_release_year,
            ['musicbrainz_release' => $releaseIdentifier],
            cacheVariant: self::MUSICBRAINZ_RELEASE_LABEL_CACHE_VARIANT,
        );

        return $this->resolve(
            $this->identityProvider->key(),
            OnlineContentType::Album,
            $albumLookup,
            fn () => $this->identityProvider->fetchAlbum($albumLookup),
        );
    }

    /** @return array<string, mixed> */
    public function lyricsForTrack(Track $track): array
    {
        if (! ApplicationSetting::current()->online_lyrics_enabled) {
            return $this->state('disabled');
        }

        $track->loadMissing(['album:id,title', 'artists:id,name']);
        $artist = $track->artists->first();
        if ($artist === null || $track->album === null || $track->duration_ms === null) {
            return $this->state('not_found', $this->lyricsProvider->key());
        }

        $lookup = new LyricsLookup(
            $track->id,
            $track->title,
            $artist->name,
            $track->album->title,
            max(0, (int) round($track->duration_ms / 1000)),
        );

        return $this->resolve(
            $this->lyricsProvider->key(),
            OnlineContentType::Lyrics,
            $lookup,
            fn () => $this->lyricsProvider->fetchLyrics($lookup),
        );
    }

    /** @return array<string, mixed> */
    public function artistImageForTrack(Track $track, ?int $artistId = null): array
    {
        if (! ApplicationSetting::current()->online_information_enabled) {
            return $this->state('disabled');
        }

        $identity = $this->identityForTrack($track, artistId: $artistId)['artist'];
        $musicBrainzId = $identity['data']['providerReference'] ?? null;
        if (($identity['status'] ?? null) !== 'ready' || ! is_string($musicBrainzId)) {
            return $identity;
        }

        $track->loadMissing(['album.primaryArtist:id,name', 'artists:id,name']);
        $artist = $this->trackArtist($track, $artistId);
        if ($artist === null) {
            return $this->state('not_found', $this->artistImageProvider->key());
        }

        $lookup = new ArtistLookup(
            $artist->id,
            $artist->name,
            ['musicbrainz_artist' => $musicBrainzId],
            cacheVariant: 'wikimedia-image-v1',
        );

        return $this->resolve(
            $this->artistImageProvider->key(),
            OnlineContentType::Artist,
            $lookup,
            fn () => $this->artistImageProvider->fetchArtistImage($lookup),
        );
    }

    /** @param array<string, mixed> $payload */
    public function refreshLookup(string $provider, OnlineContentType $type, array $payload): void
    {
        if (! $this->providerIsEnabled($provider)) {
            return;
        }

        $lookup = $provider === WikipediaSummaryProvider::KEY
            ? new WikipediaLookup($payload['entity'], $payload['musicBrainzId'], $payload['language'])
            : $this->lookupFromPayload($type, $payload);
        $this->resolve(
            $provider,
            $type,
            $lookup,
            fn () => $this->fetch($provider, $lookup),
            true,
        );
    }

    /**
     * @param callable(): object|null $fetch
     * @return array<string, mixed>
     */
    private function resolve(
        string $provider,
        OnlineContentType $type,
        CacheableLookup $lookup,
        callable $fetch,
        bool $backgroundRefresh = false,
    ): array {
        $cached = $this->cache->find($provider, $type, $lookup);
        if ($this->isFresh($cached)) {
            return $this->cachedState($cached);
        }

        if ($backgroundRefresh && $this->isStale($cached) && $cached->retry_after?->isFuture()) {
            return $this->cachedState($cached, true, true);
        }

        if (! $backgroundRefresh && $this->isStale($cached)) {
            $this->dispatchRefreshUnlessBackingOff($provider, $type, $lookup, $cached);

            return $this->cachedState($cached, true, true);
        }

        $lock = Cache::lock(
            $this->cache->lockKey($provider, $type, $lookup),
            max(5, (int) config('sonotheque.enrichment.lock_seconds', 30)),
        );

        try {
            return $lock->block(
                max(1, (int) config('sonotheque.enrichment.lock_wait_seconds', 12)),
                function () use ($provider, $type, $lookup, $fetch, $backgroundRefresh): array {
                    $latest = $this->cache->find($provider, $type, $lookup);
                    if ($this->isFresh($latest)) {
                        return $this->cachedState($latest);
                    }

                    if (! $backgroundRefresh && $this->isStale($latest)) {
                        $this->dispatchRefreshUnlessBackingOff($provider, $type, $lookup, $latest);

                        return $this->cachedState($latest, true, true);
                    }

                    return $this->fetchAndStore($provider, $type, $lookup, $fetch, $latest);
                },
            );
        } catch (LockTimeoutException) {
            $latest = $this->cache->find($provider, $type, $lookup);
            if ($this->isFresh($latest) || $this->isStale($latest)) {
                return $this->cachedState($latest, true, $this->isStale($latest));
            }

            return $this->state(OnlineContentStatus::Pending->value, $provider);
        }
    }

    /**
     * @param callable(): object|null $fetch
     * @return array<string, mixed>
     */
    private function fetchAndStore(
        string $provider,
        OnlineContentType $type,
        CacheableLookup $lookup,
        callable $fetch,
        ?OnlineContentCache $previous,
    ): array {
        try {
            $content = $provider === 'musicbrainz' ? $fetch() : $this->requestGate->run(
                $provider === WikipediaSummaryProvider::KEY ? 'wikimedia' : $provider,
                $fetch,
            );
            if ($content === null) {
                $cache = $this->cache->store(
                    $provider,
                    $type,
                    $lookup,
                    OnlineContentStatus::NotFound,
                    null,
                    now()->addHours(max(1, (int) config('sonotheque.enrichment.not_found_cache_hours', 24))),
                );

                return $this->cachedState($cache, false);
            }

            /** @var array<string, mixed> $payload */
            $payload = $content->toArray();
            $attribution = is_array($payload['attribution'] ?? null) ? $payload['attribution'] : [];
            $expiresAt = now()->addDays(max(1, (int) config('sonotheque.enrichment.ready_cache_days', 30)));
            $cache = $this->cache->store(
                $provider,
                $type,
                $lookup,
                OnlineContentStatus::Ready,
                $payload,
                $expiresAt,
                $expiresAt->copy()->addDays(max(1, (int) config('sonotheque.enrichment.stale_cache_days', 7))),
                providerReference: is_string($payload['providerReference'] ?? null) ? $payload['providerReference'] : null,
                sourceUrl: is_string($attribution['sourceUrl'] ?? null) ? $attribution['sourceUrl'] : null,
            );

            return $this->cachedState($cache, false);
        } catch (EnrichmentProviderException $exception) {
            return $this->storeFailure($provider, $type, $lookup, $previous, $exception);
        } catch (AmbiguousEnrichmentMatchException) {
            $cache = $this->cache->store(
                $provider,
                $type,
                $lookup,
                OnlineContentStatus::Ambiguous,
                null,
                now()->addHours(max(1, (int) config('sonotheque.enrichment.not_found_cache_hours', 24))),
            );

            return $this->cachedState($cache, false);
        }
    }

    /** @return array<string, mixed> */
    private function storeFailure(
        string $provider,
        OnlineContentType $type,
        CacheableLookup $lookup,
        ?OnlineContentCache $previous,
        EnrichmentProviderException $exception,
    ): array {
        $failureCount = max(1, ($previous?->failure_count ?? 0) + 1);
        $baseMinutes = max(1, (int) config('sonotheque.enrichment.error_retry_minutes', 15));
        $maximumMinutes = max($baseMinutes, (int) config('sonotheque.enrichment.max_error_retry_minutes', 360));
        $backoffMinutes = min($maximumMinutes, $baseMinutes * (2 ** min(5, $failureCount - 1)));
        $providerMinutes = $exception->retryAfterSeconds === null
            ? 0
            : (int) ceil($exception->retryAfterSeconds / 60);
        $retryAfter = $provider === 'musicbrainz'
            && $exception->errorCode === 'rate_limited'
            && $exception->retryAfterSeconds !== null
            ? now()->addSeconds($exception->retryAfterSeconds)
            : now()->addMinutes(max($backoffMinutes, $providerMinutes));

        if ($this->isStale($previous)) {
            $cache = $this->cache->markFailure(
                $previous,
                $retryAfter,
                $exception->errorCode,
                $failureCount,
            );

            return $this->cachedState($cache, true, true);
        }

        $cache = $this->cache->store(
            $provider,
            $type,
            $lookup,
            OnlineContentStatus::Error,
            ['errorCode' => $exception->errorCode],
            $retryAfter,
            retryAfter: $retryAfter,
            failureCount: $failureCount,
            lastErrorCode: $exception->errorCode,
        );

        return $this->cachedState($cache, false);
    }

    private function dispatchRefreshUnlessBackingOff(
        string $provider,
        OnlineContentType $type,
        CacheableLookup $lookup,
        OnlineContentCache $cache,
    ): void {
        if ($cache->retry_after?->isFuture()) {
            return;
        }

        $this->queueRefresh($provider, $type, $lookup);
    }

    private function queueRefresh(string $provider, OnlineContentType $type, CacheableLookup $lookup): void
    {
        $job = RefreshOnlineEnrichment::dispatch(
            $provider,
            $type->value,
            $lookup->cachePayload(),
            $this->cache->lookupHash($lookup),
        );
        if ($provider === WikipediaSummaryProvider::KEY && config('queue.default') === 'sync') {
            $job->onConnection('database');
        }
    }

    private function isFresh(?OnlineContentCache $cache): bool
    {
        if ($cache === null) {
            return false;
        }

        if ($cache->status === OnlineContentStatus::Error) {
            return $cache->retry_after?->isFuture() ?? false;
        }

        return $cache->expires_at?->isFuture() ?? false;
    }

    private function isStale(?OnlineContentCache $cache): bool
    {
        return $cache?->status === OnlineContentStatus::Ready
            && $cache->payload !== null
            && ($cache->expires_at?->isPast() ?? false)
            && ($cache->stale_until?->isFuture() ?? false);
    }

    /** @return array<string, mixed> */
    private function cachedState(
        OnlineContentCache $cache,
        bool $cached = true,
        bool $stale = false,
    ): array {
        $isError = $cache->status === OnlineContentStatus::Error;
        $errorCode = $isError && is_string($cache->payload['errorCode'] ?? null)
            ? $cache->payload['errorCode']
            : null;

        return $this->state(
            $cache->status->value,
            $cache->provider,
            $isError ? null : $cache->payload,
            $cached,
            $errorCode,
            $stale,
        );
    }

    /** @return array<string, mixed> */
    private function state(
        string $status,
        ?string $provider = null,
        ?array $data = null,
        bool $cached = false,
        ?string $errorCode = null,
        bool $stale = false,
    ): array {
        return [
            'status' => $status,
            'provider' => $provider,
            'cached' => $cached,
            'stale' => $stale,
            'data' => $data,
            'errorCode' => $errorCode,
        ];
    }

    private function providerIsEnabled(string $provider): bool
    {
        $settings = ApplicationSetting::current();

        return match ($provider) {
            'lrclib' => $settings->online_lyrics_enabled,
            'musicbrainz' => $settings->online_information_enabled,
            'wikimedia', WikipediaSummaryProvider::KEY => $settings->online_information_enabled,
            default => false,
        };
    }

    /** @param array<string, mixed> $payload */
    private function lookupFromPayload(OnlineContentType $type, array $payload): CacheableLookup
    {
        return match ($type) {
            OnlineContentType::Artist => new ArtistLookup(
                (int) ($payload['artistId'] ?? 0),
                (string) ($payload['name'] ?? ''),
                is_array($payload['externalIds'] ?? null) ? $payload['externalIds'] : [],
                isset($payload['cacheVariant']) ? (string) $payload['cacheVariant'] : null,
            ),
            OnlineContentType::Album => new AlbumLookup(
                (int) ($payload['albumId'] ?? 0),
                (string) ($payload['title'] ?? ''),
                (string) ($payload['artistName'] ?? ''),
                isset($payload['releaseYear']) ? (int) $payload['releaseYear'] : null,
                is_array($payload['externalIds'] ?? null) ? $payload['externalIds'] : [],
                isset($payload['cacheVariant']) ? (string) $payload['cacheVariant'] : null,
            ),
            OnlineContentType::Lyrics => new LyricsLookup(
                (int) ($payload['trackId'] ?? 0),
                (string) ($payload['title'] ?? ''),
                (string) ($payload['artistName'] ?? ''),
                isset($payload['albumTitle']) ? (string) $payload['albumTitle'] : null,
                isset($payload['durationSeconds']) ? (int) $payload['durationSeconds'] : null,
            ),
        };
    }

    private function fetch(string $provider, CacheableLookup $lookup): object|null
    {
        return match (true) {
            $provider === 'musicbrainz' && $lookup instanceof ArtistLookup => $this->identityProvider->fetchArtist($lookup),
            $provider === 'musicbrainz' && $lookup instanceof AlbumLookup => $this->identityProvider->fetchAlbum($lookup),
            $provider === 'wikimedia' && $lookup instanceof ArtistLookup => $this->artistImageProvider->fetchArtistImage($lookup),
            $provider === WikipediaSummaryProvider::KEY && $lookup instanceof WikipediaLookup => $this->wikipediaProvider->fetch($lookup),
            $provider === 'lrclib' && $lookup instanceof LyricsLookup => $this->lyricsProvider->fetchLyrics($lookup),
            default => throw new InvalidArgumentException('Unsupported online enrichment provider or lookup type.'),
        };
    }
}
