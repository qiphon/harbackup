// @vitest-environment jsdom
import { it, expect, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import BrowserTab from "../src/BrowserTab.vue";
import { invoke } from "@tauri-apps/api/core";
vi.mock("@tauri-apps/api/core", () => ({invoke:vi.fn(),Channel:class {}}));

it("shows every entry when all bookmarks are uncategorized", async () => {
  const rows = Array.from({length:8}, (_,i) => "https://example.org/" + i);
  invoke.mockImplementation(async key => key === "browser_bookmarks" ? rows : []);
  const view = mount(BrowserTab);
  try {
    await flushPromises();
    expect(view.findAll(".visit").map(b => b.attributes("title"))).toEqual(rows);
    await view.get(".groups button:last-child").trigger("click");
    expect(view.findAll(".visit")).toHaveLength(8);
    await view.get('[aria-label="搜索书签"]').setValue("未分类");
    expect(view.findAll(".visit")).toHaveLength(8);
  } finally { view.unmount(); }
});

it("refreshes all bookmarks after returning from a page with new uncategorized entries",async () => {
  const rows = Array.from({length:4},(_,i)=>({url:"https://example.org/"+i,title:"站点"+i,category:"电视"}));
  invoke.mockImplementation(async key => key === "browser_bookmarks" ? rows : []);
  const view = mount(BrowserTab);
  try {
    await flushPromises();
    await view.get(".groups button:last-child").trigger("click");
    await view.get('[aria-label="搜索书签"]').setValue("站点");
    rows.push({url:"https://example.org/5",title:"第五个"}, {url:"https://example.org/6",title:"第六个",category:"  "});
    view.vm.refreshHomeBookmarks();
    await flushPromises();
    expect(view.findAll(".visit")).toHaveLength(6);
    expect(view.get('[aria-label="搜索书签"]').element.value).toBe("");
    await view.findAll(".groups button").find(b=>b.text()==="未分类").trigger("click");
    expect(view.findAll(".visit").map(b=>b.attributes("title"))).toEqual(rows.slice(4).map(b=>b.url));
    view.vm.showTools("https://example.org");
    await flushPromises();
    expect(view.findAll(".visit")).toHaveLength(6);
  } finally { view.unmount(); }
});
