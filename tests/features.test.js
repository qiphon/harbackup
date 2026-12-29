// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mount, flushPromises, enableAutoUnmount } from "@vue/test-utils";
import { invoke } from "@tauri-apps/api/core";
import App from "../src/App.vue";
import Files from "../src/FileBackup.vue";
import Permissions from "../src/BackupPermissions.vue";
import Browser from "../src/BrowserTab.vue";
import Lan from "../src/LanTransfer.vue";
import ScreenCast from "../src/ScreenCast.vue";
import Sharing from "../src/LanSharing.vue";
import Update from "../src/UpdatePrompt.vue";

vi.mock("@tauri-apps/api/core", () => ({ Channel: class {}, invoke: vi.fn(), convertFileSrc: (id, scheme) => scheme + "://localhost/" + id }));
enableAutoUnmount(afterEach);
let responses;
const idle = { status: "idle", saved_app_key: null, user_code: null };
const connected = { ...idle, status: "connected" };
const peer = { name: "电脑", link: "http://192.168.1.2:8080/share" };
const device = { name: "电脑", ip: "192.168.1.2", port: 8080 };

beforeEach(() => {
  localStorage.clear();
  responses = {
    baidu_auth_status: idle,
    backup_permissions: null, supports_file_backup: true,
    check_update: null, browser_downloads: [], lan_status: null, lan_history: [],
    lan_messages: [],
    lan_sharing_status: { enabled: false, devices: [], connections: [], clipboard: null },
    list_file_backups: { files: [], has_more: false },
    backup_configuration: "/apps/AutoBackup/config.json",
  };
  invoke.mockReset().mockImplementation(async (command, args) => {
    const value = responses[command];
    return typeof value === "function" ? value(args) : value;
  });
});
afterEach(() => vi.useRealTimers());

async function render(component) {
  const view = mount(component, { props: component === Files ? { folder: "AutoBackup" } : {} });
  await flushPromises();
  return view;
}

async function click(view, label) {
  const button = view.findAll("button").find(item => item.text() === label);
  expect(button, label).toBeDefined();
  await button.trigger("click");
  await flushPromises();
}

it("首页可切换三个标签，返回时保持输入", async () => {
  const view = await render(App);
  await view.get("#app-key").setValue("demo");
  await click(view, "浏览器");
  expect(view.find("#browser-address").exists()).toBe(true);
  await click(view, "局域网互传");
  expect(view.find("#lan-name").exists()).toBe(true);
  await click(view, "相册备份");
  expect(view.get("#app-key").element.value).toBe("demo");
});

it("恢复登录显示文件入口，避免重复上传配置，断开时清除凭据", async () => {
  responses.baidu_auth_status = connected;
  const view = await render(App);
  expect(view.get('input[value="files"]').element.checked).toBe(true);
  expect(invoke).not.toHaveBeenCalledWith("backup_configuration", expect.anything());
  responses.baidu_auth_status = idle;
  await click(view, "断开连接");
  expect(invoke).toHaveBeenCalledWith("baidu_reset_auth", { forget: true });
  expect(view.find(".choices").exists()).toBe(false);
});

it("已保存密钥允许留空重用，用户可清除", async () => {
  responses.baidu_auth_status = { ...idle, saved_app_key: "demo" };
  const view = await render(App);
  expect(view.get("#app-key").element.value).toBe("demo");
  expect(view.get("#secret-key").element.required).toBe(false);
  await view.get("#app-key").setValue("other");
  expect(view.get("#secret-key").element.required).toBe(true);
  responses.baidu_auth_status = idle;
  await click(view, "清除已保存的密钥");
  expect(invoke).toHaveBeenCalledWith("baidu_reset_auth", { forget: true });
});

it.each([true, false])("新旧凭据均通过设备码连接，旧回调设置 %s", async legacy => {
  if (legacy) responses.baidu_auth_status = { ...idle, saved_app_key: "demo", saved_callback_mode: true };
  const view = await render(App);
  await view.get("#app-key").setValue("demo");
  expect(view.get("#secret-key").element.type).toBe("text");
  if (!legacy) await view.get("#secret-key").setValue("secret");
  expect(view.text()).not.toContain("使用本机回调授权");
  responses.baidu_auth_status = connected;
  await view.get("form").trigger("submit");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("baidu_start_device_auth",
    { appKey: "demo", secretKey: legacy ? "" : "secret" });
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "backup_configuration"))
    .toEqual([["backup_configuration", { folder: "AutoBackup", bookmarks: [] }]]);
  expect(view.text()).toContain("配置已备份");
});

it("设备码等待期间可打开授权页和取消", async () => {
  responses.baidu_auth_status = { ...idle, status: "pending", user_code: "ABC123" };
  const view = await render(App);
  expect(view.get('[aria-label="设备授权码"]').element.value).toBe("ABC123");
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    await click(view, "复制验证码并打开授权页");
    expect(writeText).toHaveBeenCalledWith("ABC123");
    expect(invoke).toHaveBeenCalledWith("open_browser", {address:"https://openapi.baidu.com/device"});
    expect(writeText.mock.invocationCallOrder[0]).toBeLessThan(invoke.mock.invocationCallOrder[invoke.mock.calls.findIndex(([cmd])=>cmd==="open_browser")]);
  } finally { delete navigator.clipboard; }
  responses.baidu_auth_status = idle;
  await click(view, "取消授权");
  expect(invoke).toHaveBeenCalledWith("baidu_reset_auth", { forget: false });
});

it.each(["images", "videos", "folder", "files"])("选择范围 %s 后等待用户确认上传", async mode => {
  responses.select_backup_sources = { items: [{ index: 5, name: "a.jpg" }] };
  const view = await render(Files);
  if (mode !== "files") {
    await view.get('input[value="files"]').setValue(false);
    await view.get('input[value="' + mode + '"]').setValue(true);
  }
  await view.get(".auth-form button").trigger("click");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("select_backup_sources", { mode });
  expect(invoke).not.toHaveBeenCalledWith("upload_backup_file", expect.anything());
  await click(view, "备份 1 个文件");
  expect(invoke).toHaveBeenCalledWith("upload_backup_file", { folder: "AutoBackup", index: 5, name: "a.jpg" });
  expect(view.text()).toContain("已备份 1 个文件");
});

it("多选移除、部分失败、仅重试失败文件", async () => {
  responses.select_backup_sources = { items: [0, 1, 2].map(index => ({ index, name: String(index) })) };
  responses.upload_backup_file = ({ index }) => { if (index === 1) throw "网络中断"; };
  const view = await render(Files);
  await click(view, "选择文件");
  await view.get(".file-choice input").setValue(false);
  await click(view, "备份 2 个文件");
  expect(view.text()).toContain("网络中断");
  responses.upload_backup_file = () => {};
  await click(view, "重试失败的文件");
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "upload_backup_file").map(([, args]) => args.index)).toEqual([1,2,1]);
});

it("备份分页去重，大文件编号原样传递，取消保存可见", async () => {
  const file = { name: "视频.mp4", id: "9007199254740993", size: 80 };
  responses.list_file_backups = ({ offset }) => ({ files: [file], has_more: offset === 0 });
  responses.download_backup_file = false;
  const view = await render(Files);
  await click(view, "查看网盘备份");
  await click(view, "加载更多");
  expect(view.findAll("li")).toHaveLength(1);
  await click(view, "下载");
  expect(invoke).toHaveBeenCalledWith("download_backup_file", { id: file.id, folder: "AutoBackup" });
  expect(view.text()).toContain("已取消保存");
});

it.each(["prompt","limited","granted","restricted"])("相册权限 %s 与后台设置跳转", async media => {
  responses.backup_permissions = { media, background: "restricted" };
  const view = await render(Permissions);
  if (!view.find(".permission-row").exists()) await click(view, "管理权限");
  const [photos, background] = view.findAll(".permission-row button");
  if (media === "restricted") expect(photos.element.disabled).toBe(true);
  else {
    await photos.trigger("click");
    await flushPromises();
    expect(invoke).toHaveBeenCalledWith("backup_permissions", { action: media === "prompt" ? "request_media" : "open_settings" });
  }
  await background.trigger("click");
  expect(invoke).toHaveBeenCalledWith("backup_permissions", { action: "open_settings" });
});

it("Android 特殊权限分别申请，回到应用后按系统状态更新，未授权不自动重试", async () => {
  const status = { media: "prompt", background: "system_managed", battery: false, overlay: false, allFiles: false };
  responses.backup_permissions = () => ({ ...status });
  const view = await render(Permissions);
  expect(view.text()).toContain("所有文件");
  expect(invoke).toHaveBeenCalledTimes(1);
  for (const [key, label, action] of [
    ["battery", "后台运行", "request_background"],
    ["overlay", "显示指针", "request_overlay"],
    ["allFiles", "电脑端壁纸", "request_all_files"],
  ]) {
    const row = view.findAll(".permission-row").find(row => row.text().includes(label));
    expect(row.text()).toContain("未授权");
    await row.get("button").trigger("click");
    await flushPromises();
    expect(invoke.mock.calls.filter(([, args]) => args.action === action)).toHaveLength(1);
    expect(row.text()).toContain("未授权");
    status[key] = true;
    window.dispatchEvent(new Event("focus"));
    await flushPromises();
    expect(row.text()).toContain("已授权");
  }
});

it("不支持所有文件访问时隐藏壁纸入口，系统设置失败后可再次申请", async () => {
  responses.backup_permissions = ({ action }) => {
    if (action === "request_overlay") throw "无法打开悬浮窗设置";
    return { media: "limited", background: "restricted", battery: true, overlay: false };
  };
  const view = await render(Permissions);
  expect(view.text()).not.toContain("电脑端壁纸");
  expect(view.text()).toContain("后台运行受限");
  const button = view.findAll(".permission-row").find(row => row.text().includes("显示指针")).get("button");
  await button.trigger("click");
  await flushPromises();
  expect(view.get('[role="alert"]').text()).toContain("无法打开悬浮窗设置");
  expect(button.element.disabled).toBe(false);
});

it("接收链接、发送页、记录下载和停止接收", async () => {
  responses.lan_history = [{ id: "item", bytes: 8, received_at: 1, name: "记录.txt" }];
  responses.lan_start = peer.link;
  const view = await render(Lan);
  await click(view, "开启接收");
  expect(view.get("#invite").element.value).toBe(peer.link);
  await click(view, "停止接收");
  await view.get("#receiver-link").setValue(peer.link);
  await view.get("#receiver-link").element.form.dispatchEvent(new Event("submit", { cancelable: true }));
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("lan_send", { link: peer.link });
  await click(view, "下载");
  expect(invoke).toHaveBeenCalledWith("lan_download", { id: "item" });
});

it("默认用户名可在共享关闭时单独保存，并触发网盘配置备份", async () => {
  responses.baidu_auth_status = connected;
  responses.lan_sharing_status.name = "AutoBackup-abc123";
  const view = await render(App);
  await click(view, "局域网互传");
  expect(view.get("#lan-name").element.value).toBe("AutoBackup-abc123");
  invoke.mockClear();
  await view.get("#lan-name").setValue("  工作手机  ");
  responses.restore_cloud_name = ({ name }) => { responses.lan_sharing_status.name = name; };
  await click(view, "保存用户名");
  expect(invoke).toHaveBeenCalledWith("restore_cloud_name", { name: "工作手机" });
  expect(invoke).toHaveBeenCalledWith("backup_configuration", { folder: "AutoBackup", bookmarks: [] });
  expect(invoke.mock.calls.some(([cmd]) => cmd === "lan_sharing_start")).toBe(false);
  expect(view.get("#lan-name").element.value).toBe("工作手机");
  expect(view.text()).toContain("配置已备份到百度网盘");
});

it("用户名已保存到本机时仍提示网盘上传失败", async () => {
  responses.baidu_auth_status = connected;
  responses.backup_configuration = () => { throw "配置上传失败，请重试。"; };
  const view = await render(App);
  await click(view, "局域网互传");
  await view.get("#lan-name").setValue("电脑");
  await click(view, "保存用户名");
  expect(view.text()).toContain("用户名已保存到本机");
  expect(view.text()).toContain("配置上传失败");
  expect(view.text()).not.toContain("配置已备份到百度网盘");
});

it("离线修改用户名只保存在本地", async () => {
  const view = await render(App);
  await click(view, "局域网互传");
  await view.get("#lan-name").setValue("平板");
  await click(view, "保存用户名");
  expect(invoke).toHaveBeenCalledWith("restore_cloud_name", { name: "平板" });
  expect(invoke.mock.calls.some(([cmd]) => cmd === "backup_configuration")).toBe(false);
});

it("局域网保存用户名、发现设备并配对", async () => {
  const view = await render(Sharing);
  await view.get("#lan-name").setValue("手机");
  responses.lan_sharing_status = { ...responses.lan_sharing_status, enabled: true, devices: [device] };
  await view.get("form").trigger("submit");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("lan_sharing_start", { name: "手机" });
  await click(view, "连接");
  await view.get("#pair-code").setValue("123456");
  await view.get(".pairing").trigger("submit");
  await flushPromises();
  expect(view.text()).toContain("12 位配对码");
  expect(invoke.mock.calls.some(([cmd]) => cmd === "lan_sharing_connect")).toBe(false);
  await view.get("#pair-code").setValue("ABcd-1234 5678");
  await view.get("#pair-code").element.form.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(invoke).toHaveBeenCalledWith("lan_sharing_connect", { device, pin: "abcd12345678" });
});

it("向指定设备分享图片、文件和剪贴板，关闭共享", async () => {
  Object.assign(responses.lan_sharing_status, { enabled: true, connections: [peer] });
  const view = await render(Sharing);
  await click(view, "聊天与共享");
  for (const images of [true, false]) {
    await click(view, images ? "共享图片" : "共享文件");
    expect(invoke).toHaveBeenCalledWith("lan_sharing_files", { link: peer.link, images });
  }
  await view.get("#share-text").setValue("hello");
  await view.get(".paired form").trigger("submit");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("lan_sharing_clipboard", { link: peer.link, text: "hello" });
  await view.get("form").trigger("submit");
  expect(invoke).toHaveBeenCalledWith("lan_sharing_stop");
});

