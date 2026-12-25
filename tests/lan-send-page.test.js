import { JSDOM } from "jsdom";
import { expect, it, vi } from "vitest";
import page from "../crates/lan-transfer/src/send.html?raw";

function openPage(search = "?images=1", statuses = []) {
  const { window } = new JSDOM(page, {
    url: "http://192.168.1.2:8080/send/abc" + search, runScripts: "outside-only",
  });
  const { document, URL, HTMLDialogElement } = window;
  let sequence = 0;
  URL.createObjectURL = vi.fn(() => "blob:photo-" + ++sequence);
  URL.revokeObjectURL = vi.fn();
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new window.Event("close"));
  };
  const requests = [];
  window.XMLHttpRequest = class {
    upload = {};
    open(method, path) { this.method = method; this.path = path; }
    send(file) {
      requests.push([this.method, this.path, file]);
      this.status = statuses.shift() ?? 201;
      if (this.status !== 201) this.responseText = "接收空间不足";
      this.onload();
    }
  };
  window.eval(document.querySelector("script").textContent);
  const input = document.querySelector("#files");
  function choose(...files) {
    Object.defineProperty(input, "files", { value: files, configurable: true });
    input.dispatchEvent(new window.Event("change"));
  }
  return {
    window, URL, requests, input, choose,
    form: document.querySelector("form"), dialog: document.querySelector("dialog"),
    history: document.querySelector('[aria-label="本次发送记录"]'),
  };
}

it("previews selected images locally and keeps the same thumbnail in sent history", async () => {
  const { window, URL, requests, input, choose, form, dialog, history } = openPage();
  const file = new window.File(["x"], "照片 #1.JPEG");
  expect(input.accept).toBe("image/*");
  choose(file);
  const thumb = form.querySelector("button[type=button]");
  expect(thumb.getAttribute("aria-label")).toContain(file.name);
  thumb.click();
  expect(dialog.open).toBe(true);
  expect(dialog.querySelector("img").alt).toBe(file.name);
  expect(dialog.querySelector("img").src).toBe(thumb.querySelector("img").src);
  dialog.querySelector("button").click();
  expect(dialog.open).toBe(false);
  expect(requests).toEqual([]);
  await form.onsubmit({ preventDefault() {} });
  expect(requests).toEqual([["PUT", "/send/abc/files/" + encodeURIComponent(file.name), file]]);
  expect(history.textContent).toContain(file.name + " · 已送达");
  expect(form.querySelector("img")).toBeNull();
  expect(history.querySelector("button")).toBe(thumb);
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  choose(file);
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  history.querySelector("button").click();
  expect(dialog.querySelector("img").src).toBe("blob:photo-1");
  window.dispatchEvent(new window.Event("pagehide"));
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:photo-1");
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:photo-2");
  window.close();
});

it("keeps upload order, failure details and mixed-file results when previews are unavailable", async () => {
  const { window, URL, requests, input, choose, form, history } = openPage("", [507, 201]);
  expect(input.accept).toBe("");
  URL.createObjectURL.mockImplementationOnce(() => { throw new Error("unavailable"); });
  const files = [{ name: "no-preview.gif", size: 1 }, { name: "note.txt", size: 8 }];
  choose(...files);
  expect(form.querySelector("img")).toBeNull();
  await form.onsubmit({ preventDefault() {} });
  expect(requests.map(request => request[2])).toEqual(files);
  expect(Array.from(history.children, row => row.textContent)).toEqual([
    "note.txt · 已送达", "no-preview.gif · 接收空间不足",
  ]);
  expect(input.disabled).toBe(false);
  expect(window.document.querySelector("#status").textContent).toBe("本次发送已结束");
  window.close();
});

it("limits local previews to supported images up to 20 MiB and falls back to names without blocking uploads", async () => {
  const { window, URL, choose, form, history, requests } = openPage();
  const limit = 20 * 1024 * 1024;
  const files = ["x.png", "x.jpg", "x.jpeg", "x.WebP", "x.gif", "x.bmp", "x.avif "].map(name => ({ name, size: limit }));
  choose(...files, { name: "x.svg", size: 1 }, { name: "x.png", size: limit + 1 }, { name: "empty.jpg", size: 0 });
  expect(form.querySelectorAll("img")).toHaveLength(files.length);
  const bad = { name: "broken.png", size: 10 };
  choose(bad);
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(files.length);
  form.querySelector("img").dispatchEvent(new window.Event("error"));
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(files.length + 1);
  expect(form.querySelector("img")).toBeNull();
  expect(form.textContent).toContain(bad.name);
  await form.onsubmit({ preventDefault() {} });
  expect(requests[0][2]).toBe(bad);
  expect(history.textContent).toContain("broken.png · 已送达");
  expect(history.querySelector("img")).toBeNull();
  window.close();
});
