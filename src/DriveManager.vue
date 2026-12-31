<script setup lang="ts">
import { ArrowLeft, ChevronRight, Copy, FilePenLine, Folder, FolderInput, FolderPlus, Trash2 } from "@lucide/vue";
import { computed, nextTick, onMounted, ref } from "vue";
import { applyChange, child, copyName, invalidName, parent, readPage, stemEnd,
  type DriveChange, type Entry, type Listing } from "./driveFiles";

const props = defineProps<{
  recoverable?: boolean;
  directory: string;
  listing: Listing;
  file?: Entry;
  initial: "menu" | "rename" | "mkdir" | "delete";
}>();
const emit = defineEmits<{
  cancel: [refresh: boolean];
  changed: [change: DriveChange];
  failed: [message: string];
}>();
const labels = { menu: "更多操作", rename: "重命名", mkdir: "新建文件夹", copy: "复制", move: "移动", delete: "删除" };
const action = ref<keyof typeof labels>(props.initial);
const box = ref<HTMLDialogElement>();
const heading = ref<HTMLElement>();
const input = ref<HTMLInputElement>();
const submitting = ref(false);
const loading = ref(false);
const error = ref("");
const navigationError = ref("");
const path = ref(props.directory);
const listing = ref(props.listing);
const original = props.file;
const originalPath = original ? child(props.directory, original.name) : "";
const folders = computed(() => listing.value.items.filter(item => item.folder));
const transferring = computed(() => action.value === "copy" || action.value === "move");
const sameDirectory = computed(() => path.value === props.directory);
const creating = ref(false);
const newFolder = ref("");
const edited = ref<string>();
const name = computed({
  get() {
    if (creating.value) return newFolder.value;
    if (edited.value !== undefined) return edited.value;
    if (!original) return "";
    return action.value === "copy" && sameDirectory.value ? copyName(original, props.listing.items) : original.name;
  },
  set(value: string) {
    error.value = "";
    if (creating.value) newFolder.value = value;
    else edited.value = value;
  }
});
const validation = computed(() => {
  if (action.value === "delete" || action.value === "menu") return "";
  if (action.value === "move" && !creating.value && sameDirectory.value) return "请选择另一个文件夹。";
  if (creating.value || name.value !== original?.name) {
    const reason = invalidName(name.value);
    if (reason) return reason;
  } else if (sameDirectory.value) return "请输入不同的名称。";
  return listing.value.items.some(item => item.name === name.value) ? "此目录已有同名文件或文件夹。" : "";
});
const blocked = computed(() => loading.value || submitting.value || !!validation.value || !!navigationError.value);
const title = computed(() => {
  if (creating.value) return "新建文件夹";
  if (action.value === "delete") return "删除百度网盘" + (original?.folder ? "文件夹" : "文件") + "？";
  return transferring.value ? labels[action.value] + "到" : labels[action.value];
});
const confirmLabel = computed(() => {
  if (creating.value || action.value === "mkdir") return "创建";
  if (action.value === "delete" && props.recoverable) return "直接删除";
  if (action.value === "delete") return original?.folder ? "确认删除文件夹" : "确认删除";
  return transferring.value ? labels[action.value] + "到这里" : "确认重命名";
});
let refreshOnCancel = false;

function focusStep() {
  if (input.value && (!transferring.value || creating.value)) {
    input.value.focus();
    if (original && action.value === "rename") input.value.setSelectionRange(0, stemEnd(original));
  } else heading.value?.focus();
}

onMounted(() => {
  if (box.value?.showModal) box.value.showModal();
  else if (box.value) box.value.open = true;
  if (props.initial === "rename" || props.initial === "mkdir") focusStep();
});

async function choose(mode: "copy" | "move" | "rename" | "delete") {
  action.value = mode;
  await nextTick();
  if (mode === "delete") box.value?.querySelector("button")?.focus();
  else focusStep();
}

