<script setup lang="ts">
const harmony = String(import.meta.env.HARMONY) === "true";
import { Cloud, PanelsTopLeft, Settings, Images, HardDrive, Network, Globe } from "@lucide/vue";
import FeaturePanel from "./FeaturePanel.vue";
import { invoke } from "./diagnostics";
import { record, reasonFor } from "./operationLog";
import { defaultHomepage, savedHomepage, saveHomepage } from "./homepage";
import { updateBookmarks } from "./bookmarks";
import { saveScopes, type ProfileResult } from "./profileSettings";
import { backupFolderName, backupFolderHint } from "./backupFolder";
import CloudRestore from "./CloudRestore.vue";
import LocalProfile from "./LocalProfile.vue";
import TvStartup from "./TvStartup.vue";
import WindowsAdmin from "./WindowsAdmin.vue";
import Drive from "./Drive.vue";
import DeviceAuthorization from "./DeviceAuthorization.vue";
import Help from "./Help.vue";
import SystemLog from "./SystemLog.vue";
import FileBackup from "./FileBackup.vue";
import TransferCenter from "./TransferCenter.vue";
import BackupPermissions from "./BackupPermissions.vue";
import LanTransfer from "./LanTransfer.vue";
import BackupScope from "./BackupScope.vue";
import { savedPreferences } from "./browserPreferences";
import { listen } from "@tauri-apps/api/event";
import BrowserTab from "./BrowserTab.vue";
import UpdatePrompt from "./UpdatePrompt.vue";
import { computed, nextTick, onErrorCaptured, onMounted, onUnmounted, ref, watch } from "vue";
import {
  ArrowUpRight, Check, CircleAlert, CloudUpload,
  Image, KeyRound, LoaderCircle, LockKeyhole, Video,
} from "@lucide/vue";

type AuthStatus = "idle" | "pending" | "connected";
type AuthSnapshot = { recovery?: string; status: AuthStatus; error: string | null; user_code: string | null; saved_app_key: string | null };

const status = ref<AuthStatus>("idle");
const macFolders = ref(false);
const buildNumber = import.meta.env.VITE_BUILD_NUMBER;
const settingsOpen = ref(false);
const accountPanel = ref<InstanceType<typeof FeaturePanel>>();
function connectDrive() {
  settingsOpen.value = true;
  accountPanel.value?.reveal();
  nextTick(() => accountPanel.value?.$el.scrollIntoView?.({ block: "nearest" }));
}
watch(settingsOpen, open => {
  if (open && document.scrollingElement) document.scrollingElement.scrollTop = 0;
}, { flush: "post" });
const homeDraft = ref(savedHomepage() ?? defaultHomepage);
const homeNotice = ref("");
const homeInvalid = ref(false);
function refreshHome() {
  homeDraft.value = savedHomepage() ?? defaultHomepage;
  homeNotice.value = "";
  homeInvalid.value = false;
}
watch(settingsOpen, open => { if (open) refreshHome(); });
onMounted(() => window.addEventListener("homepage-changed", refreshHome));
onUnmounted(() => window.removeEventListener("homepage-changed", refreshHome));
function saveHome(value: string) {
  try {
    saveHomepage(value);
    homeNotice.value = "首页已保存到本机。";
    if (status.value === "connected") void backupConfiguration();
  } catch {
    homeInvalid.value = true;
    homeNotice.value = "无法保存首页，请检查本机存储并输入不含账号密码的 HTTP 或 HTTPS 网址。";
  }
}
const browserTab = ref<InstanceType<typeof BrowserTab>>();
async function harmonyTools(event: Event) {
  const address = (event as CustomEvent<string>).detail;
  if (!/^(https?:\/\/|magnet:\?)/i.test(address)) return;
  settingsOpen.value = false;
  page.value = "browser";
  await nextTick();
  browserTab.value?.showTools(address);
}
let stopTools: Promise<() => void> | undefined;
let stopBrowserClosed: Promise<() => void> | undefined;
onMounted(() => {
  if (harmony) window.addEventListener("harmony-browser-tools", harmonyTools);
  if ("__TAURI_INTERNALS__" in window) {
    stopBrowserClosed = listen("browser-closed", () => browserTab.value?.refreshHomeBookmarks())
      .catch(() => () => {});
    stopTools = listen<string>("browser-tools", async ({payload}) => {
      settingsOpen.value = false;
      page.value = "browser";
      await nextTick();
      browserTab.value?.showTools(payload);
    }).catch(() => () => {});
  }
});
onUnmounted(() => {
  window.removeEventListener("harmony-browser-tools", harmonyTools);
  void stopTools?.then(stop => stop());
  void stopBrowserClosed?.then(stop => stop());
});
async function openBrowserTab() {
  settingsOpen.value = false;
  page.value = "browser";
  await nextTick();
  await browserTab.value?.openWindow();
}

