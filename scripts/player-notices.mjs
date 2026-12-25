import { cp, mkdir } from "node:fs/promises";

const destination = "dist/licenses/liberika";
await mkdir(destination, { recursive: true });
for (const file of ["LICENSE", "README.md", "licenses"]) {
  await cp("node_modules/@aimessoft/liberika-web/" + file, destination + "/" + file, { recursive: true });
}
