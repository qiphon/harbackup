<script setup lang="ts">
import { androidPicker, androidSender, pickDocuments, previews, photo, type Choice, type DocumentFile } from "./androidLan";
import LanPhoto from "./LanPhoto.vue";
import InlineDetails from "./InlineDetails.vue";
import { computed, onBeforeUnmount, ref } from "vue";
import { lanFileSize } from "./lanFileSize";
import { invoke } from "./diagnostics";
import { readChunk } from "./operationLog";
import { Check, File, FileUp, ImagePlus, RotateCcw, Send, X } from "@lucide/vue";

const props = defineProps<{ link: string; name: string }>();
const emit = defineEmits<{ sent:[id:string, file:File] }>();
const picker = ref<HTMLInputElement>();
const photos = ref<HTMLInputElement>();
const queue = ref<Choice[]>([]);
const completed = ref<string[]>([]);
const busy = ref(false);
const cancelling = ref(false);
const committing = ref(false);
const notice = ref("");
const error = ref("");
const bytes = ref(0);
const total = computed(() => queue.value.reduce((sum, f) => sum + f.size, 0));
const chunkSize = 256 * 1024;

async function choose(images = false) {
  if (!androidPicker) { (images ? photos : picker).value?.click(); return; }
  if (busy.value) return;
  error.value = notice.value = "";
  try {
    const files = await pickDocuments(images);
    queue.value.push(...files);
    void previews(queue.value);
  } catch (e) { error.value = String(e); }
}

function add(files?: FileList | null) {
  if (busy.value || !files?.length) return;
  error.value = notice.value = "";
  for (const file of Array.from(files)) {
    if (file.size > 10 * 1024 ** 3) error.value = "已略过超过 10 GiB 的文件。";
    else queue.value.push(file);
  }
}
const nativeSender = androidSender();
function select(event: Event) {
  const field = event.target as HTMLInputElement;
  add(field.files);
  field.value = "";
}
function remove(i: number) {
  queue.value.splice(i, 1);
  error.value = notice.value = "";
}
function cancel() {
  nativeSender.cancel();
  if (busy.value) cancelling.value = true;
}
onBeforeUnmount(cancel);

async function send() {
  if (busy.value || !queue.value.length) return;
  const link = props.link;
  busy.value = true;
  cancelling.value = false;
  error.value = notice.value = "";
  try {
    while (queue.value.length && !cancelling.value) {
      const file = queue.value[0];
      bytes.value = 0;
      if ("id" in file) {
        const items: DocumentFile[] = [];
        for (const entry of queue.value) {
          if (!("id" in entry)) break;
          items.push(entry);
        }
        await nativeSender.send("peer", link, items, ({ bytes: n, index, sent }) => {
          bytes.value = n;
          if (!sent) return;
          const item = items[index];
          if (item.preview) emit("sent", sent, item.preview);
          completed.value = [item.name, ...completed.value].slice(0, 10);
          queue.value = queue.value.filter(row => row !== item);
          bytes.value = 0;
        });
        continue;
      }
      const id = await invoke<string>("peer_file_start", { link, name: file.name, size: file.size });
      let delivered = false;
      try {
        while (bytes.value < file.size && !cancelling.value) {
          const offset = bytes.value;
          const data = await readChunk(file, offset, chunkSize, "peer");
          if (cancelling.value) break;
          await invoke("peer_file_chunk", data, {
            headers: { "x-file-id": id, "x-file-offset": String(offset) }
          });
          bytes.value += data.byteLength;
        }
        if (cancelling.value) break;
        committing.value = true;
        await invoke("peer_file_finish", { id, cancel: false });
        delivered = true;
        emit("sent", id, file);
        completed.value = [file.name, ...completed.value].slice(0, 10);
        queue.value.shift();
      } finally {
        committing.value = false;
        if (!delivered) await invoke("peer_file_finish", { id, cancel: true }).catch(() => {});
      }
    }
  } catch (e) {
    if (!cancelling.value) error.value = typeof e === "string" ? e : "读取文件失败，请重新选择。";
  } finally {
    if (cancelling.value && queue.value.length) notice.value = "已取消，未发送的文件保留在队列中。";
    busy.value = false;
    bytes.value = 0;
  }
}
defineExpose({ add, choose, busy });
</script>

<template>
  <section class="files" aria-label="发送文件到设备">
    <input ref="picker" hidden type="file" multiple @change="select" />
    <input ref="photos" hidden type="file" accept="image/*" multiple @change="select" />
    <header>
      <div class="target"><h3>发送文件</h3><small>发送给 {{ name }}</small></div>
      <button type="button" :disabled="busy" @click="choose(true)"><ImagePlus :size="16"/>图片</button>
      <button type="button" :disabled="busy" @click="choose()"><FileUp :size="16"/>选择文件</button>
    </header>
    <button v-if="!queue.length" type="button" class="drop" @click="choose()">
      <FileUp :size="23" />拖放或选择文件
      <small>支持多选，也可以在消息框粘贴附件</small>
    </button>
    <template v-else>
      <ul aria-label="待发送文件">
        <li v-for="(file, i) in queue" :key="i">
          <LanPhoto :name="file.name" :bytes="file.size" :source="photo(file)" compact><File :size="17"/></LanPhoto>
          <span class="file-name" :title="file.name">{{ file.name }}</span>
          <small>{{ lanFileSize(file.size) }}</small>
          <button v-if="!busy" type="button" :aria-label="'移除 ' + file.name" @click="remove(i)"><X :size="16"/></button>
        </li>
      </ul>
      <progress v-if="busy" :value="bytes" :max="queue[0].size || 1" aria-label="当前文件发送进度"></progress>
      <footer>
        <small role="status">{{ busy ? (committing ? '等待对方确认' : lanFileSize(bytes) + ' / ' + lanFileSize(queue[0].size)) : queue.length + ' 个文件 · ' + lanFileSize(total) }}</small>
        <button v-if="busy" type="button" :disabled="cancelling || (committing && queue.length === 1)" @click="cancel">
          {{ cancelling ? "取消中…" : committing ? "取消后续" : "取消发送" }}
        </button>
        <button v-else class="primary" type="button" @click="send">
          <RotateCcw v-if="error" :size="16"/><Send v-else :size="16"/>{{ error ? '重试发送' : '发送文件' }}
        </button>
      </footer>
    </template>
    <p v-if="notice" role="status">{{ notice }}</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <InlineDetails v-if="completed.length">
      <template #title><Check :size="15"/>已送达 · {{ completed[0] }}</template>
      <small>本次连接最近发送的文件，可在对方「传输记录」中下载。</small>
      <p v-for="(name,i) in completed" :key="i">{{ name }}</p>
    </InlineDetails>
  </section>
</template>

<style scoped>
.files { display:grid; grid-template-columns:minmax(0,1fr); gap:10px; padding:14px; background:var(--muted); border-radius:14px; }
header, footer, li { display:flex; align-items:center; gap:8px; }
header, footer { flex-wrap:wrap; }
.target, footer small { flex:1 1 115px; }
button { padding:7px 10px; }
.drop { flex-direction:column; border:1px dashed var(--input); padding:18px 8px; background:var(--card); color:var(--primary); box-shadow:none; }
.drop small { font-weight:400; }
ul { max-height:210px; overflow:auto; }
li { padding-block:4px; min-height:36px; }
li span { flex:1; }
li small { flex:none; }
li > button { min-width:38px; min-height:38px; }
section :deep(.inline-title) { color:var(--primary); }

@container (max-width: 340px) { .target { flex-basis:100%; } header button { flex:1; } }
</style>
