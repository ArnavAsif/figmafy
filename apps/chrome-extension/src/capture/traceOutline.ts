/** Outlines of a drawn alpha mask, so text no font file can be read for still pastes as vectors. */
export interface Point { x: number; y: number }

// Segments per cell, from edge to edge (0 top, 1 right, 2 bottom, 3 left),
// with the ink on the left. Bits: 1 top-left, 2 top-right, 4 bottom-right, 8 bottom-left.
const CELLS: ReadonlyArray<ReadonlyArray<readonly [number, number]>> = [
  [], [[3, 0]], [[0, 1]], [[3, 1]], [[1, 2]], [[3, 0], [1, 2]], [[0, 2]], [[3, 2]],
  [[2, 3]], [[2, 0]], [[0, 1], [2, 3]], [[2, 1]], [[1, 3]], [[1, 0]], [[0, 3]], [],
];

/** Marching squares at half coverage; edge points are interpolated from the anti-aliasing. */
export function traceMask(alpha: (x: number, y: number) => number, width: number, height: number): Point[][] {
  const next = new Map<number, number>();
  const stride = width + 1;
  const edge = (x: number, y: number, side: number) =>
    side === 0 ? (y * stride + x) * 2 : side === 2 ? ((y + 1) * stride + x) * 2
      : side === 3 ? (y * stride + x) * 2 + 1 : (y * stride + x + 1) * 2 + 1;
  for (let y = 0; y < height - 1; y++) {
    let left = (alpha(0, y) >= 128 ? 1 : 0) | (alpha(0, y + 1) >= 128 ? 8 : 0);
    for (let x = 0; x < width - 1; x++) {
      const right = (alpha(x + 1, y) >= 128 ? 2 : 0) | (alpha(x + 1, y + 1) >= 128 ? 4 : 0);
      for (const [from, to] of CELLS[left | right]!) next.set(edge(x, y, from), edge(x, y, to));
      left = (right & 2 ? 1 : 0) | (right & 4 ? 8 : 0);
    }
  }
  const point = (key: number): Point => {
    const vertical = key % 2 === 1;
    const cell = (key - (vertical ? 1 : 0)) / 2;
    const x = cell % stride, y = (cell - x) / stride;
    const a = alpha(x, y), b = vertical ? alpha(x, y + 1) : alpha(x + 1, y);
    const t = a === b ? 0.5 : (127.5 - a) / (b - a);
    return vertical ? { x, y: y + t } : { x: x + t, y };
  };
  const loops: Point[][] = [];
  while (next.size) {
    const loop: Point[] = [];
    let key: number | undefined = next.keys().next().value;
    while (key !== undefined && next.has(key)) {
      loop.push(point(key));
      const to: number = next.get(key)!;
      next.delete(key);
      key = to;
    }
    if (loop.length > 2) loops.push(loop);
  }
  return loops;
}

/** Drops points closer than `tolerance` to the line through their neighbours (Douglas-Peucker). */
export function simplifyLoop(loop: readonly Point[], tolerance: number): Point[] {
  let far = 0, best = -1;
  loop.forEach((p, i) => {
    const d = (p.x - loop[0]!.x) ** 2 + (p.y - loop[0]!.y) ** 2;
    if (d > best) { best = d; far = i; }
  });
  const points = [...loop, loop[0]!];
  const keep = new Uint8Array(points.length);
  keep[0] = keep[far] = 1;
  const stack: Array<[number, number]> = [[0, far], [far, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const p = points[a]!, q = points[b]!;
    const dx = q.x - p.x, dy = q.y - p.y, length = Math.hypot(dx, dy);
    let max = tolerance, at = -1;
    for (let i = a + 1; i < b; i++) {
      const r = points[i]!;
      const d = length ? Math.abs(dx * (r.y - p.y) - dy * (r.x - p.x)) / length : Math.hypot(r.x - p.x, r.y - p.y);
      if (d > max) { max = d; at = i; }
    }
    if (at >= 0) { keep[at] = 1; stack.push([a, at], [at, b]); }
  }
  return points.filter((_, i) => keep[i] && i < points.length - 1);
}
