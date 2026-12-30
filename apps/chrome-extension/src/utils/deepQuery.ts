/** Like `document.querySelectorAll`, but also inside open shadow roots (`<vimeo-video>`, `<mux-player>`). */
export function deepQuery<T extends Element>(selector: string, root: Document | ShadowRoot = document): T[] {
  const found = Array.from(root.querySelectorAll<T>(selector));
  for (const el of Array.from(root.querySelectorAll('*'))) {
    if (el.shadowRoot) found.push(...deepQuery<T>(selector, el.shadowRoot));
  }
  return found;
}

/** The element that stands for `el` in the page itself: the outermost shadow host around it. */
export function pageElement(el: Element): Element {
  let shown = el;
  for (let root = shown.getRootNode(); root instanceof ShadowRoot; root = shown.getRootNode()) shown = root.host;
  return shown;
}