const page = ref<"backup" | "drive" | "lan" | "browser">("backup");
const persistentSharing = ref(false);
const sharing = ref(false);
const inputState = ref("");
const resumeNotice = ref("");
const waitingForLan = ref(false);
let resumeTimer: ReturnType<typeof setTimeout> | undefined;
let resumeAttempt = 0;
let resumeGeneration = 0;
function cancelResume() {
  resumeGeneration++;
  clearTimeout(resumeTimer);
  waitingForLan.value = false;
  resumeNotice.value = "";
}
async function resumeLan() {
  clearTimeout(resumeTimer);
  const id = ++resumeGeneration;
  try {
    const state = await invoke<string>("lan_resume");
    if (id !== resumeGeneration) return;
    if (state === "waiting") {
      waitingForLan.value = true;
      resumeNotice.value = "正在等待原局域网连接，网络就绪后将自动恢复共享。";
      resumeTimer = setTimeout(resumeLan, Math.min(30000, 1500 * 2 ** Math.min(5, resumeAttempt++)));
      return;
    }
    if (state === "active") sharing.value = true;
    cancelResume();
  } catch {
    if (id !== resumeGeneration) return;
    waitingForLan.value = false;
    resumeNotice.value = "局域网共享未能恢复，请检查网络和权限后重新开启。";
  }
}
function networkReady() {
  if (waitingForLan.value) void resumeLan();
}
watch(() => settingsOpen.value ? "settings" as const : page.value, step => {
  record("navigation", "ok", { step });
});
onErrorCaptured(error => {
  record("frontend", "error", { step:"vue", reason:reasonFor(error) });
});
const appKey = ref("");
const secretKey = ref("");
const recovery = ref<string>();
const savedAppKey = ref<string | null>(null);
let nextConnectedCheck = 0;
let restoringConnection = true;
const userCode = ref<string | null>(null);
let refreshing = false;
const busy = ref(false);
const errorMessage = ref("");
let statusTimer: ReturnType<typeof setInterval> | undefined;

const folderHint = "第一级填写「我的应用数据」下的应用名。可直接填 autobackup/aaa，备份时会自动创建缺少的目录。";
const folderStorageKey = "autobackup.baidu-app-folder";
const backupFolder = ref(localStorage.getItem(folderStorageKey) ?? "AutoBackup");
const savedBackupFolder = ref(backupFolder.value);
const backupRunning = ref(false);
const backupPath = ref("");
const backupError = ref("");
let backupRequested = false;
const lanBackupRequested = ref(false);
function backupLanName() {
  lanBackupRequested.value = status.value === "connected";
  void backupConfiguration();
}
const lanSyncStatus = computed(() => {
  if (status.value !== "connected") return "连接百度网盘后，可通过「备份配置」保存用户名。";
  if (!lanBackupRequested.value) return "用户名和历史设备变更时自动备份到百度网盘。";
  if (backupRunning.value) return "正在备份配置到百度网盘…";
  if (backupError.value) return backupError.value;
  if (backupPath.value) return "配置已备份到百度网盘。";
  return "用户名和历史设备变更时自动备份到百度网盘。";
});

