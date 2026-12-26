import { browserAddress } from "./bookmarkStore";

const key = "browser.homepage.v1";
export const defaultHomepage = "https://www.baidu.com/";

export function homepageUrl(value: string) {
  return browserAddress(value, 4096);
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
