<script setup lang="ts">
import { FolderSync, Folder } from "@lucide/vue";
import FeaturePanel from "./FeaturePanel.vue";
import { invoke } from "./diagnostics";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";

type Plan = {
  root: string; destination: string; enabled: boolean;
  lastCheck: number; lastUpload: number; message: string;
};
type Action = "status" | "pick" | "enable" | "run" | "pause";
const props = defineProps<{ folder: string }>();
const emit = defineEmits<{ working: [busy: boolean] }>();
const plan = ref<Plan>();
const action = ref<Action>();
const pausing = ref(false);
const error = ref("");
const changed = computed(() => !!plan.value?.root && plan.value.destination !== "/apps/" + props.folder.trim());
let timer: ReturnType<typeof setInterval>;
let disposed = false;

function request(operation: Action) {
  return invoke<Plan>("mac_folder_backup", { folder: props.folder, action: operation });
}
async function perform(operation: Action) {
  if (action.value || pausing.value || disposed) return;
  action.value = operation;
  emit("working", true);
  error.value = "";
  try {
    plan.value = await request(operation);
    if (!disposed && !changed.value && plan.value.enabled && (operation === "status" || operation === "enable")) {
      action.value = "run";
      plan.value = await request("run");
    }
  } catch (e) {
    error.value = String(e);
  } finally {
    action.value = undefined;
    emit("working", false);
  }
}
async function pause() {
  if (action.value !== "run") return perform("pause");
  pausing.value = true;
  try {
    await request("pause");
    if (plan.value) plan.value.enabled = false;
  } catch (e) {
    error.value = String(e);
  } finally {
    pausing.value = false;
  }
}
function timestamp(time: number) {
  return time ? new Date(time).toLocaleString("zh-CN", { hour12: false }) : "暂无";
}
watch(() => props.folder, () => {
  if (changed.value && plan.value?.enabled) void pause();
});
onMounted(() => {
  void perform("status");
  timer = setInterval(() => {
    if (plan.value?.enabled && !changed.value) void perform("run");
  }, 3600000);
});
onUnmounted(() => {
  disposed = true;
  clearInterval(timer);
});
</script>

<template>
  <FeaturePanel class="mac-folder" name="mac-folders" label="文件夹自动备份" :icon="FolderSync"
    :note="plan?.enabled ? '已开启' : '未开启'" :pinned="!!action || !!error" hint="选择本机文件夹，按小时检查更新">
    <small>开启后立即检查，应用运行期间每小时检查一次，重新打开后补查。包含子文件夹，跳过隐藏项、符号链接和空文件。</small>
    <div v-if="plan?.root" class="paths">
      <div>本机 · {{ plan.root }}</div>
      <div>网盘 · {{ plan.destination }}</div>
      <small>文件集中保存在网盘应用目录，修改后保留新版本。删除本机文件不会删除网盘副本。</small>
    </div>
    <button type="button" :disabled="!!action || pausing" :class="{primary: !plan?.root}" @click="perform('pick')">
      <Folder :size="17" aria-hidden="true" />{{ plan?.root ? "更换文件夹" : "选择文件夹" }}
    </button>
    <small v-if="changed">网盘目录已更改，请重新选择本机文件夹后开启。</small>
    <template v-if="plan?.root">
      <button v-if="!plan.enabled && !changed" type="button" class="primary" :disabled="!!action || pausing"
        @click="perform('enable')">开启自动备份</button>
      <template v-if="plan.enabled">
        <button v-if="!changed" type="button" class="primary" :disabled="!!action || pausing" @click="perform('run')">立即检查</button>
        <button type="button" :disabled="pausing || (!!action && action !== 'run')" @click="pause">暂停自动备份</button>
      </template>
      <small>上次检查 · {{ timestamp(plan.lastCheck) }}<br />上次上传 · {{ timestamp(plan.lastUpload) }}</small>
    </template>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <small v-else role="status">{{ action === "run" ? (plan?.enabled ? "正在检查并上传新文件和修改过的文件…" : "当前文件处理完成后暂停。")
      : action === "pick" ? "请在系统窗口中选择文件夹。" : plan?.enabled ? plan.message || "已开启自动备份" : plan?.root ? "自动备份未开启" : "" }}</small>
  </FeaturePanel>
</template>

<style scoped>
.paths { overflow-wrap: anywhere; background: var(--muted); border-radius: var(--radius); padding: 12px; }
.paths small { display: block; margin-top: 6px; }
</style>
