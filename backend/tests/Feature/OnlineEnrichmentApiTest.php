<?php

namespace Tests\Feature;

use App\Enums\OnlineContentStatus;
use App\Jobs\RefreshOnlineEnrichment;
use App\Models\Album;
use App\Models\AlbumMusicianEnrichment;
use App\Models\ApplicationSetting;
use App\Models\Artist;
use App\Models\Library;
use App\Models\MediaFile;
use App\Models\Track;
use App\Music\Enrichment\OnlineEnrichmentManager;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Http\Client\ConnectionException;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Queue;
use Illuminate\Support\Facades\Storage;
use Tests\TestCase;

class OnlineEnrichmentApiTest extends TestCase
{
    use RefreshDatabase;

    public function test_disabled_enrichment_never_contacts_a_provider(): void
    {
        $track = $this->createTrack();
        Http::fake();

        $this->getJson("/api/enrichment/tracks/{$track->id}/identity")
            ->assertOk()
            ->assertJsonPath('artist.status', 'disabled')
            ->assertJsonPath('album.status', 'disabled');
        $this->getJson("/api/enrichment/tracks/{$track->id}/lyrics")
            ->assertOk()
            ->assertJsonPath('status', 'disabled');
        $this->getJson("/api/enrichment/tracks/{$track->id}/wikipedia")
            ->assertOk()
            ->assertJsonPath('artist.status', 'disabled')
            ->assertJsonPath('album.status', 'disabled');

        Http::assertNothingSent();
    }

    public function test_enrichment_is_normalized_and_reused_from_the_cache(): void
    {
        config(['sonotheque.enrichment.providers.musicbrainz.minimum_interval_ms' => 0]);
        $track = $this->createTrack([
            'comments' => [
                'musicbrainz_albumartistid' => ['5b11f4ce-a62d-471e-81fc-a69a8278c7da'],
                'musicbrainz_albumid' => ['18d5d0ca-1107-4df2-9d51-df1c5fe57490'],
            ],
        ]);
        ApplicationSetting::current()->update([
            'lastfm_api_key' => 'test-key',
            'online_information_enabled' => true,
            'online_lyrics_enabled' => true,
        ]);
        Http::preventStrayRequests()->fake([
            '*musicbrainz.org*/artist/*' => Http::response([
                'id' => '5b11f4ce-a62d-471e-81fc-a69a8278c7da',
                'name' => 'Example Artist',
                'country' => 'DE',
            ]),
            '*musicbrainz.org*/release/*' => Http::response([
                'id' => '18d5d0ca-1107-4df2-9d51-df1c5fe57490',
                'title' => 'Example Album',
                'artist-credit' => [['name' => 'Example Artist']],
                'date' => '2000-01-01',
            ]),
            '*lrclib.net*' => Http::response([
                'id' => 99,
                'instrumental' => false,
                'plainLyrics' => 'Lyrics',
                'syncedLyrics' => null,
            ]),
        ]);

        $this->getJson("/api/enrichment/tracks/{$track->id}/identity")
            ->assertOk()
            ->assertJsonPath('artist.status', 'ready')
            ->assertJsonPath('artist.cached', false)
            ->assertJsonPath('artist.data.attribution.label', 'MusicBrainz')
            ->assertJsonPath('artist.data.country', 'DE')
            ->assertJsonPath('album.status', 'ready')
            ->assertJsonPath('album.data.releaseDate', '2000-01-01');
        $this->getJson("/api/enrichment/tracks/{$track->id}/identity")
            ->assertOk()
            ->assertJsonPath('artist.cached', true)
            ->assertJsonPath('album.cached', true);

        $lyricsUrl = "/api/enrichment/tracks/{$track->id}/lyrics";
        $this->getJson($lyricsUrl)
            ->assertOk()
            ->assertJsonPath('status', 'ready')
            ->assertJsonPath('cached', false)
            ->assertJsonPath('data.plainLyrics', 'Lyrics');
        $this->getJson($lyricsUrl)
            ->assertOk()
            ->assertJsonPath('cached', true);

        Http::assertSentCount(3);
    }

