// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import MouseShare from "../src/MouseShare.vue";
import { invoke } from "../src/diagnostics";
vi.mock("../src/diagnostics", () => ({ invoke: vi.fn() }));
const peers = [{ name: "Mac", link: "paired" }];
let wrapper;
afterEach(() => {
  wrapper?.unmount();
  vi.useRealTimers();
  invoke.mockReset();
});

it.each(["left","right","top","bottom"])("crosses the %s edge, preserves clicks, returns and stops on Escape", async side => {
  vi.useFakeTimers();
  const vertical = side === "top" || side === "bottom";
  const sign = side === "left" || side === "top" ? -1 : 1;
  const edge = sign < 0 ? 0 : 999;
  const positions = [[500,400],[edge,400],[0,0],[sign * 20,0],[0,0],[-sign * 100,0]];
  const packets = [];
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === "screen_platform") return "macos";
    if (cmd === "mouse_position") {
      if (args.mode === "return") return;
      const [along, across] = positions.shift();
      return vertical
        ? { x: across, y: along, displays: [[0,0,800,1000,1]] }
        : { x: along, y: across, displays: [[0,0,1000,800,1]] };
    }
    if (cmd === "mouse_send") {
      if (args.packet) packets.push(args.packet);
      return "challenge";
    }
  });
  wrapper = mount(MouseShare, {props:{peers}});
  await flushPromises();
  await wrapper.get("select[aria-label]").setValue(side);
  await wrapper.get(".row button").trigger("click");
  await vi.advanceTimersByTimeAsync(35);
  const capture = wrapper.get(".capture");
  await capture.trigger("mousedown",{buttons:1});
  await capture.trigger("mouseup",{buttons:0});
  await capture.trigger("wheel",{deltaY:90});
  await vi.advanceTimersByTimeAsync(36);
  expect(packets.map(p=>p.buttons)).toEqual([0,1,0,0]);
  expect(packets[0].wheel).toBe(0);
  expect(packets[1].wheel).toBe(1);
  expect(vertical ? packets[3].y : packets[3].x).toBe(sign < 0 ? 65535 : 0);
  expect(wrapper.find(".capture").exists()).toBe(false);
  window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}));
  await flushPromises();
  expect(wrapper.find(".row").exists()).toBe(true);
});

it("requires explicit permission and revokes on disconnect", async () => {
  invoke.mockResolvedValueOnce("windows").mockResolvedValue(true);
  wrapper = mount(MouseShare,{props:{peers}});
  await flushPromises();
  expect(invoke.mock.calls).toEqual([["screen_platform"], ["windows_admin_status"]]);
  expect(wrapper.text()).toContain("当前以管理员身份运行");
  await wrapper.get("section > button").trigger("click");
  expect(invoke).toHaveBeenCalledWith("mouse_allow",{link:"paired"});
  await wrapper.setProps({peers:[]});
  expect(invoke).toHaveBeenCalledWith("mouse_lease",{stop:true});
});

it("does not present desktop controls on Android", async () => {
  invoke.mockResolvedValue("android");
  wrapper = mount(MouseShare,{props:{peers}});
  await flushPromises();
  expect(wrapper.find("button").exists()).toBe(false);
});

it("allows retry when local platform detection fails without re-pairing or granting control", async () => {
  invoke.mockRejectedValueOnce("暂时不可用").mockResolvedValueOnce("macos");
  wrapper = mount(MouseShare,{props:{peers}});
  await flushPromises();
  const panel = '[data-lan-section="键鼠共享"]';
  expect(wrapper.get(panel).text()).toContain("重新检测");
  await wrapper.get(panel + " button").trigger("click");
  await flushPromises();
  expect(wrapper.get(panel).text()).toContain("仅共享键盘");
  expect(wrapper.get(panel).text()).toContain("开启跨屏");
  expect(invoke.mock.calls).toEqual([
    ["screen_platform"], ["screen_platform"], ["mouse_gesture_access", { request: false }],
  ]);
});

it("swaps devices, remembers positions and resets the layout", async () => {
  localStorage.clear();
  invoke.mockResolvedValue("macos");
  const props = { peers: [...peers, {name:"PC", link:"second"}] };
  wrapper = mount(MouseShare,{props});
  await flushPromises();
  const device = wrapper.get(".device");
  device.element.setPointerCapture = vi.fn();
  wrapper.get(".board").element.getBoundingClientRect = () => ({width:500,height:290});
  await device.trigger("pointerdown",{button:0,pointerId:1,clientX:350,clientY:145});
  await device.trigger("pointerup",{pointerId:1,clientX:150,clientY:145});
  expect(wrapper.get("select[aria-label]").element.value).toBe("left");
  expect(wrapper.findAll(".device")[1].element.style.gridColumn).toBe("4");
  await device.trigger("keydown",{key:"ArrowUp"});
  await device.trigger("keydown",{key:"ArrowRight"});
  wrapper.unmount();
  wrapper = mount(MouseShare,{props});
  await flushPromises();
  expect(wrapper.get("select[aria-label]").element.value).toBe("top");
  await wrapper.get("header button").trigger("click");
  expect(wrapper.get("select[aria-label]").element.value).toBe("right");
  localStorage.clear();
});
