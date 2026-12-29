// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { navigateTv } from "../src/tvNavigation";
import { copyLanText } from "../src/lanClipboard";
import LanChat from "../src/LanChat.vue";
import { invoke } from "../src/diagnostics";
vi.mock("../src/diagnostics", () => ({ invoke: vi.fn() }));

function place(el, left, top, width = 90) {
  el.getBoundingClientRect = () => new DOMRect(left,top,width,40);
  el.scrollIntoView = vi.fn();
  return el;
}
function press(key, extra = {}) {
  const event = new KeyboardEvent("keydown", { key, cancelable:true, ...extra });
  navigateTv(event);
  return event.defaultPrevented;
}
afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("navigates visible TV controls in four directions and confines focus to dialogs", () => {
  document.body.innerHTML = `<div class="app-shell"><button aria-current="page">备份</button>
    <button disabled>忙碌</button><button hidden>隐藏</button><button>局域网</button><button>配对</button>
    <dialog><button>取消</button><button>确定</button></dialog></div>`;
  const [home,,,lan,pair,cancel,ok] = Array.from(document.querySelectorAll("button"),
    (el,i) => place(el, i===4 ? 300 : i*100, i===4 ? 100 : 0));
  press("ArrowDown"); expect(document.activeElement).toBe(home);
  press("ArrowRight"); expect(document.activeElement).toBe(lan);
  press("ArrowDown"); expect(document.activeElement).toBe(pair);
  press("ArrowUp"); expect(document.activeElement).toBe(lan);
  press("ArrowLeft"); expect(document.activeElement).toBe(home);
  document.querySelector("dialog").open = true;
  press("ArrowDown"); expect(document.activeElement).toBe(cancel);
  press("ArrowRight"); expect(document.activeElement).toBe(ok);
  press("ArrowDown"); expect(document.activeElement).toBe(ok);
});

it("keeps caret navigation inside text and permits leaving at its edge", () => {
  document.body.innerHTML = '<div class="app-shell"><input value="ab"><button>发送</button></div>';
  const input = place(document.querySelector("input"),0,0);
  const send = place(document.querySelector("button"),100,0);
  input.focus();
  input.setSelectionRange(1,1);
  expect(press("ArrowRight")).toBe(false);
  input.setSelectionRange(2,2);
  expect(press("ArrowRight",{ctrlKey:true})).toBe(false);
  press("ArrowRight"); expect(document.activeElement).toBe(send);
});

it("uses WebView copy if Android rejects it and propagates a failure of both methods", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.spyOn(navigator,"userAgent","get").mockReturnValue("Android TV");
  invoke.mockReset().mockRejectedValue(new Error("native"));
  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"));
  Object.defineProperty(navigator, "clipboard", {configurable:true,value:{writeText}});
  try {
    await copyLanText("手机发来的文字");
    expect(writeText).toHaveBeenCalledWith("手机发来的文字");
    await expect(copyLanText("未复制")).rejects.toThrow("denied");
  } finally { delete navigator.clipboard; }
});

it("receives a new message, enters at the latest, and copies only on a single OK press", async () => {
  vi.useFakeTimers({toFake:["setInterval","clearInterval"]});
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.spyOn(navigator,"userAgent","get").mockReturnValue("Android TV");
  document.body.innerHTML = '<div class="app-shell"></div>';
  const text = "你好 TV\nhttps://example.org/中文 ";
  invoke.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce([
    {mine:true,text:"旧消息"},{mine:false,text}
  ]).mockResolvedValue(undefined);
  const view = mount(LanChat,{attachTo:document.querySelector(".app-shell"),props:{name:"手机",link:"phone"}});
  try {
    await flushPromises();
    await vi.advanceTimersByTimeAsync(1200);
    await flushPromises();
    const toggle = place(view.get(".toggle").element,0,0,400);
    place(view.get("[role=log]").element,0,60,400);
    const [old,latest] = view.findAll(".copy").map((btn,i)=>place(btn.element,200-i*100,70+i*60));
    toggle.focus();
    press("ArrowDown"); expect(document.activeElement).toBe(latest);
    press("ArrowUp"); expect(document.activeElement).toBe(old);
    press("ArrowDown"); expect(document.activeElement).toBe(latest);
    expect(invoke).toHaveBeenCalledTimes(2);
    press("Enter"); press("Enter",{repeat:true});
    await flushPromises();
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(invoke).toHaveBeenLastCalledWith("copy_lan_text",{text});
    expect(view.text()).toContain("已复制到本机剪贴板");
  } finally { view.unmount(); }
});
it("handles remote key codes and sends a single OK to the focused button", () => {
  document.body.innerHTML = '<div class="app-shell"><button>1</button><button>2</button></div>';
  const [a,b] = Array.from(document.querySelectorAll("button"),(el,i) => place(el, i*100, 0));
  a.focus();
  b.onclick = vi.fn();
  press("Unidentified", {keyCode:22});
  expect(document.activeElement).toBe(b);
  press("Unidentified", {keyCode:23});
  press("Unidentified", {keyCode:23, repeat:true});
  expect(b.onclick).toHaveBeenCalledOnce();
});
