const windowHasNativeBridge = () => "__TAURI_INTERNALS__" in window || String(import.meta.env.HARMONY) === "true";
import { invoke as native, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";
import catalog from "./diagnosticEvents.json";
import { beginTrace, observe, owns, reasonFor, type Reason, type Step } from "./operationLog";
export { record } from "./operationLog";
export { convertFileSrc } from "@tauri-apps/api/core";

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  return value && typeof value === "object" ? value as Fields : {};
}

// Only inspect known action selectors. In particular, never enumerate binary
// chunk bodies, keyboard packets, clipboard values or download headers.
function stepFor(command: string, input?: InvokeArgs): Step | undefined {
  const args = fields(input);
  let step: unknown;
  switch (command) {
    case "check_update": return args.actions ? "actions" : "release";
    case "lan_sharing_connect": return args.pin ? "pin" : args.autoPair ? "auto" : "request";
    case "lan_answer_pair": return args.accept ? "accept" : "reject";
    case "open_cast_window": return args.close ? "close" : "open";
    case "browser_room": return args.text == null ? "open" : "send";
    case "library_file_finish": case "browser_file_finish": case "peer_file_finish": return args.cancel ? "cancel" : "finish";
    case "mouse_allow": return args.typing ? "typing" : "receive";
    case "mouse_send": return args.packet === null ? "handshake" : "send";
    case "mouse_lease": case "clip_lease": return args.stop ? "close" : "status";
    case "drive_manage":
      step = fields(args.request).action;
      if (step === "move") return "driveMove";
      break;
    case "cloud_targets": step = fields(args.request).action; break;
    case "mouse_position": step = args.mode === "capture" ? "backgroundInput" : args.mode === "release" ? "releaseInput" : args.mode; break;
    case "media_backup": step = args.mode ?? "status"; break;
    case "lan_library": case "backup_permissions": case "tv_startup": case "mac_folder_backup":
    case "browser_bookmarks": case "bt_tasks": case "local_profile": step = args.action; break;
  }
  return typeof step === "string" && owns(catalog.steps, step) ? step as Step : undefined;
}

function resultError(command: string, step: Step | undefined, result: unknown): Reason | undefined {
  if (command === "mouse_lease" || command === "clip_lease")
    return step !== "close" && result === false ? "offline" : undefined;
  if (command === "lan_sharing_status" || command === "baidu_auth_status") {
    const snapshot = fields(result);
    if (snapshot.network_changed) return "offline";
    if (snapshot.error) return reasonFor(snapshot.error);
  }
  if (command === "check_update" || command === "update_progress") {
    const update = fields(result);
    if (update.phase === "failed" || (command === "update_progress" && !update.phase))
      return reasonFor(update.message);
  }
  if (command === "bt_tasks" && step === "list" && Array.isArray(result) &&
      result.some(task => task.state === "error")) return "unknown";
}

export function invoke<T>(command: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  const call = () => options !== undefined ? native<T>(command, args, options)
    : args === undefined ? native<T>(command) : native<T>(command, args);
  if (!windowHasNativeBridge() ||
      !(owns(catalog.commands, command) || owns(catalog.monitors, command))) return call();

  const step = stepFor(command, args);
  const quiet = owns(catalog.monitors, command) || step === "status" || step === "list";
  const finish = quiet ? undefined : beginTrace(command, step);
  function failed(error: unknown) {
    if (command === "camera_frame" && error === "播放已停止。") return;
    if (command === "screen_read" && error === "等待对方向本机投屏…") return;
    const reason = reasonFor(error);
    if (finish) finish(reason === "cancel" ? "cancel" : "error", step, reason);
    else observe(command, step, reason);
  }
  function completed(value: T) {
    if (command === "media_backup" && step === "status") {
      // WorkManager may have run without a webview. Only recognize known
      // status prefixes, never parse a filename shown during an upload.
      const message = fields(value).message;
      if (typeof message === "string") {
        if (/^(缺少相册权限|文件夹权限已失效)/.test(message)) observe("album_worker", "status", "denied");
        else if (message.startsWith("请重新授权百度网盘")) observe("album_worker", "status", "auth");
        else if (/^(请检查网络及云盘授权|后台备份中断|无法加载备份组件)/.test(message))
          observe("album_worker", "status", "unknown");
        else if (/^上次自动备份 · 上传 \d+ · 跳过 \d+ · 失败 /.test(message))
          observe("album_worker", "status", message.endsWith("缺少相册权限") ? "denied"
            : message.endsWith("失败 0") ? undefined : "unknown");
      }
    }
    const reason = resultError(command, step, value);
    if (!finish) return observe(command, step, reason);
    if (reason) return finish("error", step, reason);
    if (command === "local_profile" && fields(value).done === false) return finish("cancel");
    if (command === "local_profile" && fields(value).remembered === false) return finish("partial", "save", "storage");
    if (command === "mac_folder_backup" && step === "run" && fields(value).incomplete)
      return finish("partial", "run", reasonFor(fields(value).message));
    finish("ok");
  }
  try {
    const task = call();
    // Keep the original result, rejection and timing. A failed log write must
    // not turn into another unhandled rejection.
    void task.then(completed, failed).catch(() => {});
    return task;
  } catch (error) {
    failed(error);
    throw error;
  }
}
