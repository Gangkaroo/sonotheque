<?php

namespace App\Music\Metadata;

use RuntimeException;

class MetadataFileOpener
{
    /** @return resource */
    public function open(string $path, string $mode)
    {
        foreach ([0, 100000, 250000, 500000, 1000000] as $delay) {
            if ($delay > 0) {
                $this->wait($delay);
            }
            error_clear_last();
            $stream = $this->attempt($path, $mode);
            if ($stream !== false) {
                return $stream;
            }
            $message = error_get_last()['message'] ?? 'The audio file could not be opened.';
            if (! str_contains(strtolower($message), 'resource temporarily unavailable')) {
                throw new RuntimeException($message);
            }
        }

        throw new RuntimeException("The audio file is temporarily busy after several attempts. Close other applications accessing it and retry. {$message}");
    }

    /** @return resource|false */
    protected function attempt(string $path, string $mode)
    {
        return @fopen($path, $mode);
    }

    protected function wait(int $microseconds): void
    {
        usleep($microseconds);
    }
}
