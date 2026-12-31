# Changelog

## 1.8.29

- Outlined text (`-webkit-text-stroke`, often with clear letters) is captured as text with a stroke. It was missing, or filled. Icons in icon fonts keep their stroke too.
- Text set in italics with a font that has no italic leans in the paste as it does in the browser. It stood upright.
- A marquee stays as the visitor sees it. Items with the same words, one filled and one outlined, were taken for loop copies and removed, which left holes in the row. Sliders no longer lose a copy that shows.
- `-webkit-text-fill-color` is used as the text's colour when it differs from `color`.

## 1.8.28

- Text on a curve (round badges like "Raw Honey ✶ Nature") looks as it does on the page: its own font, colour and size, and not cut off at the edge of its box. It was black, in Times and cropped. The letters are editable shapes, as Figma has no such text in SVGs.
- Other SVG text in a web font keeps that font and its colour the same way.
- Elements turned with a 3D transform (`perspective() rotateZ(-90deg)`, `translate3d() rotate(-90deg)`, as Elementor and GSAP write them) stand where the browser draws them. A vertical "Follow Us" landed too far to the left and too high.
- An SVG is cut at its box only when the page cuts it there.
- `npm run test:visual` captures pages with the layouts fixed so far in Chromium and compares every one with the browser.

## 1.8.27