    public function test_wikipedia_queues_separate_lookups_and_caches_fallback_and_missing_articles(): void
    {
        $track = $this->createTrack([
            'comments' => [
                'musicbrainz_albumartistid' => ['5b11f4ce-a62d-471e-81fc-a69a8278c7da'],
                'musicbrainz_releasegroupid' => ['18d5d0ca-1107-4df2-9d51-df1c5fe57490'],
            ],
        ]);
        ApplicationSetting::current()->update(['online_information_enabled' => true]);
        Queue::fake();
        $item = ['value' => 'http://www.wikidata.org/entity/Q123'];
        $english = 'https://en.wikipedia.org/wiki/Example_Artist';
        Http::preventStrayRequests()->fake([
            '*query.wikidata.org*' => fn ($request) => Http::response([
                'results' => ['bindings' => str_contains($request['query'], 'P434') ? [
                    ['item' => $item, 'article' => ['value' => 'https://de.wikipedia.org/wiki/Example_Artist']],
                    ['item' => $item, 'article' => ['value' => $english]],
                ] : []],
            ]),
            '*de.wikipedia.org*' => Http::response([
                'type' => 'standard', 'wikibase_item' => 'Q999', 'extract' => 'Wrong artist',
            ]),
            '*en.wikipedia.org*' => Http::response([
                'type' => 'standard', 'wikibase_item' => 'Q123', 'extract' => 'Artist biography',
            ]),
        ]);

        $url = "/api/enrichment/tracks/{$track->id}/wikipedia?language=de";
        $this->getJson($url)
            ->assertOk()
            ->assertJsonPath('artist.status', 'pending')
            ->assertJsonPath('album.status', 'pending');
        Http::assertNothingSent();
        Queue::assertPushed(RefreshOnlineEnrichment::class, 2);

        $manager = app(OnlineEnrichmentManager::class);
        foreach (Queue::pushed(RefreshOnlineEnrichment::class) as $job) {
            $job->handle($manager);
        }

        $this->getJson($url)
            ->assertOk()
            ->assertJsonPath('artist.status', 'ready')
            ->assertJsonPath('artist.cached', true)
            ->assertJsonPath('artist.data.extract', 'Artist biography')
            ->assertJsonPath('artist.data.language', 'en')
            ->assertJsonPath('artist.data.attribution.sourceUrl', $english)
            ->assertJsonPath('album.status', 'not_found')
            ->assertJsonPath('album.cached', true);
        $this->getJson($url.'&artist='.$track->album->primary_artist_id)
            ->assertOk()
            ->assertJsonPath('artist.cached', true)
            ->assertJsonPath('artist.data.extract', 'Artist biography')
            ->assertJsonPath('album.status', 'not_found');
        Queue::assertPushed(RefreshOnlineEnrichment::class, 2);
        Http::assertSentCount(4);
    }

    public function test_wikipedia_artist_scope_uses_the_track_artist_on_a_compilation(): void
    {
        $artistMbid = '5b11f4ce-a62d-471e-81fc-a69a8278c7da';
        $track = $this->createTrack([
            'comments' => [
                'musicbrainz_artistid' => [$artistMbid],
                'musicbrainz_albumartistid' => ['89ad4ac3-39f7-470e-963a-56509c546377'],
                'musicbrainz_releasegroupid' => ['18d5d0ca-1107-4df2-9d51-df1c5fe57490'],
            ],
        ]);
        $performer = Artist::create(['name' => 'The Performer', 'sort_name' => 'The Performer', 'browse_initial' => 'T']);
        $track->artists()->sync([
            $track->album->primary_artist_id => ['role' => 'primary', 'position' => 1],
            $performer->id => ['role' => 'primary', 'position' => 0],
        ]);
        ApplicationSetting::current()->update(['online_information_enabled' => true]);
        Queue::fake();
        Http::preventStrayRequests()->fake([
            "*musicbrainz.org*/artist/{$artistMbid}*" => Http::response(['id' => $artistMbid, 'name' => 'The Performer']),
        ]);

        $this->getJson("/api/enrichment/tracks/{$track->id}/wikipedia?artist={$performer->id}")
            ->assertOk()
            ->assertJsonPath('artist.status', 'pending')
            ->assertJsonPath('album.status', 'not_found');
        Http::assertNothingSent();
        Queue::assertPushed(RefreshOnlineEnrichment::class, 1);
        Queue::assertPushed(RefreshOnlineEnrichment::class, fn ($job) => $job->lookup === [
            'entity' => 'artist', 'musicBrainzId' => $artistMbid, 'language' => 'en',
        ]);

        $this->getJson("/api/enrichment/tracks/{$track->id}/identity?artist={$performer->id}")
            ->assertOk()
            ->assertJsonPath('artist.data.name', 'The Performer')
            ->assertJsonPath('album.status', 'not_found');
        Http::assertSentCount(1);
    }

