/**
 * An inline SVG often borrows shapes and paints from elsewhere: an icon sprite
 * (`<use href="#cart">`, `<use href="/icons.svg#cart">`) or a gradient defined
 * in another SVG of the page. Outside its page those references are dead, and
 * the icon arrives blank. These helpers copy the borrowed parts in.
 */
const SPRITE_LIMIT = 24;
const SHAPE_LIMIT = 200;
const SVG_NS = 'http://www.w3.org/2000/svg';

/** Sprite files the page's icons point at, by absolute URL without the hash. */
const spriteFiles = new Map<string, Document>();

function hrefOf(el: Element): string {
  return (el.getAttribute('href') ?? el.getAttribute('xlink:href') ?? '').trim();
}

function* usesIn(root: Document | ShadowRoot): Generator<Element> {
  yield* Array.from(root.querySelectorAll('svg use'));
  for (const el of Array.from(root.querySelectorAll('*'))) if (el.shadowRoot) yield* usesIn(el.shadowRoot);
}

/** Loads external sprite files, so their icons can be copied while the page is read. */
export async function loadSpriteFiles(signal: AbortSignal): Promise<void> {
  const urls = new Set<string>();
  for (const use of usesIn(document)) {
    const href = hrefOf(use);
    if (!href || href.startsWith('#')) continue;
    try {
      const url = new URL(href, document.baseURI);
      const file = url.href.split('#')[0]!;
      if (/^(https?|data|blob):$/.test(url.protocol) && url.hash && file !== location.href.split('#')[0]) urls.add(file);
    } catch { /* Not a URL */ }
  }
  await Promise.all([...urls].filter(url => !spriteFiles.has(url)).slice(0, SPRITE_LIMIT).map(async (url) => {
    const request = new AbortController();
    const stop = () => request.abort();
    const timer = setTimeout(stop, 5000);
    signal.addEventListener('abort', stop, { once: true });
    try {
      const response = await fetch(url, { signal: request.signal, credentials: 'same-origin', cache: 'force-cache' });
      if (!response.ok) return;
      const parsed = new DOMParser().parseFromString(await response.text(), 'image/svg+xml');
      if (!parsed.querySelector('parsererror')) spriteFiles.set(url, parsed);
    } catch { /* The browser could not show this icon either */ } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
  }));
}

export function findTarget(href: string, scope: Document | ShadowRoot): Element | null {
  const hash = href.indexOf('#');
  if (hash < 0) return null;
  let id = href.slice(hash + 1);
  try { id = decodeURIComponent(id); } catch { /* A plain id */ }
  if (!id) return null;
  const file = href.slice(0, hash);
  if (file) {
    let url: string;
    try { url = new URL(file, document.baseURI).href; } catch { return null; }
    if (url !== location.href.split('#')[0]) return spriteFiles.get(url)?.getElementById(id) ?? null;
  }
  return scope.getElementById(id) ?? document.getElementById(id);
}

function length(value: string | null | undefined, whole: number): number | undefined {
  if (!value || value === 'auto') return undefined;
  const number = parseFloat(value);
  if (!Number.isFinite(number)) return undefined;
  return value.trim().endsWith('%') ? (number / 100) * whole : number;
}

function numbers(value: string | null): number[] {
  return (value ?? '').trim().split(/[\s,]+/).map(Number);
}

/** Places a symbol's viewBox in the box its `<use>` gives it, as preserveAspectRatio says. */
export function symbolTransform(viewBox: string | null, ratio: string | null, width: number, height: number): string {
  const [minX, minY, vbWidth, vbHeight] = numbers(viewBox);
  if (!vbWidth || !vbHeight || !Number.isFinite(minX) || !Number.isFinite(minY)) return '';
  let sx = width / vbWidth;
  let sy = height / vbHeight;
  const fit = ratio?.trim() || 'xMidYMid meet';
  if (!fit.startsWith('none')) sx = sy = /slice/.test(fit) ? Math.max(sx, sy) : Math.min(sx, sy);
  const part = (axis: 'x' | 'Y') => new RegExp(`${axis}Min`).test(fit) ? 0 : new RegExp(`${axis}Max`).test(fit) ? 1 : 0.5;
  const tx = (width - vbWidth * sx) * part('x') - minX! * sx;
  const ty = (height - vbHeight * sy) * part('Y') - minY! * sy;
  const n = (v: number) => Number(v.toFixed(5));
  return `translate(${n(tx)} ${n(ty)}) scale(${n(sx)} ${n(sy)})`;
}

/** CSS variables are only known inside the page: write their values into the copy. */
function resolveVariables(copy: Element, style: CSSStyleDeclaration) {
  for (const el of [copy, ...Array.from(copy.querySelectorAll('*'))]) {
    for (const { name, value } of Array.from(el.attributes)) {
      if (!value.includes('var(')) continue;
      let resolved = value;
      for (let i = 0; i < 4 && resolved.includes('var('); i++) {
        resolved = resolved.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*((?:[^()]|\([^()]*\))*))?\)/g,
          (_, variable: string, fallback?: string) => style.getPropertyValue(variable).trim() || fallback?.trim() || 'currentColor');
      }
      el.setAttribute(name, resolved);
    }
  }
}

