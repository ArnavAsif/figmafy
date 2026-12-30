import { findTarget } from '../assets/svgReferences.js';
import type { RawElementNode, RawVisualStyles } from '@web2figma/shared-schema';

function value(style: CSSStyleDeclaration, name: string): string {
  return (style.getPropertyValue(`mask-${name}`) || style.getPropertyValue(`-webkit-mask-${name}`)).trim();
}

function width(style: CSSStyleDeclaration, name: string): number {
  return parseFloat(style.getPropertyValue(name)) || 0;
}

/**
 * Gradient masks. Two uses cover nearly every site: fading an element out at
 * its edges (logo strips, screenshots), and cutting the middle out of a
 * gradient box so that only a thin gradient border is left.
 */
export function readGradientMask(style: CSSStyleDeclaration): Pick<RawVisualStyles, 'mask' | 'maskRing'> {
  const image = value(style, 'image');
  if (!image || image === 'none' || !image.includes('gradient(')) return {};
  const composite = value(style, 'composite');
  const clip = value(style, 'clip').split(',').map(part => part.trim());
  // Tailwind's gradient border intersects a fully transparent layer over the
  // padding box with a solid one over the border box: only the rim is left.
  const hollow = /intersect|source-in/.test(composite) &&
    /^linear-gradient\((?:(?:rgba\(0, 0, 0, 0\)|transparent)(?:,\s*)?)+\)\s*,/.test(image) && clip[0] !== 'border-box';
  if ((hollow || /exclude|subtract|xor|source-out/.test(composite)) && clip.length > 1 && new Set(clip).size > 1) {
    const inner = clip.includes('content-box') ? 'content-box' : clip.includes('padding-box') ? 'padding-box' : '';
    if (!inner) return {};
    const side = (name: string) => width(style, `border-${name}-width`) +
      (inner === 'content-box' ? width(style, `padding-${name}`) : 0);
    return { maskRing: { top: side('top'), right: side('right'), bottom: side('bottom'), left: side('left') } };
  }
  if (/exclude|subtract|xor|source-out/.test(composite) || image.includes('url(')) return {};
  return {
    mask: {
      image,
      size: value(style, 'size') || 'auto',
      position: value(style, 'position') || '0% 0%',
      repeat: value(style, 'repeat') || 'repeat',
      intersect: /intersect|source-in/.test(composite),
    },
  };
}

/**
 * A ring mask often sits on an empty box whose `::before` holds the gradient
 * (Shopify's cards). The ring is then the border of that pseudo-element.
 */
export function passRingOn(node: RawElementNode): void {
  const ring = node.visual.maskRing;
  if (!ring || node.children.length !== 1 || node.visual.backgroundImage !== 'none') return;
  const child = node.children[0]!;
  const { x, y, width, height } = node.geometry, own = child.geometry;
  if (!child.isPseudo || child.text || Math.abs(own.x - x) > 2 || Math.abs(own.y - y) > 2 ||
      Math.abs(own.width - width) > 4 || Math.abs(own.height - height) > 4) return;
  child.visual.maskRing = ring;
  if (!Object.values(child.visual.borderRadius).some(Boolean)) child.visual.borderRadius = node.visual.borderRadius;
  delete node.visual.maskRing;
}

const CLIP_ATTRIBUTES = ['d', 'points', 'x', 'y', 'width', 'height', 'rx', 'ry', 'cx', 'cy', 'r', 'transform'];

/** The shapes of the `<clipPath>` that `clip-path: url(#id)` points at. */
export function clipShapesOf(el: Element, style: CSSStyleDeclaration): { markup: string; perBox: boolean } | undefined {
  const href = /url\(\s*["']?([^"')]+)["']?\s*\)/i.exec(style.clipPath ?? '')?.[1];
  if (!href) return undefined;
  const root = el.getRootNode();
  const clip = findTarget(href, root instanceof ShadowRoot ? root : document);
  if (clip?.localName !== 'clipPath') return undefined;
  const attribute = (from: Element, name: string) => {
    const value = from.getAttribute(name);
    return value ? ` ${name}="${value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')}"` : '';
  };
  const markup = Array.from(clip.children).flatMap(child => {
    const shape = child.localName === 'use' ? findTarget(child.getAttribute('href') ?? child.getAttribute('xlink:href') ?? '', document) : child;
    if (!shape || !/^(path|polygon|rect|circle|ellipse)$/.test(shape.localName)) return [];
    const evenOdd = (shape.getAttribute('clip-rule') ?? clip.getAttribute('clip-rule')) === 'evenodd' ? ' fill-rule="evenodd"' : '';
    return `<${shape.localName}${CLIP_ATTRIBUTES.map(name => attribute(shape, name)).join('')}${evenOdd}/>`;
  }).join('');
  if (!markup) return undefined;
  const turn = attribute(clip, 'transform');
  return { markup: turn ? `<g${turn}>${markup}</g>` : markup, perBox: clip.getAttribute('clipPathUnits') === 'objectBoundingBox' };
}

/** The old `clip: rect(...)` property, which only cuts positioned elements. */
export function legacyClip(style: CSSStyleDeclaration, box: { width: number; height: number } | undefined): string | undefined {
  if (!box || !/^(absolute|fixed)$/.test(style.position)) return undefined;
  const sides = /^rect\(([^)]+)\)$/.exec(style.getPropertyValue('clip').trim())?.[1]?.split(/[\s,]+/).filter(Boolean);
  if (sides?.length !== 4) return undefined;
  const edge = (index: number, auto: number) => sides[index] === 'auto' ? auto : parseFloat(sides[index]!) || 0;
  const [top, right, bottom, left] = [edge(0, 0), edge(1, box.width), edge(2, box.height), edge(3, 0)];
  const inset = [top, box.width - right, box.height - bottom, left].map(v => Number(Math.max(0, v).toFixed(2)));
  return inset.some(v => v > 0.5) ? `inset(${inset.map(v => `${v}px`).join(' ')})` : undefined;
}
