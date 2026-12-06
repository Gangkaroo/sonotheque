<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'

defineProps<{ id: string, title: string, canMoveUp: boolean, canMoveDown: boolean, playbackOrder?: boolean }>()
const emit = defineEmits<{ move: [direction: -1 | 1] }>()
const { t } = useI18n()
const open = ref(false)

function move(direction: -1 | 1) {
  open.value = false
  emit('move', direction)
}
</script>

<template>
  <v-menu v-model="open">
    <template #activator="{ props: activator }">
      <v-btn
        v-bind="activator"
        :id="id"
        :aria-label="t('playlists.reorderTrack', { title })"
        icon="mdi-drag"
        size="small"
        variant="text"
        class="reorder-handle"
        @click.stop
      />
    </template>
    <v-list density="compact">
      <v-list-item :disabled="!canMoveUp" :title="t(playbackOrder ? 'player.moveEarlier' : 'playlists.moveUp')" @click.stop="move(-1)" />
      <v-list-item :disabled="!canMoveDown" :title="t(playbackOrder ? 'player.moveLater' : 'playlists.moveDown')" @click.stop="move(1)" />
    </v-list>
  </v-menu>
</template>

<style scoped>
.reorder-handle {
  cursor: grab;
  -webkit-user-select: none;
  user-select: none;
}
</style>
