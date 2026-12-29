<script setup lang="ts">
import { Clipboard, Copy, Download, Paperclip, Send } from "@lucide/vue";
import { nextTick, onMounted, onUnmounted, ref } from "vue";
import { androidPicker, androidSender, pickDocuments } from "./androidLan";
import { copyLanText } from "./lanClipboard";
import { invoke } from "./diagnostics";

type Message = {
  seq: number; id: string; from: "web" | "app"; kind: "chat" | "clipboard" | "file";
  text: string; bytes: number;
};
const props = defineProps<{ link: string }>();
const messages = ref<Message[]>([]);
const draft = ref("");
const log = ref<HTMLElement>();
const picker = ref<HTMLInputElement>();
const sending = ref(false);
const connected = ref(false);
const offline = ref(false);
const progress = ref("");
const notice = ref("");
const error = ref("");
let timer: ReturnType<typeof setInterval>;
let disposed = false;
let polling = false;

async function refresh() {
  if (polling || disposed) return;
  polling = true;
  try {
    const after = messages.value[messages.value.length - 1]?.seq ?? 0;
    const result = await invoke<{ connected: boolean; messages: Message[] }>("lan_web_messages", { link: props.link, after });
    if (disposed) return;
    offline.value = false;
    connected.value = result.connected;
    const updates = result.messages;
    if (!updates.length) return;
    const pane = log.value!;
    const follow = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 48;
    messages.value = [...messages.value, ...updates].slice(-100);
    await nextTick();
    if (follow || updates[updates.length - 1].from === "app") pane.scrollTop = pane.scrollHeight;
  } catch {
    offline.value = true;
  } finally {
    polling = false;
  }
}

async function send(kind: "chat" | "clipboard") {
  const text = draft.value;
  if (sending.value || !text.trim()) return;
  sending.value = true;
  error.value = notice.value = "";
  try {
    await invoke("lan_web_send", { link: props.link, kind, text });
    if (draft.value === text) draft.value = "";
    await refresh();
  } catch (reason) {
    error.value = typeof reason === "string" ? reason : "发送失败，请重试。";
  } finally {
    sending.value = false;
  }
}

async function copy(text: string, event: MouseEvent) {
  const content = (event.currentTarget as HTMLElement).parentElement!.querySelector(".content")!;
  try {
    await copyLanText(text);
    notice.value = "已复制到剪贴板。";
  } catch {
    window.getSelection()?.selectAllChildren(content);
    notice.value = document.execCommand?.("copy") ? "已复制到剪贴板。" : "文字已选中，请用系统菜单复制。";
  }
}

async function choose() {
  if (!androidPicker) { picker.value?.click(); return; }
  const link = props.link;
  error.value = notice.value = "";
  try {
    const items = await pickDocuments();
    if (!items.length || disposed || link !== props.link) return;
    progress.value = "正在分享…";
    await androidSender().send("web", link, items, ({ index, bytes }) => {
      const item = items[index];
      progress.value = item.name + " · " + Math.round(100 * bytes / (item.size || 1)) + "%";
    });
    await refresh();
  } catch (e) { error.value = String(e); }
  finally { progress.value = ""; }
}

function encode(chunk: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject("无法读取所选文件。");
    reader.readAsDataURL(chunk);
  });
}

async function upload(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = "";
  error.value = notice.value = "";
  const link = props.link;
  const chunkSize = (String(import.meta.env.HARMONY) === "true" ? 256 : 512) * 1024;
  try {
    for (const file of files) {
      if (disposed) return;
      progress.value = file.name + " · 0%";
      const id = await invoke<string>("lan_web_begin", { link, name: file.name, bytes: file.size });
      // Empty files also need a final chunk to publish them.
      let offset = 0;
      do {
        const chunk = file.slice(offset, offset + chunkSize);
        const data = await encode(chunk);
        if (disposed) return;
        await invoke("lan_web_append", { link, id, offset, data });
        offset += chunk.size;
        progress.value = file.name + " · " + Math.round(100 * offset / (file.size || 1)) + "%";
      } while (offset < file.size);
      await refresh();
    }
  } catch (reason) {
    error.value = typeof reason === "string" ? reason : "文件分享失败，请重试。";
  } finally {
    progress.value = "";
  }
}

async function download(id: string) {
  try {
    await invoke("lan_download", { id });
  } catch {
    error.value = "无法打开下载页面，请从传输记录重试。";
  }
}

onMounted(() => {
  void refresh();
  timer = setInterval(() => { if (!document.hidden) void refresh(); }, 1000);
});
onUnmounted(() => { disposed = true; clearInterval(timer); });
</script>

<template>
  <div class="conversation">
    <small role="status" :class="{ connected: connected && !offline }">{{ offline ? "无法更新对话" : connected ? "网页已连接" : "等待网页连接" }}</small>
    <div ref="log" class="log" role="log" aria-label="本次网页分享">
      <p v-if="!messages.length">还没有消息。发送的内容会出现在这里和对方的网页上。</p>
      <div v-for="item in messages" :key="item.seq" class="bubble" :class="{ mine: item.from === 'app' }">
        <small>{{ item.from === 'app' ? '本机' : '网页端' }}{{ item.kind === 'file' ? ' · 文件' : item.kind === 'clipboard' ? ' · 剪贴板' : '' }}</small>
        <div class="content">{{ item.text }}</div>
        <button v-if="item.kind !== 'file'" @click="copy(item.text, $event)">
          <Copy :size="15" aria-hidden="true" />复制文字
        </button>
        <button v-else-if="item.from === 'web'" @click="download(item.id)">
          <Download :size="15" aria-hidden="true" />下载文件
        </button>
      </div>
    </div>
    <textarea v-model="draft" rows="2" aria-label="网页消息" placeholder="输入消息或粘贴剪贴板文字"
      @keydown.enter.exact="if (!$event.isComposing) { $event.preventDefault(); send('chat'); }"></textarea>
    <div class="tools">
      <input ref="picker" hidden multiple type="file" @change="upload" />
      <button :disabled="!!progress" @click="choose()"><Paperclip :size="17" aria-hidden="true" />分享文件</button>
      <button :disabled="sending || !draft.trim()" @click="send('clipboard')"><Clipboard :size="17" aria-hidden="true" />发送剪贴板</button>
      <button class="primary" :disabled="sending || !draft.trim()" @click="send('chat')"><Send :size="17" aria-hidden="true" />发送消息</button>
    </div>
    <p v-if="progress || notice" role="status">{{ progress || notice }}</p>
    <p v-if="error" class="error-text" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.connected { color: var(--primary); }
.conversation, .log, .bubble { display: flex; flex-direction: column; gap: 10px; }
.log { padding: 14px; max-height: 38vh; overflow: auto; border-radius: var(--radius); background: var(--muted); }
.log > p { text-align: center; }
.bubble { align-self: flex-start; align-items: flex-start; gap: 5px; max-width: 90%; padding: 10px 14px; background: var(--card); border-radius: var(--radius); }
.mine { align-self: flex-end; background: var(--accent); }
.content { white-space: pre-wrap; max-width: 100%; user-select: text; }
.bubble button { min-height: 34px; padding: 5px 9px; }
textarea { min-height: 72px; }
.tools { display: flex; flex-wrap: wrap; gap: 8px; }
.primary { margin-left: auto; }
@media (max-width: 520px) { .tools button { flex: 1 0 auto; } }
</style>
