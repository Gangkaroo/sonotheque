<?php

namespace App\Music\Enrichment\Data;

final readonly class WikipediaSummary
{
    public function __construct(
        public string $extract,
        public string $language,
        public ProviderAttribution $attribution,
    ) {
    }

    /** @return array<string, mixed> */
    public function toArray(): array
    {
        return [
            'extract' => $this->extract,
            'language' => $this->language,
            'attribution' => $this->attribution->toArray(),
            'licenseUrl' => 'https://creativecommons.org/licenses/by-sa/4.0/',
        ];
    }
}
