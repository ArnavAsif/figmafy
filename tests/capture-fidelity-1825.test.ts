// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { convertCaptureToDesign } from '@web2figma/converter';
import { DEFAULT_CAPTURE_OPTIONS, type DesignNode, type RawElementNode } from '@web2figma/shared-schema';
import { findSiteFrame } from '../apps/chrome-extension/src/background/framedSite.js';
import { measurePseudoBoxes } from '../apps/chrome-extension/src/capture/pseudoBoxes.js';
import { makeMinimalValidDoc } from './fixtures/design.js';

const none = { width: 0, style: 'none', color: 'transparent' };
const zero = { top: 0, right: 0, bottom: 0, left: 0 };
const el = (id: string, tag: string, box: [number, number, number, number], more: object = {}, padding = {}, display = 'block') => ({
  id, tag, classNames: [], children: [],
  visual: { backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none', backgroundSize: 'auto', backgroundPosition: '0% 0%',
    backgroundRepeat: 'repeat', opacity: 1, borderTop: none, borderRight: none, borderBottom: none, borderLeft: none,
    borderRadius: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 }, boxShadow: 'none', outline: 'none',
    overflowX: 'visible', overflowY: 'visible', visibility: 'visible', mixBlendMode: 'normal', filter: 'none',
    backdropFilter: 'none', clipPath: 'none' },
  geometry: { x: box[0], y: box[1], width: box[2], height: box[3], left: box[0], top: box[1], right: box[0] + box[2],
    bottom: box[1] + box[3], margin: zero, padding: { ...zero, ...padding }, boxSizing: 'border-box', position: 'static',
    zIndex: 'auto', transform: 'none' },
  typography: { fontFamily: 'Inter', fontSize: 14, fontWeight: '400', fontStyle: 'normal', lineHeight: '24px',
    letterSpacing: 'normal', textAlign: 'left', textTransform: 'none', textDecoration: 'none', color: 'rgb(0, 0, 0)',
    whiteSpace: 'normal', wordBreak: 'normal' },
  layout: { display, flexDirection: 'row', flexWrap: 'nowrap', justifyContent: 'normal', alignItems: 'normal', alignSelf: 'auto',
    flexGrow: 0, flexShrink: 1, rowGap: 0, columnGap: 0, gridTemplateColumns: 'none', gridTemplateRows: 'none', gridAutoFlow: 'row' },
  ...more,
}) as unknown as RawElementNode;
const convert = (root: RawElementNode) => {
  const doc = makeMinimalValidDoc();
  return convertCaptureToDesign({ captureVersion: '1.0.0', capturedAt: '', url: 'https://example.com', domain: 'example.com', title: '',
    mode: 'full-page', viewport: doc.metadata.viewport, pageDimensions: { width: 600, height: 100, originX: 0, originY: 0 },
    options: DEFAULT_CAPTURE_OPTIONS, root, assets: {}, fontsDetected: [], warnings: [], stats: { ...doc.stats } } as never).root;
};
const texts = (node: DesignNode, x = 0, y = 0): Array<{ text: string; x: number; y: number }> => [
  ...(node.type === 'TEXT' ? [{ text: node.text ?? '', x: x + node.x, y: y + node.y }] : []),
  ...node.children.flatMap(child => texts(child, x + node.x, y + node.y))];

describe('1.8.25 menu links', () => {
  it('keeps a lone padded link level with the links that hold an arrow', () => {
    const link = el('a', 'a', [100, 0, 84, 100], { text: 'Contacts' }, { top: 38, right: 12, bottom: 38, left: 12 }, 'inline-block');
    const out = convert(el('body', 'body', [0, 0, 600, 100], { children: [el('li', 'li', [100, 0, 84, 100], { children: [link] })] }));
    expect(texts(out)).toEqual([{ text: 'Contacts', x: 112, y: 38 }]);
  });

  it('keeps the words of a link beside the arrow in its ::after', () => {
    const arrow = el('a-after', 'a', [150, 40, 8, 24], { text: '▾', isPseudo: 'after', isTextLeaf: true }, {}, 'inline');
    const link = el('a', 'a', [100, 40, 58, 24], { text: 'Home', children: [arrow] }, {}, 'inline');
    const out = convert(el('body', 'body', [0, 0, 600, 100], { children: [el('li', 'li', [100, 40, 58, 24], { children: [link] })] }));
    expect(texts(out).map(t => t.text)).toEqual(['Home ▾']);
  });
});

describe('1.8.25 pseudo-elements', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  function measure(hostWidth = () => 100) {
    document.body.innerHTML = '<a class="icon"><b>0</b></a>';
    const host = document.querySelector('a')!;
    const real = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((node, pseudo) => {
      const values: Record<string, string> = { display: 'block', position: host.hasAttribute('data-figmafy-probe') ? 'fixed' : 'static',
        visibility: 'visible', content: node === host && pseudo === '::before' ? '"x"' : 'none' };
      return pseudo ? { ...values, backgroundColor: 'transparent', backgroundImage: 'none',
        getPropertyValue: (name: string) => values[name] ?? '' } as unknown as CSSStyleDeclaration : real(node);
    });
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.localName === 'figmafy-probe') return new DOMRect(240, 60, 20, 30);
      return this === host ? new DOMRect(200, 20, hostWidth(), 100) : new DOMRect();
    });
    const boxes = measurePseudoBoxes(document.body, () => 'x');
    return { host, box: boxes.get(host)?.before };
  }

  it('takes the box the browser gives a stand-in, and leaves the page as it was', () => {
    if (typeof DOMRect === 'undefined') {
      vi.stubGlobal('DOMRect', class { constructor(public left = 0, public top = 0, public width = 0, public height = 0) {} });
    }
    const { box } = measure();
    expect(box).toEqual({ centreX: 50, centreY: 55, width: 20, height: 30 });
    expect(document.body.innerHTML).toBe('<a class="icon"><b>0</b></a>');
    expect(document.head.querySelector('style')).toBeNull();
  });

  it('does not trust a stand-in that changed the size of its element', () => {
    let width = 90;
    expect(measure(() => (width += 10)).box).toBeUndefined();
  });
});

describe('1.8.25 websites shown in a frame', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });
  const find = (src: string, width: number, height: number, style = 'opacity: 1') => {
    document.body.innerHTML = `<div>Buy now</div><iframe src="${src}" style="${style}"></iframe>`;
    Object.defineProperty(document.body, 'innerText', { configurable: true, value: 'word '.repeat(100) });
    vi.spyOn(HTMLIFrameElement.prototype, 'getBoundingClientRect').mockReturnValue({ width, height } as DOMRect);
    return findSiteFrame();
  };

  it('finds the site under a preview bar, not a player, a widget or a consent wall', () => {
    const [w, h] = [window.innerWidth, window.innerHeight];
    expect(find('https://theme.example/', w, h - 55)).toEqual({ url: 'https://theme.example/', width: w, height: h - 55 });
    expect(find('https://player.example/', w, h * 0.5)).toBeNull();
    expect(find('https://chat.example/', 400, h)).toBeNull();
    expect(find('https://consent.example/', w, h, 'opacity: 1; position: fixed')).toBeNull();
    expect(find('about:blank', w, h)).toBeNull();
  });
});
