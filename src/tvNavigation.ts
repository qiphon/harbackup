import { ref } from "vue";

export const television = ref(false);

const controls = "video[controls], audio[controls], button, a[href], input, textarea, select, summary, [tabindex], [contenteditable=true]";

function visible(el: HTMLElement) {
  if ((el.tabIndex < 0 && !el.matches("summary:not([tabindex])")) || el.matches(":disabled") ||
      el.closest('[inert],[hidden],[aria-hidden=true],[aria-disabled=true]')) return false;
  const box = el.getBoundingClientRect();
  return box.width > 1 && box.height > 1 && getComputedStyle(el).visibility === "visible";
}

function moveTo(el: HTMLElement) {
  el.focus({ preventScroll: true });
  el.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function editing(el: HTMLElement, key: string) {
  if (el.isContentEditable || el.matches("video,audio")) return true;
  if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) || el.readOnly) return false;
  if (el.type === "range") return key === "ArrowLeft" || key === "ArrowRight";
  if (el.selectionStart === null || el.selectionEnd === null) return false;
  const { selectionStart: start, selectionEnd: end, value } = el;
  if (start !== end) return true;
  if (key === "ArrowLeft") return start > 0;
  if (key === "ArrowRight") return end < value.length;
  if (el instanceof HTMLTextAreaElement) {
    return key === "ArrowUp" ? value.slice(0, start).includes("\n") : value.slice(end).includes("\n");
  }
  return false;
}

const androidKeys: Record<number, string> = {
  19: "ArrowUp", 20: "ArrowDown", 21: "ArrowLeft", 22: "ArrowRight", 23: "DPadCenter"
};

export function navigateTv(event: KeyboardEvent) {
  if (document.fullscreenElement || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const key = event.key === "Unidentified" ? androidKeys[event.keyCode] : event.key;
  if (!["ArrowUp","ArrowDown","ArrowLeft","ArrowRight","Enter","DPadCenter","Select"].includes(key)) return;
  const root = document.querySelector('dialog[open], [role=dialog][aria-modal=true]') ?? document.querySelector(".app-shell");
  if (!root) return;
  const active = document.activeElement;
  const items = Array.from(root.querySelectorAll<HTMLElement>(controls)).filter(visible);
  if (!items.length) return;
  if (!(active instanceof HTMLElement) || !items.includes(active)) {
    event.preventDefault();
    moveTo(items.find(el => el.matches('[aria-current=page]')) ?? items[0]);
    return;
  }
  if (!key.startsWith("Arrow")) {
    if (active.matches('button,summary,a[href],input[type=checkbox],input[type=radio]')) {
      event.preventDefault();
      if (!event.repeat) active.click();
    }
    return;
  }
  if (editing(active, key)) return;
  event.preventDefault();
  const horizontal = key === "ArrowLeft" || key === "ArrowRight";
  const direction = key === "ArrowLeft" || key === "ArrowUp" ? -1 : 1;
  const log = active.closest('[role=log]');
  if (log && !horizontal) {
    const buttons = items.filter(el => log.contains(el));
    const sibling = buttons[buttons.indexOf(active) + direction];
    if (sibling) { moveTo(sibling); return; }
  }
  const from = (log ?? active).getBoundingClientRect();
  let best: HTMLElement | undefined;
  let score = Infinity;
  for (const el of items) {
    if (el === active) continue;
    const otherLog = el.closest('[role=log]');
    // Enter history at the latest message. Within it, step through messages in order.
    if (otherLog && (otherLog === log || el !== otherLog.querySelector(".bubble:last-child button"))) continue;
    const to = (otherLog ?? el).getBoundingClientRect();
    const gapX = Math.max(from.left - to.right, to.left - from.right, 0);
    const gapY = Math.max(from.top - to.bottom, to.top - from.bottom, 0);
    const dx = (to.left + to.right - from.left - from.right) / 2;
    const dy = (to.top + to.bottom - from.top - from.bottom) / 2;
    if (direction * (horizontal ? dx : dy) <= 0) continue;
    if (horizontal ? gapY > 0 : gapY === 0 && Math.abs(dy) < (from.height + to.height) / 2) continue;
    const cost = horizontal ? gapX + Math.abs(dy) : gapY + Math.min(gapX, 80) * 0.4 + Math.abs(dx) * 0.01;
    if (cost < score) { score = cost; best = el; }
  }
  if (best) moveTo(best);
}

export function enableTvNavigation() {
  television.value = true;
  document.documentElement.classList.add("tv");
  window.addEventListener("keydown", navigateTv);
  if (document.activeElement === document.body) {
    const current = document.querySelector<HTMLElement>('.app-navigation [aria-current=page]');
    if (current && visible(current)) moveTo(current);
  }
}
