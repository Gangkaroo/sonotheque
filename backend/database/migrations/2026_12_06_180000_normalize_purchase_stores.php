<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

return new class () extends Migration {
    public function up(): void
    {
        Schema::create('purchase_stores', function (Blueprint $table): void {
            $table->id();
            $table->string('name');
            $table->string('normalized_name')->unique();
            $table->timestamps();
        });
        Schema::table('owned_album_copies', function (Blueprint $table): void {
            $table->foreignId('purchase_store_id')->nullable()->constrained('purchase_stores')->restrictOnDelete();
            $table->index('purchase_store_id');
        });
        DB::table('owned_album_copies')->orderBy('id')->chunkById(500, function ($copies): void {
            foreach ($copies as $copy) {
                $name = trim((string) $copy->purchase_source);
                if ($name === '') {
                    continue;
                }
                $key = mb_strtolower($name);
                DB::table('purchase_stores')->insertOrIgnore([
                    'name' => $name, 'normalized_name' => $key,
                    'created_at' => now(), 'updated_at' => now(),
                ]);
                DB::table('owned_album_copies')->where('id', $copy->id)->update([
                    'purchase_store_id' => DB::table('purchase_stores')->where('normalized_name', $key)->value('id'),
                ]);
            }
        });
        Schema::table('owned_album_copies', fn (Blueprint $table) => $table->dropColumn('purchase_source'));
    }

    public function down(): void
    {
        Schema::table('owned_album_copies', fn (Blueprint $table) => $table->string('purchase_source')->nullable());
        DB::statement('UPDATE owned_album_copies AS copies SET purchase_source = stores.name FROM purchase_stores AS stores WHERE stores.id = copies.purchase_store_id');
        Schema::table('owned_album_copies', function (Blueprint $table): void {
            $table->dropIndex(['purchase_store_id']);
            $table->dropConstrainedForeignId('purchase_store_id');
        });
        Schema::dropIfExists('purchase_stores');
    }
};
