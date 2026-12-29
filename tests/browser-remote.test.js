// @vitest-environment jsdom
import { it, expect, vi, afterEach } from "vitest";
import script from "../src-tauri/src/browser-remote.js?raw";

const press = step => window.eval(script)(typeof step === "string" ? step : ["ArrowUp","Enter","ArrowDown"][step + 1]);
function setup(html) {
  document.body.innerHTML = html;
  vi.spyOn(HTMLElement.prototype,"getClientRects").mockReturnValue([new DOMRect(0,0,100,40)]);
  HTMLElement.prototype.scrollIntoView = vi.fn();
}
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  delete HTMLElement.prototype.scrollIntoView;
});

it("orders positive tabindex before native and zero, skips unavailable controls and wraps", () => {
  setup(`<a id="native" href="/">A</a><button id="second" tabindex="2">B</button>
    <button disabled tabindex="1">disabled</button><button hidden tabindex="1">hidden</button>
    <div inert><input tabindex="1"></div><input tabindex="-1"><button style="visibility:hidden"></button>
    <div tabindex="1" id="first"></div><button id="zero" tabindex="0"></button>`);
  for (const id of ["first","second","native","zero","first"]) {
    press(1);
    expect(document.activeElement.id).toBe(id);
  }
  press(-1);
  expect(document.activeElement.id).toBe("zero");
});

it("clicks only the focused item, including dynamically added controls", () => {
  setup("<button>before</button>");
  const click = vi.fn();
  document.querySelector("button").onclick = click;
  press(0);
  expect(click).not.toHaveBeenCalled();
  press(0);
  expect(click).toHaveBeenCalledTimes(1);
  const button = document.createElement("button");
  const next = vi.fn();
  button.onclick = next;
  document.body.append(button);
  press(1); press(0);
  expect(next).toHaveBeenCalledTimes(1);
  expect(click).toHaveBeenCalledTimes(1);
  expect(document.querySelector("button").style.outline).toBe("");
});

it("does not move behind an open dialog", () => {
  setup("<button>background</button><dialog open><button id='ok'>OK</button></dialog>");
  press(-1); press(1);
  expect(document.activeElement.id).toBe("ok");
});

it("uses screen direction for a grid and leaves editing to the WebView", () => {
  setup('<button>A</button><button>B</button><button>C</button><input value="ab">');
  const [a,b,c,d] = Array.from(document.body.children);
  for (const [i,el] of [a,b,c,d].entries()) {
    el.getBoundingClientRect = () => new DOMRect(i%2*100,Math.floor(i/2)*60,90,50);
  }
  a.focus();
  press("ArrowDown"); expect(document.activeElement).toBe(c);
  press("ArrowRight"); expect(document.activeElement).toBe(d);
  d.setSelectionRange(1,1);
  expect(press("ArrowLeft")).toBe(false);
  expect(document.activeElement).toBe(d);
  press("ArrowUp"); expect(document.activeElement).toBe(b);
  press("ArrowLeft"); expect(document.activeElement).toBe(a);
});

it("reaches the floating menu from the right edge or an empty page, but not from a modal", () => {
  setup("");
  expect(press("ArrowRight")).toBe("menu");
  setup("<button>last</button>");
  document.querySelector("button").focus();
  expect(press("ArrowRight")).toBe("menu");
  document.body.innerHTML = "<dialog open><button>ok</button></dialog>";
  document.querySelector("button").focus();
  expect(press("ArrowRight")).not.toBe("menu");
});
