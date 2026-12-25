<script setup lang="ts">
import LanPhoto from "./LanPhoto.vue";
import { useSentPhotos } from "./lanPhoto";
import { television } from "./tvNavigation";
import { ChevronDown, Copy, Download, File, MessageCircle, Paperclip, Send } from "@lucide/vue";
import { copyLanText } from "./lanClipboard";
import { lanFileSize } from "./lanFileSize";
import PeerFiles from "./PeerFiles.vue";
import { computed, nextTick, onMounted, onUnmounted, ref, useId, watch } from "vue";
import { invoke } from "./diagnostics";

const props = withDefaults(defineProps<{ link: string; name: string; active?: boolean; visible?: boolean }>(), { active: true, visible: true });
const emit = defineEmits<{ unread: [value: boolean] }>();
const files = ref<InstanceType<typeof PeerFiles>>();
const dragging = ref(false);
function paste(event: ClipboardEvent) {
  if (!event.clipboardData?.files.length) return;
  event.preventDefault();
  files.value?.add(event.clipboardData.files);
}
function dragOver(event: DragEvent) {
  if (!event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault();
  dragging.value = !files.value?.busy;
}
function leave(event: DragEvent) {
  if (!(event.relatedTarget instanceof Node) || !(event.currentTarget as HTMLElement).contains(event.relatedTarget))
    dragging.value = false;
}
function drop(event: DragEvent) {
  dragging.value = false;
  files.value?.add(event.dataTransfer?.files);
}
function keydown(event: KeyboardEvent) {
  if (sending.value || event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  if (!event.ctrlKey && !event.metaKey && window.matchMedia?.("(pointer: coarse)").matches) return;
  event.preventDefault();
  if (!event.repeat) void send();
}
const clock = new Intl.DateTimeFormat(undefined, {hour:"2-digit",minute:"2-digit"});
type Message = { mine: boolean; text: string; timestamp?: number; file_bytes?: number; file_id?: string; sent_id?: string };
const { photos, remember } = useSentPhotos();
const messages = ref<Message[]>([]);
const saving = ref("");
const actionStatus = ref("");
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
async function saveAttachment(item: Message) {
  if (!item.file_id || item.mine || saving.value) return;
  const id = item.file_id;
  saving.value = id;
  clearTimeout(noticeTimer);
  try {
    actionStatus.value = "已保存到 " + await invoke<string>("lan_download", { id });
  } catch (e) {
    actionStatus.value = typeof e === "string" ? e : "保存失败，请在传输记录中重试。";
  } finally {
    saving.value = "";
  }
}
const historyId = useId();
const historyOpen = ref(true);
const expanded = computed(() => television.value || historyOpen.value);
const reading = computed(() => props.active && props.visible && expanded.value);
const unread = ref(false);
async function copyMessage(text: string) {
  clearTimeout(noticeTimer);
  try {
    await copyLanText(text);
    actionStatus.value = "已复制到本机剪贴板。";
  } catch {
    actionStatus.value = "复制失败，请检查系统剪贴板是否可用。";
  }
  noticeTimer = setTimeout(() => { actionStatus.value = ""; }, 3000);
}
let loaded = false;
function toggleHistory() {
  if (!television.value) historyOpen.value = !historyOpen.value;
}
watch(unread, value => emit("unread", value));
watch(reading, async visible => {
  if (!visible) return;
  unread.value = false;
  await nextTick();
  if (log.value) log.value.scrollTop = log.value.scrollHeight;
});
const draft = ref("");
const length = computed(() => new TextEncoder().encode(draft.value).length);
const tooLong = computed(() => length.value > 4096);
const sending = ref(false);
const error = ref("");
const offline = ref(false);
const log = ref<HTMLElement>();
let timer: ReturnType<typeof setInterval>;
let revision = 0;
async function refresh(force = false) {
  const id = ++revision;
  try {
    const items = await invoke<typeof messages.value>("lan_messages", {link:props.link});
    if (id !== revision) return;
    offline.value = false;
    const el = log.value;
    const follow = force || !el || (!el.contains(document.activeElement) && el.scrollHeight - el.scrollTop - el.clientHeight < 32);
    if ((!props.active || (loaded && !reading.value)) && !unread.value) {
      // The server rolls the history at 100, so the length alone isn't enough.
      const incoming = (list: typeof items) => list.filter(m => !m.mine).map(m => [m.timestamp, m.text].join(":"));
      const before = incoming(messages.value);
      const after = incoming(items);
      unread.value = after.length > before.length ||
        after.some((text, i) => text !== before[before.length - after.length + i]);
    }
    loaded = true;
    messages.value = items;
    if (!expanded.value) return;
    await nextTick();
    if (follow && log.value) log.value.scrollTop = log.value.scrollHeight;
  } catch { if (id === revision) offline.value = true; }
}
async function send() {
  if (!props.active || sending.value || tooLong.value || !draft.value.trim()) return;
  sending.value = true;
  error.value = "";
  try {
    await invoke("lan_send_message", {link:props.link,text:draft.value});
    draft.value = "";
    await refresh(true);
  } catch (e) {
    error.value = typeof e === "string" ? e : "发送失败，请检查设备连接。";
  } finally { sending.value = false; }
}
onMounted(() => {
  void refresh();
  timer = setInterval(() => { if (!document.hidden && !sending.value) void refresh(); }, 1200);
});
onUnmounted(() => { revision++; clearInterval(timer); clearTimeout(noticeTimer); });
</script>
<template>
  <div class="conversation" :class="{ dragging }" @dragover="dragOver"
    @dragleave="leave" @drop.prevent="drop" @paste="paste">
    <section aria-label="局域网消息" :data-lan-section="active ? '聊天记录' : undefined">
      <h3>
        <component :is="television ? 'span' : 'button'" :type="television ? undefined : 'button'" class="toggle"
          :data-expand-chat="television ? undefined : ''" :aria-expanded="television ? undefined : expanded"
          :aria-controls="television ? undefined : historyId"
          @click="toggleHistory">
          <MessageCircle :size="18" aria-hidden="true" />
          <span class="peer" :title="name">{{ name }}</span>
          <span>聊天记录</span>
          <span class="count" :class="{ unread }" aria-live="polite">{{ unread ? "新消息" : messages.length }}</span>
          <ChevronDown v-if="!television" class="arrow" :size="17" aria-hidden="true" />
        </component>
      </h3>
      <div :id="historyId" v-show="expanded" class="history">
        <div ref="log" role="log" aria-label="聊天记录" :tabindex="messages.length ? -1 : 0">
          <p v-if="!messages.length && !offline" class="empty">{{ loaded ? "暂无消息" : "正在加载…" }}</p>
          <div v-for="(item,i) in messages" :key="item.file_id ?? item.sent_id ?? i" class="bubble" :class="{mine:item.mine}">
            <div class="content"><div class="sender">{{ item.mine ? "我" : name }}
              <time v-if="item.timestamp">{{ clock.format(item.timestamp) }}</time>
            </div>
            <div v-if="item.file_bytes != null" class="attachment">
              <LanPhoto :name="item.text" :bytes="item.file_bytes"
                :source="item.mine ? photos.get(item.sent_id ?? '') : item.file_id">
                <File :size="17"/>
              </LanPhoto>
              <span class="file-name" :title="item.text">{{ item.text }}</span>
              <span>{{ lanFileSize(item.file_bytes) }}{{ item.mine ? ' · 已送达' : '' }}</span>
            </div>
            <template v-else>{{ item.text }}</template></div>
            <button v-if="item.file_id && !item.mine" type="button" class="copy" :disabled="!!saving"
              :aria-label="'下载 ' + item.text" @click="saveAttachment(item)">
              <Download :size="16" />{{ saving === item.file_id ? '保存中' : '下载' }}
            </button>
            <button v-else-if="item.file_bytes == null" type="button" class="copy" :aria-label="'复制第 ' + (i+1) + ' 条消息'" @click="copyMessage(item.text)">
              <Copy :size="16" aria-hidden="true" />复制
            </button>
          </div>
        </div>
        <small role="status">{{ actionStatus || "仅保留本次连接最近 100 条消息。双方需使用支持聊天的版本。" }}</small>
      </div>
      <form @submit.prevent="send">
        <button type="button" class="attach" aria-label="添加附件" :disabled="files?.busy" @click="files?.choose()"><Paperclip :size="18"/></button>
        <textarea v-model="draft" aria-label="消息内容" rows="2" placeholder="输入消息" :readonly="sending"
          @keydown="keydown"></textarea>
        <button class="primary" :disabled="sending || tooLong || !draft.trim()">
          <Send :size="16" aria-hidden="true" />{{ sending ? "发送中…" : "发送消息" }}
        </button>
      </form>
      <small class="hint" :class="{ limit: tooLong }"><span>Enter 发送 · Shift + Enter 换行</span>
        <span v-if="draft" :role="tooLong ? 'alert' : undefined">{{ length }} / 4096 字节</span>
      </small>
      <p v-if="error || offline" role="alert">{{ error || "暂时无法接收消息，正在重试。" }}</p>
    </section>
    <PeerFiles ref="files" @sent="remember" :link="link" :name="name" :data-lan-section="active ? '文件与文字' : undefined" />
  </div>
</template>
<style scoped>
.conversation { display:grid; grid-template-columns:minmax(0,1fr); gap:12px; container-type:inline-size; min-width:0; position:relative; }
.dragging::after {
  content:"松开添加附件"; position:absolute; inset:0; border:2px dashed var(--primary); border-radius:14px;
  background:color-mix(in srgb, var(--accent) 92%,transparent); display:grid; place-items:center;
  color:var(--accent-foreground); font-weight:600; pointer-events:none;
}
section {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: calc(var(--radius) + 4px);
  container-type: inline-size;
}
.toggle {
  display:flex; align-items:center; gap:8px;
  width: 100%;
  min-height: 50px;
  background:var(--muted);
  padding: 10px 12px;
  border: none;
  box-shadow: none;
  font-size: 15px;
  font-weight: 600;
  white-space: nowrap;
}
.toggle > svg:first-child { color: var(--primary); }
.peer { overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.count {
  margin-left: auto;
  background: var(--muted);
  color: var(--muted-foreground);
  border-radius: 20px;
  padding: 2px 8px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.unread { background: var(--primary); color: var(--primary-foreground); }
.arrow { color: var(--muted-foreground); }
[aria-expanded=true] .arrow { transform: rotate(180deg); }
.history { border-top: 1px solid var(--border); }
[role=log] {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  max-height: min(42vh, 320px);
  overflow: auto;
  overscroll-behavior: contain;
  padding: 14px 12px;
}
.empty { text-align: center; padding: 12px; }
.bubble {
  display: flex;
  align-items: center;
  gap: 10px;
  justify-self: start;
  max-width: 86%;
  padding: 9px 13px;
  border-radius: 14px 14px 14px 4px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  background: var(--muted);
}
.content { min-width:0; user-select:text; }
.attachment { display:grid; grid-template-columns:auto minmax(0,1fr); column-gap:5px; align-items:center; }
.attachment > span:last-child { grid-column:2; font-size:12px; color:var(--muted-foreground); }
.attachment :deep(.thumbnail) { grid-column:1 / -1; margin-bottom:6px; }
.attachment :deep(.thumbnail ~ span) { grid-column:1 / -1; }
.copy { flex:none; min-height:36px; padding:4px; border:none; background:transparent; box-shadow:none; font-size:12px; }
.mine {
  justify-self: end;
  border-radius: 14px 14px 4px 14px;
  background: var(--accent);
  color: var(--accent-foreground);
}
.sender { font-size:12px; font-weight:600; margin-bottom:3px; white-space:normal; }
time { margin-left:6px; font-size:11px; font-weight:400; }
.hint { display:flex; justify-content:space-between; gap:6px; flex-wrap:wrap; }
.hint.limit { color:var(--destructive); }
.attach { padding:6px; box-shadow:none; border:none; background:transparent; }
@media (pointer:coarse) { .hint > span:first-child { display:none; } }
small { display: block; padding: 0 12px 10px; font-size: 12px; }
form {
  display: flex;
  align-items: end;
  gap: 8px;
  border-top: 1px solid var(--border);
  padding: 10px 12px;
}
textarea { flex: 1; min-height: 44px; line-height: 1.4; }
.primary { flex: none; }
[role=alert] { color: var(--destructive); padding: 0 12px 10px; }
@container (max-width: 340px) {
  form { display:grid; grid-template-columns:1fr auto; }
  textarea { grid-column:1 / -1; grid-row:1; }
  .attach { justify-self:start; }
  .toggle { gap: 5px; padding-inline: 8px; }
  .toggle > svg:first-child { display: none; }
}
</style>
