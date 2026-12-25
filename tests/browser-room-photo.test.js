// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import html from "../crates/lan-transfer/src/room.html?raw";
import { isPhoto } from "../src/photo";

const code = "abcd1234ef56";
const row = (id, name = "照片.JPG", bytes = 3, sender = "AutoBackup") => ({ sender, file: { id, name, bytes } });
const response = (size = 3) => ({
  ok: true, headers: new Headers({ "content-length": String(size) }),
  blob: async () => new Blob(["abc"], { type: "application/octet-stream" }),
});

async function room(files, download = async () => response()) {
  sessionStorage.clear();
  document.body.innerHTML = html;
  const dialog = document.querySelector("dialog");
  if (dialog) {
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; dialog.dispatchEvent(new Event("close")); };
  }
  const page = { addEventListener: (name, listener) => { page[name] = listener; } };
  const urls = { createObjectURL: vi.fn(() => "blob:photo"), revokeObjectURL: vi.fn() };
  const fetch = vi.fn((path, options) => path === "/room/events"
    ? { ok: true, json: async () => files } : download(path, options));
  const script = document.querySelector("script").textContent;
  const render = new Function("fetch", "URL", "globalThis", "setTimeout", script + "\nreturn render;")(fetch, urls, page, () => 0);
  const login = document.querySelector("#login");
  login.elements[0].value = code;
  await login.onsubmit({ preventDefault() {} });
  await flushPromises();
  return { fetch, urls, render, page };
}

it("opens one authenticated blob for thumbnail and dialog without changing the download form", async () => {
  const files = [row("a/b")];
  const { fetch, urls, render } = await room(files);
  const [path, options] = fetch.mock.calls[1];
  expect(path).toBe("/room/download/a%2Fb");
  expect(options.method).toBe("POST");
  expect(options.body.get("code")).toBe(code);
  expect(options.redirect).toBe("error");
  expect(document.body.innerHTML).not.toContain(code);
  expect(urls.createObjectURL.mock.calls[0][0].type).toBe("image/jpeg");

  const image = document.querySelector("#inbox img");
  image.dispatchEvent(new Event("load"));
  const trigger = image.closest("button");
  expect(trigger.getAttribute("aria-label")).toContain("照片.JPG");
  const dialog = document.querySelector("dialog");
  trigger.click();
  expect(dialog.open).toBe(true);
  expect(dialog.querySelector("img").src).toBe(image.src);
  render([...files, { sender: "Phone", text: "new" }]);
  expect(document.querySelector("#inbox img")).toBe(image);
  expect(fetch).toHaveBeenCalledTimes(2);

  const submit = vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(function () {
    expect(this.getAttribute("action")).toBe(path);
    expect(this.method).toBe("post");
    expect(this.elements.code.value).toBe(code);
  });
  try {
    [...document.querySelectorAll("#inbox button")].find(button => button.textContent.startsWith("下载")).click();
    expect(submit).toHaveBeenCalledOnce();
  } finally { submit.mockRestore(); }
  render([]);
  expect(dialog.open).toBe(false);
  expect(urls.revokeObjectURL).toHaveBeenCalledWith("blob:photo");
});

it("previews shared app and browser images within 20 MiB and keeps all files downloadable", async () => {
  const names = ["a.JPG ", "b.jpeg", "c.webp", "d.GIF", "e.bmp", "f.avif", "g.PNG", "h.svg", "i.png.exe"];
  const files = names.map(name => row(name, name));
  files.push(row("empty", "a.jpg", 0), row("large", "a.jpg", 20 * 1024 ** 2 + 1), row("other", "a.jpg", 3, "Phone"));
  const { fetch } = await room(files);
  const paths = fetch.mock.calls.slice(1).map(([path]) => path).sort();
  expect(paths).toEqual([...names.filter(isPhoto), "other"].map(name => "/room/download/" + encodeURIComponent(name)).sort());
  expect(document.querySelectorAll("#inbox article").length).toBe(files.length);
});

it("falls back to download on oversized responses and broken images without retrying on chat updates", async () => {
  const files = [row("oversize"), row("broken")];
  const { render, urls } = await room(files, async path => response(path.endsWith("oversize") ? 21 * 1024 ** 2 : 3));
  expect(urls.createObjectURL).toHaveBeenCalledOnce();
  document.querySelector("#inbox img").dispatchEvent(new Event("error"));
  render([...files, { sender: "Phone", text: "new" }]);
  expect(document.querySelectorAll("#inbox button:not([disabled])").length).toBe(2);
  expect(urls.revokeObjectURL).toHaveBeenCalledOnce();
});

it("discards late previews on leave and releases loaded previews on pagehide", async () => {
  let resolve;
  const { urls, page, fetch } = await room([row("ready"), row("pending")], path =>
    path.endsWith("pending") ? new Promise(done => { resolve = done; }) : response());
  expect(urls.createObjectURL).toHaveBeenCalledOnce();
  page.pagehide();
  expect(urls.revokeObjectURL).toHaveBeenCalledOnce();
  document.querySelector("#leave").click();
  resolve(response());
  await flushPromises();
  expect(fetch.mock.calls.at(-1)[1].signal.aborted).toBe(true);
  expect(urls.createObjectURL).toHaveBeenCalledOnce();
  expect(urls.revokeObjectURL).toHaveBeenCalledOnce();
  expect(document.querySelector("#inbox").childElementCount).toBe(0);
});

it("previews selected browser files locally without transmitting until confirmed", async () => {
  const { urls, fetch } = await room([]);
  const input = document.querySelector("#upload input");
  const photo = new File(["abc"], "pick.png", {type:"image/png"});
  Object.defineProperty(input, "files", {value:[photo, new File(["text"], "notes.txt")]});
  input.dispatchEvent(new Event("change"));
  expect(document.querySelectorAll("#selected img").length).toBe(1);
  expect(fetch).toHaveBeenCalledTimes(1);
  document.querySelector("#leave").click();
  expect(urls.revokeObjectURL).toHaveBeenCalledOnce();
  expect(document.querySelector("#selected img")).toBeNull();
});
