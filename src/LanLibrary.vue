<script setup lang="ts">
import { FolderOpen, Images, Plus, X } from "@lucide/vue";
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { androidPicker, androidSender, pickDocuments } from "./androidLan";
import { invoke } from "./diagnostics";
import { lanFileSize } from "./lanFileSize";
import { publishFile, type Kind, type Catalog } from "./lanLibrary";
import SharedLibrary from "./SharedLibrary.vue";

const props = defineProps<{ link:string; name:string; visible:boolean }>();
const sections = [
  { kind:"photos", title:"同步相册", add:"添加照片", icon:Images },
  { kind:"files", title:"文件夹共享", add:"添加文件", icon:FolderOpen },
] as const;
const local = ref<Catalog>();
const changing = ref(false);
const adding = ref<Kind>();
const progress = ref("");
const error = ref("");
const native = androidSender();
const consent = ref<HTMLDialogElement>();
const pickers: Partial<Record<Kind,HTMLInputElement>> = {};
function choose(kind: Kind) {
  if (androidPicker) void add(kind);
  else pickers[kind]?.click();
}
let disposed = false;
let generation = 0;

function cancel() {
  generation++;
  native.cancel();
}
function closeConsent() {
  window.removeEventListener("autobackup-back", back, true);
  if (consent.value?.close) consent.value.close();
  else if (consent.value) consent.value.open = false;
}
function back(event: Event) {
  event.preventDefault();
  event.stopImmediatePropagation();
  closeConsent();
}
function askAlbum() {
  if (!consent.value) return;
  if (consent.value.showModal) consent.value.showModal();
  else consent.value.open = true;
  window.addEventListener("autobackup-back", back, true);
}
function shareAlbum() {
  closeConsent();
  if (props.visible && local.value?.photos && !changing.value && !adding.value)
    void update("choose", {kind:"photos"});
}
watch(() => props.visible, visible => { if (!visible) closeConsent(); });
onBeforeUnmount(() => { disposed = true; cancel(); closeConsent(); });

async function update(action: "status" | "set" | "remove" | "choose", args = {}) {
  changing.value = true;
  if (action !== "status" || !local.value) error.value = "";
  try {
    local.value = await invoke<Catalog>("lan_library", {link:props.link, action, ...args});
  } catch (e) {
    error.value = String(e);
  } finally { changing.value = false; }
}
onMounted(() => update("status"));

async function toggle(kind:Kind, event: Event) {
  const input = event.target as HTMLInputElement;
  const enabled = input.checked;
  if (!enabled && adding.value === kind) cancel();
  await update("set", {kind, enabled});
  input.checked = !!local.value?.[kind];
}

async function add(kind:Kind, files?: File[]) {
  if (adding.value || !local.value?.[kind]) return;
  const seq = ++generation;
  const current = () => !disposed && seq === generation;
  adding.value = kind;
  error.value = "";
  try {
    if (files) {
      for (const [i,file] of files.entries()) {
        if (!current()) break;
        progress.value = "正在添加 " + (i+1) + "/" + files.length;
        await publishFile(props.link, kind, file, current);
      }
    } else {
      const items = await pickDocuments(kind === "photos");
      if (!current() || !items.length) return;
      progress.value = "正在添加 1/" + items.length;
      await native.send(kind, props.link, items, ({index}) => {
        progress.value = "正在添加 " + (index+1) + "/" + items.length;
      });
    }
  } catch (e) {
    if (current()) error.value = String(e);
  } finally {
    if (current()) await update("status");
    adding.value = undefined;
    progress.value = "";
  }
}
function chosen(kind:Kind, event:Event) {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = "";
  if (files.length) void add(kind, files);
}
</script>

