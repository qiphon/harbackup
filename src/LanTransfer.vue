<script setup lang="ts">
const harmony = String(import.meta.env.HARMONY) === "true";
import { QrcodeSvg } from "qrcode.vue";
import WebConversation from "./WebConversation.vue";
import LanPhoto from "./LanPhoto.vue";
import { History, Clipboard, Download, Radio, Send } from "@lucide/vue";
import FeaturePanel from "./FeaturePanel.vue";
import { invoke } from "./diagnostics";
import { lanFileSize } from "./lanFileSize";
import { copyLanText } from "./lanClipboard";
import LanSharing from "./LanSharing.vue";
import LanNavigation from "./LanNavigation.vue";
import { onMounted, onUnmounted, ref, watch } from "vue";

const props = withDefaults(defineProps<{ settingsOpen?: boolean; syncStatus?: string; visible?: boolean; resumeNotice?: string; waiting?: boolean }>(), {visible:true});
const emit = defineEmits<{ configurationChanged: []; sharing:[enabled:boolean]; cancelResume:[]; inputState:[status:string] }>();

type TransferRecord = { id: string; name: string; bytes: number; received_at: number };
const invitation = ref<string | null>(null);
const receiverLink = ref("");
const records = ref<TransferRecord[]>([]);
const busy = ref(false);
const message = ref("");
const error = ref("");
const inviteInput = ref<HTMLInputElement | null>(null);
let timer: ReturnType<typeof setInterval> | undefined;

async function refresh() {
  const [link, history] = await Promise.all([
    invoke<string | null>("lan_status"), invoke<TransferRecord[]>("lan_history"),
  ]);
  invitation.value = link;
  records.value = history;
}

async function action(callback: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  message.value = "";
  error.value = "";
  try {
    await callback();
  } catch (reason) {
    error.value = typeof reason === "string" ? reason : "操作失败，请重试。";
  } finally {
    busy.value = false;
  }
}

const saving = ref("");
function downloadRecord(record: TransferRecord) {
  void action(async () => {
    saving.value = record.id;
    try {
      const location = await invoke<string>("lan_download", { id: record.id });
      message.value = "已保存到 " + location;
    } finally {
      saving.value = "";
    }
  });
}

async function copy() {
  if (!invitation.value) return;
  try {
    await copyLanText(invitation.value);
    message.value = "已复制接收链接。";
  } catch {
    inviteInput.value?.focus();
    inviteInput.value?.select();
    message.value = "链接已选中，可用系统菜单复制。";
  }
}

async function scanRoom() {
  const code = await invoke<string | true>("lan_scan_pair");
  if (typeof code === "string" && code.startsWith("autobackup://pair/"))
    throw "这是设备配对码。请先开启共享，再到「设备配对」中扫码连接。";
}

watch(() => props.visible, visible => {
  if (visible) void action(refresh);
}, { immediate:true });
onMounted(() => {
  timer = setInterval(() => {
    if (props.visible && !busy.value && !document.hidden) void refresh().catch(() => {});
  }, 2500);
});
onUnmounted(() => clearInterval(timer));
</script>

