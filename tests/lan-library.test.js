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
      if (args.action === "choose") state[args.kind].push({
        name:args.kind === "photos" ? "全部照片和视频" : "目录", folder:true, id:args.kind, bytes:0,
        persistent:args.kind === "photos" && !!state.persistent,
      });
      if (args.action === "set") state[args.kind] = args.enabled ? [] : null;
      if (args.action === "remove") for (const kind of ["photos","files"])
        if (state[kind]) state[kind] = state[kind].filter(f => f.id !== args.id);
      return structuredClone(state);
    }
    if (cmd === "lan_library_remote") {
      const state = remote[args.link];
      return state.revision === args.revision ? null : structuredClone(state);
    }
    if (cmd === "lan_library_page") return {items:args.id === "album" ? [photo,{id:"film", name:"V.mp4", bytes:99999999,video:true}] :
      args.id === "root" ? [{id:"sub",name:"子目录",folder:true,bytes:0}] : [text], next:null};
    if (cmd === "lan_library_video") return "http://127.0.0.1:1234/item";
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
  view = mount(Library, { attachTo:document.body, props:{...peers[0], visible:true} });
  await flushPromises();
}

it("keeps the two switches independent, publishes only explicit selections and supports removal", async () => {
  await render();
  expect(view.findAll("input:checked")).toHaveLength(0);
  expect(calls("library_file_start")).toHaveLength(0);
  await toggle("文件夹共享");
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
  expect(view.get("input[accept='image/*,video/*']").element.multiple).toBe(true);
  await click("移除 旅行.txt");
  expect(calls("lan_library").at(-1)).toEqual({link:"first",action:"remove",id:"text"});
  await toggle("文件夹共享");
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
  await click("文件夹 · 1");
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
  await click("文件夹 · 1");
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

it("auto-opens the phone album, plays without copying the video and browses nested directories",async()=>{
  remote.first = {revision:7,photos:[{folder:true,name:"全部照片和视频",id:"album",bytes:0}],
    files:[{folder:true,name:"资料",id:"root",bytes:0}]};
  await render();
  expect(calls("lan_library_page")).toEqual([{link:"first",id:"album",offset:0}]);
  expect(view.text()).toContain("夜景.jpg");
  await click("播放 V.mp4");
  expect(view.get("video").attributes("src")).toBe("http://127.0.0.1:1234/item");
  expect(calls("lan_library_preview")).toEqual([{link:"first",id:"photo"}]);
  await click("文件夹 · 1");
  expect(calls("lan_library_video").at(-1).close).toBe("http://127.0.0.1:1234/item");
  await click("资料");
  await click("子目录");
  await click("查看文本 旅行.txt");
  expect(view.get("pre").text()).toBe("test");
  await click("返回上级目录");
  expect(view.find("pre").exists()).toBe(false);
  expect(calls("lan_library_page").at(-1).id).toBe("root");
  remote.first = blank();
  await vi.advanceTimersByTimeAsync(3100);
  await flushPromises();
  expect(view.find(".remote .folder").exists()).toBe(false);
});

it("requests a bounded JPEG instead of transferring a large HEIC original", async () => {
  remote.first = {revision:9,files:null,photos:[{folder:true,id:"phone",name:"相册",bytes:0}]};
  const previous = invoke.getMockImplementation();
  invoke.mockImplementation(async (cmd,args) => {
    if (cmd === "lan_library_page") return args.offset === 0 ?
      {items:[{id:"heic",name:"image.heic",bytes:32*1024*1024,thumbnail:true}],next:60} :
      {items:[photo],next:null};
    return previous(cmd,args);
  });
  await render();
  expect(calls("lan_library_preview")).toEqual([{link:"first",id:"heic",thumbnail:true}]);
  expect(view.get(".thumbnail img").attributes("src")).toBe("blob:photo");
  await click("显示更多");
  expect(calls("lan_library_page").at(-1)).toEqual({link:"first",id:"phone",offset:60});
  expect(view.findAll(".thumbnail")).toHaveLength(2);
  expect(calls("lan_library_save")).toHaveLength(0);
});

it("publishes nothing on picker cancellation or denied album access and retains single-file selection", async () => {
  local.first.mobile = true;
  const previous = invoke.getMockImplementation();
  invoke.mockImplementation(async (cmd,args) => {
    if (cmd === "lan_library" && args.action === "choose") {
      if (args.kind === "photos") throw "请允许访问相册";
      return structuredClone(local.first);
    }
    return previous(cmd,args);
  });
  await render();
  await toggle("文件夹共享");
  await click("添加文件夹");
  await toggle("同步相册");
  await click("共享整个相册");
  await click("确认共享");
  expect(local.first.files).toEqual([]);
  expect(local.first.photos).toEqual([]);
  expect(view.findAll("input[type=file]")).toHaveLength(2);
  expect(view.get("[role=alert]").text()).toContain("访问相册");
});

it("requires separate consent for live sharing with this peer and marks nonpersistent folders", async () => {
  local.first.mobile = true;
  local.first.persistent = true;
  await render();
  await toggle("同步相册");
  await click("共享整个相册");
  expect(view.get("dialog[open]").text()).toContain("平板");
  expect(view.get("dialog[open]").text()).toContain("未来新增");
  expect(window.dispatchEvent(new Event("autobackup-back",{cancelable:true}))).toBe(false);
  expect(view.find("dialog[open]").exists()).toBe(false);
  expect(calls("lan_library").filter(args => args.action === "choose")).toHaveLength(0);
  await click("共享整个相册");
  await click("确认共享");
  expect(calls("lan_library").at(-1)).toEqual({action:"choose",link:"first",kind:"photos"});
  expect(view.get("details").text()).toContain("自动恢复");
  await toggle("文件夹共享");
  await click("添加文件夹");
  expect(calls("lan_library").at(-1)).toEqual({action:"choose",link:"first",kind:"files"});
  expect(view.findAll("details")[1].text()).toContain("仅本次");
  await click("移除 全部照片和视频");
  expect(local.first.photos).toEqual([]);
  expect(local.first.files).toHaveLength(1);
  await toggle("文件夹共享");
  expect(local.first.files).toBeNull();
});

it("handles system back in video, directory and text previews before leaving shared content", async () => {
  remote.first = {revision:7,photos:[{folder:true,name:"相册",id:"album",bytes:0}],
    files:[{folder:true,name:"资料",id:"root",bytes:0}]};
  await render();
  const back = async () => {
    expect(window.dispatchEvent(new Event("autobackup-back",{cancelable:true}))).toBe(false);
    await flushPromises();
  };
  await click("播放 V.mp4");
  await back();
  expect(view.find("video").exists()).toBe(false);
  expect(view.text()).toContain("夜景.jpg");
  await click("文件夹 · 1");
  await click("资料");
  await click("子目录");
  await click("查看文本 旅行.txt");
  await back();
  expect(view.find("pre").exists()).toBe(false);
  expect(view.text()).toContain("旅行.txt");
  await back();
  expect(calls("lan_library_page").at(-1).id).toBe("root");
  await back();
  expect(view.find(".location").exists()).toBe(false);
});
