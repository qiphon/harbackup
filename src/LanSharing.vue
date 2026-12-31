<script setup lang="ts">
import LanPhoto from "./LanPhoto.vue";
import { useSentPhotos } from "./lanPhoto";
import LanCamera from "./LanCamera.vue";
import { Cctv, Network, History, Globe, QrCode, ScanLine, Cable, Unplug, Monitor, MessageCircle, Clipboard, ExternalLink, Keyboard } from "@lucide/vue";
import FeaturePanel from "./FeaturePanel.vue";
import InlineDetails from "./InlineDetails.vue";
import { QrcodeSvg } from "qrcode.vue";
import { manualEndpoint, parsePairCode } from "./lanPairing";
import BrowserFiles from "./BrowserFiles.vue";
import BrowserCast from "./BrowserCast.vue";
import ScreenCast from "./ScreenCast.vue";
import HarmonyInput from "./HarmonyInput.vue";
const harmony = String(import.meta.env.HARMONY) === "true";
import LanInput from "./LanInput.vue";
import MouseShare from "./MouseShare.vue";
import type { InputPreferences } from "./sharedInput";
import LanChat from "./LanChat.vue";
import LanLibrary from "./LanLibrary.vue";
import { copyLanText } from "./lanClipboard";
import { invoke } from "./diagnostics";
import { record } from "./operationLog";
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";

type Known = { name: string; ip: string };
type Device = { name: string; ip: string; port: number };
type Connection = { name: string; link: string };
type Snapshot = {
  resume_available?: boolean; resume?: boolean;
  browser_code?: string;
  browser_cast?: string;
  browser_entries?: {sender:string; text:string; file?: {id:string; name:string; bytes:number} | null}[];
  interfaces?: { name: string; ip: string }[]; network_changed?: boolean;
  known?: Known[];
  auto_paired?: Device[];
  // A sender-only bridge cannot grant global keyboard or pointer access.
  input_sender_only?: boolean;
  input_preferences?: InputPreferences;
  keyboard_request?: string | null;
  invitation?: Known & { id: string; auto_pair?: boolean };
  enabled: boolean; name: string | null; pin: string | null; devices: Device[];
  address?: string; scanner?: boolean; reconnecting?: string[];
  connections: Connection[]; clipboard: string | null; error: string | null;
};

const props = withDefaults(defineProps<{ settingsOpen?: boolean; syncStatus?: string; visible?: boolean; resumeNotice?: string; waiting?: boolean }>(), {visible:true});
const emit = defineEmits<{ configurationChanged: []; sharing:[enabled:boolean]; cancelResume:[]; inputState:[status:string] }>();
const snapshot = ref<Snapshot | null>(null);
const { photos, remember } = useSentPhotos();
watch(() => snapshot.value?.browser_code, () => photos.clear());
function published(id: string, file: File) {
  remember(id, file);
  void refresh().catch(() => {});
}
const name = ref("");
const localIp = ref("");
const device = ref<Device | null>(null);
const pin = ref("");
const manual = ref(false);
const address = ref("");
const qrVisible = ref(false);
let revision = 0;
const pairingForm = ref<HTMLFormElement | null>(null);
const peer = ref<Connection | null>(null);
const inputSharing = ref<{ panel?: HTMLElement; inUse: boolean }>();
const text = ref("");
const unread = ref(new Set<string>());
function selectPeer(link: string) {
  if (link === peer.value?.link) return;
  const target = snapshot.value?.connections.find(item => item.link === link);
  if (!target) return;
  text.value = "";
  peer.value = target;
}
async function openInputSharing(link: string) {
  selectPeer(link);
  await nextTick();
  const panel = inputSharing.value?.panel;
  if (!panel || peer.value?.link !== link) return;
  panel.dispatchEvent(new Event("reveal-panel", { bubbles: true }));
  await nextTick();
  panel.focus({ preventScroll: true });
  panel.scrollIntoView({ block: "start" });
}
async function openConversation(link: string) {
  selectPeer(link);
  await nextTick();
  const chat = document.querySelector<HTMLElement>('[data-lan-section="聊天记录"]');
  chat?.querySelector<HTMLButtonElement>('[data-expand-chat][aria-expanded="false"]')?.click();
  chat?.scrollIntoView?.({ block:"nearest" });
  chat?.querySelector("textarea")?.focus({preventScroll:true});
}
function markUnread(link: string, value: boolean) {
  if (value) unread.value.add(link);
  else unread.value.delete(link);
}
const busy = ref(false);
const problem = ref("");
const notice = ref("");
let timer: ReturnType<typeof setInterval> | undefined;