function cancel() {
  if (submitting.value) return;
  if (creating.value) {
    creating.value = false;
    error.value = "";
    void nextTick(focusStep);
    return;
  }
  box.value?.close?.();
  emit("cancel", refreshOnCancel);
}
defineExpose({ cancel });

async function browse(target: string, more = false) {
  if (loading.value || submitting.value || target === originalPath) return;
  loading.value = true;
  error.value = "";
  navigationError.value = "";
  try {
    listing.value = await readPage(target, more ? listing.value : undefined);
    path.value = target;
    if (!more) heading.value?.focus();
  } catch (e) {
    // Never leave the previous folder armed after a failed navigation.
    if (more) error.value = String(e);
    else navigationError.value = "无法进入目标目录，请重新选择。" + String(e);
  } finally { loading.value = false; }
}

async function addFolder() {
  creating.value = true;
  newFolder.value = "";
  error.value = "";
  await nextTick();
  focusStep();
}

function change(): DriveChange {
  if (!original) return { action: "mkdir", name: name.value };
  const file = original;
  switch (action.value) {
    case "copy": return { action: "copy", file, newName: name.value, destination: path.value };
    case "move": return { action: "move", file, destination: path.value };
    case "rename": return { action: "rename", file, newName: name.value };
    case "delete": return { action: "delete", file };
    default: throw new Error("请选择网盘操作。");
  }
}

async function submit(archive = false) {
  if (blocked.value || action.value === "menu") return;
  submitting.value = true;
  error.value = "";
  try {
    if (creating.value) {
      // Enter the newly created, empty destination without touching the source.
      const folder = name.value;
      await applyChange(path.value, { action: "mkdir", name: folder });
      if (sameDirectory.value) refreshOnCancel = true;
      path.value = child(path.value, folder);
      listing.value = { items: [], more: false, offset: 0 };
      creating.value = false;
      await nextTick();
      focusStep();
      return;
    }
    const request: DriveChange = archive && action.value === "delete" && props.recoverable && original && !original.archivedName
      ? { action: "archive", file: original } : change();
    await applyChange(props.directory, request);
    box.value?.close?.();
    emit("changed", request);
  } catch (e) {
    if (action.value === "delete") {
      box.value?.close?.();
      emit("failed", String(e));
    } else error.value = String(e);
  } finally { submitting.value = false; }
}
</script>

