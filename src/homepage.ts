import { validateUrl } from "./bookmarks";

const key = "browser.homepage.v1";
export const defaultHomepage = "https://www.baidu.com/";

export function homepageUrl(value: string) {
  const input = value.trim();
  if (!input || /[\s\\]/.test(input) || (/^[a-z][a-z0-9+.-]*:/i.test(input) &&
      !/^https?:\/\//i.test(input) && !/^[\w.-]+:\d+(?:[/?#]|$)/.test(input))) throw Error();
  const url = validateUrl(/^https?:\/\//i.test(input) ? input : "https://" + input);
  const host = url.hostname.replace(/\.+$/, "");
  if (!host || ["tauri.localhost", "ipc.localhost", "asset.localhost"].includes(host) ||
      (["localhost", "127.0.0.1", "[::1]"].includes(host) && url.port === "1420") ||
      url.href.length > 4096) throw Error();
  return url.href;
}

export function savedHomepage(): string | undefined {
  try {
    const saved = localStorage.getItem(key);
    return saved ? homepageUrl(saved) : undefined;
  } catch { return undefined; }
}

export function saveHomepage(value: string) {
  const url = homepageUrl(value);
  localStorage.setItem(key, url);
  window.dispatchEvent(new Event("homepage-changed"));
}
