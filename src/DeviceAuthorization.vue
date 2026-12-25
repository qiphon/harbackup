<script setup lang="ts">
import { onBeforeUnmount, ref } from "vue";
import { Copy, ArrowUpRight } from "@lucide/vue";
import { invoke } from "./diagnostics";

const props = defineProps<{ provider: "baidu" | "onedrive"; code: string; disabled?: boolean }>();
const urls = {
  baidu: "https://openapi.baidu.com/device",
  onedrive: "https://microsoft.com/devicelogin",
};
const input = ref<HTMLInputElement>();
const copied = ref(false);
const manual = ref(false);
const working = ref(false);
const notice = ref("");
let active = true;
onBeforeUnmount(() => { active = false; });

async function copyCode() {
  copied.value = manual.value = false;
  let success = false;
  try {
    if (String(import.meta.env.HARMONY) === "true") {
      await invoke("copy_lan_text", { text: props.code });
    } else await navigator.clipboard.writeText(props.code);
    success = true;
  } catch {
    if (!active) return false;
    // Older WebViews can lack the Clipboard API. Keep the visible code selectable.
    input.value?.focus();
    input.value?.select();
    try { success = document.execCommand("copy"); } catch { /* Use the system copy menu. */ }
  }
  if (!active) return false;
  copied.value = success;
  manual.value = !success;
  notice.value = success ? "验证码已复制，可打开授权页粘贴。" : "无法自动复制，验证码已选中。请使用系统菜单复制，再打开授权页。";
  return success;
}

async function copy() {
  if (working.value || props.disabled) return;
  working.value = true;
  try { await copyCode(); }
  finally { working.value = false; }
}

async function open() {
  if (working.value || props.disabled) return;
  working.value = true;
  try {
    if (!copied.value && !manual.value && !await copyCode()) return;
    if (!active || props.disabled) return;
    await invoke("open_browser", { address: urls[props.provider] });
    notice.value = "请粘贴验证码，核对账号及权限并完成授权，然后退出浏览器返回本页。";
  } catch {
    notice.value = "无法打开应用内浏览器，请重试。";
  } finally {
    working.value = false;
  }
}
</script>

<template>
  <div class="device-authorization">
    <p>请先复制验证码，再打开应用内浏览器，登录要授权的账号，粘贴验证码并确认权限。</p>
    <div class="code-row">
      <input ref="input" :value="code" readonly aria-label="设备授权码" autocomplete="off" spellcheck="false" />
      <button type="button" :disabled="working || disabled" @click="copy"><Copy :size="16" aria-hidden="true" />复制验证码</button>
    </div>
    <button type="button" class="primary" :disabled="working || disabled" @click="open">
      {{ manual ? "已复制，打开授权页" : copied ? "打开应用内授权页" : "复制验证码并打开授权页" }}
      <ArrowUpRight :size="16" aria-hidden="true" />
    </button>
    <small role="status">{{ notice }}</small>
  </div>
</template>

<style scoped>
.device-authorization { display: grid; gap: 10px; min-width: 0; }
.device-authorization p { margin: 0; color: var(--muted-foreground); }
.code-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.code-row input { flex: 1; min-width: 0; font-weight: 600; letter-spacing: .04em; }
.code-row button { flex: none; }
.device-authorization small:empty { display: none; }
</style>
