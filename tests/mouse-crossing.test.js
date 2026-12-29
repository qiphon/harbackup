// @vitest-environment jsdom
import { it, expect, vi, afterEach, beforeEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import MouseShare from "../src/MouseShare.vue";
import { crossing, returnPoint } from "../src/mouseEdge";
import { invoke } from "../src/diagnostics";

vi.mock("../src/diagnostics", () => ({ invoke: vi.fn() }));
const main = [0, 0, 1920, 1080, 1];
const left = [-2560, -400, 2560, 1600, 2];
const displays = [main, left];

it.each([
  [1919, 0, false, true, 0, [1903, 0]],
  [0, 1079, false, false, 65535, [16, 1079]],
  [0, 0, true, false, 0, [0, 16]],
  [1919, 1080, true, true, 65535, [1919, 1063]],
  [1919, 1080, false, true, 65535, [1903, 1079]],
  [0, 1080, false, false, 65535, [16, 1079]],
  [1920, 0, true, false, 65535, [1919, 16]],
])("maps entry and return at %i,%i", (x, y, vertical, forward, offset, result) => {
  const edge = crossing({x, y, displays:[main]}, vertical, forward);
  expect(edge.hit).toBe(true);
  expect(edge.offset).toBe(offset);
  expect(returnPoint(main, vertical, forward, offset)).toEqual(result);
});

it.each([[0,400,false,false],[-1,400,false,true],[1800,400,false,true],[5000,0,false,true]])(
  "ignores internal seams, interior and invalid points %i,%i", (x,y,v,f) => {
    expect(crossing({x,y,displays},v,f)?.hit).toBeFalsy();
  });
it("allows the exposed part of a partially covered edge", () => {
  expect(crossing({x:-1,y:-150,displays},false,true).hit).toBe(true);
});
it("does not open an internal seam at the exact lower corner", () => {
  const right = [1920,0,1600,1080,1];
  expect(crossing({x:1919,y:1080,displays:[main,right]},false,true).hit).toBe(false);
});
it("allows scaled edges on negative-origin displays", () => {
  const edge = crossing({x:-2557,y:1199,displays},false,false);
  expect(edge.hit).toBe(true);
  expect(returnPoint(edge.display,false,false,edge.offset)).toEqual([-2528,1199]);
});

const peers = [{name:"first",link:"http://192.168.1.2/a"},{name:"second",link:"http://192.168.1.3/b"}];
let view, point, delta, allowed, handshake;
const calls = cmd => invoke.mock.calls.filter(([name]) => name === cmd).map(([,args]) => args);
const tick = async ms => { await vi.advanceTimersByTimeAsync(ms); await flushPromises(); };
async function click(label) {
  await view.findAll("button").find(b => b.text().includes(label)).trigger("click");
  await flushPromises();
}
beforeEach(async () => {
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout"]});
  localStorage.clear();
  point = {x:500,y:500,displays};
  delta = {x:0,y:0};
  allowed = true;
  handshake = async () => "first-token";
  invoke.mockReset().mockImplementation(async (cmd, args) => {
    if (cmd === "screen_platform") return "macos";
    if (cmd === "mouse_position") return args.mode === "edge" ? point : delta;
    if (cmd === "mouse_send") return args.packet ? "next-token" : handshake();
    if (cmd === "mouse_lease" || cmd === "clip_lease") return allowed && !args.stop;
  });
  view = mount(MouseShare,{props:{peers}});
  await flushPromises();
});
afterEach(() => { view.unmount(); vi.useRealTimers(); });
async function enter() {
  await click("开启跨屏");
  point.x = 1919;
  await tick(35);
}
it("does not jump when armed on an edge, then enters after moving inward", async () => {
  point.x = 1919;
  await enter();
  expect(calls("mouse_send")).toHaveLength(0);
  point.x = 1500;
  await tick(35);
  point.x = 1919;
  await tick(35);
  expect(view.find(".capture").exists()).toBe(true);
});
it("sends entry immediately, forwards clicks and scroll, releases on return and can cross again", async () => {
  await enter();
  expect(calls("mouse_send")[1]).toMatchObject({challenge:"first-token",packet:{x:512,buttons:0}});
  await view.get(".capture").trigger("mousedown",{buttons:1});
  await view.get(".capture").trigger("wheel",{deltaY:40});
  await tick(12);
  expect(calls("mouse_send")[2]).toMatchObject({challenge:"next-token",packet:{buttons:1,wheel:1}});
  delta.x = -100;
  await tick(12);
  expect(calls("mouse_send").at(-1).packet).toMatchObject({buttons:0,wheel:0,x:0});
  expect(calls("mouse_position").at(-1)).toEqual({mode:"return",target:[1903,500]});
  point.x = 1903;
  await tick(35);
  point.x = 1919;
  await tick(35);
  expect(calls("mouse_send").filter(a => !a.packet)).toHaveLength(2);
});
it("routes to the selected peer via its own edge on a second monitor", async () => {
  await click("second");
  await click("开启跨屏");
  point.x = 0;
  await tick(35);
  expect(calls("mouse_send")).toHaveLength(0);
  point.x = -2557;
  await tick(35);
  expect(calls("mouse_send")[1]).toMatchObject({link:peers[1].link,packet:{x:65023}});
});
it("does not capture on denied authorization",async () => {
  handshake = async () => { throw "未授权"; };
  await enter();
  expect(view.get('[role="alert"]').text()).toBe("未授权");
  expect(calls("mouse_position").every(a => a.mode === "edge")).toBe(true);
});
it.each(["handshake", "focus", "first packet"])("stays armed after an edge %s failure and needs a fresh crossing", async phase => {
  const original = invoke.getMockImplementation();
  const message = {handshake:"未授权",focus:"窗口已失去焦点","first packet":"鼠标连接中断"}[phase];
  let failed = false;
  invoke.mockImplementation(async (cmd, args) => {
    if (!failed && (phase === "focus" ? cmd === "mouse_position" && args.mode === "enter"
      : cmd === "mouse_send" && Boolean(args.packet) === (phase === "first packet"))) {
      failed = true;
      throw message;
    }
    return original(cmd, args);
  });
  await view.findAll("input")[1].setValue(true);
  await enter();
  expect(view.get('[role="alert"]').text()).toBe(message);
  expect(view.find(".capture").exists()).toBe(false);
  expect(view.text()).toContain("停止共享鼠标");
  const attempts = calls("mouse_send").length;
  await tick(800);
  expect(calls("mouse_send")).toHaveLength(attempts);
  expect(calls("mouse_position").some(({mode})=>mode === "move")).toBe(false);
  point.x = 1700;
  await tick(35);
  point.x = 1919;
  await tick(35);
  expect(calls("mouse_send").slice(attempts)).toMatchObject([
    {link:peers[0].link,keyboard:true,challenge:"",packet:null},
    {link:peers[0].link,keyboard:true,challenge:"first-token",packet:{x:512,buttons:0}}
  ]);
  expect(view.find(".capture").exists()).toBe(true);
  expect(view.find("[role=alert]").exists()).toBe(false);
});
it("never activates capture while the first packet is pending, or after Esc cancels it", async () => {
  let resolve;
  const original = invoke.getMockImplementation();
  invoke.mockImplementation((cmd,args) => cmd === "mouse_send" && args.packet
    ? new Promise(done => { resolve = done; }) : original(cmd,args));
  await enter();
  expect(view.find(".capture").exists()).toBe(false);
  expect(view.text()).toContain("正在连接");
  window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}));
  resolve("late");
  await tick(100);
  expect(view.find(".capture").exists()).toBe(false);
  expect(calls("mouse_send")).toHaveLength(2);
  expect(calls("mouse_position").some(({mode})=>mode === "move")).toBe(false);
});
it.each([true,false])("requires focus after a macOS WebView activation blur (refocused: %s)", async refocused => {
  let resolve;
  const original = invoke.getMockImplementation();
  invoke.mockImplementation((cmd,args) => cmd === "mouse_send" && args.packet
    ? new Promise(done => { resolve = done; }) : original(cmd,args));
  await view.findAll("input")[1].setValue(true);
  await enter();
  window.dispatchEvent(new Event("blur"));
  document.body.dispatchEvent(new KeyboardEvent("keydown",{key:"z",bubbles:true}));
  if (refocused) window.dispatchEvent(new Event("focus"));
  resolve("next");
  await tick(100);
  expect(view.find(".capture").exists()).toBe(refocused);
  expect(calls("mouse_send")).toHaveLength(2);
  if (!refocused) {
    expect(view.get("[role=alert]").text()).toContain("焦点");
    expect(calls("mouse_position").some(({mode})=>mode === "move")).toBe(false);
  }
});
it("does not retry an unsuccessful edge entry after the target disconnects", async () => {
  handshake = async () => { throw "未授权"; };
  await enter();
  await view.setProps({peers:peers.slice(1)});
  point.x = 1500;
  await tick(70);
  point.x = 1919;
  await tick(70);
  expect(calls("mouse_send")).toHaveLength(1);
  expect(view.find(".row").exists()).toBe(true);
});
it("pauses on a late Mac activation blur and resumes only after focus returns, without sending paused input", async () => {
  await view.findAll("input")[1].setValue(true);
  await enter();
  window.dispatchEvent(new Event("blur"));
  await tick(24);
  expect(view.find(".capture").exists()).toBe(false);
  document.body.dispatchEvent(new KeyboardEvent("keydown",{key:"x",bubbles:true}));
  expect(calls("mouse_position").some(a=>a.mode === "move")).toBe(false);
  window.dispatchEvent(new Event("focus"));
  await tick(24);
  expect(view.find(".capture").exists()).toBe(true);
  expect(calls("mouse_send")).toHaveLength(2);
  delta.x = 5;
  await tick(12);
  expect(calls("mouse_send").at(-1).packet.stroke).toBeUndefined();
  expect(calls("mouse_send").at(-1).packet.x).toBeGreaterThan(512);
  window.dispatchEvent(new Event("blur"));
  await tick(24);
  expect(view.find(".capture").exists()).toBe(false);
  expect(view.find(".row").exists()).toBe(true);
  expect(view.get("[role=alert]").text()).toContain("焦点");
});
it("requires a new crossing after a sustained Mac focus loss during entry", async () => {
  await enter();
  window.dispatchEvent(new Event("blur"));
  await tick(180);
  expect(view.text()).toContain("跨屏仍在待命");
  point.x = 1500;
  await tick(70);
  point.x = 1919;
  await tick(70);
  window.dispatchEvent(new Event("focus"));
  await tick(70);
  expect(view.find(".capture").exists()).toBe(false);
  expect(calls("mouse_send")).toHaveLength(2);
  point.x = 1500;
  await tick(70);
  point.x = 1919;
  await tick(70);
  expect(view.find(".capture").exists()).toBe(true);
  expect(calls("mouse_send")).toHaveLength(4);
});
it("drops a motion sample that resolves while activation is suspended", async () => {
  await enter();
  let resolve;
  invoke.mockImplementationOnce(() => new Promise(done => {resolve = done;}));
  await tick(12);
  window.dispatchEvent(new Event("blur"));
  resolve({x:100,y:30});
  await tick(15);
  window.dispatchEvent(new Event("focus"));
  await tick(24);
  expect(view.find(".capture").exists()).toBe(true);
  expect(calls("mouse_send")).toHaveLength(2);
});
it("never resumes a pending click after losing focus", async () => {
  await enter();
  await view.get(".capture").trigger("mousedown",{buttons:1});
  window.dispatchEvent(new Event("blur"));
  window.dispatchEvent(new Event("focus"));
  await tick(120);
  expect(view.find(".row").exists()).toBe(true);
  expect(calls("mouse_send")).toHaveLength(2);
});
it("enters at the center on explicit request even on an internal seam and preserves clicks", async () => {
  await click("second");
  await click("开启跨屏");
  point.x = 0;
  await tick(35);
  expect(calls("mouse_send")).toHaveLength(0);
  await click("直接进入");
  await tick(35);
  expect(calls("mouse_send")).toEqual([
    {link:peers[1].link,challenge:"",packet:null},
    {link:peers[1].link,challenge:"first-token",packet:{x:32768,y:32768,buttons:0,wheel:0,horizontal:0}}
  ]);
  delta.x = -10;
  await view.get(".capture").trigger("mousedown",{buttons:1});
  await tick(12);
  expect(calls("mouse_send").at(-1).packet).toMatchObject({buttons:1,x:32427});
  window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}));
  await tick(35);
  expect(view.find(".capture").exists()).toBe(false);
  expect(calls("mouse_send")).toHaveLength(3);
});
it("still requires authorization on direct entry and does not retry on the next arm", async () => {
  handshake = async () => { throw "对方未授权"; };
  await click("开启跨屏");
  await click("直接进入");
  await tick(35);
  expect(view.get('[role="alert"]').text()).toBe("对方未授权");
  await click("开启跨屏");
  await tick(100);
  expect(calls("mouse_send")).toHaveLength(1);
  expect(calls("mouse_position").every(a => a.mode === "edge")).toBe(true);
});
it("discards a late handshake after Esc",async () => {
  let resolve;
  handshake = () => new Promise(done => { resolve = done; });
  await enter();
  window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}));
  resolve("late");
  await tick(100);
  expect(calls("mouse_send")).toHaveLength(1);
  expect(view.find(".capture").exists()).toBe(false);
});
it("serializes direct entry with edge polling and cancels a pending request on Escape", async () => {
  let resolve;
  handshake = () => new Promise(done => { resolve = done; });
  await click("开启跨屏");
  await click("直接进入");
  point.x = 1919;
  await tick(120);
  expect(calls("mouse_send")).toHaveLength(1);
  expect(view.findAll("button").find(b => b.text().includes("同时开启键盘")).element.disabled).toBe(true);
  window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}));
  resolve("late");
  await tick(35);
  expect(calls("mouse_position").some(a => a.mode === "enter")).toBe(false);
  expect(view.find(".capture").exists()).toBe(false);
});
it.each(["blur","disconnect","Escape"])("stops sending on %s",async reason => {
  await enter();
  if (reason === "disconnect") await view.setProps({peers:peers.slice(1)});
  else window.dispatchEvent(reason === "blur" ? new Event("blur") : new KeyboardEvent("keydown",{key:reason}));
  await tick(100);
  expect(calls("mouse_send")).toHaveLength(2);
  expect(view.find(".capture").exists()).toBe(false);
});
it("renews consent only while the receiver remains available",async () => {
  await click("允许对方");
  expect(calls("mouse_allow")).toEqual([{link:peers[0].link}]);
  allowed = false;
  await tick(1000);
  expect(calls("mouse_lease").map(a=>a.stop)).toEqual([false,false,true]);
  expect(view.get('[role="alert"]').text()).toContain("辅助功能权限");
});

