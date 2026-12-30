import {
  sanitizeSvgMarkup,
  type Paint,
  type RawElementNode,
  type RGBA,
} from '@web2figma/shared-schema';
import { cssLength, lengthTokens } from './backgroundLayers.js';
import { isVisibleColor, parseCssColor, splitTopLevelCommas } from './colorParser.js';

export interface ParsedClipPath {
  kind: 'polygon' | 'circle' | 'ellipse' | 'inset' | 'path';
  /** Solid black SVG shape at (0..width, 0..height) for Figma `isMask = true` vector masking */
  maskSvg: string;
  /** Builds a colored/gradient-filled standalone SVG vector for leaf `clip-path` shapes */
  buildFilledSvg: (fills: Paint[]) => string;
}

function r2(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

function rgbaToCss(color: RGBA, extraOpacity = 1): string {
  const r = Math.round(Math.max(0, Math.min(1, color.r)) * 255);
  const g = Math.round(Math.max(0, Math.min(1, color.g)) * 255);
  const b = Math.round(Math.max(0, Math.min(1, color.b)) * 255);
  const a = Number(Math.max(0, Math.min(1, color.a * extraOpacity)).toFixed(4));
  return a >= 0.999 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${a})`;
}

/**
 * Resolves a CSS length/percentage/keyword coordinate relative to `refSize`.
 */
function resolveCoord(token: string | undefined, refSize: number, fallback: number): number {
  if (!token) return fallback;
  const t = token.trim().toLowerCase();
  if (t === 'left' || t === 'top') return 0;
  if (t === 'right' || t === 'bottom') return refSize;
  if (t === 'center') return refSize / 2;
  if (/^(calc|min|max|clamp)\(/.test(t)) return cssLength(t, refSize) ?? fallback;
  if (t.endsWith('%')) {
    const pct = parseFloat(t);
    return Number.isFinite(pct) ? (pct / 100) * refSize : fallback;
  }
  if (t.endsWith('px')) {
    const val = parseFloat(t);
    return Number.isFinite(val) ? val : fallback;
  }
  const num = parseFloat(t);
  return Number.isFinite(num) ? num : fallback;
}

function buildSvgWithFills(
  shapeElement: string,
  width: number,
  height: number,
  fills: Paint[],
): string {
  const w = Math.max(1, r2(width));
  const h = Math.max(1, r2(height));

  // Find topmost visible gradient or solid fill
  const visibleFills = fills.filter((f) => f.visible !== false);
  const lastGradient = [...visibleFills]
    .reverse()
    .find((f) => f.type === 'GRADIENT_LINEAR' || f.type === 'GRADIENT_RADIAL');
  const lastSolid = [...visibleFills].reverse().find((f) => f.type === 'SOLID');

  if (lastGradient && lastGradient.type === 'GRADIENT_LINEAR' && lastGradient.gradientStops.length >= 2) {
    // The first row of the transform is the gradient's course over the box.
    const [a, b, c] = lastGradient.gradientTransform[0];
    const gx = a / w, gy = b / h;
    const square = gx * gx + gy * gy || 1;
    const middle = (a + b) / 2 + c;
    const [x1, y1] = [w / 2 - gx * middle / square, h / 2 - gy * middle / square].map(r2);
    const [x2, y2] = [w / 2 + gx * (1 - middle) / square, h / 2 + gy * (1 - middle) / square].map(r2);
    const stopsXml = lastGradient.gradientStops
      .map(
        (s) =>
          `<stop offset="${r2(s.position * 100)}%" stop-color="${rgbaToCss(s.color, lastGradient.opacity ?? 1)}"/>`,
      )
      .join('');
    return sanitizeSvgMarkup(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><defs><linearGradient id="g0" gradientUnits="userSpaceOnUse" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}">${stopsXml}</linearGradient></defs>${shapeElement.replace('FILL_TOKEN', 'url(#g0)')}</svg>`,
    );
  }

  const fillColor =
    lastSolid && lastSolid.type === 'SOLID'
      ? rgbaToCss(lastSolid.color, lastSolid.opacity ?? 1)
      : '#000000';

  return sanitizeSvgMarkup(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${shapeElement.replace('FILL_TOKEN', fillColor)}</svg>`,
  );
}

/** Writes the commands of CSS `shape()` as SVG path data; undefined for one it does not know. */
function shapePath(body: string, w: number, h: number): { d: string; rule: string } | undefined {
  const [head = '', ...commands] = splitTopLevelCommas(body);
  const start = /^(?:(evenodd|nonzero)\s+)?from\s+(.+)$/i.exec(head.trim());
  if (!start) return undefined;
  const points = (text: string) => {
    const tokens = lengthTokens(text.replace(/\bfrom\s+(start|end|origin)\b/gi, ' '));
    if (tokens.length !== 2) return undefined;
    return `${r2(resolveCoord(tokens[0], w, 0))} ${r2(resolveCoord(tokens[1], h, 0))}`;
  };
  const first = points(start[2]!);
  if (!first) return undefined;
  const d = [`M${first}`];
  for (const command of commands) {
    const text = command.trim();
    if (/^close$/i.test(text)) { d.push('Z'); continue; }
    const match = /^(move|line|hline|vline|curve|smooth|arc)\s+(to|by)\s+([\s\S]+)$/i.exec(text);
    if (!match) return undefined;
    const name = match[1]!.toLowerCase();
    const letter = (upper: string) => match[2]!.toLowerCase() === 'by' ? upper.toLowerCase() : upper;
    const [target = '', rest = ''] = match[3]!.split(/\s+(?:with|of)\s+/i);
    if (name === 'hline' || name === 'vline') {
      const size = name === 'hline' ? w : h;
      d.push(`${letter(name === 'hline' ? 'H' : 'V')}${r2(resolveCoord(target, size, 0))}`);
      continue;
    }
    const end = points(target);
    if (!end) return undefined;
    if (name === 'move' || name === 'line') d.push(`${letter(name === 'move' ? 'M' : 'L')}${end}`);
    else if (name === 'arc') {
      const radii = lengthTokens(rest.replace(/\b(cw|ccw|large|small)\b|\brotate\s+\S+/gi, ' '));
      const turn = parseFloat(/\brotate\s+(\S+)/i.exec(rest)?.[1] ?? '0') || 0;
      const reference = Math.hypot(w, h) / Math.SQRT2;
      const rx = r2(resolveCoord(radii[0], radii[1] ? w : reference, 0)), ry = radii[1] ? r2(resolveCoord(radii[1], h, 0)) : rx;
      d.push(`${letter('A')}${rx} ${ry} ${turn} ${/\blarge\b/i.test(rest) ? 1 : 0} ${/(^|\s)cw\b/i.test(rest) ? 1 : 0} ${end}`);
    } else {
      const controls = rest ? rest.split('/').map(points) : [];
      if (controls.includes(undefined) || (name === 'curve' && !controls.length)) return undefined;
      const kind = name === 'curve' ? (controls.length > 1 ? 'C' : 'Q') : (controls.length ? 'S' : 'T');
      d.push(`${letter(kind)}${[...controls, end].join(' ')}`);
    }
  }
  return { d: d.join(''), rule: start[1]?.toLowerCase() ?? 'nonzero' };
}

/** The clip of `clip-path: url(#id)`, from the shapes of that `<clipPath>`. */
export function clipFromShapes(shapes: { markup: string; perBox: boolean }, width: number, height: number): ParsedClipPath {
  const w = Math.max(1, width), h = Math.max(1, height);
  const place = shapes.perBox ? ` transform="scale(${w} ${h})"` : '';
  const shape = `<g fill="FILL_TOKEN"${place}>${shapes.markup}</g>`;
  return {
    kind: 'path',
    maskSvg: buildSvgWithFills(shape, w, h, []),
    buildFilledSvg: (fills) => buildSvgWithFills(shape, w, h, fills),
  };
}

/**
 * Parses standard CSS `clip-path` geometry (`polygon()`, `circle()`, `ellipse()`, `inset()`, `path()`)
 * into an exact Figma-compatible vector SVG alternative (used either as a standalone VECTOR node for leaf
 * shapes like CSS triangles/chevrons/hexagons, or as a Figma `isMask = true` vector mask for clipped images/frames).
 */
export function parseCssClipPath(
  rawClipPath: string | undefined,
  width: number,
  height: number,
): ParsedClipPath | null {
  if (!rawClipPath) return null;
  const trimmed = rawClipPath.trim();
  if (!trimmed || trimmed === 'none') return null;

  const w = Math.max(1, width);
  const h = Math.max(1, height);

  // 1. polygon([evenodd|nonzero,] x1 y1, x2 y2, ...)
  const polyMatch = /^polygon\(\s*([\s\S]+?)\s*\)$/i.exec(trimmed);
  if (polyMatch && polyMatch[1]) {
    const parts = splitTopLevelCommas(polyMatch[1]);
    let fillRule = 'nonzero';
    let startIdx = 0;
    const firstLower = (parts[0] ?? '').trim().toLowerCase();
    if (firstLower === 'evenodd' || firstLower === 'nonzero') {
      fillRule = firstLower;
      startIdx = 1;
    }

    const points: string[] = [];
    for (let i = startIdx; i < parts.length; i++) {
      const coords = lengthTokens(parts[i]!);
      if (coords.length < 2) continue;
      const x = r2(resolveCoord(coords[0], w, 0));
      const y = r2(resolveCoord(coords[1], h, 0));
      points.push(`${x},${y}`);
    }

    if (points.length >= 3) {
      const shape = `<polygon points="${points.join(' ')}" fill-rule="${fillRule}" fill="FILL_TOKEN"/>`;
      return {
        kind: 'polygon',
        maskSvg: buildSvgWithFills(shape, w, h, []),
        buildFilledSvg: (fills) => buildSvgWithFills(shape, w, h, fills),
      };
    }
  }

  // 2. circle([radius] [at cx cy])
  const circleMatch = /^circle\(\s*([\s\S]*?)\s*\)$/i.exec(trimmed);
  if (circleMatch) {
    const body = (circleMatch[1] ?? '').trim();
    const [radPartRaw, posPartRaw] = body.split(/\s+at\s+/i);
    const posTokens = lengthTokens(posPartRaw ?? '');
    const cx = r2(resolveCoord(posTokens[0], w, w / 2));
    const cy = r2(resolveCoord(posTokens[1], h, h / 2));

    const radTok = (radPartRaw ?? '').trim().toLowerCase();
    const refDiag = Math.hypot(w, h) / Math.SQRT2;
    let radius: number;
    if (!radTok || radTok === 'closest-side') {
      radius = Math.min(cx, w - cx, cy, h - cy);
    } else if (radTok === 'farthest-side') {
      radius = Math.max(cx, w - cx, cy, h - cy);
    } else {
      radius = resolveCoord(radTok, refDiag, Math.min(w, h) / 2);
    }
    radius = Math.max(0.5, r2(radius));

    const shape = `<circle cx="${cx}" cy="${cy}" r="${radius}" fill="FILL_TOKEN"/>`;
    return {
      kind: 'circle',
      maskSvg: buildSvgWithFills(shape, w, h, []),
      buildFilledSvg: (fills) => buildSvgWithFills(shape, w, h, fills),
    };
  }

  // 3. ellipse([rx ry] [at cx cy])
  const ellipseMatch = /^ellipse\(\s*([\s\S]*?)\s*\)$/i.exec(trimmed);
  if (ellipseMatch) {
    const body = (ellipseMatch[1] ?? '').trim();
    const [radPartRaw, posPartRaw] = body.split(/\s+at\s+/i);
    const posTokens = lengthTokens(posPartRaw ?? '');
    const cx = r2(resolveCoord(posTokens[0], w, w / 2));
    const cy = r2(resolveCoord(posTokens[1], h, h / 2));
    const radTokens = lengthTokens(radPartRaw ?? '');
    const rx = Math.max(0.5, r2(resolveCoord(radTokens[0], w, w / 2)));
    const ry = Math.max(0.5, r2(resolveCoord(radTokens[1] ?? radTokens[0], h, h / 2)));

    const shape = `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="FILL_TOKEN"/>`;
    return {
      kind: 'ellipse',
      maskSvg: buildSvgWithFills(shape, w, h, []),
      buildFilledSvg: (fills) => buildSvgWithFills(shape, w, h, fills),
    };
  }

  // 4. inset(top [right [bottom [left]]] [round r])
  const insetMatch = /^inset\(\s*([\s\S]+?)\s*\)$/i.exec(trimmed);
  if (insetMatch && insetMatch[1]) {
    const [boxPartRaw, roundPartRaw] = insetMatch[1].split(/\s+round\s+/i);
    const boxTokens = lengthTokens(boxPartRaw ?? '');
    if (boxTokens.length >= 1) {
      const top = resolveCoord(boxTokens[0], h, 0);
      const right = resolveCoord(boxTokens[1] ?? boxTokens[0], w, 0);
      const bottom = resolveCoord(boxTokens[2] ?? boxTokens[0], h, 0);
      const left = resolveCoord(boxTokens[3] ?? boxTokens[1] ?? boxTokens[0], w, 0);
      const rxVal = roundPartRaw ? resolveCoord(roundPartRaw.trim().split(/\s+/)[0], Math.min(w, h), 0) : 0;
      const rw = Math.max(0.5, r2(w - left - right));
      const rh = Math.max(0.5, r2(h - top - bottom));
      const radAttr = rxVal > 0 ? ` rx="${r2(rxVal)}" ry="${r2(rxVal)}"` : '';
      const shape = `<rect x="${r2(left)}" y="${r2(top)}" width="${rw}" height="${rh}"${radAttr} fill="FILL_TOKEN"/>`;
      return {
        kind: 'inset',
        maskSvg: buildSvgWithFills(shape, w, h, []),
        buildFilledSvg: (fills) => buildSvgWithFills(shape, w, h, fills),
      };
    }
  }

  // 5. shape(from x y, curve to x y with cx cy, ...)
  const shapeMatch = /^shape\(\s*([\s\S]+?)\s*\)$/i.exec(trimmed);
  const outline = shapeMatch && shapePath(shapeMatch[1]!, w, h);
  if (outline) {
    const shape = `<path d="${outline.d}" fill-rule="${outline.rule}" fill="FILL_TOKEN"/>`;
    return {
      kind: 'path',
      maskSvg: buildSvgWithFills(shape, w, h, []),
      buildFilledSvg: (fills) => buildSvgWithFills(shape, w, h, fills),
    };
  }

  // 6. path("M ...")
  const pathMatch = /^path\(\s*(?:(?:evenodd|nonzero)\s*,\s*)?["']([^"']+)["']\s*\)$/i.exec(trimmed);
  if (pathMatch && pathMatch[1]) {
    const d = pathMatch[1].trim();
    if (d.length > 0) {
      const shape = `<path d="${d.replace(/"/g, '')}" fill="FILL_TOKEN"/>`;
      return {
        kind: 'path',
        maskSvg: buildSvgWithFills(shape, w, h, []),
        buildFilledSvg: (fills) => buildSvgWithFills(shape, w, h, fills),
      };
    }
  }

  return null;
}

/**
 * Detects classic CSS border triangles (`width: 0; height: 0` with 1 colored border side + 2 transparent
 * adjacent border sides) and generates an exact crisp Figma-compatible SVG triangle vector!
 */
export function detectCssBorderTriangle(raw: RawElementNode): string | null {
  if (raw.children.length > 0 || raw.text?.trim()) return null;
  if (isVisibleColor(parseCssColor(raw.visual.backgroundColor))) return null;

  const { borderTop, borderRight, borderBottom, borderLeft } = raw.visual;
  const tw = borderTop.style !== 'none' && borderTop.style !== 'hidden' ? borderTop.width : 0;
  const rw = borderRight.style !== 'none' && borderRight.style !== 'hidden' ? borderRight.width : 0;
  const bw = borderBottom.style !== 'none' && borderBottom.style !== 'hidden' ? borderBottom.width : 0;
  const lw = borderLeft.style !== 'none' && borderLeft.style !== 'hidden' ? borderLeft.width : 0;

  const w = raw.geometry.width;
  const h = raw.geometry.height;
  if (w < 2 || h < 2) return null;

  // Inner content box must be ~0x0 (total box equals sum of opposite borders)
  if (Math.abs(w - (lw + rw)) > 1.5 || Math.abs(h - (tw + bw)) > 1.5) return null;

  const topC = tw > 0 ? parseCssColor(borderTop.color) : null;
  const rightC = rw > 0 ? parseCssColor(borderRight.color) : null;
  const bottomC = bw > 0 ? parseCssColor(borderBottom.color) : null;
  const leftC = lw > 0 ? parseCssColor(borderLeft.color) : null;

  const visibleCount = [topC, rightC, bottomC, leftC].filter(isVisibleColor).length;
  if (visibleCount !== 1) return null;

  let points = '';
  let color: RGBA | null = null;

  if (isVisibleColor(topC) && lw > 0 && rw > 0) {
    // Downward-pointing triangle (border-top colored)
    points = `0,0 ${r2(w)},0 ${r2(lw)},${r2(tw)}`;
    color = topC;
  } else if (isVisibleColor(bottomC) && lw > 0 && rw > 0) {
    // Upward-pointing triangle (border-bottom colored)
    points = `0,${r2(h)} ${r2(w)},${r2(h)} ${r2(lw)},${r2(h - bw)}`;
    color = bottomC;
  } else if (isVisibleColor(leftC) && tw > 0 && bw > 0) {
    // Right-pointing triangle (border-left colored)
    points = `0,0 0,${r2(h)} ${r2(lw)},${r2(tw)}`;
    color = leftC;
  } else if (isVisibleColor(rightC) && tw > 0 && bw > 0) {
    // Left-pointing triangle (border-right colored)
    points = `${r2(w)},0 ${r2(w)},${r2(h)} ${r2(w - rw)},${r2(tw)}`;
    color = rightC;
  }

  if (!points || !color) return null;

  return sanitizeSvgMarkup(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${r2(w)}" height="${r2(h)}" viewBox="0 0 ${r2(w)} ${r2(h)}"><polygon points="${points}" fill="${rgbaToCss(color)}"/></svg>`,
  );
}
