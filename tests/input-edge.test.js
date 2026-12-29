// @vitest-environment jsdom
// TwinDesk cursorlock, cursor-portals-kvm and windows/test/kvm-input scenarios.
import { mount, flushPromises, enableAutoUnmount } from "@vue/test-utils";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { emitTo, listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import InputEdge from "../src/InputEdge.vue";
import EdgeWindow from "../src/EdgeWindow.vue";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(), emitTo: vi.fn() }));
enableAutoUnmount(afterEach);
const peer = { name:"电脑", link:"http://192.168.0.1:1234/grant" };
let handlers;
beforeEach(() => {
  vi.useFakeTimers();
  handlers = {};
  listen.mockReset().mockImplementation(async (name, fn) => {
    handlers[name] = payload => fn({payload});
    return () => delete handlers[name];
  });
  invoke.mockReset().mockResolvedValue(undefined);
  emitTo.mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.useRealTimers());
const inputs = () => emitTo.mock.calls.filter(([target,name]) => target === "main" && name === "edge-input")
  .map(([, , event])=>event).filter(e=>e?.type);
async function strip(side, hold = "") {
  const win=mount(EdgeWindow,{attachTo:document.body});
  await flushPromises();
  handlers["edge-config"]({side,hold,swap:false,reverse:false,name:peer.name});
  await flushPromises();
  return win;
}

it.each([
  ["right",0,32768,0,50], ["left",65535,32768,99,50],
  ["top",32768,65535,50,99], ["bottom",32768,0,50,0],
])("%s 边保留进入位置与返回比例，松开按键",async (side,x,y,clientX,clientY)=>{
  const win=await strip(side);
  win.element.getBoundingClientRect = () => ({left:0,top:0,width:100,height:100});
  await win.trigger("pointerenter",{clientX:50,clientY:50});
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("edge_cross",{enter:true,offset:0.5});
  expect(inputs()[0]).toEqual({type:"point",x,y});
  await win.trigger("keydown",{code:"KeyB"});
  await win.trigger("pointermove",{clientX:50,clientY:50});
  await win.trigger("pointermove",{clientX,clientY});
  await flushPromises();
  expect(invoke).toHaveBeenLastCalledWith("edge_cross",{enter:false,offset:0.5});
  expect(inputs().at(-1)).toEqual({type:"reset"});
  const count=inputs().length;
  await win.trigger("keydown",{code:"KeyZ"});
  expect(inputs()).toHaveLength(count);
});

it("按住指定修饰键才穿屏，Scroll Lock/F14 不随自动重复切换，Esc 始终返回",async()=>{
  const win=await strip("right","ctrlKey");
  win.element.getBoundingClientRect=()=>({left:0,top:0,width:100,height:100});
  await win.trigger("pointerenter",{clientX:50,clientY:50});
  expect(invoke).not.toHaveBeenCalled();
  await win.trigger("pointerenter",{clientX:50,clientY:50,ctrlKey:true});
  await flushPromises();
  await win.trigger("keydown",{code:"ScrollLock"});
  await win.trigger("keydown",{code:"ScrollLock",repeat:true});
  await win.trigger("keyup",{code:"ScrollLock"});
  await win.trigger("pointermove",{clientX:0,clientY:42});
  expect(invoke).toHaveBeenCalledTimes(1);
  await win.trigger("keydown",{code:"F14"});
  await win.trigger("keydown",{code:"Escape",ctrlKey:true,altKey:true,metaKey:true});
  await flushPromises();
  expect(inputs().some(e=>e.type==="key")).toBe(false);
  expect(emitTo).toHaveBeenCalledWith("main","edge-input","stop");
});

it("主窗口只在穿屏时发送，子窗口关闭后释放，配置不含设备凭据",async()=>{
  const view=mount(InputEdge,{props:{peer}});
  await flushPromises();
  await view.get("button").trigger("click");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("edge_open",{side:"right"});
  handlers["edge-input"]("ready");
  await flushPromises();
  expect(emitTo).toHaveBeenCalledWith("input-edge","edge-config",expect.objectContaining({side:"right"}));
  expect(JSON.stringify(emitTo.mock.calls)).not.toContain(peer.link);
  const key={type:"key",code:"KeyB",down:true,swap:false};
  handlers["edge-input"](key);
  expect(invoke).not.toHaveBeenCalledWith("input_send",expect.anything());
  handlers["edge-input"]("enter");
  handlers["edge-input"](key);
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("input_send",{link:peer.link,events:[key]});
  handlers["edge-input"]("closed");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("input_send",{link:peer.link,events:[{type:"reset"}]});
  expect(view.emitted("stop")).toHaveLength(1);
});

it("Mac 系统手势只在穿屏期间发往当前连接，回屏后不再转发", async () => {
  const view = mount(InputEdge, { props: { peer, mac: true } });
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("mouse_gesture_access", { request: false });
  await view.get(".primary").trigger("click");
  await flushPromises();
  const send = handlers["edge-input"];
  const swipe = { type: "action", name: "spaceRight" };
  send(swipe);
  send("enter");
  send(swipe);
  await flushPromises();
  send({ type: "reset" });
  send(swipe);
  await flushPromises();
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "input_send")).toEqual([
    ["input_send", { link: peer.link, events: [swipe] }],
    ["input_send", { link: peer.link, events: [{ type: "reset" }] }],
  ]);
});