it("uses only one native receiver heartbeat at a time and stops immediately on a minimized Mac", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const normal = invoke.getMockImplementation();
  const renewals = [];
  invoke.mockImplementation((cmd, args) => {
    if (cmd === "mouse_lease" && !args.stop) {
      const pending = Promise.withResolvers();
      renewals.push(pending);
      return pending.promise;
    }
    return normal(cmd, args);
  });
  await click("允许对方");
  await tick(1200);
  expect(renewals).toHaveLength(1);
  renewals[0].resolve(true);
  await flushPromises();
  expect(renewals).toHaveLength(2);
  await view.setProps({peers:[]});
  expect(calls("mouse_lease").at(-1)).toEqual({stop:true});
  renewals[1].resolve(true);
  await tick(1200);
  expect(renewals).toHaveLength(2);
});

it("keeps the authorized pointer when the keyboard probe is denied and retries keys at the next crossing", async () => {
  await view.findAll("input")[1].setValue(true);
  handshake = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce("pointer-token")
    .mockResolvedValueOnce("keyboard-token");
  await enter();
  expect(calls("mouse_send")).toEqual([
    {link:peers[0].link, keyboard:true, challenge:"", packet:null},
    {link:peers[0].link, challenge:"", packet:null},
    expect.objectContaining({link:peers[0].link, challenge:"pointer-token", packet:expect.any(Object)}),
  ]);
  const surface = view.get(".capture");
  expect(surface.text()).toContain("仅鼠标");
  expect(surface.text()).toContain("允许对方同时控制键盘");
  expect(view.find(".ime").exists()).toBe(false);
  const key = new KeyboardEvent("keydown",{key:"a",cancelable:true});
  window.dispatchEvent(key);
  expect(key.defaultPrevented).toBe(false);
  await surface.trigger("mousedown",{buttons:1});
  await tick(12);
  expect(calls("mouse_send").at(-1).packet.buttons).toBe(1);
  await surface.trigger("mouseup",{buttons:0});
  await tick(12);
  delta.x = -100;
  await tick(12);
  for (const args of calls("mouse_send").slice(1)) {
    expect(args.keyboard).toBeUndefined();
    expect(args.packet?.stroke).toBeUndefined();
  }
  expect(view.text()).not.toContain("键盘共享已开启");
  expect(view.text()).toContain("下次跨屏");
  point.x = 1500;
  delta.x = 0;
  await tick(35);
  point.x = 1919;
  await tick(35);
  expect(calls("mouse_send").slice(-2)).toMatchObject([
    {keyboard:true,challenge:"",packet:null}, {keyboard:true,challenge:"keyboard-token"}
  ]);
  await view.get(".ime").trigger("keydown",{key:"b"});
  await tick(12);
  expect(calls("mouse_send").at(-1).packet.stroke.key).toBe("b");
});