it("浏览器传递网址并显示下载结果", async () => {
  responses.browser_downloads = [{ id: "1", name: "a.zip", status: "saved", detail: "Download/a.zip" }];
  const view = await render(Browser);
  await view.get("input").setValue("example.com");
  await view.get("form").trigger("submit");
  expect(invoke).toHaveBeenCalledWith("open_browser", { address: "example.com" });
  expect(view.text()).toContain("Download/a.zip");
});

it.each([true, false])("只有确认升级才下载，确认 %s", async confirm => {
  responses.check_update = { tag: "v1", size: 1048576, build: "101" };
  responses.install_update = () => { throw "校验失败"; };
  const view = await render(Update);
  expect(invoke.mock.calls).toEqual([["check_update"]]);
  await click(view, confirm ? "下载并升级" : "稍后");
  if (confirm) {
    expect(invoke).toHaveBeenCalledWith("install_update", { build: "101" });
    expect(view.text()).toContain("校验失败");
  } else expect(invoke).toHaveBeenCalledTimes(1);
});

it("配置上传失败后可修改目录重试", async () => {
  responses.baidu_auth_status = connected;
  responses.backup_configuration = () => { throw "目录错误"; };
  const view = await render(App);
  await view.get("#connected-backup-folder").element.form.dispatchEvent(new Event("submit", { cancelable: true }));
  await flushPromises();
  expect(view.text()).toContain("目录错误");
  responses.backup_configuration = "/apps/demo/config.json";
  await view.get("#connected-backup-folder").setValue("demo");
  await view.get("#connected-backup-folder").element.form.dispatchEvent(new Event("submit", { cancelable: true }));
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("backup_configuration", { folder: "demo", bookmarks: [] });
  expect(view.text()).toContain("/apps/demo/config.json");
});

it("多级网盘目录在配置、文件查重、上传、后台相册和恢复中保持一致", async () => {
  responses.baidu_auth_status = connected;
  responses.media_backup = {mode:"images", message:""};
  const folder = "autobackup/aaa/家庭 照片";
  responses.backup_configuration = `/apps/${folder}/config.json`;
  const view = await render(App);
  const input = view.get("#connected-backup-folder");
  await input.setValue(folder);
  await input.element.form.dispatchEvent(new Event("submit", { cancelable: true }));
  await flushPromises();
  expect(localStorage.getItem("autobackup.baidu-app-folder")).toBe(folder);
  expect(invoke).toHaveBeenCalledWith("backup_configuration", {folder, bookmarks:[]});
  expect(invoke).toHaveBeenCalledWith("media_backup", {folder, mode:"destination"});
  responses.select_backup_sources = {items:[{index:5,name:"a.jpg"}]};
  await click(view, "上传单个文件");
  expect(invoke).toHaveBeenCalledWith("list_file_backups", {folder, offset:0, forUpload:true});
  expect(invoke).toHaveBeenCalledWith("upload_backup_file", {folder, index:5, name:"a.jpg"});
  invoke.mockClear();
  await click(view, "从百度网盘恢复");
  expect(invoke).toHaveBeenCalledWith("list_file_backups", {folder, offset:0});
});

it("无效子目录不会替换保存的目录或重设后台备份", async () => {
  responses.baidu_auth_status = connected;
  const view = await render(App);
  const input = view.get("#connected-backup-folder");
  invoke.mockClear();
  for (const bad of ["/apps/other", "app/../other", "app//dir", "app/.", "app/", "app\\dir"]) {
    await input.setValue(bad);
    await input.element.form.dispatchEvent(new Event("submit", { cancelable: true }));
    await flushPromises();
    expect(view.text()).toContain("请输入有效的网盘备份目录");
  }
  expect(localStorage.getItem("autobackup.baidu-app-folder")).toBeNull();
  expect(invoke.mock.calls.filter(([cmd]) => ["backup_configuration","media_backup"].includes(cmd))).toEqual([]);
});

it("取消文件选择不会自动上传", async () => {
  responses.select_backup_sources = { cancelled: true };
  const view = await render(Files);
  await click(view, "选择文件");
  expect(view.find(".primary").exists()).toBe(false);
  expect(invoke.mock.calls.some(([cmd]) => cmd === "upload_backup_file")).toBe(false);
});

function macBackup(enabled = false) {
  responses.supports_file_backup = false;
  responses.supports_mac_folder_backup = true;
  responses.baidu_auth_status = connected;
  let plan = { root:enabled ? "/Users/test/资料" : "", destination:"/apps/AutoBackup", enabled, lastCheck:0, lastUpload:0 };
  const requests = [];
  responses.mac_folder_backup = ({ folder, action }) => {
    requests.push([action, folder]);
    if (action === "pick") plan = { ...plan, root:"/Users/test/资料", enabled:false };
    if (action === "enable" || action === "pause") plan = { ...plan, enabled:action === "enable" };
    if (action === "run") plan = { ...plan, message:"已上传 1 个", lastCheck:Date.now() };
    return plan;
  };
  return requests;
}

it("Mac 选择目录后确认开启，切换页面仍每小时检查，暂停后停止", async () => {
  vi.useFakeTimers({ toFake:["setInterval", "clearInterval"] });
  const requests = macBackup();
  const view = await render(App);
  await click(view, "文件备份");
  await click(view, "选择文件夹");
  expect(view.text()).toContain("/Users/test/资料");
  expect(requests).toEqual([["status","AutoBackup"],["pick","AutoBackup"]]);
  await click(view, "开启自动备份");
  expect(requests.slice(-2)).toEqual([["enable","AutoBackup"],["run","AutoBackup"]]);
  await click(view,"网盘");
  await vi.advanceTimersByTimeAsync(3600000);
  await click(view,"文件备份");
  expect(requests.filter(([op]) => op === "run")).toHaveLength(2);
  await click(view,"暂停自动备份");
  await vi.advanceTimersByTimeAsync(3600000);
  expect(requests.at(-1)[0]).toBe("pause");
});

it("Mac 重启补查，上传时允许暂停且不重复启动", async () => {
  vi.useFakeTimers({ toFake:["setInterval", "clearInterval"] });
  const requests = macBackup(true);
  const original = responses.mac_folder_backup;
  let finish;
  responses.mac_folder_backup = args => {
    const state = original(args);
    return args.action === "run" ? new Promise(resolve => { finish = () => resolve({...state,enabled:false}); }) : state;
  };
  const view = mount(Files, { props:{ folder:"AutoBackup", macFolders:true } });
  await flushPromises();
  await vi.advanceTimersByTimeAsync(3600000);
  expect(requests.map(x => x[0])).toEqual(["status","run"]);
  await click(view,"暂停自动备份");
  expect(view.text()).toContain("当前文件处理完成后暂停");
  finish();
  await flushPromises();
  expect(view.text()).toContain("开启自动备份");
  view.unmount();
  await vi.advanceTimersByTimeAsync(3600000);
  expect(requests).toHaveLength(3);
});

it("非 Android 保留网盘列表入口", async () => {
  responses.supports_file_backup = false;
  const view = await render(Files);
  expect(view.find(".choices").exists()).toBe(false);
  await click(view, "查看网盘备份");
  expect(view.text()).toContain("暂无备份文件");
});

it("浏览器打开失败后可重试", async () => {
  responses.open_browser = () => { throw "无效网址"; };
  const view = await render(Browser);
  await view.get("input").setValue("file:///test");
  await view.get("form").trigger("submit");
  await flushPromises();
  expect(view.get("[role=alert]").text()).toBe("无效网址");
  expect(view.get("button").element.disabled).toBe(false);
});

it("离线检查更新时不阻塞主界面", async () => {
  responses.check_update = () => { throw "offline"; };
  const view = await render(App);
  expect(view.find(".update").exists()).toBe(false);
  expect(view.find("#app-key").exists()).toBe(true);
});

it("浏览器标签在局域网旁，点击立即打开，退出后可重新打开输入的网址", async () => {
  const view = await render(App);
  expect(view.findAll("nav button").map(button => button.text()).slice(-3))
    .toEqual(["局域网互传", "浏览器", "设置"]);
  await click(view, "浏览器");
  expect(invoke).toHaveBeenCalledWith("open_browser", { address: "https://www.baidu.com/" });
  await view.get("#browser-address").setValue("example.org");
  await click(view, "浏览器");
  expect(invoke).toHaveBeenCalledWith("open_browser", { address: "example.org" });
});

it("设置显示构建号，手动检查可从失败重试到发现新版", async () => {
  responses.update_info = { version: "0.1.0", number: "28", supported: true };
  const view = await render(App);
  await click(view, "设置");
  await flushPromises();
  expect(view.text()).toContain("当前版本 v0.1.0 · 构建 #28");
  expect(view.text()).toContain("未发现可用更新");
  responses.check_update = () => { throw "网络异常"; };
  await click(view, "检查升级");
  expect(view.text()).toContain("网络异常");
  responses.check_update = { tag: "v0.1.0-preview.29", build: "29", size: 100 };
  await click(view, "检查升级");
  expect(view.text()).toContain("发现新版 v0.1.0-preview.29");
  await click(view, "稍后");
  expect(view.find("#update-settings").exists()).toBe(false);
  expect(invoke.mock.calls.some(([cmd]) => cmd === "install_update")).toBe(false);
});

it("首页右上角可直接打开升级设置，返回后 Secret Key 保持明文", async () => {
  const view = await render(App);
  const field = view.get("#secret-key");
  await field.setValue("Example-123");
  const button = view.get(".topbar button");
  expect(button.text()).toContain("设置");
  await button.trigger("click");
  expect(view.get("#update-settings .check-upgrade").text()).toBe("检查升级");
  await button.trigger("click");
  expect(field.element.type).toBe("text");
  expect(field.element.inputMode).toBe("text");
  expect(field.element.value).toBe("Example-123");
});

it.each([idle, connected])("首页两种连接状态都能直接进入升级设置 $status", async state => {
  responses.baidu_auth_status = state;
  const view = await render(App);
  expect(view.get(".header-settings").text()).toContain("设置");
  if (state === idle) {
    expect(view.get('label[for="secret-key"]').text()).toContain("明文");
    expect(view.find('input[type="password"]').exists()).toBe(false);
  }
  await view.get(".header-settings").trigger("click");
  expect(view.get(".check-upgrade").text()).toBe("检查升级");
});

it("上传中可排队重传，重复点击不会重复上传，保留其他失败项", async () => {
  responses.select_backup_sources = { items: [1,2,3].map(index => ({ index, name: index + ".jpg" })) };
  const calls = [];
  let finish;
  responses.upload_backup_file = ({ index }) => {
    calls.push(index);
    if (index === 3) return new Promise(resolve => { finish = resolve; });
    if (calls.length <= 2) throw "could not verify the existing destination file";
  };
  const view = await render(Files);
  await click(view, "选择文件");
  await click(view, "备份 3 个文件");
  expect(view.text()).toContain("无法核验");
  expect(view.get("progress").element.value).toBe(2);
  await click(view, "重新上传");
  expect(view.text()).toContain("已排队");
  expect(calls).toEqual([1,2,3]);
  finish();
  await flushPromises();
  expect(calls).toEqual([1,2,3,1]);
  expect(view.findAll(".failed-file")).toHaveLength(1);
  expect(view.get(".failed-file").text()).toContain("2.jpg");
  await click(view, "重新上传");
  expect(calls).toEqual([1,2,3,1,2]);
  expect(view.find(".failed-file").exists()).toBe(false);
});

it("按文件名跨页去重，同批只上传一次，大小写和扩展名不同仍上传", async () => {
  const names = ["已有.jpg", "新图.jpg", "新图.jpg", "已有.JPG", "已有.mp4"];
  responses.select_backup_sources = { items: names.map((name, index) => ({ index, name })) };
  responses.list_file_backups = ({offset}) => offset === 0
    ? {files: [], has_more: true}
    : {files: [{name:"已有.jpg", id:"5", size:50}], has_more:false};
  const view = await render(Files);
  await click(view, "选择文件");
  await click(view, "备份 5 个文件");
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "upload_backup_file").map(([,args]) => args.index)).toEqual([1,3,4]);
  expect(view.text()).toContain("已跳过 2 个同名文件");
});

it("重试前复查网盘，远端已存在时移除失败项且不再上传", async () => {
  responses.select_backup_sources = {items:[{index:1,name:"旅行.jpg"}]};
  responses.upload_backup_file = () => { throw "响应超时"; };
  const view = await render(Files);
  await click(view,"选择文件");
  await click(view,"备份 1 个文件");
  responses.list_file_backups = {files:[], names:["旅行.jpg"], has_more:false};
  await click(view,"重新上传");
  expect(view.find(".failed-file").exists()).toBe(false);
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "upload_backup_file")).toHaveLength(1);
  expect(view.text()).toContain("已跳过 1 个同名文件");
});

it("读取网盘失败时保留选择，避免重复上传", async () => {
  responses.select_backup_sources = {items:[{index:0,name:"test.jpg"}]};
  responses.list_file_backups = () => { throw "网络异常"; };
  const view = await render(Files);
  await click(view,"选择文件");
  await click(view,"备份 1 个文件");
  expect(invoke).not.toHaveBeenCalledWith("upload_backup_file", expect.anything());
  expect(view.text()).toContain("备份 1 个文件");
  expect(view.text()).toContain("网络异常");
});

it("恢复系统升级下载，显示百分比和大小，完成后只触发一次安装", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  responses.check_update = { tag:"v2", build:"102", size:2097152, phase:"running", downloaded:1048576 };
  responses.update_progress = { phase:"ready", downloaded:2097152 };
  responses.finish_update = "请确认安装";
  const view = await render(Update);
  expect(view.text()).toContain("50%");
  expect(view.text()).toContain("1.0 / 2.0 MB");
  expect(view.get("progress").element.value).toBe(1048576);
  await vi.advanceTimersByTimeAsync(2000);
  await flushPromises();
  expect(view.text()).toContain("请确认安装");
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "finish_update")).toHaveLength(1);
  expect(invoke.mock.calls.some(([cmd]) => cmd === "install_update")).toBe(false);
});

