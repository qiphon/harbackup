<script setup lang="ts">
import { computed, ref } from "vue";
import { formatJson, type decodeText } from "./driveText";
import { WrapText, Braces } from "@lucide/vue";

const props = defineProps<{name: string; content: ReturnType<typeof decodeText>}>();
const wrap = ref(true);
const formatted = ref(false);
const pretty = computed(() => /\.json$/i.test(props.name.trimEnd()) && !props.content.truncated
  ? formatJson(props.content.text) : undefined);
</script>

<template>
  <div class="text-controls">
    <small>{{ content.encoding }}{{ content.truncated ? " · 仅显示前 1 MiB" : "" }}</small>
    <button v-if="pretty !== undefined" type="button" :aria-pressed="formatted" @click="formatted = !formatted">
      <Braces :size="16" aria-hidden="true" />{{ formatted ? "查看原文" : "格式化 JSON" }}
    </button>
    <button type="button" :aria-pressed="wrap" @click="wrap = !wrap">
      <WrapText :size="16" aria-hidden="true" />自动换行
    </button>
  </div>
  <pre v-if="content.text" :class="{wrap}" tabindex="0" aria-label="文本内容">{{ formatted ? pretty : content.text }}</pre>
  <p v-else role="status">空文件</p>
</template>

<style scoped>
.text-controls { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
small { margin-right:auto; }
pre { flex:1; min-height:120px; overflow:auto; margin:0; padding:14px; border:1px solid var(--border);
  background:var(--card); border-radius:var(--radius); font:14px/1.65 ui-monospace,monospace;
  tab-size:4; user-select:text; -webkit-user-select:text; }
pre.wrap { white-space:pre-wrap; overflow-wrap:anywhere; }
</style>
