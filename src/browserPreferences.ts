export type BrowserPreferences = {
  mode: "system" | "mobile" | "desktop" | "custom";
  custom: string;
  color: string;
  size: number;
};
export const defaults: BrowserPreferences = { mode: "system", custom: "", color: "#105442", size: 58 };
export const uaKey = "browser.ua.v1";

export function validatePreferences(raw: BrowserPreferences): BrowserPreferences {
  const { mode, custom, color, size } = raw;
  if (!["system","mobile","desktop","custom"].includes(mode) ||
      typeof custom !== "string" || !/^[ -~]{0,512}$/.test(custom) ||
      (mode === "custom" && !custom.trim()) ||
      typeof color !== "string" || !/^#[a-f0-9]{6}$/i.test(color) ||
      !Number.isInteger(size) || size < 44 || size > 88) throw "浏览器配置无效。";
  return { mode, custom, color, size };
}
export function savedPreferences(): BrowserPreferences | undefined {
  const raw = localStorage.getItem(uaKey);
  if (raw) return validatePreferences({ ...defaults, ...JSON.parse(raw) });
}
export function storePreferences(value: BrowserPreferences) {
  localStorage.setItem(uaKey, JSON.stringify(validatePreferences(value)));
}
