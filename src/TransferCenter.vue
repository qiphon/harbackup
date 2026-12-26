<script setup lang="ts">
import { ArrowDownUp } from "@lucide/vue";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { invoke } from "./diagnostics";
import FeaturePanel from "./FeaturePanel.vue";
import { sampleTransfers, formatBytes, type Transfer } from "./transferRates";

const props = defineProps<{ visible: boolean }>();
const panel = ref<InstanceType<typeof FeaturePanel>>();
const jobs = ref<Transfer[]>([]);
const issue = ref(false);
const active = computed(() => props.visible && panel.value?.expanded);
const remaining = computed(() => jobs.value.filter(row => row.state === "进行中").length);
let timer: ReturnType<typeof setInterval> | undefined;
let busy = false;
let disposed = false;

async function refresh() {
  if (busy || disposed || document.hidden || !active.value) return;
  busy = true;
  try {
    const next = await invoke<Transfer[]>("transfer_list");
    if (!disposed) jobs.value = sampleTransfers(next, jobs.value, performance.now());
    issue.value = false;
  } catch { issue.value = true; }
  finally { busy = false; }
}
watch(active, open => {
  clearInterval(timer);
  if (open) {
    void refresh();
    timer = setInterval(refresh, 1000);
  } else jobs.value = [];
});
onMounted(() => document.addEventListener("visibilitychange", refresh));
onUnmounted(() => {
  disposed = true;
  clearInterval(timer);
  document.removeEventListener("visibilitychange", refresh);
});
</script>
<template>
  <FeaturePanel name="transfers" ref="panel" label="传输中心" :icon="ArrowDownUp" collapsed
    hint="百度网盘上传、下载和网页、BT 任务" :note="remaining ? remaining + ' 项进行中' : ''">
    <p v-if="issue" role="alert">暂时无法读取任务，正在重试。</p>
    <p v-else-if="!jobs.length">暂无传输任务</p>
    <ul v-else>
      <li v-for="job in jobs" :key="job.id">
        <strong>{{ job.name }}</strong>
        <small>{{ job.kind }} · {{ job.state }} · {{ formatBytes(job.done) }}<template v-if="job.total"> / {{ formatBytes(job.total) }}</template></small>
        <progress v-if="job.state === '进行中'" :aria-label="job.name" :max="job.total || 1" :value="job.total ? job.done : undefined" />
        <small v-if="job.rate">{{ formatBytes(job.rate) }}/s<template v-if="job.eta"> · 约剩 {{ job.eta < 60 ? job.eta + ' 秒' : Math.ceil(job.eta / 60) + ' 分钟' }}</template></small>
      </li>
    </ul>
  </FeaturePanel>
</template>
<style scoped>
ul { list-style: none; padding: 0; margin: 0; max-height: 50vh; overflow: auto; }
li { display: grid; gap: 6px; padding: 12px 0; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
li + li { border-top: 1px solid var(--border); }
progress { width: 100%; accent-color: var(--primary); }
</style>
