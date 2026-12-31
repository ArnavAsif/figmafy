import { parseSVGViewBoxValue, parseVectorPathData } from '@open-pencil/scene-graph/parse-path';
import type { VectorNetwork } from '@open-pencil/scene-graph';
import svgpath from 'svgpath';
import { parseCssColor } from '@web2figma/converter';
import { sanitizeSvgMarkup, type DesignNode, type RGBA } from '@web2figma/shared-schema';

export interface SvgShape {
  name: string;
  network: Uint8Array;
  fill: RGBA | null;
  stroke: RGBA | null;
  weight: number;
  cap: 'NONE' | 'ROUND' | 'SQUARE';
  join: 'MITER' | 'BEVEL' | 'ROUND';
  opacity: number;
}

// A Figma vector network is a little-endian table of vertices, cubic segments
// and filled regions. Style index zero inherits paints from the vector layer.
function encodeNetwork({ vertices, segments, regions }: VectorNetwork) {
  let words = 3 + vertices.length * 3 + segments.length * 7;
  for (const { loops } of regions) {
    words += 2;
    for (const loop of loops) words += 1 + loop.length;
  }
  const bytes = new Uint8Array(words * 4);
  const view = new DataView(bytes.buffer);
  let pos = 0;
  const uint = (n: number) => { view.setUint32(pos, n, true); pos += 4; };
  const point = ({ x, y }: { x: number; y: number }) => {
    if (!Number.isFinite(Math.fround(x)) || !Number.isFinite(Math.fround(y))) throw new Error('Bad point');
    view.setFloat32(pos, x, true);
    view.setFloat32(pos + 4, y, true);
    pos += 8;
  };
  uint(vertices.length);
  uint(segments.length);
  uint(regions.length);
  for (const vertex of vertices) {
    uint(0);
    point(vertex);
  }
  for (const segment of segments) {
    uint(0);
    uint(segment.start);
    point(segment.tangentStart);
    uint(segment.end);
    point(segment.tangentEnd);
  }
  for (const { windingRule, loops } of regions) {
    uint(windingRule === 'NONZERO' ? 1 : 0);
    uint(loops.length);
    for (const loop of loops) {
      uint(loop.length);
      loop.forEach(uint);
    }
  }
  return bytes;
}

function length(value: string | null, fallback = 0) {
  if (!value) return fallback;
  const n = Number(value.replace(/px$/, ''));
  if (!Number.isFinite(n)) throw new Error('Unsupported SVG length');
  return n;
}

function pathData(el: Element) {
  const attr = (key: string) => length(el.getAttribute(key));
  switch (el.localName) {
    case 'path': return el.getAttribute('d');
    case 'line': return `M${attr('x1')} ${attr('y1')}L${attr('x2')} ${attr('y2')}`;
    case 'polyline':
    case 'polygon': return 'M' + el.getAttribute('points') + (el.localName === 'polygon' ? 'Z' : '');
    case 'circle':
    case 'ellipse': {
      const x = attr('cx'), y = attr('cy');
      const rx = el.localName === 'circle' ? attr('r') : attr('rx');
      const ry = el.localName === 'circle' ? rx : attr('ry');
      return `M${x - rx} ${y}a${rx} ${ry} 0 1 0 ${2 * rx} 0a${rx} ${ry} 0 1 0 ${-2 * rx} 0Z`;
    }
    case 'rect': {
      const x = attr('x'), y = attr('y'), w = attr('width'), h = attr('height');
      const rx = Math.min(w / 2, length(el.getAttribute('rx'), attr('ry')));
      const ry = Math.min(h / 2, length(el.getAttribute('ry'), attr('rx')));
      if (!rx || !ry) return `M${x} ${y}h${w}v${h}h${-w}Z`;
      const arc = `A${rx} ${ry} 0 0 1 `;
      return `M${x + rx} ${y}H${x + w - rx}${arc}${x + w} ${y + ry}V${y + h - ry}${arc}${x + w - rx} ${y + h}H${x + rx}${arc}${x} ${y + h - ry}V${y + ry}${arc}${x + rx} ${y}Z`;
    }
    default: return null;
  }
}

function color(value: string, alpha: string) {
  if (value === 'none') return null;
  const rgba = parseCssColor(value);
  if (!rgba) throw new Error('Unsupported SVG paint');
  return { ...rgba, a: rgba.a * Math.max(0, Math.min(1, length(alpha, 1))) };
}

