// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://www.yangshipin.cn/tv/home"}
import { it, expect, vi, afterEach } from "vitest";
import defaults from "../src-tauri/src/browser-video.js?raw";

window.eval(defaults);
afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });
function media(tag = "video") {
  const player = document.createElement(tag);
  player.defaultMuted = player.muted = true;
  player.volume = 0.1;
  document.body.append(player);
  return player;
}

it("unmutes a dynamically inserted video on playback and keeps manual changes until a new source", () => {
  const video = media();
  video.dispatchEvent(new Event("playing"));
  expect([video.muted, video.defaultMuted, video.volume]).toEqual([false,false,1]);
  video.muted = true;
  video.volume = 0.3;
  video.dispatchEvent(new Event("playing"));
  expect([video.muted,video.volume]).toEqual([true,0.3]);
  video.dispatchEvent(new Event("emptied"));
  video.dispatchEvent(new Event("playing"));
  expect([video.muted,video.volume]).toEqual([false,1]);
});
it("handles late player defaults without looping forever or changing audio tags", () => {
  const video = media();
  vi.spyOn(video,"paused","get").mockReturnValue(false);
  video.dispatchEvent(new Event("playing"));
  for (const expected of [false,false,true]) {
    video.muted = true;
    video.dispatchEvent(new Event("volumechange"));
    expect(video.muted).toBe(expected);
  }
  const audio = media("audio");
  audio.dispatchEvent(new Event("playing"));
  expect([audio.muted,audio.volume]).toEqual([true,0.1]);
});
it("does not leave an autoplay video paused when the engine refuses sound", async () => {
  const video = media();
  vi.spyOn(video,"paused","get").mockReturnValueOnce(false).mockReturnValue(true);
  const play = vi.spyOn(video,"play").mockRejectedValueOnce(new DOMException("gesture","NotAllowedError")).mockResolvedValue(undefined);
  video.dispatchEvent(new Event("playing"));
  await Promise.resolve();
  expect(play).toHaveBeenCalledTimes(2);
  expect(video.muted).toBe(true);
});

it("detects late videos, fills the viewport without reloading, and restores the original player on Back", () => {
  const api = window.__autoBackupVideo;
  expect(api.state()).toBe("none");
  const video = media();
  video.style.width = "70%";
  const parent = document.createElement("div");
  parent.style.transform = "scale(0.8)";
  document.body.append(parent);
  parent.append(video);
  expect(api.state()).toBe("video");
  expect(api.enter()).toBe(true);
  expect(api.state()).toBe("fullscreen");
  expect(video.style.position).toBe("fixed");
  expect(video.controls).toBe(true);
  expect(api.exit()).toBe(true);
  expect(api.exit()).toBe(false);
  expect(video.controls).toBe(false);
  expect(video.parentElement).toBe(parent);
  expect(video.style.width).toBe("70%");
  expect(parent.style.transform).toBe("scale(0.8)");
  video.remove();
  expect(api.state()).toBe("none");
});

it("prefers the active stream, unwinds a removed player and supports Escape", async () => {
  const api = window.__autoBackupVideo;
  const placeholder = media();
  const active = media();
  vi.spyOn(active,"paused","get").mockReturnValue(false);
  api.enter();
  expect(active.style.position).toBe("fixed");
  expect(placeholder.style.position).toBe("");
  window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}));
  expect(api.state()).toBe("video");
  api.enter();
  active.remove();
  await Promise.resolve();
  expect(api.state()).toBe("video");
  expect(document.body.style.overflow).toBe("");
});

it("uses browser fullscreen when available and exits page-initiated fullscreen first", async () => {
  const api = window.__autoBackupVideo;
  const video = media();
  video.requestFullscreen = vi.fn().mockResolvedValue(undefined);
  api.enter(true);
  expect(video.requestFullscreen).toHaveBeenCalledOnce();
  Object.defineProperty(document,"fullscreenElement",{configurable:true,value:video});
  document.exitFullscreen = vi.fn().mockResolvedValue(undefined);
  try {
    expect(api.exit()).toBe(true);
    expect(document.exitFullscreen).toHaveBeenCalledOnce();
  } finally {
    delete document.fullscreenElement;
    delete document.exitFullscreen;
  }
});

it("falls back on a denied fullscreen request and restores focus after exit", async () => {
  const control = document.createElement("button");
  document.body.append(control);
  control.focus();
  const video = media();
  video.tabIndex = 0;
  video.requestFullscreen = vi.fn().mockRejectedValue(new DOMException("gesture","NotAllowedError"));
  const api = window.__autoBackupVideo;
  api.enter(true);
  await Promise.resolve();
  expect(api.isFullscreen()).toBe(true);
  expect(document.activeElement).toBe(video);
  api.exit();
  expect(document.activeElement).toBe(control);
});

it("fills a same-origin iframe along with the video inside it and restores both", () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const video = frame.contentDocument.createElement("video");
  frame.contentDocument.body.append(video);
  const api = window.__autoBackupVideo;
  expect(api.enter()).toBe(true);
  expect(frame.style.position).toBe("fixed");
  expect(video.style.position).toBe("fixed");
  expect(api.exit()).toBe(true);
  expect(frame.style.position).toBe("");
  expect(video.style.position).toBe("");
});