it("用户确认后由系统下载，失败时显示原因并允许重试", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  responses.check_update = {tag:"v2", build:"102", size:2097152};
  responses.install_update = "queued";
  responses.update_progress = {phase:"failed", message:"存储空间不足"};
  const view = await render(Update);
  await click(view, "下载并升级");
  expect(view.text()).toContain("后台");
  await vi.advanceTimersByTimeAsync(1500);
  await flushPromises();
  expect(view.text()).toContain("存储空间不足");
  expect(view.text()).toContain("下载并升级");
});

it("后台完成时等待回到前台再启动安装", async () => {
  vi.useFakeTimers({toFake:["setInterval","clearInterval"]});
  responses.check_update = {tag:"v3", build:"103", size:10, phase:"running", downloaded:5};
  responses.update_progress = {phase:"ready",downloaded:10};
  responses.finish_update = "已打开安装器";
  const visibility = vi.spyOn(document,"visibilityState","get").mockReturnValue("hidden");
  try {
    const view = await render(Update);
    await vi.advanceTimersByTimeAsync(1500);
    expect(invoke.mock.calls.some(([cmd]) => cmd === "finish_update")).toBe(false);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await flushPromises();
    expect(view.text()).toContain("已打开安装器");
  } finally {
    visibility.mockRestore();
  }
});

it("重装恢复应用密钥后直接沿用，界面不回显 Secret Key", async () => {
  responses.baidu_auth_status = { ...idle, saved_app_key: "restored-app", recovery: "restored" };
  const view = await render(App);
  expect(view.text()).toContain("已自动恢复 App Key 和 Secret Key");
  expect(view.get("#app-key").element.value).toBe("restored-app");
  expect(view.get("#secret-key").element.value).toBe("");
  await view.get("form").trigger("submit");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("baidu_start_device_auth", {appKey:"restored-app",secretKey:""});
});

it("系统恢复不可用时允许手动输入", async () => {
  responses.baidu_auth_status = {...idle, recovery:"unavailable"};
  const view = await render(App);
  expect(view.text()).toContain("重装恢复不可用");
  expect(view.get("#secret-key").element.required).toBe(true);
});

it("网盘按类型展示文件夹，进入后仅显示该类别并支持返回", async () => {
  responses.list_file_backups = {files:["a.JPG","b.mp4","autobackup-config-123.json","c.pdf"].map((name,i)=>({id:String(i),name,size:1024})), has_more:false};
  const view = await render(Files);
  await click(view,"查看网盘备份");
  expect(view.findAll(".folder-card")).toHaveLength(4);
  await view.get('[aria-label="打开图片文件夹"]').trigger("click");
  expect(view.findAll(".cloud-file").filter(row => row.isVisible())).toHaveLength(1);
  expect(view.text()).toContain("1.0 KB");
  await click(view,"返回文件夹");
  expect(view.get(".folder-card").isVisible()).toBe(true);
});

it("浏览器可直接打开下载目录并提示错误", async () => {
  const view = await render(Browser);
  responses.open_download_folder = () => { throw "请使用文件管理器"; };
  await click(view,"打开下载目录");
  expect(invoke).toHaveBeenCalledWith("open_download_folder");
  expect(view.text()).toContain("请使用文件管理器");
});

it("后台备份必须主动开启，支持按范围关闭", async () => {
  responses.media_backup = ({ mode }) => ({ mode: mode ?? "off", message:"等待调度" });
  const view = await render(Files);
  expect(view.findAll(".automatic input:checked")).toHaveLength(0);
  await view.get(".automatic input").setValue(true);
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("media_backup", {folder:"AutoBackup",mode:"images"});
  expect(view.text()).toContain("等待调度");
  await view.get(".automatic input").setValue(false);
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("media_backup", {folder:"AutoBackup",mode:"off"});
});

it("勾选图片和视频后合并文件，取消的文件不上传", async () => {
  const view = await render(Files);
  responses.select_backup_sources = ({mode}) => ({items: [{ index: mode === "images" ? 7 : 8, name: mode === "images" ? "图.jpg" : "影.mp4" }]});
  await view.get('input[value="files"]').setValue(false);
  await view.get('input[value="images"]').setValue(true);
  await view.get('input[value="videos"]').setValue(true);
  await click(view,"扫描文件");
  expect(invoke).toHaveBeenCalledWith("select_backup_sources", {mode:"videos", append:true});
  expect(view.findAll(".file-choice input")).toHaveLength(2);
  await view.get(".file-choice input").setValue(false);
  await click(view,"备份 1 个文件");
  expect(invoke.mock.calls.filter(([cmd])=>cmd === "upload_backup_file").map(([,args])=>args.index)).toEqual([8]);
});

it("导入本地配置后重新读取凭据和目录，不把密钥或令牌写入 Web 存储", async () => {
  const view = await render(App);
  await click(view,"设置");
  responses.local_profile = {folder:"照片", done:true};
  responses.baidu_auth_status = {...idle, saved_app_key:"restored"};
  await view.get("#profile-password").setValue("test-passphrase");
  await click(view,"导入加密配置");
  expect(view.get("#app-key").element.value).toBe("restored");
  expect(view.get("#backup-folder").element.value).toBe("照片");
  expect(view.get("#profile-password").element.value).toBe("");
  expect(JSON.stringify(localStorage)).not.toContain("test-passphrase");
});

it("本地导出默认排除登录令牌，明确勾选后才包含", async () => {
  responses.baidu_auth_status = connected;
  responses.local_profile = {done:true,folder:"AutoBackup"};
  const view = await render(App);
  await click(view,"设置");
  for (const includeLogin of [false,true]) {
    await view.get("#profile-password").setValue("test-only-password");
    if (includeLogin) await view.get(".login input").setValue(true);
    await click(view,"导出加密配置");
    expect(invoke).toHaveBeenCalledWith("local_profile", {
      action:"export", password:"test-only-password", folder:"AutoBackup", includeLogin
    });
    expect(view.get("#profile-password").element.value).toBe("");
  }
});

it("已连接时仍能恢复历史配置，恢复范围并刷新自动备份状态", async () => {
  responses.baidu_auth_status = connected;
  responses.profile_history = ["1765000000000"];
  const view = await render(App);
  await click(view,"设置");
  expect(view.text()).toContain("恢复历史备份");
  expect(view.text()).toContain("导入加密配置");
  responses.local_profile = {done:true, folder:"旧目录", scopes:["videos","folder"], mode:"both", hasLogin:true};
  await view.get("#profile-password").setValue("history-test-pass");
  await click(view,"恢复此备份");
  expect(invoke).toHaveBeenCalledWith("local_profile",expect.objectContaining({action:"history",historyId:"1765000000000"}));
  expect(view.get("#connected-backup-folder").element.value).toBe("旧目录");
  expect(view.get('.choices input[value="videos"]').element.checked).toBe(true);
  expect(view.get('.choices input[value="files"]').element.checked).toBe(false);
  expect(invoke).toHaveBeenCalledWith("media_backup", {folder:"旧目录",mode:"both"});
  expect(view.get("#profile-password").element.value).toBe("");
});

it("历史备份取消或密码错误时保留现有配置", async () => {
  responses.baidu_auth_status = connected;
  const view = await render(App);
  await click(view,"设置");
  for (const result of [{done:false}, () => { throw "密码错误"; }]) {
    responses.local_profile = result;
    await view.get("#profile-password").setValue("history-test-pass");
    await click(view,"导入加密配置");
    expect(view.get("#connected-backup-folder").element.value).toBe("AutoBackup");
    expect(view.get("#profile-password").element.value).toBe("");
    expect(invoke.mock.calls.some(([cmd]) => cmd === "baidu_reset_auth")).toBe(false);
  }
});

it("本地导出包含手动备份范围",async () => {
  responses.baidu_auth_status = connected;
  responses.local_profile = {done:true,folder:"AutoBackup"};
  const view = await render(App);
  await view.get('.choices input[value="images"]').setValue(true);
  await click(view,"设置");
  await view.get("#profile-password").setValue("history-test-pass");
  await click(view,"导出加密配置");
  expect(invoke).toHaveBeenCalledWith("local_profile",expect.objectContaining({scopes:["files","images"]}));
});

it("浏览器区分确定进度、未知长度和文件落盘", async () => {
  responses.browser_downloads = [
    { id:"1", name:"a.zip", status:"downloading", received:524288, total:2097152 },
    { id:"2", name:"b.mp4", status:"downloading", received:1048576, total:null },
    { id:"3", name:"c.pdf", status:"downloading", received:256, total:256 },
  ];
  const view = await render(Browser);
  const rows = view.findAll("li");
  expect(rows[0].text()).toContain("25%");
  expect(rows[0].get("progress").element.position).toBe(.25);
  expect(rows[1].get("progress").element.position).toBe(-1);
  expect(rows[1].text()).toContain("1.0 MB");
  expect(rows[2].text()).toContain("正在保存");
});

it("任意类型文件均进入上传队列", async () => {
  const view = await render(Files);
  const names = ["合同.pdf","存档.7z","录音.flac","app.apk","LICENSE"];
  responses.select_backup_sources = {items:names.map((name,index)=>({name,index}))};
  await click(view,"选择文件");
  await click(view,"备份 5 个文件");
  expect(invoke.mock.calls.filter(([cmd])=>cmd === "upload_backup_file").map(([,args])=>args.name)).toEqual(names);
});

it("后台目录可与相册并行，取消目录保留相册", async () => {
  responses.media_backup = ({mode}) => ({mode:"images", treeName:mode==="pickFolder" ? "工作资料" : null, message:""});
  const view = await render(Files);
  await view.get('.automatic input[value="tree"]').setValue(true);
  await flushPromises();
  expect(view.text()).toContain("工作资料");
  expect(view.findAll(".automatic input:checked")).toHaveLength(2);
  await view.get('.automatic input[value="tree"]').setValue(false);
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("media_backup",{folder:"AutoBackup",mode:"removeFolder"});
  expect(view.findAll(".automatic input:checked")).toHaveLength(1);
});

it("首页仅显示连接入口，凭据只在设置中可见", async () => {
  const view = await render(App);
  expect(view.get("#app-key").element.closest("main").style.display).toBe("none");
  await click(view,"前往设置连接百度网盘");
  expect(view.get("#app-key").element.closest("main").style.display).not.toBe("none");
});

it("单文件选择后上传，不修改原有的多选范围", async () => {
  responses.select_backup_sources = { items:[{index:7,name:"demo.pdf"}] };
  const view = await render(Files);
  await click(view,"上传单个文件");
  expect(invoke).toHaveBeenCalledWith("select_backup_sources",{mode:"single",append:true});
  expect(invoke).toHaveBeenCalledWith("upload_backup_file",{folder:"AutoBackup",index:7,name:"demo.pdf"});
  expect(view.get('input[value="files"]').element.checked).toBe(true);
  expect(view.text()).not.toContain("上次上传完成：暂无");
});

it("自动检查时间和上传时间独立展示", async () => {
  responses.media_backup = {mode:"images",lastCheck:1700000000000,lastUpload:0};
  const view = await render(Files);
  expect(view.text()).toContain("每小时");
  expect(view.text()).toContain("2023");
  expect(view.text()).toContain("上次上传完成：暂无");
});

it("浏览器书签保存、再次访问和删除", async () => {
  const view = await render(Browser);
  await view.get("#browser-address").setValue("example.org");
  await click(view,"添加书签");
  await click(view,"https://example.org/");
  expect(invoke).toHaveBeenCalledWith("open_browser",{address:"https://example.org/"});
  await click(view,"删除");
  await click(view,"取消");
  expect(view.find(".bookmark").exists()).toBe(true);
  await click(view,"删除");
  await click(view,"确认删除");
  expect(JSON.parse(localStorage.getItem("browser.bookmarks"))).toEqual([]);
  expect(view.find(".bookmark").exists()).toBe(false);
});

it("旧书签可改名，重新打开和重复收藏时保留名称", async () => {
  localStorage.setItem("browser.bookmarks",JSON.stringify(["https://example.org/"]));
  const view = await render(Browser);
  await click(view,"编辑书签");
  await view.get(".bookmark input").setValue("工作资料");
  await click(view,"保存修改");
  const next = await render(Browser);
  await next.get("#browser-address").setValue("example.org");
  await click(next,"添加书签");
  expect(next.findAll(".bookmark")).toHaveLength(1);
  expect(next.get(".bookmark").text()).toContain("工作资料");
});

it("新书签读取网页标题，支持按名称过滤", async () => {
  responses.bookmark_title = "项目文档";
  const view = await render(Browser);
  await view.get("#browser-address").setValue("example.org/docs");
  await click(view,"添加书签");
  expect(view.get(".bookmark").text()).toContain("项目文档");
  await view.get('input[type="search"]').setValue("不存在");
  expect(view.find(".bookmark").exists()).toBe(false);
});

it("无需勾选即可将分类书签写入网盘配置", async () => {
  responses.baidu_auth_status = connected;
  responses.browser_bookmarks = [{url:"https://example.org/", title:"文档", category:"工作"}];
  const view = await render(App);
  await click(view,"设置");
  expect(view.find("#include-bookmarks").exists()).toBe(false);
  expect(view.text()).toContain("全部书签的名称、分类和网址");
  invoke.mockClear();
  await view.get("#connected-backup-folder").element.form.dispatchEvent(new Event("submit", { cancelable: true }));
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("backup_configuration", {folder:"AutoBackup", bookmarks:responses.browser_bookmarks});
});

