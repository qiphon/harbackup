<script setup lang="ts">
import { androidPicker, androidSender, pickDocuments, previews, photo, type Choice } from "./androidLan";
import LanPhoto from "./LanPhoto.vue";
import { onUnmounted, ref } from "vue";
import { FileUp, Send } from "@lucide/vue";
import { invoke } from "./diagnostics";
import { readChunk } from "./operationLog";

const props = defineProps<{ code: string; disabled: boolean }>();
const emit = defineEmits<{ published: [id:string, file:File] }>();
const picker = ref<HTMLInputElement>();
const files = ref<Choice[]>([]);
const sending = ref(false);
const status = ref("");
const error = ref("");
let cancelled = false;
const chunkSize = 256 * 1024;

const nativeSender = androidSender();
async function choose() {
  if (!androidPicker) { picker.value?.click(); return; }
  error.value = status.value = "";
  try {
    const picked = await pickDocuments();
    if (picked.length) {
      files.value = picked;
      void previews(files.value);
    }
  } catch (e) { error.value = String(e); }
}
function select(event: Event) {
  const input = event.target as HTMLInputElement;
  files.value = Array.from(input.files ?? []);
  input.value = "";
  status.value = error.value = "";
}
function cancel() {
  nativeSender.cancel();
  cancelled = true;
  files.value = [];
  error.value = "";
  status.value = sending.value ? "正在取消…" : "";
}
onUnmounted(cancel);

async function send() {
  if (props.disabled || sending.value || !files.value.length) return;
  sending.value = true;
  cancelled = false;
  error.value = "";
  const total = files.value.length;
  let sent = 0;
  try {
    while (files.value.length && !cancelled) {
      const file = files.value[0];
      status.value = "准备中 " + (sent + 1) + "/" + total;
      if ("id" in file) {
        const items = files.value.filter(item => "id" in item);
        await nativeSender.send("room", props.code, items, ({ bytes, index, sent: id }) => {
          const item = items[index];
          status.value = "准备中 " + (index + 1) + "/" + total + " · " + Math.round(100 * bytes / (item.size || 1)) + "%";
          if (!id) return;
          sent++;
          if (item.preview) emit("published", id, item.preview);
          files.value = files.value.filter(row => row !== item);
        });
        continue;
      }
      const id = await invoke<string>("browser_file_start", {code:props.code, name:file.name, size:file.size});
      try {
        for (let offset = 0; offset < file.size && !cancelled; offset += chunkSize) {
          const data = await readChunk(file, offset, chunkSize, "web");
          if (cancelled) break;
          await invoke("browser_file_chunk", data, {
            headers: {"x-file-id":id, "x-file-offset":String(offset)}
          });
          const percent = Math.floor((offset + data.byteLength) * 100 / file.size);
          status.value = "准备中 " + (sent + 1) + "/" + total + " · " + percent + "%";
        }
        if (cancelled) {
          await invoke("browser_file_finish", {id,cancel:true});
          break;
        }
        await invoke("browser_file_finish", {id,cancel:false});
      } catch (e) {
        await invoke("browser_file_finish", {id,cancel:true}).catch(() => {});
        throw e;
      }
      sent++;
      files.value.shift();
      emit("published", id, file);
    }
  } catch (e) {
    if (!cancelled) error.value = typeof e === "string" ? e : "读取文件失败，请重新选择。";
  } finally {
    sending.value = false;
    status.value = (cancelled ? "已取消。 " : "") + (sent ? "已共享 " + sent + " 个文件，可在网页「接收文件」中下载。" : "");
  }
}
</script>

<template>
  <section aria-label="发送文件到网页">
    <input ref="picker" hidden type="file" multiple @change="select" />
    <div class="actions">
      <button type="button" :disabled="disabled || sending" @click="choose()">
        <FileUp :size="16" />{{ files.length ? "重新选择" : "选择文件发到网页" }}
      </button>
      <template v-if="files.length">
        <button class="primary" type="button" :disabled="disabled || sending" @click="send">
          <Send :size="16" />{{ sending ? "发送中…" : "发送到网页" }}
        </button>
        <button type="button" @click="cancel">取消</button>
      </template>
    </div>
    <div v-if="files.length" class="previews">
      <LanPhoto v-for="(file,i) in files" :key="i" :name="file.name" :bytes="file.size" :source="photo(file)" compact />
    </div>
    <small v-if="files.length">{{ files[0].name }} · 共 {{ files.length }} 个文件，持本次访问码的所有人均可下载。</small>
    <p v-if="status" role="status">{{ status }}</p>
    <p v-if="error" role="alert">{{ error }}</p>
  </section>
</template>

<style scoped>
section { padding: 12px; background: var(--muted); border-radius: var(--radius); }
.previews { display:flex; gap:6px; overflow:auto; padding:3px; }
.previews:empty { display:none; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; }
small, p { display: block; margin-top: 8px; overflow-wrap: anywhere; }
[role=alert] { color: var(--destructive); }
</style>
