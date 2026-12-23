# Changelog

## 1.8.23

- Background images keep their CSS size, position and tile size instead of stretching over the whole box.
- Gradients keep hard edges, px and calc() stops, stops outside the box, and fades to transparent.
- An opened slider still crops tall photos to the slide, so they no longer cover the section above.
- Rating stars, ticks and arrows missing from a web font stay visible after a paste.
- Bars and rules drawn with `::before`/`::after` sit where the page shows them, above or below the text instead of over it.
- Text with its own padding inside a flex row or column keeps that padding.
- Text coloured letter by letter while scrolling is fully dark, and a sentence ending in an icon keeps its position and line breaks.

## 1.8.22

- Lazy and scroll-triggered content is captured complete. Each scroll step waits until the visible part of the page stops changing (sections an observer mounts, counters that count up or roll, entrance transitions, images loading) instead of a fixed 180 ms. Pages that keep their scripts asleep until the visitor moves the mouse or types (WP Rocket, Perfmatters, LiteSpeed) are woken first. Text coloured letter by letter while it scrolls past keeps its final colour. A loaded image still hidden under its skeleton or shimmer box is shown.
- Cross-origin widgets and WebGL in MCP captures. A capture window that really is the requested width may read its own pixels, so embedded widgets (Trustpilot reviews, video players) and WebGL canvases come out as images instead of empty boxes.
- A covered capture window is noticed. Chrome pauses animations and lazy loading in a window that another window covers. The capture brings its window to the front and waits for it, and reports `PAGE_HIDDEN` when that fails, so the page can be captured again. On Windows, turning off chrome://flags/#calculate-native-win-occlusion avoids it.
- Sentences stay one text layer. A sentence in a `div` with a bold phrase, a footnote link that is an `inline-block` tap target, or an icon after its last word (a closing quote mark) is one editable text layer; the icon keeps its own layer at its place.
- Layers inside a `display: contents` wrapper are stacked where the browser paints them, so a promo card placed after a hero image is no longer hidden under it.
- Marquees are captured at their first frame, so a looping logo row no longer sits shifted out of its section.

## 1.8.21

- Carousels, sliders and horizontal scrollers show every card, not only those in their window. When a clipped box holds a row of cards that runs past its edges, it and every ancestor that would cut the row off stop clipping. Copies made for looping (`swiper-slide-duplicate`, `slick-cloned`, repeated cards) are left out, and cards already scrolled past on the left follow the last card. A marquee that only repeats what already shows (a scrolling wordmark or logo strip) keeps its window.
- Videos are captured as a sharp still. A playing video is captured from its own frame instead of its poster, which is often a small thumbnail stretched over the whole hero. The capture waits for decoded data, gives an adaptive stream a moment to switch up from its low starting quality, skips a fade-in from black, then pauses the video, reads the frame and lets it play on.

## 1.8.20

- Hover-only decorations no longer show. A link underline or badge drawn by `::before` or `::after` and hidden until hover (`transform: scaleX(0)`, `scale: 0`, `opacity: 0`, `visibility: hidden`, or an empty box that grows on hover) is left out, so a menu no longer shows every link underlined. A shown pseudo-element now keeps its own scale and translate.
- Form fields no longer show their placeholder twice. A placeholder the site hides (`::placeholder` with `opacity: 0` or a transparent colour, as themes do under a floating label) is left out, and one that is shown keeps its own `::placeholder` colour and opacity instead of the typed-text colour (a grey "Enter your email address" no longer comes out white).

## 1.8.19

