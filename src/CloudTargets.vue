<script setup lang="ts">
import FeaturePanel from "./FeaturePanel.vue";
import { onMounted, reactive, ref } from "vue";
import { Cloud, Plus, Trash2 } from "@lucide/vue";
import { invoke } from "./diagnostics";
import DeviceAuthorization from "./DeviceAuthorization.vue";

type Entry = { id: string; label: string; provider: string; directory: string; status?: string; enabled: boolean };
const props = defineProps<{folder: string}>();
const providers = { baidu: "百度网盘", webdav: "WebDAV / AList", s3: "S3", onedrive: "OneDrive" };
const blank = () => ({ provider: "webdav", label: "", directory: "/", user: "", secret: "", endpoint: "", region: "us-east-1", bucket: "" });
const form = reactive(blank());
const entries = ref<Entry[]>([]);
const busy = ref(false);
const adding = ref(false);
const message = ref("");
const device = ref<{ code: string; pin: string }>();

function reset() {
  Object.assign(form, blank(), { provider: form.provider });
  if (form.provider === "baidu") form.directory = "/apps/" + props.folder;
  device.value = undefined;
  message.value = "";
}
async function run(action: string, data: object = {}) {
  if (busy.value) return;
  busy.value = true;
  message.value = "";
  try {
    const result = await invoke<{ items: Entry[]; code: string; pin: string }>("cloud_targets", { request: { action, ...data } });
    if (action === "start") {
      device.value = { code: result.code, pin: result.pin };
      return;
    }
    entries.value = result?.items ?? [];
    if (action === "add" || action === "finish") {
      reset();
      adding.value = false;
      message.value = "已保存。下次自动扫描时开始上传，请在云盘核对首个文件。";
    }
  } catch {
    message.value = action === "finish" ? "请完成云盘授权，稍后重试。授权码过期后请取消并重新添加。" : "操作失败，请检查账号、HTTPS 地址、目录和安全存储。";
  } finally {
    busy.value = false;
  }
}
function save() {
  if (!["baidu","onedrive"].includes(form.provider)) return run("add", { ...form });
  if (!device.value) return run("start", { provider: form.provider, user: form.user });
  return run("finish", { ...form, code: device.value.code });
}
async function toggle(event: Event, item: Entry) {
  const input = event.target as HTMLInputElement;
  await run("toggle", { id: item.id, enabled: input.checked });
  input.checked = !!entries.value.find(entry => entry.id === item.id)?.enabled;
}
onMounted(() => run("list"));
</script>

<template>
  <FeaturePanel class="targets" name="targets" label="其他自动备份目标" :icon="Cloud"
    hint="添加和管理多个云盘账号" :note="entries.length + ' 个账号'" :pinned="!!device" collapsed>
    <small>每个启用的账号都会收到上方所选范围内的文件，包括已有文件。可能额外消耗移动流量。暂停或移除不会删除云端副本。</small>
    <div v-for="item in entries" :key="item.id" class="row">
      <label><input type="checkbox" :disabled="busy" :checked="item.enabled" @change="toggle($event, item)" />{{ item.label }}</label>
      <button type="button" class="secondary" :disabled="busy" :aria-label="'移除 ' + item.label" @click="run('remove', { id: item.id })"><Trash2 :size="16" />移除</button>
      <small>{{ item.provider }} · {{ item.directory }} · {{ item.enabled ? item.status || '已启用' : '已暂停' }}</small>
    </div>
    <button v-if="entries.length && !adding" type="button" class="secondary" :disabled="busy" @click="run('list')">刷新状态</button>
    <button v-if="!adding" type="button" class="secondary" :disabled="busy" @click="adding = true"><Plus :size="16" />添加云盘</button>
    <form v-else @submit.prevent="save">
      <fieldset :disabled="busy">
        <label>云盘类型<select v-model="form.provider" :disabled="!!device" @change="reset">
          <option v-for="(title, id) in providers" :key="id" :value="id">{{ title }}</option>
        </select></label>
        <label>账号备注<input required v-model.trim="form.label" maxlength="48" placeholder="例如 家庭 NAS" /></label>
        <label v-if="form.provider === 'webdav' || form.provider === 's3'">HTTPS 服务地址<input required type="url" pattern="https://.+" v-model.trim="form.endpoint" :placeholder="form.provider === 's3' ? 'https://s3.us-east-1.amazonaws.com' : 'https://nas.example.com/dav/'" /></label>
        <template v-if="form.provider === 's3'">
          <label>存储桶<input required v-model.trim="form.bucket" /></label>
          <label>区域<input required v-model.trim="form.region" /></label>
        </template>
        <label v-if="form.provider !== 'baidu'">{{ form.provider === 'onedrive' ? 'Microsoft 公共客户端 ID' : form.provider === 's3' ? 'Access Key ID' : '用户名' }}
          <input required v-model.trim="form.user" :readonly="!!device" autocomplete="off" />
        </label>
        <label v-if="form.provider === 'webdav' || form.provider === 's3'">{{ form.provider === 's3' ? 'Secret Access Key' : '应用密码' }}
          <input required type="password" autocomplete="new-password" v-model="form.secret" />
        </label>
        <label>目标目录<input required pattern="/.*" v-model.trim="form.directory" placeholder="/Photos" /></label>
        <small v-if="form.provider !== 's3'">请先在云盘创建目录。<span v-if="form.provider === 'webdav'">AList 请填写挂载路径，如 /家庭网盘/照片。</span><span v-if="form.provider === 'baidu'">请在应用内浏览器切换到另一个百度账号授权。</span></small>
        <DeviceAuthorization v-if="device" :key="device.pin" :provider="form.provider === 'baidu' ? 'baidu' : 'onedrive'" :code="device.pin" :disabled="busy" />
        <small v-if="device">授权完成并返回本页后，再点击「已完成授权」。</small>
        <div class="row">
          <button type="button" class="secondary" @click="reset(); adding = false">取消</button>
          <button data-variant="primary" type="submit">{{ device ? '已完成授权' : ['baidu','onedrive'].includes(form.provider) ? '获取授权码' : '保存并启用' }}</button>
        </div>
      </fieldset>
    </form>
    <small role="status">{{ message }}</small>
  </FeaturePanel>
</template>

<style scoped>
fieldset, fieldset label { display: grid; gap: 10px; min-width: 0; }

h3, .row, .row label { display: flex; align-items: center; gap: 8px; margin: 0; }
.row { flex-wrap: wrap; justify-content: space-between; }
.row small { flex-basis: 100%; }
small { color: var(--muted-foreground); }
select, fieldset input { width: 100%; min-width: 0; padding: 10px; background: var(--card); color: var(--foreground); border: 1px solid var(--input); border-radius: var(--radius); font: inherit; }
select:focus-visible { outline: 2px solid var(--ring); }
</style>