// A trusted device must remain revocable even if it ages out of recent history.
const historyItems = computed(() => {
  const items = [...(snapshot.value?.known ?? [])];
  for (const {name, ip} of snapshot.value?.auto_paired ?? []) {
    if (!items.some(d => d.ip === ip && d.name === name)) items.push({name, ip});
  }
  return items;
});
function matchDevice(saved: Known) {
  const candidates = snapshot.value?.devices.filter(d => d.name === saved.name) ?? [];
  return candidates.find(d => d.ip === saved.ip) ?? (candidates.length === 1 ? candidates[0] : undefined);
}

const waitingFor = ref("");
const requested = ref(new Set<string>());
const deviceKey = (d: Known) => JSON.stringify([d.ip, d.name]);
function enrolled(d: Known) {
  return snapshot.value?.auto_paired?.some(saved => deviceKey(saved) === deviceKey(d)) ?? false;
}
function checked(d: Known) {
  return enrolled(d) || requested.value.has(deviceKey(d));
}
function toggleAuto(d: Known) {
  const key = deviceKey(d);
  if (!checked(d)) {
    requested.value.add(key);
    return;
  }
  requested.value.delete(key);
  if (!enrolled(d)) return;
  void run(async () => {
    await invoke("disable_auto_pair", {device:{name:d.name, ip:d.ip}});
    notice.value = "已关闭与 " + d.name + " 的自动配对，当前连接不受影响。";
  });
}

async function requestPair(target?: Device) {
  if (!target || waitingFor.value) return;
  cancelPairing();
  waitingFor.value = target.name;
  problem.value = notice.value = "";
  try {
    const auto = checked(target);
    const saved = await invoke<boolean>("lan_sharing_connect", {
      device: target, pin: null, ...(auto ? {autoPair:true} : {}),
    });
    requested.value.delete(deviceKey(target));
    notice.value = saved ? "已开启自动配对。下次双方开启共享后将自动连接。"
      : auto ? "本次已连接，对方未开启自动配对或版本不支持。"
      : "已连接，可在下方选择共享内容。";
    await refresh();
  } catch (e) {
    problem.value = typeof e === "string" ? e : "配对失败，请尝试配对码。";
  } finally { waitingFor.value = ""; }
}
function answer(id: string, accept: boolean, auto = false) {
  void run(async () => {
    await invoke("lan_answer_pair", { id, accept, ...(auto ? {autoPair:true} : {}) });
    notice.value = accept ? "已同意，正在建立连接。" : "已拒绝配对。";
  });
}

function forget(saved: Known) {
  void run(async () => {
    await invoke("forget_lan_device", {device:saved});
    requested.value.delete(deviceKey(saved));
    notice.value = "已移除历史记录，不影响当前连接。";
  });
}

function cancelPairing() {
  device.value = null;
  manual.value = false;
  address.value = "";
  pin.value = "";
}

function beginPairing(target: Device | null, code = "") {
  cancelPairing();
  manual.value = !target;
  device.value = target;
  pin.value = code;
  qrVisible.value = false;
  problem.value = notice.value = "";
  void nextTick(() => {
    if (!code) pairingForm.value?.querySelector("input")?.focus();
  });
}

function checkTarget(target: Device) {
  const local = snapshot.value;
  if (target.ip + ":" + target.port === local?.address) throw "请选择另一台设备。";
  if (target.ip === local?.address?.split(":")[0] || local?.interfaces?.some(i => i.ip === target.ip))
    throw "两端 IP 相同。请在两端关闭共享，选择同一局域网内不同的 Wi-Fi 或有线地址，重新开启共享后再扫码。使用 VPN 时请允许局域网直连。";
}

function scan() {
  void run(async () => {
    const code = await invoke<string | true>("lan_scan_pair");
    // ArkWeb can open a browser-room QR directly. Only a pairing URI should
    // prefill the form, and neither kind of scan authorizes a connection.
    if (!code || code === true) return;
    cancelPairing();
    qrVisible.value = false;
    const scanned = parsePairCode(code);
    checkTarget(scanned.device);
    beginPairing(scanned.device, scanned.pin);
  });
}

function disconnect(connection: Connection) {
  void run(async () => {
    await invoke("lan_sharing_disconnect", { link: connection.link });
    notice.value = "已断开与 " + connection.name + " 的连接。";
  });
}

