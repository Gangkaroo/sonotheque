<?php

namespace App\Http\Controllers;

use App\Models\Album;
use App\Models\Track;
use App\Music\Enrichment\AlbumMusicianCreditManager;
use App\Music\Enrichment\ArtistImageCache;
use App\Music\Enrichment\OnlineEnrichmentManager;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Response;

class OnlineEnrichmentController extends Controller
{
    public function __construct(private readonly OnlineEnrichmentManager $enrichment)
    {
    }

    public function lyrics(Track $track): JsonResponse
    {
        return response()->json($this->enrichment->lyricsForTrack($track));
    }

    public function identity(Request $request, Track $track): JsonResponse
    {
        return response()->json($this->enrichment->identityForTrack($track, artistId: $this->artistId($request)));
    }

    public function wikipedia(Request $request, Track $track): JsonResponse
    {
        $validated = $request->validate(['language' => ['sometimes', 'in:de,en']]);

        return response()->json($this->enrichment->wikipediaForTrack($track, $validated['language'] ?? 'en', $this->artistId($request)));
    }

    public function artistImage(Request $request, Track $track, ArtistImageCache $images): Response
    {
        $result = $this->enrichment->artistImageForTrack($track, $this->artistId($request));
        $imageUrl = $result['data']['imageUrl'] ?? null;

        abort_unless(is_string($imageUrl), 404);

        return $images->response($imageUrl) ?? abort(404);
    }

    public function artistImageInformation(Request $request, Track $track): JsonResponse
    {
        $artistId = $this->artistId($request);
        $result = $this->enrichment->artistImageForTrack($track, $artistId);
        if (($result['status'] ?? null) === 'ready' && is_array($result['data'] ?? null)) {
            $result['data']['imageUrl'] = "/api/enrichment/tracks/{$track->id}/artist-image"
                .($artistId === null ? '' : "?artist={$artistId}");
        }

        return response()->json($result);
    }

    private function artistId(Request $request): ?int
    {
        $validated = $request->validate(['artist' => ['sometimes', 'integer', 'min:1']]);

        return isset($validated['artist']) ? (int) $validated['artist'] : null;
    }

    public function albumMusicians(
        Album $album,
        AlbumMusicianCreditManager $musicians,
    ): JsonResponse {
        return response()->json($musicians->forAlbum($album));
    }

    public function resolveAlbumMusicians(
        Request $request,
        Album $album,
        AlbumMusicianCreditManager $musicians,
    ): JsonResponse {
        $validated = $request->validate([
            'releaseId' => ['required', 'uuid'],
        ]);

        return response()->json($musicians->resolveRelease($album, $validated['releaseId']));
    }
}