it("从配置合并书签时保留本机重命名，并拒绝脚本链接", async () => {
  const {updateBookmarks,parseBookmarks} = await import("../src/bookmarks");
  const first = {url:"https://example.org/",title:"本机"};
  await updateBookmarks("add",first.url,first.title);
  const extra = {url:"https://example.org/2",title:"新增"};
  expect(await updateBookmarks("merge","","",[{...first,title:"旧名称"},extra,extra])).toEqual([first,extra]);
  expect(() => parseBookmarks([{url:"javascript:alert(1)",title:"bad"}])).toThrow();
});

it("云端配置预览后才应用用户名和书签", async () => {
  responses.baidu_auth_status = connected;
  responses.list_file_backups = {files:[{id:"8",name:"autobackup-config-test.json",config:true,size:81}],has_more:false};
  responses.read_cloud_config = {lan_display_name:"我的手机",bookmarks:[{title:"资料",url:"https://example.org/"}]};
  const view = await render(App);
  await click(view,"设置");
  await click(view,"从百度网盘恢复");
  await click(view,"预览");
  expect(view.text()).toContain("我的手机");
  expect(invoke).not.toHaveBeenCalledWith("restore_cloud_name",expect.anything());
  await click(view,"确认恢复");
  expect(invoke).toHaveBeenCalledWith("restore_cloud_name",{name:"我的手机"});
  expect(invoke).toHaveBeenCalledWith("browser_bookmarks",expect.objectContaining({action:"merge"}));
});

it("增量更新显示复用量和实际目标下载量", async()=>{
  responses.check_update={tag:"v2",build:"123",phase:"running",size:10485760,reused:8388608,downloaded:1048576};
  const view=await render(Update);
  expect(view.text()).toContain("增量更新");
  expect(view.text()).toMatch(/本次需下载 2(\.0+)? MB/);
});

it("网盘删除文件和文件夹，取消不请求，失败保留，成功刷新", async ({ onTestFinished }) => {
  // jsdom has no native modal dialog methods.
  const proto = HTMLDialogElement.prototype;
  if (!proto.showModal) {
    proto.showModal = function () { this.open = true; };
    proto.close = function () { this.open = false; };
    onTestFinished(() => { delete proto.showModal; delete proto.close; });
  }
  responses.baidu_auth_status = connected;
  const id = "9007199254740993";
  const name = "照片 & 1.jpg";
  responses.drive_list = {items:[{name:"目录",id:"1",folder:true},{name,id,size:8}],more:false};
  const view = await render(App);
  await click(view,"网盘");
  const remove = () => view.get('[aria-label="删除 照片 & 1.jpg"]').trigger("click");
  const folder = () => view.get('[aria-label="删除 目录"]').trigger("click");
  expect(view.findAll("article .remove")).toHaveLength(2);
  await folder();
  expect(view.get("dialog").text()).toContain("所有文件和子文件夹");
  expect(view.get("dialog").text()).toContain("/目录");
  await view.get("dialog button").trigger("click");
  await remove();
  expect(view.get("dialog").text()).toContain("/" + name);
  await view.get("dialog button").trigger("click");
  expect(invoke).not.toHaveBeenCalledWith("drive_delete", expect.anything());
  responses.drive_delete = () => { throw new Error("删除失败"); };
  await remove();
  await click(view,"确认删除");
  expect(view.text()).toContain("删除失败");
  responses.drive_delete = () => { responses.drive_list = {items:[{name,id,size:8}],more:false}; };
  await folder();
  await click(view,"确认删除文件夹");
  expect(invoke).toHaveBeenCalledWith("drive_delete", {directory:"/",id:"1",name:"目录",folder:true});
  expect(view.findAll("article .remove")).toHaveLength(1);
  responses.drive_delete = () => { responses.drive_list = {items:[],more:false}; };
  await remove();
  await click(view,"确认删除");
  expect(invoke).toHaveBeenCalledWith("drive_delete", {directory:"/",id,name,folder:false});
  expect(view.find("article .remove").exists()).toBe(false);
  expect(view.text()).toContain("已删除");
});

it("网盘按目录翻页，原样下载大编号文件，视频可倍速，退出释放预览", async () => {
  responses.baidu_auth_status = connected;
  const id = "9007199254740993";
  responses.drive_list = ({directory,offset}) => directory === "/" ?
    {items:[{name:"旅行",id:"1",folder:true}], more:false} :
    {items:[offset ? {name:"图.jpg",id:"3",size:20} : {name:"海.MP4",id,size:30}],more:!offset};
  responses.drive_preview = "ticket";
  const view = await render(App);
  await click(view,"网盘");
  await view.get("[data-entry]").trigger("click");
  await flushPromises();
  await click(view,"加载更多");
  expect(invoke).toHaveBeenCalledWith("drive_list",{directory:"/旅行",offset:100});
  await view.get('[aria-label="下载 海.MP4"]').trigger("click");
  expect(invoke).toHaveBeenCalledWith("drive_download",{directory:"/旅行",id});
  await view.get("[data-entry]").trigger("click");
  await flushPromises();
  await view.get("select[aria-label=播放速度]").setValue("2");
  expect(view.get("video").element.playbackRate).toBe(2);
  await click(view,"关闭预览");
  expect(invoke).toHaveBeenCalledWith("drive_close",{ticket:"ticket"});
  await view.findAll("[data-entry]")[1].trigger("click");
  await flushPromises();
  expect(view.get("img[alt='图.jpg']").exists()).toBe(true);
});

it("未授权也能查看开发者帮助", async () => {
  const view = await render(App);
  await click(view,"设置");
  expect(view.get("details.help").text()).toContain("https://pan.baidu.com/union");
});

it("网盘授权被拒后允许刷新，非媒体文件只能下载", async () => {
  responses.baidu_auth_status = connected;
  responses.drive_list = () => { throw new Error("请检查文件列表权限"); };
  const view = await render(App);
  await click(view, "网盘");
  expect(view.text()).toContain("请检查文件列表权限");
  responses.drive_list = {items:[{name:"报告.pdf",id:"4",size:123}],more:false};
  await view.get("[aria-label='刷新目录']").trigger("click");
  await flushPromises();
  expect(view.get("[data-entry]").attributes("disabled")).toBeDefined();
  await view.get('[aria-label="下载 报告.pdf"]').trigger("click");
  expect(invoke).toHaveBeenCalledWith("drive_download", {id:"4",directory:"/"});
  expect(invoke).not.toHaveBeenCalledWith("drive_preview", expect.anything());
});

it("暂停后重置升级，忽略旧任务迟到的安装通知", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  responses.check_update = { tag:"v3", build:"103", size:10, phase:"paused", downloaded:5 };
  let resolve;
  responses.update_progress = () => new Promise(done => { resolve = done; });
  const view = await render(Update);
  await view.setProps({ expanded:true });
  await vi.advanceTimersByTimeAsync(750);
  await click(view, "重置升级");
  expect(invoke).toHaveBeenCalledWith("reset_update");
  resolve({ phase:"ready" });
  await flushPromises();
  expect(invoke).not.toHaveBeenCalledWith("finish_update");
  expect(view.find("progress").exists()).toBe(false);
  responses.check_update = { tag:"v3", build:"103", size:10 };
  await click(view, "检查升级");
  expect(view.text()).toContain("下载并升级");
});

it("重置失败时保留重试入口", async () => {
  responses.check_update = { tag:"v3", build:"103", size:10, phase:"pending" };
  responses.reset_update = () => { throw "重置失败"; };
  const view = await render(Update);
  await click(view, "重置升级");
  expect(view.text()).toContain("重置失败");
  expect(view.text()).toContain("重置升级");
});

it("按任务中断浏览器下载，保留其它任务且不允许取消已保存文件", async () => {
  responses.browser_downloads = [
    { id:"a", name:"a.zip", status:"downloading", received:20, total:null },
    { id:"b", name:"b.zip", status:"downloading", received:10, total:100 },
    { id:"c", name:"c.zip", status:"saved", detail:"Downloads/c.zip" },
  ];
  responses.cancel_browser_download = ({ id }) => {
    responses.browser_downloads.find(item => item.id === id).status = "cancelled";
  };
  const view = await render(Browser);
  expect(view.findAll(".cancel-download")).toHaveLength(2);
  await click(view, "中断下载");
  expect(invoke).toHaveBeenCalledWith("cancel_browser_download", { id:"a" });
  expect(view.text()).toContain("已中断");
  expect(view.text()).toContain("10%");
  expect(view.findAll(".cancel-download")).toHaveLength(1);
});

it("中断失败后可重试", async () => {
  responses.browser_downloads = [{ id:"x", name:"x", status:"downloading", received:0, total:null }];
  responses.cancel_browser_download = () => { throw "失败"; };
  const view = await render(Browser);
  await click(view, "中断下载");
  expect(view.text()).toContain("无法中断下载");
  expect(view.get(".cancel-download").element.disabled).toBe(false);
});

it.each(["failed", "cancelled"])("仅重试选中的 %s 下载并刷新进度", async status => {
  responses.browser_downloads = [
    { id:"old", name:"a.zip", status, detail:"旧信息" },
    { id:"done", name:"b.zip", status:"saved" },
  ];
  responses.retry_browser_download = () => {
    responses.browser_downloads = [{ id:"new", name:"a.zip", status:"downloading", received:0, total:null }];
  };
  const view = await render(Browser);
  expect(view.findAll(".retry-download")).toHaveLength(1);
  await click(view, "重试下载");
  expect(invoke).toHaveBeenCalledWith("retry_browser_download", { id:"old" });
  expect(view.text()).not.toContain("旧信息");
  expect(view.text()).toContain("中断下载");
});

it("重试被并发限制拒绝后保留重试按钮", async () => {
  responses.browser_downloads = [{ id:"old", name:"a.zip", status:"failed" }];
  responses.retry_browser_download = () => { throw "同时最多下载两个文件"; };
  const view = await render(Browser);
  await click(view, "重试下载");
  expect(view.text()).toContain("同时最多下载两个文件");
  expect(view.get(".retry-download").element.disabled).toBe(false);
});

it("浏览器直接读取百度网盘配置，确认后仅合并书签", async () => {
  responses.baidu_auth_status = connected;
  localStorage.setItem("autobackup.baidu-app-folder", "Photos");
  responses.list_file_backups = {files:[{id:"9",name:"config.json",config:true,size:99}],has_more:false};
  responses.read_cloud_config = {homepage:"https://example.org/other",lan_display_name:"旧设备",bookmarks:[{title:"云端资料",url:"https://example.org/"}]};
  const view = await render(App);
  await click(view,"浏览器");
  expect(view.find('.shelf input[type=file]').exists()).toBe(false);
  await click(view,"从网盘配置导入书签");
  expect(invoke).toHaveBeenCalledWith("list_file_backups",{folder:"Photos",offset:0});
  await click(view,"预览");
  expect(invoke).toHaveBeenCalledWith("read_cloud_config",{folder:"Photos",id:"9"});
  expect(view.text()).not.toContain("旧设备");
  expect(view.find(".bookmark").exists()).toBe(false);
  await click(view,"确认导入书签");
  expect(view.get(".bookmark").text()).toContain("云端资料");
  expect(view.get("#browser-address").element.value).toBe("https://www.baidu.com/");
  expect(invoke).not.toHaveBeenCalledWith("restore_cloud_name",expect.anything());
});

it("网盘未连接时导入书签提示先授权", async () => {
  const view = await render(App);
  await click(view,"浏览器");
  await click(view,"从网盘配置导入书签");
  expect(view.get(".shelf").text()).toContain("请先在设置中连接百度网盘");
  expect(invoke).not.toHaveBeenCalledWith("list_file_backups",expect.anything());
});

it("MKV 视频优先使用 liberika，解码失败释放内核并复用原播放链接", async () => {
  const player = Object.assign(new EventTarget(), {
    open: vi.fn(async () => ({duration: 90})), setRate: vi.fn(async () => {}), seek: vi.fn(async () => {}),
    play: vi.fn(async () => {}), destroy: vi.fn(async () => {}), currentTime: 12,
  });
  for (const api of ["VideoDecoder", "AudioDecoder", "OffscreenCanvas"]) vi.stubGlobal(api, class {});
  vi.doMock("@aimessoft/liberika-web", () => ({Player:{create:async () => player}}));
  try {
    responses.baidu_auth_status = connected;
    responses.drive_list = {items:[{name:"电影.mkv", id:"101", size:3000}],more:false};
    responses.drive_preview = {ticket:"abc",url:"http://127.0.0.1:49152/abc"};
    const view = await render(App);
    await click(view,"网盘");
    await view.get("[data-entry]").trigger("click");
    await vi.waitFor(() => expect(player.play).toHaveBeenCalled());
    expect(player.open).toHaveBeenCalledWith(responses.drive_preview.url);
    expect(view.find("video").exists()).toBe(false);
    const slider = view.get('[aria-label="播放进度"]');
    slider.element.value = "67";
    await slider.trigger("input");
    player.dispatchEvent(new Event("timeupdate"));
    await flushPromises();
    expect(slider.element.valueAsNumber).toBe(67);
    await slider.trigger("change");
    expect(player.seek).toHaveBeenCalledWith(67);
    player.dispatchEvent(new Event("error"));
    await flushPromises();
    expect(player.destroy).toHaveBeenCalledTimes(1);
    expect(view.get("video").attributes("src")).toBe(responses.drive_preview.url);
    Object.defineProperty(view.get("video").element, "duration", {value:90});
    await view.get("video").trigger("loadedmetadata");
    expect(view.get("video").element.currentTime).toBe(12);
  } finally {
    vi.doUnmock("@aimessoft/liberika-web");
    vi.unstubAllGlobals();
  }
});