async function manualBackup() {
  if (saveBackupFolder()) await backupConfiguration();
}
async function backupConfiguration() {
  if (status.value !== "connected") return;
  backupRequested = true;
  if (backupRunning.value) return;
  backupRunning.value = true;
  try {
    while (backupRequested && status.value === "connected") {
      backupRequested = false;
      backupPath.value = "";
      backupError.value = "";
      try {
        const bookmarks = await updateBookmarks();
        if (status.value !== "connected") break;
        const homepage = savedHomepage();
        const browser = savedPreferences();
        const path = await invoke<string>("backup_configuration", {
          folder: savedBackupFolder.value, bookmarks, ...(browser ? { browser } : {}), ...(homepage ? { homepage } : {}),
        });
        if (status.value === "connected") backupPath.value = path;
      } catch (error) {
        if (status.value === "connected") {
          backupError.value = typeof error === "string" ? error : "配置备份失败，请重试。";
        }
      }
    }
  } finally {
    backupRunning.value = false;
  }
}

function saveBackupFolder() {
  const folder = backupFolderName(backupFolder.value);
  if (!folder) {
    errorMessage.value = backupFolderHint;
    return false;
  }
  errorMessage.value = "";
  localStorage.setItem(folderStorageKey, folder);
  savedBackupFolder.value = folder;
  return true;
}

watch(status, (next) => {
  if (next === "connected") {
    if (!restoringConnection) void backupConfiguration();
  } else {
    lanBackupRequested.value = false;
    backupRequested = false;
    backupPath.value = "";
    backupError.value = "";
  }
}, { flush: "sync" });

async function run(action: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  errorMessage.value = "";
  try {
    await action();
  } catch (error) {
    errorMessage.value = typeof error === "string" ? error : "操作失败，请重试。";
  } finally {
    busy.value = false;
  }
}

async function start() {
  await run(async () => {
    if (!saveBackupFolder()) return;
    if (savedAppKey.value !== appKey.value.trim()) localStorage.removeItem("autobackup.pending-mode");
    try {
      await invoke("baidu_start_device_auth", {
        appKey: appKey.value,
        secretKey: secretKey.value,
      });
    } catch (error) {
      await refreshStatus();
      if (savedAppKey.value === appKey.value.trim()) secretKey.value = "";
      throw error;
    }
    secretKey.value = "";
    await refreshStatus();
  });
}

async function reset(forget = false) {
  await run(async () => {
    const clear = forget || status.value === "connected";
    await invoke("baidu_reset_auth", { forget: clear });
    if (clear) { appKey.value = ""; localStorage.removeItem("autobackup.pending-mode"); }
    secretKey.value = "";
    status.value = "idle";
    userCode.value = null;
    await refreshStatus();
  });
}

const profileRevision = ref(0);
const fileBusy = ref(false);
async function restoreProfile(profile: ProfileResult) {
  if (profile.scopes) saveScopes(profile.scopes);
  if (profile.mode && profile.mode !== "off") localStorage.setItem("autobackup.pending-mode", profile.mode);
  else localStorage.removeItem("autobackup.pending-mode");
  status.value = "idle";
  profileRevision.value++;
  backupPath.value = "";
  backupError.value = "";
  backupFolder.value = profile.folder;
  saveBackupFolder();
  secretKey.value = "";
  savedAppKey.value = null;
  page.value = "backup";
  restoringConnection = true;
  try { await run(refreshStatus); } finally { restoringConnection = false; }
}

async function refreshStatus() {
  const snapshot = await invoke<AuthSnapshot>("baidu_auth_status");
  const enteringIdle = status.value !== "idle" || savedAppKey.value !== snapshot.saved_app_key;
  status.value = snapshot.status;
  userCode.value = snapshot.user_code;
  savedAppKey.value = snapshot.saved_app_key;
  recovery.value = snapshot.recovery;
  errorMessage.value = snapshot.error ?? "";
  if (snapshot.status === "connected") {
    appKey.value = "";
    nextConnectedCheck = Date.now() + 30_000;
  } else if (snapshot.status === "idle" && enteringIdle && snapshot.saved_app_key) {
    appKey.value = snapshot.saved_app_key;
  }

}