async function refresh(mutation = false) {
  const request = ++revision;
  const fresh = await invoke<Snapshot>("lan_sharing_status");
  if (request !== revision || (busy.value && !mutation)) return;
  if (fresh.pin !== snapshot.value?.pin) qrVisible.value = false;
  if (!fresh.interfaces?.some(i => i.ip === localIp.value)) localIp.value = "";
  if (fresh.network_changed || (snapshot.value?.enabled && fresh.address !== snapshot.value.address)) {
    qrVisible.value = false;
    cancelPairing();
  }
  if (fresh.name && (snapshot.value ? name.value === snapshot.value.name : !name.value)) name.value = fresh.name;
  if (snapshot.value && JSON.stringify(snapshot.value.known ?? []) !== JSON.stringify(fresh.known ?? []))
    emit("configurationChanged");
  const previous = snapshot.value;
  if (fresh.network_changed && !previous?.network_changed)
    record("lan_connection", "error", { step: "changed", reason: "offline" });
  if (fresh.reconnecting?.length && !previous?.reconnecting?.length)
    record("lan_connection", "retry", { step: "reconnecting" });
  if (previous?.connections.some(old => !fresh.connections.some(item => item.link === old.link)))
    record("lan_connection", "ok", { step: "disconnected" });
  if (fresh.connections.some(item => !previous?.connections.some(old => old.link === item.link)))
    record("lan_connection", "ok", { step: "connected" });
  const firstConnection = !snapshot.value?.connections.length && fresh.connections.length > 0;
  const restored = fresh.connections.find(c => fresh.input_preferences?.[c.link]);
  snapshot.value = fresh;
  if (fresh.enabled !== previous?.enabled) emit("sharing", fresh.enabled);
  for (const link of unread.value) {
    if (!fresh.connections.some(item => item.link === link)) unread.value.delete(link);
  }
  if (firstConnection) peer.value = restored ?? fresh.connections[0];
  else if (restored && !previous?.connections.some(c => c.link === restored.link) &&
    (!inputSharing.value?.inUse || !fresh.connections.some(c => c.link === peer.value?.link)))
    selectPeer(restored.link);
  if (peer.value) {
    peer.value = fresh.connections.find(item => item.link === peer.value?.link) ?? null;
    if (!peer.value) text.value = "";
  }
}

async function run(action: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  notice.value = "";
  problem.value = "";
  try {
    await action();
    await refresh(true);
  } catch (error) {
    problem.value = typeof error === "string" ? error : "操作未完成，请重试。";
    await refresh(true).catch(() => {});
  } finally {
    busy.value = false;
    if (pin.value && device.value && !problem.value)
      void nextTick(() => pairingForm.value?.querySelector<HTMLButtonElement>("button.primary")?.focus());
  }
}

function saveName() {
  void run(async () => {
    const value = name.value.trim();
    if (!value || new TextEncoder().encode(value).length > 96) {
      problem.value = "请输入有效的用户名，最多 96 字节。";
      return;
    }
    await invoke("restore_cloud_name", { name: value });
    name.value = value;
    notice.value = "用户名已保存到本机。";
    emit("configurationChanged");
  });
}

function changeStartup(event: Event) {
  const target = event.target as HTMLInputElement;
  const enabled = target.checked;
  target.checked = !!snapshot.value?.resume;
  void run(async () => { await invoke("set_lan_resume", { enabled }); });
}

function toggle() {
  void run(async () => {
    if (snapshot.value?.enabled) {
      await invoke("lan_sharing_stop");
      emit("cancelResume");
      requested.value.clear();
      cancelPairing();
      peer.value = null;
      text.value = "";
    } else {
      name.value = name.value.trim();
      // Keep the owner mounted even if the user switches tabs while starting.
      emit("sharing", true);
      try {
        await invoke("lan_sharing_start", { name: name.value, ...(localIp.value ? { localIp: localIp.value } : {}) });
      } catch (error) {
        emit("sharing", false);
        throw error;
      }
      emit("cancelResume");
      if (snapshot.value?.name !== name.value.trim()) emit("configurationChanged");
    }
  });
}

function cancelStartup() {
  void run(async () => {
    await invoke("lan_sharing_stop");
    emit("cancelResume");
  });
}

const browserUrl = computed(() => {
  const state = snapshot.value;
  return state?.address && state.browser_code
    ? `http://${state.address}/?code=${state.browser_code}`
    : "";
});
const browserText = ref("");
function browserRoom(send: boolean) {
  const value = browserText.value.trim();
  if (send && !value) return;
  void run(async () => {
    await invoke("browser_room", { text: send ? value : null });
    if (send) browserText.value = "";
  });
}

function connect() {
  void run(async () => {
    const target = manual.value ? manualEndpoint(address.value) : device.value;
    if (!target) return;
    checkTarget(target);
    const code = pin.value.replace(/[\s-]/g, "").toLowerCase();
    if (!/^[0-9a-f]{12}$/.test(code)) throw "请输入对方当前的 12 位配对码，仅含数字和字母 A–F。";
    await invoke("lan_sharing_connect", { device: target, pin: code });
    cancelPairing();
    notice.value = "已连接，可在下方选择共享内容。";
  });
}

