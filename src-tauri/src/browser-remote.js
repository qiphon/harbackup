(key => {
  // Returning false lets the original WebView handle editing, media and scrolling.
  if (document.fullscreenElement || window.__autoBackupVideo?.isFullscreen()) return false;
  const root = document.querySelector("dialog[open], [role=dialog][aria-modal=true]") || document;
  const candidates = root.querySelectorAll(
    "a[href],button,input,textarea,select,summary,[tabindex],[contenteditable],audio[controls],video[controls],[role=button],[role=tab],[onclick]"
  );
  const items = Array.from(candidates).filter(el => {
    if (!(el instanceof HTMLElement) || el.matches(":disabled,input[type=hidden]") ||
        el.closest('[inert],[hidden],[aria-hidden=true],[aria-disabled=true]')) return false;
    if (el.tabIndex < 0 && el.hasAttribute("tabindex") && el !== document.activeElement) return false;
    if (getComputedStyle(el).visibility !== "visible") return false;
    return Array.from(el.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
  });
  const towardMenu = key === "ArrowRight" && root === document;
  if (!items.length) return towardMenu ? "menu" : false;
  const order = el => el.tabIndex > 0 ? el.tabIndex : Infinity;
  items.sort((a,b) => order(a) - order(b));
  const active = document.activeElement;
  const index = items.indexOf(active);
  if (index >= 0) {
    if (active.isContentEditable) return false;
    if (key === "Enter") {
      if (active.matches("input,select,textarea,video,audio")) return false;
      active.click();
      return true;
    }
    if (active.matches("input,textarea") && !active.readOnly) {
      const {selectionStart:start, selectionEnd:end, value} = active;
      if (key === "ArrowLeft" && (start > 0 || active.type === "range") ||
          key === "ArrowRight" && ((end !== null && end < value.length) || active.type === "range") ||
          active.matches("textarea") && (key === "ArrowUp" ? value.slice(0,start).includes("\n") :
            key === "ArrowDown" && value.slice(end).includes("\n"))) return false;
    }
  }
  const horizontal = key === "ArrowLeft" || key === "ArrowRight";
  const step = key === "ArrowLeft" || key === "ArrowUp" ? -1 : 1;
  let target;
  if (index >= 0) {
    const from = active.getBoundingClientRect();
    let best = Infinity;
    for (const el of items) {
      if (el === active) continue;
      const to = el.getBoundingClientRect();
      const dx = (to.left + to.right - from.left - from.right) / 2;
      const dy = (to.top + to.bottom - from.top - from.bottom) / 2;
      const distance = step * (horizontal ? dx : dy);
      if (distance <= 0) continue;
      const cross = horizontal ? Math.abs(dy) : Math.abs(dx);
      const score = distance + cross * 2;
      if (score < best) { best = score; target = el; }
    }
  }
  // TVs without a menu key can reach the floating control from the page's right edge.
  if (!target && towardMenu && index >= 0) return "menu";
  // With no spatial neighbour, follow the page's tab order and wrap.
  target = target || items[index < 0 ? (step < 0 ? items.length - 1 : 0)
    : (index + step + items.length) % items.length];
  if (active === target) return false;
  const temporary = target.tabIndex < 0 && !target.hasAttribute("tabindex");
  if (temporary) target.tabIndex = -1;
  target.focus({preventScroll:true});
  if (document.activeElement !== target) {
    if (temporary) target.removeAttribute("tabindex");
    return false;
  }
  target.scrollIntoView({block:"nearest",inline:"nearest"});
  const style = target.style;
  const outline = style.getPropertyValue("outline");
  const priority = style.getPropertyPriority("outline");
  style.setProperty("outline", "3px solid #1685ff", "important");
  target.addEventListener("blur", () => {
    style.setProperty("outline", outline, priority);
    if (temporary) target.removeAttribute("tabindex");
  }, {once:true});
  return true;
})
