// @vitest-environment jsdom
import React, { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { NumberField } from '../apps/chrome-extension/src/popup/components/NumberField.js';

it('lets users replace 320 with 2500 or 900 before enforcing the viewport range', () => {
  vi.stubGlobal('React', React);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const onCommit = vi.fn();
  try {
    act(() => root.render(createElement(NumberField, { label: 'Width', value: 320, min: 320, max: 2560, onCommit })));
    const input = container.querySelector('input')!;
    for (const text of ['2500', '900', '3000']) {
      input.focus();
      onCommit.mockClear();
      for (let n = 0; n <= text.length; n++) {
        const draft = text.slice(0, n);
        act(() => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, draft);
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        expect(input.value).toBe(draft);
      }
      expect(onCommit).not.toHaveBeenCalled();
      act(() => input.blur());
      expect(onCommit).toHaveBeenCalledWith(Math.min(Number(text), 2560));
    }
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
