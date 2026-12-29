// @vitest-environment jsdom
import { it, expect, vi, afterEach } from "vitest";
import { mount, flushPromises, enableAutoUnmount } from "@vue/test-utils";
import Files from "../src/FileBackup.vue";
import Drive from "../src/Drive.vue";
import { invoke } from "../src/diagnostics";

vi.mock("../src/diagnostics", () => ({
  invoke: vi.fn(), record: vi.fn(), convertFileSrc: ticket => "drive://localhost/" + ticket
}));
enableAutoUnmount(afterEach);
it("列表与预览共用缩略图，跳过文件夹和视频，缺图时仍可切换原图",async()=>{
  invoke.mockReset().mockImplementation(async (key,args) => {
    if (key === "drive_list") return {items:["a.JPG","video.mp4","folder.png","b.webp"].map((name,i) =>
      ({name,id:String(i+1),folder:i===2,size:100})), more:false};
    if (key === "drive_thumbnail") {
      if (args.id === "4") throw new Error("无缩略图");
      return new Uint8Array([255,216,255,217]).buffer;
    }
    if (key === "drive_preview") return {ticket:args.id,url:"http://127.0.0.1:9999/"+args.id};
  });
  const v = mount(Drive);
  await vi.waitFor(() => expect(v.findAll(".entry .thumbnail img")).toHaveLength(1));
  expect(v.findAll(".entry .thumbnail")).toHaveLength(2);
  expect(invoke).not.toHaveBeenCalledWith("drive_preview",expect.anything());
  await v.get(".gallery").trigger("click");
  await flushPromises();
  expect(v.get(".photo-strip img").attributes("src")).toMatch(/^data:image\/jpeg;base64,/);
  expect(invoke.mock.calls.filter(([cmd])=>cmd==="drive_thumbnail")).toHaveLength(2);
  await v.get('.photo-strip [aria-label="b.webp"]').trigger("click");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("drive_preview",{directory:"/",id:"4"});
  expect(v.get('.photo-strip [aria-current]').attributes("aria-label")).toBe("b.webp");
  await v.get(".entry .thumbnail img").trigger("error");
  expect(v.find(".entry .thumbnail img").exists()).toBe(false);
});
async function render() {
  invoke.mockReset().mockImplementation(async (key,args) => {
    if (key === "drive_list") return {items:["a.JPG","video.mp4","folder.png","b.webp "].map((name,i) =>
      ({name,id:String(i),folder:i===2,size:100})), more:false};
    if (key === "drive_preview") return {ticket:args.id,url:"http://127.0.0.1:9999/"+args.id};
  });
  const v=mount(Drive);
  await flushPromises();
  await v.get(".gallery").trigger("click");
  await flushPromises();
  return v;
}
it("只显示当前图片，缩放、方向键切换与返回均释放正确的预览",async()=>{
  const v=await render();
  expect(v.get(".photo-nav").text()).toContain("1 / 2");
  expect(v.get("img").attributes("alt")).toBe("a.JPG");
  await v.get("img").trigger("load");
  await v.get('[aria-label="放大"]').trigger("click");
  expect(v.get(".zoom").text()).toContain("150%");
  await v.get('[role="dialog"]').trigger("keydown",{key:"ArrowRight"});
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("drive_close",{ticket:"0"});
  expect(v.get("img").attributes("alt")).toBe("b.webp ");
  await v.get("img").trigger("load");
  expect(v.get(".zoom").text()).toContain("100%");
  expect(v.get(".photo-nav button:last-child").element.disabled).toBe(true);
  expect(v.vm.back()).toBe(true);
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("drive_close",{ticket:"3"});
  expect(v.find("img").exists()).toBe(false);
});
it("缩放后拖动不切图，还原后可滑动切换",async()=>{
  const v=await render();
  const stage=v.get(".photo-stage");
  stage.element.setPointerCapture = vi.fn();
  async function swipe(){
    await stage.trigger("pointerdown",{pointerId:1,button:0,clientX:180,clientY:40});
    await stage.trigger("pointerup",{pointerId:1,button:0,clientX:20,clientY:38});
    await flushPromises();
  }
  await stage.trigger("dblclick");
  await swipe();
  expect(v.get("img").attributes("alt")).toBe("a.JPG");
  await stage.trigger("dblclick");
  await swipe();
  expect(v.get("img").attributes("alt")).toBe("b.webp ");
});
it("图片加载异常切换备用地址，失败后仍可浏览下一张",async()=>{
  const v=await render();
  await v.get("img").trigger("error");
  expect(v.get("img").attributes("src")).toBe("drive://localhost/0");
  await v.get("img").trigger("error");
  expect(v.text()).toContain("重试预览");
  await v.get(".photo-nav button:last-child").trigger("click");
  await flushPromises();
  expect(v.get("img").attributes("alt")).toBe("b.webp ");
});

