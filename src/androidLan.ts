import { invoke } from "./diagnostics";
import { previewable } from "./lanPhoto";

// ArkWeb can identify as Android, but uses the native file selector behind HTML inputs.
export const androidPicker = String(import.meta.env.HARMONY) !== "true" && /Android/i.test(navigator.userAgent);
export type DocumentFile = { id: string; name: string; size: number; preview?: File };
export type Choice = DocumentFile | File;
export function photo(file: Choice) { return "id" in file ? file.preview : file; }

export async function pickDocuments(images = false) {
  const { items } = await invoke<{ items: DocumentFile[] }>("pick_lan_files", { images });
  if (items.some(item => item.size < 0 || item.size > 10 * 1024 ** 3))
    throw "请选择大小明确且不超过 10 GiB 的文件。";
  return items;
}

// Previews are optional and bounded. Native sends never depend on reading
// the preview or retaining a File in the WebView.
export async function previews(items: Choice[]) {
  let budget = 32 * 1024 ** 2;
  for (const item of items) {
    if (!("id" in item) || item.preview || item.size > budget || !previewable(item.name, item.size)) continue;
    budget -= item.size;
    try {
      const data = await invoke<ArrayBuffer>("preview_lan_file", { id: item.id });
      if (data.byteLength === item.size) item.preview = new File([data], item.name);
    } catch { /* The file can still be sent without a preview. */ }
  }
}

type Update = { index: number; bytes: number; sent?: string };
export function androidSender() {
  let current = "";
  return {
    cancel() {
      if (current) void invoke("cancel_lan_files", { id: current }).catch(() => {});
    },
    async send(kind: "peer" | "room" | "web" | "photos" | "files", link: string, items: DocumentFile[], update: (value: Update) => void) {
      const { Channel } = await import("@tauri-apps/api/core");
      const updates = new Channel<Update>();
      const id = current = items[0].id;
      const sent = new Set<number>();
      updates.onmessage = value => {
        if (current !== id || sent.has(value.index)) return;
        if (value.sent) sent.add(value.index);
        update(value);
      };
      try {
        const ids = await invoke<string[]>("send_lan_files", {
          kind, link, items: items.map(({ id, name, size }) => ({ id, name, size })), updates,
        });
        // Events can be delayed until unlock. The command result is authoritative.
        ids.forEach((sent, index) => updates.onmessage({ index, bytes: items[index].size, sent }));
      } finally {
        current = "";
      }
    }
  };
}
