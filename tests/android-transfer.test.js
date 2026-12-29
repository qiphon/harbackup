// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { invoke } from "@tauri-apps/api/core";
import Files from "../src/FileBackup.vue";
import Permissions from "../src/BackupPermissions.vue";
import PeerFiles from "../src/PeerFiles.vue";
import LanLibrary from "../src/LanLibrary.vue";
import { androidSender } from "../src/androidLan";

vi.mock("@tauri-apps/api/core", () => ({ invoke:vi.fn(), Channel:class {}, convertFileSrc:vi.fn() }));
vi.mock("../src/androidLan", async original => ({ ...await original(), androidPicker:true }));
enableAutoUnmount(afterEach);

let calls;
beforeEach(() => {
  localStorage.clear();
  calls = {
    supports_file_backup: true, media_backup:{mode:"off"},
    list_file_backups:{files:[], has_more:false},
    select_backup_sources:{nativeBatch:true, items:[{index:7, name:"a.jpg"}, {index:9, name:"b.mp4"}]},
    pick_lan_files:{items:[{id:"a", name:"a.mp4", size:100}, {id:"b", name:"b.txt", size:50}]}
  };
  invoke.mockReset().mockImplementation(async (cmd, args) => typeof calls[cmd] === "function" ? calls[cmd](args) : calls[cmd]);
});
async function click(view, text) {
  const button = view.findAll("button").find(el => el.text() === text);
  expect(button, text).toBeDefined();
  await button.trigger("click");
  await flushPromises();
}

it("submits one native backup batch and preserves individual retry results", async () => {
  calls.upload_backup_batch = ({items, updates}) => {
    expect(items.map(item => item.index)).toEqual([7,9]);
    updates.onmessage({done:1,name:"b.mp4"});
    return {saved:1, skipped:0, failed:[{index:9,message:"断网"}]};
  };
  const view = mount(Files,{props:{folder:"MyPhotos"}});
  await flushPromises();
  await view.get(".auth-form button").trigger("click");
  await flushPromises();
  await click(view, "备份 2 个文件");
  expect(view.text()).toContain("已备份 1 个文件");
  expect(view.text()).toContain("断网");
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "upload_backup_file")).toHaveLength(0);
  expect(invoke).toHaveBeenCalledWith("upload_backup_batch", expect.objectContaining({folder:"MyPhotos"}));
});

it("offers notifications separately and displays process diagnostics without requesting on mount", async () => {
  calls.backup_permissions = {notifications:false, transferHistory:"上次进程退出 · 内存不足", media:"granted",background:"system_managed"};
  const view = mount(Permissions);
  await flushPromises();
  expect(view.text()).toContain("上次进程退出 · 内存不足");
  expect(invoke).toHaveBeenCalledTimes(1);
  await view.get('[aria-label="申请传输通知权限"]').trigger("click");
  expect(invoke).toHaveBeenCalledWith("backup_permissions", {action:"request_notifications"});
});

it("submits all paired documents at once and handles delayed WebView events", async () => {
  const link = "http://192.168.1.9:45873/peer";
  let delayed;
  calls.send_lan_files = ({items,updates}) => {
    expect(items).toEqual(calls.pick_lan_files.items);
    delayed = updates;
    return ["first","second"];
  };
  const view = mount(PeerFiles,{props:{link, name:"电脑"}});
  await click(view,"选择文件");
  await click(view,"发送文件");
  expect(invoke).toHaveBeenCalledWith("send_lan_files", expect.objectContaining({kind:"peer",link}));
  expect(view.text()).not.toContain("取消发送");
  delayed.onmessage({index:0,bytes:100,sent:"first"});
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "send_lan_files")).toHaveLength(1);
});

it.each(["room", "web"])("cancels only the selected %s batch", async kind => {
  let complete;
  calls.send_lan_files = () => new Promise(resolve => { complete = resolve; });
  const sender = androidSender();
  const pending = sender.send(kind, "session", calls.pick_lan_files.items, vi.fn());
  await flushPromises();
  sender.cancel();
  expect(invoke).toHaveBeenCalledWith("cancel_lan_files", {id:"a"});
  complete([]);
  await pending;
});

it("stops the current manual transfer from the app when notifications are unavailable", async () => {
  let finish;
  calls.upload_backup_batch = ({updates}) => new Promise(resolve => {
    updates.onmessage({id:41, done:0, name:"a.jpg"});
    finish = resolve;
  });
  const view = mount(Files, {props:{folder:"MyPhotos"}});
  await flushPromises();
  await view.get(".auth-form button").trigger("click");
  await flushPromises();
  await click(view,"备份 2 个文件");
  await click(view,"停止本次备份");
  expect(invoke).toHaveBeenCalledWith("stop_manual_backup",{id:41});
  finish({saved:0, skipped:0, failed:[], stopped:true});
  await flushPromises();
  expect(view.text()).toContain("已停止");
  expect(view.text()).toContain("备份 2 个文件");
});

it.each([["photos","添加照片"],["files","添加文件"]])("stages Android %s only in the selected peer's library", async (kind, label) => {
  const link = "paired";
  calls.lan_library = {revision:1, photos:[], files:[]};
  calls.pick_lan_files = {items:[{id:"picker-id", name:"test.jpg", size:100}]};
  calls.send_lan_files = () => ["shared-id"];
  const view = mount(LanLibrary, {props:{link, name:"笔记本", visible:true}});
  await flushPromises();
  expect(invoke).not.toHaveBeenCalledWith("pick_lan_files", expect.anything());
  await click(view, label);
  expect(invoke).toHaveBeenCalledWith("pick_lan_files", {images:kind === "photos"});
  expect(invoke).toHaveBeenCalledWith("send_lan_files", expect.objectContaining({kind,link,items:calls.pick_lan_files.items}));
  expect(invoke).not.toHaveBeenCalledWith("library_file_start", expect.anything());
});