    public function test_wikipedia_uses_cached_musicbrainz_matches_for_untagged_tracks(): void
    {
        config(['sonotheque.enrichment.providers.musicbrainz.minimum_interval_ms' => 0]);
        $track = $this->createTrack();
        ApplicationSetting::current()->update(['online_information_enabled' => true]);
        Queue::fake();
        $artistId = '5b11f4ce-a62d-471e-81fc-a69a8278c7da';
        $groupId = '18d5d0ca-1107-4df2-9d51-df1c5fe57490';
        Http::preventStrayRequests()->fake([
            '*musicbrainz.org*/artist?*' => Http::response([
                'artists' => [['id' => $artistId, 'name' => 'Example Artist', 'score' => 100]],
            ]),
            '*musicbrainz.org*/release-group?*' => Http::response([
                'release-groups' => [[
                    'id' => $groupId,
                    'title' => 'Example Album',
                    'artist-credit' => [['name' => 'Example Artist']],
                    'score' => 100,
                ]],
            ]),
        ]);
        $url = "/api/enrichment/tracks/{$track->id}/wikipedia";

        $this->getJson($url)
            ->assertOk()
            ->assertJsonPath('artist.status', 'pending')
            ->assertJsonPath('album.status', 'pending');
        Http::assertNothingSent();
        Queue::assertNothingPushed();

        $this->getJson("/api/enrichment/tracks/{$track->id}/identity")
            ->assertOk()
            ->assertJsonPath('artist.status', 'ready')
            ->assertJsonPath('album.status', 'ready');
        $this->getJson($url)->assertOk();

        Queue::assertPushed(RefreshOnlineEnrichment::class, fn ($job) => $job->lookup === [
            'entity' => 'artist', 'musicBrainzId' => $artistId, 'language' => 'en',
        ]);
        Queue::assertPushed(RefreshOnlineEnrichment::class, fn ($job) => $job->lookup === [
            'entity' => 'release-group', 'musicBrainzId' => $groupId, 'language' => 'en',
        ]);
        Http::assertSentCount(2);
    }

