<script setup lang="ts">
const harmony = String(import.meta.env.HARMONY) === "true";
import FeaturePanel from "./FeaturePanel.vue";
import { DownloadCloud } from "@lucide/vue";
import { nextTick, onMounted, onUnmounted, ref } from "vue";
import { invoke } from "./diagnostics";

type Task = {id:number; name:string; state:string; done:number; total:number; path:string; mobile:boolean; finished:boolean; detail?: string};
const panel = ref<InstanceType<typeof FeaturePanel>>();
const picker = ref<HTMLInputElement>();
const link = ref("");
const folder = ref("");
const seed = ref<File>();
const seedId = ref("");
const seedName = ref("");
const tasks = ref<Task[]>([]);
const busy = ref(false);
const message = ref("");
let timer: ReturnType<typeof setInterval>;
let version = 0;
let polling = false;

function prepare(url = "", id = "", name = "") {
  if (busy.value) return;
  seed.value = undefined;
  if (picker.value) picker.value.value = "";
  link.value = url.replace(/^magnet:/i, "magnet:");
  seedId.value = id;
  seedName.value = name;
  message.value = "";
  if (panel.value) {
    panel.value.reveal();
    nextTick(() => panel.value?.$el.scrollIntoView?.({ block: "start" }));
  }
}
defineExpose({prepare});

function selectFile() {
  const file = picker.value?.files?.[0];
  if (!file) return;
  prepare();
  if (!/\.torrent$/i.test(file.name) || !file.size || file.size > 4 * 1024 * 1024) {
    message.value = "请选择 4 MiB 以内的非空 .torrent 文件。";
    return;
  }
  seed.value = file;
  seedName.value = file.name;
}

async function refresh() {
  if (busy.value || polling || document.hidden) return;
  polling = true;
  const current = version;
  try {
    const list = await invoke<Task[]>("bt_tasks", { action:"list" });
    if (current === version && Array.isArray(list)) tasks.value = list;
  } catch (e) {
    if (current === version) message.value = String(e);
  } finally { polling = false; }
}
onMounted(() => {
  void refresh();
  timer = setInterval(() => { if (panel.value?.expanded) void refresh(); }, 1500);
});
onUnmounted(() => { version++; clearInterval(timer); });

async function run(action: string, task?: Task) {
  if (busy.value) return;
  if (action === "delete" && !window.confirm("移除任务并删除下载的文件？已导出的副本将保留。")) return;
  version++;
  busy.value = true;
  message.value = action === "add" ? "正在获取种子信息…" : "处理中…";
  try {
    const args: Record<string, unknown> = {action};
    if (task) args.id = task.id;
    if (action === "add") {
      args.folder = folder.value.trim();
      if (seedId.value) args.seedId = seedId.value;
      else if (seed.value) args.bytes = Array.from(new Uint8Array(await seed.value.arrayBuffer()));
      else {
        if (!/^magnet:\?[^#]*\bxt=urn(?::|%3a)btih(?::|%3a)/i.test(link.value.trim())) throw "请输入有效的 BT 磁力链接。";
        args.magnet = link.value.trim().replace(/^magnet:/i, "magnet:");
      }
    }
    tasks.value = await invoke<Task[]>("bt_tasks", args);
    if (action === "add") {
      link.value = seedId.value = seedName.value = "";
      seed.value = undefined;
    }
    message.value = action === "export" ? (harmony ? "已保存到所选位置。" : "已导出到下载目录。") : "";
  } catch (e) { message.value = String(e); }
  finally { busy.value = false; }
}
function status(task: Task) {
  if (task.finished) return "已完成";
  if (task.state === "paused") return "已暂停";
  if (task.state === "error") return "下载失败";
  return task.state === "initializing" ? "正在校验" : "下载中";
}
</script>

<template>
  <FeaturePanel ref="panel" class="download-section bt" name="torrents" label="BT 下载"
    :icon="DownloadCloud" :note="tasks.length + ' 个任务'" hint="磁力链接和种子文件" collapsed>
    <p class="section-description">仅下载有权获取的内容。连接其他节点会公开你的 IP 并消耗流量。已禁用文件上传。</p>
    <form class="auth-form" @submit.prevent="run('add')">
      <fieldset :disabled="busy">
        <label v-if="!seedName">磁力链接
          <input v-model="link" placeholder="magnet:?xt=urn:btih:…" maxlength="8192" autocomplete="off" spellcheck="false" />
        </label>
        <div v-else>{{ seedName }} <button type="button" class="secondary" @click="prepare()">清除</button></div>
        <label>导入种子文件
          <input ref="picker" type="file" accept=".torrent,application/x-bittorrent" @change="selectFile" />
        </label>
        <label>下载子目录（可选）<input v-model="folder" maxlength="80" placeholder="例如 Linux 镜像" /></label>
        <template v-if="harmony">
          <small>支持 v1、混合种子和 v1 磁力链接。没有 Tracker 和指定节点时，会通过公共 DHT 查找节点，向查询节点公开你的 IP 和种子哈希。私有资源请使用带原始 Tracker 的种子文件。</small>
          <small>请保持应用在前台。退出应用后可手动继续下载，导出时子目录名会加到文件名前。</small>
        </template>
        <small v-else>电脑保存在下载目录的 AutoBackup-BT 下，手机保存在应用内，完成后可导出。每个任务使用独立目录。</small>
        <button class="primary" :disabled="!seedName && !link.trim()">开始 BT 下载</button>
      </fieldset>
    </form>
    <p role="status">{{ message }}</p>
    <article v-for="task in tasks" :key="task.id">
      <strong>{{ task.name }}</strong>
      <progress :max="task.total || 1" :value="task.done" :aria-label="task.name" />
      <small>{{ status(task) }} · {{ (task.done/1048576).toFixed(1) }} / {{ (task.total/1048576).toFixed(1) }} MiB</small>
      <small v-if="task.detail" role="status">{{ task.detail }}</small>
      <small v-if="!task.mobile">{{ task.path }}</small>
      <div>
        <button v-if="task.finished && task.mobile" class="primary" :disabled="busy" @click="run('export',task)">{{ harmony ? "选择位置导出" : "导出到下载目录" }}</button>
        <button v-if="!task.finished && task.state === 'live'" class="secondary" :disabled="busy" @click="run('pause',task)">暂停</button>
        <button v-if="!task.finished && ['paused','error'].includes(task.state)" class="secondary" :disabled="busy" @click="run('resume',task)">继续下载</button>
        <button v-if="!task.mobile" class="secondary" :disabled="busy" @click="run('forget',task)">移除并保留文件</button>
        <button class="secondary" :disabled="busy" @click="run('delete',task)">删除任务和文件</button>
      </div>
    </article>
  </FeaturePanel>
</template>

<style scoped>
.bt { overflow-wrap: anywhere; min-width: 0; }
fieldset, article, label { display: grid; gap: 10px; min-width: 0; }
fieldset { border: 0; padding: 0; margin: 0; }
input, progress { min-width: 0; width: 100%; }
article { border-top: 1px solid var(--border); padding-block: 12px; }
article div { display: flex; flex-wrap: wrap; gap: 8px; }
</style>