const backupView = ref<InstanceType<typeof FileBackup>>();
const driveView = ref<InstanceType<typeof Drive>>();
const exitDialog = ref<HTMLDialogElement>();
const confirmingExit = ref(false);
const exitError = ref("");
async function requestExit() {
  if (confirmingExit.value) return;
  confirmingExit.value = true;
  exitError.value = "";
  await nextTick();
  exitDialog.value?.showModal?.();
}
function back(event: Event) {
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
  else if (confirmingExit.value) confirmingExit.value = false;
  else if (settingsOpen.value) settingsOpen.value = false;
  else if (!(page.value === "backup" ? backupView.value?.back() : driveView.value?.back())) return;
  event.preventDefault();
}
async function confirmExit() {
  record("lifecycle", "start", { step:"exit" });
  try { await invoke("plugin:app|exit", { code: 0 }); }
  catch { exitError.value = "无法退出，请重试。"; }
}
onMounted(() => {
  void invoke<string>("screen_platform").then(os => { persistentSharing.value = os === "windows" || os === "macos"; }).catch(() => {});
  void resumeLan();
  window.addEventListener("online", networkReady);
  void invoke<boolean>("supports_mac_folder_backup").then(value => { macFolders.value = !!value; });
  window.addEventListener("autobackup-back", back);
  window.addEventListener("autobackup-exit", requestExit);
  void run(async () => {
    try {
      await refreshStatus();
    } finally {
      restoringConnection = false;
    }
  });
  statusTimer = setInterval(async () => {
    if (busy.value || document.hidden || refreshing) return;
    if (status.value !== "pending" &&
        (status.value !== "connected" || Date.now() < nextConnectedCheck)) return;
    refreshing = true;
    try {
      if (userCode.value) await invoke("baidu_poll_device_auth");
      if (!busy.value) await refreshStatus();
    } catch {
      errorMessage.value = "无法读取授权状态，请重试。";
    } finally {
      refreshing = false;
    }
  }, 1000);
});
onUnmounted(() => {
  cancelResume();
  window.removeEventListener("online", networkReady);
  window.removeEventListener("autobackup-back", back);
  window.removeEventListener("autobackup-exit", requestExit);
  clearInterval(statusTimer);
});
</script>

