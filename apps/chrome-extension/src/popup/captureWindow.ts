/** Screen area for a capture window, used only when Chrome blocks background capture. */
export function workArea() {
  const display = screen as Screen & { availLeft?: number; availTop?: number };
  return { left: display.availLeft ?? 0, top: display.availTop ?? 0,
    width: display.availWidth, height: display.availHeight,
    frameWidth: Math.max(0, window.outerWidth - window.innerWidth) };
}
