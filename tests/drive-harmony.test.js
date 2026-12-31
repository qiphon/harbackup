// @vitest-environment jsdom
import { it, expect, vi, afterEach, beforeEach } from "vitest";
import { mount, flushPromises, enableAutoUnmount } from "@vue/test-utils";
import Drive from "../src/Drive.vue";
import { invoke } from "../src/diagnostics";

vi.mock("../src/diagnostics", () => ({
  invoke: vi.fn(), record: vi.fn(), convertFileSrc: path => path
}));
enableAutoUnmount(afterEach);
beforeEach(() => {
  vi.stubEnv("HARMONY", "true");
  invoke.mockReset();
  localStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("从更多操作选择可恢复删除并还原，不会调用永久删除", async () => {
  const file = {id:"22",name:"计划.txt",folder:false,size:11};
  const archived = {...file,name:"HarBackup-trash-1234567891234-计划.txt",archivedName:file.name};
  let entry = file;
  invoke.mockImplementation(async command => {
    if (command === "drive_list") return {items:[entry],more:false};
    if (command === "drive_archive") entry = archived;
    if (command === "drive_restore") entry = file;
  });
  const view = mount(Drive);
  await flushPromises();
  await view.get('[aria-label="更多操作 计划.txt"]').trigger("click");
  await view.get("dialog .choices .remove").trigger("click");
  expect(view.get("dialog footer .remove").text()).toBe("直接删除");
  await view.get("dialog footer .primary").trigger("click");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("drive_archive",{id:file.id,name:file.name,folder:false,directory:"/"});
  expect(view.get(".entry").text()).toContain("已回收 · 计划.txt");
  await view.get('[aria-label="还原 计划.txt"]').trigger("click");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("drive_restore",{id:file.id,name:archived.name,folder:false,directory:"/"});
  expect(view.get(".entry").text()).not.toContain("已回收");
  expect(invoke).not.toHaveBeenCalledWith("drive_delete",expect.anything());
});

it("分段原画按顺序尝试系统播放器、解码器、软件解码和直链，直链不传入解码器", async () => {
  vi.stubGlobal("OffscreenCanvas", class {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  const source = {ticket:"local",url:"https://harbackup.invalid/media/one",segmented:true};
  const direct = {ticket:"direct",url:"https://cdn.baidupcs.com/one.mp4"};
  invoke.mockImplementation(async (command,args) => {
    if (command === "drive_list") return {items:[{id:"1",name:"movie.mp4",size:2097152}],more:false};
    if (command === "drive_preview") return args.direct ? direct : source;
  });
  const player = {name:"ErikaVideo",props:["url","software","start"],template:"<canvas />"};
  const view = mount(Drive,{global:{stubs:{ErikaVideo:player}}});
  await flushPromises();
  await view.get("[data-entry]").trigger("click");
  await flushPromises();
  expect(view.get("video").attributes("src")).toBe(source.url);
  const decoderError = async () => {
    const video = view.get("video");
    Object.defineProperty(video.element,"error",{value:{code:3}});
    await video.trigger("error");
    await flushPromises();
  };
  await decoderError();
  const erika = () => view.getComponent({name:"ErikaVideo"});
  expect(erika().props()).toMatchObject({url:source.url,software:false});
  erika().vm.$emit("failed",12,"失败",false);
  await flushPromises();
  expect(erika().props()).toMatchObject({url:source.url,software:true,start:12});
  erika().vm.$emit("failed",13,"失败",false);
  await flushPromises();
  expect(view.get("video").attributes("src")).toBe(direct.url);
  expect(invoke).toHaveBeenCalledWith("drive_close",{ticket:source.ticket});
  await decoderError();
  expect(view.find("canvas").exists()).toBe(false);
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "drive_preview")).toHaveLength(2);
});