it("never captures either device when both probes are denied", async () => {
  await view.findAll("input")[1].setValue(true);
  handshake = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce("对方未允许鼠标");
  await enter();
  expect(calls("mouse_send")).toHaveLength(2);
  expect(calls("mouse_position").every(a => a.mode === "edge")).toBe(true);
  expect(view.get("[role=alert]").text()).toContain("对方未允许鼠标");
  expect(view.text()).not.toContain("键盘共享已开启");
});

it("cancels a delayed mouse-only probe on Escape without sending an entry packet", async () => {
  const pending = Promise.withResolvers();
  handshake = vi.fn().mockResolvedValueOnce(null).mockReturnValueOnce(pending.promise);
  await view.findAll("input")[1].setValue(true);
  await enter();
  expect(calls("mouse_send")).toHaveLength(2);
  window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}));
  pending.resolve("late");
  await tick(70);
  expect(calls("mouse_position").every(a => a.mode === "edge")).toBe(true);
  expect(calls("mouse_send").every(a => !a.packet)).toBe(true);
});

it("negotiates mouse-only capture and streaming on a minimized Mac", async () => {
  const stream = minimizedMac();
  handshake = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce("pointer-token");
  await view.findAll("input")[1].setValue(true);
  await enter();
  expect(calls("mouse_position").find(a => a.mode === "capture")).toMatchObject({keyboard:false});
  expect(calls("mouse_stream")[0].route.keyboard).toBe(false);
  expect(view.text()).toContain("仅鼠标");
  stream.resolve(true);
  await flushPromises();
});

