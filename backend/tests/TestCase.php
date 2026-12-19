<?php

namespace Tests;

use Illuminate\Foundation\Testing\TestCase as BaseTestCase;

abstract class TestCase extends BaseTestCase
{
    private int $originalTimeLimit;

    protected function setUp(): void
    {
        $this->originalTimeLimit = (int) ini_get('max_execution_time');
        parent::setUp();
    }

    protected function tearDown(): void
    {
        try {
            parent::tearDown();
        } finally {
            set_time_limit($this->originalTimeLimit);
        }
    }
}
