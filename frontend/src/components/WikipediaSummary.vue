<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'

import type { WikipediaSummary } from '@/stores/onlineEnrichment'

const props = defineProps<{ summary: WikipediaSummary }>()
const { t } = useI18n()
const expanded = ref(false)
const preview = computed(() => {
  const text = props.summary.extract
  if (text.length <= 360) return text

  const end = text.lastIndexOf(' ', 360)
  return `${text.slice(0, end > 0 ? end : 360)}…`
})
</script>

<template>
  <div class="mt-3">
    <p class="wikipedia-extract" :lang="summary.language">{{ expanded ? summary.extract : preview }}</p>
    <div class="d-flex flex-wrap align-center ga-2 mt-1">
      <v-btn
        v-if="preview !== summary.extract"
        size="small"
        variant="text"
        :aria-expanded="expanded"
        @click="expanded = !expanded"
      >
        {{ t(expanded ? 'player.wikipediaShowLess' : 'player.wikipediaShowMore') }}
      </v-btn>
      <v-btn
        v-if="summary.attribution.sourceUrl"
        :href="summary.attribution.sourceUrl"
        append-icon="mdi-open-in-new"
        size="small"
        variant="text"
        target="_blank"
        rel="noopener noreferrer"
      >
        {{ t('player.readOnWikipedia', { language: summary.language.toUpperCase() }) }}
      </v-btn>
      <a
        :href="summary.licenseUrl"
        class="text-caption text-medium-emphasis"
        target="_blank"
        rel="noopener noreferrer"
      >CC BY-SA 4.0</a>
    </div>
  </div>
</template>

<style scoped>
.wikipedia-extract {
  white-space: pre-line;
  overflow-wrap: anywhere;
}
</style>