it("keeps keyboard local in mouse-only mode", async () => {
  await enter();
  expect(view.find(".ime").exists()).toBe(false);
  window.dispatchEvent(new KeyboardEvent("keydown",{key:"a"}));
  await tick(12);
  expect(calls("mouse_send").at(-1).packet.stroke).toBeUndefined();
});
it("forwards shortcuts, navigation and committed IME text only in control mode", async () => {
  await view.findAll("input")[1].setValue(true);
  await enter();
  expect(calls("mouse_send")[0].keyboard).toBe(true);
  const input = view.get(".ime");
  await input.trigger("keydown",{key:"c",metaKey:true});
  await input.trigger("keydown",{key:"ArrowLeft",shiftKey:true});
  await input.trigger("keydown",{key:"z",isComposing:true});
  input.element.dispatchEvent(new CompositionEvent("compositionend",{data:"中文"}));
  await tick(48);
  const keys = calls("mouse_send").slice(2).map(a=>a.packet.stroke);
  expect(keys.map(s=>s.key)).toEqual(["c","ArrowLeft","中","文"]);
  expect(keys[0].primary).toBe(true);
  expect(keys[1].shift).toBe(true);
  window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}));
  await tick(24);
  expect(view.find(".ime").exists()).toBe(false);
  expect(view.findAll("input")[1].element.checked).toBe(false);
});
it("passes keyboard permission only on explicit opt-in",async () => {
  await view.findAll("input")[1].setValue(true);
  await click("允许对方");
  expect(calls("mouse_allow")).toEqual([{link:peers[0].link,keyboard:true}]);
});
it("revokes clipboard sync when selecting a different peer",async () => {
  expect(calls("clip_start")).toEqual([]);
  await view.get("input").setValue(true);
  await flushPromises();
  expect(calls("clip_start")).toEqual([{link:peers[0].link}]);
  await click("second");
  await tick(1000);
  expect(calls("clip_lease")).toEqual([{stop:false},{stop:true}]);
  expect(view.get("input").element.checked).toBe(false);
});
it("shows clipboard failure and disables sync on worker exit",async () => {
  allowed = false;
  await view.get("input").setValue(true);
  await flushPromises();
  expect(view.get("[role=alert]").text()).toContain("剪贴板同步已停止");
  expect(view.get("input").element.checked).toBe(false);
});

