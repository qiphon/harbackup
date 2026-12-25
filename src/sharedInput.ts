import { ref, watch, type Ref } from "vue";
import { invoke } from "./diagnostics";

// Only links authenticated by a saved local pairing appear here. A null
// value is a trusted device without a remembered input grant.
export type InputPreference =
  | {mode:"send" | "receive"; keyboard:boolean; clipboard:boolean}
  | {mode:"typing"; clipboard:boolean}
  | {mode:"clipboard"};
export type InputPreferences = Record<string, InputPreference | null>;

export function useSharedInput(selected: Ref<string>, platform: Ref<string>, stop: (msg:string)=>void, onStroke?: () => void) {
  const keyboard = ref(false);
  const clips = ref(false);
  const clipError = ref("");
  let timer: ReturnType<typeof setTimeout>;
  let generation = 0;
  const starting = ref(false);
  const strokes: { key: string; primary: boolean; shift: boolean; alt: boolean; ctrl: boolean; physical: boolean }[] = [];
  function endClips() {
    generation++;
    clearTimeout(timer);
    if (clips.value) void invoke("clip_lease", { stop: true }).catch(() => {});
    clips.value = false;
  }
  function reset(keepClipboard = false) {
    if (!keepClipboard) endClips();
    keyboard.value = false;
    strokes.length = 0;
  }
  watch(selected, () => { reset(); clipError.value = ""; });
  async function toggleClips() {
    clipError.value = "";
    if (clips.value) return endClips();
    if (!selected.value || starting.value) return;
    starting.value = true;
    const id = ++generation;
    clips.value = true;
    function failed() {
      if (generation !== id) return;
      endClips();
      clipError.value = "剪贴板同步已停止。请检查两端是否已开启同步及系统剪贴板权限。";
    }
    async function renew() {
      if (id !== generation) return;
      try {
        if (!await invoke("clip_lease", { stop:false })) return failed();
        if (id === generation) timer = setTimeout(renew, 500);
      } catch { failed(); }
    }
    try {
      await invoke("clip_start", {link:selected.value});
      if (id === generation) await renew();
      else if (!clips.value) void invoke("clip_lease", {stop:true}).catch(() => {});
    } catch { failed(); } finally { starting.value = false; }
  }
  function enqueue(key: string, e?: KeyboardEvent) {
    if (!keyboard.value) return;
    if (strokes.length >= 128) return stop("输入积压，已停止控制。");
    const mac = platform.value === "macos";
    strokes.push({key, physical: !!e, primary: !!(mac ? e?.metaKey : e?.ctrlKey), ctrl: mac && !!e?.ctrlKey,
      alt: !!e?.altKey, shift: !!e?.shiftKey});
    onStroke?.();
  }
  function forwardKey(e: KeyboardEvent) {
    if (!keyboard.value || e.isComposing || e.key === "Dead") return;
    const shortcut = e.ctrlKey || e.metaKey || e.altKey;
    const named = /^(Enter|Tab|Delete|Backspace|Arrow(Left|Right|Up|Down)|Home|End|PageUp|PageDown|F([1-9]|1[0-2]))$/;
    let key = e.key;
    // WebView can report Process/229 or a control character for Ctrl/Command chords.
    // Never infer uncommitted IME letters from physical key codes.
    if (shortcut && /^Key[A-Z]$/.test(e.code) && !e.getModifierState("AltGraph")) {
      key = e.code.slice(3).toLowerCase();
    } else if (key === "Unidentified" || !key) {
      if (named.test(e.code)) key = e.code;
      else if (e.code === "NumpadEnter") key = "Enter";
      else if (e.code === "Space" && e.keyCode !== 229) key = " ";
    }
    if (!named.test(key) && (Array.from(key || "").length !== 1 || /[\x00-\x1f\x7f]/.test(key))) return;
    if (e.keyCode === 229 && !shortcut && !named.test(key)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    enqueue(key, e.getModifierState("AltGraph") ? undefined : e);
  }
  function insertText(event: InputEvent) {
    if (event.isComposing || !event.cancelable) return;
    const mapped: Record<string, string> = {
      deleteContentBackward: "Backspace", deleteContentForward: "Delete",
      insertLineBreak: "Enter", insertParagraph: "Enter"
    };
    const key = mapped[event.inputType];
    if (!key && event.inputType !== "insertText") return;
    event.preventDefault();
    if (key) enqueue(key);
    else commit(event.data);
  }
  function commit(text: string | null) {
    for (const key of text || "") {
      if (key === "\n") enqueue("Enter");
      else if (key === "\t") enqueue("Tab");
      else if (!/[\x00-\x1f\x7f]/.test(key)) enqueue(key);
    }
  }
  function inputFallback(event: Event) {
    const e = event as InputEvent;
    if (e.isComposing || e.inputType === "insertCompositionText") return;
    const field = e.target as HTMLTextAreaElement;
    if (e.inputType === "insertText" || !e.inputType) commit(e.data || field.value);
    field.value = "";
  }
  function composed(event: CompositionEvent) {
    commit(event.data);
    (event.target as HTMLTextAreaElement).value = "";
  }
  return {keyboard, starting, clips, clipError, strokes, toggleClips, reset, forwardKey, insertText, inputFallback, composed};
}
