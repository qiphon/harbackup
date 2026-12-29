import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../src/App.vue", import.meta.url), "utf8");
const functions = stripTypeScriptTypes(source.slice(source.indexOf("async function manualBackup("), source.indexOf("function saveBackupFolder(")));
const item = { title: "文档", category: "工作", url: "https://example.org/docs" };

function setup() {
  const calls = [];
  const ctx = {
    status: { value: "connected" }, backupRunning: { value: false }, backupRequested: false,
    backupPath: {}, backupError: {}, savedBackupFolder: { value: "AutoBackup" },
    savedPreferences: () => undefined, saveBackupFolder() { return true; }, savedHomepage: () => "https://example.org/",
    updateBookmarks: async () => [item],
    invoke: async (cmd, args) => { calls.push([cmd, args]); return "ok"; },
  };
  runInNewContext(functions, ctx);
  return { ctx, calls };
}

test("manual and automatic backups always include categorized bookmarks and homepage", async () => {
  assert.doesNotMatch(source, /include-bookmarks|includeBookmarks/);
  const { ctx, calls } = setup();
  await ctx.manualBackup();
  await ctx.backupConfiguration();
  assert.equal(calls.length, 2);
  for (const [cmd, args] of calls) {
    assert.equal(cmd, "backup_configuration");
    assert.deepEqual(args.bookmarks, [item]);
    assert.equal(args.homepage, "https://example.org/");
  }
});

test("queued backup reads latest bookmarks including an empty list", async () => {
  const { ctx, calls } = setup();
  const first = ctx.backupConfiguration();
  ctx.updateBookmarks = async () => [];
  await ctx.backupConfiguration();
  await first;
  assert.deepEqual(calls.map(([, args]) => args.bookmarks), [[item], []]);
});

test("failed bookmark reads prevent incomplete uploads", async () => {
  const { ctx, calls } = setup();
  ctx.updateBookmarks = async () => { throw Error(); };
  await ctx.manualBackup();
  assert.equal(calls.length, 0);
  assert.ok(ctx.backupError.value);
});
