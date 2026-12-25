// @vitest-environment jsdom
import { it, expect, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import ScreenCast from "../src/ScreenCast.vue";
import { invoke } from "../src/diagnostics";
import { readFileSync } from "node:fs";

vi.mock("../src/diagnostics", () => ({ invoke: vi.fn() }));

it.each([1920, 2560])("defaults to HD, remembers the sender choice and locks mobile capture until stopped (%i)", async edge => {
  localStorage.removeItem("cast.edge");

  invoke.mockImplementation(async cmd => cmd === "screen_platform" ? "android" : true);
  const props = { peers: [{ name: "Phone", link: "peer" }] };
  const view = mount(ScreenCast, { props });
  await flushPromises();
  expect(view.get("select").element.value).toBe("1440");
  await view.get("select").setValue(String(edge));
  await view.findAll("button").find(b => b.text() === "向对方投屏").trigger("click");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("screen_start", { link: "peer", edge });
  expect(view.get("select").element.disabled).toBe(true);
  view.unmount();
  const again = mount(ScreenCast, { props });
  expect(again.get("select").element.value).toBe(String(edge));
  again.unmount();
});

it.each(["room", "cast"])("keeps %s frames under the HTTP limit", page => {
  const html = readFileSync("crates/lan-transfer/src/" + page + ".html", "utf8");
  const script = html.split("<script>")[1].split("</script>")[0];
  const encode = new Function(script.slice(0, script.indexOf("\n}", script.indexOf("function encodeCast")) + 2) + ";return encodeCast")();
  const canvas = { toDataURL: vi.fn((_, q) => "data:image/jpeg;base64," + (q > 0.8 ? "x".repeat(800001) : "abcd")) };
  expect(encode(canvas, 1920)).toBe("abcd");
  expect(canvas.toDataURL.mock.calls.map(call => call[1])).toEqual([0.9, 0.45]);
  expect(html).toContain('<option value="2560">2K · 2560 px</option>');
  canvas.toDataURL.mockClear();
  expect(encode(canvas, 2560)).toBe("abcd");
  expect(canvas.toDataURL.mock.calls.map(call => call[1])).toEqual([0.9, 0.45]);
  expect(encode(canvas, 960)).toBe("abcd");
  expect(canvas.toDataURL).toHaveBeenLastCalledWith("image/jpeg", 0.65);
});