function files(images: boolean) {
  void run(async () => { await invoke("lan_sharing_files", { link: peer.value?.link, images }); });
}

function send() {
  void run(async () => {
    const target = peer.value;
    if (!target) return;
    const value = text.value;
    await invoke("lan_sharing_clipboard", { link: target.link, text: value });
    notice.value = "文字已送达 " + target.name + "。";
    if (peer.value?.link === target.link && text.value === value) text.value = "";
  });
}

async function copyReceived() {
  try {
    await copyLanText(snapshot.value?.clipboard ?? "");
    notice.value = "已复制到本机剪贴板。";
  } catch {
    notice.value = "可选中文字后使用系统菜单复制。";
  }
}

watch(() => props.visible, visible => {
  if (visible && !busy.value) void refresh().catch(() => { problem.value = "暂时无法读取共享设置。"; });
  if (!visible) qrVisible.value = false;
});
onMounted(() => {
  void refresh().catch(() => { problem.value = "暂时无法读取共享设置。"; });
  timer = setInterval(() => {
    // A trusted desktop may reconnect after startup while the app is
    // minimized. Reconcile both new sessions and revoked grants in that case.
    const persistent = snapshot.value?.enabled && snapshot.value.input_preferences !== undefined;
    if (!busy.value && (!document.hidden || persistent)) void refresh().catch(() => {
      if (!busy.value && !problem.value) problem.value = "暂时无法获取设备状态，请检查局域网权限或重新开启共享。";
    });
  }, 1800);
});
onUnmounted(() => clearInterval(timer));
</script>

