/**
 * A rotated element is measured by the box around it, and so is everything
 * inside it: a label turned by -90deg reads as a tall narrow box. Figma keeps a
 * rotation as a property of an upright layer, so each rotated element is turned
 * upright (around its own centre) while the page is read, and its angle is
 * remembered for the layer.
 */
export interface UprightPage {
  angles: Map<Element, number>;
  restore: () => void;
}

const MAX_ROTATED = 1500;

/** The clockwise angle of a 2D matrix, and the matrix without it. Undefined for mirrored or flat ones. */
export function splitRotation(matrix: [number, number, number, number], extra = 0):
  { angle: number; rest: [number, number, number, number] } | undefined {
  const [a, b, c, d] = matrix;
  if (!(a * d - b * c > 1e-6)) return undefined;
  const own = Math.atan2(b, a);
  const angle = ((own * 180) / Math.PI + extra) % 360;
  const cos = Math.cos(own);
  const sin = Math.sin(own);
  return {
    angle: angle > 180 ? angle - 360 : angle <= -180 ? angle + 360 : angle,
    rest: [a * cos + b * sin, b * cos - a * sin, c * cos + d * sin, d * cos - c * sin],
  };
}

export function rotationOf(style: CSSStyleDeclaration): ReturnType<typeof splitRotation> {
  let extra = 0;
  if (style.rotate && style.rotate !== 'none') {
    const own = /^(?:z\s+)?(-?[\d.]+)deg$/.exec(style.rotate);
    if (!own) return undefined;
    extra = Number(own[1]);
  }
  const transform = style.transform || 'none';
  if (transform === 'none') return extra ? splitRotation([1, 0, 0, 1], extra) : undefined;
  const values = /^matrix\(([^)]+)\)$/.exec(transform)?.[1]?.split(',').map(Number);
  return values?.length === 6 && values.every(Number.isFinite)
    ? splitRotation(values.slice(0, 4) as [number, number, number, number], extra) : undefined;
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
  const undo: Array<() => void> = [];
  // Parents come first, so a child is measured in its upright parent.
  for (const el of elements(root)) {
    if (angles.size >= MAX_ROTATED) break;
    const style = getComputedStyle(el);
    if ((style.transform || 'none') === 'none' && (style.rotate || 'none') === 'none') continue;
    const turned = rotationOf(style);
    if (!turned || Math.abs(turned.angle) < 0.1) continue;
    const { style: inline } = el as HTMLElement;
    const before = el.getBoundingClientRect();
    if (!inline || !before.width || !before.height) continue;
    const saved = el.getAttribute('style');
    const matrix = (x: number, y: number) => inline.setProperty('transform',
      `matrix(${turned.rest.map(v => Number(v.toFixed(6))).join(', ')}, ${x}, ${y})`, 'important');
    inline.setProperty('transition', 'none', 'important');
    inline.setProperty('rotate', 'none', 'important');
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
    undo.push(() => saved === null ? el.removeAttribute('style') : el.setAttribute('style', saved));
  }
  return { angles, restore: () => undo.reverse().forEach(run => run()) };
}
