// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { invoke } from "@tauri-apps/api/core";
import LanChat from "../src/LanChat.vue";
import LanSharing from "../src/LanSharing.vue";
import MouseShare from "../src/MouseShare.vue";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {} }));
const peers = [{ name: "Mac", link: "a" }, { name: "PC", link: "b" }];
const calls = cmd => invoke.mock.calls.filter(([name]) => cmd === name).map(([, args]) => args);
let view;
afterEach(() => {
  view?.unmount();
  invoke.mockReset();
  vi.useRealTimers();
});
async function click(label) {
  await view.findAll("button").find(b => b.text() === label).trigger("click");
  await flushPromises();
}

it("sends on Enter, but not during IME, auto-repeat, Shift+Enter or beyond the UTF-8 limit", async () => {
  invoke.mockResolvedValue([]);
  view = mount(LanChat, { props: peers[0] });
  const field = view.get("textarea");
  await field.setValue("中文");
  for (const extra of [{isComposing:true}, {shiftKey:true}, {keyCode:229}, {repeat:true}])
    await field.trigger("keydown", {key:"Enter", ...extra});
  expect(calls("lan_send_message")).toEqual([]);
  await field.setValue("中".repeat(1366));
  await field.trigger("keydown", {key:"Enter"});
  expect(view.get("[role=alert]").text()).toContain("4098");
  expect(calls("lan_send_message")).toEqual([]);
  await field.setValue("中文");
  await field.trigger("keydown", {key:"Enter"});
  await flushPromises();
  expect(calls("lan_send_message")).toEqual([{link:"a", text:"中文"}]);
  expect(field.element.value).toBe("");
});

it("keeps drafts and incoming badges separate and updates the keyboard destination in both directions", async () => {
  vi.useFakeTimers({toFake:["setInterval","clearInterval"]});
  const messages = [];
  invoke.mockImplementation(async (cmd, args) => ({
    screen_platform:"macos", lan_sharing_status:{ enabled:true, connections:peers, devices:[], clipboard:null },
    lan_messages:args?.link === "b" ? structuredClone(messages) : []
  })[cmd]);
  view = mount(LanSharing, {attachTo:document.body});
  await flushPromises();
  const draft = () => view.get('[data-lan-section="聊天记录"] textarea');
  await draft().setValue("只发给 Mac");
  await view.get("#share-text").setValue("Mac 剪贴板");
  messages.push({mine:false,text:"你好",timestamp:Date.now()});
  await vi.advanceTimersByTimeAsync(1200);
  await flushPromises();
  expect(view.get(".badge").text()).toBe("新消息");
  await view.findAll(".contact")[1].trigger("click");
  await flushPromises();
  expect(view.find(".badge").exists()).toBe(false);
  expect(view.get(".current").text()).toBe("PC");
  expect(view.get("#share-text").element.value).toBe("");
  expect(draft().element.value).toBe("");
  await view.findAll(".device")[0].trigger("click");
  expect(draft().element.value).toBe("只发给 Mac");
  expect(view.findAll('[data-lan-section="文件与文字"]')).toHaveLength(1);
  expect(calls("mouse_allow")).toEqual([]);
});

function file(name, length) {
  return { name, size:length, slice:(start, end) => ({
    arrayBuffer:async () => new ArrayBuffer(Math.min(length,end) - start)
  }) };
}

it("stages pasted and dropped files, uses bounded IPC and retries only the unsent file", async () => {
  let second = false;
  invoke.mockImplementation(async (cmd,args) => {
    if (cmd === "lan_messages") return [];
    if (cmd === "peer_file_start") return args.name;
    if (cmd === "peer_file_finish" && args.id === "2" && !args.cancel && !second) {
      second = true;
      throw "设备忙";
    }
  });
  view = mount(LanChat,{props:peers[0]});
  await view.get("textarea").trigger("paste",{clipboardData:{files:[file("1",262145)]}});
  await view.get(".conversation").trigger("drop",{dataTransfer:{files:[file("2",0)]}});
  expect(calls("peer_file_start")).toEqual([]);
  await click("发送文件");
  expect(calls("peer_file_start")).toEqual([{link:"a",name:"1",size:262145},{link:"a",name:"2",size:0}]);
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "peer_file_chunk").map(([, data, options]) =>
    [data.byteLength, options.headers["x-file-offset"]])).toEqual([[262144,"0"], [1,"262144"]]);
  expect(view.get("[role=alert]").text()).toBe("设备忙");
  await click("重试发送");
  expect(calls("peer_file_start").map(a=>a.name)).toEqual(["1","2","2"]);
  expect(calls("lan_sharing_files")).toEqual([]);
  expect(calls("browser_file_start")).toEqual([]);
  expect(view.text()).toContain("已送达");
});

