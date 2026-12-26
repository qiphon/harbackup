// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { invoke } from "@tauri-apps/api/core";
import CloudTargets from "../src/CloudTargets.vue";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), convertFileSrc: vi.fn() }));

afterEach(() => localStorage.removeItem("autobackup.panel.targets"));

async function openAddTarget() {
  const view = mount(CloudTargets,{props:{folder:"AutoBackup"}, attachTo:document.body});
  await flushPromises();
  const heading = view.get("button[aria-expanded]");
  expect(heading.attributes("aria-expanded")).toBe("false");
  await heading.trigger("click");
  expect(heading.attributes("aria-expanded")).toBe("true");
  const add = view.findAll("button").find(button => button.text() === "添加云盘");
  expect(add.isVisible()).toBe(true);
  await add.trigger("click");
  expect(view.get("form").isVisible()).toBe(true);
  return view;
}

it("keeps credentials out of account rows and pauses only the selected target", async () => {
  const entry = { id:"a", label:"NAS", enabled:true, directory:"/photos", provider:"webdav" };
  invoke.mockResolvedValueOnce({items:[]}).mockResolvedValueOnce({items:[entry]})
    .mockResolvedValueOnce({items:[{...entry,enabled:false}]}).mockResolvedValueOnce({items:[]});
  const view = await openAddTarget();
  const inputs = view.findAll("input");
  const values = ["NAS","https://host/dav/","user","test-password","/photos"];
  for (const [i, input] of inputs.entries()) await input.setValue(values[i]);
  await view.get("form").trigger("submit");
  await flushPromises();
  expect(invoke).toHaveBeenLastCalledWith("cloud_targets",{request: expect.objectContaining({action:"add", secret:"test-password",provider:"webdav"})});
  expect(view.html()).not.toContain("test-password");
  await view.get("input[type=checkbox]").setValue(false);
  await flushPromises();
  expect(invoke).toHaveBeenLastCalledWith("cloud_targets",{request:{action:"toggle", id:"a",enabled:false}});
  expect(view.text()).toContain("已暂停");
  await view.get('[aria-label="移除 NAS"]').trigger("click");
  await flushPromises();
  expect(view.find("input[type=checkbox]").exists()).toBe(false);
  view.unmount();
});

it("uses the app folder for another Baidu account and clears the previous password", async () => {
  invoke.mockResolvedValueOnce({items:[]}).mockResolvedValueOnce({pin:"ABC",code:"private-code"});
  const view = await openAddTarget();
  await view.get("input[type=password]").setValue("unused");
  await view.get("select").setValue("baidu");
  expect(view.find("input[type=password]").exists()).toBe(false);
  expect(view.get('input[pattern="/.*"]').element.value).toBe("/apps/AutoBackup");
  await view.get("form").trigger("submit");
  await flushPromises();
  expect(view.get('[aria-label="设备授权码"]').element.value).toBe("ABC");
  expect(view.html()).not.toContain("private-code");
  expect(invoke).toHaveBeenLastCalledWith("cloud_targets",{request:{action:"start",provider:"baidu",user:""}});
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable:true, value:{writeText} });
  try {
    const label = view.get('input[maxlength="48"]');
    await label.setValue("家庭云盘");
    invoke.mockResolvedValueOnce(undefined);
    await view.get(".device-authorization .primary").trigger("click");
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith("ABC");
    expect(invoke).toHaveBeenLastCalledWith("open_browser",{address:"https://openapi.baidu.com/device"});
    expect(label.element.value).toBe("家庭云盘");
    expect(view.get('input[pattern="/.*"]').element.value).toBe("/apps/AutoBackup");
    invoke.mockResolvedValueOnce({items:[{id:"b",label:"家庭云盘",provider:"baidu",directory:"/apps/AutoBackup",enabled:true}]});
    await view.get("form").trigger("submit");
    await flushPromises();
    expect(invoke).toHaveBeenLastCalledWith("cloud_targets",{request:expect.objectContaining({action:"finish",code:"private-code",provider:"baidu",label:"家庭云盘",directory:"/apps/AutoBackup",secret:""})});
    expect(view.text()).toContain("已保存");
  } finally { delete navigator.clipboard; view.unmount(); }
});

it("restores the checked state when a target cannot be paused", async () => {
  const entry = { id:"a", label:"NAS", enabled:true, directory:"/photos", provider:"webdav" };
  invoke.mockResolvedValueOnce({items:[entry]}).mockRejectedValueOnce("storage failed");
  const view = mount(CloudTargets,{props:{folder:"AutoBackup"}});
  await flushPromises();
  const toggle = view.get("input[type=checkbox]");
  await toggle.setValue(false);
  await flushPromises();
  expect(toggle.element.checked).toBe(true);
  expect(view.text()).toContain("操作失败");
  expect(view.text()).toContain("已启用");
  view.unmount();
});
