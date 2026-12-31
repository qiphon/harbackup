import { isPhoto } from "./photo";
import { isDriveText } from "./driveText";

export function previewKind(name: string) {
  if (isPhoto(name)) return "photo";
  if (isDriveText(name)) return "text";
  if (/\.(mp3|m4a|aac|wav|flac|ogg|oga|opus|weba)$/i.test(name.trimEnd())) return "audio";
  return /\.(mp4|m4v|webm|mov|ogv|mkv|3gp)$/i.test(name.trimEnd()) ? "video" : "file";
}

const key = (video: boolean) => "autobackup.drive." + (video ? "video" : "photo") + "Quality";

export function preference(video: boolean) {
  try {
    const value = localStorage.getItem(key(video));
    if (value && (value === "original" || (video ? value === "480" || value === "720" : value === "thumbnail"))) return value;
  } catch { /* Some WebViews disable local storage. */ }
  return "auto";
}
export function savePreference(video: boolean, mode: string) {
  try { localStorage.setItem(key(video), mode); } catch { /* Keep the in-memory selection. */ }
}
export function rendition(video: boolean, mode: string, size: number) {
  if (mode !== "auto") return mode;
  if (video) return size >= 8 * 1024 * 1024 ? "480" : "original";
  return size >= 256 * 1024 ? "thumbnail" : "original";
}