it("视频直连本机流，缓冲超时后可重新取票并继续播放", async () => {
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout"]});
  responses.baidu_auth_status = connected;
  responses.drive_list = {items:[{name:"旅行.mp4", id:"76", size:1e9}],more:false};
  responses.drive_preview = {ticket:"first",url:"http://127.0.0.1:49152/first"};
  const view = await render(App);
  await click(view,"网盘");
  await view.get("[data-entry]").trigger("click");
  await flushPromises();
  expect(view.get("video").attributes("src")).toBe(responses.drive_preview.url);
  expect(view.text()).toContain("正在缓冲");
  await view.get("video").trigger("canplay");
  await vi.advanceTimersByTimeAsync(35000);
  expect(view.find("video").exists()).toBe(true);
  await view.get("video").trigger("waiting");
  await vi.advanceTimersByTimeAsync(299_000);
  expect(view.find("video").exists()).toBe(true);
  expect(view.text()).toContain("正在缓冲");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(view.text()).toContain("缓冲超时");
  expect(invoke).toHaveBeenCalledWith("drive_close",{ticket:"first"});
  responses.drive_preview = {ticket:"second",url:"http://127.0.0.1:49153/second"};
  await click(view,"重试播放");
  expect(view.get("video").attributes("src")).toBe(responses.drive_preview.url);
  await click(view,"关闭预览");
  expect(invoke).toHaveBeenCalledWith("drive_close",{ticket:"second"});
  expect(invoke).not.toHaveBeenCalledWith("drive_download",expect.anything());
});

async function androidVideo() {
  responses.baidu_auth_status = connected;
  responses.drive_list = { items:[{ name:"相机.mp4", id:"76", size:1e9 }], more:false };
  responses.drive_preview = { ticket:"movie", url:"http://127.0.0.1:49152/movie", native_video:true };
  const view = await render(App);
  await click(view, "网盘");
  await view.get("[data-entry]").trigger("click");
  await flushPromises();
  return view;
}

it("Android 视频缓冲有进展时保持播放，停滞后手动切换系统播放器并保留进度", async () => {
  vi.useFakeTimers({ toFake:["setTimeout", "clearTimeout"] });
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  try {
    let dismiss;
    responses.drive_native_video = () => new Promise(resolve => { dismiss = resolve; });
    const view = await androidVideo();
    const video = view.get("video");
    let end = 0;
    Object.defineProperty(video.element, "buffered", { value:{ length:1, end:() => end } });
    video.element.currentTime = 4.25;
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(10000);
      end += 2;
      await video.trigger("progress");
    }
    expect(view.find("video").exists()).toBe(true);
    await vi.advanceTimersByTimeAsync(299_000);
    await video.trigger("progress");
    expect(view.text()).toContain("正在缓冲");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(view.text()).toContain("视频缓冲较慢");
    expect(invoke).not.toHaveBeenCalledWith("drive_native_video", expect.anything());
    await click(view, "使用系统播放器");
    expect(invoke).toHaveBeenCalledWith("drive_native_video", { ticket:"movie", position:4250 });
    expect(view.find("video").exists()).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
    expect(invoke).not.toHaveBeenCalledWith("drive_close", expect.anything());
    dismiss();
    await flushPromises();
    expect(invoke).toHaveBeenCalledWith("drive_close", { ticket:"movie" });
    expect(view.find("[role=dialog]").exists()).toBe(false);
  } finally { play.mockRestore(); load.mockRestore(); }
});

it("Android 视频首帧没有进展时只允许手动切换，关闭后迟到的错误不影响新预览", async () => {
  vi.useFakeTimers({ toFake:["setTimeout", "clearTimeout"] });
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockReturnValue(new Promise(() => {}));
  const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  try {
    let reject;
    responses.drive_native_video = () => new Promise((_, fail) => { reject = fail; });
    const view = await androidVideo();
    await vi.advanceTimersByTimeAsync(31000);
    expect(invoke).not.toHaveBeenCalledWith("drive_native_video", expect.anything());
    await click(view, "使用系统播放器");
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "drive_native_video")).toHaveLength(1);
    await click(view, "关闭预览");
    responses.drive_preview = { ticket:"next", url:"http://127.0.0.1:49153/next", native_video:true };
    await view.get("[data-entry]").trigger("click");
    await flushPromises();
    reject("系统播放器读取视频失败");
    await flushPromises();
    expect(view.get("video").attributes("src")).toBe(responses.drive_preview.url);
    expect(view.text()).not.toContain("重试播放");
  } finally { play.mockRestore(); load.mockRestore(); }
});

it("Android 视频自动播放被拦截时等待点击，不误报超时，系统播放失败可重试", async () => {
  vi.useFakeTimers({ toFake:["setTimeout", "clearTimeout"] });
  const play = vi.spyOn(HTMLMediaElement.prototype, "play")
    .mockRejectedValueOnce(new DOMException("gesture", "NotAllowedError")).mockResolvedValue(undefined);
  const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  try {
    responses.drive_native_video = () => Promise.reject("系统播放器无法解码此视频");
    const view = await androidVideo();
    await vi.advanceTimersByTimeAsync(35000);
    await click(view, "播放视频");
    expect(play).toHaveBeenCalledTimes(2);
    await view.get("video").trigger("playing");
    await click(view, "使用系统播放器");
    expect(invoke).toHaveBeenCalledWith("drive_native_video", { ticket:"movie", position:0 });
    expect(view.text()).toContain("系统播放器无法解码此视频");
    expect(view.text()).toContain("重试播放");
    expect(invoke).toHaveBeenCalledWith("drive_close", { ticket:"movie" });
  } finally { play.mockRestore(); load.mockRestore(); }
});

it("视频链接迟到时释放过期会话，避免卡住目录", async () => {
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout"]});
  responses.baidu_auth_status = connected;
  responses.drive_list = {items:[{name:"a.mp4",id:"8",size:999}],more:false};
  let finish;
  responses.drive_preview = () => new Promise(done => { finish = done; });
  const view = await render(App);
  await click(view,"网盘");
  await view.get("[data-entry]").trigger("click");
  await vi.advanceTimersByTimeAsync(309_000);
  expect(view.text()).toContain("正在获取网盘链接");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(view.text()).toContain("超时");
  finish({ticket:"late",url:"http://127.0.0.1:50000/late"});
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("drive_close",{ticket:"late"});
  expect(view.find("video").exists()).toBe(false);
});

it("系统返回依次关闭音频预览、回到父目录、最后才交给退出确认", async () => {
  responses.baidu_auth_status = connected;
  responses.drive_list = ({directory}) => ({items:directory === "/" ?
    [{id:"1",name:"音乐",folder:true}] : [{id:"2",name:"歌曲.MP3",size:12345}],more:false});
  responses.drive_preview = {ticket:"track",url:"http://127.0.0.1:48999/track"};
  const view = await render(App);
  const back = () => window.dispatchEvent(new Event("autobackup-back",{cancelable:true}));
  await click(view,"网盘");
  for (let i=0;i<2;i++) {
    await view.get("[data-entry]").trigger("click");
    await flushPromises();
  }
  expect(view.get("audio").attributes("src")).toBe(responses.drive_preview.url);
  await view.get("audio").trigger("canplay");
  await view.get("select[aria-label=播放速度]").setValue("1.5");
  expect(view.get("audio").element.playbackRate).toBe(1.5);
  expect(back()).toBe(false);
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("drive_close",{ticket:"track"});
  expect(view.find("audio").exists()).toBe(false);
  expect(view.text()).toContain("歌曲.MP3");
  expect(back()).toBe(false);
  await flushPromises();
  expect(view.get("[data-entry]").text()).toContain("音乐");
  expect(back()).toBe(true);
  expect(invoke).not.toHaveBeenCalledWith("drive_download",expect.anything());
});

it("网盘 JPG 优先使用本机流，失败仅回退一次并在重试时换票", async () => {
  responses.baidu_auth_status = connected;
  responses.drive_list = {items:[{id:"5",name:"照片.jpg",size:20}],more:false};
  responses.drive_preview = {ticket:"one",url:"http://127.0.0.1:45001/one"};
  const view = await render(App);
  await click(view,"网盘");
  await view.get("[data-entry]").trigger("click");
  await flushPromises();
  const image = () => view.get("img[alt='照片.jpg']");
  expect(image().attributes("src")).toBe(responses.drive_preview.url);
  await image().trigger("error");
  expect(image().attributes("src")).toBe("drive://localhost/one");
  await image().trigger("error");
  expect(invoke).toHaveBeenCalledWith("drive_close",{ticket:"one"});
  responses.drive_preview = {ticket:"two",url:"http://127.0.0.1:45002/two"};
  await click(view,"重试预览");
  expect(image().attributes("src")).toBe(responses.drive_preview.url);
});

it("系统返回可取消正在获取的预览", async () => {
  responses.baidu_auth_status = connected;
  responses.drive_list = {items:[{id:"5",name:"照片.jpg",size:20}],more:false};
  let finish;
  responses.drive_preview = () => new Promise(resolve => {finish=resolve;});
  const view = await render(App);
  await click(view,"网盘");
  await view.get("[data-entry]").trigger("click");
  expect(window.dispatchEvent(new Event("autobackup-back",{cancelable:true}))).toBe(false);
  finish("late");
  await flushPromises();
  expect(view.find("[role=dialog]").exists()).toBe(false);
  expect(invoke).toHaveBeenCalledWith("drive_close",{ticket:"late"});
});

it("退出弹窗可通过返回取消，仅明确确认时退出", async () => {
  const view = await render(App);
  window.dispatchEvent(new Event("autobackup-exit"));
  await flushPromises();
  expect(view.text()).toContain("确认退出");
  expect(window.dispatchEvent(new Event("autobackup-back",{cancelable:true}))).toBe(false);
  await flushPromises();
  expect(view.find("dialog").exists()).toBe(false);
  expect(invoke).not.toHaveBeenCalledWith("plugin:app|exit",expect.anything());
  window.dispatchEvent(new Event("autobackup-exit"));
  await flushPromises();
  await click(view,"确认退出");
  expect(invoke).toHaveBeenCalledWith("plugin:app|exit",{code:0});
});

it("MP3 自动播放被拦截时允许手动播放，不重新请求链接", async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype,"play")
    .mockRejectedValueOnce(new DOMException("blocked","NotAllowedError"))
    .mockResolvedValue(undefined);
  try {
    responses.baidu_auth_status = connected;
    responses.drive_list = {items:[{id:"7",name:"歌曲.Mp3 ",size:12345}],more:false};
    responses.drive_preview = {ticket:"mp3",url:"http://127.0.0.1:49123/mp3"};
    const view = await render(App);
    await click(view,"网盘");
    await view.get("[data-entry]").trigger("click");
    await flushPromises();
    expect(view.get("audio").attributes("src")).toBe(responses.drive_preview.url);
    expect(play).toHaveBeenCalledTimes(1);
    await click(view,"播放音频");
    expect(play).toHaveBeenCalledTimes(2);
    await view.get("audio").trigger("playing");
    expect(view.text()).not.toContain("播放音频");
    expect(invoke.mock.calls.filter(([cmd])=>cmd==="drive_preview")).toHaveLength(1);
  } finally { play.mockRestore(); }
});

it("自定义书签分类支持新增、筛选、修改、清空和重新加载", async () => {
  localStorage.setItem("browser.bookmarks", JSON.stringify(["https://old.example/"]));
  const view = await render(Browser);
  await view.get("#browser-address").setValue("example.org");
  await view.get('[aria-label="新书签分类"]').setValue("  工作  ");
  await click(view, "添加书签");
  await click(view, "未分类");
  expect(view.findAll(".bookmark")).toHaveLength(1);
  expect(view.get(".bookmark").text()).toContain("old.example");
  await click(view, "工作");
  await click(view, "编辑书签");
  await view.get('[aria-label="书签分类"]').setValue("资料");
  await click(view, "保存修改");
  const next = await render(Browser);
  await click(next, "资料");
  expect(next.findAll(".bookmark")).toHaveLength(1);
  await click(next, "编辑书签");
  await next.get('[aria-label="选择已有分类"]').setValue("");
  await click(next, "保存修改");
  expect(next.find(".groups").exists()).toBe(false);
  expect(next.findAll(".bookmark")).toHaveLength(2);
});

it("网盘导入保留本机分类并恢复新网址分类", async () => {
  const { updateBookmarks } = await import("../src/bookmarks");
  const url = "https://example.org/";
  await updateBookmarks("add", url, "首页", [], "本机");
  const extra = {url:"https://example.org/docs",title:"文档",category:"资料"};
  expect(await updateBookmarks("merge", "", "", [{url,title:"旧",category:"云端"},extra]))
    .toEqual([{url,title:"首页",category:"本机"}, extra]);
});

it("可同时观看两台设备并向其中一台投屏，独立关闭且离开页面停止采集", async () => {
  const phone = { name:"手机", link:"http://192.168.1.3:8080/share" };
  responses.screen_platform = "android";
  responses.screen_active = true;
  responses.screen_read = ({ link }) => link === peer.link ? "YQ==" : "Yg==";
  const view = mount(ScreenCast, { props: { peers: [peer, phone] } });
  await flushPromises();
  await click(view, "观看投屏");
  await click(view, "观看投屏");
  expect(view.findAll("figure img").map(img => img.attributes("src"))).toEqual([
    "data:image/jpeg;base64,YQ==", "data:image/jpeg;base64,Yg=="
  ]);
  await click(view, "向对方投屏");
  expect(view.get("select").element.value).toBe("1440");
  expect(invoke).toHaveBeenCalledWith("screen_start", { link: peer.link, edge: 1440 });
  expect(view.findAll("figure")).toHaveLength(2);
  await click(view, "停止观看");
  expect(view.get("figure").text()).toContain("手机");
  expect(view.text()).toContain("正在投屏");
  view.unmount();
  expect(invoke).toHaveBeenCalledWith("screen_stop");
});

it("拒绝投屏授权不影响观看，断开后清除画面", async () => {
  responses.screen_platform = "android";
  responses.screen_start = () => { throw "录屏未授权"; };
  responses.screen_read = () => { throw "等待对方投屏"; };
  const view = mount(ScreenCast, { props: { peers: [peer] } });
  await flushPromises();
  await click(view, "向对方投屏");
  expect(view.text()).toContain("录屏未授权");
  await click(view, "观看投屏");
  expect(view.get("figure").text()).toContain("等待对方投屏");
  await view.setProps({ peers: [] });
  expect(view.find("figure").exists()).toBe(false);
});