<template>
  <div class="sharing">
    <FeaturePanel name="lan-settings" data-lan-section="共享设置" label="附近设备与共享" :icon="Network"
      :note="snapshot?.enabled ? '共享开启' : '共享关闭'" hint="用户名与局域网发现">
      <form class="settings" @submit.prevent="toggle">
        <template v-if="!snapshot?.enabled && snapshot?.interfaces?.length">
          <label for="lan-interface">本机网络</label>
          <select id="lan-interface" v-model="localIp" :disabled="busy">
            <option value="">自动选择 · {{ snapshot.interfaces[0].ip }}</option>
            <option v-for="item in snapshot.interfaces" :key="item.ip" :value="item.ip">{{ item.name }} · {{ item.ip }}</option>
          </select>
          <small>两端都要开启共享。使用热点或多张网卡时，选择能访问对方的本机地址。</small>
        </template>
        <label for="lan-name">局域网用户名</label>
        <div class="controls">
          <input id="lan-name" v-model="name" :disabled="busy || snapshot?.enabled" maxlength="48"
            required placeholder="例如 Qiphon 的手机" autocomplete="off" />
          <button v-if="!snapshot?.enabled" type="button" :disabled="busy || !name.trim()" @click="saveName">保存用户名</button>
          <button :disabled="busy" :class="{ primary: !snapshot?.enabled }">
            {{ snapshot?.enabled ? "关闭共享" : "开启发现与共享" }}
          </button>
        </div>
        <small role="status">{{ syncStatus || "用户名会随配置备份到百度网盘。" }}</small>
        <label v-if="harmony && snapshot?.resume_available">
          <input type="checkbox" :checked="snapshot.resume" :disabled="busy" @change="changeStartup" />
          下次打开应用时，在当前网络恢复共享并重连已授权设备
        </label>
        <small v-if="resumeNotice && !snapshot?.enabled" role="status">{{ resumeNotice }}</small>
        <button v-if="waiting && !snapshot?.enabled" type="button" :disabled="busy" @click="cancelStartup">取消自动恢复</button>
      </form>
    </FeaturePanel>

    <FeaturePanel name="lan-camera" data-lan-section="局域网摄像头" label="局域网摄像头" :icon="Cctv"
      hint="搜索 ONVIF 设备或播放 RTSP 视频流" collapsed v-slot="{ expanded }">
      <LanCamera v-if="expanded && visible && !settingsOpen" :local-ip="snapshot?.address?.split(':')[0] || localIp" />
    </FeaturePanel>

    <div v-if="snapshot?.invitation" role="alert" class="pairing">
      <strong>{{ snapshot.invitation.name }}（{{ snapshot.invitation.ip }}）请求配对</strong>
      <p v-if="snapshot.invitation.auto_pair">对方希望以后自动配对。双方开启共享时可自动连接并互传文件和消息，可在「曾连接的设备」中关闭。</p>
      <p v-else>仅同意可信设备。配对后可互传文件和消息。</p>
      <div class="controls">
        <button :disabled="busy" @click="answer(snapshot.invitation.id, false)">拒绝</button>
        <template v-if="snapshot.invitation.auto_pair">
          <button :disabled="busy" @click="answer(snapshot.invitation.id, true)">仅本次</button>
          <button class="primary" :disabled="busy" @click="answer(snapshot.invitation.id, true, true)">同意并自动配对</button>
        </template>
        <button v-else class="primary" :disabled="busy" @click="answer(snapshot.invitation.id, true)">同意配对</button>
      </div>
    </div>
    <p v-if="requested.size && !waitingFor" role="status" class="pair-tip">点击「配对」并获得对方同意后，下次双方开启共享即可自动连接。配对凭据仅保存在本机。</p>
    <p v-if="waitingFor" role="status">等待 {{ waitingFor }} 确认，请对方打开局域网互传页面（45 秒内有效）。</p>
    <FeaturePanel v-if="snapshot && historyItems.length" name="lan-known" label="曾连接的设备"
      :icon="History" data-lan-section="曾连接的设备" :note="historyItems.length + ' 台'" collapsed>
      <small>开启共享后会查找历史设备。取消勾选可关闭自动配对。</small>
      <ul class="history">
        <li v-for="item in historyItems" :key="item.ip + '/' + item.name">
          <span>{{ item.name }} <small>{{ item.ip }} · {{ !snapshot.enabled ? "共享已关闭" : !matchDevice(item) ? "暂未发现" : matchDevice(item)?.ip === item.ip ? "已发现" : "发现同名设备" }}</small></span>
          <div class="controls">
            <template v-if="snapshot.enabled && matchDevice(item)">
              <button :disabled="busy || !!waitingFor" @click="requestPair(matchDevice(item))">配对</button>
            </template>
            <button v-else-if="snapshot.enabled" :disabled="busy" @click="beginPairing(null); address = item.ip">按 IP 连接</button>
            <label v-if="enrolled(item) || (snapshot.enabled && matchDevice(item))" class="auto-pair">
              <input type="checkbox" :aria-label="item.name + ' 自动配对'" :disabled="busy || !!waitingFor"
                :checked="checked(enrolled(item) ? item : matchDevice(item) ?? item)"
                @change="toggleAuto(enrolled(item) ? item : matchDevice(item) ?? item)" />
              自动配对
            </label>
            <button v-if="snapshot.enabled && matchDevice(item)" :disabled="busy || !!waitingFor" @click="beginPairing(matchDevice(item) ?? null)">配对码</button>
            <button :disabled="busy" @click="forget(item)">忘记</button>
          </div>
        </li>
      </ul>
    </FeaturePanel>
    <p v-if="snapshot?.network_changed" role="alert" class="error">原网络已断开。请关闭共享，选择新网络后重新开启，使用新地址和配对码连接。</p>
    <template v-else-if="snapshot?.enabled">
      <div class="local-endpoint">
        <strong>本机地址</strong><code>{{ snapshot.address }}</code>
      </div>
      <BrowserCast v-if="visible && snapshot.browser_cast" :key="snapshot.browser_cast" :source="snapshot.browser_cast" />
      <InlineDetails v-if="browserUrl" class="browser-room" data-lan-section="浏览器互传">
        <template #title><span class="panel-icon"><Globe :size="19" /></span>浏览器互传与投屏 · {{ snapshot.browser_entries?.length || 0 }} 条记录</template>
        <div class="qr">
          <QrcodeSvg :value="browserUrl" :size="212" :margin="4" role="img" aria-label="浏览器互传二维码" />
          <p>用手机相机扫码，或在浏览器打开以下链接自动连接</p>
          <code>{{ browserUrl }}</code>
        </div>
        <p>链接含访问码，仅分享给可信设备。重启共享后失效。</p>
        <p>用电脑浏览器打开上方链接，点击页面顶部的「投屏到 AutoBackup」。如下载了投屏页，请打开它并选择画面。收到画面后点击「观看投屏」。</p>
        <p>浏览器访问码 <code>{{ snapshot.browser_code }}</code></p>
        <small>仅限可信内网，HTTP 未加密。持码者可查看最近 100 条消息和文件。关闭共享后访问码失效，已接收文件保留。</small>
        <BrowserFiles :key="snapshot.browser_code" :code="snapshot.browser_code!" :disabled="busy" @published="published" />
        <button type="button" :disabled="busy" @click="browserRoom(false)">打开网页收发文件</button>
        <div class="room-feed">
          <p v-for="(entry, i) in snapshot.browser_entries?.slice().reverse()" :key="entry.file?.id ?? i">
            <LanPhoto v-if="entry.file" :name="entry.file.name" :bytes="entry.file.bytes" compact
              :source="entry.sender === 'AutoBackup' ? photos.get(entry.file.id) : entry.file.id" />
            <small>{{ entry.sender }}</small> {{ entry.file ? "文件 · " : "" }}{{ entry.text }}
          </p>
        </div>
        <form class="controls" @submit.prevent="browserRoom(true)">
          <input v-model="browserText" aria-label="浏览器房间消息" placeholder="发送给房间内所有人" maxlength="4096" :disabled="busy" />
          <button :disabled="busy || !browserText.trim()">发送消息</button>
        </form>
      </InlineDetails>
      <FeaturePanel name="lan-pair" label="设备配对" data-lan-section="设备配对" :icon="Cable"
        :pinned="manual || !!device || !!waitingFor" hint="扫码、手动连接或查找附近设备">
        <small>只需一端发起连接，输入另一端显示的配对码。成功后自动换码，请勿公开。</small>
        <output class="pair-code" aria-label="本机配对码">{{ snapshot.pin }}</output>
        <div class="controls connect-actions">
          <button v-if="snapshot.address" type="button" :aria-expanded="qrVisible" @click="qrVisible = !qrVisible">
            <QrCode :size="17" aria-hidden="true"/>{{ qrVisible ? "收起二维码" : "出示二维码" }}
          </button>
          <button v-if="snapshot.scanner" type="button" :disabled="busy" @click="scan">
            <ScanLine :size="17" aria-hidden="true"/>扫码连接
          </button>
          <button type="button" :disabled="busy" :aria-expanded="manual" @click="manual ? cancelPairing() : beginPairing(null)">
            <Cable :size="17" aria-hidden="true"/>手动连接
          </button>
        </div>
        <div v-if="qrVisible && snapshot.pin && snapshot.address" class="qr">
          <QrcodeSvg :value="`autobackup://pair/v1/${snapshot.address}/${snapshot.pin}`" :size="212" :margin="4"
            role="img" aria-label="本机一次性配对二维码" />
          <small>请在另一台手机的「局域网互传」中扫码连接。</small>
        </div>
        <h3 data-lan-section="附近设备">附近设备</h3>
        <p v-if="!snapshot.devices.length">跨网段请扫码或手动输入对方地址和端口。两端需开启共享，且网段间允许双向访问。</p>
        <ul v-else class="nearby-devices">
          <li v-for="entry in snapshot.devices" :key="`${entry.ip}:${entry.port}`">
            <span>{{ entry.name }} <small>{{ entry.ip }}:{{ entry.port }}</small></span>
            <div class="controls">
              <button :disabled="busy || !!waitingFor" type="button" @click="requestPair(entry)">配对</button>
              <label class="auto-pair">
                <input type="checkbox" :aria-label="entry.name + ' 自动配对'" :disabled="busy || !!waitingFor"
                  :checked="checked(entry)" @change="toggleAuto(entry)" />
                自动配对
              </label>
              <button :disabled="busy || !!waitingFor" type="button" aria-label="配对码连接" @click="beginPairing(entry)">连接</button>
            </div>
          </li>
        </ul>
        <form v-if="manual || device" ref="pairingForm" class="settings pairing" @submit.prevent="connect">
          <template v-if="manual">
            <label for="device-address">对方 IP 或 IP:端口</label>
            <input id="device-address" v-model="address" required maxlength="21" autocomplete="off" placeholder="192.168.1.20" />
            <small>跨网段可直接输入对方 IP。默认使用 TCP 45873，若对方显示其他端口，请一并填写。两端网络需允许双向访问。</small>
          </template>
          <label for="pair-code">{{ device?.name || "对方" }} 的配对码</label>
          <small v-if="device">{{ device.ip }}:{{ device.port }}</small>
          <div class="controls">
            <input id="pair-code" v-model="pin" required maxlength="32" placeholder="12 位配对码" autocomplete="off" autocapitalize="off" spellcheck="false" />
            <button class="primary" :disabled="busy">确认连接</button>
            <button type="button" :disabled="busy" @click="cancelPairing">取消</button>
          </div>
        </form>
        <p v-if="problem && (manual || device)" class="error" role="alert">{{ problem }}</p>
      </FeaturePanel>
      <FeaturePanel name="lan-connected" label="已连接" :icon="Monitor" data-lan-section="已连接"
        :note="unread.size ? '新消息' : snapshot.connections.length + ' 台'" hint="设备、聊天与文件共享">
        <template #default="{ expanded }">
          <div class="workspace">
            <p v-if="!snapshot.connections.length">完成配对后可以双向共享。</p>
            <div v-else class="desk">
              <ul class="contacts" aria-label="已连接设备">
                <li v-for="connection in snapshot.connections" :key="connection.link"
                  :class="{ chosen: peer?.link === connection.link }">
                  <button type="button" class="contact" :aria-pressed="peer?.link === connection.link"
                    @click="selectPeer(connection.link)">
                    <span class="avatar"><Monitor :size="18"/></span>
                    <span class="identity"><strong class="file-name" :title="connection.name">{{ connection.name }}</strong>
                      <small v-if="snapshot.reconnecting?.includes(connection.link)" role="status">正在重连…</small>
                      <small v-else><i aria-hidden="true" />在线</small>
                    </span>
                    <span v-if="unread.has(connection.link)" class="badge">新消息</span>
                  </button>
                  <div class="controls">
                    <button type="button" :aria-pressed="peer?.link === connection.link" @click="openConversation(connection.link)">
                      <MessageCircle :size="14"/>聊天与共享
                    </button>
                    <button v-if="inputSharing?.panel" type="button" :aria-label="connection.name + ' 键鼠共享'"
                      @click="openInputSharing(connection.link)">
                      <Keyboard :size="14"/>键鼠共享
                    </button>
                    <button type="button" :disabled="busy" :aria-label="'断开与' + connection.name + '的连接'" @click="disconnect(connection)">
                      <Unplug :size="14"/>断开
                    </button>
                  </div>
                </li>
              </ul>
              <div class="panes">
                <p v-if="!peer">请选择要聊天与共享的设备。</p>
                <LanLibrary v-if="peer" :key="'library-' + peer.link" :link="peer.link" :name="peer.name"
                  :visible="visible && expanded && !settingsOpen && !snapshot.reconnecting?.includes(peer.link)" />
                <LanChat v-for="connection in snapshot.connections" v-show="peer?.link === connection.link"
                  :key="connection.link" :link="connection.link" :name="connection.name" :active="peer?.link === connection.link" :visible="visible && expanded"
                  @unread="markUnread(connection.link, $event)" />
                <InlineDetails v-if="peer" class="paired" :key="peer.link">
                  <template #title><Clipboard :size="15"/>共享剪贴板文字</template>
                  <form class="settings" @submit.prevent="send">
                    <label for="share-text">发送给 {{ peer.name }}</label>
                    <textarea id="share-text" v-model="text" rows="2" required placeholder="粘贴要共享的文字"></textarea>
                    <button class="primary" :disabled="busy">发送文字</button>
                  </form>
                </InlineDetails>
                <InlineDetails v-if="peer" class="compatibility">
                  <template #title><ExternalLink :size="15"/>通过浏览器发送</template>
                  <div class="controls">
                    <button type="button" :disabled="busy" @click="files(true)">共享图片</button>
                    <button type="button" :disabled="busy" @click="files(false)">共享文件</button>
                  </div>
                </InlineDetails>
              </div>
            </div>
          </div>
        </template>
      </FeaturePanel>
      <!-- Re-pairing can replace the session link between polls, clearing the
           chat selection even though there are still connected devices. -->
      <LanInput v-if="!snapshot.input_sender_only && peer && visible && !settingsOpen && !snapshot.network_changed && !snapshot.reconnecting?.includes(peer.link)"
        :key="peer.link" :peer="peer" class="card" />
      <HarmonyInput v-if="snapshot.input_sender_only && snapshot.connections.length" ref="inputSharing" :peers="snapshot.connections"
        :active-link="peer?.link" :visible="visible && !settingsOpen && !snapshot.network_changed"
        :reconnecting="snapshot.reconnecting" @input-state="emit('inputState', $event)" @pick="selectPeer" />
      <MouseShare v-else-if="snapshot.connections.length" ref="inputSharing" :peers="snapshot.connections"
        :active-link="peer?.link" :visible="visible" :preferences="snapshot.input_preferences"
        :keyboard-request="snapshot.keyboard_request"
        @input-state="emit('inputState', $event)" @pick="selectPeer" />
      <ScreenCast v-if="visible && snapshot.connections.length" :peers="snapshot.connections" />
      <FeaturePanel v-if="snapshot.clipboard !== null" name="lan-clipboard" data-lan-section="剪贴板"
        label="收到的剪贴板文字" :icon="Clipboard">
        <textarea :value="snapshot.clipboard" readonly rows="3" aria-label="收到的剪贴板文字"></textarea>
        <button type="button" @click="copyReceived">复制到剪贴板</button>
      </FeaturePanel>
    </template>
    <p v-if="(problem && !manual && !device) || (!problem && snapshot?.error)" class="error" role="alert">{{ problem || snapshot?.error }}</p>
    <p v-if="notice" role="status">{{ notice }}</p>
  </div>