<template>
  <section class="library" data-lan-section="相册与文件" aria-label="相册与文件">
    <h3>分享给 {{ name }}</h3>
    <small>打开开关后再选择共享内容。对方可查看和保存副本，无法修改原件。关闭开关可撤销共享。</small>
    <small v-if="local?.mobile">{{ local.persistent
      ? "自动配对后会恢复已授权的相册和文件夹。单独添加的文件仅本次有效。"
      : "本次连接有效。开启自动配对后，可在重连时恢复相册和文件夹。" }}</small>
    <div class="switches">
      <div v-for="section in sections" :key="section.kind" class="source">
        <label>
          <component :is="section.icon" :size="17" />
          {{ section.title }}
          <input type="checkbox" role="switch" :aria-label="section.title"
            :checked="!!local?.[section.kind]" :disabled="!local || changing"
            @change="toggle(section.kind, $event)" />
        </label>
        <template v-if="local?.[section.kind]">
          <input v-if="!androidPicker" type="file" hidden multiple :ref="el => pickers[section.kind] = el as HTMLInputElement"
            :accept="section.kind === 'photos' ? 'image/*,video/*' : undefined"
            @change="chosen(section.kind, $event)" />
          <button type="button" :disabled="changing || !!adding"
            @click="choose(section.kind)">
            <Plus :size="15" />{{ local.mobile && section.kind === 'photos' ? '添加照片或视频' : section.add }}
          </button>
          <template v-if="local.mobile">
            <template v-if="section.kind === 'files'">
              <button type="button" :disabled="changing || !!adding"
                @click="update('choose', {kind:'files'})"><FolderOpen :size="15" />添加文件夹</button>
              <small>包含所有子目录和新增文件。</small>
            </template>
            <template v-else-if="!local.photos?.some(item => item.folder)">
              <button type="button" aria-haspopup="dialog" :disabled="changing || !!adding"
                @click="askAlbum"><Images :size="15" />共享整个相册</button>
              <small>包含授权范围内的新增照片和视频。</small>
            </template>
            <small v-else>正在共享系统授权的相册，可在下方移除。</small>
          </template>
          <details v-if="local[section.kind]?.length">
            <summary>已共享 {{ local[section.kind]?.length }} 项</summary>
            <ul>
              <li v-for="file in local[section.kind]" :key="file.id">
                <span class="file-name" :title="file.name">{{ file.name }}<small>{{ file.folder
                  ? (file.persistent ? '自动恢复' : '仅本次') : lanFileSize(file.bytes) }}</small></span>
                <button type="button" :aria-label="'移除 ' + file.name" :disabled="changing || !!adding"
                  @click="update('remove', {id:file.id})"><X :size="16" /></button>
              </li>
            </ul>
          </details>
        </template>
      </div>
    </div>
    <dialog v-if="local?.mobile" ref="consent" aria-label="确认共享整个相册" @cancel.prevent="closeConsent" @click.self="closeConsent">
      <h3>向 {{ name }} 共享整个相册？</h3>
      <p>对方可以查看并保存系统授权的所有照片、视频和未来新增的内容。撤销共享后，对方已保存的副本会保留。</p>
      <p v-if="local?.persistent">此设备自动配对后会恢复相册共享。</p>
      <div>
        <button type="button" autofocus @click="closeConsent">取消</button>
        <button type="button" class="primary" @click="shareAlbum">确认共享</button>
      </div>
    </dialog>
    <small v-if="progress" role="status">{{ progress }}</small>
    <small v-if="changing && local" role="status">正在读取共享设置…</small>
    <p v-if="error" role="alert" class="error">{{ error }}</p>
    <button v-if="error && !local" type="button" :disabled="changing" @click="update('status')">重新读取设置</button>
    <SharedLibrary v-if="visible" :link="link" :name="name" />
  </section>
</template>

<style scoped>
.library { display:grid; grid-template-columns:minmax(0,1fr); gap:9px; padding:14px; border:1px solid var(--border);
  border-radius:var(--radius); container-type:inline-size; overflow-wrap:anywhere; }
.library h3 { margin:0; font-size:15px; }
.switches { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); align-items:start; gap:8px; }
.source { display:grid; grid-template-columns:minmax(0,1fr); gap:6px; padding:6px 10px; background:var(--muted); border-radius:var(--radius); }
.source label { display:flex; gap:7px; align-items:center; font-size:14px; cursor:pointer; min-height:38px; }
label svg { color:var(--primary); }
.source input[role=switch] { appearance:none; width:36px; height:22px; padding:3px; margin-left:auto; border-radius:20px;
  cursor:pointer; background:var(--muted-foreground); }
.source input[role=switch]::before { content:""; display:block; width:16px; height:16px; border-radius:50%; background:var(--card); }
.source input[role=switch]:checked { background:var(--primary); }
.source input[role=switch]:checked::before { transform:translateX(14px); background:var(--primary-foreground); }
.source summary { padding:6px 0; font-size:13px; cursor:pointer; }
.source ul { max-height:220px; overflow:auto; padding:0; margin:0; }
.source li { display:flex; align-items:center; justify-content:space-between; gap:4px; }
.source small { display:block; }
.source button { min-height:40px; padding:6px; }
dialog { width:min(90vw,420px); padding:18px; background:var(--card); color:var(--foreground);
  border:1px solid var(--border); border-radius:var(--radius); }
dialog::backdrop { background:#000a; }
dialog p { margin:12px 0; }
dialog div { display:flex; flex-wrap:wrap; justify-content:flex-end; gap:8px; }
@container (max-width:340px) { .switches { grid-template-columns:minmax(0,1fr); } }
</style>
