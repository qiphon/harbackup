// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mount, flushPromises, enableAutoUnmount } from "@vue/test-utils";
import { h, nextTick } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { Settings } from "@lucide/vue";
import { television } from "../src/tvNavigation";
import FeaturePanel from "../src/FeaturePanel.vue";
import App from "../src/App.vue";
import LanTransfer from "../src/LanTransfer.vue";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {} }));
enableAutoUnmount(afterEach);
let responses;
beforeEach(() => {
  localStorage.clear();
  responses = {
    supports_file_backup: true, baidu_auth_status: { status: "connected" },
    media_backup: { mode: "off" }, backup_permissions: { media: "granted", background: "available" },
    lan_sharing_status: {
      enabled: true, devices: [], clipboard: null, address: "192.168.1.1:1234", browser_code: "demo",
      connections: [{ name: "PC", link: "http://192.168.1.2:9000/share" }]
    },
    lan_messages: [], lan_history: [], screen_platform: "macos",
    browser_downloads: [], bt_tasks: [], profile_history: [], cloud_targets: { items: [] },
    drive_list: { items: [], more: false }, list_file_backups: { files: [], has_more: false }
  };
  invoke.mockReset().mockImplementation(async name => responses[name] ?? null);
});
afterEach(() => {
  television.value = false;
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
});

function panel(props = {}) {
  return mount(FeaturePanel, {
    props: { name: "demo", label: "选项", icon: Settings, ...props },
    slots: { default: () => h("input") }, attachTo: document.body
  });
}
it("keeps the same form and saves separate open states for different categories", async () => {
  const view = panel();
  const field = view.get("input");
  await field.setValue("draft");
  const button = view.get("button");
  expect(button.attributes("aria-controls")).toBe(view.get(".panel-content").attributes("id"));
  await button.trigger("click");
  expect(button.attributes("aria-expanded")).toBe("false");
  expect(field.isVisible()).toBe(false);
  expect(panel().get("input").isVisible()).toBe(false);
  expect(panel({name:"other"}).get("input").isVisible()).toBe(true);
  await button.trigger("click");
  expect(view.get("input").element).toBe(field.element);
  expect(field.element.value).toBe("draft");
  expect(panel({collapsed:true}).get("input").isVisible()).toBe(true);
});

it("temporarily shows mandatory steps without losing the saved preference", async () => {
  const view = panel();
  await view.get("button").trigger("click");
  await view.setProps({pinned:true});
  expect(view.get("input").isVisible()).toBe(true);
  expect(view.find("button").exists()).toBe(false);
  await view.setProps({pinned:false});
  expect(view.get("input").isVisible()).toBe(false);
  view.vm.reveal();
  await nextTick();
  expect(view.get("input").isVisible()).toBe(true);
  expect(panel().get("input").isVisible()).toBe(false);
});

it("works in memory if the webview blocks storage", async () => {
  const denied = () => { throw new Error("blocked"); };
  vi.spyOn(Storage.prototype,"getItem").mockImplementation(denied);
  vi.spyOn(Storage.prototype,"setItem").mockImplementation(denied);
  const view = panel({collapsed:true});
  await view.get("button").trigger("click");
  expect(view.get("input").isVisible()).toBe(true);
});

it("reveals collapsed LAN sections from the sidebar and device shortcuts", async () => {
  const view = mount(LanTransfer, {attachTo:document.body});
  await flushPromises();
  const jump = async (name, label) => {
    const section = view.get('[data-panel="' + name + '"]');
    await section.get(".panel-heading").trigger("click");
    const target = view.get('[data-lan-section="' + label + '"]');
    target.element.scrollIntoView = vi.fn();
    expect(target.isVisible()).toBe(false);
    await view.findAll("nav .links button").find(b => b.text() === label).trigger("click");
    await flushPromises();
    expect(target.isVisible()).toBe(true);
    expect(document.activeElement).toBe(target.element);
  };
  await jump("lan-pair", "附近设备");
  await jump("lan-connected", "聊天记录");
  const input = view.get('[data-lan-section="键鼠共享"]');
  input.element.scrollIntoView = vi.fn();
  await view.get('[data-panel="lan-input"] .panel-heading').trigger("click");
  expect(input.isVisible()).toBe(false);
  await view.get('[aria-label="PC 键鼠共享"]').trigger("click");
  await flushPromises();
  expect(input.isVisible()).toBe(true);
  expect(document.activeElement).toBe(input.element);
});

it("retains the draft and marks incoming messages while the device panel is closed", async () => {
  vi.useFakeTimers({toFake:["setInterval","clearInterval"]});
  const view = mount(LanTransfer, {attachTo:document.body});
  await flushPromises();
  const workspace = view.get('[data-panel="lan-connected"]');
  const heading = workspace.get(".panel-heading");
  await workspace.get("textarea").setValue("未发送");
  await heading.trigger("click");
  responses.lan_messages = [{text:"新内容", mine:false}];
  await vi.advanceTimersByTimeAsync(1300);
  expect(heading.text()).toContain("新消息");
  await heading.trigger("click");
  await flushPromises();
  expect(heading.text()).not.toContain("新消息");
  expect(workspace.get("textarea").element.value).toBe("未发送");
  expect(workspace.get("[role=log]").text()).toContain("新内容");
});

it("late TV detection expands every category and nested disclosure without reading private logs", async () => {
  localStorage.setItem("autobackup.panel.manual","closed");
  const view = mount(App, {attachTo:document.body});
  await flushPromises();
  const manual = view.get('[data-panel="manual"] .panel-content');
  expect(manual.isVisible()).toBe(false);
  television.value = true;
  await nextTick();
  expect(manual.isVisible()).toBe(true);
  const nav = view.findAll(".app-navigation button");
  for (const [i, name] of ["automatic","drive","lan-connected","browser-options","account"].entries()) {
    await nav[i].trigger("click");
    await flushPromises();
    expect(view.get('[data-panel="' + name + '"] .panel-content').isVisible()).toBe(true);
    expect(view.find("details, summary, .panel-title button, [data-expand-chat], .trigger").exists()).toBe(false);
    if (i === 2) expect(view.get('[role="log"]').isVisible()).toBe(true);
    if (i === 3) expect(view.get('[data-panel="torrents"] form').isVisible()).toBe(true);
  }
  expect(view.get(".help ol").isVisible()).toBe(true);
  expect(view.get("#system-log").isVisible()).toBe(true);
  expect(invoke.mock.calls.some(([cmd]) => cmd === "read_system_log")).toBe(false);
  expect(localStorage.getItem("autobackup.panel.manual")).toBe("closed");
});

it("uses late platform defaults only until the user makes a choice", async () => {
  const view = panel();
  await view.setProps({ collapsed:true });
  expect(view.get("input").isVisible()).toBe(false);
  await view.get("button").trigger("click");
  await view.setProps({ collapsed:false });
  await view.setProps({ collapsed:true });
  expect(view.get("input").isVisible()).toBe(true);
});

it("opens the authorization form when following a connection shortcut", async () => {
  responses.baidu_auth_status = { status:"idle" };
  localStorage.setItem("autobackup.panel.account","closed");
  const view = mount(App, {attachTo:document.body});
  await flushPromises();
  await view.get(".welcome button").trigger("click");
  await flushPromises();
  expect(view.get("#app-key").isVisible()).toBe(true);
  expect(localStorage.getItem("autobackup.panel.account")).toBe("closed");
});