<template>
  <div class="app-shell">
    <dialog v-if="confirmingExit" ref="exitDialog" class="card exit-dialog"
      aria-labelledby="exit-title" @cancel.prevent="confirmingExit = false">
      <h2 id="exit-title">退出 AutoBackup？</h2>
      <p>退出后，正在进行的播放和传输可能中断。</p>
      <p v-if="exitError" role="alert">{{ exitError }}</p>
      <div>
        <button autofocus @click="confirmingExit = false">取消</button>
        <button class="primary" @click="confirmExit">确认退出</button>
      </div>
    </dialog>
    <header class="topbar">
      <div class="brand">
        <span class="brand-icon"><CloudUpload :size="23" aria-hidden="true" /></span>
        <span>AutoBackup<small v-if="buildNumber">构建 #{{ buildNumber }}</small></span>
      </div>
      <p class="connection" role="status" :data-state="status">
        <span class="connection-dot"></span>
        网盘{{ status === "connected" ? "已连接" : status === "pending" ? "等待授权" : "未连接" }}
      </p>
      <button type="button" class="header-settings" aria-controls="settings-content"
        :aria-expanded="settingsOpen" @click="settingsOpen = !settingsOpen">
        <Settings :size="18" aria-hidden="true" />{{ settingsOpen ? "关闭设置" : "设置" }}
      </button>
    </header>

    <nav class="app-navigation" aria-label="应用功能">
      <button type="button" :aria-current="!settingsOpen && page === 'backup' ? 'page' : undefined" @click="settingsOpen = false; page = 'backup'"><Images :size="19" aria-hidden="true" />{{ (harmony || macFolders) ? "文件备份" : "相册备份" }}</button>
      <button type="button" :aria-current="!settingsOpen && page === 'drive' ? 'page' : undefined" @click="settingsOpen = false; page = 'drive'"><HardDrive :size="19" aria-hidden="true" />网盘</button>
      <button type="button" :aria-current="!settingsOpen && page === 'lan' ? 'page' : undefined" @click="settingsOpen = false; page = 'lan'"><Network :size="19" aria-hidden="true" />局域网互传</button>
      <button type="button" :aria-current="!settingsOpen && page === 'browser' ? 'page' : undefined" @click="openBrowserTab"><Globe :size="19" aria-hidden="true" />浏览器</button>
      <button type="button" class="settings-tab" aria-label="设置" :aria-expanded="settingsOpen"
        :aria-current="settingsOpen ? 'page' : undefined" aria-controls="settings-content"
        @click="settingsOpen = !settingsOpen">
        <Settings :size="19" aria-hidden="true" />设置
      </button>
    </nav>
    <button v-if="persistentSharing && inputState && (settingsOpen || page !== 'lan')" type="button"
      class="sharing-status" @click="settingsOpen = false; page = 'lan'">
      <Network :size="16" aria-hidden="true" />{{ inputState }} · 管理共享
    </button>
    <h1 v-if="settingsOpen" class="page-title">设置</h1>
    <UpdatePrompt :expanded="settingsOpen" @close="settingsOpen = false" />
    <div v-show="!settingsOpen" class="page">
      <template v-if="page === 'drive' && !settingsOpen">
        <Drive ref="driveView" v-if="status === 'connected'" :key="profileRevision" />
        <section v-else class="card welcome">
          <span class="symbol"><HardDrive :size="28" /></span>
          <h1>百度网盘</h1>
          <p>连接后即可浏览文件、预览照片和视频，或下载到本机。</p>
          <button data-variant="primary" @click="connectDrive">前往设置连接百度网盘<ArrowUpRight :size="17" /></button>
        </section>
      </template>
      <!-- The desktop control and clipboard leases belong to the sharing
           session. Switching pages must not unmount their owner. -->
      <LanTransfer :settings-open="settingsOpen || confirmingExit" v-if="page === 'lan' || (persistentSharing && sharing)" v-show="page === 'lan'"
        :visible="page === 'lan' && (!persistentSharing || !settingsOpen)" :sync-status="lanSyncStatus"
        :resume-notice="resumeNotice" :waiting="waitingForLan"
        @input-state="inputState = $event" @sharing="sharing = $event" @cancel-resume="cancelResume" @configuration-changed="backupLanName" />
      <BrowserTab ref="browserTab" @homepage-saved="backupConfiguration()" @preferences-saved="backupConfiguration()"
        :sync-status="backupRunning ? '正在备份配置…' : backupError || (backupPath ? '已备份到百度网盘。' : '')" :folder="savedBackupFolder" :connected="status === 'connected'" :key="profileRevision" v-if="page === 'browser'" />
      <main v-show="page === 'backup'" class="workspace">
        <section class="auth">
          <FileBackup ref="backupView" v-if="status === 'connected'" :key="profileRevision" :mac-folders="macFolders" :folder="savedBackupFolder" @working="fileBusy = $event" />
          <div v-else class="card welcome">
            <div class="file-stack" aria-hidden="true">
              <span><Image :size="28" /></span>
              <span><Video :size="28" /></span>
              <span><CloudUpload :size="36" /></span>
            </div>
            <h1>文件备份</h1>
            <p class="section-description">{{ harmony ? "连接百度网盘后，可手动上传或定时备份选中的文件夹和照片。" : macFolders ? "连接百度网盘后，即可选择 Mac 上的文件夹并开启自动备份。" : "连接百度网盘后，即可上传文件或开启每小时自动备份。" }}</p>
            <button data-variant="primary" @click="connectDrive">前往设置连接百度网盘<ArrowUpRight :size="17" /></button>
          </div>
          <TransferCenter v-if="harmony" :key="status + '-' + profileRevision" :visible="!settingsOpen && page === 'backup'" />
          <BackupPermissions v-if="harmony" picker-access :selection="backupView?.schedule"
            @manage="backupView?.manageAccess($event)" @connect="connectDrive" />
          <BackupPermissions v-else />
        </section>
      </main>
    </div>
    <main v-show="settingsOpen" id="settings-content" class="settings-stack" aria-label="应用设置">
      <FeaturePanel ref="accountPanel" name="account" :label="status === 'connected' ? '百度网盘与配置备份' : '百度网盘'" :icon="Cloud"
        hint="账号授权、备份目录和配置恢复"
        :note="status === 'connected' ? '已连接' : status === 'pending' ? '待授权' : '未连接'"
        :pinned="status === 'pending' || busy || !!errorMessage" :aria-busy="busy">
        <ol v-if="status !== 'connected'" class="steps" aria-label="连接步骤">
          <li :aria-current="status === 'idle' ? 'step' : undefined" :class="{ done: status !== 'idle' }">
            <span v-if="status === 'idle'">1</span><span v-else><Check :size="13" aria-hidden="true" /></span>
            应用配置
          </li>
          <li :aria-current="status === 'pending' ? 'step' : undefined">
            <span>2</span>
            账号授权
          </li>
        </ol>

        <template v-if="status === 'idle'">
          <h3 id="auth-heading">连接百度网盘</h3>
          <p class="section-description">输入在百度网盘开放平台创建的应用凭据。</p>
          <p v-if="recovery === 'restored' && savedAppKey" class="guidance" role="status">
            已自动恢复 App Key 和 Secret Key。密钥无需重填，请重新获取设备授权码。
          </p>
          <form class="auth-form" @submit.prevent="start">
            <label for="app-key">App Key</label>
            <div class="field">
              <KeyRound :size="18" class="field-icon" aria-hidden="true" />
              <input id="app-key" v-model="appKey" placeholder="输入 App Key" required
                autocomplete="off" autocapitalize="off" spellcheck="false" />
            </div>

            <label for="secret-key">Secret Key（明文输入）</label>
            <div class="field">
              <KeyRound :size="18" class="field-icon" aria-hidden="true" />
              <input id="secret-key" v-model="secretKey" type="text" inputmode="text" autocorrect="off"
                :placeholder="savedAppKey === appKey.trim() ? '已保存在本机，留空沿用' : '输入 Secret Key'"
                :required="savedAppKey !== appKey.trim()" autocomplete="off" autocapitalize="off" spellcheck="false" />
            </div>

            <label for="backup-folder">网盘备份目录</label>
            <div class="field">
              <input id="backup-folder" v-model.trim="backupFolder" required autocapitalize="off" spellcheck="false"
                aria-describedby="backup-folder-hint" />
            </div>
            <p id="backup-folder-hint" class="field-hint">{{ folderHint }}连接后会自动备份配置。</p>
            <BackupScope />

            <button class="primary" :disabled="busy">
              {{ busy ? "正在处理…" : "获取设备授权码" }}
              <LoaderCircle v-if="busy" class="spin" :size="19" aria-hidden="true" />
              <ArrowUpRight v-else :size="19" aria-hidden="true" />
            </button>
          </form>
          <button v-if="savedAppKey" class="secondary" type="button" :disabled="busy"
            @click="reset(true)">清除已保存的密钥</button>
        </template>

        <template v-else-if="status === 'pending'">
          <h3 id="auth-heading">完成百度授权</h3>
          <DeviceAuthorization v-if="userCode" :key="userCode" provider="baidu" :code="userCode" :disabled="busy" />
          <p v-if="userCode" class="section-description">授权完成后，退出浏览器返回本页，应用会自动检查授权状态。</p>
          <button class="secondary disconnect" type="button" :disabled="busy" @click="reset()">取消授权</button>
        </template>

        <template v-else>
          <CloudRestore :folder="savedBackupFolder" />
          <p class="section-description">授权已保存在本机，下次打开会自动恢复。</p>
          <div v-if="backupRunning || backupPath" role="status">
            <p v-if="backupRunning">正在上传配置备份…</p>
            <p v-else-if="backupPath">配置已备份到 {{ backupPath }}</p>
          </div>
          <p v-if="backupError" class="error" role="alert">{{ backupError }}</p>
          <form class="auth-form" @submit.prevent="manualBackup">
            <label for="connected-backup-folder">网盘备份目录</label>
            <div class="field">
              <input id="connected-backup-folder" v-model.trim="backupFolder" required :disabled="backupRunning || fileBusy"
                autocapitalize="off" spellcheck="false" aria-describedby="connected-backup-folder-hint" />
            </div>
            <p id="connected-backup-folder-hint" class="field-hint">{{ folderHint }}点「备份配置」保存，文件和相册备份也会使用此目录。</p>
            <BackupScope />
            <button class="secondary" :disabled="backupRunning || fileBusy" type="submit">备份配置</button>
          </form>
          <button class="secondary disconnect" type="button" :disabled="busy || fileBusy" @click="reset()">断开连接</button>
        </template>

        <div v-if="errorMessage" class="error" role="alert">
          <CircleAlert :size="18" aria-hidden="true" /><span>{{ errorMessage }}</span>
        </div>
        <p v-if="status !== 'connected'" class="session-note">
          <LockKeyhole :size="15" aria-hidden="true" />
          密钥和令牌保存在本机的系统凭据库中
        </p>
        <p v-if="recovery === 'saved'" class="field-hint">已保存同机恢复副本。重装恢复需要开启系统备份，并使用相同包名和签名。断开连接会清除副本。</p>
        <p v-else-if="recovery === 'temporary'" class="field-hint">当前为临时签名版。同机恢复需要开启系统备份并重装同一签名的安装包，换构建前请自行保留密钥。</p>
        <p v-else-if="recovery === 'unavailable'" class="field-hint">重装恢复不可用。请检查 Google Play 服务和系统备份，或手动输入密钥。</p>
        <p v-else-if="recovery === 'clear_failed'" class="error" role="alert">本机凭据已清除，但系统恢复副本未确认删除。请恢复 Google Play 服务后重启应用重试。</p>
      </FeaturePanel>
      <LocalProfile v-if="settingsOpen" :folder="savedBackupFolder"
        :can-export="status === 'connected' || !!savedAppKey" :pending="status === 'pending'"
        :blocked="busy || backupRunning || fileBusy"
        @restored="restoreProfile" />
      <TvStartup v-if="settingsOpen" />
      <WindowsAdmin v-if="settingsOpen" standalone />
      <FeaturePanel v-if="settingsOpen" class="home-settings" name="homepage" label="浏览器首页"
        :icon="PanelsTopLeft" hint="自定义启动网址或恢复默认首页" collapsed>
        <form class="auth-form" @submit.prevent="saveHome(homeDraft)">
          <label for="homepage-url">首页网址</label>
          <input id="homepage-url" v-model="homeDraft" required maxlength="4096" inputmode="url" autocapitalize="none"
            spellcheck="false" autocomplete="off" :aria-invalid="homeInvalid" aria-describedby="home-hint"
            @input="homeNotice = ''; homeInvalid = false" />
          <small id="home-hint">{{ status === 'connected' ? '保存后自动备份完整网址到百度网盘。' : '连接百度网盘后可通过「备份配置」备份完整网址。' }}请勿填写含私密信息的链接。</small>
          <div class="home-buttons">
            <button class="primary" type="submit">保存首页</button>
            <button type="button" @click="saveHome(defaultHomepage)">恢复默认首页</button>
          </div>
          <small v-if="homeNotice" :role="homeInvalid ? 'alert' : 'status'">{{ homeNotice }}
            {{ !homeInvalid && status === 'connected' ? (backupRunning ? '正在备份…' : backupError || (backupPath ? '已备份到百度网盘。' : '')) : '' }}
          </small>
        </form>
      </FeaturePanel>
      <SystemLog v-if="settingsOpen" />
      <Help v-if="settingsOpen" />
    </main>
  </div>
