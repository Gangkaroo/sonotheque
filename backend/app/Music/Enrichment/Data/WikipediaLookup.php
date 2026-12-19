<?php

namespace App\Music\Enrichment\Data;

use App\Music\Enrichment\Contracts\CacheableLookup;

final readonly class WikipediaLookup implements CacheableLookup
{
    public function __construct(
        public string $entity,
        public string $musicBrainzId,
        public string $language,
    ) {
    }

    public function cachePayload(): array
    {
        return [
            'entity' => $this->entity,
            'musicBrainzId' => $this->musicBrainzId,
            'language' => $this->language,
        ];
    }
}
