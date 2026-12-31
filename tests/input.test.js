// @vitest-environment jsdom
// Behavioral references: TwinDesk remote.js (trackpad and key strip),
// windows/test/remote-input.test.js and shared/test/cursor-portals-kvm.js.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { invoke } from "@tauri-apps/api/core";
import LanSharing from "../src/LanSharing.vue";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
enableAutoUnmount(afterEach);
const peer = { name: "手机", link: "http://192.168.1.8:2222/phone" };
const other = { name: "笔记本", link: "http://192.168.1.9:1111/pc" };
const { link } = peer;
let replies;
beforeEach(() => {
  // Synthetic multi-touch IDs are not active OS pointers in JSDOM.
  vi.spyOn(Element.prototype, "setPointerCapture").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
  replies = {
    lan_sharing_status: { enabled: true, devices: [], connections: [peer, other], clipboard: null },
    lan_messages: [],
    screen_platform: "linux",
    input_status: true,
  };
  invoke.mockReset().mockImplementation(async (name, args) =>
    typeof replies[name] === "function" ? replies[name](args) : replies[name]);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const calls = name => invoke.mock.calls.filter(([cmd]) => cmd === name).map(([, args]) => args);
const events = () => calls("input_send").flatMap(args => args.events);
const button = (root, label) => root.findAll("button").find(item => item.text() === label);
const click = async (root, label) => {
  await button(root, label).trigger("click");
  await flushPromises();
};
async function select() {
  const view = mount(LanSharing, { attachTo: document.body });
  await flushPromises();
  // The first connection is highlighted for chat. Neither pointing at it nor
  // selecting a different contact grants remote control.
  expect(calls("input_allow")).toEqual([]);
  const contacts = view.findAll("button.contact");
  await contacts[1].trigger("click");
  await contacts[0].trigger("click");
  await flushPromises();
  expect(view.get('[aria-label="键盘和鼠标"]').text()).toContain(peer.name);
  return view;
}
async function control() {
  const view = await select();
  await click(view, "控制对方");
  return [view, view.get('[aria-label="远程触控板"]')];
}
const point = (pad, type, pointerId, clientX = 10, clientY = 10, pointerType = "touch", button = 0) =>
  pad.trigger("pointer" + type, { pointerId, pointerType, clientX, clientY, button });
const tap = button => [true, false].map(down => ({ type: "button", button, down }));

it("选择不自动授权，授权只属于所选设备，切换时撤销", async () => {
  const view = await select();
  expect(calls("input_allow")).toEqual([]);
  await click(view, "允许对方控制本机");
  expect(calls("input_allow")).toEqual([{ link }]);
  expect(view.text()).toContain("停止授权");
  await vi.advanceTimersByTimeAsync(1000);
  expect(calls("input_status")).toContainEqual({ link });
  await view.findAll("button.contact")[1].trigger("click");
  expect(calls("input_revoke")).toEqual([{ link }]);
  expect(view.text()).not.toContain("停止授权");
});

it("授权请求尚未完成时离开，迟到的授权也会被撤销", async () => {
  let finish;
  replies.input_allow = () => new Promise(resolve => { finish = resolve; });
  const view = await select();
  await click(view, "允许对方控制本机");
  view.unmount();
  finish();
  await flushPromises();
  expect(calls("input_revoke")).toContainEqual({ link });
});

it("重连期间停止控制并撤销授权，不自动恢复", async () => {
  const view = await select();
  await click(view, "允许对方控制本机");
  replies.lan_sharing_status = { ...replies.lan_sharing_status, reconnecting: [link] };
  await vi.advanceTimersByTimeAsync(1800);
  expect(calls("input_revoke")).toContainEqual({ link });
  expect(view.text()).not.toContain("控制对方");
  replies.lan_sharing_status = { ...replies.lan_sharing_status, reconnecting: [] };
  await vi.advanceTimersByTimeAsync(1800);
  expect(view.text()).toContain("控制对方");
  expect(calls("input_allow")).toHaveLength(1);
});

it("Android 可打开无障碍设置，iOS 不提供接收开关", async () => {
  replies.screen_platform = "android";
  const view = await select();
  await click(view, "无障碍设置");
  expect(calls("input_settings")).toHaveLength(1);
  view.unmount();
  replies.screen_platform = "ios";
  const ios = await select();
  expect(ios.text()).not.toContain("允许对方控制本机");
  expect(ios.text()).toContain("控制对方");
});

it("触控板轻点、双指和三指分别点击左、右、中键，长按只触发一次右键，取消不点击", async () => {
  const [, pad] = await control();
  for (let count = 1; count <= 3; count++) {
    for (let id = 1; id <= count; id++) await point(pad, "down", id);
    for (let id = 1; id <= count; id++) await point(pad, "up", id);
  }
  await point(pad, "down", 1);
  await vi.advanceTimersByTimeAsync(550);
  await point(pad, "up", 1);
  await point(pad, "down", 1);
  await point(pad, "cancel", 1);
  await vi.advanceTimersByTimeAsync(600);
  expect(events()).toEqual([0, 2, 1, 2].flatMap(tap));
});

it("左键按住配合单指拖动，移动在抬键前送达，不会额外点击", async () => {
  const [view, pad] = await control();
  const left = button(view, "左键");
  await point(left, "down", 3);
  await point(pad, "down", 1);
  await point(pad, "move", 1, 50, 10);
  await point(pad, "up", 1);
  await point(left, "up", 3);
  await flushPromises();
  expect(events()).toEqual([tap(0)[0], { type: "move", dx: 80, dy: 0 }, tap(0)[1]]);
});

it("双指和横向滚轮按方向滚动，反向设置生效", async () => {
  const [view, pad] = await control();
  for (const id of [1, 2]) await point(pad, "down", id);
  for (const id of [1, 2]) await point(pad, "move", id, 10, 70);
  for (const id of [1, 2]) await point(pad, "up", id);
  await view.get('[aria-label="反向滚动"]').setValue(true);
  await pad.trigger("wheel", { deltaX: 1, deltaY: 0, deltaMode: 1 });
  await flushPromises();
  expect(events().every(e => e.type === "scroll")).toBe(true);
  expect(events().some(e => e.dy < 0)).toBe(true);
  expect(events().some(e => e.dx < 0)).toBe(true);
});

it("只在控制区转发实体键鼠，组合键按下后续期，Esc 释放并退出", async () => {
  const [view, pad] = await control();
  window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyX" }));
  expect(events()).toEqual([]);
  await pad.trigger("keydown", { code: "ControlLeft", ctrlKey: true });
  await pad.trigger("keydown", { code: "KeyC", ctrlKey: true });
  await pad.trigger("keyup", { code: "KeyC", ctrlKey: true });
  await vi.advanceTimersByTimeAsync(700);
  expect(events().map(e => [e.code, e.down, e.mods])).toEqual([
    ["ControlLeft", true, 2], ["KeyC", true, 2], ["KeyC", false, 2],
  ]);
  expect(calls("input_send")).toContainEqual({ link, events: [] });
  await pad.trigger("keydown", { code: "Escape", key: "Escape" });
  await flushPromises();
  expect(events().at(-1)).toEqual({ type: "reset" });
  expect(view.text()).toContain("控制对方");
});

it("软键盘组合键用后释放，中文和 emoji 只在输入法提交时发送", async () => {
  const [view] = await control();
  await click(view, "Ctrl");
  await click(view, "Enter");
  expect(events().map(e => [e.code, e.down])).toEqual([
    ["ControlLeft", true], ["Enter", true], ["Enter", false], ["ControlLeft", false],
  ]);
  const editor = view.get('[aria-label="远程输入"]');
  await editor.trigger("compositionstart");
  await editor.setValue("ni");
  expect(events()).toHaveLength(4);
  editor.element.value = "你好🌍";
  await editor.trigger("compositionend");
  await flushPromises();
  expect(events().slice(4)).toEqual([{ type: "text", text: "你好🌍" }]);
});

it("串行发送时合并移动，失焦后立即清空待发送操作并释放", async () => {
  const [, pad] = await control();
  let finish;
  replies.input_send = () => new Promise(resolve => { finish = resolve; });
  await point(pad, "down", 1, 1, 1, "mouse", 2);
  for (let x = 10; x < 100; x++) await point(pad, "move", 1, x, 10, "mouse");
  await point(pad, "up", 1, 100, 10, "mouse", 2);
  expect(calls("input_send")).toHaveLength(1);
  expect(events()[0]).toEqual(tap(2)[0]);
  window.dispatchEvent(new Event("blur"));
  finish();
  await flushPromises();
  expect(events()).toEqual([tap(2)[0], { type: "reset" }]);
});

it("控制区里跨越四边，按画面比例定位，返回本机时释放", async () => {
  const [view] = await control();
  for (const edge of ["left", "right", "top", "bottom"]) {
    await view.get('[aria-label="对方位置"]').setValue(edge);
    const local = view.get('[aria-label="本机区域"]');
    const remote = view.get('[aria-label="对方区域"]');
    remote.element.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 });
    local.element.focus();
    await point(remote, "move", 1, 50, 25, "mouse");
    await flushPromises();
    expect(events().at(-1)).toEqual({ type: "point", x: 32768, y: 16384 });
    await point(local, "move", 1, 10, 10, "mouse");
    await flushPromises();
    expect(events().at(-1)).toEqual({ type: "reset" });
  }
});

