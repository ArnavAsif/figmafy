# Changelog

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
