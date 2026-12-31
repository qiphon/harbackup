import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { localPlayerSource } from "./drive-player.mjs";

const destination = "dist/licenses/liberika";
await mkdir(destination, { recursive: true });
for (const file of ["LICENSE", "README.md", "licenses"]) {
  await cp("node_modules/@aimessoft/liberika-web/" + file, destination + "/" + file, { recursive: true });
}
// Ship the modified MPL source alongside the original notices.
const source = await readFile("node_modules/@aimessoft/liberika-web/source.js", "utf8");
await writeFile(destination + "/source.js", localPlayerSource(source));

await cp("node_modules/hls.js/LICENSE", "dist/licenses/hls.js/LICENSE");
