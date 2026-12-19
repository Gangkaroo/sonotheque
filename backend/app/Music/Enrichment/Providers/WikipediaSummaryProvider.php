<?php

namespace App\Music\Enrichment\Providers;

use App\Music\Enrichment\Data\ProviderAttribution;
use App\Music\Enrichment\Data\WikipediaLookup;
use App\Music\Enrichment\Data\WikipediaSummary;
use App\Music\Enrichment\WikimediaApiClient;

class WikipediaSummaryProvider
{
    public const KEY = 'wikipedia';

    public function __construct(
        private readonly WikimediaApiClient $wikimedia,
    ) {
    }

    public function fetch(WikipediaLookup $lookup): ?WikipediaSummary
    {
        $property = match ($lookup->entity) {
            'artist' => 'P434',
            'release-group' => 'P436',
            default => null,
        };
        if ($property === null) {
            return null;
        }

        $match = $this->wikimedia->wikipediaArticles($property, $lookup->musicBrainzId);
        if ($match === null) {
            return null;
        }

        foreach (array_unique([$lookup->language, 'en']) as $language) {
            $article = $match['articles'][$language] ?? null;
            if ($article === null) {
                continue;
            }

            $extract = $this->wikimedia->wikipediaExtract($language, $article, $match['itemId']);
            if ($extract !== null) {
                return new WikipediaSummary(
                    $extract,
                    $language,
                    new ProviderAttribution(self::KEY, 'Wikipedia', $article),
                );
            }
        }

        return null;
    }
}
