import { invoke } from "./diagnostics";

export type InputEvent =
  | { type: "move" | "scroll"; dx: number; dy: number }
  | { type: "point"; x: number; y: number }
  | { type: "button"; button: number; down: boolean }
  | { type: "key"; code: string; down: boolean; mods?: number; swap: boolean }
  | { type: "text"; text: string }
  | { type: "action"; name: string }
  | { type: "reset" };

// Keep a single request in flight. Combining only consecutive motion samples
// preserves the order of clicks, drags and keystrokes even on a slow link.
export function inputChannel(link: string, fail: (message: string) => void) {
  const pending: InputEvent[] = [];
  let sending = false;
  let stopped = false;
  let resetSent = false;

  async function flush() {
    if (sending) return;
    sending = true;
    try {
      do {
        // The encrypted packet is capped at 16 KiB. Text can expand to
        // six times its UTF-8 size when JSON escapes control characters.
        const index = pending.findIndex(event => event.type === "text");
        const count = index < 0 ? 64 : Math.min(64, index || 1);
        await invoke("input_send", { link, events: pending.splice(0, count) });
      } while (pending.length);
    } catch (error) {
      pending.length = 0;
      if (!stopped) fail(typeof error === "string" ? error : "键鼠控制已中断，请检查对方授权。");
    } finally {
      sending = false;
    }
  }

  const heartbeat = setInterval(flush, 700);
  function send(event: InputEvent) {
    if (stopped || (resetSent && event.type === "reset")) return;
    resetSent = event.type === "reset";
    const last = pending[pending.length - 1];
    if (event.type === "reset") pending.length = 0;
    if (event.type === "point" && last?.type === "point") {
      pending.pop();
    } else if ((event.type === "move" || event.type === "scroll") && last?.type === event.type) {
      const limit = event.type === "move" ? 8192 : 100;
      const dx = last.dx + event.dx, dy = last.dy + event.dy;
      if (Math.abs(dx) <= limit && Math.abs(dy) <= limit) {
        last.dx = dx;
        last.dy = dy;
        return;
      }
    }
    if (pending.length >= 128) {
      fail("网络响应较慢，已停止控制。");
      return;
    }
    pending.push(event);
    void flush();
  }

  return {
    send,
    stop() {
      clearInterval(heartbeat);
      send({ type: "reset" });
      stopped = true;
    },
  };
}

// Slice by Unicode scalar, never between the halves of a surrogate pair.
export function* textChunks(value: string) {
  let chunk = "", size = 0;
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    const width = code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
    if (size + width > 1024) {
      yield chunk;
      chunk = "";
      size = 0;
    }
    chunk += ch;
    size += width;
  }
  if (chunk) yield chunk;
}