- Pasted text in Arial, Helvetica, Georgia and other operating system fonts no longer comes out blank in a Figma that lacks the font (Coralcase's model labels and Shop Now). These fonts are no longer assumed to be in Figma; the text keeps its font name and gets cached glyphs.
- One symbol without an outline (an arrow such as ➔, an emoji, an icon glyph) no longer hides the whole text layer. Only that symbol is left as an empty slot, and the copy result lists such symbols.
- Icon fonts embedded in CSS as `data:` URLs (Judge.me rating stars) are read, so their glyphs are drawn instead of being replaced with Inter.
- Bangla, Hindi, Arabic, Hebrew, Thai, CJK and other complex scripts keep their joined letters and vowel signs. They are left to Figma's shaper with a matching Noto font Figma serves, only for those characters; the text, links and style offsets are kept.
- CSS `lab()`, `lch()`, `hwb()` and `color()` (display-p3, rec2020, xyz and more) are converted to sRGB. shadcn/ui buttons, borders and text in `lab(...)` colours were lost before.
- A paragraph beside a float (a full-width infobox on a phone) is placed where its text starts, not at the top of the float.
- List bullets and numbers (`list-style-type`, `<ol start>`, `reversed`, `<li value>`, `::marker` content) are captured as text beside each item.
- `open-quote` and `close-quote` (native `<q>` marks, nested quotes, the `quotes` property and the page language) and `attr()` in generated content are drawn.
- An `<svg>` with its own CSS background, border, radius or padding keeps that box around the drawing (a white circle behind a chevron).
- A WebGL canvas that reads back empty is captured from the tab, with the content painted over it hidden for that one frame. When that is not possible the capture warns (`BLANK_CANVAS`) instead of embedding an empty picture.
- Plugin import compares Chrome's measured line breaks with how Figma would wrap the same words. When they differ (`text-wrap: balance`, a substitute font), it keeps Chrome's breaks as soft line breaks in the same editable text, and reports the layer. Wrap reports now cover 2 lines that became 1 as well as 1 that became 2.

## 1.8.18

- Links no longer turn into solid boxes. A CSS gradient that the site sizes to a hover underline (`background-size: 0 1px`) used to fill the whole link and hide its text. Gradient layers now follow `background-size`, `background-position` and `background-repeat`: an empty layer is dropped, and a thin one becomes a small rectangle in place.
- Pasted text in a system font that only one platform has (Segoe UI, Avenir, SF Pro, Helvetica Neue) stays visible on computers without that font. The text keeps its font name.
- Motion GIF recording is now off by default. Recorded clips of videos, marquees and animations were blurred and cut where they overlay the page. Captures now give clean layers. Recording can still be turned on under Settings, Motion GIFs.
- A video without a poster image, served from another domain, is captured as its current frame where the video server allows it. It no longer comes out as an empty box.
- A flex row that is allowed to wrap but sits on one line in the browser (Docker's "30M+" stats, its Download and About buttons) stays on one line in Figma. A wider fallback font no longer pushes items onto a second line over the text below.
- An inline quote mark added with `::before` or `::after` sits next to the first or last word of the text, not at the edge of the box.
- An inline SVG that cuts text out of a shape with a mask, or that uses filters, is kept as a picture of the drawing, with the page's web font. Figma reads SVG masks differently and showed these as solid blocks (Docker's footer wordmark).
- Values that a scroll handler writes into CSS variables (Docker's footer `--footer-p`) are captured as they were when that part of the page was in view, not as they are at the top of the page.

## 1.8.17

- Sections that a scroll handler slides or scales into view (Docker) are captured in their settled position instead of overlapping the next section. The capture waits for these to stop moving, also below the fold.
- An automated capture that Chrome stops answering no longer blocks every later capture with "Another automated capture is running".
- The extension can be reloaded over the MCP bridge after a rebuild.
- The extension no longer fills the Chrome Errors page with WebSocket connection errors while the MCP server is not running. It checks each port quietly first.
- The first screen is captured as it looks on load: the hero is not shifted by a scroll handler, and a sticky header keeps its top-of-page colours.
- CSS masks clip their content, so a rolling number ticker (Stripe) shows one value instead of two.
- Icons drawn as a colour cut out by a CSS mask (Docker's search icon) are captured as the icon instead of a solid square.
- Pasted text with an invisible formatting character (a word joiner) is no longer invisible in Figma.
- Inline text that React splits into several text nodes keeps its line breaks, so wrapped lines no longer overlap (Raycast).
- Pseudo-element icons with alternative text (Apple's `content: "" / ""`) appear once and show the icon itself.
- If a page scrolls itself while the capture reads the layout (Raycast), the capture moves the window back first. Before this, whole sections could land up to 1,600px too high.
- A wrapped label inside an inline button or link is no longer moved half a line down.
- Right-aligned text that does not wrap and uses `<br>` line breaks (Docker) keeps its lines and its right edge in the plugin import.

## 1.8.16

- New `copy_to_figma_clipboard` tool: copies a capture to the clipboard in Figma's paste format through the extension. Pasting with Ctrl+V keeps website font names that Figma lacks, which the plugin import cannot do. The extension needs the `offscreen` and `clipboardWrite` permissions for this.
- Pasted text no longer disappears when a website's font is missing in Figma. Font files whose internal name differs from the CSS name (Stripe's `sohne-var`) are matched by measuring, so their outlines go into the paste. A page web font that cannot be read is drawn with Inter outlines and keeps its own name.
- Elements with `display: contents` no longer clip their children or move them to the page origin (Docker header and hero).
- Wrappers whose items sit above a sibling layer move above it in Figma (Stripe hero title over its wave).
- Inline text that starts mid-line keeps its first-line offset instead of overlapping the text before it.

## 1.8.15

First release of the Figmafy MCP server.

- MCP server on stdio with 23 tools for capturing websites in Chrome and importing them into Figma.
- Local bridge on `localhost:3847` (falls back to 3848–3850) with pairing codes, hashed device tokens, origin and Host checks, rate and size limits, and chunked transfers.
- Several Claude windows share one bridge; another process takes over if the first exits.
- Jobs with retries, cancellation, duplicate detection, idempotent imports, and recovery after restart.
- `WAITING_FOR_FIGMA` state: jobs wait until the user opens the requested file with the plugin.
- Measured quality reports and browser/Figma preview images.
- CLI: `setup`, `doctor`, `status`, `pair`, `config`, `reset`.