    public function test_wikipedia_uses_one_album_cache_entry_when_a_release_tag_resolves_to_a_group(): void
    {
        config(['sonotheque.enrichment.providers.musicbrainz.minimum_interval_ms' => 0]);
        $artistId = '5b11f4ce-a62d-471e-81fc-a69a8278c7da';
        $releaseId = '18d5d0ca-1107-4df2-9d51-df1c5fe57490';
        $groupId = '7d9e118d-e0bd-4710-a745-400b8222cb47';
        $track = $this->createTrack([
            'comments' => [
                'musicbrainz_albumartistid' => [$artistId],
                'musicbrainz_albumid' => [$releaseId],
            ],
        ]);
        ApplicationSetting::current()->update(['online_information_enabled' => true]);
        Queue::fake();
        $article = 'https://en.wikipedia.org/wiki/Example_Album';
        Http::preventStrayRequests()->fake([
            "*musicbrainz.org*/artist/{$artistId}*" => Http::response(['id' => $artistId, 'name' => 'Example Artist']),
            "*musicbrainz.org*/release/{$releaseId}*" => Http::response([
                'id' => $releaseId,
                'title' => 'Example Album',
                'release-group' => ['id' => $groupId],
            ]),
            '*query.wikidata.org*' => Http::response(['results' => ['bindings' => [[
                'item' => ['value' => 'http://www.wikidata.org/entity/Q456'],
                'article' => ['value' => $article],
            ]]]]),
            '*en.wikipedia.org*' => Http::response([
                'type' => 'standard', 'wikibase_item' => 'Q456', 'extract' => 'Album introduction',
            ]),
        ]);
        $url = "/api/enrichment/tracks/{$track->id}/wikipedia";

        $this->getJson($url)->assertOk()->assertJsonPath('album.status', 'pending');
        Http::assertNothingSent();
        Queue::assertNotPushed(RefreshOnlineEnrichment::class, fn ($job) => $job->resourceType === 'album');

        $this->getJson("/api/enrichment/tracks/{$track->id}/identity")
            ->assertOk()
            ->assertJsonPath('album.data.releaseGroupId', $groupId);
        $this->getJson($url)->assertOk()->assertJsonPath('album.status', 'pending');

        $jobs = Queue::pushed(RefreshOnlineEnrichment::class, fn ($job) => $job->resourceType === 'album');
        $this->assertCount(1, $jobs);
        $this->assertSame(['entity' => 'release-group', 'musicBrainzId' => $groupId, 'language' => 'en'], $jobs->first()->lookup);
        $jobs->first()->handle(app(OnlineEnrichmentManager::class));

        $track->mediaFile->update(['raw_metadata' => [
            'comments' => [
                'musicbrainz_albumartistid' => [$artistId],
                'musicbrainz_releasegroupid' => [$groupId],
            ],
        ]]);
        $this->getJson($url)
            ->assertOk()
            ->assertJsonPath('album.cached', true)
            ->assertJsonPath('album.data.extract', 'Album introduction');
        $this->assertCount(1, Queue::pushed(RefreshOnlineEnrichment::class, fn ($job) => $job->resourceType === 'album'));
        Http::assertSentCount(4);
    }

    public function test_provider_connection_errors_return_a_safe_specific_category(): void
    {
        $track = $this->createTrack();
        ApplicationSetting::current()->update(['online_lyrics_enabled' => true]);
        Http::fake(fn () => throw new ConnectionException(
            'cURL error 60: SSL certificate problem: unable to get local issuer certificate',
        ));

        $this->getJson("/api/enrichment/tracks/{$track->id}/lyrics")
            ->assertOk()
            ->assertJsonPath('status', 'error')
            ->assertJsonPath('errorCode', 'tls_certificate')
            ->assertJsonPath('data', null);
    }

