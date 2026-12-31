import type { Player } from "@aimessoft/liberika-web";
import shim from "./decoderWorker.js?raw";

const local = "https://harbackup.invalid/";
const maxRead = 2 * 1024 * 1024;

// The reader in liberika requests at most 2 MiB. ArkWeb returns at most
// 1 MiB per response, so join partial ranges before returning to the worker.
export async function decoderRange(url: string, range: string, signal: AbortSignal) {
  const match = /^bytes=(\d+)-(\d+)$/.exec(range);
  if (!match || !/^https:\/\/harbackup\.invalid\/media\/[a-f0-9-]+$/i.test(url)) throw Error("Invalid media range");
  const first = Number(match[1]);
  const last = Number(match[2]);
  const length = last - first + 1;
  if (!Number.isSafeInteger(last) || length < 1 || length > maxRead) throw Error("Invalid media range");
  const buffer = new ArrayBuffer(length);
  let total = 0;
  for (let start = first; start <= last;) {
    const end = Math.min(last, start + 1024 * 1024 - 1);
    const res = await fetch(url, { headers:{ Range:"bytes=" + start + "-" + end }, signal,
      redirect:"error", credentials:"omit" });
    const parts = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get("Content-Range") ?? "");
    if (res.status !== 206 || !parts || Number(parts[1]) !== start || Number(parts[2]) !== end ||
        Number(parts[3]) <= last || (total && Number(parts[3]) !== total)) throw Error("Invalid Content-Range");
    total = Number(parts[3]);
    const bytes = await res.arrayBuffer();
    if (bytes.byteLength !== end - start + 1) throw Error("Incomplete media range");
    new Uint8Array(buffer).set(new Uint8Array(bytes), start - first);
    start = end + 1;
  }
  return { buffer, range: "bytes " + first + "-" + last + "/" + total };
}

async function wasm(name: string, signal: AbortSignal) {
  const res = await fetch(local + "decoder/" + name + ".wasm", {signal, redirect:"error", credentials:"omit"});
  if (res.status !== 200) throw Error("Missing decoder resource");
  return new Blob([await res.arrayBuffer()], {type:"application/wasm"});
}

export async function localDecoder(signal: AbortSignal) {
  // The bundler injects the compiled worker in the same module as the page.
  // The much larger WASM assets are loaded only for unsupported video codecs.
  const source = (globalThis as typeof globalThis & {harDecoder?:string}).harDecoder;
  if (!source) throw Error("Missing decoder worker");
  const [core,media] = await Promise.all([wasm("core",signal),wasm("media",signal)]);
  if (signal.aborted) throw Error("Cancelled");
  const coreURL = URL.createObjectURL(core);
  const mediaURL = URL.createObjectURL(media);
  const script = source.replace("__HAR_CORE_WASM__",coreURL).replace("__HAR_MEDIA_WASM__",mediaURL);
  const workerURL = URL.createObjectURL(new Blob([shim,";\n",script],{type:"text/javascript"}));
  return {
    workerURL,
    release() {
      for (const url of [workerURL,coreURL,mediaURL]) URL.revokeObjectURL(url);
    }
  };
}

export function serveDecoder(player: Player, url: string, signal: AbortSignal) {
  // liberika 0.3.9 exposes the backing worker at runtime. Keep its existing
  // message handler intact and reply on a private port for each read.
  const {worker} = player as Player & { worker: Worker };
  worker.addEventListener("message", async (event: MessageEvent) => {
    if (event.data?.type !== "decoder-range" || !event.ports[0]) return;
    const port = event.ports[0];
    try {
      const result = await decoderRange(url, event.data.range, signal);
      port.postMessage(result, [result.buffer]);
    } catch {
      port.postMessage(null);
    } finally { port.close(); }
  });
}