</template>

<style scoped>
.settings-stack { display: grid; gap: 14px; grid-template-columns: minmax(0, 1fr); }
.page-title { margin-bottom: 16px; }
.sharing-status { margin-bottom: 12px; max-width: 100%; white-space: normal; overflow-wrap: anywhere;
  background: var(--accent); color: var(--accent-foreground); }
.sharing-status svg { flex: none; }
.home-buttons { display: flex; flex-wrap: wrap; gap: 8px; }
.exit-dialog { width: min(90vw, 360px); margin: auto; color: var(--foreground); }
.exit-dialog::backdrop { background: rgb(0 0 0 / 50%); }
.exit-dialog p { margin-block: 12px 20px; }
.exit-dialog div { display: flex; justify-content: flex-end; gap: 10px; }
.app-shell {
  width: min(100%, 1040px);
  margin: auto;
  padding: max(16px, env(safe-area-inset-top)) max(16px, env(safe-area-inset-right))
    max(36px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left));
}
.topbar, .brand, .connection, .steps, .steps li, .session-note {
  display: flex; align-items: center; gap: 9px;
}
.topbar { padding-block: 6px 20px; flex-wrap: wrap; gap: 12px; }
.brand { margin-right: auto; font-size: 19px; font-weight: 700; letter-spacing: -.65px; }
.brand small { display: block; font-size: 11px; letter-spacing: 0; font-weight: 500; }
.brand-icon, .symbol, .steps span, .file-stack span { display: grid; place-items: center; }
.brand-icon { width: 38px; height: 38px; background: var(--primary); color: var(--primary-foreground); border-radius: 11px; }
.connection { gap: 6px; font-size: 12px; padding: 4px 9px; border-radius: 99px; background: var(--muted); }
.connection-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
.connection[data-state=connected], .symbol { background: var(--accent); color: var(--accent-foreground); }
.connection[data-state=pending] .connection-dot { background: #d68c12; }
.header-settings { background: transparent; border: none; box-shadow: none; }
.app-navigation {
  display: grid; grid-template-columns: repeat(5,minmax(0,1fr));
  padding: 5px; margin-bottom: 24px; gap: 3px; background: var(--card);
  border: 1px solid var(--border); box-shadow: var(--shadow); border-radius: 16px;
}
.app-navigation button { border: 0; background: transparent; box-shadow: none; color: var(--muted-foreground); padding: 7px 2px; }
.app-navigation button:hover { color: var(--foreground); }
.app-navigation button[aria-current] { color: var(--accent-foreground); background: var(--accent); font-weight: 650; }
.workspace { display: grid; grid-template-columns: minmax(0,1fr); }
.symbol { width: 58px; height: 58px; border-radius: 16px; }

.welcome { display: flex; flex-direction: column; align-items: center; gap: 12px; text-align: center; padding-block: clamp(40px,8vh,86px); }
.welcome p { max-width: 30em; text-wrap: balance; }
.welcome button { margin-top: 10px; padding-inline: 20px; }
.file-stack { position: relative; width: 142px; height: 88px; margin-bottom: 6px; }
.file-stack span {
  position: absolute; top: 12px; width: 62px; height: 66px; border-radius: 14px;
  background: var(--accent); color: var(--accent-foreground); border: 1px solid var(--border);
}
.file-stack span:first-child { left: 6px; transform: rotate(-17deg); }
.file-stack span:nth-child(2) { right: 6px; transform: rotate(17deg); }
.file-stack span:last-child { left: 38px; top: 0; width: 66px; color: var(--primary-foreground); background: var(--primary); border: 2px solid var(--card); box-shadow: 0 8px 12px #0002; }
.steps { padding: 0; margin: 0 0 4px; gap: 20px; color: var(--muted-foreground); font-size: 13px; }
.steps span { width: 24px; height: 24px; background: var(--muted); border-radius: 50%; }
.steps :is([aria-current],.done) span { background: var(--primary); color: var(--primary-foreground); }
.session-note { font-size: 13px; }
.disconnect { color: var(--destructive); }
@media (max-width: 700px) {
  .app-shell { padding-bottom: calc(96px + env(safe-area-inset-bottom)); }
  .app-navigation {
    position: fixed; inset: auto 0 0; z-index: 20; margin: 0;
    border-radius: 0; border-width: 1px 0 0; gap: 0; background: var(--card);
    padding: 6px 4px calc(6px + env(safe-area-inset-bottom));
  }
  .app-navigation button { flex-direction: column; font-size: 12px; gap: 4px; }
  .app-navigation button[aria-current] { background: var(--accent); color: var(--accent-foreground); box-shadow: none; }
  .topbar { gap: 6px; padding-block: 0 16px; }
  .brand { font-size: 17px; gap: 6px; }
  .brand-icon { width: 34px; height: 34px; }
  .header-settings { padding-inline: 6px; }
}
@media (max-width: 370px) {
  .brand { font-size: 15px; }
  .header-settings { font-size: 12px; padding-inline: 2px; gap: 4px; }
  .connection { padding-inline: 5px; font-size: 11px; }
  .app-navigation button { font-size: 11px; padding-inline: 0; }
}
</style>
