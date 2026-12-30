// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CAPTURE_OPTIONS, type DesignNode, type RawElementNode } from '@web2figma/shared-schema';
import { executeWebsiteCapture } from '../apps/chrome-extension/src/capture/captureOrchestrator.js';
import { gradientOnLayer } from '../packages/converter/src/richTextMerger.js';
import { pausePageAnimations, settleScrollTransforms } from '../apps/chrome-extension/src/capture/captureState.js';
import { shownPart } from '../apps/chrome-extension/src/capture/captureEmbeds.js';
import { moveBottomBars, unfinishedSteps, waitForIdle } from '../apps/chrome-extension/src/capture/fullPageCapture.js';
import { CaptureStateMachine } from '../apps/chrome-extension/src/capture/stateMachine.js';

function assignRect(selector: string, x: number, y: number, width: number, height: number): void {
  const el = document.querySelector(selector)!;
  Object.defineProperty(el, 'getBoundingClientRect', { configurable: true,
    value: () => ({ x, y, left: x, top: y, right: x + width, bottom: y + height, width, height, toJSON() { return {}; } }) });
}

function find(node: DesignNode, id: string): DesignNode | undefined {
  if (node.metadata?.sourceId === id) return node;
  for (const child of node.children) {
    const hit = find(child, id);
    if (hit) return hit;
  }
  return undefined;
}