it("handles focus falling back to the page but never forwards another field's keys", async () => {
  await view.findAll("input")[1].setValue(true);
  await enter();
  const event = key => new KeyboardEvent("keydown", {key,bubbles:true,cancelable:true});
  const field = document.createElement("input");
  document.body.appendChild(field);
  field.dispatchEvent(event("p"));
  field.remove();
  const key = event("k");
  document.body.dispatchEvent(key);
  expect(key.defaultPrevented).toBe(true);
  await tick(24);
  expect(calls("mouse_send").flatMap(a=>a.packet?.stroke?.key ?? [])).toEqual(["k"]);
  window.dispatchEvent(new Event("blur"));
  const local = event("a");
  document.body.dispatchEvent(local);
  expect(local.defaultPrevented).toBe(false);
});

it("supports text inserted without a printable keydown", async () => {
  await view.findAll("input")[1].setValue(true);
  await enter();
  const input = view.get(".ime").element;
  input.dispatchEvent(new InputEvent("beforeinput",{inputType:"insertText",data:"字",cancelable:true}));
  await tick(12);
  expect(calls("mouse_send").at(-1).packet.stroke.key).toBe("字");
});

it("accumulates two-axis trackpad deltas without amplifying tiny movements", async () => {
  await enter();
  const wheel = () => view.get(".capture").trigger("wheel",{deltaMode:0,deltaX:-10,deltaY:20});
  await wheel();
  await tick(12);
  expect(calls("mouse_send").at(-1).packet).toMatchObject({horizontal:0,wheel:0});
  await wheel(); await wheel(); await wheel();
  await tick(12);
  expect(calls("mouse_send").at(-1).packet).toMatchObject({horizontal:-1,wheel:2});
});

it.each([["windows",false],["linux",true]])("forwards %s pinch without local zoom or changing keyboard consent (%s)", async (platform,keyboard) => {
  view.unmount();
  invoke.mockResolvedValueOnce(platform);
  view = mount(MouseShare,{props:{peers}});
  await flushPromises();
  if (keyboard) await view.findAll("input")[1].setValue(true);
  const local = new WheelEvent("wheel",{cancelable:true,bubbles:true,ctrlKey:true,deltaY:50});
  view.element.dispatchEvent(local);
  expect(local.defaultPrevented).toBe(false);
  await enter();
  const surface = view.get(".capture").element;
  function wheel(options) {
    const event = new WheelEvent("wheel",{cancelable:true,bubbles:true,ctrlKey:true,...options});
    surface.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  }
  const ack = Promise.withResolvers();
  const normal = invoke.getMockImplementation();
  invoke.mockImplementation((cmd,args) => args?.packet?.gesture?.phase === "begin" ? ack.promise : normal(cmd,args));
  wheel({deltaY:-5});
  await tick(12);
  for (let i=0; i<100; i++) wheel({deltaY:-0.2});
  await tick(80);
  expect(calls("mouse_send")).toHaveLength(3);
  ack.resolve("pinch-token");
  await tick(12);
  expect(calls("mouse_send").at(-1).challenge).toBe("pinch-token");
  wheel({deltaY:15});
  await tick(200);
  const sent = calls("mouse_send").slice(2);
  expect(sent.map(a=>a.packet.gesture)).toEqual([
    {kind:"zoom",phase:"begin",delta:0},
    {kind:"zoom",phase:"change",delta:expect.closeTo(0.25)},
    {kind:"zoom",phase:"change",delta:-0.15},
    {kind:"zoom",phase:"end",delta:0}
  ]);
  expect(sent.every(a=>!!a.keyboard === keyboard && !a.packet.stroke && !a.packet.horizontal && !a.packet.wheel)).toBe(true);
  wheel({deltaMode:1,deltaY:2});
  wheel({ctrlKey:false,deltaX:-40});
  await tick(12);
  expect(calls("mouse_send").at(-1).packet).toMatchObject({wheel:2,horizontal:-1});
  expect(calls("mouse_send").at(-1).packet.gesture).toBeUndefined();
});

it.each(["return","Escape","blur"])("does not leak an unfinished pinch into the next crossing after %s", async reason => {
  await enter();
  await view.get(".capture").trigger("wheel",{ctrlKey:true,deltaY:15});
  await tick(12);
  expect(calls("mouse_send").at(-1).packet.gesture.phase).toBe("begin");
  if (reason === "return") {
    delta.x = -100;
    await tick(12);
    expect(calls("mouse_send").at(-1).packet.gesture).toEqual({kind:"zoom",phase:"cancel",delta:0});
    delta.x = 0;
  } else {
    window.dispatchEvent(reason === "blur" ? new Event("blur") : new KeyboardEvent("keydown",{key:"Escape"}));
    await tick(12);
    expect(calls("mouse_send")).toHaveLength(3);
  }
  point.x = 1500;
  if (reason !== "return") await click("开启跨屏");
  await tick(35);
  point.x = 1919;
  await tick(300);
  expect(view.find(".capture").exists()).toBe(true);
  expect(calls("mouse_send").flatMap(a=>a.packet?.gesture?.phase ?? [])).toEqual(
    reason === "return" ? ["begin","cancel"] : ["begin"]);
});

