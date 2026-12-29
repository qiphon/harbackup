// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { invoke } from "@tauri-apps/api/core";
import App from "../src/App.vue";
import MouseShare from "../src/MouseShare.vue";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {}, convertFileSrc: vi.fn() }));
const peer = {name:"电脑",link:"http://192.168.1.7:5000/session"};
const receive = {mode:"receive",keyboard:true,clipboard:true};
const calls = command => invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);
let view, snapshot, resume, point, delta;
const tick = async ms => { await vi.advanceTimersByTimeAsync(ms); await flushPromises(); };
async function launch() {
  view = mount(App, {attachTo:document.body});
  await flushPromises();
}
async function click(label, container = view) {
  const button = container.findAll("button").find(b => b.text().includes(label));
  expect(button.isVisible()).toBe(true);
  await button.trigger("click");
  await flushPromises();
}
const tab = label => click(label, view.get(".app-navigation"));
const panel = () => view.getComponent(MouseShare);

describe.each(["windows", "macos"])("%s persistent LAN sharing", platform => {
beforeEach(() => {
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout","setInterval","clearInterval"]});
  localStorage.clear();
  point = {x:500,y:500,displays:[[0,0,1920,1080,1]]};
  delta = {x:0,y:0};
  snapshot = {enabled:true,devices:[],connections:[peer],clipboard:null,input_preferences:{[peer.link]:null}};
  resume = "off";
  invoke.mockReset().mockImplementation(async (name, args) => {
    switch (name) {
      case "screen_platform": return platform;
      case "baidu_auth_status": return {status:"idle"};
      case "lan_resume": return resume;
      case "lan_sharing_status": return {...snapshot};
      case "lan_sharing_stop": snapshot.enabled = false; snapshot.connections = []; resume = "off"; return;
      case "mouse_lease": case "clip_lease": return !args.stop;
      case "mouse_send": return "nonce";
      case "mouse_position": return args.mode === "edge" ? point : delta;
      case "remember_lan_input": snapshot.input_preferences = {[args.link]:args.input}; return;
      case "lan_history": case "lan_messages": case "browser_downloads": case "bt_tasks":
      case "browser_bookmarks": case "profile_history": return [];
      default: return null;
    }
  });
});
afterEach(() => {
  view?.unmount();
  view = undefined;
  localStorage.clear();
  vi.useRealTimers();
});

it("shows a pending keyboard request across tabs and only upgrades by explicit local approval", async () => {
  await launch();
  await tab("局域网互传");
  await click("允许对方控制本机鼠标", panel());
  await tab("网盘");
  snapshot.keyboard_request = peer.link;
  await tick(1850);
  expect(view.get(".sharing-status").text()).toContain("请求键盘授权");
  expect(calls("mouse_allow")).toEqual([{link:peer.link}]);
  await click("管理共享");
  expect(panel().text()).toContain("电脑 请求同时使用键盘");
  await click("允许对方同时控制键盘", panel());
  expect(calls("mouse_allow").at(-1)).toEqual({link:peer.link, keyboard:true, upgrade:true});
  expect(calls("remember_lan_input")).toEqual([]);
  await tab("网盘");
  expect(view.get(".sharing-status").text()).toContain("接收键鼠");
  expect(view.get(".sharing-status").text()).not.toContain("请求键盘授权");
});

it("keeps receiver and clipboard leases across all tabs, stops on explicit shutdown", async () => {
  await launch();
  await tab("局域网互传");
  const original = panel().element;
  const [clips,keyboard] = panel().findAll('input[type="checkbox"]');
  await keyboard.setValue(true);
  await clips.setValue(true);
  await flushPromises();
  await click("允许对方控制本机鼠标", panel());
  for (const name of ["网盘","相册备份","浏览器","设置"]) {
    await tab(name);
    expect(view.get(".lan-layout").isVisible()).toBe(false);
    expect(view.get(".sharing-status").text()).toContain("接收键鼠");
    window.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape"}));
    const count = calls("mouse_lease").length;
    await tick(2400);
    expect(calls("mouse_lease").length).toBeGreaterThan(count);
    expect(calls("mouse_lease").every(args => !args.stop)).toBe(true);
    expect(calls("clip_lease").every(args => !args.stop)).toBe(true);
  }
  expect(calls("clip_lease").length).toBeGreaterThan(15);
  expect(calls("mouse_allow")).toEqual([{link:peer.link,keyboard:true}]);
  expect(calls("clip_start")).toEqual([{link:peer.link}]);
  await click("管理共享");
  expect(panel().element).toBe(original);
  await click("关闭共享");
  expect(calls("mouse_lease").at(-1)).toEqual({stop:true});
  expect(calls("clip_lease").at(-1)).toEqual({stop:true});
  await tab("网盘");
  expect(view.find(".sharing-status").exists()).toBe(false);
});

it("routes a crossing over the drive tab and returns to the same tab", async () => {
  await launch();
  await tab("局域网互传");
  await click("开启跨屏", panel());
  await tab("网盘");
  point.x = 1919;
  await tick(35);
  const surface = document.querySelector("body > .capture");
  expect(surface).not.toBeNull();
  surface.dispatchEvent(new MouseEvent("mousedown",{buttons:1}));
  await tick(12);
  expect(calls("mouse_send").at(-1).packet.buttons).toBe(1);
  delta.x = -120;
  await tick(12);
  expect(calls("mouse_position").at(-1).mode).toBe("return");
  expect(document.querySelector(".capture")).toBeNull();
  expect(view.get(".app-navigation [aria-current=page]").text()).toBe("网盘");
});

it("saves an explicit grant and reopens it with fresh credentials after an upgrade, before visiting LAN", async () => {
  await launch();
  await tab("局域网互传");
  const [clips, keyboard] = panel().findAll('input[type="checkbox"]');
  await keyboard.setValue(true);
  await clips.setValue(true);
  await flushPromises();
  await click("允许对方控制本机鼠标", panel());
  expect(calls("remember_lan_input")).toEqual([]);
  await panel().findAll("label").find(l => l.text().includes("重启或升级")).get("input").setValue(true);
  await flushPromises();
  expect(calls("remember_lan_input")).toEqual([{link:peer.link,input:receive}]);
  view.unmount();
  invoke.mockClear();
  resume = "active";
  const other = {name:peer.name,link:"temporary"};
  const renewed = {...peer,link:"fresh"};
  snapshot.connections = [other, renewed];
  snapshot.input_preferences = {[renewed.link]:receive};
  await launch();
  expect(calls("mouse_allow")).toEqual([{link:"fresh",keyboard:true}]);
  expect(calls("clip_start")).toEqual([{link:"fresh"}]);
  expect(view.get(".sharing-status").isVisible()).toBe(true);
  await tick(4000);
  expect(calls("mouse_allow")).toHaveLength(1);
  await tab("局域网互传");
  await click("停止共享鼠标", panel());
  expect(calls("remember_lan_input")).toEqual([{link:"fresh",input:null}]);
  await tick(4000);
  expect(calls("mouse_allow")).toHaveLength(1);
});

it("waits for the network and the authenticated link, then re-arms without sending input", async () => {
  resume = "waiting";
  await launch();
  await tick(1500);
  expect(calls("lan_resume")).toHaveLength(2);
  expect(calls("mouse_position")).toHaveLength(0);
  resume = "active";
  snapshot.connections = [{name:peer.name,link:"temporary"}];
  window.dispatchEvent(new Event("online"));
  await flushPromises();
  expect(calls("mouse_position")).toHaveLength(0);
  expect(panel().text()).not.toContain("重启或升级");
  snapshot.connections = [...snapshot.connections,peer];
  snapshot.input_preferences = {[peer.link]:{mode:"send",keyboard:true,clipboard:false}};
  await tick(1850);
  expect(calls("mouse_position").at(-1).mode).toBe("edge");
  expect(calls("mouse_send")).toEqual([]);
  point.x = 0; // The second device is placed to the left.
  await tick(35);
  expect(calls("mouse_send")[0]).toMatchObject({link:peer.link,keyboard:true,packet:null});
  window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}));
  await flushPromises();
  expect(calls("remember_lan_input").at(-1)).toEqual({link:peer.link,input:null});
  expect(calls("lan_resume")).toHaveLength(3);
});

