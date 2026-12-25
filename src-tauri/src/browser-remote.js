(step => {
  // Rebuild on every key press so SPA updates and modal changes take effect immediately.
  const root = document.querySelector("dialog[open]") || document;
  const candidates = root.querySelectorAll(
    "a[href],button,input,textarea,select,summary,[tabindex],[contenteditable],audio[controls],video[controls]"
  );
  const items = Array.from(candidates).filter(el => {
    if (!(el instanceof HTMLElement) || el.matches(":disabled,input[type=hidden]") ||
        el.closest('[inert],[hidden],[aria-hidden=true],[aria-disabled=true]')) return false;
    if (el.tabIndex < 0 && (el.hasAttribute("tabindex") ||
        !(el.matches("summary") || el.isContentEditable))) return false;
    if (getComputedStyle(el).visibility !== "visible") return false;
    return Array.from(el.getClientRects()).some(rect => rect.width > 0 && rect.height > 0);
  });
  // Positive tabindex values precede zero and native controls. Equal values retain DOM order.
  const order = el => el.tabIndex > 0 ? el.tabIndex : Infinity;
  items.sort((a,b) => order(a) - order(b));
  if (!items.length) return;
  const current = items.indexOf(document.activeElement);
  if (step === 0 && current >= 0) {
    items[current].click();
    return;
  }
  const index = current < 0 ? (step < 0 ? items.length - 1 : 0)
    : (current + step + items.length) % items.length;
  const target = items[index];
  target.focus({preventScroll:true});
  if (document.activeElement !== target) return;
  target.scrollIntoView({block:"nearest",inline:"nearest"});
  const style = target.style;
  const outline = style.getPropertyValue("outline");
  const priority = style.getPropertyPriority("outline");
  style.setProperty("outline", "3px solid #1685ff", "important");
  target.addEventListener("blur", () => {
    style.setProperty("outline", outline, priority);
  }, {once:true});
})
