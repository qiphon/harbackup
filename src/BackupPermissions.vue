<script setup lang="ts">
import FeaturePanel from "./FeaturePanel.vue";
import { invoke } from "./diagnostics";
import { computed, onMounted, onUnmounted, ref } from "vue";
import { ArrowUpRight, Folder, Image, ShieldCheck, Settings, BatteryCharging, Bell, MousePointer2, Wallpaper } from "@lucide/vue";

const props = defineProps<{
  pickerAccess?: boolean;
  selection?: { mode?: string; mediaCount?: number; treeName?: string; warning?: string };
}>();
const emit = defineEmits<{ manage: [source: "media" | "folder"]; connect: [] }>();

const albumNames: Record<string, string> = { images: "所有图片", videos: "所有视频", both: "所有图片和视频" };
const albumLabel = computed(() => {
  const mode = props.selection?.mode;
  const count = props.selection?.mediaCount;
  const selected = count ? "已选 " + count + " 项" : "";
  const live = mode && Object.prototype.hasOwnProperty.call(albumNames, mode) ? albumNames[mode] : "";
  return [selected, live].filter(Boolean).join(" · ") || "未选择";
});

type MediaStatus = "prompt" | "denied" | "limited" | "granted" | "restricted";
type BackgroundStatus = "available" | "disabled" | "restricted" | "system_managed";
const specialAccess = [
  { key: "notifications", title: "传输通知", icon: Bell, action: "request_notifications",
    detail: "锁屏时查看进度、速度或停止正在进行的传输。" },
  { key: "battery", title: "后台运行", icon: BatteryCharging, action: "request_background",
    detail: "允许忽略电池优化，减少后台任务中断。" },
  { key: "overlay", title: "显示指针", icon: MousePointer2, action: "request_overlay",
    detail: "允许在其他应用上层显示指针。若出现应用列表，请选择 AutoBackup。" },
  { key: "allFiles", title: "电脑端壁纸", icon: Wallpaper, action: "request_all_files",
    detail: "可选。将允许访问共享存储中的所有文件，范围不限于壁纸。授权不会自动发送文件。" },
] as const;
type Access = typeof specialAccess[number];
type Snapshot = { transferHistory?: string; media: MediaStatus; background: BackgroundStatus } & Partial<Record<Access["key"], boolean>>;

const state = ref<Snapshot | null>(null);
const working = ref(false);
const error = ref("");
let revision = 0;

const mediaLabels: Record<MediaStatus, string> = {
  prompt: "尚未授权",
  denied: "尚未授权",
  limited: "仅部分照片或视频可访问",
  granted: "已允许访问",
  restricted: "受系统限制",
};
const backgroundLabels: Record<BackgroundStatus, string> = {
  available: "系统后台刷新可用",
  disabled: "后台刷新已关闭",
  restricted: "后台运行受限",
  system_managed: "由系统调度",
};
const mediaAction = computed(() => {
  if (state.value?.media === "granted" || state.value?.media === "limited") return "管理访问";
  return "允许访问";
});

async function refresh() {
  if (working.value) return;
  const request = ++revision;
  try {
    const snapshot = await invoke<Snapshot | null>("backup_permissions", { action: "status" });
    if (request === revision) state.value = snapshot;
  } catch {
    if (request === revision && state.value) error.value = "暂时无法读取权限状态。";
  }
}

async function act(action: "request_media" | "open_settings" | Access["action"]) {
  if (working.value) return;
  ++revision;
  working.value = true;
  error.value = "";
  try {
    state.value = await invoke<Snapshot>("backup_permissions", { action });
  } catch (reason) {
    error.value = typeof reason === "string" ? reason : "无法打开系统权限，请稍后重试。";
  } finally {
    working.value = false;
    if (!document.hidden) void refresh();
  }
}

function onVisibility() {
  if (!document.hidden) void refresh();
}

onMounted(() => {
  if (props.pickerAccess) return;
  void refresh();
  window.addEventListener("focus", onVisibility);
  document.addEventListener("visibilitychange", onVisibility);
});
onUnmounted(() => {
  ++revision;
  window.removeEventListener("focus", onVisibility);
  document.removeEventListener("visibilitychange", onVisibility);
});
</script>

