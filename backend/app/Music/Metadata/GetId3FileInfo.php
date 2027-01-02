<?php

namespace App\Music\Metadata;

final class GetId3FileInfo
{
    /** @return array<string, mixed> */
    public static function read(string $path): array
    {
        $information = (new \getID3())->analyze($path);
        $tags = $information['tags'] ?? [];

        // The text merger cannot handle structured fields such as ID3 contributor credits.
        foreach ($tags as $format => $fields) {
            foreach ($fields as $name => $values) {
                $information['tags'][$format][$name] = array_filter($values, is_string(...));
            }
        }

        \getid3_lib::CopyTagsToComments($information);

        if (isset($information['tags'])) {
            $information['tags'] = $tags;
        }

        return $information;
    }
}
