// @vitest-environment jsdom
import { it, expect, vi, afterEach } from "vitest";
import source from "../src-tauri/src/browser_exit.js?raw";

function openBrowser(position = [10000, 7200]) {
  window.eval(source.replaceAll("__DOT_SIZE__", "58").replace("__DOT_COLOR__", "#105442")
    .replaceAll("__DOT_SESSION__", "test").replace("__DOT_POSITION__", JSON.stringify(position)));
  return document.querySelector('button[aria-label="浏览器操作"]');
}

afterEach(() => {
  document.querySelectorAll('html > button, html > dialog').forEach(node => node.remove());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("opens the menu during page load and restores the idle dot after navigation", () => {
  vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
  const dot = openBrowser();
  const panel = document.querySelector("dialog");
  panel.showModal = vi.fn();
  expect(dot.getAttribute("aria-busy")).toBe("true");
  expect(dot.firstElementChild.style.pointerEvents).toBe("none");
  dot.click();
  expect(panel.showModal).toHaveBeenCalledOnce();
  window.dispatchEvent(new Event("load"));
  expect(dot.firstElementChild.style.display).toBe("none");
  window.dispatchEvent(new Event("autobackup-loading"));
  expect(dot.firstElementChild.style.display).toBe("block");
  window.dispatchEvent(new CustomEvent("autobackup-loaded", {detail:[0,0]}));
  expect(dot.getAttribute("aria-busy")).toBe("false");
});

it("restores normalized positions across resize and ignores invalid coordinates", () => {
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(58);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(58);
  vi.stubGlobal("innerWidth", 390);
  vi.stubGlobal("innerHeight", 790);
  const dot = openBrowser([5000,2500]);
  expect([dot.style.left, dot.style.top]).toEqual(["166px","191px"]);
  vi.stubGlobal("innerWidth", 790);
  vi.stubGlobal("innerHeight", 390);
  window.dispatchEvent(new Event("resize"));
  expect([dot.style.left, dot.style.top]).toEqual(["366px","91px"]);
  window.dispatchEvent(new CustomEvent("autobackup-loaded", {detail:[10000,0]}));
  window.dispatchEvent(new CustomEvent("autobackup-loaded", {detail:[-1,12000]}));
  expect([dot.style.left, dot.style.top]).toEqual(["716px","16px"]);
});

it("updates contrast and diameter without accepting unsafe settings", () => {
  const dot = openBrowser();
  const style = (color, size) => window.dispatchEvent(new CustomEvent("autobackup-dot", { detail: { color, size } }));
  style("#ffffff", 88);
  expect(dot.style.color).toBe("black");
  expect(dot.style.width).toBe("88px");
  style("#123456", 89);
  style("red", 44);
  expect(dot.style.height).toBe("88px");
  expect(dot.style.color).toBe("black");
  style("#105442", 44);
  expect(dot.style.width).toBe("44px");
  expect(dot.style.color).toBe("white");
});

it("only offers video fullscreen when the page has a video, without unmuting other sites", async () => {
  window.eval((await import("../src-tauri/src/browser-video.js?raw")).default);
  const original = HTMLElement.prototype.attachShadow;
  let menu;
  vi.spyOn(HTMLElement.prototype, "attachShadow").mockImplementation(function(opts) {
    menu = original.call(this,opts);
    return menu;
  });
  const dot = openBrowser();
  const panel = document.querySelector("dialog");
  panel.showModal = panel.close = vi.fn();
  const item = () => Array.from(menu.querySelectorAll("button")).find(el=>!el.hidden && /全屏/.test(el.textContent));
  dot.click();
  expect(item()).toBeUndefined();
  const video = document.createElement("video");
  video.muted = true;
  document.body.append(video);
  video.dispatchEvent(new Event("playing"));
  expect(video.muted).toBe(true);
  dot.click();
  expect(item().textContent).toBe("视频全屏");
  item().click();
  dot.click();
  expect(item().textContent).toBe("退出全屏");
  item().click();
  video.remove();
  dot.click();
  expect(item()).toBeUndefined();
});
