import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { expect, it } from "vitest";

const script = readFileSync(new URL("../src-tauri/src/desktop-viewport.js", import.meta.url), "utf8");

it("桌面布局允许缩放，网页更新或移除视口后仍保持宽屏", async () => {
  const { window } = new JSDOM('<meta name="viewport" content="width=device-width,user-scalable=no">', {
    runScripts: "outside-only",
  });
  try {
    window.eval(script);
    const viewport = () => window.document.head.querySelector('meta[name="viewport"]');
    const expected = "width=1280, user-scalable=yes, maximum-scale=10";
    expect(viewport().content).toBe(expected);
    viewport().content = "width=device-width, maximum-scale=1";
    await Promise.resolve();
    expect(viewport().content).toBe(expected);
    viewport().remove();
    await Promise.resolve();
    expect(viewport().content).toBe(expected);
  } finally {
    window.close();
  }
});
