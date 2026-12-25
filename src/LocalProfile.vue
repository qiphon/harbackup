<script setup lang="ts">
import FeaturePanel from "./FeaturePanel.vue";
import { ArchiveRestore } from "@lucide/vue";
import { ref, onMounted } from "vue";
import { invoke } from "./diagnostics";
import { readScopes, type ProfileResult } from "./profileSettings";

const props = defineProps<{ folder:string; canExport:boolean; pending:boolean; blocked:boolean }>();
const emit = defineEmits<{ restored:[profile:ProfileResult] }>();
const harmony = String(import.meta.env.HARMONY) === "true";
const available = ref(false);
const history = ref<string[]>([]);
const password = ref("");
const includeLogin = ref(false);
const message = ref("");
const busy = ref(false);
async function refresh() {
  try { history.value = (await invoke<string[]>("profile_history")) ?? []; }
  catch { message.value = "本机历史记录读取失败，仍可从文件恢复。"; }
}
onMounted(async () => {
  available.value = await invoke<boolean>("supports_file_backup");
  if (available.value) await refresh();
});
async function transfer(action:"export"|"import"|"history", historyId?:string) {
  if (busy.value || props.pending || props.blocked) return;
  if (password.value.length < 10) {
    message.value = "请先输入导出时设置的配置文件密码，至少 10 个字符。";
    return;
  }
  busy.value = true;
  message.value = action === "history" ? "正在读取历史备份…" : "请选择本地文件…";
  try {
    const scopes = readScopes();
    const result = await invoke<ProfileResult>("local_profile", {
      action, password:password.value, folder:props.folder, includeLogin:includeLogin.value,
      ...(historyId ? {historyId} : {}),
      ...(action === "export" && scopes ? {scopes} : {}),
    });
    if (!result.done) { message.value = "已取消，未更改当前配置。"; return; }
    if (action === "export") {
      message.value = result.remembered === false ? "已导出文件，本机历史副本保存失败。" : "加密配置已保存，请妥善保管文件和密码。";
      await refresh();
    } else {
      emit("restored", result);
      message.value = (result.hasLogin ? "已读取密钥和令牌，请查看网盘连接状态。" : "已恢复应用密钥，未包含令牌，请重新授权。")
        + (result.scopes ? "已读取备份范围和局域网设置。" : "旧备份不含其他设置，后台备份已暂停。");
    }
  } catch (e) {
    message.value = String(e);
  } finally {
    password.value = "";
    busy.value = false;
  }
}
</script>
<template>
  <FeaturePanel v-if="available" class="profile" name="profile" label="恢复历史备份"
    :icon="ArchiveRestore" hint="导入、导出加密配置和本机历史" :note="history.length + ' 份'" collapsed>
    <p>读取本地 .abprofile 文件或选择下方历史记录。预览后确认恢复，无需先断开网盘。</p>
    <label for="profile-password">配置文件密码</label>
    <input id="profile-password" type="password" placeholder="导出时设置的密码，至少 10 个字符"
      v-model="password" autocomplete="off" :disabled="busy" />
    <p v-if="pending || blocked">请先结束授权或当前备份任务。</p>
    <button class="primary" :disabled="pending || busy || blocked" @click="transfer('import')">导入加密配置</button>
    <p v-if="message" role="status" class="notice">{{ message }}</p>
    <h3>本机历史 · {{ history.length }}</h3>
    <p v-if="!history.length">暂无历史记录。旧版或重装前的备份请从「下载」或「文档」导入。</p>
    <div v-for="id in history" :key="id" class="history-row">
      <time>{{ new Date(Number(id)).toLocaleString("zh-CN", { hour12:false }) }}</time>
      <button class="secondary" :disabled="pending || busy || blocked" @click="transfer('history', id)">恢复此备份</button>
    </div>
    <template v-if="canExport">
      <h3>创建本地备份</h3>
      <p v-if="harmony">可导出供 Android 和鸿蒙读取的设备码授权配置，包含应用密钥、网盘目录、备份范围、局域网用户名和分类书签。本机保留最近 10 份加密副本。恢复后请重新选择文件夹和相册。</p>
    <p v-else>使用上方密码保存 App Key、Secret Key、网盘目录、备份范围、后台模式、局域网用户名和浏览器书签。本机保留最近 10 份加密副本，卸载前请另存到共享目录。</p>
      <label class="login"><input type="checkbox" v-model="includeLogin" :disabled="busy" />在加密文件中包含登录令牌</label>
      <p v-if="includeLogin">持有文件和密码的人可能访问网盘。断开连接不会删除已导出的文件，令牌过期后需重新授权。</p>
      <button class="secondary" :disabled="pending || busy || blocked || password.length < 10" @click="transfer('export')">导出加密配置</button>
    </template>
  </FeaturePanel>
</template>

<style scoped>
.history-row, .login { display: flex; align-items: center; gap: 10px; }
.history-row { border-top: 1px solid var(--border); padding-top: 12px; justify-content: space-between; flex-wrap: wrap; }
</style>
