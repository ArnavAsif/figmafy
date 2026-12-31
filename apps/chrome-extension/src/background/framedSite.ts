export interface FramedSite { url: string; width: number; height: number }

// Runs in the page. Keep self-contained for scripting.executeScript.
export function findSiteFrame(): FramedSite | null {
  const pageHeight = Math.max(innerHeight, document.documentElement.scrollHeight);
  for (const frame of document.querySelectorAll('iframe')) {
    const { width, height } = frame.getBoundingClientRect();
    if (!/^https?:/.test(frame.src) || width < innerWidth * 0.9 || height < pageHeight * 0.7) continue;
    const style = getComputedStyle(frame);
    if (style.visibility !== 'visible' || Number(style.opacity) < 0.1 || style.pointerEvents === 'none') continue;
    // A consent wall lies over a page that has content of its own.
    if (style.position === 'fixed' && document.body.innerText.trim().length > 200) continue;
    return { url: frame.src, width: Math.round(width), height: Math.round(height) };
  }
  return null;
}

/**
 * The website that a page only shows in a frame: a theme preview (ThemeForest)
 * is a thin bar over an <iframe> of the real site. The page itself is one
 * screen high and may not read the frame, so a full-page capture of it holds
 * just the visible part. The caller captures the framed address instead.
 */
export async function framedSite(tabId: number): Promise<FramedSite | undefined> {
  const [page] = await chrome.scripting.executeScript({ target: { tabId }, func: findSiteFrame }).catch(() => []);
  const site = page?.result;
  if (!site) return undefined;
  // The visitor may have followed links inside the frame. Its present address
  // can be read once website access is allowed.
  const frames = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => ({ url: location.href, width: innerWidth, height: innerHeight, direct: window !== window.top && window.parent === window.top }),
  }).catch(() => []);
  const live = frames.find(({ result }) => result?.direct && /^https?:/.test(result.url) &&
    Math.abs(result.width - site.width) <= 1 && Math.abs(result.height - site.height) <= 1)?.result;
  return live ? { ...site, url: live.url } : site;
}
