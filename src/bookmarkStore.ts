export type Bookmark = { url: string; title: string; category?: string };
const key = "browser.bookmarks";

export function validateUrl(value: string) {
  const parsed = new URL(value);
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password ||
      ["tauri.localhost","ipc.localhost","asset.localhost"].includes(parsed.hostname)) throw Error();
  return parsed;
}

export function parseBookmarks(list: unknown): Bookmark[] {
  if (!Array.isArray(list)) throw Error();
  return list.map(item => {
    const url = typeof item === "string" ? item : item.url;
    if (typeof url !== "string") throw Error();
    validateUrl(url);
    const category = typeof item.category === "string" ? item.category.trim().slice(0,32) : "";
    return {url, ...(category ? {category} : {}), title: typeof item.title === "string" ? item.title.trim().slice(0,120) : ""};
  });
}

export function browserAddress(value: string, limit = 8192) {
  const input = value.trim();
  const http = /^https?:\/\//i.test(input);
  const hostPort = /^[\w.-]+:\d+(?:[/?#]|$)/.test(input);
  if (!input || /[\s\\\x00-\x1f\x7f]/.test(input) || /^(?:https?:\/\/)?\//i.test(input) ||
      (!http && !hostPort && /^[a-z][a-z0-9+.-]*:/i.test(input))) throw Error();
  const url = validateUrl(http ? input : "https://" + input);
  const host = url.hostname.replace(/\.+$/, "");
  if (!host || ["tauri.localhost", "ipc.localhost", "asset.localhost"].includes(host) ||
      (["localhost", "127.0.0.1", "[::1]"].includes(host) && url.port === "1420") ||
      url.href.length > limit) throw Error();
  return url.href;
}

export function editLocalBookmarks(action = "list", address = "", title = "", imported: Bookmark[] = [], category = "") {
  category = category.trim().slice(0,32);
  const entry = {url:address,title,...(category ? {category} : {})};
  let list = parseBookmarks(JSON.parse(localStorage.getItem(key) || "[]"));
  if (action === "list") return list;
  if (action === "remove") list = list.filter(b => b.url !== address);
  if (action === "rename") list = list.map(b => b.url === address ? entry : b);
  if (action === "add" && !list.some(b => b.url === address)) list.unshift(entry);
  if (action === "merge") {
    const seen = new Set(list.map(b => b.url));
    for (const b of imported) {
      if (!seen.has(b.url)) list.push(b);
      seen.add(b.url);
    }
  }
  localStorage.setItem(key, JSON.stringify(list));
  return list;
}
