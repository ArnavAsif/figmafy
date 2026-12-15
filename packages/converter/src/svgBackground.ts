import { sanitizeSvgMarkup, type DesignNode, type RawElementNode } from '@web2figma/shared-schema';

function length(value: string, basis: number) {
  if (!/^[-+]?(?:\d*\.)?\d+(?:px|%)?$/.test(value)) return undefined;
  return parseFloat(value) * (value.endsWith('%') ? basis / 100 : 1);
}

function offset(value: string, free: number) {
  if (value === 'center') return free / 2;
  if (value === 'left' || value === 'top') return 0;
  if (value === 'right' || value === 'bottom') return free;
  return length(value, free);
}

// A non-repeating SVG has its own viewport inside the CSS padding box.
// Its intrinsic dimensions and viewBox can have completely different ratios.
export function svgBackground(raw: RawElementNode, markup: string, assetId: string): DesignNode | null {
  const css = raw.visual;
  if (css.backgroundRepeat !== 'no-repeat' || raw.backgroundAssetIds?.length) return null;
  const tag = markup.match(/<svg\b[^>]*>/i)?.[0] ?? '';
  const intrinsic = (key: string) => {
    const match = tag.match(new RegExp('\\s' + key + '\\s*=\\s*["\']([\\d.]+)(?:px)?["\']', 'i'));
    return Number(match?.[1]) || 0;
  };
  const iw = intrinsic('width'), ih = intrinsic('height');
  const viewBox = tag.match(/\sviewBox\s*=\s*["']([^"']+)/i)?.[1]?.trim().split(/[\s,]+/).map(Number);
  const ratio = iw && ih ? iw / ih : (viewBox?.[2] ?? 0) / (viewBox?.[3] || 1);
  const left = css.borderLeft.width, top = css.borderTop.width;
  const w = raw.geometry.width - left - css.borderRight.width;
  const h = raw.geometry.height - top - css.borderBottom.width;
  const [sx = 'auto', sy = 'auto'] = css.backgroundSize.trim().split(/\s+/);
  let width = length(sx, w), height = length(sy, h);
  if (sx === 'contain' || sx === 'cover') {
    if (!(ratio > 0)) return null;
    width = sx === 'contain' ? Math.min(w, h * ratio) : Math.max(w, h * ratio);
    height = width / ratio;
  } else {
    if ((sx !== 'auto' && width === undefined) || (sy !== 'auto' && height === undefined)) return null;
    if (sx === 'auto' && sy === 'auto') {
      width = iw || undefined;
      height = ih || undefined;
      if (!width && !height && ratio > 0) width = Math.min(w, h * ratio);
    }
    width ??= height && ratio > 0 ? height * ratio : iw || w;
    height ??= ratio > 0 ? width / ratio : ih || h;
  }
  const [px = '0%', py = 'center', extra] = css.backgroundPosition.trim().split(/\s+/);
  const x = offset(px, w - width), y = offset(py, h - height);
  if (extra || x === undefined || y === undefined || !(width > 0 && height > 0)) return null;
  return {
    id: raw.id + '-background', name: 'Background icon', type: 'VECTOR',
    x: left + x, y: top + y, width, height, svgAssetId: assetId, svgMarkup: sanitizeSvgMarkup(markup),
    children: [], fills: [], strokes: [], effects: [], opacity: 1, clipping: true,
    cornerRadius: { topLeft: 0, topRight: 0, bottomLeft: 0, bottomRight: 0 },
    layoutMode: 'NONE', layoutPositioning: 'ABSOLUTE', itemSpacing: 0,
    primaryAxisSizingMode: 'FIXED', counterAxisSizingMode: 'FIXED',
    padding: { left: 0, right: 0, top: 0, bottom: 0 },
    constraints: { horizontal: 'MIN', vertical: 'MIN' },
  };
}