it("does not bounce back at the first edge pixel, then returns on a continued push", async () => {
  await enter();
  delta.x = -16;
  await tick(12);
  expect(view.find(".capture").exists()).toBe(true);
  delta.x = -7;
  await tick(12);
  expect(calls("mouse_position").at(-1).mode).toBe("return");
});

it("keeps short drags on the remote side and allows release at the boundary", async () => {
  await enter();
  await view.get(".capture").trigger("mousedown",{buttons:1});
  await tick(12);
  delta.x = -30;
  await tick(12);
  expect(calls("mouse_send").at(-1).packet.buttons).toBe(1);
  await view.get(".capture").trigger("mouseup",{buttons:0});
  delta.x = 0;
  await tick(12);
  expect(calls("mouse_send").at(-1).packet.buttons).toBe(0);
  expect(view.find(".capture").exists()).toBe(true);
});

it("can reauthorize keyboard on an existing mouse-only receiver without renewing the old lease", async () => {
  await click("允许对方");
  await view.setProps({keyboardRequest:peers[1].link});
  expect(view.text()).not.toContain("请求同时使用键盘");
  await view.setProps({keyboardRequest:peers[0].link});
  expect(view.text()).toContain("first 请求同时使用键盘");
  expect(calls("mouse_allow")).toEqual([{link:peers[0].link}]);
  await click("允许对方同时控制键盘");
  expect(view.text()).not.toContain("请求同时使用键盘");
  expect(calls("mouse_allow")).toEqual([{link:peers[0].link},{link:peers[0].link,keyboard:true,upgrade:true}]);
  await tick(401);
  expect(calls("mouse_lease")).toEqual([{stop:false},{stop:false},{stop:false}]);
  await click("停止共享");
  expect(calls("mouse_lease").at(-1)).toEqual({stop:true});
});

it("switches an armed sender to the keyboard endpoint and preserves physical clicks", async () => {
  await click("开启跨屏");
  await click("同时开启键盘跨屏");
  point.x = 1919;
  await tick(35);
  expect(calls("mouse_send").every(a=>a.keyboard)).toBe(true);
  for (const key of ["a"," ","F5","ArrowUp"]) await view.get(".ime").trigger("keydown", {key});
  await tick(48);
  expect(calls("mouse_send").slice(2).map(a=>a.packet.stroke)).toMatchObject(
    ["a"," ","F5","ArrowUp"].map(key=>({key,physical:true})));
});

it.each([true,false])("Windows touchpad swipes follow the negotiated keyboard grant (%s)", async grant => {
  view.unmount();
  invoke.mockResolvedValueOnce("windows");
  view = mount(MouseShare,{props:{peers}});
  await flushPromises();
  await view.findAll("input")[1].setValue(true);
  const normal = invoke.getMockImplementation();
  const swipe = {kind:"swipe",action:"spaceRight"};
  invoke.mockImplementation((cmd, args) => {
    if (cmd === "mouse_send" && args.keyboard && !grant) return Promise.resolve(null);
    if (cmd === "mouse_position" && args.mode === "touchpad") return Promise.resolve({session:82});
    if (cmd === "mouse_position" && args.mode === "move") return Promise.resolve({...delta, swipe});
    return normal(cmd,args);
  });
  await enter();
  await tick(12);
  const pad = calls("mouse_position").filter(a => a.mode === "touchpad");
  expect(pad.length).toBe(grant ? 1 : 0);
  const swipes = () => calls("mouse_send").filter(a => a.packet?.gesture);
  expect(swipes()).toHaveLength(grant ? 1 : 0);
  if (grant) {
    expect(swipes()[0]).toMatchObject({keyboard:true, packet:{gesture:swipe}});
    expect(calls("mouse_position").at(-1)).toMatchObject({mode:"move",session:82});
  }
  delta.x = -100;
  await tick(12);
  expect(swipes()).toHaveLength(grant ? 1 : 0);
  if (grant) expect(calls("mouse_position")).toContainEqual({mode:"release",target:null,session:82});
});

it("drops a late Windows touchpad subscription on Escape without sending a swipe", async () => {
  view.unmount();
  invoke.mockResolvedValueOnce("windows");
  view = mount(MouseShare,{props:{peers}});
  await flushPromises();
  await view.findAll("input")[1].setValue(true);
  const pending = Promise.withResolvers();
  const normal = invoke.getMockImplementation();
  invoke.mockImplementation((cmd,args) => args?.mode === "touchpad" ? pending.promise : normal(cmd,args));
  await enter();
  expect(calls("mouse_position").at(-1).mode).toBe("touchpad");
  window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}));
  pending.resolve({session:91});
  await flushPromises();
  expect(calls("mouse_position").at(-1)).toMatchObject({mode:"release",session:91});
  expect(view.find(".capture").exists()).toBe(false);
  expect(calls("mouse_send").some(a => a.packet?.gesture)).toBe(false);
});

it("forwards Windows Ctrl chords reported as Process but never sends IME preedit", async () => {
  view.unmount();
  invoke.mockResolvedValueOnce("windows");
  view = mount(MouseShare,{props:{peers}});
  await flushPromises();
  await view.findAll("input")[1].setValue(true);
  await enter();
  const input = view.get(".ime").element;
  const press = options => input.dispatchEvent(new KeyboardEvent("keydown",{key:"Process",keyCode:229,code:"KeyC",...options}));
  press({ctrlKey:true});
  press({isComposing:true});
  press({});
  input.dispatchEvent(new InputEvent("input",{data:"拼",inputType:"insertCompositionText",isComposing:true}));
  input.dispatchEvent(new CompositionEvent("compositionend",{data:"拼"}));
  input.dispatchEvent(new InputEvent("input",{data:"音",inputType:"insertText"}));
  input.dispatchEvent(new InputEvent("beforeinput",{inputType:"deleteContentBackward",cancelable:true}));
  await tick(60);
  expect(calls("mouse_send").flatMap(a=>a.packet?.stroke ?? [])).toMatchObject([
    {key:"c",primary:true,physical:true},{key:"拼",physical:false},{key:"音",physical:false},{key:"Backspace"}
  ]);
});

