import type { InputEvent } from "./inputChannel";

type Point = { x: number; y: number };

// A touch gesture ends only after the last finger lifts. A cancelled gesture
// never generates a click, even if the remaining fingers lift normally.
export function trackpad(
  send: (event: InputEvent) => void,
  speed: () => number,
  reverse: () => boolean,
  tapEnabled: () => boolean,
) {
  const touches = new Map<number, Point>();
  let started = 0, count = 0, moved = false;
  let hold: ReturnType<typeof setTimeout> | undefined;
  let x = 0, y = 0, sx = 0, sy = 0;

  function click(button: number) {
    send({ type: "button", button, down: true });
    send({ type: "button", button, down: false });
  }

  function move(dx: number, dy: number, gain = 1) {
    if (!Number.isFinite(dx + dy)) return;
    x += dx * speed() * gain;
    y += dy * speed() * gain;
    const mx = Math.trunc(x), my = Math.trunc(y);
    x -= mx;
    y -= my;
    if (mx || my) send({ type: "move", dx: clamp(mx, 8192), dy: clamp(my, 8192) });
  }

  function scroll(dx: number, dy: number) {
    if (!Number.isFinite(dx + dy)) return;
    sx += dx * (reverse() ? -1 : 1);
    sy += dy * (reverse() ? -1 : 1);
    const wx = Math.trunc(sx), wy = Math.trunc(sy);
    sx -= wx;
    sy -= wy;
    if (wx || wy) send({ type: "scroll", dx: clamp(wx, 100), dy: clamp(wy, 100) });
  }

  function touch(e: PointerEvent) {
    const { pointerId: id, clientX, clientY } = e;
    const pt = { x: clientX, y: clientY };
    if (e.type === "pointerdown") {
      clearTimeout(hold);
      touches.set(id, pt);
      count = Math.max(count, touches.size);
      if (touches.size <= 2) started = performance.now();
      if (count === 1) {
        hold = setTimeout(() => {
          moved = true;
          click(2);
        }, 550);
      }
      return;
    }
    const prev = touches.get(id);
    if (!prev) return;
    if (e.type === "pointermove") {
      const dx = clientX - prev.x, dy = clientY - prev.y;
      const distance = Math.hypot(dx, dy);
      if (count === 1) {
        if (!moved && distance <= 8) return;
        move(dx, dy, 1 + Math.min(distance / 30, 1));
      } else {
        if (touches.size < 2 || distance < 2) return;
        scroll(-dx / 80, -dy / 80);
      }
      clearTimeout(hold);
      touches.set(id, pt);
      moved = true;
      return;
    }
    touches.delete(id);
    clearTimeout(hold);
    if (e.type !== "pointerup") moved = true;
    if (touches.size) return;
    const elapsed = performance.now() - started;
    if (!moved && elapsed < (count === 1 ? 300 : 350)) {
      if (count > 1) click(count === 2 ? 2 : 1);
      else if (tapEnabled()) click(0);
    }
    moved = false;
    count = 0;
  }

  function clear() {
    clearTimeout(hold);
    touches.clear();
    count = x = y = sx = sy = 0;
    moved = false;
  }

  return { move, scroll, touch, clear, click };
}

function clamp(value: number, limit: number) {
  return Math.max(-limit, Math.min(limit, value));
}
