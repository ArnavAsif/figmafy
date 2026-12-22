---
name: figmafy
description: Use whenever the user gives a website link and says "figmafy" (e.g. "figmafy https://site.com", "https://site.com figmafy it"). Captures the homepage plus every page linked in the header and footer, at desktop and mobile widths, into a NEW Figma design draft with the Figmafy Chrome extension + Figma plugin, verifies every frame before reporting, then notifies the user.
---

# Figmafy a website into a new Figma draft

The user writes in Banglish (Bengali in Latin letters). Reply the same way, short and plain.

This skill's master copy is `.claude/skills/figmafy/SKILL.md` in the web2figma repo
(github.com/ArnavAsif/web2figma). When the user corrects the workflow, update it there and commit,
so every PC and every Claude account behaves the same.

Tools: `mcp__figmafy__*` (capture and import), computer-use (`mcp__computer-use__*`) for Figma Desktop,
the built-in browser (`mcp__Claude_Browser__*`) for reading the site, `PushNotification` at the end.

## Hard rules

1. **Never capture a page that is not a real page.** Check every URL before capturing (step 2). Skip
   404s, any non-200 status, and pages whose content is a "404 / page could not be found" screen.
   List the skipped URLs in the final report. Do not put them in Figma.
2. **Never report "done" before checking the result in Figma** (step 6). If a check fails, fix it
   first, then report. If something could not be checked, say exactly what.
3. Same-domain pages only, unless the user asks for external links. Drop `#` anchors, `mailto:`,
   `tel:` and duplicates.
4. Ask before downloading anything. Never install paid/commercial fonts taken from a website.

## Steps

### 1. Preflight
- If the `mcp__figmafy__*` tools do not exist in this session, Figmafy is not set up on this PC:
  follow `SETUP_FOR_CLAUDE.md` in the web2figma repo first.
- `get_connection_status`. The Chrome extension must be connected (it cannot be started from here;
  if not connected, tell the user to open Chrome with Figmafy on, or use `pair_components`).
- The Figma plugin often closes between jobs: check the connection again before every import.

### 2. Collect pages and check them
- Open the homepage in the built-in browser and read the links inside `header` and `footer`.
- Keep the order: homepage first, then header links in order, then footer links not seen yet.
- Check each URL's real status, for example in the page:
  `await Promise.all(urls.map(u => fetch(u, {redirect:'follow'}).then(r => [u, r.status])))`
  and, for any page that still looks suspicious, navigate to it and look for a 404 heading.
  Remove every 404 or error page from the list.

### 3. Fonts
- Read `document.fonts` / computed `font-family`. Google Fonts are already in Figma: nothing to do.
- Free/OFL fonts missing locally: offer to download from the official source (ask first), install
  through the terminal or let the user click Install, restart Figma.
- Paid fonts: list them and where to buy; they will fall back in Figma. Say so in the report.

### 4. Figma Desktop: new draft + plugin
- `request_access` for "Figma". Figma must **not be minimized** (behind other windows is fine).
  If it is minimized, ask the user to restore it.
- New draft (works in the background): `app_click` the tab bar "New file" button, then
  "New Design file".
- Renaming and starting the plugin only accept real input, so ask `request_full_control` once,
  say why, and then:
  - double-click the file title at the top left, `ctrl+a`, type `<Site name> — Figmafy`, Enter;
  - click empty canvas, `ctrl+/`, type `Figmafy`, click the **Figmafy (Development)** result.
  - `release_full_control` when no full-screen step is left.
- Confirm with `get_connection_status` that the plugin shows the new file name.

### 5. Capture and import
- Start as early as possible (captures run in Chrome while Figma is being prepared; the job waits
  for the file and continues by itself):
  `capture_and_import` with `urls` in page order (each `{url, pageName}`), `viewports: ["desktop","mobile"]`,
  `fileName: "<Site name> — Figmafy"`, `pageName: "Page 1"`, `settleSeconds: 8`.
- `pageName: "Page 1"` is required: the user's Figma is on the free Starter plan (max 3 pages per
  file), so one Figma page per URL fails after the third page. All frames go on Page 1.
- `settleSeconds: 8`: many sites reveal sections on scroll (opacity 0 until in view). With the
  default wait, the lower sections come out empty on desktop.
- Frames are placed left to right in import order: Home desktop, Home mobile, next page desktop,
  next page mobile, and so on. If the order ends up wrong, clear Page 1 (select all, Delete) and
  re-import all captures in order with `import_to_figma` + `reimport: true`.

