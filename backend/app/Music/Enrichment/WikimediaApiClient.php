<?php

namespace App\Music\Enrichment;

use Illuminate\Http\Client\ConnectionException;
use Illuminate\Http\Client\Response;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Str;

class WikimediaApiClient
{
    /** @return array{itemId: string, articles: array<string, string>}|null */
    public function wikipediaArticles(string $property, string $musicBrainzId): ?array
    {
        if (! in_array($property, ['P434', 'P436'], true) || ! Str::isUuid($musicBrainzId)) {
            return null;
        }

        $query = <<<SPARQL
SELECT DISTINCT ?item ?article WHERE {
  ?item wdt:{$property} "{$musicBrainzId}" .
  OPTIONAL {
    ?article schema:about ?item ; schema:isPartOf ?wiki .
    VALUES ?wiki { <https://de.wikipedia.org/> <https://en.wikipedia.org/> }
  }
}
LIMIT 5
SPARQL;
        $payload = $this->payload($this->request(
            (string) config('sonotheque.enrichment.wikimedia.wikidata_query_url'),
            ['query' => $query, 'format' => 'json'],
            'application/sparql-results+json',
            timeout: 7,
        ));
        $bindings = $payload['results']['bindings'] ?? null;
        if (! is_array($bindings)) {
            throw new EnrichmentProviderException('Wikidata returned an invalid response.', false, 'invalid_response');
        }

        $items = [];
        $articles = [];
        foreach ($bindings as $binding) {
            $item = $this->text($binding['item']['value'] ?? null);
            if ($item === null || ! preg_match('~^https?://www\.wikidata\.org/entity/(Q[1-9][0-9]*)$~D', $item, $entity)) {
                continue;
            }
            $items[$entity[1]] = true;
            $article = $this->text($binding['article']['value'] ?? null);
            if ($article !== null && preg_match('~^https://(de|en)\.wikipedia\.org/wiki/[^?#]+$~D', $article, $match)) {
                $articles[$match[1]] = $article;
            }
        }

        return count($items) === 1 ? ['itemId' => array_key_first($items), 'articles' => $articles] : null;
    }

    public function wikipediaExtract(string $language, string $article, string $itemId): ?string
    {
        $prefix = "https://{$language}.wikipedia.org/wiki/";
        if (! in_array($language, ['de', 'en'], true) || ! str_starts_with($article, $prefix)) {
            return null;
        }

        $title = rawurlencode(rawurldecode(substr($article, strlen($prefix))));
        $response = $this->request("https://{$language}.wikipedia.org/api/rest_v1/page/summary/{$title}", [], timeout: 7);
        if ($response->status() === 404) {
            return null;
        }

        $summary = $this->payload($response);

        return ($summary['type'] ?? null) === 'standard' && ($summary['wikibase_item'] ?? null) === $itemId
            ? $this->text($summary['extract'] ?? null)
            : null;
    }

    /** @return array{itemUrl: string, fileName: string}|null */
    public function findArtistImage(string $musicBrainzId): ?array
    {
        if (! preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i', $musicBrainzId)) {
            return null;
        }

        $query = <<<SPARQL
SELECT ?item ?image WHERE {
  ?item wdt:P434 "{$musicBrainzId}" .
  ?item wdt:P18 ?image .
}
LIMIT 1
SPARQL;
        $payload = $this->payload($this->request(
            (string) config('sonotheque.enrichment.wikimedia.wikidata_query_url'),
            ['query' => $query, 'format' => 'json'],
            'application/sparql-results+json',
        ));
        $binding = $payload['results']['bindings'][0] ?? null;
        if (! is_array($binding)) {
            return null;
        }

        $itemUrl = $this->text($binding['item']['value'] ?? null);
        $imageUrl = $this->text($binding['image']['value'] ?? null);
        $fileName = $imageUrl === null ? null : $this->commonsFileName($imageUrl);

        return $itemUrl !== null && $fileName !== null
            ? ['itemUrl' => $itemUrl, 'fileName' => $fileName]
            : null;
    }

    /** @return array<string, mixed>|null */
    public function fileInformation(string $fileName): ?array
    {
        $payload = $this->payload($this->request(
            (string) config('sonotheque.enrichment.wikimedia.commons_api_url'),
            [
                'action' => 'query',
                'format' => 'json',
                'formatversion' => 2,
                'prop' => 'imageinfo',
                'titles' => 'File:'.$fileName,
                'iiprop' => 'url|size|extmetadata',
                'iiurlwidth' => 600,
            ],
        ));
        $page = $payload['query']['pages'][0] ?? null;
        $image = is_array($page) ? ($page['imageinfo'][0] ?? null) : null;

        return is_array($image) ? $image : null;
    }

    /** @param array<string, mixed> $parameters */
    private function request(string $url, array $parameters, string $accept = 'application/json', ?int $timeout = null): Response
    {
        $configuration = config('sonotheque.enrichment.wikimedia');
        $caBundle = trim((string) ($configuration['ca_bundle'] ?? ''));

        try {
            return Http::accept($accept)
                ->withUserAgent((string) ($configuration['user_agent'] ?? ''))
                ->withOptions([
                    'proxy' => (string) ($configuration['proxy'] ?? ''),
                    'verify' => $caBundle !== '' ? $caBundle : true,
                ])
                ->timeout(min($timeout ?? PHP_INT_MAX, max(1, (int) ($configuration['timeout_seconds'] ?? 20))))
                ->get($url, $parameters);
        } catch (ConnectionException $exception) {
            $message = strtolower($exception->getMessage());

            throw new EnrichmentProviderException(
                'Wikimedia could not be reached: '.$exception->getMessage(),
                errorCode: match (true) {
                    str_contains($message, 'curl error 60'), str_contains($message, 'certificate') => 'tls_certificate',
                    str_contains($message, 'timed out'), str_contains($message, 'timeout') => 'timeout',
                    default => 'connection',
                },
            );
        }
    }

    /** @return array<string, mixed> */
    private function payload(Response $response): array
    {
        if ($response->failed()) {
            $retryAfter = $response->header('Retry-After');

            throw new EnrichmentProviderException(
                'Wikimedia returned an HTTP error.',
                $response->serverError() || $response->status() === 429,
                match (true) {
                    $response->status() === 429 => 'rate_limited',
                    $response->serverError() => 'provider_unavailable',
                    default => 'provider_error',
                },
                is_numeric($retryAfter) ? max(1, (int) $retryAfter) : null,
            );
        }

        $payload = $response->json();
        if (! is_array($payload)) {
            throw new EnrichmentProviderException(
                'Wikimedia returned an invalid response.',
                false,
                'invalid_response',
            );
        }

        return $payload;
    }

    private function commonsFileName(string $url): ?string
    {
        $path = parse_url($url, PHP_URL_PATH);
        $marker = '/Special:FilePath/';
        if (! is_string($path) || ! str_contains($path, $marker)) {
            return null;
        }

        $fileName = rawurldecode(substr($path, strpos($path, $marker) + strlen($marker)));

        return trim($fileName) !== '' ? trim($fileName) : null;
    }

    private function text(mixed $value): ?string
    {
        if (! is_scalar($value)) {
            return null;
        }

        $value = trim((string) $value);

        return $value === '' ? null : $value;
    }
}
