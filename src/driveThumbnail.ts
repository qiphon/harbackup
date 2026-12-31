import { invoke } from "./diagnostics";

// Share requests between the list and preview strip only while a thumbnail is visible.
const active = new Map<string, { users: number; result: Promise<string> }>();
const waiting: { key: string; start: () => void }[] = [];
let running = 0;

async function loadThumbnail(directory: string, id: string, key: string, priority: boolean) {
  if (running >= 3) await new Promise<void>(start => {
    if (priority) waiting.unshift({key, start});
    else waiting.push({key, start});
  });
  running++;
  try {
    if (!active.has(key)) return "";
    const bytes = await invoke<ArrayBuffer | number[]>("drive_thumbnail", { directory, id });
    // Mobile bridges may return a JSON byte array instead of an ArrayBuffer.
    if (!bytes) return "";
    const data = new Uint8Array(bytes);
    if (!data.length) return "";
    const type = ({255:"jpeg",137:"png",71:"gif",82:"webp"} as Record<number,string>)[data[0]];
    if (!type) return "";
    return await new Promise<string>(resolve => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => resolve("");
      reader.readAsDataURL(new Blob([data], { type: "image/" + type }));
    });
  } catch { return ""; }
  finally { running--; waiting.shift()?.start(); }
}

export function acquireThumbnail(directory: string, id: string, priority = false) {
  const key = JSON.stringify([directory, id]);
  let task = active.get(key);
  if (priority && task) {
    const index = waiting.findIndex(item => item.key === key);
    if (index > 0) waiting.unshift(...waiting.splice(index, 1));
  }
  if (!task) {
    task = { users: 0, result: Promise.resolve().then(() => loadThumbnail(directory, id, key, priority)) };
    active.set(key, task);
  }
  task.users++;
  return {
    result: task.result,
    release() { if (--task.users === 0) active.delete(key); },
  };
}
