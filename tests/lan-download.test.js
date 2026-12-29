// @vitest-environment jsdom
import { it, expect, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import LanTransfer from "../src/LanTransfer.vue";
import { invoke } from "../src/diagnostics";
vi.mock("../src/diagnostics", () => ({ invoke: vi.fn() }));
vi.mock("../src/LanSharing.vue", () => ({ default: { template: "<div/>" } }));

it("uses the native clipboard for a temporary link when browser clipboard access is unavailable", async () => {
  const link="http://192.168.1.4:51112/"+"1".repeat(32);
  invoke.mockImplementation(async cmd=>cmd==="lan_status"?link:cmd==="lan_web_messages"?{messages:[],connected:false}:[]);
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  document.documentElement.classList.add("tv");
  const view=mount(LanTransfer);
  try {
    await flushPromises();
    await view.get(".link-row button").trigger("click");
    await flushPromises();
    expect(invoke).toHaveBeenCalledWith("copy_lan_text",{text:link});
    expect(view.get('p[role="status"]').text()).toContain("已复制接收链接");
  } finally {
    view.unmount();
    vi.unstubAllGlobals();
    document.documentElement.classList.remove("tv");
  }
});

it("saves received files by ID, shows the location and allows retry", async () => {
  invoke.mockImplementation(async cmd => cmd === "lan_history"
    ? [{id:"abc", name:"资料.txt", bytes:3, received_at:1}] : null);
  const view = mount(LanTransfer,{attachTo:document.body});
  await flushPromises();
  const button = view.get('[data-panel="lan-history"] button[aria-label="下载 资料.txt"]');
  expect(button.isVisible()).toBe(true);
  invoke.mockRejectedValueOnce("保存失败");
  await button.trigger("click");
  await flushPromises();
  expect(invoke).toHaveBeenLastCalledWith("lan_download", {id:"abc"});
  expect(view.get("[role=alert]").text()).toBe("保存失败");
  expect(button.element.disabled).toBe(false);
  invoke.mockResolvedValueOnce("Download/资料.txt");
  await button.trigger("click");
  await flushPromises();
  expect(invoke).toHaveBeenLastCalledWith("lan_download", {id:"abc"});
  expect(view.get("[role=status]").text()).toBe("已保存到 Download/资料.txt");
  expect(view.find("[role=alert]").exists()).toBe(false);
  view.unmount();
});