</template>

<style scoped>
.workspace { container-type:inline-size; min-width:0; }
.desk, .contacts, .panes { display:grid; gap:12px; min-width:0; grid-template-columns:minmax(0,1fr); align-content:start; }
.desk { align-items:start; }
.contacts { grid-template-columns:repeat(auto-fit,minmax(min(204px,100%),1fr)); gap:8px; }
.contacts li { padding:9px; border-radius:13px; border:1px solid var(--border); background:var(--muted); }
.contacts li.chosen { background:var(--accent); border-color:color-mix(in srgb,var(--primary) 48%,var(--border)); }
.contacts .contact { width:100%; padding:0; background:none; color:var(--foreground); border:0; text-align:left; box-shadow:none; justify-content:start; }
.contacts .contact[aria-pressed]:enabled:hover { background:transparent; color:var(--foreground); filter:none; }
.avatar { display:grid; place-items:center; width:35px; height:35px; flex:none; background:var(--card); border-radius:10px; color:var(--primary); }
.identity { min-width:0; flex:1; }
.identity small { font-weight:400; font-size:12px; }
.identity i { display:inline-block; width:7px; height:7px; margin-right:5px; border-radius:50%; background:var(--online); }
.badge { color:var(--primary-foreground); background:var(--primary); font-size:11px; border-radius:20px; padding:3px 6px; }
.contacts .controls { width:100%; gap:6px; }
.contacts .controls button { flex:auto; padding:6px; gap:4px; min-height:36px; font-size:13px; }
.workspace .inline-details { background:var(--muted); border-radius:var(--radius); padding:12px; }
.workspace .inline-details > :last-child { margin-top:10px; }
@container (min-width: 620px) {
  .desk { grid-template-columns:204px minmax(0,1fr); }
  .contacts { position:sticky; top:14px; max-height:calc(100vh - 100px); overflow:auto; }
}
@media (max-width:760px) { .contacts { position:static; } }
.auto-pair { display:inline-flex; align-items:center; gap:7px; padding:6px; min-height:40px; font-size:14px; cursor:pointer; }
.controls .auto-pair input { flex:none; accent-color:var(--primary); }
.auto-pair:has(:checked) { color:var(--primary); }
.pair-tip { background:var(--accent); color:var(--accent-foreground); padding:10px 12px; border-radius:var(--radius); font-size:14px; }
.history, .nearby-devices { container-type: inline-size; min-width: 0; }
.nearby-devices li > span { min-width:0; overflow-wrap:anywhere; }
.nearby-devices .controls { min-width:0; max-width:100%; gap:6px; }
.history li > span { flex: 1 1 180px; min-width: 0; }
.history small { display: block; }
.history li > span, .pairing, .sharing [role=status] { overflow-wrap: anywhere; }
.history .controls { min-width: 0; max-width: 100%; gap: 6px; }
@container (max-width: 470px) {
  .history li > span, .history .controls, .nearby-devices .controls { flex-basis: 100%; }
  .history button { flex: 1 1 68px; padding-inline: 6px; }
}
.browser-room { border:1px solid var(--border); background:var(--card); border-radius:calc(var(--radius) + 6px);
  box-shadow:var(--shadow); padding:10px var(--space); overflow-wrap:anywhere; }
