// All coordinates use the global cursor's units, including negative origins.
export type Display = [left: number, top: number, width: number, height: number, scale: number];
export type Sample = { x: number; y: number; displays: Display[] };

function contains([left, top, w, h]: Display, x: number, y: number) {
  return x >= left && x < left + w && y >= top && y < top + h;
}

export function crossing({ x, y, displays }: Sample, vertical: boolean, forward: boolean) {
  // macOS can report the exclusive lower boundary, including at a corner.
  // Prefer the actual monitor at an internal seam before clamping either axis.
  const display = displays.find(d => contains(d, x, y)) ??
    displays.find(([left, top, w, h]) => x >= left && x <= left + w && y >= top && y <= top + h);
  if (!display) return;
  const [left, top, w, h, scale] = display;
  const along = vertical ? y - top : x - left;
  const across = vertical ? x - left : y - top;
  const span = vertical ? h : w;
  const distance = forward ? span - 1 - along : along;
  const boundary = (vertical ? top : left) + (forward ? span : -1);
  const internal = displays.some(d => d !== display &&
    contains(d, vertical ? Math.min(x, left + w - 1) : boundary, vertical ? boundary : Math.min(y, top + h - 1)));
  return {
    display,
    interior: distance > 8 * scale,
    hit: !internal && distance >= -1 && distance <= Math.ceil(2 * scale),
    offset: Math.round(65535 * Math.min(1, across / Math.max(1, (vertical ? w : h) - 1))),
  };
}

export function returnPoint([left, top, w, h, scale]: Display, vertical: boolean, forward: boolean, offset: number) {
  const inset = Math.min(16 * scale, Math.floor((vertical ? h : w) / 2));
  const along = forward ? (vertical ? h : w) - 1 - inset : inset;
  const across = Math.round(offset / 65535 * ((vertical ? w : h) - 1));
  return [left + (vertical ? across : along), top + (vertical ? along : across)];
}
