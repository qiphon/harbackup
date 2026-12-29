// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { invoke } from "@tauri-apps/api/core";
import LanSharing from "../src/LanSharing.vue";
import Library from "../src/LanLibrary.vue";
import { publishFile } from "../src/lanLibrary";

vi.mock("@tauri-apps/api/core", () => ({invoke:vi.fn(),Channel:class {}}));
const peers = [{name:"平板", link:"first"}, {name:"手机", link:"second"}];
const blank = () => ({revision:0, photos:null, files:null});
const photo = {id:"photo", name:"夜景.jpg", bytes:3};
const text = {id:"text", name:"旅行.txt", bytes:4};
const calls = cmd => invoke.mock.calls.filter(([key]) => key === cmd).map(([,args]) => args);
let view, local, remote, revoke;

beforeEach(() => {
  vi.useFakeTimers({toFake:["setInterval","clearInterval"]});
  local = {first:blank(), second:blank()};
  remote = {first:{revision:2,photos:[photo],files:[text]},second:blank()};
  revoke = vi.fn();
  vi.stubGlobal("URL",class extends URL { static createObjectURL = () => "blob:photo"; static revokeObjectURL = revoke; });
  invoke.mockReset().mockImplementation(async (cmd, args) => {
    if (cmd === "lan_sharing_status") return {enabled:true,connections:peers,devices:[],clipboard:null};
    if (cmd === "lan_messages") return [];
    if (cmd === "lan_library") {
      const state = local[args.link];
      if (args.action === "set") state[args.kind] = args.enabled ? [] : null;
      if (args.action === "remove") state.files = state.files.filter(f => f.id !== args.id);
      return structuredClone(state);
    }
    if (cmd === "lan_library_remote") {
      const state = remote[args.link];
      return state.revision === args.revision ? null : structuredClone(state);
    }
    if (cmd === "lan_library_preview") return args.id === photo.id ? new ArrayBuffer(3) : new TextEncoder().encode("test").buffer;
    if (cmd === "library_file_start") return "pending";
    if (cmd === "library_file_finish" && !args.cancel) local.first.files.push(text);
    if (cmd === "lan_library_save") return "下载/旅行.txt";
  });
});
afterEach(() => {
  view?.unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const toggle = async name => {
  const field = view.get('input[role=switch][aria-label="'+name+'"]');
  await field.setValue(!field.element.checked);
  await flushPromises();
};
const click = async label => {
  const button = view.findAll("button").find(el => el.text() === label || el.attributes("aria-label") === label);
  expect(button, label).toBeDefined();
  await button.trigger("click");
  await flushPromises();
};
async function render() {
  view = mount(Library, { props:{...peers[0], visible:true} });
  await flushPromises();
}

it("keeps the two switches independent, publishes only explicit selections and supports removal", async () => {
  await render();
  expect(view.findAll("input:checked")).toHaveLength(0);
  expect(calls("library_file_start")).toHaveLength(0);
  await toggle("同步文件");
  expect(calls("lan_library").at(-1)).toEqual({action:"set",link:"first",kind:"files",enabled:true});
  const input = view.get("input[type=file]");
  Object.defineProperty(input.element, "files", {value:[{name:text.name,size:4,slice:() => ({arrayBuffer:async()=>new ArrayBuffer(4)})}]});
  await input.trigger("change");
  await flushPromises();
  expect(calls("library_file_start")).toEqual([{link:"first",kind:"files",name:text.name,size:4}]);
  expect(calls("library_file_finish")).toEqual([{id:"pending",cancel:false}]);
  expect(calls("peer_file_start")).toEqual([]);
  expect(calls("browser_file_start")).toEqual([]);
  await toggle("同步相册");
  expect(view.get("input[accept='image/*']").element.multiple).toBe(true);
  await click("移除 旅行.txt");
  expect(calls("lan_library").at(-1)).toEqual({link:"first",action:"remove",id:"text"});
  await toggle("同步文件");
  expect(view.get("input[aria-label='同步相册']").element.checked).toBe(true);
  expect(view.findAll("input[type=file]")).toHaveLength(1);
});

it("browses in the app, releases previews on revocation and only saves after a click",async()=>{
  await render();
  expect(calls("lan_library_preview")).toEqual([]);
  await click("相册 · 1");
  expect(calls("lan_library_preview")).toEqual([{link:"first",id:"photo"}]);
  await click("预览 夜景.jpg");
  expect(view.get("dialog img").attributes("src")).toBe("blob:photo");
  await vi.advanceTimersByTimeAsync(3100);
  expect(calls("lan_library_remote").at(-1)).toEqual({link:"first",revision:2});
  expect(calls("lan_library_preview")).toHaveLength(1);
  remote.first = {...remote.first,revision:3,photos:null};
  await vi.advanceTimersByTimeAsync(3100);
  await flushPromises();
  expect(view.find("dialog").exists()).toBe(false);
  expect(revoke).toHaveBeenCalledWith("blob:photo");
  await click("文件 · 1");
  await click("查看文本 旅行.txt");
  expect(view.get("pre").text()).toBe("test");
  expect(calls("lan_library_save")).toEqual([]);
  await click("保存 旅行.txt");
  expect(calls("lan_library_save")).toEqual([{link:"first",id:"text"}]);
  expect(view.text()).toContain("下载/旅行.txt");
  await view.setProps({visible:false});
  const count = calls("lan_library_remote").length;
  await vi.advanceTimersByTimeAsync(6100);
  expect(calls("lan_library_remote")).toHaveLength(count);
});

it("isolates grants and displayed rows while switching between two connected peers",async()=>{
  view = mount(LanSharing);
  await flushPromises();
  await toggle("同步相册");
  await click("文件 · 1");
  expect(view.text()).toContain("旅行.txt");
  await view.findAll(".contact")[1].trigger("click");
  await flushPromises();
  expect(view.text()).not.toContain("旅行.txt");
  expect(view.get("input[aria-label='同步相册']").element.checked).toBe(false);
  expect(calls("lan_library_remote").at(-1)).toEqual({link:"second",revision:null});
  await view.findAll(".contact")[0].trigger("click");
  await flushPromises();
  expect(view.get("input[aria-label='同步相册']").element.checked).toBe(true);
});

it("cancels a staged file if the user changes devices while reading a chunk", async()=>{
  let active = true;
  const file = {name:"doc", size:4, slice:() => ({arrayBuffer:async() => {active=false; return new ArrayBuffer(4);}})};
  await publishFile("first", "files", file, () => active);
  expect(calls("library_file_chunk")).toEqual([]);
  expect(calls("library_file_finish")).toEqual([{id:"pending", cancel:true}]);
});
