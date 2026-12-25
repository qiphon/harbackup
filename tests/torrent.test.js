// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { mount, flushPromises, enableAutoUnmount } from "@vue/test-utils";
import Browser from "../src/BrowserTab.vue";
import { invoke } from "../src/diagnostics";

vi.mock("../src/diagnostics", () => ({ invoke: vi.fn() }));
enableAutoUnmount(afterEach);
afterEach(() => {
  localStorage.removeItem("autobackup.panel.downloads");
  localStorage.removeItem("autobackup.panel.torrents");
});
const magnet = "magnet:?xt=urn:btih:" + "a".repeat(40);
async function browser() {
  invoke.mockReset().mockImplementation(async (key,args) => {
    if (key === "browser_downloads") return [{id:"7",name:"demo.torrent",status:"saved"}];
    if (key === "bt_tasks" && args.action !== "list") return [
      {id:1,name:"demo",state:args.action==="pause"?"paused":"live",done:24,total:100}
    ];
    return [];
  });
  const view = mount(Browser,{attachTo:document.body});
  await flushPromises();
  return view;
}
it("requires explicit confirmation before starting a magnet and supports pause/resume", async () => {
  const view = await browser();
  const heading = view.get('[data-panel="torrents"] button[aria-expanded]');
  expect(heading.attributes("aria-expanded")).toBe("false");
  expect(view.get(".bt form").isVisible()).toBe(false);
  view.vm.showTools(magnet);
  await flushPromises();
  expect(heading.attributes("aria-expanded")).toBe("true");
  expect(view.get(".bt form").isVisible()).toBe(true);
  expect(view.get(".bt input").element.value).toBe(magnet);
  expect(invoke).not.toHaveBeenCalledWith("bt_tasks",expect.objectContaining({action:"add"}));
  await view.get(".bt form").trigger("submit");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("bt_tasks",{action:"add",magnet,folder:""});
  for (const action of ["pause","resume"]) {
    await view.get(".bt article button").trigger("click");
    await flushPromises();
    expect(invoke).toHaveBeenCalledWith("bt_tasks",{action,id:1});
  }
});
it("imports saved seeds by download ID and routes typed magnets away from web navigation", async () => {
  const view = await browser();
  await view.get("#browser-address").setValue(magnet);
  await view.get("form").trigger("submit");
  expect(invoke).not.toHaveBeenCalledWith("open_browser",expect.anything());
  expect(view.get(".bt input").element.value).toBe(magnet);
  await view.get('[data-panel="torrents"] button[aria-expanded]').trigger("click");
  expect(view.get(".bt form").isVisible()).toBe(false);
  await view.get('[data-panel="downloads"] button[aria-expanded]').trigger("click");
  const create = view.findAll("button").find(b => b.text()==="创建 BT 任务");
  expect(create.isVisible()).toBe(true);
  await create.trigger("click");
  expect(view.get(".bt form").isVisible()).toBe(true);
  expect(invoke).not.toHaveBeenCalledWith("bt_tasks",expect.objectContaining({action:"add"}));
  await view.get(".bt form").trigger("submit");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("bt_tasks",{action:"add",seedId:"7",folder:""});
});