// Parse in an inert XML document. Unsupported effects fall back as a whole SVG,
// so an icon never loses a child just because one shape cannot be converted.
export function editableShapes(markup: string, node: DesignNode): SvgShape[] | null {
  if (!markup || typeof DOMParser === 'undefined' || /<!DOCTYPE/i.test(markup)) return null;
  try {
    const svg = new DOMParser().parseFromString(sanitizeSvgMarkup(markup), 'image/svg+xml').documentElement;
    if (svg.localName !== 'svg' || svg.querySelector('parsererror')) return null;
    const box = parseSVGViewBoxValue(svg.getAttribute('viewBox')) ?? {
      x: 0, y: 0, width: length(svg.getAttribute('width'), node.width),
      height: length(svg.getAttribute('height'), node.height),
    };
    const aspect = svg.getAttribute('preserveAspectRatio') || 'xMidYMid meet';
    if (!['none', 'xMidYMid', 'xMidYMid meet'].includes(aspect) || box.width <= 0 || box.height <= 0) return null;
    let sx = node.width / box.width, sy = node.height / box.height;
    if (aspect !== 'none') sx = sy = Math.min(sx, sy);
    const tx = (node.width - box.width * sx) / 2 - box.x * sx;
    const ty = (node.height - box.height * sy) / 2 - box.y * sy;
    const shapes: SvgShape[] = [];
    function visit(el: Element, inherited: Record<string, string>, transform: string) {
      // What is defined but used by nothing here is not drawn.
      if (['title', 'desc', 'metadata', 'defs'].includes(el.localName)) return;
      // What else CSS says about the root (fonts, animations, sizes) is in its box already.
      const styled = el === svg ? /fill|stroke|filter|mask|clip|opacity|transform|display|visibility/.test(el.getAttribute('style') ?? '')
        : el.hasAttribute('style');
      if (styled || ['filter', 'mask', 'clip-path', 'stroke-dasharray', 'vector-effect', 'marker-end', 'marker-start']
        .some((key) => el.hasAttribute(key))) throw new Error('Complex SVG');
      if (el.getAttribute('display') === 'none' || el.getAttribute('visibility') === 'hidden') return;
      const style = { ...inherited };
      for (const key of ['fill', 'stroke', 'stroke-width', 'fill-rule', 'fill-opacity', 'stroke-opacity', 'stroke-linecap', 'stroke-linejoin']) {
        const value = el.getAttribute(key);
        if (value !== null && value !== 'inherit') style[key] = value;
      }
      const opacity = Math.max(0, Math.min(1, length(el.getAttribute('opacity'), 1)));
      const transforms = transform + ' ' + (el.getAttribute('transform') || '');
      if (el === svg || el.localName === 'g') {
        if (opacity !== 1) throw new Error('Group opacity');
        for (const child of el.children) visit(child, style, transforms);
        return;
      }
      const d = pathData(el);
      if (!d) throw new Error('Unsupported SVG shape');
      const fill = el.localName === 'line' ? null : color(style.fill ?? 'black', style['fill-opacity'] ?? '1');
      const stroke = color(style.stroke ?? 'none', style['stroke-opacity'] ?? '1');
      if (!fill && !stroke) return;
      const path = svgpath(d).transform(transforms).matrix([sx, 0, 0, sy, tx, ty]);
      if (path.err) throw new Error('Invalid SVG path');
      const winding = !fill ? 'NONE' : style['fill-rule'] === 'evenodd' ? 'EVENODD' : 'NONZERO';
      const parsed = parseVectorPathData(path.toString(), winding);
      if (!parsed.ok || !parsed.network.segments.length) throw new Error('Invalid SVG network');
      const cap = style['stroke-linecap'], join = style['stroke-linejoin'];
      shapes.push({
        name: el.getAttribute('id') || el.localName, network: encodeNetwork(parsed.network),
        fill, stroke, opacity, weight: length(style['stroke-width'] ?? null, 1) * Math.sqrt(sx * sy),
        cap: cap === 'round' ? 'ROUND' : cap === 'square' ? 'SQUARE' : 'NONE',
        join: join === 'round' ? 'ROUND' : join === 'bevel' ? 'BEVEL' : 'MITER',
      });
    }
    visit(svg, {}, '');
    return shapes.length ? shapes : null;
  } catch {
    return null;
  }
}
