// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { readFileSync } from "node:fs";
import { invoke } from "@tauri-apps/api/core";
import TvStartup from "../src/TvStartup.vue";
vi.mock("@tauri-apps/api/core", () => ({invoke:vi.fn()}));

let view;
afterEach(() => { view?.unmount(); view = undefined; invoke.mockReset(); });

it("does not expose launcher settings on phones", async () => {
  invoke.mockResolvedValue(false);
  view = mount(TvStartup);
  await flushPromises();
  expect(view.find("section").exists()).toBe(false);
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("keeps boot and desktop independent and checks the system choice on return", async () => {
  const state = {tv:true, boot:false, home:false, selected:false};
  invoke.mockImplementation(async (key, {action} = {}) => {
    if (key === "television_mode") return true;
    if (action === "choose") state.home = true;
    if (action === "bootOn" || action === "bootOff") state.boot = action === "bootOn";
    return {...state};
  });
  view = mount(TvStartup);
  await flushPromises();
  const toggle = () => view.get('[role=switch]');
  expect(toggle().attributes("aria-checked")).toBe("false");
  await toggle().trigger("click");
  await flushPromises();
  expect(toggle().attributes("aria-checked")).toBe("true");
  await view.get("button").trigger("click");
  await flushPromises();
  expect(view.text()).toContain("请在系统中选择");
  state.selected = true;
  window.dispatchEvent(new Event("focus"));
  await flushPromises();
  expect(view.text()).toContain("当前默认桌面");
  await toggle().trigger("click");
  await flushPromises();
  expect(toggle().attributes("aria-checked")).toBe("false");
  expect(view.text()).toContain("切换默认桌面");
  await view.get("button").trigger("click");
  expect(invoke).toHaveBeenCalledWith("tv_startup", {action:"remove"});
  state.selected = false;
  window.dispatchEvent(new Event("focus"));
  await flushPromises();
  expect(view.text()).toContain("关闭桌面入口");
});

it("explains missing vendor Home settings", async () => {
  invoke.mockResolvedValueOnce(true).mockResolvedValueOnce({tv:true}).mockResolvedValueOnce({tv:true,unsupported:true});
  view = mount(TvStartup);
  await flushPromises();
  await view.get("button").trigger("click");
  await flushPromises();
  expect(view.get('[role=alert]').text()).toContain("系统未提供");
});

it("keeps HOME and boot opt-in without changing the normal TV launcher", () => {
  const xml = readFileSync("src-tauri/gen/android/app/src/main/AndroidManifest.xml", "utf8");
  const doc = new DOMParser().parseFromString(xml,"application/xml");
  const alias = doc.querySelector("activity-alias");
  const receiver = doc.querySelector("receiver");
  expect(alias.getAttribute("android:enabled")).toBe("false");
  expect(alias.getAttribute("android:targetActivity")).toBe(".MainActivity");
  const names = node => Array.from(node.querySelectorAll("category"), c => c.getAttribute("android:name"));
  expect(names(alias)).toContain("android.intent.category.HOME");
  expect(names(doc.querySelector("activity"))).toEqual(["android.intent.category.LAUNCHER","android.intent.category.LEANBACK_LAUNCHER"]);
  expect(receiver.getAttribute("android:enabled")).toBe("false");
  expect(receiver.getAttribute("android:exported")).toBe("false");
  expect(receiver.querySelector("action").getAttribute("android:name")).toBe("android.intent.action.BOOT_COMPLETED");
});
