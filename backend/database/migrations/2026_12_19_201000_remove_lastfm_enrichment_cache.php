<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

return new class () extends Migration {
    public function up(): void
    {
        DB::table('online_content_cache')->where('provider', 'lastfm')->delete();
    }

    public function down(): void
    {
        // Expired integration data is intentionally not restored.
    }
};
