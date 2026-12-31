// @vitest-environment jsdom
import { it, expect, vi, afterEach, beforeEach } from "vitest";
import { mount, flushPromises, enableAutoUnmount } from "@vue/test-utils";
import Drive from "../src/Drive.vue";
import Files from "../src/FileBackup.vue";
import { invoke } from "../src/diagnostics";
import { decodeText, isDriveText, formatJson } from "../src/driveText";

vi.mock("@tauri-apps/api/core", () => ({Channel:class {}}));
vi.mock("../src/diagnostics", () => ({
  invoke: vi.fn(), record: vi.fn(), convertFileSrc: ticket => "drive://localhost/" + ticket
}));
enableAutoUnmount(afterEach);
beforeEach(() => {
  localStorage.clear();
  invoke.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});
const id = "9007199254740993";
const dialog = '[role="dialog"]';
const requests = cmd => invoke.mock.calls.filter(([op]) => cmd === op).map(([,args]) => args);
const raw = (ticket = "original") => ({ticket, url:"http://127.0.0.1:12345/" + ticket, hls:false});
async function render(name, handler, size = 16 * 1024 * 1024) {
  invoke.mockImplementation(async (cmd,args) => {
    if (cmd === "drive_list") return {items:[{name, id, size, folder:false}], more:false};
    return handler(cmd,args);
  });
  const view = mount(Drive);
  await flushPromises();
  return view;
}
async function open(view) {
  await view.get("[data-entry]").trigger("click");
  await flushPromises();
}
it("大图默认复用列表缩略图，不请求原图，选择原图后按需读取并记住选择", async () => {
  const v = await render("风景.JPG", command => command === "drive_thumbnail" ? [255,216,255,217] : raw());
  await vi.waitFor(() => expect(v.find(".entry img").exists()).toBe(true));
  await open(v);
  expect(v.get(".photo-stage img").attributes("src")).toEqual(v.get(".entry img").attributes("src"));
  expect(requests("drive_thumbnail")).toHaveLength(1);
  expect(requests("drive_preview")).toHaveLength(0);
  await v.get(dialog + " select").setValue("original");
  await flushPromises();
  expect(v.get(".photo-stage img").attributes("src")).toBe(raw().url);
  await v.get(dialog + " select").setValue("thumbnail");
  await flushPromises();
  expect(requests("drive_close")).toEqual([{ticket:"original"}]);
  expect(v.get(".photo-stage img").attributes("src")).toMatch(/^data:image/);
  expect(requests("drive_preview")).toHaveLength(1);
  expect(v.get(".listing select").element.value).toBe("thumbnail");
  expect(localStorage.getItem("autobackup.drive.photoQuality")).toBe("thumbnail");
});
it("缩略图缺失或解码失败时只回退到原图一次",async()=>{
  const v = await render("a.png", cmd => cmd === "drive_thumbnail" ? [255,216,255,217] : raw());
  await open(v);
  await vi.waitFor(() => expect(v.find(".photo-stage img").exists()).toBe(true));
  await v.get(".photo-stage img").trigger("error");
  await flushPromises();
  expect(v.get(".photo-stage img").attributes("src")).toBe(raw().url);
  expect(requests("drive_preview")).toHaveLength(1);
});
it("切换 480p、720p、原画保留进度和倍速，切换释放前一张票",async()=>{
  vi.spyOn(HTMLMediaElement.prototype,"play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype,"canPlayType").mockReturnValue("probably");
  const v = await render("电影.mp4", (cmd,args) => {
    if (cmd === "drive_preview") return args.quality ?
      {ticket:args.quality,hls:true,url:"http://127.0.0.1:1234/"+args.quality+"/index.m3u8"} : raw();
  });
  await open(v);
  expect(requests("drive_preview")[0].quality).toBe("480");
  expect(v.get("video").attributes("src")).toContain("/480/index.m3u8");
  await v.get('[aria-label="播放速度"]').setValue("1.5");
  v.get("video").element.currentTime = 37;
  await v.get(dialog+' [aria-label="视频画质"]').setValue("720");
  await flushPromises();
  expect(requests("drive_preview")[1].quality).toBe("720");
  const next = v.get("video");
  Object.defineProperty(next.element,"duration",{value:900});
  await next.trigger("loadedmetadata");
  expect(next.element.currentTime).toBe(37);
  expect(next.element.playbackRate).toBe(1.5);
  expect(next.attributes("src")).toContain("/720/index.m3u8");
  await v.get(dialog+' [aria-label="视频画质"]').setValue("original");
  await flushPromises();
  expect(requests("drive_preview")[2].quality).toBeUndefined();
  expect(v.get("video").attributes("src")).toBe(raw().url);
  expect(requests("drive_close")).toEqual([{ticket:"480"},{ticket:"720"}]);
});
it("首次低清流报错转原画，原画也报错时不循环打开转码流", async()=>{
  vi.spyOn(HTMLMediaElement.prototype,"play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype,"canPlayType").mockReturnValue("probably");
  const v = await render("电影.mp4", (cmd,args) => cmd === "drive_preview" &&
    (args.quality ? {...raw("hls"), hls:true} : raw()));
  await open(v);
  await v.get("video").trigger("error");
  await flushPromises();
  expect(v.get("video").attributes("src")).toBe(raw().url);
  expect(v.text()).toContain("已切换原画");
  await v.get("video").trigger("error");
  await flushPromises();
  expect(requests("drive_preview").map(r=>r.quality)).toEqual(["480",undefined,undefined]);
});
it("识别文本和常见代码扩展名，保留 JSON 大整数、重复键和字符串",()=>{
  for (const name of ["服务.TXT ", "foo.ts", "c.c", "build.rs", "a.json", "a.html", "lib.py", "a.sh", "Dockerfile", ".env", "Makefile", "中文.yaml"]) expect(isDriveText(name)).toBe(true);
  for (const name of ["file.zip","bad.txt.exe","a.jpg","txt"]) expect(isDriveText(name)).toBe(false);
  const source = '{"x":9007199254740993,"x":"a,b:[{}]","y":[]}';
  expect(formatJson(source)).toBe('{\n  "x": 9007199254740993,\n  "x": "a,b:[{}]",\n  "y": []\n}');
  expect(formatJson('{"invalid":}')).toBeUndefined();
  expect(decodeText([255,254,45,78]).text).toBe("中");
  expect(decodeText([0xd6,0xd0,0xce,0xc4]).text).toBe("中文");
  expect(()=>decodeText([0,0,0,0])).toThrow();
});
it("只显示前 1 MiB，截断的中文字符不导致错误解码",()=>{
  const bytes = new Uint8Array(1024 * 1024 + 1).fill(97);
  bytes.set([0xe4,0xb8], bytes.length-2);
  const result = decodeText(bytes.buffer);
  expect(result.encoding).toBe("UTF-8");
  expect(result.text).toHaveLength(bytes.length-2);
  expect(result.truncated).toBe(true);
});
it("JSON 和代码按纯文本显示，切换格式不会发起下载",async()=>{
  const source = '{"tag":"<img src=never>","a":1}';
  const v = await render("设置.JSON", cmd => cmd === "drive_text" && new TextEncoder().encode(source).buffer);
  await open(v);
  expect(requests("drive_text")).toEqual([{directory:"/",id}]);
  expect(v.get("pre").element.textContent).toBe(source);
  expect(v.find("img").exists()).toBe(false);
  await v.findAll("button").find(b=>b.text().includes("格式化 JSON")).trigger("click");
  expect(v.get("pre").element.textContent).toContain('\n  "a": 1');
  await v.findAll("button").find(b=>b.text().includes("查看原文")).trigger("click");
  expect(v.get("pre").element.textContent).toBe(source);
  expect(requests("drive_preview")).toHaveLength(0);
  expect(requests("drive_download")).toHaveLength(0);
});
it("空文件无需下载，预览关闭后迟到的文本不会重开弹窗",async()=>{
  let done;
  const view = await render("test.log", () => new Promise(resolve => {done = resolve}));
  await open(view);
  expect(view.vm.back()).toBe(true);
  done([97]);
  await flushPromises();
  expect(view.find(dialog).exists()).toBe(false);
  const empty = await render("empty.txt", () => undefined, 0);
  await open(empty);
  expect(empty.text()).toContain("空文件");
  expect(requests("drive_text")).toHaveLength(1);
});
it("网盘备份文件中也可以打开代码预览并返回文档分类",async()=>{
  invoke.mockImplementation(async cmd => {
    if (cmd==="list_file_backups") return {files:[{id,name:"start.py",size:8}],has_more:false};
    if (cmd==="drive_text") return [112,114,105,110,116,40,49,41];
  });
  const v = mount(Files,{props:{folder:"a/b"}});
  await flushPromises();
  await v.findAll("button").find(b=>b.text()==="查看网盘备份").trigger("click");
  await flushPromises();
  await v.get('[aria-label="打开文档文件夹"]').trigger("click");
  await v.get('[aria-label="预览 start.py"]').trigger("click");
  await flushPromises();
  expect(requests("drive_text")).toEqual([{directory:"/apps/a/b",id}]);
  expect(v.get("pre").text()).toBe("print(1)");
  expect(v.vm.back()).toBe(true);
  await flushPromises();
  expect(v.get(".crumb").text()).toContain("文档");
});
