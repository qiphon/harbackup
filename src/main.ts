import { invoke } from "./diagnostics";
import { record, reasonFor } from "./operationLog";
import { enableTvNavigation } from "./tvNavigation";
import "./theme.css";
import { createApp } from "vue";
import { onBackButtonPress } from "@tauri-apps/api/app";
import { getCurrentWindow } from "@tauri-apps/api/window";
import App from "./App.vue";
import EdgeWindow from "./EdgeWindow.vue";
import ScreenCast from "./ScreenCast.vue";

const label = "__TAURI_INTERNALS__" in window ? getCurrentWindow().label : "";
const viewer = label.startsWith("cast-viewer-");
const edge = label === "input-edge";
if (edge) {
  createApp(EdgeWindow).mount("#app");
} else if (viewer) {
  createApp(ScreenCast, { standalone: true, peers: [] }).mount("#app");
} else {
  record("startup");
  window.addEventListener("error", event => record("frontend", "error", {
    step: "window", reason: reasonFor(event.error), line: event.lineno, column: event.colno
  }));
  window.addEventListener("unhandledrejection", event =>
    record("frontend", "error", { step: "promise", reason: reasonFor(event.reason) }));
  document.addEventListener("visibilitychange", () =>
    record("lifecycle", "ok", { step: document.hidden ? "background" : "foreground" }));
  // With native drag/drop disabled, keep files dropped outside a receiver
  // from replacing the application document.
  const preventFileNavigation = (event: DragEvent) => {
    if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
  };
  window.addEventListener("dragover", preventFileNavigation);
  window.addEventListener("drop", preventFileNavigation);
  createApp(App).mount("#app");
}

if (!edge && !viewer && /Android TV|GoogleTV|SmartTV/i.test(navigator.userAgent)) enableTvNavigation();
if (!edge && !viewer && "__TAURI_INTERNALS__" in window) {
  void invoke<boolean>("television_mode").catch(() => false).then(tv => {
    if (tv) enableTvNavigation();
  });
  const requestExit = () => window.dispatchEvent(new Event("autobackup-exit"));
  void onBackButtonPress(() => {
    if (window.dispatchEvent(new Event("autobackup-back", { cancelable: true }))) requestExit();
  }).catch(() => console.warn("当前平台未启用系统返回键"));
  void getCurrentWindow().onCloseRequested(event => {
    event.preventDefault();
    requestExit();
  });
}
