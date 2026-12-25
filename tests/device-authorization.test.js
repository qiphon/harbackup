// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mount, flushPromises, enableAutoUnmount } from "@vue/test-utils";
import { invoke } from "@tauri-apps/api/core";
import DeviceAuthorization from "../src/DeviceAuthorization.vue";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), convertFileSrc: vi.fn() }));
enableAutoUnmount(afterEach);
const writeText = vi.fn();
const execCommand = vi.fn();
beforeEach(() => {
  invoke.mockReset().mockResolvedValue(undefined);
  writeText.mockReset().mockResolvedValue(undefined);
  execCommand.mockReset().mockReturnValue(false);
  Object.defineProperty(navigator, "clipboard", { configurable:true, value:{writeText} });
  Object.defineProperty(document, "execCommand", { configurable:true, value:execCommand });
});
afterEach(() => {
  delete navigator.clipboard;
  delete document.execCommand;
});

it.each([
  ["baidu","https://openapi.baidu.com/device"],
  ["onedrive","https://microsoft.com/devicelogin"],
])("copies before opening the in-app browser for %s", async (provider,address) => {
  let resolveCopy;
  writeText.mockImplementationOnce(() => new Promise(resolve => { resolveCopy = resolve; }));
  const view = mount(DeviceAuthorization,{props:{provider,code:"TEST-123"}});
  expect(view.get('input').element.readOnly).toBe(true);
  await view.get(".primary").trigger("click");
  expect(writeText).toHaveBeenCalledWith("TEST-123");
  expect(invoke).not.toHaveBeenCalled();
  expect(view.get(".primary").element.disabled).toBe(true);
  resolveCopy();
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("open_browser",{address});
  expect(view.text()).toContain("退出浏览器返回本页");
});

it("offers a separate copy action and retries browser failures without losing the code", async () => {
  const view = mount(DeviceAuthorization,{props:{provider:"baidu",code:"TEST-123"}});
  await view.get(".code-row button").trigger("click");
  await flushPromises();
  expect(view.text()).toContain("验证码已复制");
  expect(invoke).not.toHaveBeenCalled();
  invoke.mockRejectedValueOnce(new Error("browser unavailable"));
  await view.get(".primary").trigger("click");
  await flushPromises();
  expect(view.text()).toContain("无法打开应用内浏览器");
  await view.get(".primary").trigger("click");
  await flushPromises();
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(view.get("input").element.value).toBe("TEST-123");
});

it("falls back to the legacy copy function before opening", async () => {
  writeText.mockRejectedValueOnce(new Error("clipboard unavailable"));
  execCommand.mockReturnValueOnce(true);
  const view = mount(DeviceAuthorization,{props:{provider:"baidu",code:"TEST-123"}});
  await view.get(".primary").trigger("click");
  await flushPromises();
  expect(execCommand).toHaveBeenCalledWith("copy");
  expect(invoke).toHaveBeenCalledWith("open_browser",{address:"https://openapi.baidu.com/device"});
});

it("asks for manual copy when both clipboard APIs fail instead of opening immediately", async () => {
  writeText.mockRejectedValueOnce(new Error("clipboard unavailable"));
  const view = mount(DeviceAuthorization,{props:{provider:"baidu",code:"TEST-123"}});
  await view.get(".primary").trigger("click");
  await flushPromises();
  expect(invoke).not.toHaveBeenCalled();
  expect(view.text()).toContain("无法自动复制");
  expect(view.get("input").element.selectionEnd).toBe("TEST-123".length);
  expect(view.get(".primary").text()).toContain("已复制，打开授权页");
  await view.get(".primary").trigger("click");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("open_browser",{address:"https://openapi.baidu.com/device"});
});

it("does not open a cancelled authorization while the clipboard request is pending", async () => {
  let resolveCopy;
  writeText.mockImplementationOnce(() => new Promise(resolve => { resolveCopy = resolve; }));
  const view = mount(DeviceAuthorization,{props:{provider:"baidu",code:"TEST-123"}});
  await view.get(".primary").trigger("click");
  view.unmount();
  resolveCopy();
  await flushPromises();
  expect(invoke).not.toHaveBeenCalled();
});
