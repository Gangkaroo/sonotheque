<?php

namespace Tests\Unit;

use App\Music\Metadata\MetadataFileOpener;
use PHPUnit\Framework\TestCase;
use RuntimeException;

class MetadataFileOpenerTest extends TestCase
{
    public function test_transient_open_failures_are_retried(): void
    {
        $opener = $this->opener(2);
        $stream = $opener->open('unused', 'rb');
        $this->assertIsResource($stream);
        $this->assertSame(3, $opener->attempts);
        fclose($stream);
    }

    public function test_retries_are_bounded(): void
    {
        $opener = $this->opener(99);
        try {
            $opener->open('unused', 'rb');
            $this->fail('Expected a busy-file error.');
        } catch (RuntimeException $error) {
            $this->assertSame(5, $opener->attempts);
            $this->assertStringContainsString('temporarily busy', $error->getMessage());
        }
    }

    public function test_permanent_open_failures_are_not_retried(): void
    {
        $opener = $this->opener(99, 'Permission denied');
        try {
            $opener->open('unused', 'rb');
            $this->fail('Expected a permission error.');
        } catch (RuntimeException $error) {
            $this->assertSame(1, $opener->attempts);
            $this->assertStringContainsString('Permission denied', $error->getMessage());
        }
    }

    private function opener(int $failures, string $message = 'Resource temporarily unavailable'): MetadataFileOpener
    {
        return new class ($failures, $message) extends MetadataFileOpener {
            public int $attempts = 0;

            public function __construct(private int $failures, private string $message)
            {
            }

            protected function attempt(string $path, string $mode)
            {
                $this->attempts++;
                if ($this->attempts <= $this->failures) {
                    @trigger_error($this->message, E_USER_WARNING);

                    return false;
                }

                return fopen('php://memory', 'r+b');
            }

            protected function wait(int $microseconds): void
            {
            }
        };
    }
}