describe('content outside a clip that does not hold it', () => {
  it('keeps a picture placed over a zero-height overflow:hidden figure (Prothom Alo)', async () => {
    document.body.innerHTML = `
      <div id="card" style="position:relative;overflow:hidden">
        <figure id="figure" style="overflow:hidden;height:0">
          <div id="photo" style="position:absolute;background-color:rgb(200, 30, 30)"></div>
          <p id="folded">Folded text</p>
        </figure>
      </div>
      <div id="menu" style="overflow:hidden;height:0"><p id="item">Closed menu</p></div>
      <div id="closed" style="position:relative;overflow:hidden;height:0"><div id="inside" style="position:absolute;background-color:rgb(1, 2, 3)"></div></div>`;
    assignRect('#card', 0, 0, 300, 200);
    assignRect('#figure', 0, 200, 300, 0);
    assignRect('#photo', 0, 0, 300, 200);
    assignRect('#folded', 0, 200, 300, 20);
    assignRect('#menu', 0, 300, 300, 0);
    assignRect('#item', 0, 300, 300, 20);
    assignRect('#closed', 0, 400, 300, 0);
    assignRect('#inside', 0, 400, 300, 100);
    const design = await executeWebsiteCapture({ options: { ...DEFAULT_CAPTURE_OPTIONS, scrollStepDelayMs: 1 }, machine: new CaptureStateMachine() });
    expect(find(design.root, 'photo')).toMatchObject({ width: 300, height: 200 });
    expect(find(design.root, 'card')?.clipping).toBe(true);
    expect(find(design.root, 'figure')?.clipping ?? false).toBe(false);
    for (const id of ['folded', 'item', 'inside']) expect(find(design.root, id)).toBeUndefined();
  });

  it('keeps the text of a display:contents label beside its ::after dot', async () => {
    document.body.innerHTML = '<div id="title" style="display:flex"><span id="label" style="display:contents">Label</span><b id="rest">Headline</b></div>';
    assignRect('#title', 10, 10, 300, 24);
    assignRect('#label', 0, 0, 0, 0);
    assignRect('#rest', 60, 10, 100, 24);
    const text = document.querySelector('#label')!.firstChild!;
    const rect = { x: 10, y: 10, left: 10, top: 10, right: 50, bottom: 34, width: 40, height: 24, toJSON() { return {}; } } as DOMRect;
    const own = document.createRange.bind(document);
    document.createRange = () => {
      const range = own();
      const inside = () => range.startContainer === text;
      range.getBoundingClientRect = () => inside() ? rect : new DOMRect(60, 10, 100, 24);
      range.getClientRects = () => [range.getBoundingClientRect()] as unknown as DOMRectList;
      return range;
    };
    globalThis.DOMRect ??= class { constructor(public x: number, public y: number, public width: number, public height: number) {}
      get left() { return this.x; } get top() { return this.y; } get right() { return this.x + this.width; } get bottom() { return this.y + this.height; } } as never;
    try {
      const design = await executeWebsiteCapture({ options: { ...DEFAULT_CAPTURE_OPTIONS, scrollStepDelayMs: 1 }, machine: new CaptureStateMachine() });
      expect(find(design.root, 'label')).toMatchObject({ text: 'Label', width: 40, height: 24 });
    } finally {
      document.createRange = own;
    }
  });

  it('puts a bar fixed to the window bottom at the end of the page', () => {
    const node = (id: string, position: string, top: number, height: number, children: RawElementNode[] = []) =>
      ({ id, geometry: { position, y: top, top, bottom: top + height, height }, children }) as unknown as RawElementNode;
    const bar = node('bar', 'fixed', 795, 105, [node('button', 'static', 800, 40)]);
    const header = node('header', 'fixed', 0, 80);
    const menu = node('menu', 'fixed', 0, 900);
    moveBottomBars(node('root', 'static', 0, 4000, [header, menu, node('wrap', 'static', 0, 0, [bar])]), 900, 4000);
    expect([bar, bar.children[0]!, header, menu].map(n => n.geometry.y)).toEqual([3895, 3900, 0, 0]);
  });

  it('shows sections that fade with view() and lets scroll() bars follow the page', () => {
    class ScrollTimeline {}
    class ViewTimeline extends ScrollTimeline {}
    document.body.innerHTML = '<h2 id="heading">Opinion</h2><div id="progress"></div>';
    const heading = document.querySelector<HTMLElement>('#heading')!, progress = document.querySelector<HTMLElement>('#progress')!;
    heading.style.setProperty('animation-name', 'fade-in, fade-out');
    const finished: string[] = [];
    const anim = (target: Element, timeline: object, id: string) => ({ timeline, playState: 'running', currentTime: 0,
      effect: { target, getKeyframes: () => [{ opacity: '0' }, { opacity: '1' }], getComputedTiming: () => ({ iterations: 1 }) },
      finish: () => finished.push(id), pause() {}, play() {} });
    vi.stubGlobal('ScrollTimeline', ScrollTimeline);
    vi.stubGlobal('ViewTimeline', ViewTimeline);
    const animations = [anim(heading, new ViewTimeline(), 'in'), anim(heading, new ViewTimeline(), 'out'),
      anim(progress, new ScrollTimeline(), 'progress'), anim(progress, {}, 'entrance')];
    Object.assign(document, { getAnimations: () => animations });
    try {
      const restore = pausePageAnimations();
      expect(finished).toEqual(['entrance']);
      expect(heading.style.getPropertyValue('animation-name')).toBe('none');
      expect(progress.style.getPropertyValue('animation-play-state')).toBe('running');
      restore();
      expect(heading.style.getPropertyValue('animation-name')).toBe('fade-in, fade-out');
      expect(progress.style.getPropertyValue('animation-play-state')).toBe('');
    } finally {
      vi.unstubAllGlobals();
      delete (document as { getAnimations?: unknown }).getAnimations;
    }
  });

  it('reads the shown part of a backdrop that runs past the side of the window (Stripe)', () => {
    vi.stubGlobal('DOMRect', class { constructor(public left: number, public top: number, public width: number, public height: number) {} });
    try {
      const rect = (left: number, top: number, width: number, height: number) =>
        ({ left, top, width, height, right: left + width, bottom: top + height }) as DOMRect;
      const { innerWidth: w, innerHeight: h } = window;
      expect(shownPart(rect(200, 0, w, 300))).toMatchObject({ left: 200, top: 0, width: w - 200, height: 300 });
      expect(shownPart(rect(w + 5, 0, 300, 300))).toBeNull();
      Object.defineProperty(document.documentElement, 'scrollHeight', { value: h * 3, configurable: true });
      // Scrolling would show the rest.
      expect(shownPart(rect(0, 100, w, h))).toBeNull();
    } finally {
      delete (document.documentElement as { scrollHeight?: number }).scrollHeight;
      vi.unstubAllGlobals();
    }
  });

  it('goes back to sections whose code arrived after the scroll moved on', () => {
    const steps = [{ y: 700, from: 0, to: 500 }, { y: 1400, from: 500, to: 900 }, { y: 2100, from: 900, to: 1500 }];
    const load = (startTime: number, responseEnd: number, initiatorType: string, name: string) => ({ startTime, responseEnd, initiatorType, name });
    expect(unfinishedSteps(steps, [
      load(100, 400, 'script', 'https://cdn.test/in-time.js'),
      load(600, 2400, 'script', 'https://cdn.test/demo.js'),
      load(950, 2600, 'fetch', 'https://tracker.test/collect'),
      load(950, 2600, 'link', 'https://cdn.test/photo.webp?w=2'),
    ])).toEqual([1400]);
    expect(unfinishedSteps(steps, [load(950, 2600, 'fetch', location.origin + '/api/cards')])).toEqual([2100]);
  });

  it('waits for a busy page to be idle, but not forever', async () => {
    const { signal } = new AbortController();
    try {
      vi.stubGlobal('requestIdleCallback', (done: () => void) => setTimeout(done, 40));
      expect(await waitForIdle(signal, 2000)).toBeGreaterThan(25);
      vi.stubGlobal('requestIdleCallback', () => 0);
      const waited = await waitForIdle(signal, 60);
      expect(waited).toBeGreaterThan(45);
      expect(waited).toBeLessThan(1500);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps a headline that arrived during the sweep in its place (BrightAnts)', () => {
    document.body.innerHTML = '<h1 id="arrived"></h1><h1 id="shifted"></h1>';
    const arrived = document.querySelector<HTMLElement>('#arrived')!, shifted = document.querySelector<HTMLElement>('#shifted')!;
    arrived.style.transform = 'translateY(0px)';
    shifted.style.transform = 'translateY(-48px)';
    const deviation = (value: string) => Math.abs(parseFloat(/-?[\d.]+(?=px)/.exec(value)?.[0] ?? '0'));
    const pose = (initial: string) => ({ vertical: true, initial });
    const restore = settleScrollTransforms(new Map([[arrived, pose('translateY(84px)')], [shifted, pose('translateY(0px)')]]),
      deviation, () => ({ value: 'none', deviation: 0 }));
    expect(arrived.style.transform).toBe('translateY(0px)');
    expect(shifted.style.transform).toBe('translateY(0px)');
    restore();
    expect(shifted.style.transform).toBe('translateY(-48px)');
  });

  it('stretches a gradient over its own words, not over the whole line', () => {
    const paint = { type: 'GRADIENT_LINEAR' as const, visible: true, gradientStops: [], gradientTransform: [[1, 0, 0], [0, 1, 0]] as [[number, number, number], [number, number, number]] };
    const mapped = gradientOnLayer(paint, { x: 300, y: 10, width: 200, height: 50 }, { x: 100, y: 0, width: 1000, height: 100 });
    const at = (x: number) => (mapped as typeof paint).gradientTransform[0][0] * (x - 100) / 1000 + (mapped as typeof paint).gradientTransform[0][2];
    expect(at(300)).toBeCloseTo(0);
    expect(at(500)).toBeCloseTo(1);
  });
});
