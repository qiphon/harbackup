export type Scope = "files" | "folder" | "images" | "videos";
export type ProfileResult = {
  done: boolean;
  folder: string;
  scopes?: Scope[];
  mode?: "images" | "videos" | "both" | "off";
  hasLogin?: boolean;
  remembered?: boolean;
};

const scopeKey = "autobackup.manual-scopes";
export function readScopes(): Scope[] | undefined {
  try {
    const stored = JSON.parse(localStorage.getItem(scopeKey) ?? "null");
    if (Array.isArray(stored) && stored.every(v => ["files","folder","images","videos"].includes(v))) {
      return [...new Set<Scope>(stored)];
    }
  } catch { /* Fall back to manual file selection. */ }
}
export function saveScopes(scopes: Scope[]) {
  localStorage.setItem(scopeKey, JSON.stringify(scopes));
}
