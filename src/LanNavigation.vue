<script setup lang="ts">
import { television } from "./tvNavigation";
import { nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from "vue";
import {
  Cable, Cctv, FolderSync, ChevronDown, Clipboard, Download, Globe, History, ListTree, MessageCircle,
  Monitor, MousePointer2, Network, Radio, ScreenShare, Send, Settings, Upload
} from "@lucide/vue";

const icons: Record<string, typeof Settings> = {
  共享设置: Settings, 局域网摄像头: Cctv, 曾连接的设备: History, 浏览器互传: Globe, 设备配对: Cable,
  附近设备: Radio, 已连接: Monitor, 相册与文件: FolderSync, 聊天记录: MessageCircle, 键鼠共享: MousePointer2,
  屏幕投送: ScreenShare, 文件与文字: Send, 剪贴板: Clipboard, 接收文件: Download,
  发送文件: Upload, 传输记录: History
};
const content = ref<HTMLElement>();
const nav = ref<HTMLElement>();
const trigger = ref<HTMLButtonElement>();
const sections = shallowRef<HTMLElement[]>([]);
const active = ref("");
const expanded = ref(false);
const label = (el: HTMLElement) => el.dataset.lanSection!;
let changes: MutationObserver;
let resize: ResizeObserver | undefined;
let frame = 0;
let selectedAt: number | undefined;

function locate() {
  frame = 0;
  if (!sections.value.length || selectedAt === window.scrollY) return;
  selectedAt = undefined;
  const line = (trigger.value?.offsetHeight || 0) + 48;
  let current = sections.value[0];
  const last = sections.value[sections.value.length - 1];
  if (window.scrollY > 0 && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2) {
    current = last;
  } else {
    let top = -Infinity;
    for (const item of sections.value) {
      // A hidden target reports a top of zero, even when its panel is off screen.
      const container = item.closest<HTMLElement>("[data-panel]");
      const folded = container?.querySelector(":scope > .panel-title [aria-expanded=false]");
      const y = (container && folded ? container : item).getBoundingClientRect().top;
      if (y > line) break;
      if (y > top) { top = y; current = item; }
    }
  }
  active.value = label(current);
}
function queueLocate() {
  if (!frame) frame = requestAnimationFrame(locate);
}
function scan() {
  const items = Array.from(content.value!.querySelectorAll<HTMLElement>("[data-lan-section]"));
  if (items.length === sections.value.length && items.every((el,i) => el === sections.value[i])) return;
  sections.value = items;
  if (!items.some(el => label(el) === active.value)) selectedAt = undefined;
  locate();
}
function dismiss(event: Event) {
  if (!nav.value?.contains(event.target as Node)) expanded.value = false;
}
async function jump(item: HTMLElement) {
  expanded.value = false;
  item.dispatchEvent(new Event("reveal-panel", { bubbles: true }));
  if (item instanceof HTMLDetailsElement) item.open = true;
  if (label(item) === "聊天记录")
    item.querySelector<HTMLButtonElement>("[data-expand-chat][aria-expanded=false]")?.click();
  await nextTick();
  if (!content.value?.contains(item)) return;
  item.tabIndex = -1;
  item.focus({ preventScroll: true });
  item.scrollIntoView({ block: "start", behavior: "instant" });
  active.value = label(item);
  selectedAt = window.scrollY;
}
watch(active, () => {
  const menu = nav.value?.querySelector<HTMLElement>(".links");
  const button = menu?.querySelector<HTMLElement>("[aria-current]");
  if (!menu || !button || menu.contains(document.activeElement)) return;
  const top = button.offsetTop;
  if (top < menu.scrollTop) menu.scrollTop = top;
  else if (top + button.offsetHeight > menu.scrollTop + menu.clientHeight)
    menu.scrollTop = top + button.offsetHeight - menu.clientHeight;
}, { flush: "post" });

onMounted(() => {
  scan();
  changes = new MutationObserver(scan);
  changes.observe(content.value!, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-lan-section"] });
  if (typeof ResizeObserver !== "undefined") {
    resize = new ResizeObserver(queueLocate);
    resize.observe(content.value!);
  }
  window.addEventListener("scroll", queueLocate, { passive: true });
  document.addEventListener("pointerdown", dismiss);
  document.addEventListener("focusin", dismiss);
});
onUnmounted(() => {
  changes.disconnect();
  resize?.disconnect();
  if (frame) cancelAnimationFrame(frame);
  window.removeEventListener("scroll", queueLocate);
  document.removeEventListener("pointerdown", dismiss);
  document.removeEventListener("focusin", dismiss);
});
</script>

<template>
  <div class="lan-layout">
    <nav ref="nav" :class="{ television }" aria-label="共享页定位" @keydown.esc="expanded = false; trigger?.focus()">
      <div class="heading"><ListTree :size="16" aria-hidden="true" />快速定位</div>
      <button v-if="!television" ref="trigger" class="trigger" type="button" :aria-expanded="expanded" aria-controls="lan-links"
        @click="expanded = !expanded">
        <ListTree :size="18" aria-hidden="true" />快速定位 · {{ active }}<ChevronDown :size="16" aria-hidden="true" />
      </button>
      <div id="lan-links" class="links" :class="{ expanded }">
        <button v-for="item in sections" :key="label(item)" type="button"
          :aria-current="active === label(item) ? 'location' : undefined" @click="jump(item)">
          <component :is="icons[label(item)] || Network" :size="16" aria-hidden="true" />
          {{ label(item) }}
        </button>
      </div>
    </nav>
    <main ref="content" class="transfer"><slot /></main>
  </div>
</template>

<style scoped>
.lan-layout { display: grid; grid-template-columns: 158px minmax(0,1fr); gap: 18px; align-items: start; }
nav { position: sticky; top: max(12px, env(safe-area-inset-top)); padding: 6px; background: var(--card);
  border: 1px solid var(--border); border-radius: 14px; box-shadow: var(--shadow); }
.heading { display: flex; align-items: center; gap: 8px; padding: 10px; font-size: 13px; color: var(--muted-foreground); }
.links { position: relative; max-height: calc(100vh - 100px); overflow-y: auto; }
.links button { justify-content: flex-start; width: 100%; border: 0; box-shadow: none; padding: 8px 10px; gap: 9px; }
.links button[aria-current] { background: var(--primary); color: var(--primary-foreground); font-weight: 650; }
.links button svg { color:var(--primary); }
.links button[aria-current] svg { color:inherit; }
.links button:focus-visible { outline-offset: -3px; }
.trigger { display: none; }
.transfer :deep([data-lan-section]) { scroll-margin-top: max(18px, env(safe-area-inset-top)); }
@media (max-width: 760px) {
  .lan-layout { grid-template-columns: minmax(0,1fr); gap: 10px; }
  nav { justify-self: start; z-index: 10; padding: 0; }
  nav:not(.television) :is(.heading, .links) { display: none; }
  nav.television { position:static; justify-self:stretch; }
  .television .links { display:flex; flex-wrap:wrap; max-height:none; }
  .television .links button { width:auto; }
  .trigger { display: inline-flex; color: var(--primary); }
  .links.expanded { display: block; position: absolute; top: calc(100% + 5px); left: 0; width: 100%;
    max-height: min(55vh, calc(100vh - 176px)); padding: 5px; background: var(--card);
    border: 1px solid var(--border); border-radius: var(--radius); box-shadow: 0 8px 24px #0002; }
  .transfer :deep([data-lan-section]) { scroll-margin-top: calc(68px + env(safe-area-inset-top)); }
}
</style>