<template>
  <FeaturePanel v-if="pickerAccess" class="permissions" name="permissions" :icon="ShieldCheck" label="备份权限"
    :pinned="!!selection?.warning" hint="查看已选相册项目和文件夹" collapsed>
    <p>手动上传只读取本次选择。相册整库备份需要系统授权，自动备份只检查下列范围。</p>
    <template v-if="selection">
      <div class="permission-row">
        <Image :size="18" aria-hidden="true" />
        <div>
          <strong>照片与视频</strong>
          <p>{{ albumLabel }}</p>
        </div>
        <button type="button" @click="emit('manage', 'media')">管理相册</button>
      </div>
      <div class="permission-row">
        <Folder :size="18" aria-hidden="true" />
        <div>
          <strong>文件夹</strong>
          <p>{{ selection.treeName || "未选择" }}</p>
        </div>
        <button type="button" @click="emit('manage', 'folder')">管理文件夹</button>
      </div>
      <p v-if="selection.warning" role="alert">{{ selection.warning }}</p>
    </template>
    <button v-else type="button" class="secondary" @click="emit('connect')">连接网盘后选择备份范围</button>
    <p class="permission-hint">后台检查约每小时一次，实际时间由系统调度。关闭整库备份后仍可使用手选项目和文件夹。</p>
  </FeaturePanel>
  <FeaturePanel v-else-if="state" class="permissions" name="permissions" :icon="ShieldCheck" label="备份权限"
    :pinned="working || !!error" hint="管理媒体访问和后台运行权限">
    <div :aria-busy="working">
      <div class="permission-row">
        <Image :size="18" aria-hidden="true" />
        <div>
          <strong>照片与视频</strong>
          <p>{{ mediaLabels[state.media] }}</p>
        </div>
        <button type="button" :disabled="working || state.media === 'restricted'"
          @click="act(state.media === 'granted' || state.media === 'limited' ? 'open_settings' : 'request_media')">
          {{ mediaAction }}<ArrowUpRight :size="14" aria-hidden="true" />
        </button>
      </div>
      <template v-for="item in specialAccess" :key="item.key">
        <div v-if="state[item.key] !== undefined" class="permission-row">
          <component :is="item.icon" :size="18" aria-hidden="true" />
          <div>
            <strong>{{ item.title }}</strong>
            <p :class="{ granted: state[item.key] }">{{ state[item.key] ? "已授权" : "未授权" }}</p>
            <p>{{ item.detail }}</p>
          </div>
          <button type="button" :disabled="working" @click="act(item.action)"
            :aria-label="(state[item.key] ? '管理' : '申请') + item.title + '权限'">
            {{ state[item.key] ? "管理" : "申请" }}<ArrowUpRight :size="14" aria-hidden="true" />
          </button>
        </div>
      </template>
      <div v-if="state.battery === undefined || state.background === 'restricted'" class="permission-row">
        <Settings :size="18" aria-hidden="true" />
        <div>
          <strong>{{ state.battery === undefined ? "后台运行" : "系统后台限制" }}</strong>
          <p>{{ backgroundLabels[state.background] }}</p>
        </div>
        <button type="button" :disabled="working" @click="act('open_settings')">
          打开设置<ArrowUpRight :size="14" aria-hidden="true" />
        </button>
      </div>
      <p v-if="state.transferHistory" class="permission-hint">后台运行记录 · {{ state.transferHistory }}</p>
      <p class="permission-hint">可稍后设置，百度账号授权可以先完成。</p>
      <p v-if="error" class="permission-error" role="alert">{{ error }}</p>
    </div>
  </FeaturePanel>
</template>

<style scoped>
.permission-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.permission-row { padding-block: 14px; border-bottom: 1px solid var(--border); }
.permission-row:first-child { padding-top: 0; }
.permission-row div { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.permission-row button { flex-shrink: 0; }
.permission-row .granted { color: var(--primary); }
.permission-row svg { color: var(--primary); }
.permission-hint { margin-top: 12px; }
@media (max-width: 380px) { .permission-row > svg { display: none; } }
</style>
