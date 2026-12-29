// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import LanTransfer from "../src/LanTransfer.vue";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({invoke:vi.fn(),Channel:class {}}));
let view;
const links = () => view.findAll("nav .links button");
const labels = () => links().map(b => b.text());
async function jump(label) {
  await links().find(b => b.text() === label).trigger("click");
  await flushPromises();
  expect(view.get("nav [aria-current=location]").text()).toBe(label);
}
async function render(enabled, platform = "windows") {
  const state = {enabled, devices:[], connections:[], clipboard:null, address:"192.168.1.1:1234", browser_code:"abc"};
  if (enabled) state.connections.push({name:"PC", link:"http://192.168.1.2:9000/share"});
  invoke.mockImplementation(async cmd => ({
    lan_sharing_status: structuredClone(state), lan_history:[], lan_messages:[], screen_platform:platform, mouse_lease:true
  })[cmd] ?? null);
  view = mount(LanTransfer, {attachTo:document.body});
  await flushPromises();
  return state;
}
afterEach(() => {
  view?.unmount();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("offers only available sections while discovery is off and tracks manual scrolling", async () => {
  await render(false);
  expect(labels()).toEqual(["共享设置","局域网摄像头","接收文件","发送文件","传输记录"]);
  view.findAll("[data-lan-section]").forEach((el,i) => {
    vi.spyOn(el.element,"getBoundingClientRect").mockReturnValue({top:[-320,-120,10,10,350][i]});
  });
  window.dispatchEvent(new Event("scroll"));
  await vi.waitFor(() => expect(view.get("nav [aria-current]").text()).toBe("接收文件"));
  await view.get(".trigger").trigger("click");
  expect(view.get(".links").classes()).toContain("expanded");
  await view.get(".trigger").trigger("keydown",{key:"Escape"});
  expect(view.get(".trigger").attributes("aria-expanded")).toBe("false");
});

it("opens collapsed destinations, moves focus and drops disconnected controls", async () => {
  vi.useFakeTimers({toFake:["setInterval","clearInterval"]});
  const state = await render(true);
  expect(labels()).toContain("屏幕投送");
  expect(labels()).toContain("键鼠共享");
  const room = view.get("details.browser-room").element;
  room.scrollIntoView = vi.fn();
  await jump("浏览器互传");
  expect(room.open).toBe(true);
  expect(document.activeElement).toBe(room);
  expect(room.scrollIntoView).toHaveBeenCalledOnce();
  const chat = view.get("[data-lan-section=聊天记录]").element;
  chat.scrollIntoView = vi.fn();
  await view.get("[data-expand-chat]").trigger("click");
  expect(view.get("[data-expand-chat]").attributes("aria-expanded")).toBe("false");
  await jump("聊天记录");
  expect(view.get("[data-expand-chat]").attributes("aria-expanded")).toBe("true");
  state.connections = [];
  await vi.advanceTimersByTimeAsync(3000);
  await flushPromises();
  for (const name of ["聊天记录","键鼠共享","屏幕投送","文件与文字"]) expect(labels()).not.toContain(name);
  expect(view.findAll("nav [aria-current]")).toHaveLength(1);
});

it.each(["macos", "windows"])("keeps input and its navigation item on %s when a legacy peer replaces its session between polls", async platform => {
  vi.useFakeTimers({toFake:["setInterval","clearInterval"]});
  const state = await render(true, platform);
  const input = () => view.get('[data-lan-section="键鼠共享"]');
  const allow = () => input().findAll("button").find(b => b.text() === "允许对方控制本机鼠标").trigger("click");
  const initial = state.connections[0];
  await allow();
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("mouse_allow", {link:initial.link});
  // Older clients supply only name and link. Re-pairing can replace the
  // existing link without this window ever observing an empty list.
  const renewed = {name:initial.name,link:"http://192.168.1.2:9000/renewed"};
  state.connections = [renewed];
  await vi.advanceTimersByTimeAsync(1800);
  await flushPromises();
  expect(labels().filter(name => name === "键鼠共享")).toHaveLength(1);
  expect(input().text()).toContain("仅共享键盘");
  expect(input().text()).toContain("开启跨屏");
  expect(invoke).toHaveBeenCalledWith("mouse_lease",{stop:true});
  expect(invoke.mock.calls.filter(([cmd])=>cmd === "mouse_allow")).toHaveLength(1);
  expect(invoke).not.toHaveBeenCalledWith("mouse_send",expect.anything());
  await allow();
  expect(invoke).toHaveBeenCalledWith("mouse_allow",{link:renewed.link});
});

it("opens input for the chosen connection even after the previous chat target leaves", async () => {
  vi.useFakeTimers({toFake:["setInterval","clearInterval"]});
  const state = await render(true);
  const first = state.connections[0];
  const second = {name:first.name,link:"http://192.168.1.3:9000/second"};
  const third = {name:first.name,link:"http://192.168.1.4:9000/third"};
  state.connections = [second,third];
  await vi.advanceTimersByTimeAsync(1800);
  await flushPromises();
  expect(view.find("#share-text").exists()).toBe(false);
  const panel = view.get('[data-lan-section="键鼠共享"]');
  panel.element.scrollIntoView = vi.fn();
  const shortcuts = view.findAll(".contacts button").filter(b => b.text() === "键鼠共享");
  expect(shortcuts).toHaveLength(2);
  await shortcuts[1].trigger("click");
  await flushPromises();
  expect(panel.element.scrollIntoView).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(panel.element);
  expect(panel.get("select:not([aria-label])").element.value).toBe(third.link);
  expect(invoke.mock.calls.some(([cmd])=>cmd==="mouse_allow" || cmd==="mouse_send")).toBe(false);
  await panel.findAll("button").find(b => b.text() === "仅允许键盘输入").trigger("click");
  expect(invoke).toHaveBeenCalledWith("mouse_allow",{link:third.link, keyboard:true,typing:true});
});

it.each(["macos", "windows", "linux"])("shows input for a name/link-only connection on %s", async platform => {
  await render(true,platform);
  expect(labels()).toContain("键鼠共享");
  expect(view.get(".contacts").text()).toContain("键鼠共享");
  expect(view.get('[data-lan-section="键鼠共享"]').text()).toContain("键盘跟随鼠标跨屏");
});

it.each(["android", "ios"])("does not advertise unavailable desktop commands on %s", async platform => {
  await render(true,platform);
  expect(labels()).not.toContain("键鼠共享");
  expect(view.get(".contacts").text()).not.toContain("键鼠共享");
});