it("控制时可按需观看当前设备的画面，发送失败后停止", async () => {
  const [view, pad] = await control();
  replies.screen_read = "YQ==";
  await click(view, "显示对方画面");
  expect(calls("screen_read")).toEqual([{ link }]);
  expect(view.get('img[alt="手机 的屏幕"]').attributes("src")).toBe("data:image/jpeg;base64,YQ==");
  replies.input_send = () => { throw "尚未授权"; };
  await pad.trigger("keydown", { code: "KeyC" });
  await flushPromises();
  expect(view.text()).toContain("尚未授权");
  expect(view.text()).toContain("控制对方");
});

it("输入较长的 Unicode 文本按 UTF-8 字节分包且可无损拼接", async () => {
  const [view] = await control();
  const value = "中文🚀".repeat(400);
  await view.get('[aria-label="远程输入"]').setValue(value);
  await flushPromises();
  expect(events().every(e => e.type === "text" && new TextEncoder().encode(e.text).length <= 1024)).toBe(true);
  expect(events().map(e => e.text).join("")).toBe(value);
});

it("物理按键报告修饰状态，启用 Ctrl/Meta 对调时保持按下、抬起映射", async () => {
  const [view, pad] = await control();
  await view.get('[aria-label="对调 Ctrl 和 Meta"]').setValue(true);
  for (const type of ["keydown", "keyup"]) {
    await pad.trigger(type, { code: "KeyC", shiftKey: true, metaKey: true });
  }
  await flushPromises();
  expect(events()).toEqual([true, false].map(down =>
    ({ type: "key", code: "KeyC", down, mods: 9, swap: true })));
});