    public function test_artist_image_is_resolved_from_wikimedia_and_cached(): void
    {
        config(['sonotheque.enrichment.providers.musicbrainz.minimum_interval_ms' => 0]);
        $track = $this->createTrack([
            'comments' => [
                'musicbrainz_albumartistid' => ['5b11f4ce-a62d-471e-81fc-a69a8278c7da'],
                'musicbrainz_albumid' => ['18d5d0ca-1107-4df2-9d51-df1c5fe57490'],
            ],
        ]);
        ApplicationSetting::current()->update([
            'online_information_enabled' => true,
        ]);
        Storage::fake('local');
        $artistImage = base64_decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=');
        Http::fake([
            '*musicbrainz.org*' => Http::sequence()
                ->push(['id' => '5b11f4ce-a62d-471e-81fc-a69a8278c7da', 'name' => 'Example Artist'])
                ->push([
                    'id' => '18d5d0ca-1107-4df2-9d51-df1c5fe57490',
                    'title' => 'Example Album',
                    'artist-credit' => [['name' => 'Example Artist']],
                ]),
            '*query.wikidata.org*' => Http::response([
                'results' => ['bindings' => [[
                    'item' => ['value' => 'http://www.wikidata.org/entity/Q123'],
                    'image' => ['value' => 'http://commons.wikimedia.org/wiki/Special:FilePath/Example%20Artist.png'],
                ]]],
            ]),
            '*commons.wikimedia.org*' => Http::response([
                'query' => ['pages' => [[
                    'imageinfo' => [[
                        'thumburl' => 'https://upload.wikimedia.org/example-artist.png',
                        'thumbwidth' => 600,
                        'thumbheight' => 600,
                        'descriptionurl' => 'https://commons.wikimedia.org/wiki/File:Example_Artist.png',
                        'extmetadata' => [
                            'Artist' => ['value' => 'Example Photographer'],
                            'LicenseShortName' => ['value' => 'CC BY 4.0'],
                            'LicenseUrl' => ['value' => 'https://creativecommons.org/licenses/by/4.0/'],
                        ],
                    ]],
                ]]],
            ]),
            'https://upload.wikimedia.org/*' => Http::response($artistImage, 200, ['Content-Type' => 'image/png']),
        ]);

        $metadataUrl = "/api/enrichment/tracks/{$track->id}/artist-image-information";
        $this->getJson($metadataUrl)
            ->assertOk()
            ->assertJsonPath('status', 'ready')
            ->assertJsonPath('data.imageUrl', "/api/enrichment/tracks/{$track->id}/artist-image")
            ->assertJsonPath('data.author', 'Example Photographer')
            ->assertJsonPath('data.licenseName', 'CC BY 4.0');
        $this->getJson($metadataUrl)->assertJsonPath('cached', true);

        $imageUrl = "/api/enrichment/tracks/{$track->id}/artist-image";
        $this->get($imageUrl)->assertOk()->assertHeader('Content-Type', 'image/png')->assertContent($artistImage);
        $artistQuery = '?artist='.$track->album->primary_artist_id;
        $this->getJson($metadataUrl.$artistQuery)
            ->assertOk()
            ->assertJsonPath('cached', true)
            ->assertJsonPath('data.imageUrl', $imageUrl.$artistQuery);
        $this->get($imageUrl.$artistQuery)->assertOk()->assertContent($artistImage);

        Http::assertSentCount(5);
    }

    public function test_artist_image_proxy_rejects_non_wikimedia_hosts(): void
    {
        config(['sonotheque.enrichment.providers.musicbrainz.minimum_interval_ms' => 0]);
        $track = $this->createTrack([
            'comments' => ['musicbrainz_albumartistid' => ['5b11f4ce-a62d-471e-81fc-a69a8278c7da']],
        ]);
        ApplicationSetting::current()->update(['online_information_enabled' => true]);
        Http::fake([
            '*musicbrainz.org*' => Http::response([
                'id' => '5b11f4ce-a62d-471e-81fc-a69a8278c7da',
                'name' => 'Example Artist',
            ]),
            '*query.wikidata.org*' => Http::response([
                'results' => ['bindings' => [[
                    'item' => ['value' => 'http://www.wikidata.org/entity/Q123'],
                    'image' => ['value' => 'http://commons.wikimedia.org/wiki/Special:FilePath/Example.png'],
                ]]],
            ]),
            '*commons.wikimedia.org*' => Http::response([
                'query' => ['pages' => [[
                    'imageinfo' => [[
                        'thumburl' => 'https://example.com/artist.png',
                        'descriptionurl' => 'https://commons.wikimedia.org/wiki/File:Example.png',
                    ]],
                ]]],
            ]),
        ]);

        $this->getJson("/api/enrichment/tracks/{$track->id}/artist-image-information")->assertOk();
        $this->get("/api/enrichment/tracks/{$track->id}/artist-image")->assertNotFound();

        Http::assertNotSent(fn ($request): bool => str_contains($request->url(), 'example.com'));
    }

