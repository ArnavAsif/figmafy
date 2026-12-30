const IGNORED_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'meta',
  'link',
  'head',
  'title',
  'base',
  'param',
  'source',
  'track',
  'wbr',
  'datalist',
]);

export const EXTENSION_IGNORE_ATTR = 'data-web2figma-ignore';

export function isIgnoredTag(tag: string): boolean {
  return IGNORED_TAGS.has(tag.toLowerCase());
}

export function isExtensionUiElement(el: Element): boolean {
  if (el.hasAttribute(EXTENSION_IGNORE_ATTR)) return true;
  if (el.id === 'web2figma-selector-host') return true;
  return Boolean(el.closest(`[${EXTENSION_IGNORE_ATTR}="true"]`));
}

/** Whether absolutely positioned content inside is placed, and so clipped, by this box. */
function holdsPositioned(style: CSSStyleDeclaration): boolean {
  const set = (value: string | undefined) => Boolean(value) && value !== 'none';
  return (Boolean(style.position) && style.position !== 'static') || set(style.transform) || set(style.translate) ||
    set(style.scale) || set(style.rotate) || set(style.perspective) || set(style.filter) || set(style.backdropFilter) ||
    /paint|layout|strict|content/.test(style.contain ?? '') || /transform|perspective|filter/.test(style.willChange ?? '');
}

/**
 * Whether an element or something in it is positioned by a box further out.
 * A clipping parent that is not that box does not clip it: news sites give a
 * picture a zero-height `overflow: hidden` figure and place the image over it.
 */
export function isPlacedOutside(el: Element, limit = { left: 200 }): boolean {
  if (limit.left-- <= 0) return false;
  const style = getComputedStyle(el);
  if (style.display === 'none') return false;
  if (style.position === 'absolute' || style.position === 'fixed') {
    const rect = el.getBoundingClientRect();
    return rect.width > 2 && rect.height > 2 && style.visibility !== 'hidden' && parseFloat(style.opacity || '1') > 0.001;
  }
  if (holdsPositioned(style)) return false;
  return Array.from(el.children).some(child => isPlacedOutside(child, limit));
}

/** Whether a box that clips its overflow leaves some of its content unclipped. */
export function paintsPastClip(el: Element, style: CSSStyleDeclaration): boolean {
  if (!el.children.length || holdsPositioned(style)) return false;
  if (!/hidden|clip|auto|scroll/.test(`${style.overflow} ${style.overflowX} ${style.overflowY}`)) return false;
  return Array.from(el.children).some(child => isPlacedOutside(child));
}

/**
 * Determines whether a DOM element should be skipped as non-visible.
 */
export function isElementHidden(
  el: Element,
  style: CSSStyleDeclaration,
  rect: DOMRect,
): boolean {
  if (isIgnoredTag(el.tagName)) return true;
  if (isExtensionUiElement(el)) return true;

  if (style.display === 'none' || style.contentVisibility === 'hidden') return true;
  if (style.display === 'contents') return false;
  if (style.visibility === 'hidden' || style.visibility === 'collapse') return true;

  const opacity = parseFloat(style.opacity);
  if (Number.isFinite(opacity) && opacity <= 0.001) return true;

  // Screen-reader-only / visually-hidden accessibility utility patterns across the web:
  // 1. Classic `text-indent: -9999px` off-screen accessible text (e.g. `<span>Search</span>` inside icon buttons)
  const textIndentPx = parseFloat(style.textIndent);
  if (Number.isFinite(textIndentPx) && textIndentPx <= -999) {
    return true;
  }

  // 2. CSS `clip` / `clip-path` visually-hidden patterns (`clip: rect(0,0,0,0)`, `clip-path: inset(50%)`)
  const clipStr = (style.clip || '').replace(/\s+/g, '');
  const clipPathStr = (style.clipPath || '').replace(/\s+/g, '').toLowerCase();
  if (
    clipStr === 'rect(0px,0px,0px,0px)' ||
    clipStr === 'rect(1px,1px,1px,1px)' ||
    clipPathStr === 'inset(50%)' ||
    clipPathStr === 'inset(100%)'
  ) {
    return true;
  }

  // 3. Classic 1px x 1px + overflow hidden sr-only utility pattern
  if (
    rect.width <= 1 &&
    rect.height <= 1 &&
    (style.overflow === 'hidden' || style.overflowX === 'hidden' || style.overflowY === 'hidden')
  ) {
    return !paintsPastClip(el, style);
  }

  // 4. `font-size: 0` hidden accessible text leaf
  const fontSizePx = parseFloat(style.fontSize);
  if (
    Number.isFinite(fontSizePx) &&
    fontSizePx < 0.5 &&
    el.children.length === 0 &&
    Boolean(el.textContent?.trim())
  ) {
    return true;
  }

  // Collapsed hidden containers / search bars / accordions (e.g. `<form style="width: 1px; overflow: hidden">`
  // containing `<input placeholder="Search">` whose text would otherwise spill out over adjacent navbar icons!)
  const tagLower = el.tagName.toLowerCase();
  const isFormControl = tagLower === 'input' || tagLower === 'textarea' || tagLower === 'select';
  const ox = (style.overflowX || style.overflow || '').toLowerCase();
  const oy = (style.overflowY || style.overflow || '').toLowerCase();
  const clipsX = ox === 'hidden' || ox === 'clip';
  const clipsY = oy === 'hidden' || oy === 'clip';
  if (
    (rect.width <= 2 && (tagLower === 'form' || isFormControl || (clipsX && Boolean(el.childNodes.length)))) ||
    (rect.height <= 2 && (isFormControl || (clipsY && Boolean(el.childNodes.length))))
  ) {
    return !paintsPastClip(el, style);
  }

  // Skip broken invisible decorative <img> elements (complete=true, 0x0 natural size, empty alt, no lazy data-src)
  // Chrome renders these invisibly, so emitting a placeholder box creates bogus white squares in Figma.
  if (el.tagName.toLowerCase() === 'img') {
    const img = el as HTMLImageElement;
    const rawSrc = (img.currentSrc || img.getAttribute('src') || '').trim();
    const hasLazyAttr = Boolean(
      img.getAttribute('data-src') ||
        img.getAttribute('data-lazy-src') ||
        img.getAttribute('data-original') ||
        img.getAttribute('data-srcset'),
    );
    const altText = (img.alt || '').trim();
    if (
      img.complete &&
      img.naturalWidth === 0 &&
      img.naturalHeight === 0 &&
      !hasLazyAttr &&
      !altText &&
      !rawSrc.startsWith('data:')
    ) {
      return true;
    }
  }

  // Zero-sized leaf elements with no visible bounding box (including 0x0 accessible screen-reader spans)
  if (rect.width < 0.5 && rect.height < 0.5 && el.children.length === 0 && !el.shadowRoot && el.localName !== 'slot') {
    return true;
  }

  return false;
}

/**
 * Checks whether an element intersects the current visible viewport (used for visible-viewport mode).
 */
export function intersectsViewport(
  rect: DOMRect,
  viewportWidth: number,
  viewportHeight: number,
): boolean {
  return (
    rect.right > 0 &&
    rect.bottom > 0 &&
    rect.left < viewportWidth &&
    rect.top < viewportHeight
  );
}