it("备份列表预览使用实际应用目录，返回后保留图片分类",async()=>{
  invoke.mockReset().mockImplementation(async key => {
    if(key === "list_file_backups") return {files:[{id:"77",name:"假期.jpg",size:1200}],has_more:false};
    if(key === "drive_preview") return "seed";
  });
  const v=mount(Files,{props:{folder:"My Photos"}});
  await flushPromises();
  await v.findAll("button").find(b=>b.text()==="查看网盘备份").trigger("click");
  await flushPromises();
  await v.get('[aria-label="打开图片文件夹"]').trigger("click");
  await v.get('[aria-label="预览 假期.jpg"]').trigger("click");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("drive_preview",{directory:"/apps/My Photos",id:"77"});
  expect(v.get("img").attributes("alt")).toBe("假期.jpg");
  expect(v.vm.back()).toBe(true);
  await flushPromises();
  expect(v.find("img").exists()).toBe(false);
  expect(v.get(".crumb").text()).toContain("图片");
});

it("原图不可用时显示网盘缩略图，移动端字节数组也能预览", async () => {
  invoke.mockReset().mockImplementation(async command => {
    if (command === "drive_list") return { items: [{ id: "9", name: "手机照片.HEIC", size: 1234 }], more: false };
    if (command === "drive_thumbnail") return [255, 216, 255, 217];
    if (command === "drive_preview") throw "无法获取原图";
  });
  const view = mount(Drive);
  await flushPromises();
  await view.get("[data-entry]").trigger("click");
  await vi.waitFor(() => expect(view.get(".preview-error").text()).toContain("网盘缩略图"));
  expect(view.get(".preview-error img").attributes("src")).toMatch(/^data:image\/jpeg;base64,/);
  expect(view.get(".preview-error").text()).toContain("重试预览");
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "drive_thumbnail")).toHaveLength(1);
});

it("只请求可见行的缩略图，离开目录后忽略迟到的响应", async () => {
  const observers = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback) { observers.push(callback); }
    observe() {}
    disconnect() {}
  });
  try {
    let finish;
    invoke.mockReset().mockImplementation(async (cmd, args) => {
      if (cmd === "drive_list") return { items: [
        { name: "目录", folder: true, id: "10" },
        { name: "照片.jpg", folder: false, id: args.directory === "/" ? "11" : "12", size: 28 },
      ], more: false };
      if (cmd === "drive_thumbnail") return new Promise(resolve => { finish = resolve; });
    });
    const view = mount(Drive);
    await flushPromises();
    expect(invoke).not.toHaveBeenCalledWith("drive_thumbnail", expect.anything());
    observers[0]([{ isIntersecting: true }]);
    await flushPromises();
    expect(invoke).toHaveBeenCalledWith("drive_thumbnail", { directory: "/", id: "11" });
    await view.get("[data-entry]").trigger("click");
    await flushPromises();
    finish([255,216,255,217]);
    await flushPromises();
    expect(view.find(".thumbnail img").exists()).toBe(false);
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "drive_thumbnail")).toHaveLength(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