it("cancels a pending upload on disconnect before submitting another chunk", async () => {
  let release;
  invoke.mockImplementation(async cmd => {
    if (cmd === "lan_messages") return [];
    if (cmd === "peer_file_start") return "job";
    if (cmd === "peer_file_chunk") return new Promise(resolve => { release = resolve; });
  });
  view = mount(LanChat,{props:peers[0]});
  await view.get(".conversation").trigger("drop",{dataTransfer:{files:[file("1",500000)]}});
  await click("发送文件");
  view.unmount();
  view = null;
  release();
  await flushPromises();
  expect(calls("peer_file_chunk")).toHaveLength(1);
  expect(calls("peer_file_finish")).toEqual([{id:"job",cancel:true}]);
});

it("sends keyboard-only chords and IME in order, stopping when focus leaves the input", async () => {
  invoke.mockImplementation(async cmd => cmd === "screen_platform" ? "macos" : "nonce");
  view = mount(MouseShare,{attachTo:document.body,props:{peers, activeLink:"b"}});
  await flushPromises();
  await click("仅共享键盘");
  const field = view.get(".typing textarea");
  expect(document.activeElement).toBe(field.element);
  expect(calls("mouse_send")[0]).toEqual({link:"b", keyboard:true, typing:true, challenge:"", packet:null});
  await field.trigger("keydown",{key:"v",metaKey:true});
  field.element.dispatchEvent(new CompositionEvent("compositionend",{data:"中文"}));
  await flushPromises();
  expect(calls("mouse_send").slice(1).map(a=>a.packet.stroke)).toMatchObject([{key:"v",primary:true},{key:"中"},{key:"文"}]);
  expect(calls("mouse_position")).toEqual([]);
  field.element.blur();
  await flushPromises();
  expect(view.find(".typing").exists()).toBe(false);
  window.dispatchEvent(new KeyboardEvent("keydown", {key:"x"}));
  expect(calls("mouse_send")).toHaveLength(4);
});

it("revokes keyboard-only consent on device change and never falls back on handshake rejection", async () => {
  invoke.mockImplementation(async cmd => {
    if (cmd === "screen_platform") return "macos";
    if (cmd === "mouse_send") throw "未允许键盘";
    return true;
  });
  view = mount(MouseShare, {attachTo:document.body,props:{peers,activeLink:"a"}});
  await flushPromises();
  await click("仅允许键盘输入");
  expect(calls("mouse_allow")).toEqual([{link:"a",keyboard:true,typing:true}]);
  await view.setProps({activeLink:"b"});
  expect(calls("mouse_lease").at(-1)).toEqual({stop:true});
  await click("仅共享键盘");
  expect(view.get("[role=alert]").text()).toBe("未允许键盘");
  expect(calls("mouse_send")).toHaveLength(1);
  expect(calls("mouse_position")).toEqual([]);
});

it("saves incoming attachments by local record ID and never treats a text message as a file", async () => {
  invoke.mockImplementation(async cmd => cmd === "lan_messages" ? [
    {mine:false, text:"会议纪要.txt", file_bytes:0, file_id:"local-record"},
    {mine:true, text:"已发", file_bytes:1337},
    {mine:false, text:"会议纪要.txt"}
  ] : "Download/会议纪要.txt");
  view = mount(LanChat, {props:peers[0]});
  await flushPromises();
  expect(view.findAll(".attachment")).toHaveLength(2);
  expect(view.findAll('[aria-label^="下载 "]')).toHaveLength(1);
  await view.get('[aria-label="下载 会议纪要.txt"]').trigger("click");
  await flushPromises();
  expect(calls("lan_download")).toEqual([{id:"local-record"}]);
  expect(view.text()).toContain("已保存到 Download/会议纪要.txt");
});