it("接收端心跳返回未授权后停止续期", async () => {
  const view = await select();
  await click(view, "允许对方控制本机");
  replies.input_status = false;
  await vi.advanceTimersByTimeAsync(1100);
  expect(view.text()).not.toContain("停止授权");
  const ticks = calls("input_status").length;
  await vi.advanceTimersByTimeAsync(2000);
  expect(calls("input_status")).toHaveLength(ticks);
});

it("正在控制时切换设备，只给原设备发复位事件", async () => {
  const [view, pad] = await control();
  await pad.trigger("keydown", { code: "KeyW" });
  await view.findAll("button.contact")[1].trigger("click");
  await flushPromises();
  expect(calls("input_send").at(-1)).toEqual({ link, events: [{ type: "reset" }] });
  expect(calls("input_send").every(args => args.link === link)).toBe(true);
  expect(view.text()).toContain("控制对方");
});

it("长粘贴的每次请求都满足 16 KiB 的加密包限制", async () => {
  const [view] = await control();
  const input = view.get('[aria-label="远程输入"]');
  const value = "文".repeat(12000);
  await input.setValue(value);
  await flushPromises();
  for (const { events } of calls("input_send")) {
    expect(new TextEncoder().encode(JSON.stringify(events)).length + 28).toBeLessThanOrEqual(16 * 1024);
  }
  expect(events().map(e => e.text).join("")).toBe(value);
});

it("聚焦局域网其它表单时释放实体键鼠，软键盘组合键不泄漏至其它输入框", async () => {
  const [view, pad] = await control();
  await pad.trigger("keydown", { code: "ShiftLeft", shiftKey: true });
  view.get("#share-text").element.focus();
  await flushPromises();
  expect(events().at(-1)).toEqual({ type: "reset" });
  await click(view, "Ctrl");
  const editor = view.get('[aria-label="远程输入"]');
  editor.element.focus();
  view.get("#share-text").element.focus();
  await flushPromises();
  expect(events().at(-1)).toEqual({ type: "reset" });
  expect(button(view, "Ctrl").attributes("aria-pressed")).toBe("false");
});

it("音量、播放和 Android 导航按键分别发送键盘码和专用动作", async () => {
  const [view] = await control();
  for (const label of ["音量 +", "播放 / 暂停", "上个应用", "通知"]) await click(view, label);
  expect(events().map(e => e.code || e.name)).toEqual([
    "AudioVolumeUp", "AudioVolumeUp", "MediaPlayPause", "MediaPlayPause", "prevApp", "notifications",
  ]);
});

it("切入设置或确认退出时撤销本机授权", async () => {
  const view = await select();
  await click(view, "允许对方控制本机");
  await view.setProps({ settingsOpen: true });
  expect(calls("input_revoke")).toEqual([{ link }]);
  expect(view.text()).not.toContain("停止授权");
});

