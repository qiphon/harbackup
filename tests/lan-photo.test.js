// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { invoke } from "@tauri-apps/api/core";
import LanChat from "../src/LanChat.vue";
import LanTransfer from "../src/LanTransfer.vue";
import LanSharing from "../src/LanSharing.vue";

vi.mock("@tauri-apps/api/core", () => ({ invoke:vi.fn(), Channel:class {} }));
enableAutoUnmount(afterEach);
const peer = { name:"客厅", link:"peer" };
const attachment = { mine:false, text:"旅行.JPG", file_bytes:4, file_id:"local-id" };
const calls = cmd => invoke.mock.calls.filter(([c]) => c === cmd).map(([,args]) => args);
let create, revoke;
beforeEach(() => {
  vi.useFakeTimers({toFake:["setInterval", "clearInterval"]});
  create = vi.fn(() => "blob:test-" + create.mock.calls.length);
  revoke = vi.fn();
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = create;
    static revokeObjectURL = revoke;
  });
  invoke.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("previews received photos by ID, reuses them across polls and zooms without saving", async () => {
  invoke.mockImplementation(async cmd => {
    if (cmd === "lan_messages") return [{...attachment}, {...attachment, text:"notes.pdf", file_id:"pdf"},
      {...attachment, text:"big.jpg", file_bytes:21*1024*1024}, {mine:false,text:"a.png"}];
    if (cmd === "lan_image_preview") return new ArrayBuffer(4);
  });
  const view = mount(LanChat, { props:peer, attachTo:document.body });
  await flushPromises();
  expect(calls("lan_image_preview")).toEqual([{ id:"local-id" }]);
  expect(view.findAll("[role=log] img")).toHaveLength(1);
  const button = view.get('button[aria-label="预览 旅行.JPG"]');
  await button.trigger("click");
  const large = view.get("dialog img");
  expect(large.attributes("src")).toBe(button.get("img").attributes("src"));
  await large.trigger("load");
  await view.get('button[aria-label="放大"]').trigger("click");
  expect(view.get("dialog").text()).toContain("150%");
  await vi.advanceTimersByTimeAsync(2400);
  expect(calls("lan_image_preview")).toHaveLength(1);
  expect(calls("lan_download")).toEqual([]);
  const back = new Event("autobackup-back", {cancelable:true});
  window.dispatchEvent(back);
  await flushPromises();
  expect(back.defaultPrevented).toBe(true);
  expect(view.find("dialog").exists()).toBe(false);
  await view.get('[aria-label="下载 旅行.JPG"]').trigger("click");
  expect(calls("lan_download")).toEqual([{id:"local-id"}]);
  view.unmount();
  expect(revoke).toHaveBeenCalledWith("blob:test-1");
});

it("uses the original File before and after delivery, never another file with the same name", async () => {
  const photo = new File(["test"], "旅行.JPG", {type:"image/jpeg"});
  let sent = false;
  invoke.mockImplementation(async cmd => {
    if (cmd === "lan_messages") return !sent ? [] : ["older","job"].map(sent_id =>
      ({mine:true, text:photo.name, file_bytes:photo.size, sent_id}));
    if (cmd === "peer_file_start") return "job";
    if (cmd === "peer_file_finish") sent = true;
  });
  const view = mount(LanChat, {props:peer});
  await view.get("textarea").trigger("paste", {clipboardData:{files:[photo]}});
  await flushPromises();
  expect(view.findAll("li img")).toHaveLength(1);
  expect(calls("peer_file_start")).toHaveLength(0);
  await view.findAll("button").find(b=>b.text()==="发送文件").trigger("click");
  await flushPromises();
  await vi.advanceTimersByTimeAsync(1200);
  await flushPromises();
  expect(view.findAll(".bubble").map(b=>b.find("img").exists())).toEqual([false,true]);
  expect(calls("lan_image_preview")).toHaveLength(0);
  expect(calls("lan_download")).toHaveLength(0);
});

