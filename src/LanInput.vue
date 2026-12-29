<script setup lang="ts">
import { Keyboard, ShieldAlert } from "@lucide/vue";
import { onMounted, onUnmounted, ref } from "vue";
import { invoke } from "./diagnostics";
import InputEdge from "./InputEdge.vue";
import InputControl from "./InputControl.vue";

const props = defineProps<{ peer: { name: string; link: string } }>();
const link = props.peer.link;
const platform = ref("");
const scopes = { all: "键盘和鼠标", mouse: "仅鼠标", keyboard: "仅键盘" };
const scope = ref<keyof typeof scopes>("all");
const receiving = ref(false);
const controlling = ref(false);
const edge = ref(false);
const pending = ref(false);
const error = ref("");
let disposed = false;
let heartbeat: ReturnType<typeof setTimeout> | undefined;

function showError(reason: unknown) {
  error.value = typeof reason === "string" ? reason : "暂时无法操作，请检查系统权限。";
}

async function revoke() {
  clearTimeout(heartbeat);
  receiving.value = false;
  pending.value = true;
  try { await invoke("input_revoke", { link }); }
  catch { error.value = "无法确认授权已撤销，请关闭共享。"; }
  finally { pending.value = false; }
}

async function check() {
  try {
    const active = await invoke<boolean>("input_status", { link });
    if (!receiving.value) return;
    if (active) heartbeat = setTimeout(check, 1000);
    else {
      receiving.value = false;
      error.value = "键鼠授权已结束。";
    }
  } catch (reason) {
    if (receiving.value) {
      showError(reason);
      await revoke();
    }
  }
}

async function allow() {
  error.value = "";
  pending.value = true;
  try {
    await invoke("input_allow", scope.value === "all" ? { link } : { link, scope: scope.value });
    if (disposed) return await revoke();
    receiving.value = true;
    heartbeat = setTimeout(check, 1000);
  } catch (reason) { showError(reason); }
  finally { pending.value = false; }
}

function stop(message = "") {
  edge.value = controlling.value = false;
  error.value = message;
}

function escape(event: KeyboardEvent) {
  if (receiving.value && event.key === "Escape") {
    event.preventDefault();
    void revoke();
  }
}

function onExit() {
  if (receiving.value) void revoke();
  stop();
}

onMounted(async () => {
  window.addEventListener("keydown", escape);
  window.addEventListener("autobackup-exit", onExit);
  try { platform.value = await invoke<string>("screen_platform"); }
  catch { showError("无法确定本机是否支持接收控制。"); }
});
onUnmounted(() => {
  disposed = true;
  window.removeEventListener("keydown", escape);
  window.removeEventListener("autobackup-exit", onExit);
  onExit();
});
</script>

<template>
  <section class="input-panel" aria-label="键盘和鼠标">
    <h3><Keyboard :size="18" aria-hidden="true" />键盘和鼠标 · {{ peer.name }}</h3>
    <div v-if="receiving" class="error" role="status">
      <ShieldAlert :size="18" aria-hidden="true" />
      <strong>已允许 {{ peer.name }} 控制本机 · {{ scopes[scope] }} · 按 Esc 停止</strong>
      <button type="button" @click="revoke">停止授权</button>
    </div>
    <InputEdge v-else-if="edge" :mac="platform === 'macos'" :peer="peer" @stop="stop" />
    <InputControl v-else-if="controlling" :peer="peer" @stop="stop" />
    <template v-else>
      <small>控制前，请在对方设备选择本机并授权。请仅在可信网络上允许可信设备操作本机的鼠标和键盘。</small>
      <div class="controls">
        <button type="button" :disabled="pending" @click="error = ''; controlling = true">控制对方</button>
        <button v-if="['windows', 'macos', 'linux'].includes(platform)" type="button" :disabled="pending" @click="error = ''; edge = true">桌面穿屏</button>
      </div>
      <div v-if="platform && platform !== 'ios'" class="controls">
        <label>本机授权
          <select v-model="scope" aria-label="允许控制的输入设备" :disabled="pending">
            <option v-for="(text, value) in scopes" :key="value" :value="value">{{ text }}</option>
          </select>
        </label>
        <button type="button" :disabled="pending" @click="allow">允许对方控制本机</button>
        <button v-if="platform === 'android'" type="button" @click="invoke('input_settings').catch(showError)">无障碍设置</button>
      </div>
      <small v-if="platform === 'android'">接收控制需开启「AutoBackup 局域网键鼠」无障碍服务，用于模拟触摸和编辑当前输入框。授权期间可点屏幕顶部的「停止键鼠控制」。</small>
      <small v-if="platform === 'ios'">iOS 仅支持控制其他设备。</small>
    </template>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
  </section>
</template>

<style scoped>
.input-panel { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
h3, .controls, .error { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
strong { margin-right: auto; }
</style>
