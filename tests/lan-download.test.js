// @vitest-environment jsdom
import { it, expect, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import LanTransfer from "../src/LanTransfer.vue";
import { invoke } from "../src/diagnostics";
vi.mock("../src/diagnostics", () => ({ invoke: vi.fn() }));
vi.mock("../src/LanSharing.vue", () => ({ default: { template: "<div/>" } }));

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
