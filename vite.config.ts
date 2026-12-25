import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const harmony = process.env.HARMONY_BUILD === "1";
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [vue()],
  worker: { format: "es" },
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
