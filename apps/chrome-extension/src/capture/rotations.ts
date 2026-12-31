/**
 * A rotated element is measured by the box around it, and so is everything
 * inside it: a label turned by -90deg reads as a tall narrow box. Figma keeps a
 * rotation as a property of an upright layer, so each rotated element is turned
 * upright (around its own centre) while the page is read, and its angle is
 * remembered for the layer. A mirrored element (`scaleX(-1)`, `rotateY(180deg)`)
 * is turned back the same way, for Figma's own flip.
 */
export interface UprightPage {
  angles: Map<Element, number>;
  mirrored: Set<Element>;
  restore: () => void;
}

const MAX_ROTATED = 1500;

type Matrix = [number, number, number, number];

/**
 * The clockwise angle of a 2D matrix, whether it draws upside down before
 * that, and the matrix without both. Undefined for a flat one.
 */
export function splitRotation(matrix: Matrix, extra = 0): { angle: number; mirrored: boolean; rest: Matrix } | undefined {
  const [a, b, c, d] = matrix;
  const area = a * d - b * c;
  if (!(Math.abs(area) > 1e-6)) return undefined;
  const up = area < 0 ? -1 : 1;
  const own = Math.atan2(b, a);
  const angle = ((own * 180) / Math.PI + extra) % 360;
  const cos = Math.cos(own);
  const sin = Math.sin(own);
  return {
    angle: angle > 180 ? angle - 360 : angle <= -180 ? angle + 360 : angle,
    mirrored: area < 0,
    rest: [a * cos + b * sin, up * (b * cos - a * sin), c * cos + d * sin, up * (d * cos - c * sin)],
  };
}

export function rotationOf(style: CSSStyleDeclaration): ReturnType<typeof splitRotation> {
  let extra = 0;
  if (style.rotate && style.rotate !== 'none') {
    const own = /^(?:z\s+)?(-?[\d.]+)deg$/.exec(style.rotate);
    if (!own) return undefined;
    extra = Number(own[1]);
  }
  const [x, y] = flipScale(style);
  const transform = style.transform || 'none';
  if (transform === 'none') return extra || x !== 1 || y !== 1 ? splitRotation([x, 0, 0, y], extra) : undefined;
  const values = matrixValues(transform);
  if (values?.length === 16) {
    // Seen from behind (`rotateX(180deg)`, also a little tilted) it is mirrored.
    // Turned within the page (Elementor's `perspective(0) rotateZ(-90deg)`) it is flat.
    const [a = 0, b = 0, , , c = 0, d = 0] = values;
    const flat = [2, 6, 8, 9].every(i => Math.abs(values[i]!) < 0.01);
    return flat || a * d - b * c < 0 ? splitRotation([a * x, b * y, c * x, d * y], extra) : undefined;
  }
  if (values?.length !== 6) return undefined;
  const [a, b, c, d] = values as Matrix;
  return splitRotation([a * x, b * y, c * x, d * y], extra);
}

function matrixValues(transform: string | undefined): number[] | undefined {
  const values = /^matrix(?:3d)?\(([^)]+)\)$/.exec(transform ?? '')?.[1]?.split(',').map(Number);
  return values?.every(Number.isFinite) ? values : undefined;
}

/** The CSS `scale` property when it mirrors (Tailwind 4 `-scale-x-100`); other scales stay on the element. */
function flipScale(style: CSSStyleDeclaration): [number, number] {
  const [x = 1, y = x] = style.scale && style.scale !== 'none' ? style.scale.split(/\s+/).map(Number) : [];
  return x * y && (x < 0 || y < 0) ? [x, y] : [1, 1];
}

function* elements(root: Element | ShadowRoot): Generator<Element> {
  for (const child of Array.from(root.children)) {
    yield child;
    if (child.shadowRoot) yield* elements(child.shadowRoot);
    // An SVG is one layer: rotations inside it stay in its markup.
    if (child.localName !== 'svg') yield* elements(child);
  }
}

export function uprightRotations(root: Element): UprightPage {
  const angles = new Map<Element, number>();
  const mirrored = new Set<Element>();
  const away = new Set<Element>();
  const undo: Array<() => void> = [];
  // Parents come first, so a child is measured in its upright parent.
  for (const el of elements(root)) {
    if (angles.size >= MAX_ROTATED) break;
    const style = getComputedStyle(el);
    const { style: inline } = el as HTMLElement;
    // A flip card shows one face at a time: the browser leaves out the one
    // whose back is turned to the visitor.
    const parent = el.parentElement;
    const parentAway = Boolean(parent && away.has(parent) && getComputedStyle(parent).transformStyle === 'preserve-3d');
    if (((matrixValues(style.transform)?.[10] ?? 1) < 0) !== parentAway) away.add(el);
    if (inline && away.has(el) && style.backfaceVisibility === 'hidden') {
      const saved = el.getAttribute('style');
      undo.push(() => saved === null ? el.removeAttribute('style') : el.setAttribute('style', saved));
      inline.setProperty('transition', 'none', 'important');
      inline.setProperty('visibility', 'hidden', 'important');
      continue;
    }
    const flipped = flipScale(style).some(v => v < 0);
    if ((style.transform || 'none') === 'none' && (style.rotate || 'none') === 'none' && !flipped) continue;
    const turned = rotationOf(style);
    if (!turned || (Math.abs(turned.angle) < 0.1 && !turned.mirrored)) continue;
    const before = el.getBoundingClientRect();
    if (!inline || !before.width || !before.height) continue;
    const saved = el.getAttribute('style');
    const matrix = (x: number, y: number) => inline.setProperty('transform',
      `matrix(${turned.rest.map(v => Number(v.toFixed(6))).join(', ')}, ${x}, ${y})`, 'important');
    inline.setProperty('transition', 'none', 'important');
    inline.setProperty('rotate', 'none', 'important');
    if (flipped) inline.setProperty('scale', 'none', 'important');
    matrix(0, 0);
    const upright = el.getBoundingClientRect();
    // Its parents may be scaled: a step inside them is not a page pixel.
    matrix(100, 100);
    const moved = el.getBoundingClientRect();
    const stepX = (moved.left - upright.left) / 100 || 1;
    const stepY = (moved.top - upright.top) / 100 || 1;
    matrix(((before.left + before.right) - (upright.left + upright.right)) / 2 / stepX,
      ((before.top + before.bottom) - (upright.top + upright.bottom)) / 2 / stepY);
    angles.set(el, Number(turned.angle.toFixed(2)));
    if (turned.mirrored) mirrored.add(el);
    undo.push(() => saved === null ? el.removeAttribute('style') : el.setAttribute('style', saved));
  }
  return { angles, mirrored, restore: () => undo.reverse().forEach(run => run()) };
}
