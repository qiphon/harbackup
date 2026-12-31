// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { invoke as native } from "@tauri-apps/api/core";
import MouseShare from "../src/MouseShare.vue";
import { invoke, record } from "../src/diagnostics";
import { readChunk, reasonFor } from "../src/operationLog";
import catalog from "../src/diagnosticEvents.json";

vi.mock("@tauri-apps/api/core", () => ({invoke: vi.fn(), convertFileSrc: vi.fn()}));
const logs = () => native.mock.calls.filter(([cmd]) => cmd === "write_system_log").map(([,arg]) => arg);
beforeEach(() => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  native.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("classifies all registered IPC commands except log management itself", () => {
  const handlers = readFileSync("src-tauri/src/lib.rs", "utf8").split("generate_handler![")[1].split("])")[0];
  const names = handlers.split("\n").map(line => line.trim().split("::").pop().replace(/,$/, ""))
    .filter(name => /^\w+$/.test(name) && !["read_system_log", "write_system_log", "clear_system_log"].includes(name));
  // The HarmonyOS bridge also registers commands not present in the archived Tauri application.
  const lan = readFileSync("harmony/lan-library.mjs", "utf8");
  const drive = readFileSync("harmony/commands.mjs", "utf8");
  const harmony = ["lan_library_page", "lan_library_video", "drive_manage", "drive_text", "store_update", "browser_download_folder", "air_mouse"];
  for (const command of harmony) expect(command.startsWith("lan_") ? lan : drive).toContain("case '" + command + "':");
  expect([...Object.keys(catalog.commands), ...Object.keys(catalog.monitors)].sort()).toEqual([...names, ...harmony].sort());
});

it("pairs concurrent requests with the correct outcome, elapsed time and channel", async () => {
  let resolve;
  const first = new Promise(done => { resolve = done; });
  const now = vi.spyOn(performance, "now").mockReturnValue(100);
  native.mockImplementation(async (command, args) => {
    if (command === "check_update") return args?.actions ? first : {phase:"failed", message:"请求超时 private"};
  });
  const a = invoke("check_update", {actions:true});
  await invoke("check_update");
  now.mockReturnValue(129);
  resolve({phase:"failed", message:"HTTP 403 https://private/"});
  await a;
  const [actions, release, timeout, forbidden] = logs();
  expect(actions.details.trace).not.toEqual(release.details.trace);
  expect(timeout.details).toEqual({...release.details, step:"release", reason:"timeout", elapsedMs:0});
  expect(forbidden.details).toEqual({...actions.details, step:"actions", reason:"http403", elapsedMs:29});
  expect(logs().map(x => x.state)).toEqual(["start","start","error","error"]);
  expect(JSON.stringify(logs())).not.toContain("private");
});

it("keeps healthy frames, normal waiting and binary chunks quiet and preserves IPC options", async () => {
  const bytes = new Uint8Array([1,2,3]).buffer;
  const options = {headers:{"x-file-id":"private"}};
  await invoke("peer_file_chunk", bytes, options);
  expect(native.mock.calls[0][1]).toBe(bytes);
  expect(native.mock.calls[0][2]).toBe(options);
  await invoke("screen_frame", {frame:"private"});
  await invoke("mouse_send", {packet:{keys:"private"}});
  native.mockRejectedValueOnce("等待对方向本机投屏…");
  await expect(invoke("screen_read")).rejects.toBe("等待对方向本机投屏…");
  expect(logs()).toEqual([]);
});

it("limits recurring monitor errors even with alternating successes, then reports recovery", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(100);
  let allowed = false;
  native.mockImplementation(async cmd => cmd === "mouse_lease" ? allowed : undefined);
  for (allowed of [false,false,true,false,true]) await invoke("mouse_lease");
  expect(logs().map(x => x.state)).toEqual(["error","recovered"]);
  expect(logs()[0].details).toEqual({step:"status", reason:"offline"});
  clock.mockReturnValue(60100);
  allowed = false;
  await invoke("mouse_lease");
  expect(logs().map(x => x.state)).toEqual(["error","recovered","error"]);
});