<template>
  <LanNavigation>
    <header>
      <h1>局域网互传</h1>
      <p>让设备连接同一 Wi-Fi 或有线网络，再直接发送文件。</p>
    </header>

    <LanSharing :settings-open="settingsOpen" :sync-status="syncStatus" :visible="visible" :resume-notice="resumeNotice" :waiting="waiting"
      @input-state="emit('inputState', $event)"
      @sharing="emit('sharing', $event)" @cancel-resume="emit('cancelResume')"
      @configuration-changed="emit('configurationChanged')" />

    <div class="transfer-grid" :class="{ sharing: invitation }">
      <FeaturePanel class="web-share" data-lan-section="接收文件" name="lan-receive" label="接收文件 · 网页分享" :icon="Radio" :pinned="!!invitation">
        <p v-if="!invitation">生成 15 分钟有效的链接和二维码，用浏览器和你聊天、互发剪贴板文字和文件。</p>
        <template v-else>
          <p>链接 15 分钟后失效。请保持应用打开，持有链接的人均可查看本次分享。仅在可信网络使用。</p>
          <QrcodeSvg :value="invitation" :size="148" :margin="4" role="img" aria-label="网页分享二维码" />
          <label for="invite">接收链接</label>
          <div class="link-row">
            <input id="invite" ref="inviteInput" :value="invitation" readonly @focus="inviteInput?.select()" />
            <button type="button" @click="copy"><Clipboard :size="17" aria-hidden="true" />复制</button>
          </div>
        </template>
        <button v-if="invitation" type="button" :disabled="busy"
          @click="action(async () => { await invoke('lan_stop'); invitation = null; await refresh(); })">停止接收</button>
        <button v-else class="primary-action" type="button" :disabled="busy"
          @click="action(async () => { invitation = await invoke<string>('lan_start'); })">开启接收</button>
        <WebConversation v-if="invitation" :key="invitation" :link="invitation" />
      </FeaturePanel>

      <FeaturePanel data-lan-section="发送文件" name="lan-send" :label="harmony ? '浏览器互传' : '发送文件'" :icon="Send">
        <p>{{ harmony ? "粘贴另一台设备的浏览器互传链接，可收发文字与文件。也可以使用临时接收链接发送文件。" : "粘贴接收设备的链接，在浏览器选择要发送的文件。" }}</p>
        <button v-if="harmony" class="primary-action" type="button" :disabled="busy"
          @click="action(scanRoom)">扫描浏览器互传二维码</button>
        <form @submit.prevent="action(async () => { await invoke('lan_send', { link: receiverLink }); })">
          <label for="receiver-link">接收设备的链接</label>
          <input id="receiver-link" v-model="receiverLink" type="url" required placeholder="http://192.168.1.10:…" />
          <button class="primary-action" :disabled="busy">{{ harmony ? "打开互传页" : "打开发送页" }}</button>
        </form>
      </FeaturePanel>
    </div>

    <p v-if="message" role="status">{{ message }}</p>
    <p v-if="error" class="error-text" role="alert">{{ error }}</p>
    <FeaturePanel data-lan-section="传输记录" name="lan-history" class="history" label="传输记录"
      :icon="History" :note="records.length + ' 条'" :pinned="!!saving">
      <p v-if="!records.length">成功接收的文件会显示在这里。</p>
      <ul v-else>
        <li v-for="record in records" :key="record.id">
          <LanPhoto :name="record.name" :bytes="record.bytes" :source="record.id" compact />
          <div>
            <strong>{{ record.name }}</strong>
            <p>已接收 · {{ lanFileSize(record.bytes) }} · {{ new Date(record.received_at * 1000).toLocaleString() }}</p>
          </div>
          <button type="button" :disabled="busy" :aria-label="`下载 ${record.name}`"
            @click="downloadRecord(record)">
            <Download :size="18" aria-hidden="true" /> {{ saving === record.id ? "保存中…" : "下载" }}
          </button>
        </li>
      </ul>
    </FeaturePanel>
  </LanNavigation>
</template>

<style scoped>
.history strong, [role=status] { overflow-wrap: anywhere; }
header p, section p { margin-top: 6px; }
.transfer-grid { display: grid; gap: 16px; grid-template-columns: repeat(2,minmax(0,1fr)); align-items: start; }
form { display: flex; flex-direction: column; gap: 10px; }

.transfer-grid.sharing { grid-template-columns: minmax(0,1fr); }
.link-row, .history li { display: flex; align-items: center; gap: 10px; }
.link-row input, .history li > div { flex: 1; min-width: 0; }
.history li { margin-top: 14px; border-top: 1px solid var(--border); padding-top: 14px; }
@media (max-width: 700px) { .transfer-grid { grid-template-columns: minmax(0,1fr); } }
</style>
