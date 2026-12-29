// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { invoke } from "@tauri-apps/api/core";
import LanCamera from "../src/LanCamera.vue";

vi.mock("@tauri-apps/api/core", () => ({invoke: vi.fn()}));
let view;
const address = "http://192.168.1.20:8000/onvif/device_service";
const rtsp = "rtsp://192.168.2.12:8554/live";

afterEach(() => {
  view?.unmount();
  view = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  invoke.mockReset();
});

it("discovers only on request, selects an address without connecting and forgets credentials on edits", async () => {
  invoke.mockResolvedValue([{name: "前门", address}]);
  view = mount(LanCamera, {props:{localIp:"192.168.1.5"}});
  expect(invoke).not.toHaveBeenCalled();
  await view.get("button").trigger("click");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("camera_discover", {localIp:"192.168.1.5"});
  await view.get("[aria-pressed=false]").trigger("click");
  expect(view.get("input[type=url]").element.value).toBe(address);
  expect(invoke).toHaveBeenCalledTimes(1);
  await view.get("input[type=password]").setValue("secret");
  await view.get("input[type=url]").setValue(rtsp);
  expect(view.get("input[type=password]").element.value).toBe("");
  await view.setProps({localIp:"192.168.2.6"});
  expect(view.text()).not.toContain("前门");
  expect(view.get("input[type=url]").element.value).toBe("");
});

it("offers manual connection when discovery is empty and explains missing video support", async () => {
  vi.stubGlobal("VideoDecoder", undefined);
  invoke.mockResolvedValue([]);
  view = mount(LanCamera);
  await view.get("button").trigger("click");
  await flushPromises();
  expect(view.text()).toContain("手动输入");
  await view.get("input[type=url]").setValue(rtsp);
  await view.get("form").trigger("submit");
  expect(view.get("[role=alert]").text()).toContain("WebCodecs");
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("renders the binary keyframe and closes the decoder and session when stopped", async () => {
  const drawImage = vi.fn();
  const frame = {displayWidth:64, displayHeight:48, close:vi.fn()};
  const close = vi.fn();
  const configure = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype,"getContext").mockReturnValue({drawImage});
  vi.stubGlobal("VideoDecoder", class {
    constructor(opts) { this.output = opts.output; }
    configure = configure;
    close = close;
    decode(chunk) {
      expect(chunk.type).toBe("key");
      expect(chunk.timestamp).toBe(150000);
      expect([...chunk.data]).toEqual([0,0,0,1,0x65]);
      this.output(frame);
    }
  });
  vi.stubGlobal("EncodedVideoChunk", class { constructor(init) { Object.assign(this,init); } });
  const bytes = new Uint8Array([11,0,0,0,0,0,0,0,0,...new TextEncoder().encode("avc1.42c00a"),0,0,0,1,0x65]);
  new DataView(bytes.buffer).setBigInt64(1,150000n,true);
  invoke.mockResolvedValueOnce("id").mockResolvedValueOnce(bytes.buffer)
    .mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(undefined);
  view = mount(LanCamera);
  await view.get("input[type=url]").setValue(rtsp);
  await view.findAll("input")[1].setValue("viewer");
  await view.get("input[type=password]").setValue("p1");
  await view.get("form").trigger("submit");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("camera_open",{address:rtsp,username:"viewer",password:"p1"});
  expect(configure).toHaveBeenCalledWith({codec:"avc1.42c00a",optimizeForLatency:true});
  expect(drawImage).toHaveBeenCalledWith(frame,0,0);
  expect(frame.close).toHaveBeenCalledOnce();
  expect(view.get("canvas").element.width).toBe(64);
  await view.get("button").trigger("click");
  expect(close).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenLastCalledWith("camera_stop",{id:"id"});
  expect(view.get("input[type=password]").element.value).toBe("");
});

it("closes a late session if the user leaves during connection", async () => {
  vi.stubGlobal("VideoDecoder", class {});
  let finish;
  invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValue(undefined);
  view = mount(LanCamera);
  await view.get("input[type=url]").setValue(rtsp);
  await view.get("form").trigger("submit");
  view.unmount();
  view = undefined;
  finish("late");
  await flushPromises();
  expect(invoke).toHaveBeenLastCalledWith("camera_stop",{id:"late"});
});
