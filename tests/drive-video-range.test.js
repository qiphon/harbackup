import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { afterEach, expect, it, vi } from "vitest";
import { localPlayerSource } from "../scripts/drive-player.mjs";

const entry = createRequire(import.meta.url).resolve("@aimessoft/liberika-web/package.json");
const source = localPlayerSource(readFileSync(new URL("./source.js", pathToFileURL(entry)), "utf8"));
const { Source } = await import(/* @vite-ignore */ "data:text/javascript;base64," + Buffer.from(source).toString("base64"));
afterEach(() => vi.unstubAllGlobals());

it("starts the bundled decoder on small probes and honors larger reads and EOF", async () => {
  vi.stubGlobal("location", { href: "http://localhost:1420/" });
  const size = 16 * 1024 * 1024;
  const ranges = [];
  vi.stubGlobal("fetch", async (_, { headers }) => {
    const [start, end] = headers.Range.slice(6).split("-").map(Number);
    ranges.push([start, end]);
    return new Response(new Uint8Array(end - start + 1), {
      status: 206, headers: { "Content-Range": `bytes ${start}-${end}/${size}` },
    });
  });
  const reader = new Source();
  const wasm = { HEAPU8: new Uint8Array(512 * 1024) };
  await reader.open("http://127.0.0.1:12345/test");
  expect(await reader.read(wasm, 0, 0, 4096)).toBe(4096);
  expect(await reader.read(wasm, 4096, 0, 8192)).toBe(8192);
  expect(ranges).toEqual([[0, 0], [0, 128 * 1024 - 1]]);
  expect(await reader.read(wasm, 500000, 0, 300000)).toBe(300000);
  expect(ranges.at(-1)).toEqual([500000, 799999]);
  expect(await reader.read(wasm, size - 100, 0, 200)).toBe(100);
  expect(ranges.at(-1)).toEqual([size - 100, size - 1]);
  reader.close();
});