it("触控板速度可调，关闭轻点左击后单指轻点不发送鼠标点击", async () => {
  const [view, pad] = await control();
  await view.get('input[type=range]').setValue("0.5");
  await view.get('[aria-label="轻点左击"]').setValue(false);
  await point(pad, "down", 1);
  await point(pad, "up", 1);
  await point(pad, "down", 1);
  await point(pad, "move", 1, 50);
  await point(pad, "up", 1);
  await flushPromises();
  expect(events()).toEqual([{ type: "move", dx: 40, dy: 0 }]);
});

it("空中鼠标只在明确按住时发送移动，轻点左击，离开后停止读取", async () => {
  const permission = vi.fn(async () => "granted");
  vi.stubGlobal("DeviceMotionEvent", { requestPermission: permission });
  const [view] = await control();
  const air = button(view, "按住转动手机");
  function motion() {
    const e = new Event("devicemotion");
    Object.assign(e, { interval: 20, rotationRate: { alpha: 45, beta: -20, gamma: 0 } });
    window.dispatchEvent(e);
  }
  motion();
  expect(events()).toEqual([]);
  await point(air, "down", 1);
  await flushPromises();
  expect(permission).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(200);
  motion();
  await point(air, "up", 1);
  motion();
  await flushPromises();
  expect(events()).toHaveLength(1);
  expect(events()[0].type).toBe("move");
  expect(events()[0].dx).toBeLessThan(0);
  expect(events()[0].dy).toBeGreaterThan(0);
  await point(air, "down", 2);
  await point(air, "up", 2);
  await flushPromises();
  expect(events().slice(1)).toEqual(tap(0));
  view.unmount();
  motion();
  expect(events().at(-1)).toEqual({ type: "reset" });
});

it("传感器权限被拒绝时提示用户并保留触控板", async () => {
  vi.stubGlobal("DeviceMotionEvent", { requestPermission: async () => "denied" });
  const [view, pad] = await control();
  await point(button(view, "按住转动手机"), "down", 1);
  await flushPromises();
  expect(view.text()).toContain("运动传感器");
  expect(pad.exists()).toBe(true);
  expect(events()).toEqual([]);
});

it("快速双击停止和退出不重复复位，退出后停止发送心跳", async () => {
  const [view] = await control();
  const stop = button(view, "停止控制");
  stop.element.focus();
  stop.element.click();
  stop.element.click();
  await vi.advanceTimersByTimeAsync(1500);
  expect(calls("input_send")).toEqual([{ link, events: [{ type: "reset" }] }]);
});

it("网络发生变化时立即停止键鼠授权，旧连接不能继续续期", async () => {
  const view = await select();
  await click(view, "允许对方控制本机");
  replies.lan_sharing_status = { ...replies.lan_sharing_status, network_changed: true };
  await vi.advanceTimersByTimeAsync(1800);
  expect(calls("input_revoke")).toEqual([{link}]);
  expect(view.text()).not.toContain("控制对方");
});

it("接收时可用 Esc 快速停止授权，按键不会发送给对方", async () => {
  const view = await select();
  await click(view, "允许对方控制本机");
  window.dispatchEvent(new KeyboardEvent("keydown",{code:"Escape", key:"Escape"}));
  await flushPromises();
  expect(calls("input_revoke")).toEqual([{link}]);
  expect(events()).toEqual([]);
  expect(view.text()).not.toContain("停止授权");
});

it.each([["mouse","仅鼠标"],["keyboard","仅键盘"]])("接收授权可限制为 %s，显示实际范围", async (scope,label) => {
  const view = await select();
  await view.get('[aria-label="允许控制的输入设备"]').setValue(scope);
  await click(view, "允许对方控制本机");
  expect(calls("input_allow")).toEqual([{link,scope}]);
  expect(view.get('[aria-label="键盘和鼠标"] [role="status"]').text()).toContain(label);
});

it("只发送输入的鸿蒙端不展示本机控制授权，切换网络后停止临时遥控", async () => {
  replies.screen_platform = "harmonyos";
  replies.lan_sharing_status.input_sender_only = true;
  const view = mount(LanSharing, { attachTo: document.body });
  await flushPromises();
  const panel = view.get('[data-panel="lan-input"]');
  await panel.get(".panel-heading").trigger("click");
  expect(panel.text()).toContain("电脑键鼠共享");
  expect(view.text()).not.toContain("允许对方控制本机");
  await click(panel, "控制对方");
  expect(view.get('[aria-label="远程触控板"]').exists()).toBe(true);
  expect(calls("input_send")[0]).toEqual({ link, events: [] });
  replies.lan_sharing_status = { ...replies.lan_sharing_status, network_changed: true };
  await vi.advanceTimersByTimeAsync(1800);
  expect(calls("input_cancel")).toContainEqual({ link });
  expect(calls("input_allow")).toEqual([]);
});
