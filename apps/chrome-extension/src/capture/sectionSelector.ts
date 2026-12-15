import { EXTENSION_IGNORE_ATTR, isExtensionUiElement } from './visibility.js';

export interface SectionPickerCallbacks {
  mode?: 'single' | 'multi';
  onSelect: (elements: Element[]) => void;
  onCancel: () => void;
}

/**
 * Interactive Shadow-DOM-isolated section selector overlay.
 * Supports both Single Section Capture and Multi-Section Capture (numbered pins),
 * Parent/Child hierarchy stepping, and cleans itself up completely before capture begins.
 */
export class SectionSelectorOverlay {
  private host: HTMLDivElement | null = null;
  private shadow: ShadowRoot | null = null;
  private highlightBox: HTMLDivElement | null = null;
  private labelPill: HTMLDivElement | null = null;
  private toolbarLabel: HTMLSpanElement | null = null;
  private captureBtn: HTMLButtonElement | null = null;
  private pinnedContainer: HTMLDivElement | null = null;

  private mode: 'single' | 'multi' = 'single';
  private activeTarget: Element | null = null;
  private selectedElements: Element[] = [];
  private childHistory: Element[] = [];
  private active = false;
  private callbacks: SectionPickerCallbacks | null = null;

  start(callbacks: SectionPickerCallbacks): void {
    this.stop();
    this.callbacks = callbacks;
    this.mode = callbacks.mode ?? 'single';
    this.active = true;
    this.selectedElements = [];
    this.childHistory = [];

    const host = document.createElement('div');
    host.id = 'web2figma-selector-host';
    host.setAttribute(EXTENSION_IGNORE_ATTR, 'true');
    host.style.cssText =
      'position:fixed;inset:0;z-index:2147483647;pointer-events:none;margin:0;padding:0;';

    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif; }
        .w2f-highlight {
          position: fixed;
          border: 2px solid #2563EB;
          background: rgba(37, 99, 235, 0.10);
          border-radius: 4px;
          pointer-events: none;
          transition: top 60ms ease, left 60ms ease, width 60ms ease, height 60ms ease;
          display: none;
        }
        .w2f-pinned-box {
          position: fixed;
          border: 2px solid #16A34A;
          background: rgba(22, 163, 74, 0.09);
          border-radius: 4px;
          pointer-events: none;
        }
        .w2f-pinned-badge {
          position: absolute;
          top: -10px;
          left: -10px;
          width: 20px;
          height: 20px;
          border-radius: 999px;
          background: #16A34A;
          color: #FFFFFF;
          font-size: 11px;
          font-weight: 700;
          display: flex;
          align-items: center;
          justify-content: center;
          box-shadow: 0 2px 6px rgba(0,0,0,0.25);
        }
        .w2f-pill {
          position: fixed;
          background: #0F172A;
          color: #FFFFFF;
          font-size: 11px;
          font-weight: 500;
          padding: 4px 8px;
          border-radius: 5px;
          box-shadow: 0 4px 12px rgba(15, 23, 42, 0.25);
          pointer-events: none;
          white-space: nowrap;
          display: none;
          z-index: 2;
        }
        .w2f-toolbar {
          position: fixed;
          top: 14px;
          left: 50%;
          transform: translateX(-50%);
          display: flex;
          align-items: center;
          gap: 8px;
          background: #0F172A;
          color: #F8FAFC;
          padding: 8px 12px;
          border-radius: 10px;
          border: 1px solid rgba(255,255,255,0.12);
          box-shadow: 0 10px 30px rgba(15, 23, 42, 0.35);
          pointer-events: auto;
          font-size: 12px;
        }
        .w2f-brand { font-weight: 600; color: #60A5FA; margin-right: 2px; }
        .w2f-target {
          color: #CBD5E1;
          max-width: 240px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .w2f-btn {
          appearance: none;
          border: 1px solid rgba(255,255,255,0.16);
          background: rgba(255,255,255,0.08);
          color: #F8FAFC;
          font-size: 11px;
          font-weight: 500;
          padding: 4px 8px;
          border-radius: 6px;
          cursor: pointer;
        }
        .w2f-btn:hover { background: rgba(255,255,255,0.16); }
        .w2f-btn-primary { background: #2563EB; border-color: #2563EB; }
        .w2f-btn-primary:hover { background: #1D4ED8; }
      </style>
      <div id="w2f-pinned-layer"></div>
      <div class="w2f-highlight" id="w2f-box"></div>
      <div class="w2f-pill" id="w2f-pill"></div>
      <div class="w2f-toolbar" id="w2f-bar">
        <span class="w2f-brand">Figmafy</span>
        <span class="w2f-target" id="w2f-target">${
          this.mode === 'multi'
            ? 'Click sections to add, then Capture All'
            : 'Hover a section and click to capture'
        }</span>
        <button class="w2f-btn" id="w2f-parent" type="button" title="Select parent element (Arrow Up)">Parent ↑</button>
        <button class="w2f-btn" id="w2f-child" type="button" title="Select previous child (Arrow Down)">Child ↓</button>
        ${
          this.mode === 'multi'
            ? '<button class="w2f-btn" id="w2f-undo" type="button">Undo</button>'
            : ''
        }
        <button class="w2f-btn w2f-btn-primary" id="w2f-capture" type="button">${
          this.mode === 'multi' ? 'Capture All (0)' : 'Capture'
        }</button>
        <button class="w2f-btn" id="w2f-cancel" type="button" title="Cancel (Esc)">Cancel</button>
      </div>
    `;

    document.documentElement.appendChild(host);
    this.host = host;
    this.shadow = shadow;
    this.highlightBox = shadow.getElementById('w2f-box') as HTMLDivElement;
    this.labelPill = shadow.getElementById('w2f-pill') as HTMLDivElement;
    this.toolbarLabel = shadow.getElementById('w2f-target') as HTMLSpanElement;
    this.captureBtn = shadow.getElementById('w2f-capture') as HTMLButtonElement;
    this.pinnedContainer = shadow.getElementById('w2f-pinned-layer') as HTMLDivElement;

    shadow.getElementById('w2f-parent')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.selectParent();
    });
    shadow.getElementById('w2f-child')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.selectChild();
    });
    shadow.getElementById('w2f-undo')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.selectedElements.pop();
      this.renderPinnedOverlays();
    });
    shadow.getElementById('w2f-capture')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.confirmSelection();
    });
    shadow.getElementById('w2f-cancel')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.cancel();
    });

    window.addEventListener('mousemove', this.handleMouseMove, true);
    window.addEventListener('click', this.handleClick, true);
    window.addEventListener('keydown', this.handleKeyDown, true);
    window.addEventListener('scroll', this.handleScrollOrResize, true);
    window.addEventListener('resize', this.handleScrollOrResize, true);
  }

  stop(): void {
    this.active = false;
    window.removeEventListener('mousemove', this.handleMouseMove, true);
    window.removeEventListener('click', this.handleClick, true);
    window.removeEventListener('keydown', this.handleKeyDown, true);
    window.removeEventListener('scroll', this.handleScrollOrResize, true);
    window.removeEventListener('resize', this.handleScrollOrResize, true);

    if (this.host && this.host.parentNode) {
      this.host.parentNode.removeChild(this.host);
    }
    this.host = null;
    this.shadow = null;
    this.highlightBox = null;
    this.labelPill = null;
    this.toolbarLabel = null;
    this.captureBtn = null;
    this.pinnedContainer = null;
  }

  private describeElement(el: Element): string {
    const tag = el.tagName.toLowerCase();
    const idPart = el.id ? `#${el.id}` : '';
    const firstClass =
      typeof el.className === 'string'
        ? el.className
            .trim()
            .split(/\s+/)
            .filter(Boolean)[0]
        : undefined;
    const clsPart = firstClass ? `.${firstClass}` : '';
    const rect = el.getBoundingClientRect();
    return `${tag}${idPart}${clsPart} · ${Math.round(rect.width)}×${Math.round(rect.height)}`;
  }

  private renderPinnedOverlays(): void {
    if (!this.pinnedContainer) return;
    this.pinnedContainer.innerHTML = '';

    this.selectedElements.forEach((el, idx) => {
      if (!document.contains(el)) return;
      const rect = el.getBoundingClientRect();
      const box = document.createElement('div');
      box.className = 'w2f-pinned-box';
      box.style.top = `${Math.max(0, rect.top)}px`;
      box.style.left = `${Math.max(0, rect.left)}px`;
      box.style.width = `${Math.max(2, rect.width)}px`;
      box.style.height = `${Math.max(2, rect.height)}px`;

      const badge = document.createElement('div');
      badge.className = 'w2f-pinned-badge';
      badge.textContent = String(idx + 1);
      box.appendChild(badge);
      this.pinnedContainer!.appendChild(box);
    });

    if (this.captureBtn && this.mode === 'multi') {
      this.captureBtn.textContent = `Capture All (${this.selectedElements.length})`;
    }
  }

  private updateHighlight(): void {
    if (!this.activeTarget || !this.highlightBox || !this.labelPill) return;
    const rect = this.activeTarget.getBoundingClientRect();
    this.highlightBox.style.display = 'block';
    this.highlightBox.style.top = `${Math.max(0, rect.top)}px`;
    this.highlightBox.style.left = `${Math.max(0, rect.left)}px`;
    this.highlightBox.style.width = `${Math.max(2, rect.width)}px`;
    this.highlightBox.style.height = `${Math.max(2, rect.height)}px`;

    const desc = this.describeElement(this.activeTarget);
    this.labelPill.textContent = desc;
    this.labelPill.style.display = 'block';
    const pillTop =
      rect.top > 30 ? rect.top - 26 : Math.min(window.innerHeight - 28, rect.bottom + 6);
    this.labelPill.style.top = `${Math.max(4, pillTop)}px`;
    this.labelPill.style.left = `${Math.max(4, Math.min(window.innerWidth - 220, rect.left))}px`;

    if (this.toolbarLabel) {
      this.toolbarLabel.textContent = desc;
    }
  }

  private selectParent(): void {
    if (!this.activeTarget) return;
    const parent = this.activeTarget.parentElement;
    if (parent && parent !== document.documentElement) {
      this.childHistory.push(this.activeTarget);
      this.activeTarget = parent;
      this.updateHighlight();
    }
  }

  private selectChild(): void {
    const prev = this.childHistory.pop();
    if (prev && document.contains(prev)) {
      this.activeTarget = prev;
      this.updateHighlight();
    }
  }

  private toggleMultiTarget(target: Element): void {
    const existingIdx = this.selectedElements.indexOf(target);
    if (existingIdx >= 0) {
      this.selectedElements.splice(existingIdx, 1);
    } else {
      // Remove any existing selections contained inside target or containing target to prevent duplicate content
      this.selectedElements = this.selectedElements.filter(
        (existing) => !existing.contains(target) && !target.contains(existing),
      );
      this.selectedElements.push(target);
    }
    this.renderPinnedOverlays();
  }

  private confirmSelection(): void {
    const chosen =
      this.mode === 'multi'
        ? this.selectedElements.length > 0
          ? [...this.selectedElements]
          : this.activeTarget
            ? [this.activeTarget]
            : []
        : this.activeTarget
          ? [this.activeTarget]
          : [];

    const cb = this.callbacks;
    // Remove overlay BEFORE invoking onSelect so overlay is NEVER captured
    this.stop();
    if (chosen.length > 0 && cb) {
      cb.onSelect(chosen);
    } else {
      cb?.onCancel();
    }
  }

  private cancel(): void {
    const cb = this.callbacks;
    this.stop();
    cb?.onCancel();
  }

  private handleMouseMove = (event: MouseEvent): void => {
    if (!this.active) return;
    const target = document.elementFromPoint(event.clientX, event.clientY);
    if (!target || target === this.host || isExtensionUiElement(target)) return;
    if (target === document.documentElement) return;

    if (target !== this.activeTarget) {
      this.activeTarget = target;
      this.childHistory = [];
      this.updateHighlight();
    }
  };

  private handleClick = (event: MouseEvent): void => {
    if (!this.active) return;
    const composed = event.composedPath();
    if (this.host && composed.includes(this.host)) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    if (!this.activeTarget) return;

    if (this.mode === 'multi') {
      this.toggleMultiTarget(this.activeTarget);
    } else {
      this.confirmSelection();
    }
  };

  private handleKeyDown = (event: KeyboardEvent): void => {
    if (!this.active) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.cancel();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.selectParent();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.selectChild();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      this.confirmSelection();
    }
  };

  private handleScrollOrResize = (): void => {
    if (!this.active) return;
    if (this.activeTarget) this.updateHighlight();
    if (this.mode === 'multi') this.renderPinnedOverlays();
  };
}
