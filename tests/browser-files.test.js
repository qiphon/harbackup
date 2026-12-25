// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mount, flushPromises, enableAutoUnmount } from "@vue/test-utils";
import { invoke } from "@tauri-apps/api/core";
import BrowserFiles from "../src/BrowserFiles.vue";

vi.mock("@tauri-apps/api/core", () => ({ invoke:vi.fn() }));
enableAutoUnmount(afterEach);
beforeEach(() => invoke.mockReset().mockResolvedValue("ticket"));

function file(name,size) {
  return { name, size, slice:(start,end)=>({
    arrayBuffer: async()=>new ArrayBuffer(Math.min(size,end)-start)
  }) };
}
async function choose(...files) {
  const view = mount(BrowserFiles,{props:{code:"room",disabled:false}});
  const input = view.get("input");
  Object.defineProperty(input.element,"files",{value:files});
  await input.trigger("change");
  expect(invoke).not.toHaveBeenCalled();
  return view;
}

it("sends only after confirmation, with bounded slices and support for empty files",async()=>{
  const view=await choose(file("资料.pdf",262145),file("empty",0));
  await view.get(".primary").trigger("click");
  await flushPromises();
  expect(invoke.mock.calls.map(c=>c[0])).toEqual([
    "browser_file_start","browser_file_chunk","browser_file_chunk","browser_file_finish",
    "browser_file_start","browser_file_finish"
  ]);
  expect(invoke.mock.calls[0][1]).toEqual({code:"room",name:"资料.pdf",size:262145});
  expect(invoke.mock.calls[1][1].byteLength).toBe(262144);
  expect(invoke.mock.calls[2][1].byteLength).toBe(1);
  expect(invoke.mock.calls[2][2].headers).toEqual({"x-file-offset":"262144","x-file-id":"ticket"});
  expect(view.emitted("published")).toHaveLength(2);
  expect(view.get("[role=status]").text()).toContain("已共享 2 个文件");
});

it("cleans up failed transfers and retries without resending completed files",async()=>{
  const view=await choose(file("ok",0),file("retry",10));
  invoke.mockResolvedValueOnce("first").mockResolvedValueOnce(null)
    .mockResolvedValueOnce("second").mockRejectedValueOnce("空间不足");
  await view.get(".primary").trigger("click");
  await flushPromises();
  expect(invoke).toHaveBeenLastCalledWith("browser_file_finish",{id:"second",cancel:true});
  expect(view.get("[role=alert]").text()).toContain("空间不足");
  await view.get(".primary").trigger("click");
  await flushPromises();
  expect(invoke.mock.calls.filter(c=>c[0]==="browser_file_start").map(c=>c[1].name)).toEqual(["ok","retry","retry"]);
});

it("cancels an in-flight read without publishing it",async()=>{
  let resolve;
  const view=await choose(file("cancel",99));
  invoke.mockImplementationOnce(()=>new Promise(done=>{resolve=done}));
  await view.get(".primary").trigger("click");
  await view.findAll("button").at(-1).trigger("click");
  resolve("pending");
  await flushPromises();
  expect(invoke).toHaveBeenLastCalledWith("browser_file_finish",{id:"pending",cancel:true});
  expect(view.emitted("published")).toBeUndefined();
});