<template>
  <dialog ref="box" aria-labelledby="drive-action-title" @cancel.prevent="cancel">
    <form @submit.prevent="action !== 'delete' && submit()">
      <h2 id="drive-action-title" ref="heading" tabindex="-1">{{ title }}</h2>
      <template v-if="action === 'menu'">
        <p class="source">{{ original?.name }}</p>
        <div class="choices">
          <button type="button" @click="choose('copy')"><Copy :size="18" />复制</button>
          <button type="button" @click="choose('move')"><FolderInput :size="18" />移动</button>
          <button type="button" @click="choose('rename')"><FilePenLine :size="18" />重命名</button>
          <button type="button" class="remove" @click="choose('delete')"><Trash2 :size="18" />删除</button>
        </div>
      </template>
      <template v-else-if="action === 'delete'">
        <p class="source">{{ originalPath }}</p>
        <p v-if="recoverable && !original?.archivedName">可恢复删除会在原目录重命名并保留文件，占用网盘空间。点击已回收项旁的「还原」即可恢复原名。</p>
        <p v-if="recoverable">直接删除{{ original?.folder ? "会同时删除所有文件和子文件夹，" : "后" }}无法在应用内还原。本地文件会保留。</p>
        <p v-else-if="original?.folder">将同时删除此文件夹内的所有文件和子文件夹。本地文件会保留。</p>
        <p v-else>仅删除网盘中的文件，本地文件会保留。</p>
      </template>
      <template v-else>
        <p v-if="transferring && !creating" class="file-name" :title="originalPath">{{ original?.name }}</p>
        <div v-if="action !== 'rename'" class="location">
          <button v-if="transferring && !creating && path !== '/'" type="button" aria-label="目标目录上一级"
            :disabled="loading || submitting" @click="browse(parent(path))"><ArrowLeft :size="17" /></button>
          <strong :title="path">{{ path === "/" ? "全部文件" : path }}</strong>
          <button v-if="transferring && !creating" type="button" aria-label="在目标目录新建文件夹" title="新建文件夹"
            :disabled="loading || submitting || !!navigationError" @click="addFolder"><FolderPlus :size="18" /></button>
        </div>
        <div v-if="transferring && !creating" :key="path" class="folders" role="group" aria-label="目标文件夹" :aria-busy="loading">
          <button v-for="folder in folders" :key="folder.id" type="button" class="folder"
            :aria-label="'进入 ' + folder.name" :title="folder.name"
            :disabled="loading || submitting || child(path, folder.name) === originalPath" @click="browse(child(path, folder.name))">
            <Folder :size="18"/><span class="file-name">{{ folder.name }}</span><ChevronRight :size="16" />
          </button>
          <p v-if="loading" role="status">正在读取…</p>
          <p v-else-if="!folders.length">{{ listing.more ? "本页没有文件夹" : "没有子文件夹" }}</p>
          <button v-if="listing.more" type="button" :disabled="submitting || loading" @click="browse(path, true)">加载更多</button>
        </div>
        <label v-if="creating || action !== 'move'">
          {{ creating || action === 'mkdir' ? "文件夹名称" : action === 'copy' ? "副本名称" : "新名称" }}
          <input v-model="name" ref="input" :disabled="submitting" autocomplete="off" spellcheck="false" />
        </label>
        <small v-if="validation && name && !error && !navigationError" role="status">{{ validation }}</small>
      </template>
      <p v-if="navigationError || error" class="error" role="alert">{{ navigationError || error }}</p>
      <footer>
        <button type="button" :autofocus="action === 'delete'" :disabled="submitting" @click="cancel">取消</button>
        <button v-if="action === 'delete' && recoverable && !original?.archivedName" type="button" class="primary"
          :disabled="submitting" @click="submit(true)">可恢复删除</button>
        <button v-if="action === 'delete'" type="button" class="remove" :disabled="submitting"
          @click="submit()">{{ submitting ? "正在删除…" : confirmLabel }}</button>
        <button v-else-if="action !== 'menu'" type="submit" class="primary"
          :disabled="blocked">{{ submitting ? "正在处理…" : confirmLabel }}</button>
      </footer>
    </form>
  </dialog>
</template>

<style scoped>
dialog { width: min(430px, 94vw); max-height: 90vh; max-height: 90dvh; padding: 20px; color: var(--foreground); background: var(--card); border: 1px solid var(--border); border-radius: 16px; overflow-wrap: anywhere; }
dialog::backdrop { background: #0008; }
form, label { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; }
h2:focus { outline: none; }
label { gap: 6px; }
.source, .location strong { max-height: 20vh; overflow: auto; }
.choices { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 9px; }
.choices button { min-height: 54px; }
.location, footer { display: flex; align-items: center; gap: 8px; }
.location strong { font-size: 14px; flex: 1; min-width: 0; }
.location button { flex: none; }
.folders { display: flex; flex-direction: column; gap: 4px; max-height: 32vh; overflow: auto; padding: 5px; border: 1px solid var(--border); border-radius: var(--radius); }
.folders p { text-align: center; padding: 12px; }
.folder { flex: none; box-shadow: none; border-color: transparent; text-align: left; }
.folder span { flex: 1; }
.folder svg:first-child { color: var(--primary); }
footer { justify-content: flex-end; flex-wrap: wrap; }
.error, .remove { color: var(--destructive); }
.remove { background: var(--danger-muted); }
@media (max-width: 380px) { dialog { padding: 14px; } }
</style>