it.each([["mp4","video"],["mp3","audio"]])("网盘 %s 加载失败自动换链接一次并保留进度，避免重试循环", async (ext, tag) => {
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  try {
    responses.baidu_auth_status = connected;
    responses.drive_list = { items: [{ id:"22", name:"文件." + ext, size:102400 }], more:false };
    let count = 0;
    responses.drive_preview = () => ({ ticket:String(++count), url:"http://127.0.0.1:4000/" + count });
    const view = await render(App);
    await click(view,"网盘");
    await view.get("[data-entry]").trigger("click");
    await flushPromises();
    const first = view.get(tag);
    first.element.currentTime = 18;
    await first.trigger("error");
    await flushPromises();
    expect(invoke).toHaveBeenCalledWith("drive_close", { ticket:"1" });
    const next = view.get(tag);
    expect(next.attributes("src")).toBe("http://127.0.0.1:4000/2");
    Object.defineProperty(next.element,"duration",{value:60});
    await next.trigger("loadedmetadata");
    expect(next.element.currentTime).toBe(18);
    await next.trigger("error");
    await flushPromises();
    expect(count).toBe(2);
    expect(view.text()).toContain("重试播放");
    await click(view,"重试播放");
    expect(count).toBe(3);
  } finally { play.mockRestore(); }
});

it("手机和 Mac 使用相同 VPN 地址但端口不同，扫码时直接提示且不发送配对码", async () => {
  Object.assign(responses.lan_sharing_status, { enabled:true, scanner:true, address:"172.19.0.1:44673" });
  const view = await render(Sharing);
  responses.lan_scan_pair = "autobackup://pair/v1/172.19.0.1:51541/abcdef012345";
  await click(view, "扫码连接");
  expect(view.get('[role="alert"]').text()).toContain("两端 IP 相同");
  expect(view.find(".pairing").exists()).toBe(false);
  expect(invoke.mock.calls.some(([cmd]) => cmd === "lan_sharing_connect")).toBe(false);
});

it("多网卡可指定共享使用的无线地址", async () => {
  responses.lan_sharing_status.interfaces = [{name:"en1",ip:"10.0.0.2"},{name:"en0",ip:"192.168.1.50"}];
  const view = await render(Sharing);
  await view.get("#lan-interface").setValue("192.168.1.50");
  await view.get("#lan-name").setValue("Mac");
  await view.get("form").trigger("submit");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("lan_sharing_start", {name:"Mac",localIp:"192.168.1.50"});
});

it("扫码只预填局域网目标，确认后才发送配对请求", async () => {
  Object.assign(responses.lan_sharing_status, {
    enabled:true, scanner:true, address:"192.168.0.2:49152", pin:"112233445566"
  });
  const view = await render(Sharing);
  await click(view, "出示二维码");
  expect(view.find(".qr svg").exists()).toBe(true);
  responses.lan_scan_pair = "autobackup://pair/v1/192.168.0.3:43210/abcdef012345";
  await click(view, "扫码连接");
  expect(view.find(".qr").exists()).toBe(false);
  expect(view.get("#pair-code").element.value).toBe("abcdef012345");
  expect(invoke.mock.calls.some(([name])=>name==="lan_sharing_connect")).toBe(false);
  await view.get(".pairing").trigger("submit");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("lan_sharing_connect", {
    device:{name:"192.168.0.3",ip:"192.168.0.3",port:43210},pin:"abcdef012345"
  });
  expect(view.find(".pairing").exists()).toBe(false);
});

it("取消扫码、普通网址和外网二维码都不发起配对", async () => {
  Object.assign(responses.lan_sharing_status, { enabled:true, scanner:true });
  const view = await render(Sharing);
  for (const value of ["", "https://example.org", "autobackup://pair/v1/8.8.8.8:443/1234567890ab"]) {
    responses.lan_scan_pair = value;
    await click(view, "扫码连接");
    expect(view.find(".pairing").exists()).toBe(false);
    expect(view.find('[role="alert"]').exists()).toBe(!!value);
  }
  expect(invoke.mock.calls.some(([name])=>name==="lan_sharing_connect")).toBe(false);
});

it("发现失败仍能按地址配对，排除本机、非法端口和外网地址", async () => {
  Object.assign(responses.lan_sharing_status, { enabled:true, address:"10.0.0.1:5555", error:"附近设备发现不可用" });
  const view = await render(Sharing);
  await click(view, "手动连接");
  await view.get("#pair-code").setValue("ab1234567890");
  for (const addr of ["10.0.0.1:5555","10.0.0.7:0","10.0.0.3:65536","192.168.0.300:80","172.32.0.1:8080","localhost:3000"]) {
    await view.get("#device-address").setValue(addr);
    await view.get(".pairing").trigger("submit");
    await flushPromises();
    expect(invoke.mock.calls.some(([name])=>name==="lan_sharing_connect")).toBe(false);
  }
  await view.get("#device-address").setValue("172.16.1.2:32123");
  await view.get(".pairing").trigger("submit");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("lan_sharing_connect", {
    device:{name:"172.16.1.2",ip:"172.16.1.2",port:32123},pin:"ab1234567890"
  });
});

it("短暂掉线显示重连，单独断开不关闭其他设备", async () => {
  const other = { name:"平板", link:"http://192.168.1.8:8712/tablet" };
  Object.assign(responses.lan_sharing_status, {enabled:true, connections:[peer,other], reconnecting:[peer.link]});
  responses.lan_sharing_disconnect = () => { responses.lan_sharing_status.connections = [other]; };
  const view = await render(Sharing);
  expect(view.text()).toContain("正在重连");
  await click(view, "聊天与共享");
  await click(view,"断开");
  expect(invoke).toHaveBeenCalledWith("lan_sharing_disconnect",{link:peer.link});
  expect(view.text()).toContain("平板");
  expect(view.find("#share-text").exists()).toBe(false);
  expect(invoke.mock.calls.some(([name])=>name==="lan_sharing_stop")).toBe(false);
});

it("Android 在 Worker 探测解码能力，硬解失败后重建 liberika 并恢复位置", async () => {
  const players = [0, 1].map(() => Object.assign(new EventTarget(), {
    open: vi.fn(async () => ({duration: 90})), setRate: vi.fn(async () => {}),
    play: vi.fn(async () => {}), destroy: vi.fn(async () => {}), currentTime: 12,
    seek: vi.fn(async () => {}),
  }));
  const create = vi.fn().mockResolvedValueOnce(players[0]).mockResolvedValueOnce(players[1]);
  vi.stubGlobal("OffscreenCanvas", class {});
  vi.doMock("@aimessoft/liberika-web", () => ({ Player: { create } }));
  try {
    const view = await androidVideo();
    await vi.waitFor(() => expect(players[0].play).toHaveBeenCalled());
    players[0].dispatchEvent(new Event("timeupdate"));
    players[0].dispatchEvent(new Event("error"));
    players[0].dispatchEvent(new Event("error"));
    await vi.waitFor(() => expect(players[1].play).toHaveBeenCalled());
    expect(players[0].destroy).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[1][0].canvas).not.toBe(create.mock.calls[0][0].canvas);
    expect(create.mock.calls[1][0].renderer).toBe("webgl2");
    expect(players[1].open).toHaveBeenCalledWith(responses.drive_preview.url, {hardwareDecode:false});
    expect(players[1].seek).toHaveBeenCalledWith(12);
    expect(view.find("video").exists()).toBe(false);
    players[1].dispatchEvent(new Event("error"));
    await flushPromises();
    expect(view.get("video").attributes("src")).toBe(responses.drive_preview.url);
    expect(invoke).not.toHaveBeenCalledWith("drive_native_video", expect.anything());
  } finally {
    vi.doUnmock("@aimessoft/liberika-web");
    vi.unstubAllGlobals();
  }
});

it("设置按需打开本机日志，支持翻页、刷新和关闭", async () => {
  const view = await render(App);
  await click(view, "设置");
  expect(invoke).not.toHaveBeenCalledWith("read_system_log", expect.anything());
  responses.read_system_log = ({offset}) => offset ? ["1 较早记录\n", null] : ["2 开始\n3 最新记录\n", 20];
  await click(view, "打开系统日志");
  expect(view.get("pre").text().indexOf("最新记录")).toBeLessThan(view.get("pre").text().indexOf("开始"));
  await click(view, "查看更早日志");
  expect(view.text()).toContain("较早记录");
  responses.read_system_log = () => Promise.reject("private error");
  await click(view, "刷新日志");
  expect(view.text()).toContain("无法读取日志");
  expect(view.text()).not.toContain("private error");
  await click(view, "关闭系统日志");
  expect(view.find("#system-log").exists()).toBe(false);
});

it("一键清除同时清空日志内容和旧页游标，不阻止读取新日志", async () => {
  const view = await render(App);
  await click(view, "设置");
  responses.read_system_log = ["3 原记录\n", 20];
  await click(view, "打开系统日志");
  let finish;
  responses.clear_system_log = () => new Promise(resolve => { finish = resolve; });
  await click(view, "一键清除日志");
  expect(view.get(".clear-logs").element.disabled).toBe(true);
  expect(view.get("#system-log pre").text()).toContain("原记录");
  expect(view.findAll("#system-log button").every(b => b.element.disabled)).toBe(true);
  finish();
  await flushPromises();
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "clear_system_log")).toHaveLength(1);
  expect(view.get("#system-log pre").text()).toBe("");
  expect(view.get("#system-log").text()).toContain("已清除全部系统日志");
  expect(view.get("#system-log").text()).not.toContain("查看更早日志");
  responses.read_system_log = ["5 浏览器退出清理 · Cookie\n", null];
  await click(view, "刷新日志");
  expect(view.get("#system-log pre").text()).toContain("浏览器退出清理");
  expect(view.get("#system-log").text()).not.toContain("已清除全部系统日志");
});

it("清除失败时保留内容与翻页功能，隐藏原始错误", async () => {
  const view = await render(App);
  await click(view, "设置");
  responses.read_system_log = ["3 原记录\n", 20];
  responses.clear_system_log = () => Promise.reject("private path");
  await click(view, "打开系统日志");
  await click(view, "一键清除日志");
  const panel = view.get("#system-log");
  expect(panel.text()).toContain("未能清除全部日志");
  expect(panel.text()).toContain("原记录");
  expect(panel.text()).toContain("查看更早日志");
  expect(panel.text()).not.toContain("private path");
  expect(panel.get(".clear-logs").element.disabled).toBe(false);
});

it("诊断日志关联配对阶段、耗时和状态，跳过正常轮询，不传递配对码或原始错误", async () => {
  const { invoke: traced } = await import("../src/diagnostics");
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  try {
    responses.lan_sharing_connect = () => Promise.reject("secret URL");
    await expect(traced("lan_sharing_connect", {pin:"private"})).rejects.toBe("secret URL");
    await traced("lan_sharing_status");
    const calls = invoke.mock.calls.filter(([cmd]) => cmd === "write_system_log");
    const trace = calls[0][1].details.trace;
    expect(trace).toEqual(expect.any(Number));
    expect(calls).toEqual([
      ["write_system_log", {event:"lan_sharing_connect", state:"start", details:{trace, step:"pin"}}],
      ["write_system_log", {event:"lan_sharing_connect", state:"error",
        details:{trace, step:"pin", reason:"unknown", elapsedMs:expect.any(Number)}}],
    ]);
    expect(JSON.stringify(calls)).not.toMatch(/private|secret URL/);
  } finally { vi.unstubAllGlobals(); }
});

it("liberika 慢速初始化和视频读取不会因等待时间切换解码器，首帧显示后才结束加载", async () => {
  vi.useFakeTimers({ toFake:["setTimeout","clearTimeout","setInterval","clearInterval","Date"] });
  let initialize, load;
  const player = Object.assign(new EventTarget(), {
    open: vi.fn(() => new Promise(resolve => { load = resolve; })),
    setRate: vi.fn(async () => {}), play: vi.fn(async () => {}),
    destroy: vi.fn(async () => {}), currentTime: 0, stats: {},
  });
  const create = vi.fn(() => new Promise(resolve => { initialize = resolve; }));
  vi.stubGlobal("OffscreenCanvas", class {});
  vi.doMock("@aimessoft/liberika-web", () => ({ Player: { create } }));
  try {
    const view = await androidVideo();
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(view.text()).toContain("正在初始化 liberika");
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    expect(view.text()).toContain("已等待 12:");
    expect(create).toHaveBeenCalledTimes(1);
    expect(view.text()).not.toContain("软件解码");
    initialize(player);
    await flushPromises();
    expect(view.text()).toContain("正在读取视频信息");
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(create).toHaveBeenCalledTimes(1);
    load({ duration: 90 });
    await flushPromises();
    expect(player.setRate).not.toHaveBeenCalled();
    expect(player.play).toHaveBeenCalledTimes(1);
    expect(view.text()).toContain("正在缓冲首帧");
    player.stats.hasVideo = true;
    player.dispatchEvent(new Event("stats"));
    await flushPromises();
    expect(view.find(".media-loading").exists()).toBe(false);
    expect(view.find("canvas").exists()).toBe(true);
    await click(view, "关闭预览");
    expect(player.destroy).toHaveBeenCalledTimes(1);
  } finally {
    vi.doUnmock("@aimessoft/liberika-web");
    vi.unstubAllGlobals();
  }
});