it("cancelling a pending Windows resume prevents any delayed restart", async () => {
  resume = "waiting";
  snapshot.enabled = false;
  snapshot.connections = [];
  await launch();
  await tab("局域网互传");
  await click("取消自动恢复");
  window.dispatchEvent(new Event("online"));
  await tick(6000);
  expect(calls("lan_sharing_stop")).toHaveLength(1);
  expect(calls("lan_resume")).toHaveLength(1);
  expect(view.text()).not.toContain("正在等待原局域网");
});

it("revoking auto-pairing stops restored grants even while looking at another tab", async () => {
  resume = "active";
  snapshot.input_preferences = {[peer.link]:receive};
  await launch();
  expect(calls("mouse_allow")).toHaveLength(1);
  snapshot.input_preferences = {};
  await tick(2000);
  expect(calls("mouse_lease").at(-1)).toEqual({stop:true});
  expect(calls("clip_lease").at(-1)).toEqual({stop:true});
  expect(view.find(".sharing-status").exists()).toBe(false);
});

it("binds a replaced connection to the renewed grant instead of a same-name peer", async () => {
  resume = "active";
  const other = {...peer,link:"unrelated"};
  snapshot.connections = [other,peer];
  snapshot.input_preferences = {[peer.link]:receive};
  await launch();
  expect(calls("mouse_allow")).toEqual([{link:peer.link,keyboard:true}]);
  const next = {...peer,link:"replacement"};
  snapshot.connections = [other,next];
  snapshot.input_preferences = {[next.link]:receive};
  await tick(4000);
  expect(calls("mouse_allow")).toEqual([{link:peer.link,keyboard:true},{link:"replacement",keyboard:true}]);
  expect(calls("clip_start")).toEqual([{link:peer.link},{link:"replacement"}]);
  expect(calls("remember_lan_input")).toEqual([]);
});