it("keeps a stationary remote cursor still, then sends a one-pixel move and a click", async () => {
  await enter();
  const initial = calls("mouse_send").at(-1).packet;
  await tick(1200);
  expect(calls("mouse_send").slice(1).map(({packet}) => packet)).toEqual([initial]);
  delta.y = 1;
  await tick(12);
  const moved = calls("mouse_send").at(-1).packet;
  expect(moved.y).toBe(initial.y + Math.round(65535 / main[3]));
  delta.y = 0;
  await view.get(".capture").trigger("mousedown", {buttons: 1});
  await tick(12);
  expect(calls("mouse_send").at(-1).packet).toMatchObject({buttons:1,y:moved.y});
});

function minimizedMac(capture = async () => ({session:7})) {
  vi.spyOn(document,"hidden","get").mockReturnValue(true);
  const normal = invoke.getMockImplementation();
  const stream = Promise.withResolvers();
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === "mouse_stream") return stream.promise;
    if (cmd === "mouse_position") {
      if (args.mode === "enter") return {background:true};
      if (args.mode === "capture") return capture();
      if (args.mode === "renew") {
        await new Promise(resolve => setTimeout(resolve,400));
        return {session:args.session};
      }
    }
    return normal(cmd,args);
  });
  return stream;
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each([false,true,undefined])("keeps native control active and explains unavailable gesture capture (tap: %s)", async gestureTap => {
  const stream = minimizedMac(async () => ({session:7,gestureTap}));
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  await enter();
  window.dispatchEvent(new Event("blur"));
  await tick(450);
  expect(view.text()).toContain("正在控制 first");
  expect(view.text().includes("部分多指手势无法转发")).toBe(gestureTap === false);
  expect(view.find("[role=alert]").exists()).toBe(false);
  expect(calls("mouse_stream")).toHaveLength(1);
  stream.resolve(true);
  await flushPromises();
  expect(view.text()).not.toContain("部分多指手势无法转发");
});

it("updates Mac gesture availability during a lease without restarting the mouse stream", async () => {
  const stream = minimizedMac(async () => ({session:7, gestureTap:true}));
  const normal = invoke.getMockImplementation();
  let available = false;
  invoke.mockImplementation(async (cmd, args) => {
    const result = await normal(cmd, args);
    return cmd === "mouse_position" && args.mode === "renew"
      ? { ...result, gestureTap: available } : result;
  });
  await enter();
  await tick(450);
  expect(view.text()).toContain("部分多指手势无法转发");
  available = true;
  await tick(450);
  expect(view.text()).not.toContain("部分多指手势无法转发");
  expect(view.text()).toContain("正在控制 first");
  expect(calls("mouse_stream")).toHaveLength(1);
  stream.resolve(true);
  await flushPromises();
});

it.each([true, false])("uses native edge pacing and one panel while inactive (minimized: %s)", async hidden => {
  const stream = minimizedMac();
  vi.spyOn(document, "hidden", "get").mockReturnValue(hidden);
  vi.spyOn(document, "hasFocus").mockReturnValue(false);
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const normal = invoke.getMockImplementation();
  const edges = [];
  invoke.mockImplementation((cmd, args) => {
    if (cmd === "mouse_position" && args.mode === "edge" && args.delay) {
      const pending = Promise.withResolvers();
      edges.push(pending);
      return pending.promise;
    }
    return normal(cmd,args);
  });
  await click("开启跨屏");
  expect(calls("mouse_position").at(-1)).toMatchObject({mode:"edge", delay:16});
  window.dispatchEvent(new Event("blur"));
  await tick(1000);
  expect(edges).toHaveLength(1);
  edges[0].resolve({...point, x:1919});
  await flushPromises();
  expect(calls("mouse_stream")).toHaveLength(1);
  expect(view.find(".capture").exists()).toBe(false);
  await tick(1200);
  expect(calls("mouse_position").filter(a => a.mode === "renew")).toHaveLength(4);
  expect(calls("mouse_position").some(a => a.mode === "move")).toBe(false);
  stream.resolve(true);
  await flushPromises();
  expect(edges).toHaveLength(2);
  expect(calls("mouse_show_error")).toHaveLength(0);
  expect(calls("mouse_stream")).toHaveLength(1);
});