it("关闭长时间加载的 liberika 释放流，迟到的初始化结果不会播放或切换解码器", async () => {
  vi.useFakeTimers({ toFake:["setTimeout","clearTimeout","setInterval","clearInterval","Date"] });
  let finish;
  const player = Object.assign(new EventTarget(), {
    open: vi.fn(), play: vi.fn(), destroy: vi.fn(async () => {}),
  });
  const create = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  vi.stubGlobal("OffscreenCanvas", class {});
  vi.doMock("@aimessoft/liberika-web", () => ({ Player: { create } }));
  try {
    const view = await androidVideo();
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(600_000);
    await click(view, "关闭预览");
    expect(invoke).toHaveBeenCalledWith("drive_close", {ticket:"movie"});
    finish(player);
    await flushPromises();
    expect(player.destroy).toHaveBeenCalledTimes(1);
    expect(player.open).not.toHaveBeenCalled();
    expect(player.play).not.toHaveBeenCalled();
    expect(view.find(".media-loading").exists()).toBe(false);
    expect(create).toHaveBeenCalledTimes(1);
  } finally {
    vi.doUnmock("@aimessoft/liberika-web");
    vi.unstubAllGlobals();
  }
});

it("取得网盘链接后立即播放，关闭和切换后忽略上一段的缓存回调", async () => {
  const view = await androidVideo();
  expect(view.get("video").attributes("src")).toBe(responses.drive_preview.url);
  const old = cacheProgress();
  await click(view, "关闭预览");
  expect(invoke).toHaveBeenCalledWith("drive_close", { ticket:"movie" });
  responses.drive_preview = { ticket:"next", url:"http://127.0.0.1:49153/next", native_video:true };
  await view.get("[data-entry]").trigger("click");
  await flushPromises();
  cacheProgress().onmessage([300, 800]);
  old.onmessage([512, 1024]);
  old.onmessage(null);
  await flushPromises();
  expect(view.get("video").attributes("src")).toBe(responses.drive_preview.url);
  expect(view.text()).toContain("后台缓存 300 B / 800 B");
});

it("临时文件写入失败时继续播放，保留播放位置和链接", async () => {
  const view = await androidVideo();
  const video = view.get("video").element;
  video.currentTime = 13;
  cacheProgress().onmessage(null);
  await flushPromises();
  expect(view.text()).not.toContain("后台缓存");
  expect(view.text()).not.toContain("重试播放");
  expect(view.get("video").element).toBe(video);
  expect(video.currentTime).toBe(13);
  expect(invoke).not.toHaveBeenCalledWith("drive_close", expect.anything());
});

it("浏览器 UA 在手机、电脑、手动输入与系统默认间切换并保留选择", async () => {
  const view = await render(Browser);
  await view.get("#browser-address").setValue("example.com");
  for (const [mode, expected] of [["mobile", /Android.*Mobile/], ["desktop", /Windows NT/]]) {
    await view.get("#ua-mode").setValue(mode);
    await view.get("form").trigger("submit");
    expect(invoke).toHaveBeenCalledWith("open_browser", {
      address:"example.com", userAgent:expect.stringMatching(expected),
      ...(mode === "desktop" ? {desktopMode:true} : {}),
    });
  }
  await view.get("#ua-mode").setValue("custom");
  await view.get("textarea").setValue("Example/1.2 (custom)");
  const next = await render(Browser);
  expect(next.get("#ua-mode").element.value).toBe("custom");
  expect(next.get("textarea").element.value).toBe("Example/1.2 (custom)");
  await next.vm.openWindow();
  expect(invoke).toHaveBeenCalledWith("open_browser", {address:"https://www.baidu.com/",userAgent:"Example/1.2 (custom)"});
  await next.get("#ua-mode").setValue("system");
  await next.vm.openWindow();
  expect(invoke).toHaveBeenCalledWith("open_browser", {address:"https://www.baidu.com/"});
});

it("自定义 UA 拒绝空值、换行、非 ASCII 和超长输入", async () => {
  const view = await render(Browser);
  await view.get("#ua-mode").setValue("custom");
  for (const invalid of ["  ", "agent\nX-Test: value", "中文", "a".repeat(513)]) {
    await view.get("textarea").setValue(invalid);
    await view.vm.openWindow();
    expect(view.get("textarea").attributes("aria-invalid")).toBe("true");
    expect(invoke).not.toHaveBeenCalledWith("open_browser",expect.anything());
  }
});

it("视频自动边缓存边播放，后台缓存完成后保持同一播放器和进度", async () => {
  const view = await androidVideo();
  const progress = cacheProgress();
  progress.onmessage([256000, 1000000]);
  await flushPromises();
  const video = view.get("video").element;
  video.currentTime = 12;
  expect(view.text()).toContain("后台缓存");
  progress.onmessage([1000000, 1000000]);
  await flushPromises();
  expect(view.text()).not.toContain("后台缓存");
  expect(view.get("video").element).toBe(video);
  expect(video.currentTime).toBe(12);
  await click(view, "关闭预览");
  expect(invoke.mock.calls.filter(([op]) => op === "drive_close")).toHaveLength(1);
});

it("设置首页后独立备份，重新进入浏览器使用保存的网址，可恢复默认", async () => {
  responses.baidu_auth_status = connected;
  const view = await render(App);
  await click(view, "浏览器");
  await view.get("#browser-address").setValue("example.org/start?q=1");
  await click(view, "设为首页");
  const homepage = "https://example.org/start?q=1";
  expect(invoke).toHaveBeenCalledWith("backup_configuration", { folder: "AutoBackup", bookmarks: [], homepage });
  await click(view, "局域网互传");
  await click(view, "浏览器");
  expect(invoke).toHaveBeenCalledWith("open_browser", { address: homepage });
  await view.get("#browser-address").setValue("other.example");
  await click(view, "打开首页");
  expect(view.get("#browser-address").element.value).toBe(homepage);
  await click(view, "恢复默认");
  expect(invoke).toHaveBeenCalledWith("backup_configuration", { folder: "AutoBackup", bookmarks: [], homepage: "https://www.baidu.com/" });
});

it("不将含账号密码的网址、脚本和应用内部地址设为首页", async () => {
  const view = await render(Browser);
  await view.get("#browser-address").setValue("https://example.org");
  await click(view,"设为首页");
  for (const bad of ["https://user:pw@example.org", "javascript:alert(1)", "https://ipc.localhost./", "file:///tmp/example"]) {
    await view.get("#browser-address").setValue(bad);
    await click(view,"设为首页");
    expect(view.text()).toContain("无法保存首页");
  }
  await click(view,"打开首页");
  expect(invoke).toHaveBeenCalledWith("open_browser",{address:"https://example.org/"});
});

it("仅含首页的配置确认后生效，旧配置保持本机首页", async () => {
  responses.baidu_auth_status = connected;
  responses.list_file_backups = {files:[{id:"9",name:"config.json",config:true,size:90}],has_more:false};
  const homepage = "https://example.org/cloud";
  responses.read_cloud_config = {homepage};
  const view = await render(App);
  await click(view,"浏览器");
  await click(view,"设置");
  await click(view,"从百度网盘恢复");
  await click(view,"预览");
  expect(view.text()).toContain(homepage);
  expect(view.get("#browser-address").element.value).not.toBe(homepage);
  await click(view,"确认恢复");
  expect(view.get("#browser-address").element.value).toBe(homepage);
  responses.read_cloud_config = {lan_display_name:"老手机"};
  await click(view,"预览");
  await click(view,"确认恢复");
  expect(view.get("#browser-address").element.value).toBe(homepage);
  expect(invoke).not.toHaveBeenCalledWith("open_browser",{address:homepage});
});

it("网盘长文件名保留完整标题，紧凑操作按钮有明确的无障碍名称", async () => {
  responses.baidu_auth_status = connected;
  const name = "超长视频文件名" + "abcdefghijklmnop".repeat(8) + ".mp4";
  responses.drive_list = {items:[{name,id:"77",size:1048576},{name:"超长文件夹".repeat(10),id:"78",folder:true}],more:false};
  const view = await render(App);
  await click(view, "网盘");
  const rows = view.findAll(".listing article");
  expect(rows).toHaveLength(2);
  expect(rows[0].get(".file-name").text()).toBe(name);
  expect(rows[0].get(".file-name").attributes("title")).toBe(name);
  expect(rows[0].get(".entry-info small").text()).toContain("播放");
  const download = rows[0].get('.file-action[aria-label="下载 ' + name + '"]');
  const remove = rows[0].get('.file-action[aria-label="删除 ' + name + '"]');
  expect(download.get("svg").attributes("width")).toBe("14");
  expect(remove.get("svg").attributes("width")).toBe("14");
  expect(rows[1].find('.file-action[title="下载"]').exists()).toBe(false);
  await download.trigger("click");
  expect(invoke).toHaveBeenCalledWith("drive_download", {id:"77",directory:"/"});
});

it("待备份和网盘备份列表共用单行文件名，保留完整名称和独立的文件大小", async () => {
  const name = "旅行照片 2026_".repeat(30) + ".jpg";
  responses.select_backup_sources = { items: [{index:5,name}] };
  responses.list_file_backups = {files:[{id:"7",name,size:1024}],has_more:false};
  const view = await render(Files);
  await click(view, "选择文件");
  await click(view, "查看网盘备份");
  await view.get('[aria-label="打开图片文件夹"]').trigger("click");
  for (const selector of [".file-choice", ".cloud-file"]) {
    const label = view.get(selector + " .file-name");
    expect(label.text()).toBe(name);
    expect(label.attributes("title")).toBe(name);
  }
  expect(view.get(".cloud-file small").text()).toBe("1.0 KB");
  expect(view.get(".cloud-file button").attributes("aria-label")).toBe("下载 " + name);
});

it.each([idle,connected])("设置可直接编辑首页并按连接状态备份 $status", async state => {
  responses.baidu_auth_status = state;
  const view = await render(App);
  await click(view,"设置");
  const field = view.get("#homepage-url");
  await field.setValue("javascript:alert(1)");
  await view.get(".home-settings form").trigger("submit");
  await flushPromises();
  expect(field.attributes("aria-invalid")).toBe("true");
  expect(invoke).not.toHaveBeenCalledWith("backup_configuration",expect.anything());
  await field.setValue("example.org/home?q=1");
  await view.get(".home-settings form").trigger("submit");
  await flushPromises();
  const homepage = "https://example.org/home?q=1";
  expect(field.element.value).toBe(homepage);
  expect(invoke).not.toHaveBeenCalledWith("open_browser",expect.anything());
  expect(invoke.mock.calls.filter(([cmd])=>cmd==="backup_configuration"))
    .toEqual(state===connected ? [["backup_configuration", { folder: "AutoBackup", bookmarks: [],homepage}]] : []);
  await click(view,"浏览器");
  expect(invoke).toHaveBeenCalledWith("open_browser",{address:homepage});
  await click(view,"设置");
  await click(view,"恢复默认首页");
  expect(view.get("#browser-address").element.value).toBe("https://www.baidu.com/");
});

it("配置范围可折叠，浏览器外观和 UA 随配置备份、预览和恢复", async () => {
  responses.baidu_auth_status = connected;
  responses.list_file_backups = {files:[{id:"9",name:"config.json",config:true,size:90}],has_more:false};
  const view = await render(App);
  await click(view,"浏览器");
  await view.get("#ua-mode").setValue("desktop");
  await view.get('input[type=color]').setValue("#aa2244");
  await view.get('input[type=range]').setValue("76");
  await click(view,"设置");
  const scope = view.findAll("details").find(d => d.text().includes("配置备份内容"));
  expect(scope.element.open).toBe(false);
  expect(scope.findAll("li")).toHaveLength(7);
  await view.get("#connected-backup-folder").element.form.dispatchEvent(new Event("submit", { cancelable: true }));
  await flushPromises();
  const browser = {mode:"desktop", custom:"", color:"#aa2244", size:76};
  expect(invoke).toHaveBeenCalledWith("backup_configuration", {folder:"AutoBackup", bookmarks:[], browser});
  responses.read_cloud_config = {browser:{...browser, mode:"mobile", size:48}};
  await click(view,"从百度网盘恢复");
  await click(view,"预览");
  expect(view.get('input[type=range]').element.value).toBe("76");
  await click(view,"确认恢复");
  expect(view.get("#ua-mode").element.value).toBe("mobile");
  expect(view.get('input[type=range]').element.value).toBe("48");
  responses.read_cloud_config = {lan_display_name:"老手机"};
  await click(view,"预览");
  await click(view,"确认恢复");
  expect(view.get('input[type=range]').element.value).toBe("48");
});

it("网页工具面板保留当前网址并按新外观返回", async () => {
  const view = await render(Browser);
  view.vm.showTools("https://example.org/current");
  await flushPromises();
  expect(view.get("#browser-address").element.value).toBe("https://example.org/current");
  await view.get('input[type=color]').setValue("#123456");
  await view.get('input[type=range]').setValue("68");
  await click(view,"应用设置并返回网页");
  expect(invoke).toHaveBeenCalledWith("open_browser", {address:"https://example.org/current", resume:true, dotColor:"#123456", dotSize:68});
  const next = await render(Browser);
  expect(next.get('input[type=color]').element.value).toBe("#123456");
  expect(next.get('input[type=range]').element.value).toBe("68");
});

it("小圆点限制大小、颜色和自定义 UA，兼容只保存 UA 的旧版", async () => {
  const { validatePreferences, savedPreferences } = await import("../src/browserPreferences");
  localStorage.setItem("browser.ua.v1", JSON.stringify({mode:"custom", custom:"Reader/1"}));
  const prefs = savedPreferences();
  expect(prefs).toEqual({mode:"custom", custom:"Reader/1", color:"#105442", size:58});
  for (const change of [{size:43},{size:89},{color:"red"},{custom:"x\ny"},{mode:"unknown"}]) {
    expect(() => validatePreferences({...prefs,...change})).toThrow();
  }
});

