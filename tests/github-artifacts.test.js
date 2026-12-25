import { expect, it } from "vitest";
import { JSDOM } from "jsdom";
import script from "../src-tauri/src/github-artifacts.js?raw";

const path = "/owner/repo/actions/runs/123";
const digest = "a".repeat(64);
function page({ visible = true, host = "github.com", signedIn = false, hash = digest } = {}) {
  const label = signedIn ? `<a target="_blank" href="${path}/artifacts/42">Android debug</a>`
    : '<span class="text-bold">Android debug</span>';
  const dom = new JSDOM(`<meta name="octolytics-dimension-repository_public" content="${visible}">
    <meta name="octolytics-dimension-repository_nwo" content="owner/repo">
    <table id="artifacts" data-url="${path}/artifacts_partial">
    <tr data-artifact-id="42"><td>${label}</td><td><code id="artifact-42-hash">sha256:${hash}</code></td></tr></table>`,
    {url: "https://" + host + path, runScripts: "outside-only", pretendToBeVisual: true});
  dom.window.eval(script);
  return dom.window;
}

it("adds one verified public download and handles GitHub replacing the table", async () => {
  const win = page();
  try {
    win.eval(script);
    const doc = win.document;
    expect(doc.querySelectorAll("a")).toHaveLength(1);
    expect(doc.querySelector("a").href).toBe(
      "https://nightly.link/owner/repo/actions/artifacts/42.zip#ab-sha256=" + digest + "&name=Android%20debug.zip");
    doc.querySelector("td").innerHTML = '<span class="text-bold">Second</span>';
    await new Promise(resolve => win.setTimeout(resolve, 60));
    expect(doc.querySelector("a").href).toContain("name=Second.zip");
  } finally { win.close(); }
});

it("preserves GitHub's authenticated link for private repositories", () => {
  const win = page({visible:false, signedIn:true});
  const link = win.document.querySelector("a");
  expect(link.href).toBe("https://github.com" + path + "/artifacts/42#ab-sha256=" + digest + "&name=Android%20debug.zip");
  expect(link.target).toBe("_self");
  win.close();
});

it("never generates mirror links on private, unrelated or unverified pages", () => {
  for (const options of [{visible:false}, {host:"github.com.invalid"}, {hash:"invalid"}]) {
    const win = page(options);
    expect(win.document.querySelector("a")).toBeNull();
    win.close();
  }
});
