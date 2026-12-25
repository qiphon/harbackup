import { invoke } from "./diagnostics";

export async function copyLanText(text: string) {
  if (String(import.meta.env.HARMONY) === "true" || ("__TAURI_INTERNALS__" in window &&
      (document.documentElement.classList.contains("tv") || /Android/i.test(navigator.userAgent)))) {
    try {
      await invoke("copy_lan_text", { text });
      return;
    } catch { /* Some TV firmware disables the native clipboard. */ }
  }
  await navigator.clipboard.writeText(text);
}
