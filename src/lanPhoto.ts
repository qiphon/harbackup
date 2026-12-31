import { shallowReactive } from "vue";
import { invoke } from "./diagnostics";
import { isPhoto } from "./photo";

export function previewable(name: string, bytes: number) {
  return bytes > 0 && bytes <= 20 * 1024 ** 2 && isPhoto(name);
}

// Sent files are not in the received-file archive. Keep the File itself only
// for this chat or browser session. Filenames are not unique transfer IDs.
export function useSentPhotos() {
  const photos = shallowReactive(new Map<string, File>());
  function remember(id: string, file: File) {
    if (!previewable(file.name, file.size)) return;
    photos.set(id, file);
    let total = 0;
    for (const image of photos.values()) total += image.size;
    for (const [key, image] of photos) {
      if (total <= 80 * 1024 ** 2 && photos.size <= 100) break;
      photos.delete(key);
      total -= image.size;
    }
  }
  return { photos, remember };
}

// A chat and the transfer archive can display the same image simultaneously.
// Coalesce their reads, skip stale queued rows and retain no completed buffers.
const pending = new Map<string, { result: Promise<ArrayBuffer | undefined>; wanted: (() => boolean)[] }>();
const waiting: (() => void)[] = [];
let readers = 0;

async function readPhoto(key: string, id: string, wanted: (() => boolean)[], link?: string, thumbnail = false) {
  if (readers < 2) readers++;
  else await new Promise<void>(resume => waiting.push(resume));
  try {
    if (!wanted.some(visible => visible())) return;
    return link ? await invoke<ArrayBuffer>("lan_library_preview", { link, id, ...(thumbnail ? {thumbnail:true} : {}) })
      : await invoke<ArrayBuffer>("lan_image_preview", { id });
  } finally {
    pending.delete(key);
    const next = waiting.shift();
    if (next) next();
    else readers--;
  }
}

export function receivedPhoto(id: string, visible: () => boolean, link?: string, thumbnail = false) {
  const key = JSON.stringify([link, id, thumbnail]);
  const current = pending.get(key);
  if (current) {
    current.wanted.push(visible);
    return current.result;
  }
  const wanted = [visible];
  const result = Promise.resolve().then(() => readPhoto(key, id, wanted, link, thumbnail));
  pending.set(key, { result, wanted });
  return result;
}