it("shows previews in the transfer archive and keeps download available if decoding fails", async () => {
  invoke.mockImplementation(async cmd => {
    if (cmd === "lan_history") return [{id:"history",name:"截图.png",bytes:4,received_at:1}];
    if (cmd === "lan_image_preview") return new ArrayBuffer(4);
    return null;
  });
  const view = mount(LanTransfer,{global:{stubs:{ LanSharing:true }}});
  await flushPromises();
  await view.get('[data-panel="lan-history"] img').trigger("error");
  expect(view.find("img").exists()).toBe(false);
  expect(revoke).toHaveBeenCalledOnce();
  await view.get('[aria-label="下载 截图.png"]').trigger("click");
  expect(calls("lan_download")).toEqual([{id:"history"}]);
});

it("ignores a stale image response after the message rolls out of the session", async () => {
  let resolve;
  let rows = [attachment];
  invoke.mockImplementation(async cmd => cmd === "lan_messages" ? rows : new Promise(done => {resolve=done;}));
  const view = mount(LanChat,{props:peer});
  await flushPromises();
  expect(calls("lan_image_preview")).toHaveLength(1);
  rows = [{mine:false,text:"a.txt",file_id:"text",file_bytes:12}];
  await vi.advanceTimersByTimeAsync(1200);
  resolve(new ArrayBuffer(4));
  await flushPromises();
  expect(create).not.toHaveBeenCalled();
  expect(view.find("img").exists()).toBe(false);
});

it("uses the received record ID for browser uploads and a local object URL for files offered to the browser", async () => {
  const state = {enabled:true, name:"Mac", address:"192.168.1.2:8000", connections:[], devices:[], clipboard:null,
    browser_code:"room",browser_entries:[{sender:"192.168.1.3",text:"photo.png",file:{name:"photo.png",bytes:4,id:"upload"}}]};
  invoke.mockImplementation(async cmd => {
    if (cmd==="lan_sharing_status") return structuredClone(state);
    if (cmd==="lan_image_preview") return new ArrayBuffer(4);
    if (cmd==="browser_file_start") return "app";
    if (cmd==="browser_file_finish") state.browser_entries.push({sender:"AutoBackup",text:"pic.png",file:{id:"app",name:"pic.png",bytes:4}});
  });
  const view = mount(LanSharing);
  await flushPromises();
  expect(view.findAll(".room-feed img")).toHaveLength(1);
  const input = view.get('[aria-label="发送文件到网页"] input');
  Object.defineProperty(input.element,"files",{value:[new File(["test"],"pic.png",{type:"image/png"})]});
  await input.trigger("change");
  await flushPromises();
  expect(view.findAll('[aria-label="发送文件到网页"] img')).toHaveLength(1);
  await view.get('[aria-label="发送文件到网页"] .primary').trigger("click");
  await flushPromises();
  await flushPromises();
  expect(view.findAll(".room-feed img")).toHaveLength(2);
  expect(calls("lan_image_preview")).toEqual([{id:"upload"}]);
});

it("shares the same pending image between views and bounds parallel reads while scrolling", async () => {
  const rows = [attachment, {...attachment,file_id:"two"}, {...attachment,file_id:"three"}];
  const pending = [];
  invoke.mockImplementation(async cmd => {
    if (cmd === "lan_messages") return rows;
    if (cmd === "lan_image_preview") return new Promise(done=>pending.push(done));
  });
  const first = mount(LanChat,{props:peer});
  const second = mount(LanChat,{props:peer});
  await flushPromises();
  expect(calls("lan_image_preview")).toEqual([{id:"local-id"},{id:"two"}]);
  first.unmount();
  pending.shift()(new ArrayBuffer(4));
  await flushPromises();
  expect(calls("lan_image_preview")).toEqual([{id:"local-id"},{id:"two"},{id:"three"}]);
  for (const done of pending) done(new ArrayBuffer(4));
  await flushPromises();
  expect(second.findAll(".bubble img")).toHaveLength(3);
  expect(create).toHaveBeenCalledTimes(3);
});