it("restores only the selected scope and removes the saved choice when clipboard sharing is disabled", async () => {
  resume = "active";
  snapshot.input_preferences = {[peer.link]:{mode:"clipboard"}};
  await launch();
  expect(calls("clip_start")).toEqual([{link:peer.link}]);
  expect(calls("mouse_allow")).toEqual([]);
  expect(calls("mouse_position")).toEqual([]);
  await tab("局域网互传");
  await panel().get('input[type="checkbox"]').setValue(false);
  await flushPromises();
  expect(calls("remember_lan_input")).toEqual([{link:peer.link,input:null}]);
  await tick(2500);
  expect(calls("clip_start")).toHaveLength(1);
});

it("ends focused keyboard forwarding without stopping clipboard sync when leaving the tab", async () => {
  resume = "active";
  snapshot.input_preferences = {[peer.link]:{mode:"clipboard"}};
  await launch();
  await tab("局域网互传");
  await click("仅共享键盘", panel());
  expect(calls("mouse_send")).toHaveLength(1);
  await tab("网盘");
  window.dispatchEvent(new KeyboardEvent("keydown", {key:"s"}));
  await tick(2500);
  expect(calls("mouse_send")).toHaveLength(1);
  expect(calls("clip_lease").length).toBeGreaterThan(3);
  expect(calls("clip_lease").every(a => !a.stop)).toBe(true);
  expect(view.get(".sharing-status").text()).toContain("剪贴板同步中");
  expect(view.get(".sharing-status").text()).not.toContain("共享键盘");
  expect(calls("remember_lan_input")).toEqual([]);
});

it("does not transfer a clipboard grant when picking another device from the layout", async () => {
  resume = "active";
  snapshot.input_preferences = {[peer.link]:{mode:"clipboard"}, second:null};
  snapshot.connections = [peer,{name:"另一台",link:"second"}];
  await launch();
  await tab("局域网互传");
  await panel().get(".layout + label select").setValue("second");
  await flushPromises();
  await tick(2000);
  expect(calls("remember_lan_input")).toEqual([{link:peer.link,input:null}]);
  expect(calls("clip_lease").at(-1)).toEqual({stop:true});
  expect(calls("clip_start")).toEqual([{link:peer.link}]);
});

it("keeps the owner mounted when the app is still starting the service during a tab switch", async () => {
  snapshot = {name:"本机",enabled:false,devices:[],connections:[],clipboard:null};
  const original = invoke.getMockImplementation();
  let complete;
  invoke.mockImplementation((command, args) => command === "lan_sharing_start"
    ? new Promise(resolve => { complete = resolve; }) : original(command,args));
  await launch();
  await tab("局域网互传");
  await click("开启发现与共享");
  await tab("网盘");
  snapshot = {...snapshot, enabled:true, connections:[peer],input_preferences:{[peer.link]:receive}};
  complete();
  await flushPromises();
  expect(calls("mouse_allow")).toEqual([{link:peer.link,keyboard:true}]);
  expect(view.get(".sharing-status").text()).toContain("接收键鼠");
});

it("restores a late authenticated peer and respects revocation while minimized", async () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  try {
    resume = "active";
    snapshot.connections = [];
    snapshot.input_preferences = {};
    await launch();
    expect(calls("mouse_allow")).toHaveLength(0);
    snapshot.connections = [peer];
    snapshot.input_preferences = {[peer.link]:{mode:"typing",clipboard:false}};
    await tick(2100);
    expect(calls("mouse_allow")).toEqual([{link:peer.link,keyboard:true,typing:true}]);
    expect(calls("clip_start")).toHaveLength(0);
    snapshot.input_preferences = {};
    await tick(2100);
    expect(calls("mouse_lease").at(-1)).toEqual({stop:true});
    expect(calls("mouse_show_error")).toHaveLength(0);
  } finally { hidden.mockRestore(); }
});
});
