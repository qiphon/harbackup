import worker from './index.mjs';
import assert from 'node:assert/strict';
const apk = "https://example.org/v1.2/autobackup-android-arm64-debug.apk";
const get = (url, range) => worker.fetch(new Request(url, {headers:range ? {Range:range, Authorization:"ignored"} : {}}));
assert.equal((await get(apk)).status,416);
assert.equal((await get(apk,"bytes=1-0")).status,416);
assert.equal((await get(apk+"?proxy=x","bytes=1-2")).status,404);
global.fetch = async (url, {headers}) => {
  assert.ok(url.startsWith("https://github.com/qiphon/autobackup/releases/download/v1.2/"));
  assert.equal(headers.has("Authorization"), false);
  if (url.endsWith(".blocks")) return new Response("{}");
  assert.equal(headers.get("Range"),"bytes=1-2");
  return new Response("ab",{status:206,headers:{"Content-Range":"bytes 1-2/3"}});
};
assert.equal((await get(apk,"bytes=1-2")).headers.get("content-range"),"bytes 1-2/3");
assert.equal((await get(apk+".blocks")).status,200);
global.fetch = async () => new Response("full");
assert.equal((await get(apk,"bytes=1-2")).status,502);
