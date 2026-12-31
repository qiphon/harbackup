import { defineConfig, type Plugin } from "vite";
import vue from "@vitejs/plugin-vue";
import { localPlayerSource } from "./scripts/drive-player.mjs";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const harmony = process.env.HARMONY_BUILD === "1";
const host = process.env.TAURI_DEV_HOST;

function drivePlayer(): Plugin {
  return {
    name: "drive-player-ranges",
    enforce: "pre",
    transform(source, id) {
      if (id.split("?")[0].endsWith("/@aimessoft/liberika-web/source.js")) {
        return localPlayerSource(source);
      }
    },
  };
}

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [vue(), drivePlayer()],
  // ArkWeb loads a local, single-file module. Keep dynamically imported
  // players in that module while the decoder worker stays a separate asset.
  build: harmony ? { rolldownOptions: { output: { codeSplitting: false } } } : {},
  worker: { format: "es" as const, plugins: () => [drivePlayer()] },
  optimizeDeps: { exclude: ["@aimessoft/liberika-web"] },
  resolve: { alias: harmony ? { "@tauri-apps/api/core": process.cwd() + "/harmony/core.mjs" } : {} },
  define: { "import.meta.env.HARMONY": JSON.stringify(harmony), "import.meta.env.VITE_BUILD_NUMBER": JSON.stringify(process.env.GITHUB_RUN_NUMBER || "") },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