.browser-room > * + * { display: block; margin-top: 10px; }
.browser-room > form.controls { display: flex; }
.browser-room > .qr { display: grid; grid-template-columns: minmax(0, 1fr); }
.browser-room code { user-select: all; }
.room-feed { max-height: 30vh; overflow: auto; white-space: pre-wrap; }
.room-feed p { padding: 6px 0; }
.controls, li { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
li { justify-content: space-between; }
.settings, .paired { display: grid; grid-template-columns: minmax(0,1fr); gap: 10px; }
.controls input { flex: 1 1 120px; }
li { padding-block: 10px; border-bottom: 1px solid var(--border); }
.local-endpoint { display: flex; gap: 8px; justify-content: space-between; align-items: center; flex-wrap: wrap; }
.local-endpoint code { user-select: all; font-size: 14px; }
.connect-actions button { flex: 1 1 auto; }
.qr { display: grid; justify-items: center; gap: 8px; text-align: center; }
.qr svg { max-width: 100%; height: auto; border-radius: var(--radius); }
.pairing { padding: 12px; border: 1px solid var(--border); border-radius: var(--radius); }
.pair-code { padding: 14px 4px; background: var(--accent); color: var(--accent-foreground); text-align: center; font: 600 clamp(18px, 5vw, 22px) monospace; letter-spacing: .14em; border-radius: var(--radius); }
</style>
