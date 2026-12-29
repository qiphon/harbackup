// liberika-web 0.3.9 awaits an entire range before handing even a small
// demuxer read to WASM. The loopback server already handles CDN read-ahead.
/** @param {string} source */
export function localPlayerSource(source) {
  const readAhead = "Math.max(length, 2 * 1024 * 1024)";
  if (!source.includes(readAhead)) {
    throw new Error("Review liberika's range reader before upgrading the drive player.");
  }
  return "// AutoBackup: smaller loopback range reads. See LICENSE (MPL-2.0).\n" +
    source.replace(readAhead, "Math.max(length, 128 * 1024)");
}
