<script setup lang="ts">
defineProps<{video: boolean; mode: string}>();
defineEmits<{change: [mode: string]}>();
</script>

<template>
  <label>{{ video ? "视频画质" : "图片画质" }}
    <select :aria-label="video ? '视频画质' : '图片画质'" :value="mode"
      @change="$emit('change', ($event.target as HTMLSelectElement).value)">
      <option value="auto">自动</option>
      <template v-if="video">
        <option value="480">流畅 480p</option>
        <option value="720">高清 720p</option>
      </template>
      <option v-else value="thumbnail">快速缩略图</option>
      <option value="original">{{ video ? "原画" : "原图" }}</option>
    </select>
  </label>
</template>

<style scoped>
label { display:inline-flex; align-items:center; gap:6px; min-width:0; white-space:nowrap; }
</style>