function clonesTarget(target: Element, host: Element): Element {
  const copy = target.cloneNode(true) as Element;
  copy.querySelectorAll('script').forEach(script => script.remove());
  resolveVariables(copy, getComputedStyle(host));
  return copy;
}

/** Replaces every `<use>` of the copy with the shape it shows. */
export function inlineUses(clone: SVGSVGElement, source: SVGSVGElement, width: number, height: number): void {
  const scope = source.getRootNode() as Document | ShadowRoot;
  const [, , vbWidth, vbHeight] = numbers(clone.getAttribute('viewBox'));
  const boxWidth = vbWidth || width;
  const boxHeight = vbHeight || height;
  // A sprite's own shape can use another one, but never itself.
  for (let pass = 0, count = 0; pass < 4; pass++) {
    const uses = Array.from(clone.querySelectorAll('use'));
    if (!uses.length) return;
    for (const use of uses) {
      const href = hrefOf(use);
      const target = count++ < SHAPE_LIMIT ? findTarget(href, scope) : null;
      if (!target || target === source || target.contains(source) || target.contains(use)) {
        use.remove();
        continue;
      }
      const copy = clonesTarget(target, source);
      copy.removeAttribute('id');
      const group = document.createElementNS(SVG_NS, 'g');
      for (const { name, value } of Array.from(use.attributes)) {
        if (!/^(x|y|width|height|href|xlink:href|id|class|transform|xmlns.*)$/.test(name)) group.setAttribute(name, value);
      }
      const x = length(use.getAttribute('x'), boxWidth) ?? 0;
      const y = length(use.getAttribute('y'), boxHeight) ?? 0;
      let transform = `${use.getAttribute('transform') ?? ''}${x || y ? ` translate(${x} ${y})` : ''}`;
      const tag = copy.localName;
      if (tag === 'symbol' || tag === 'svg') {
        const w = length(use.getAttribute('width'), boxWidth) ?? length(copy.getAttribute('width'), boxWidth) ?? boxWidth;
        const h = length(use.getAttribute('height'), boxHeight) ?? length(copy.getAttribute('height'), boxHeight) ?? boxHeight;
        transform += ` ${symbolTransform(copy.getAttribute('viewBox'), copy.getAttribute('preserveAspectRatio'), w, h)}`;
        // The symbol's own paints apply to its shapes, over those of the `<use>`.
        const inner = document.createElementNS(SVG_NS, 'g');
        for (const { name, value } of Array.from(copy.attributes)) {
          if (/^(fill|stroke|opacity|color|style|clip-rule)/.test(name)) inner.setAttribute(name, value);
        }
        inner.append(...Array.from(copy.childNodes));
        group.append(...(inner.attributes.length ? [inner] : Array.from(inner.childNodes)));
      } else {
        group.append(copy);
      }
      if (transform.trim()) group.setAttribute('transform', transform.trim());
      use.replaceWith(group);
    }
  }
  clone.querySelectorAll('use').forEach(use => use.remove());
}

/** Copies in gradients, patterns, masks and clips that live elsewhere in the page. */
export function inlinePaintServers(clone: SVGSVGElement, source: SVGSVGElement): void {
  const scope = source.getRootNode() as Document | ShadowRoot;
  const known = new Set(Array.from(clone.querySelectorAll('[id]')).map(el => el.id));
  let defs: Element | undefined;
  for (let pass = 0, added = 0; pass < 4; pass++) {
    const wanted = new Set<string>();
    for (const el of [clone, ...Array.from(clone.querySelectorAll('*'))]) {
      for (const { name, value } of Array.from(el.attributes)) {
        for (const match of value.matchAll(/url\(\s*["']?[^"')#]*#([^"')\s]+)/g)) wanted.add(match[1]!);
        if (/^(xlink:)?href$/.test(name) && /gradient$|^pattern$/i.test(el.localName) && value.startsWith('#')) {
          wanted.add(value.slice(1));
        }
      }
    }
    const missing = [...wanted].filter(id => !known.has(id));
    if (!missing.length) return;
    for (const id of missing) {
      known.add(id);
      const target = added++ < 40 ? findTarget('#' + id, scope) : null;
      if (!target || target.contains(source)) continue;
      const copy = clonesTarget(target, source);
      freezeStops(copy, target);
      defs ??= clone.insertBefore(document.createElementNS(SVG_NS, 'defs'), clone.firstChild);
      defs.append(copy);
    }
  }
}

/** Gradient colours set by page CSS (`stop-color: var(--brand)`) are lost with it. */
export function freezeStops(copy: Element, source: Element): void {
  const stops = source.querySelectorAll('stop');
  const copies = copy.querySelectorAll<SVGElement>('stop');
  if (stops.length > 400) return;
  stops.forEach((stop, index) => {
    const target = copies[index];
    if (!target || !stop.isConnected) return;
    const style = getComputedStyle(stop);
    for (const key of ['stop-color', 'stop-opacity']) {
      const value = style.getPropertyValue(key);
      if (!value) continue;
      target.style.removeProperty(key);
      target.setAttribute(key, value);
    }
    if (!target.style.length) target.removeAttribute('style');
  });
}
