<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Attributes\Fillable;
use Illuminate\Database\Eloquent\Model;

#[Fillable(['name', 'normalized_name'])]
class PurchaseStore extends Model
{
    public static function forName(string $name): self
    {
        $name = trim($name);

        return static::query()->firstOrCreate(
            ['normalized_name' => mb_strtolower($name)],
            ['name' => $name],
        );
    }
}
