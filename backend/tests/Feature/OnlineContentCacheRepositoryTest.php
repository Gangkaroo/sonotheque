<?php

namespace Tests\Feature;

use App\Enums\OnlineContentStatus;
use App\Enums\OnlineContentType;
use App\Music\Enrichment\Data\ArtistLookup;
use App\Music\Enrichment\OnlineContentCacheRepository;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Tests\TestCase;

class OnlineContentCacheRepositoryTest extends TestCase
{
    use RefreshDatabase;

    public function test_it_stores_and_finds_normalized_provider_content(): void
    {
        $repository = $this->app->make(OnlineContentCacheRepository::class);
        $lookup = new ArtistLookup(10, 'Example Artist', [
            'musicbrainz' => 'mbid',
        ]);

        $stored = $repository->store(
            provider: 'example',
            type: OnlineContentType::Artist,
            lookup: $lookup,
            status: OnlineContentStatus::Ready,
            payload: ['country' => 'DE'],
            expiresAt: now()->addDay(),
            staleUntil: now()->addDays(2),
            providerReference: 'provider-artist-id',
            sourceUrl: 'https://example.test/artists/provider-artist-id',
        );

        $found = $repository->find('example', OnlineContentType::Artist, $lookup);

        $this->assertTrue($stored->is($found));
        $this->assertSame(OnlineContentType::Artist, $found->resource_type);
        $this->assertSame(OnlineContentStatus::Ready, $found->status);
        $this->assertSame(['country' => 'DE'], $found->payload);
        $this->assertSame('provider-artist-id', $found->provider_reference);
        $this->assertNotNull($found->expires_at);
    }

    public function test_cleanup_removes_only_the_discontinued_lastfm_cache(): void
    {
        $repository = $this->app->make(OnlineContentCacheRepository::class);
        $lookup = new ArtistLookup(10, 'Example Artist');
        foreach (['lastfm', 'musicbrainz', 'wikipedia'] as $provider) {
            $repository->store($provider, OnlineContentType::Artist, $lookup, OnlineContentStatus::NotFound, null, now()->addDay());
        }

        $migration = require database_path('migrations/2026_12_19_201000_remove_lastfm_enrichment_cache.php');
        $migration->up();

        $this->assertNull($repository->find('lastfm', OnlineContentType::Artist, $lookup));
        $this->assertNotNull($repository->find('musicbrainz', OnlineContentType::Artist, $lookup));
        $this->assertNotNull($repository->find('wikipedia', OnlineContentType::Artist, $lookup));
    }

    public function test_lookup_hash_is_independent_of_associative_key_order(): void
    {
        $repository = $this->app->make(OnlineContentCacheRepository::class);
        $first = new ArtistLookup(10, 'Example Artist', [
            'musicbrainz' => 'mbid',
            'wikidata' => 'Q123',
        ]);
        $second = new ArtistLookup(10, 'Example Artist', [
            'wikidata' => 'Q123',
            'musicbrainz' => 'mbid',
        ]);

        $this->assertSame($repository->lookupHash($first), $repository->lookupHash($second));
    }
}