// Native click, wheel, stroke, drag and return-point assertions live in
// pointer/stream.rs. No per-frame input should pass through a minimized webview.
it("hands the acknowledged session to one native stream and returns silently", async () => {
  const stream = minimizedMac();
  await view.findAll("input")[1].setValue(true);
  await enter();
  expect(view.find(".capture").exists()).toBe(false);
  expect(view.text()).toContain("正在控制 first");
  expect(invoke.mock.calls.filter(([cmd]) => cmd.startsWith("mouse_")).map(([cmd,args]) =>
    cmd === "mouse_gesture_access" ? "access" :
      args.mode || (cmd === "mouse_stream" ? "stream" : args.packet ? "ack" : "handshake")))
    .toEqual(["access","edge","edge","handshake","enter","ack","capture","stream","renew"]);
  expect(calls("mouse_position").find(a => a.mode === "capture")).toMatchObject({keyboard:true});
  expect(calls("mouse_stream")).toEqual([{session:7,link:peers[0].link,challenge:"next-token",
    route:{display:main,vertical:false,forward:true,x:512,y:30368,keyboard:true}}]);
  window.dispatchEvent(new Event("blur"));
  await tick(1650);
  expect(calls("mouse_position").filter(a => a.mode === "renew")).toHaveLength(5);
  expect(calls("mouse_position").filter(a => a.mode === "move")).toHaveLength(0);
  expect(calls("mouse_send")).toHaveLength(2);
  expect(calls("mouse_stream")).toHaveLength(1);
  stream.resolve(true);
  await flushPromises();
  expect(view.text()).toContain("跨屏待命");
  await tick(400);
  expect(calls("mouse_position").at(-1)).toEqual({mode:"edge",target:null});
  expect(calls("mouse_position").filter(a => a.mode === "renew")).toHaveLength(5);
  expect(calls("mouse_show_error")).toHaveLength(0);
});

it.each(["Escape","switch","unmount"])("releases native control quietly on %s", async reason => {
  const stream = minimizedMac();
  await enter();
  expect(calls("mouse_position").find(a => a.mode === "capture")).toMatchObject({keyboard:false});
  expect(calls("mouse_stream")[0].route.keyboard).toBe(false);
  if (reason === "switch") await view.setProps({activeLink:peers[1].link});
  else if (reason === "unmount") view.unmount();
  if (reason === "Escape") stream.resolve(false);
  else stream.reject("旧会话已结束");
  await tick(900);
  const releases = calls("mouse_position").filter(a => a.mode === "release");
  // Escape is handled inside the native command and already closed the panel.
  expect(releases).toEqual(reason === "Escape" ? [] : [{mode:"release",target:null,session:7}]);
  expect(calls("mouse_position").filter(a => a.mode === "renew")).toHaveLength(1);
  expect(calls("mouse_send")).toHaveLength(2);
  expect(calls("mouse_show_error")).toHaveLength(0);
  if (reason !== "unmount") expect(view.text()).toContain("开启跨屏");
});

it("disposes a late native session after cancellation without surfacing the main window", async () => {
  let resolveCapture;
  minimizedMac(() => new Promise(resolve => { resolveCapture = resolve; }));
  await enter();
  window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}));
  resolveCapture({session:8});
  await tick(60);
  expect(calls("mouse_position").at(-1)).toMatchObject({mode:"release",session:8});
  expect(calls("mouse_show_error")).toHaveLength(0);
});

it.each(["handshake","ack","stream","renew"])("reveals only one error on a minimized Mac after %s fails", async phase => {
  minimizedMac();
  const normal = invoke.getMockImplementation();
  invoke.mockImplementation(async (cmd, args) => {
    if ((cmd === "mouse_send" && (args.packet ? "ack" : "handshake") === phase) ||
        (cmd === "mouse_stream" && phase === "stream") ||
        (cmd === "mouse_position" && args.mode === "renew" && phase === "renew")) throw "鼠标连接中断";
    return normal(cmd,args);
  });
  await enter();
  await tick(140);
  expect(view.get("[role=alert]").text()).toBe("鼠标连接中断");
  expect(calls("mouse_show_error")).toHaveLength(1);
  const modes = calls("mouse_position").map(args => args.mode);
  if (phase === "stream" || phase === "renew") expect(modes.at(-1)).toBe("release");
  else expect(modes).not.toContain("capture");
});

it("does not undo a minimize during activation and can cross on the next edge", async () => {
  await enter();
  minimizedMac();
  window.dispatchEvent(new Event("blur"));
  await tick(150);
  expect(calls("mouse_show_error")).toHaveLength(0);
  expect(calls("mouse_send")).toHaveLength(2);
  point.x = 1700;
  await tick(35);
  point.x = 1919;
  await tick(35);
  expect(view.text()).toContain("正在控制 first");
  expect(calls("mouse_position").some(args => args.mode === "capture")).toBe(true);
  expect(calls("mouse_show_error")).toHaveLength(0);
});

it("warns before a Mac crossing when system gestures will stay local and opens settings only on request", async () => {
  view.unmount();
  const normal = invoke.getMockImplementation();
  invoke.mockClear();
  let missing = "accessibility";
  invoke.mockImplementation((cmd,args) => cmd === "mouse_gesture_access"
    ? Promise.resolve(missing) : normal(cmd,args));
  view = mount(MouseShare,{props:{peers}});
  await flushPromises();
  expect(view.text()).toContain("三指、四指");
  expect(calls("mouse_gesture_access")).toEqual([{request:false}]);
  await click("打开辅助功能");
  expect(calls("mouse_gesture_access").at(-1)).toEqual({request:true});
  missing = "monitoring";
  window.dispatchEvent(new Event("focus"));
  await flushPromises();
  expect(view.text()).toContain("打开输入监控");
  missing = "ready";
  window.dispatchEvent(new Event("focus"));
  await flushPromises();
  expect(view.text()).not.toContain("打开输入监控");
  expect(calls("mouse_send")).toHaveLength(0);
});