it("reports permission, partial backup and cancellation separately from successful IPC", async () => {
  native.mockImplementation(async (cmd, args) => {
    if (cmd === "media_backup") return {message:"文件夹权限已失效，请重新选择文件夹。"};
    if (cmd === "mac_folder_backup") return {incomplete:true,message:"上传超时 private"};
    if (cmd === "local_profile") return {done:args.action === "export", remembered:false};
  });
  await invoke("media_backup");
  await invoke("mac_folder_backup",{action:"run"});
  await invoke("local_profile",{action:"import",password:"private"});
  await invoke("local_profile",{action:"export",password:"private"});
  expect(logs().filter(x => x.state !== "start").map(x => [x.event,x.state,x.details.reason])).toEqual([
    ["album_worker","error","denied"], ["mac_folder_backup","partial","timeout"],
    ["local_profile","cancel",undefined], ["local_profile","partial","storage"]
  ]);
  expect(JSON.stringify(logs())).not.toContain("private");
});

it("allows only known fields and refuses to forward exception text, paths and credentials", async () => {
  record("__proto__", "ok");
  record("startup", "constructor");
  record("frontend", "error", {step:"file:///private", reason:"private", line:12, column:-1, cookie:"private"});
  expect(logs()).toEqual([{event:"frontend",state:"error",details:{line:12}}]);
  const issue = new DOMException("/private", "NotFoundError");
  const file = {slice:() => ({arrayBuffer:async () => { throw issue; }})};
  await expect(readChunk(file,0,1,"web")).rejects.toBe(issue);
  expect(logs()[1]).toEqual({event:"transfer_read",state:"error",details:{step:"web",reason:"missing"}});
  expect(reasonFor(new TypeError("Failed to fetch private"))).toBe("network");
  expect(reasonFor(new Error("控制窗口已失去焦点。"))).toBe("focus");
  expect(reasonFor("请在对方电脑上允许控制鼠标和键盘。旧版不支持键盘时，请改用仅鼠标模式。")).toBe("remoteControl");
  expect(reasonFor(new Error("磁盘已满"))).toBe("space");
});

it("log failures cannot replace an operation result or swallow its original rejection", async () => {
  const result = Promise.resolve(23);
  native.mockImplementation(cmd => {
    if (cmd === "write_system_log") throw new Error("storage");
    return result;
  });
  expect(invoke("drive_list")).toBe(result);
  expect(await result).toBe(23);
  const failure = new Error("HTTP 429 private");
  native.mockImplementation(async cmd => {throw cmd === "write_system_log" ? new Error("storage") : failure;});
  await expect(invoke("drive_download")).rejects.toBe(failure);
  expect(logs()).toHaveLength(4);
  expect(logs().at(-1).details.reason).toBe("http429");
});

it("identifies an edge handshake failure on macOS without logging peer details or input", async () => {
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout"]});
  localStorage.clear();
  const point = {x:500,y:500,displays:[[0,0,1920,1080,1]]};
  native.mockImplementation(async (cmd, args) => {
    if (cmd === "screen_platform") return "macos";
    if (cmd === "mouse_position") {
      // Emulate the native delay so the next edge sample cannot complete
      // synchronously before the cursor moves.
      if (args.delay) await new Promise(resolve => setTimeout(resolve, args.delay));
      return point;
    }
    if (cmd === "mouse_send" && args.packet === null) throw "对端连接超时 private";
  });
  const view = mount(MouseShare, {props:{peers:[{name:"private",link:"http://192.168.0.4/private"}]}});
  try {
    await flushPromises();
    await view.findAll("button").find(b => b.text().includes("开启跨屏")).trigger("click");
    await flushPromises();
    point.x = 1919;
    await vi.advanceTimersByTimeAsync(40);
    await flushPromises();
    const events = logs().filter(x => x.event === "cross_screen");
    expect(events.map(x => [x.state,x.details.step])).toEqual([
      ["start","armed"], ["start","edge"], ["error","handshake"]
    ]);
    expect(events[2].details.trace).toBe(events[1].details.trace);
    expect(events[2].details.reason).toBe("timeout");
    expect(JSON.stringify(logs())).not.toMatch(/private|192\.168/);
  } finally { view.unmount(); }
});
