// @vitest-environment jsdom
import { it, expect, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import Files from "../src/FileBackup.vue";
import { invoke } from "../src/diagnostics";
vi.mock("../src/diagnostics", () => ({ invoke: vi.fn() }));

it("自动上传默认仅 Wi-Fi，开关可恢复且不修改备份范围", async () => {
  let allowMobile;
  invoke.mockImplementation(async (command, args) => {
    if (command === "supports_file_backup") return true;
    if (command === "media_backup") {
      if (args.mode) allowMobile = args.mode === "allowMobile";
      return { mode:"images", treeName:"照片", allowMobile, message:"" };
    }
  });
  const mountFiles = () => mount(Files, {props:{folder:"AutoBackup"}});
  let view = mountFiles();
  await flushPromises();
  const toggle = () => view.get('.automatic [role="switch"]');
  expect(toggle().element.checked).toBe(false);
  await toggle().setValue(true);
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("media_backup", {folder:"AutoBackup",mode:"allowMobile"});
  view.unmount();
  view = mountFiles();
  await flushPromises();
  expect(toggle().element.checked).toBe(true);
  await toggle().setValue(false);
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("media_backup", {folder:"AutoBackup",mode:"wifiOnly"});
  expect(view.findAll(".automatic fieldset input:checked")).toHaveLength(2);
  expect(view.text()).toContain("仅在 Wi-Fi");
  invoke.mockRejectedValueOnce("保存失败");
  await toggle().setValue(true);
  await flushPromises();
  expect(toggle().element.checked).toBe(false);
  expect(view.text()).toContain("保存失败");
  view.unmount();
});