### 6. Verify (mandatory, before telling the user anything is done)
For every frame:
- `get_quality_report`: every item captured and imported, no failed layers, no missing assets.
- A `PAGE_HIDDEN` warning means the capture window was covered by another window and Chrome paused
  the page: lazy sections, widgets and scroll effects are incomplete. Do not fix that by hand:
  capture that page again while nothing covers the Chrome capture window (minimise Claude/Figma
  or move them aside, or ask the user to). If it keeps happening on Windows, ask the user to set
  `chrome://flags/#calculate-native-win-occlusion` to Disabled and relaunch Chrome.
- Compare desktop vs mobile of the same page: element and text counts should be similar. A desktop
  frame with far fewer text elements than its mobile frame is missing sections → recapture that
  page with a longer `settleSeconds` (10–12) and re-import.
- `get_capture_preview` with `source: "figma"` (it shows only the top of the frame).
- Look at the whole page in Figma: full control, `shift+1` (zoom to fit), zoom/screenshot each
  frame. Check for:
  - **empty sections** (scroll-reveal content that did not appear);
  - **marquees / auto-scrolling sliders** (logo strips, project carousels): the capture freezes them
    mid-animation, so the row ends up shifted outside its section (section looks empty) or sticks
    out of the frame. Fix in Figma: `ctrl+f` → search `Marquee` (or select the row) → on each
    `Marquee Track` set **X = 0**, on each `Marquee Wrapper` turn **Clip content** on. Keep
    **every** card/logo layer in the track (the site's duplicate set too): never delete or hide
    any of them; the user needs all cards, only their position gets fixed. Check desktop
    and mobile frames of every page that has one (BrightAnts: Home logo strip, Services
    "A Glimpse of What's Possible" project slider);
  - anything wider than its frame (content not clipped): select all frames, turn **Clip content** on.
- **Compare every section with the live site in the browser, desktop and mobile, section by
  section.** A quick look at the whole frame is not enough: the user finds the small things.
  Known capture artifacts and their fixes:
  - **Odometer / rolling counters** (digit columns, e.g. Docker "30M+", Mews "476%"): the frame
    stops mid-roll and shows wrong digits or two digits on top of each other. Fix: move each digit
    strip so the right digit shows (Y = −index × row height), or type the final value into the
    visible digit text and widen its clipped parents. On mobile, if a static overlay already holds
    the final number, hide the rolling columns under it.
  - **Inline bold/span pieces** (e.g. "The **Terminix It Guarantee** means…", "like a real
    partnership."): they come out as separate text layers that overlap or leave a paragraph
    indent. Merge them into one text layer (style the bold part), set paragraph indent 0, delete
    the loose pieces, move any closing quote icon after the text.
  - **Scroll-driven animations** (cards scaled to 10 %, grey "reveal" text): scale the cards back
    with the Scale tool (K) to the browser size; set the reveal text to its final colour.
  - **Content that only renders when on screen** (lazy logo sliders with skeleton boxes, award
    rows, WebGL/2D canvas illustrations, `<video>` with no poster, Wistia iframes): recapturing
    does not help. Build the missing piece in the browser and paste it into Figma as SVG:
    in the site's own tab collect the SVG/image/canvas (canvas.toDataURL, video frame drawn on a
    canvas, same-origin `<img>` drawn on a canvas), wrap it in one `<svg>` sized like the element
    (give each source SVG unique class/id prefixes so styles do not clash), copy it with a
    temporary button that runs `document.execCommand('copy')` on a textarea (the Clipboard API is
    blocked), then select the target frame in Figma and `ctrl+v`; set X/Y from the element's
    offset in its section. Remove the temporary button afterwards. For a Wistia video use the
    oEmbed `thumbnail_url` and capture that image URL with `capture_viewport`, then copy its fill
    (`ctrl+alt+c` / `ctrl+alt+v`) onto the placeholder and hide the placeholder children.
  - **Illustration blank on desktop but present on mobile**: copy it from the mobile frame.
  - **Layer hidden behind another** (e.g. a promo card under the hero image): bring it to front
    (`ctrl+shift+]`).
- Keep the Figmafy plugin window open until verification is finished: closing it ends the plugin
  session and `get_capture_preview source:"figma"` stops working for that job.
- Figma keyboard care: shortcuts only reach the canvas when Figma has focus (click the right
  panel first), typing while not in text edit mode triggers tool shortcuts (letters) or opacity
  (digits), and clicking the right edge of a layer row can toggle its lock/eye. Check with a
  screenshot after each multi-step edit and undo one step at a time if something vanished.
- Re-check after every fix. Only then go on.

### 7. Report and notify
- `PushNotification` (one line: site, frames imported, anything the user must act on).
- In chat: the Figma link the tool returned, pages done in order, pages skipped (404 etc.) and why,
  fonts substituted, fixes made, and anything that still needs the user's hand. Be honest about
  what was not verified.

## Things only the user can do
- Delete Figma pages or frames they no longer want (Figmafy cannot delete pages).
- Install the Chrome extension, sign in to Figma, upgrade the Figma plan.
