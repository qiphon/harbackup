import { invoke } from "./diagnostics";
import { type Bookmark, editLocalBookmarks, parseBookmarks } from "./bookmarkStore";
export { type Bookmark, parseBookmarks, validateUrl } from "./bookmarkStore";

export async function updateBookmarks(action = "list", address = "", title = "", imported: Bookmark[] = [], category = "") {
  category = category.trim().slice(0,32);
  const result = await invoke<Bookmark[] | null>("browser_bookmarks", {action,address,title,imported,category});
  return result != null ? parseBookmarks(result) : editLocalBookmarks(action, address, title, imported, category);
}
