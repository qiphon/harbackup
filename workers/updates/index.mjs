export default {
  async fetch(request) {
    const { pathname, search } = new URL(request.url);
    const valid = /^\/v[\w.-]+\/autobackup-android-arm64-(debug|preview)\.apk(\.blocks)?$/;
    if (request.method !== "GET" || search || !valid.test(pathname))
      return new Response(null, { status: 404 });
    const headers = new Headers({ "Accept-Encoding": "identity", "User-Agent": "AutoBackup-Updates" });
    const index = pathname.endsWith(".blocks");
    if (!index) {
      const range = request.headers.get("Range") || "";
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (!match || +match[2] < +match[1] || +match[2] - +match[1] >= 8388608)
        return new Response(null, { status: 416 });
      headers.set("Range", range);
    }
    const upstream = await fetch("https://github.com/qiphon/autobackup/releases/download" + pathname,
      { headers, redirect: "follow" });
    if (upstream.status !== (index ? 200 : 206)) {
      await upstream.body?.cancel();
      return new Response(null, { status: 502 });
    }
    const output = new Headers();
    for (const key of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"]) {
      const value = upstream.headers.get(key);
      if (value) output.set(key, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers: output });
  }
};
