import { invoke } from "./diagnostics";

export type Entry = { id: string; name: string; folder: boolean; size: number; archivedName?: string };
export type Listing = { items: Entry[]; more: boolean; offset: number };
export type DriveChange =
  | { action: "mkdir"; name: string }
  | { action: "delete"; file: Entry }
  | { action: "archive"; file: Entry }
  | { action: "restore"; file: Entry }
  | { action: "rename"; file: Entry; newName: string }
  | { action: "move"; file: Entry; destination: string }
  | { action: "copy"; file: Entry; destination: string; newName: string };

export function child(directory: string, name: string) {
  return (directory === "/" ? "" : directory) + "/" + name;
}

export function parent(directory: string) {
  return directory.slice(0, directory.lastIndexOf("/")) || "/";
}

export async function readPage(directory: string, previous?: Listing): Promise<Listing> {
  const offset = previous?.offset ?? 0;
  const page = await invoke<Omit<Listing, "offset">>("drive_list", { directory, offset });
  const merged = previous ? previous.items.concat(page.items) : page.items;
  return { items: [...new Map(merged.map(file => [file.id, file])).values()], more: page.more, offset: offset + 100 };
}

export function stemEnd(file: Entry) {
  const dot = file.name.lastIndexOf(".");
  return file.folder || dot <= 0 ? file.name.length : dot;
}

export function copyName(file: Entry, items: Entry[]) {
  const end = stemEnd(file);
  const stem = file.name.slice(0, end) + " - 副本";
  const extension = file.name.slice(end);
  const names = new Set(items.map(item => item.name));
  let name = stem + extension;
  for (let i = 2; names.has(name); i++) name = stem + " (" + i + ")" + extension;
  return name;
}

export function invalidName(name: string) {
  if (!name.trim() || name === "." || name === "..") return "请输入有效的名称。";
  if (name.trim() !== name) return "名称开头和结尾不能有空格。";
  if (/[\\/:*?"<>|\x00-\x1f\x7f-\x9f]/.test(name)) return '名称不能包含控制字符或 \\ / : * ? " < > |';
  return "";
}

export function applyChange(directory: string, change: DriveChange) {
  const { action } = change;
  if (action === "mkdir") return invoke("drive_manage", { request: { directory, action, name: change.name } });
  const { id, name, folder } = change.file;
  const source = { directory, id, name, folder: !!folder };
  if (action === "delete") return invoke("drive_delete", source);
  if (action === "archive") return invoke("drive_archive", source);
  if (action === "restore") return invoke("drive_restore", source);
  return invoke("drive_manage", { request: {
    ...source, action,
    ...(action !== "rename" && { destination: change.destination }),
    ...(action !== "move" && { newName: change.newName }),
  } });
}
