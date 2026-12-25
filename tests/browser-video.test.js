// @vitest-environment jsdom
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