it("Android 默认 Release，切换 Actions 后重新检查并记住选项", async () => {
  responses.update_info = { version: "1", supported: true, actionsChannel: true };
  responses.check_update = args => args?.actions
    ? {tag:"Actions #42",build:"42",size:200} : {tag:"v1.2",build:"41",size:100};
  const show = async () => {
    const view = mount(Update, {props:{expanded:true}});
    await flushPromises();
    return view;
  };
  const selector = "#update-channel";
  const first = await show();
  expect(first.get(selector).element.value).toBe("release");
  expect(first.text()).toContain("v1.2");
  await first.get(selector).setValue("actions");
  await flushPromises();
  expect(first.text()).toContain("Actions #42");
  expect(first.text()).not.toContain("v1.2");
  first.unmount();
  const second = await show();
  expect(second.get(selector).element.value).toBe("actions");
  expect(second.text()).toContain("Actions #42");
  await second.get(selector).setValue("release");
  await flushPromises();
  expect(second.text()).toContain("v1.2");
  expect(second.text()).not.toContain("Actions #42");
  responses.install_update = "queued";
  await click(second, "下载并升级");
  expect(second.get(selector).element.disabled).toBe(true);
});

it.each([
  ["macOS", "autobackup-macos-universal.app.zip", "升级并重启"],
  ["Windows", "autobackup-windows-x64.exe", "下载并升级"]
])("%s 切换 Actions 后保留平台安装方式", async (_, name, button) => {
  responses.update_info = {version:"1", supported:true, canReset:false, actionsChannel:true};
  responses.check_update = args => args?.actions ? {tag:"Actions #56",build:"56",size:1024,name} : null;
  const view = mount(Update, {props:{expanded:true}});
  await flushPromises();
  const select = view.get("#update-channel");
  expect(select.element.value).toBe("release");
  await select.setValue("actions");
  await flushPromises();
  expect(view.text()).toContain("Actions #56");
  expect(localStorage.getItem("autobackup.update-channel")).toBe("actions");
  await click(view, button);
  expect(invoke).toHaveBeenCalledWith("install_update",{build:"56"});
});

it("保留旧版 Android 通道偏好，切回 Release 后使用新设置", async () => {
  localStorage.setItem("autobackup.android.update-channel","actions");
  responses.update_info = {version:"1", supported:true, actionsChannel:true};
  const view = mount(Update, {props:{expanded:true}});
  await flushPromises();
  expect(view.get("#update-channel").element.value).toBe("actions");
  await view.get("#update-channel").setValue("release");
  expect(localStorage.getItem("autobackup.update-channel")).toBe("release");
});

it("不支持 Actions 的平台不显示通道选择", async () => {
  responses.update_info = { version:"1", supported:true };
  const view = mount(Update, {props:{expanded:true}});
  await flushPromises();
  expect(view.find("#update-channel").exists()).toBe(false);
});

it("Actions 检查失败时清除旧版提示，不能误装 Release", async () => {
  responses.update_info = {version:"1",supported:true,actionsChannel:true};
  responses.check_update = args => {
    if (args?.actions) throw "Actions 请求限流";
    return {tag:"v1.2",build:"41",size:100};
  };
  const view = mount(Update, {props:{expanded:true}});
  await flushPromises();
  await view.get("#update-channel").setValue("actions");
  await flushPromises();
  expect(view.text()).toContain("Actions 请求限流");
  expect(view.text()).not.toContain("下载并升级");
  expect(view.get("#update-channel").element.value).toBe("actions");
});

it("不支持 Actions 的平台即使有旧偏好也仅检查 Release", async () => {
  localStorage.setItem("autobackup.update-channel", "actions");
  responses.update_info = { version:"1", supported:true };
  const view = mount(Update, {props:{expanded:true}});
  await flushPromises();
  expect(view.find("#update-channel").exists()).toBe(false);
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "check_update")).toEqual([["check_update"]]);
});

it("关闭设置重启时也按已选 Actions 通道检查，下载前必须确认", async () => {
  localStorage.setItem("autobackup.update-channel", "actions");
  responses.update_info = {version:"1",supported:true,actionsChannel:true};
  responses.check_update = args => args?.actions ? {tag:"Actions #183",build:"52111116162",size:500} : null;
  const view = await render(Update);
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "check_update")).toEqual([["check_update", {actions:true}]]);
  expect(view.text()).toContain("Actions #183");
  await click(view, "稍后");
  expect(invoke).not.toHaveBeenCalledWith("install_update",expect.anything());
});

it("切换通道时清除旧安装按钮并锁定选择，记忆失败时仍可使用本次选择", async () => {
  responses.update_info = { version:"1", supported:true, actionsChannel:true };
  let finish;
  responses.check_update = args => args?.actions
    ? new Promise(resolve => { finish=resolve; }) : {tag:"v1",build:"120",size:123};
  const view = mount(Update,{props:{expanded:true}});
  await flushPromises();
  const storage = vi.spyOn(Storage.prototype,"setItem").mockImplementation(() => { throw Error("storage"); });
  try {
    await view.get("#update-channel").setValue("actions");
    expect(view.get("#update-channel").element.disabled).toBe(true);
    expect(view.text()).not.toContain("下载并升级");
    expect(view.text()).toContain("仅本次生效");
    finish({tag:"Actions #121",build:"121",size:321});
    await flushPromises();
    expect(view.get("#update-channel").element.disabled).toBe(false);
    expect(view.text()).toContain("Actions #121");
  } finally { storage.mockRestore(); }
});

it("恢复 Actions 整包下载时不显示增量复用率，重置后可切换通道", async () => {
  vi.useFakeTimers({ toFake:["setInterval","clearInterval"] });
  localStorage.setItem("autobackup.update-channel","actions");
  responses.update_info = { version:"1", supported:true, actionsChannel:true, canReset:true };
  responses.check_update = { tag:"Actions #124", build:"124", size:2048, downloaded:1024, phase:"running" };
  responses.update_progress = {phase:"running",downloaded:1100,active:1,route:"nightly.link",reused:0};
  const view = mount(Update,{props:{expanded:true}});
  await flushPromises();
  await vi.advanceTimersByTimeAsync(800);
  expect(view.text()).toContain("nightly.link");
  expect(view.text()).not.toContain("复用率");
  expect(view.get("#update-channel").element.disabled).toBe(true);
  await click(view,"重置升级");
  expect(view.get("#update-channel").element.disabled).toBe(false);
});

it("沿用旧版首页，浏览器工具中更改首页后仍能返回原网页", async () => {
  const old = "http://example.org:8080/start?q=1#intro";
  localStorage.setItem("browser.homepage.v1", old);
  const view = await render(Browser);
  await view.vm.openWindow();
  expect(invoke).toHaveBeenCalledWith("open_browser", {address:old});
  const current = "https://example.org/article";
  view.vm.showTools(current);
  await view.get("#browser-address").setValue("example.net:8443/start");
  await click(view, "设为首页");
  expect(localStorage.getItem("browser.homepage.v1")).toBe("https://example.net:8443/start");
  await click(view, "应用设置并返回网页");
  expect(invoke).toHaveBeenCalledWith("open_browser", {address:current, resume:true});
  await click(view, "打开首页");
  expect(invoke).toHaveBeenCalledWith("open_browser", {address:"https://example.net:8443/start"});
});

it("损坏的本机首页回退到百度，保存失败时保留已生效的首页", async () => {
  localStorage.setItem("browser.homepage.v1", "javascript:alert(1)");
  const view = await render(Browser);
  await view.vm.openWindow();
  expect(view.get("#browser-address").element.value).toBe("https://www.baidu.com/");
  const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw Error("full"); });
  try {
    await view.get("#browser-address").setValue("example.org");
    await click(view, "设为首页");
    expect(view.text()).toContain("无法保存首页");
    await click(view, "打开首页");
    expect(view.get("#browser-address").element.value).toBe("https://www.baidu.com/");
  } finally { storage.mockRestore(); }
});

it("系统返回先退出视频全屏并保留当前页面", async () => {
  const view = await render(App);
  await click(view,"设置");
  const exit = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(document,"fullscreenElement",{configurable:true,value:document.createElement("video")});
  document.exitFullscreen = exit;
  try {
    expect(window.dispatchEvent(new Event("autobackup-back",{cancelable:true}))).toBe(false);
    await flushPromises();
    expect(exit).toHaveBeenCalledOnce();
    expect(view.find("#update-settings").exists()).toBe(true);
  } finally {
    delete document.fullscreenElement;
    delete document.exitFullscreen;
  }
});

function cacheProgress() {
  return invoke.mock.calls.filter(([op]) => op === "drive_preview").at(-1)[1].progress;
}

it("WebView 支持 H.264 时直接播放 MP4，解码失败后用原链接切到 liberika 并保留位置", async () => {
  const player = Object.assign(new EventTarget(), {
    open: vi.fn(async () => ({duration: 90})), seek: vi.fn(async () => {}),
    play: vi.fn(async () => {}), destroy: vi.fn(async () => {}),
  });
  const canPlay = vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("probably");
  vi.stubGlobal("OffscreenCanvas", class {});
  vi.doMock("@aimessoft/liberika-web", () => ({ Player: { create: async () => player } }));
  try {
    const view = await androidVideo();
    const video = view.get("video").element;
    expect(player.open).not.toHaveBeenCalled();
    video.currentTime = 7;
    Object.defineProperty(video, "error", { value: { code: 3 } });
    await view.get("video").trigger("error");
    await vi.waitFor(() => expect(player.play).toHaveBeenCalled());
    expect(player.open).toHaveBeenCalledWith(responses.drive_preview.url);
    expect(player.seek).toHaveBeenCalledWith(7);
    expect(invoke.mock.calls.filter(([op]) => op === "drive_preview")).toHaveLength(1);
    expect(invoke).not.toHaveBeenCalledWith("drive_close", expect.anything());
  } finally {
    canPlay.mockRestore();
    vi.doUnmock("@aimessoft/liberika-web");
    vi.unstubAllGlobals();
  }
});

it("Android 读取视频流失败时跳过无效的软件解码重试", async () => {
  const player = Object.assign(new EventTarget(), {
    open: vi.fn(async () => { throw new Error("HTTP range unavailable"); }),
    destroy: vi.fn(async () => {}),
  });
  const create = vi.fn(async () => player);
  vi.stubGlobal("OffscreenCanvas", class {});
  vi.doMock("@aimessoft/liberika-web", () => ({ Player: { create } }));
  try {
    const view = await androidVideo();
    await vi.waitFor(() => expect(view.find("video").exists()).toBe(true));
    expect(view.get("video").attributes("src")).toBe(responses.drive_preview.url);
    expect(create).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls.filter(([op]) => op === "drive_preview")).toHaveLength(1);
  } finally {
    vi.doUnmock("@aimessoft/liberika-web");
    vi.unstubAllGlobals();
  }
});

it("网页分享按序获取对话，聊天和剪贴板使用独立类型，停止后清空", async () => {
  responses.lan_status = peer.link;
  responses.lan_web_messages = ({ after }) => ({ connected: true, messages: after ? [] : [
    { seq: 1, from: "web", kind: "clipboard", text: "<b>收到</b>" },
    { seq: 2, from: "web", kind: "file", text: "照片.jpg", id: "webfile" },
  ] });
  const view = await render(Lan);
  const panel = view.get(".web-share");
  expect(panel.text()).toContain("网页已连接");
  expect(panel.get('[aria-label="网页分享二维码"]').exists()).toBe(true);
  expect(panel.get('[role="log"]').text()).toContain("<b>收到</b>");
  expect(panel.find("b").exists()).toBe(false);
  await click(panel, "下载文件");
  expect(invoke).toHaveBeenCalledWith("lan_download", { id: "webfile" });
  const draft = panel.get("textarea");
  await draft.setValue("  回复\n");
  await draft.trigger("keydown", { key: "Enter", isComposing: true });
  await draft.trigger("keydown", { key: "Enter", shiftKey: true });
  expect(invoke).not.toHaveBeenCalledWith("lan_web_send", expect.anything());
  await draft.trigger("keydown", { key: "Enter" });
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("lan_web_send", { link: peer.link, kind: "chat", text: "  回复\n" });
  expect(invoke).toHaveBeenCalledWith("lan_web_messages", { link: peer.link, after: 2 });
  expect(draft.element.value).toBe("");
  await draft.setValue("粘贴内容");
  await click(panel, "发送剪贴板");
  expect(invoke).toHaveBeenCalledWith("lan_web_send", { link: peer.link, kind: "clipboard", text: "粘贴内容" });
  responses.lan_web_send = () => { throw "链接失效"; };
  await draft.setValue("暂存草稿");
  await click(panel, "发送消息");
  expect(draft.element.value).toBe("暂存草稿");
  expect(panel.text()).toContain("链接失效");
  responses.lan_status = null;
  await click(panel, "停止接收");
  expect(panel.find('[role="log"]').exists()).toBe(false);
});

it("网页分享向浏览器分片发送文件，支持多选和空文件", async () => {
  responses.lan_status = peer.link;
  responses.lan_web_begin = ({ name }) => name;
  const view = await render(Lan);
  const picker = view.get('.web-share input[type="file"]');
  const size = 512 * 1024;
  Object.defineProperty(picker.element, "files", { value: [
    new File([new Uint8Array(size), "x"], "图.bin"), new File([], "空.txt"),
  ] });
  await picker.trigger("change");
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("lan_web_append",
    { link: peer.link, id: "空.txt", offset: 0, data: "" }));
  expect(invoke).toHaveBeenCalledWith("lan_web_begin", { link: peer.link, name: "图.bin", bytes: size + 1 });
  expect(invoke).toHaveBeenCalledWith("lan_web_append", { link: peer.link, id: "图.bin", offset: size, data: "eA==" });
});

it("恢复默认浮动按钮外观保留 UA，并应用到当前网页", async () => {
  localStorage.setItem("browser.ua.v1", JSON.stringify({mode:"custom", custom:"Reader/1", color:"#ffffff", size:88}));
  const view = await render(Browser);
  view.vm.showTools("https://example.org/docs");
  await click(view, "恢复默认外观");
  expect(JSON.parse(localStorage.getItem("browser.ua.v1"))).toEqual({mode:"custom",custom:"Reader/1", color:"#105442",size:58});
  await click(view, "应用设置并返回网页");
  expect(invoke).toHaveBeenCalledWith("open_browser", { address:"https://example.org/docs", resume:true, userAgent:"Reader/1" });
});
