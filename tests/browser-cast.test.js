// @vitest-environment jsdom
import { it, expect, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import BrowserCast from "../src/BrowserCast.vue";
import { invoke } from "../src/diagnostics";
vi.mock("../src/diagnostics", () => ({ invoke: vi.fn() }));
it("waits for the viewer, displays a frame and discards pending frames on stop",async()=>{
  vi.useFakeTimers();
  const view=mount(BrowserCast,{props:{source:"192.168.1.9"}});
  expect(invoke).not.toHaveBeenCalled();
  let resolve;
  invoke.mockResolvedValueOnce("abc").mockImplementationOnce(()=>new Promise(r=>resolve=r));
  await view.get("button").trigger("click");
  await flushPromises();
  expect(view.get("img").attributes("src")).toBe("data:image/jpeg;base64,abc");
  await vi.advanceTimersByTimeAsync(100);
  await view.findAll("button")[1].trigger("click");
  expect(invoke).toHaveBeenLastCalledWith("browser_cast_frame",{stop:true});
  resolve("late");
  await flushPromises();
  expect(view.find("img").exists()).toBe(false);
  view.unmount();
  vi.useRealTimers();
});
