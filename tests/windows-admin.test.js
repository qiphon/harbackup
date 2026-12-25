// @vitest-environment jsdom
import { afterEach, it, expect, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { invoke } from "@tauri-apps/api/core";
import WindowsAdmin from "../src/WindowsAdmin.vue";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
let view;
async function render(status) {
  invoke.mockResolvedValueOnce(status);
  view = mount(WindowsAdmin);
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("windows_admin_status");
}
afterEach(() => {
  view.unmount();
  invoke.mockReset();
});

it("hides the control outside Windows", async () => {
  await render(null);
  expect(view.find("section").exists()).toBe(false);
});

it("does not prompt or offer another restart when elevated", async () => {
  await render(true);
  expect(view.text()).toContain("当前以管理员身份运行");
  expect(view.find("button").exists()).toBe(false);
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("requires a click, blocks duplicate requests and allows retry after UAC cancellation", async () => {
  await render(false);
  expect(view.text()).toContain("中断传输和共享");
  expect(invoke).toHaveBeenCalledTimes(1);
  let cancel;
  invoke.mockImplementationOnce(() => new Promise((_, reject) => { cancel = reject; }));
  const button = view.get("button");
  await button.trigger("click");
  expect(button.element.disabled).toBe(true);
  await button.trigger("click");
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(invoke.mock.calls[1]).toEqual(["restart_as_admin"]);
  cancel("已取消系统授权，当前应用继续运行。");
  await flushPromises();
  expect(view.get("[role=alert]").text()).toContain("已取消");
  expect(button.element.disabled).toBe(false);
  invoke.mockResolvedValueOnce(undefined);
  await button.trigger("click");
  await flushPromises();
  expect(view.find("[role=alert]").exists()).toBe(false);
  expect(button.element.disabled).toBe(true);
  expect(invoke).toHaveBeenCalledTimes(3);
});