- Vertical text ("Follow Us" beside a page, side tabs) stands vertically in Figma, as editable text. It was written horizontally, upside down when the site also turned it.
- Endless fades (a scroll hint's dot, blinking lights, fluttering wings) are captured at their clearest instead of at a random moment, when they were faint or missing. Slideshows and button ripples stay as they stand.
- Mirrored elements that are also tilted in 3D keep their flip.

## 1.8.26

- Mirrored parts of a page are mirrored in Figma: shape dividers (drips, waves), pictures, backgrounds, icons, `::before`/`::after`, gradients and text flipped with `scaleX(-1)`, `scaleY(-1)`, `scale: -1 1` or `rotateX/rotateY(180deg)`. They were upside down, or turned by 180 degrees. They use Figma's own flip, so they stay editable.
- A flip card shows the face the page shows, not its hidden back.
- A box with only some round corners no longer gets four.

## 1.8.25

- The popup stays with you while motion is recorded. Chrome closes the toolbar popup when a tab recording starts, and the recorder inside it ended with it. Motion is now recorded in the background, and the popup comes back with its progress.
- Motion GIFs and the browser reference are read from the tab at its own size. They could get black bars around the page, a wrong position and only a few frames.
- Theme previews (ThemeForest "full screen preview") and other pages that only show a website in a frame are captured as that website, over its full height. Chrome asks once for website access. Motion GIFs are not recorded for these pages.
- The OK or ! on the toolbar icon and the finished result belong to the page they were made from. Another tab, a new page or a reload starts fresh.
- Icons and arrows drawn with `::before` and `::after` (menu arrows, cart and grid icons) stand exactly where the browser draws them, measured on the page instead of worked out from the CSS.
- A menu link with padding and no arrow keeps its height beside the links that have one, link text beside an arrow is never lost, and labels in links with a tall line sit on the page's baseline.

## 1.8.24

- Text keeps the website's font family with a real weight. Font files often carry the weight in their family name (Google's Poppins Medium is "Poppins Medium", its variable Figtree is "Figtree Light"), and Figma then listed "Inter Bold" or "Figtree Light" as a new, missing font. They are now Inter Bold, Poppins Medium and Figtree at each text's own weight, also for pages that name one CSS family per weight (`Inter-Bold`) and for hashed names (`__Inter_a1b2c3`). Styles are spelled as Figma lists them (Inter "Semi Bold", every other Google font "SemiBold"), and the weight is the one the browser draws.
- Pasted text no longer comes out blank in a Figma file that already uses its font. Figma lays out pasted text only when it has to load the font, so Inter Light, Extra Bold and italics, and any font already in the file, were invisible until edited.
- A weight that Figma's copy of a Google font lacks (Open Sans Medium, Space Grotesk and JetBrains Mono SemiBold, Sora Medium, Bebas Neue Bold) uses the closest one it has instead of showing as a missing font.
- Emoji and symbols used as icons are pasted as pictures. They were empty boxes before.
- Joined font names such as `SourceCodePro` become the Google font "Source Code Pro", and font files with their names wiped no longer leave an unreadable style name.
- Desktop, laptop, tablet, mobile and custom widths are captured in a background tab laid out at exactly that width, also when it is wider than the screen. You can keep working in other tabs and apps: the page keeps rendering, so sections no longer come out empty. This uses Chrome's `debugger` permission, and Chrome shows a "started debugging" bar until the capture is done.
- Switching to another tab during a normal capture no longer stalls it.
- Progress stays visible after the popup closes: a percentage on the toolbar icon and a note on the page.
- A finished capture is kept until you close Chrome, instead of being lost when Chrome stops the idle extension.
- Cancel works when the popup was reopened on another tab, and a reopened popup shows an error instead of waiting forever.
- A covered MCP capture window keeps rendering without taking the focus.
- Bangla, Arabic, Hebrew, Japanese, Thai and other scripts stay visible after a paste, and so do symbols and emoji that no font covers.
- Radial and conic gradients keep their centre, shape and size, slanted gradients run from corner to corner in any box, and Tailwind 4 gradients (`to top in oklab`) no longer come out upside down. Repeating patterns, gradient borders and gradient words are kept.
- CSS masks with a gradient, `clip-path` shapes (also `shape()` and `calc()` corners), `clip: rect()` and rotated elements are drawn as the browser draws them. Icons cut out by a mask with an empty second layer (Framer) are no longer white squares.
- Icons that an `<svg>` takes from a sprite, on the page or in another file, are no longer empty.
- Sections and cards that appear only while they are on screen are captured, also when the site fades them out again above or below the window, or waits until the whole card is visible.
- Layers follow the browser's paint order inside Auto Layout too, so a title over a full-size picture or video is no longer buried under it.
- Links keep their underline in pasted text, with its own colour, also when a parent link draws it. A see-through underline kept for hover is left out. Text cut with "…" ends where the page cuts it.
- Text sits on the page's baseline for every font (Arabic and Bangla ones stood 2 to 5 px low), footnote marks stay raised, `capitalize` is applied, and links set apart by a margin no longer close up.
- CSS colour filters (`invert`, `brightness`, `grayscale`, ...) also repaint SVG logos, text and boxes; before, only photos had them. `clip-path: url(#id)` cuts its shape, and an SVG logo keeps its proportions in a wider `<img>`.
- Videos and players inside web components (`<vimeo-video>`, `<mux-player>`) are captured, up to 20 embeds and 24 videos a page.
- A popup that pins the page no longer stops the sections below from loading, and it stays on top of the page in Figma.
- `::before` and `::after` in a flex box stand beside their neighbour (three-bar menu buttons became one line), an outline made with `box-shadow` on an empty button becomes a border, and the hidden value of a tick box is not written out.
- A slider beside other content stays closed instead of running over the next column, and a slide whose picture never loaded is replaced by one that did.
- Videos that the page may not read, and WebGL artwork further down a long page, are captured from the screen instead of being left empty.
- Icons centred with `translate: -50% -50%` on `::before` and `::after` sit in the middle of their button.
- The page frame clips what the browser hides past the edge, such as a scrolling logo strip.
- Web fonts loaded from another site's stylesheet, sections driven by scroll timelines (held as they stand in the middle of the window), and late sections on a busy computer are captured.
- Cards laid over a demo or picture stay on top when their wrapper has no height (Stripe), gradient borders made with an intersected mask are thin borders again instead of filled boxes, and `::before`/`::after` shrink with a scaled card (Shopify).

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
