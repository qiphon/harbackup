// @vitest-environment jsdom
import { it, expect, vi, afterEach } from "vitest";
import source from "../src-tauri/src/browser_exit.js?raw";

function openBrowser(position = [10000, 7200]) {
  window.eval(source.replaceAll("__DOT_SIZE__", "58").replace("__DOT_COLOR__", "#105442")
    .replace("__DOT_SESSION__", "test").replace("__DOT_POSITION__", JSON.stringify(position)));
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
