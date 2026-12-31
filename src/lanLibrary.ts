import { invoke } from "./diagnostics";
import { readChunk } from "./operationLog";

export type Kind = "photos" | "files";
export type Item = {
  id:string; name:string; bytes:number; folder?:boolean; video?:boolean; thumbnail?:boolean;
  persistent?:boolean;
};
export type Page = {items:Item[]; next:number|null};
export type Catalog = { mobile?:boolean; persistent?:boolean; revision:number; photos:Item[] | null; files:Item[] | null };

export async function publishFile(link: string, kind: Kind, file: File, current: () => boolean) {
  const id = await invoke<string>("library_file_start", { link, kind, name:file.name, size:file.size });
  let complete = false;
  try {
    let offset = 0;
    while (offset < file.size && current()) {
      const data = await readChunk(file, offset, 256 * 1024, "peer");
      if (!current()) return;
      await invoke("library_file_chunk", data, {
        headers: { "x-file-id":id, "x-file-offset":String(offset) },
      });
      offset += data.byteLength;
    }
    if (!current()) return;
    await invoke("library_file_finish", { id, cancel:false });
    complete = true;
  } finally {
    if (!complete) await invoke("library_file_finish", { id, cancel:true }).catch(() => {});
  }
}