    public function test_musicbrainz_identity_uses_identifiers_retained_during_the_scan(): void
    {
        config(['sonotheque.enrichment.providers.musicbrainz.minimum_interval_ms' => 0]);
        $track = $this->createTrack([
            'comments' => [
                'musicbrainz_albumartistid' => ['5b11f4ce-a62d-471e-81fc-a69a8278c7da'],
                'musicbrainz_albumid' => ['18d5d0ca-1107-4df2-9d51-df1c5fe57490'],
            ],
        ]);
        ApplicationSetting::current()->update(['online_information_enabled' => true]);
        Http::fakeSequence()
            ->push([
                'id' => '5b11f4ce-a62d-471e-81fc-a69a8278c7da',
                'name' => 'Example Artist',
                'country' => 'DE',
            ])
            ->push([
                'id' => '18d5d0ca-1107-4df2-9d51-df1c5fe57490',
                'title' => 'Example Album',
                'date' => '2020-03-06',
                'artist-credit' => [['name' => 'Example Artist']],
                'release-group' => ['primary-type' => 'Album'],
            ]);

        $this->getJson("/api/enrichment/tracks/{$track->id}/identity")
            ->assertOk()
            ->assertJsonPath('artist.status', 'ready')
            ->assertJsonPath('artist.data.matchMethod', 'tag')
            ->assertJsonPath('artist.data.country', 'DE')
            ->assertJsonPath('album.status', 'ready')
            ->assertJsonPath('album.data.releaseDate', '2020-03-06');
    }

    public function test_musicbrainz_album_identity_prefers_the_selected_musician_release(): void
    {
        config(['sonotheque.enrichment.providers.musicbrainz.minimum_interval_ms' => 0]);
        $track = $this->createTrack();
        $releaseId = '18d5d0ca-1107-4df2-9d51-df1c5fe57490';
        AlbumMusicianEnrichment::create([
            'album_id' => $track->album_id,
            'provider' => 'musicbrainz',
            'lookup_version' => 4,
            'status' => OnlineContentStatus::Pending,
            'selected_release_id' => $releaseId,
        ]);
        ApplicationSetting::current()->update(['online_information_enabled' => true]);
        Http::fake([
            '*musicbrainz.org*' => Http::response([
                'id' => $releaseId,
                'title' => 'Example Album',
                'date' => '2020-03-06',
                'artist-credit' => [['name' => 'Example Artist']],
                'release-group' => ['primary-type' => 'Album'],
            ]),
        ]);

        $result = app(OnlineEnrichmentManager::class)->albumIdentityForTrack($track);

        $this->assertSame('ready', $result['status']);
        $this->assertSame($releaseId, $result['data']['providerReference']);
        $this->assertSame('2020-03-06', $result['data']['releaseDate']);
        Http::assertSent(fn ($request): bool => str_contains($request->url(), "/release/{$releaseId}"));
    }

    /** @param array<string, mixed> $rawMetadata */
    private function createTrack(array $rawMetadata = []): Track
    {
        $artist = Artist::create([
            'name' => 'Example Artist',
            'sort_name' => 'Example Artist',
            'browse_initial' => 'E',
        ]);
        $root = Library::create(['name' => 'Test'])->roots()->create([
            'name' => 'Music',
            'path' => 'D:/Music',
            'path_hash' => hash('sha256', 'd:/music'),
        ]);
        $album = Album::create([
            'library_root_id' => $root->id,
            'primary_artist_id' => $artist->id,
            'title' => 'Example Album',
            'sort_title' => 'Example Album',
            'relative_path' => 'Example Artist/Example Album',
            'relative_path_hash' => hash('sha256', 'example artist/example album'),
        ]);
        $mediaFile = MediaFile::create([
            'library_root_id' => $root->id,
            'album_id' => $album->id,
            'relative_path' => 'Example Artist/Example Album/track.mp3',
            'relative_path_hash' => hash('sha256', 'example artist/example album/track.mp3'),
            'file_size' => 1,
            'modified_at' => now(),
            'last_seen_at' => now(),
            'raw_metadata' => $rawMetadata,
        ]);
        $track = Track::create([
            'album_id' => $album->id,
            'media_file_id' => $mediaFile->id,
            'title' => 'Example Track',
            'sort_title' => 'Example Track',
            'duration_ms' => 123000,
            'disc_number' => 1,
            'track_number' => 1,
        ]);
        $track->artists()->attach($artist, ['role' => 'primary', 'position' => 0]);

        return $track;
    }
}
