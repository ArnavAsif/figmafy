# Web2Figma

**Web2Figma** captures websites in Chrome and converts their DOM structure, CSS, typography and images into editable Figma layers. Copy into an open design or download a `.fig` file for Figma Drafts. Both actions work without installing a Figma plugin. For repeated imports, download a ZIP and drop it into Figmafy on the open design page.

All processing runs **100% locally** inside Chrome and Figma. No backend server, no paid API, no analytics, and no Chrome Web Store developer account are required.

**Claude automation (optional):** the Figmafy MCP server lets Claude open websites, capture them at several widths and import them into an open Figma file. It runs on your computer and connects to the extension and plugin over `localhost` only. See [apps/mcp-server/README.md](apps/mcp-server/README.md). To set it all up on a new PC, give Claude [SETUP_FOR_CLAUDE.md](SETUP_FOR_CLAUDE.md).

**Full Page Capture** at the current tab size keeps running if you switch to another tab. A chosen width (Desktop, Laptop, Tablet, Mobile, Custom) opens in a background tab at exactly that width, so you can keep working. The toolbar icon and a note on the page show the progress. Motion recording still needs the tab to stay active. With images enabled, Figmafy can briefly scroll to embedded players and widgets and save visible iframe crops as still images. It uses the active tab screenshot permission and keeps the surrounding page editable. Covered or oversized frames may be skipped. Close any unwanted dialogs before capture so they aren't included in the design.

Open **Text fonts** in Capture Preview to see the families used by the exported layers. When Chrome can read a loaded web font, Figmafy resolves its internal family and style names and caches the used glyph outlines for Copy to Figma and .fig files. Font files are not installed. Editing requires the corresponding fonts in Figma. Restricted fonts, unsupported scripts and unavailable web fonts may render differently.

---

## Architecture

```text
web2figma/
├── apps/
│   ├── chrome-extension/     # Manifest V3 Chrome Extension (React + TS + Vite)
│   ├── figma-plugin/         # Official Figma Plugin API importer (TS + React + Vite)
│   └── mcp-server/           # @figmafy/mcp: local MCP server, CLI and localhost bridge for Claude
├── packages/
│   ├── shared-schema/        # Versioned Web2Figma Design JSON schema, validator & sanitizer
│   ├── asset-manager/        # Asset registry, CORS-safe fetch, MIME detection, ZIP export/import
│   └── converter/            # DOM & Computed CSS -> Figma layout, paint, typography converter
├── tests/                    # Automated Vitest suite (schema, converter, assets, E2E archetypes)
└── docs/
    ├── INSTALLATION.md       # Step-by-step local Chrome & Figma setup
    ├── DEVELOPMENT.md        # Architecture, scripts, schema details & extension guide
    ├── TROUBLESHOOTING.md    # Common issues, CORS, fonts, and Figma import fixes
    └── MCP.md                # MCP bridge architecture, security and release notes
```

---

## Key Features

### Chrome Extension (Manifest V3)
- **Four Capture Modes**:
  - **Full Page Capture**: Explicit state machine with bounded lazy-load scroll sweep, infinite-scroll loop protection, sticky/fixed header coordinate alignment, and guaranteed scroll restoration.
  - **Selected Section Capture**: Shadow-DOM-isolated visual picker overlay with hover highlight, element badge, `Parent ↑` / `Child ↓` hierarchy stepping, click-to-capture, and `Esc` cancel (automatically removed before DOM capture).
  - **Multi-Section Capture**: Pin multiple sections across a page with numbered overlays (preventing duplicate/nested overlaps) and merge them cleanly into one organized vertical design document.
  - **Visible Viewport Capture**: Captures only elements intersecting the currently visible viewport.
- **Interactive State & Stability Controls**:
  - Captures wait for fonts and images, settle finite animations and pause looping CSS effects while measuring editable layers.
  - Turn on the three-second capture delay in Settings to open menus or position a hover state before measurement.
  - **Shadow DOM & Video Posters**: Traverses open Shadow DOM Web Components and extracts `<video poster="...">` or untainted video frames.
- **Responsive Viewport Options**:
  - **Current Tab** (captures the live tab at its exact current width)
  - **Simulated Viewport Window** (`Desktop 1440px`, `Laptop 1280px`, `Tablet 768px`, `Mobile 390px`, or `Custom 320–2560px`) — opens a temporary sized Chrome window so CSS responsive media queries genuinely re-evaluate before capture.
- **Visual Fidelity Validation & Capture Preview**:
  - Thumbnail preview, page dimensions, element/text/image/SVG/unsupported/missing-asset counters.
  - **Capture Quality Report**: Honest fidelity score (0–100, never falsely claiming 100% when mismatches exist), editable vs hybrid-partial node counts, Auto Layout vs coordinate fallback counts, unsupported CSS breakdown, and approximate viewport pixel similarity comparison against the real browser screenshot.
  - **Copy to Figma** and **Download .fig** use the same capture. **Plugin ZIP** packages the design and assets. **JSON exports** contains Download JSON and Copy Design JSON.
- **Privacy & Minimum Permissions**:
  - Uses `activeTab`, `scripting`, `storage`, `downloads`, `tabCapture`, `debugger`, and `alarms`. `debugger` is attached only to the tab being captured, only during a capture, to set its width and keep it rendering in the background; Chrome shows a "started debugging" bar meanwhile. The tab video stream is requested only for the motion and browser reference options. No audio is requested. `alarms` reconnects MCP Automation when it is turned on. `offscreen` and `clipboardWrite` let Claude copy a captured design as Figma paste data, so you can paste it with Ctrl+V or Cmd+V and keep the website's font names.
  - Optional `<all_urls>` host permission can be toggled in Settings to embed cross-origin CDN images blocked by page CORS, and is requested the first time you capture at another width.
  - Blocks Chrome internal pages (`chrome://`, `chrome-extension://`, Chrome Web Store).

### Figma Plugin (Official Figma Plugin API)
- **Local only**: `networkAccess.allowedDomains` lists only `ws://localhost:3847`–`3850`, used by the optional Claude connection to the Figmafy MCP server on the same computer. Manual ZIP and JSON imports make no network requests.
- **Import Modes**: Upload `.zip`, upload `.json`, or paste Design JSON directly into the plugin's **Paste Design JSON** tab (backwards compatible with v1.0.0 and v1.1.0 exports).
- **Editable Layer Generation**:
  - Frames, nested Frames, editable Text nodes (including **Rich Text Inline Runs** via `setRangeFontName`, `setRangeFontSize`, `setRangeFills`, `setRangeTextDecoration`, `setRangeLetterSpacing`, and `setRangeHyperlink`), Images (`figma.createImage`), inline SVGs (`figma.createNodeFromSvg`), Rectangles, Ellipses (`figma.createEllipse`), Lines, and Groups.
  - Full visual fidelity: multi-layer stacked backgrounds (solid + multiple gradients + multiple images in accurate paint order), `backdrop-filter: blur()` → Figma `BACKGROUND_BLUR`, `mix-blend-mode` → `blendMode`, `text-shadow` → text `DROP_SHADOW`, 2D CSS rotation decomposition, and CSS `z-index` visual stacking order sorting.
  - Flexbox -> Figma Auto Layout (`HORIZONTAL` / `VERTICAL`, `itemSpacing`, `padding`, `primaryAxisAlignItems`, `counterAxisAlignItems`, `layoutWrap`, and `layoutPositioning: 'ABSOLUTE'` for absolute children).
  - 2D CSS Grids preserved accurately with exact coordinates + `gridInfo` metadata.
  - Repeated sibling card/item semantic numbering (`Product Card 01`, `Product Card 02`, ...).
  - Font loading via `figma.loadFontAsync()` with safe fallback chain (`Requested -> CSS Fallbacks -> Inter -> Roboto`) and transparent fallback reporting.
  - Side-by-side canvas placement when importing multiple viewports (Desktop, Tablet, Mobile) onto the same page.
  - Security validation on import: strict JSON schema check, prototype-pollution stripping, SVG script/event-handler sanitization, and ZIP path-traversal (Zip Slip) & zip-bomb protection.

---

## Requirements

- **Node.js** v22 or v24 LTS recommended
- **npm**: v9+ (included with Node.js)
- **Google Chrome** (or Chromium-based browser with Developer Mode extensions)
- **Figma Design** in a browser or the desktop app. Only local plugin development requires the desktop app.

---

## Quick Start (Local Build & Run)

### 1. Install Dependencies
```bash
npm install
```
> **Windows PowerShell note**: If PowerShell blocks `npm.ps1` due to execution policy, use `npm.cmd install`, `npm.cmd run build`, and `npm.cmd test`.

### 2. Build Everything
```bash
npm run build
```
Individual build targets:
- `npm run build:packages` — builds `shared-schema`, `asset-manager`, `converter`
- `npm run build:extension` — builds the Chrome Extension into `apps/chrome-extension/dist/`
- `npm run build:plugin` — builds the Figma Plugin into `apps/figma-plugin/dist/`

### 3. Run Automated Tests, Typecheck & Lint
```bash
npm test
npm run typecheck
npm run lint
```

### 4. Load the Chrome Extension Locally (No Chrome Web Store Fee)
1. Open Chrome and go to `chrome://extensions/`.
2. Turn on **Developer mode** (toggle in the top-right corner).
3. Click **Load unpacked**.
4. Select the folder: `apps/chrome-extension/dist`
5. Pin **Figmafy** to your Chrome toolbar.

### 5. Optional Figma plugin for ZIP and JSON
1. Open the **Figma Desktop App** and open any design file.
2. From the top menu go to **Plugins → Development → Import plugin from manifest...**
3. Select the file: `apps/figma-plugin/manifest.json`
4. Run the plugin via **Plugins → Development → Figmafy**.

---

## End-to-End Workflow

1. Navigate to any accessible `http://` or `https://` website in Chrome.
2. Click the **Figmafy** icon in the Chrome toolbar.
3. Choose **Full Page**, **Section**, or **Viewport** capture mode and your viewport option.
4. Click **Capture Website** (or **Pick Section on Page** and click any section).
5. Review the **Capture Preview** (thumbnail, layer counts, asset counts, and warnings).
6. Choose **Copy to Figma**, then focus an editable Figma Design canvas and press Ctrl+V or Cmd+V. To save a separate design, choose **Download .fig** and drag the saved file into [Figma Drafts in the file browser](https://help.figma.com/hc/en-us/articles/360041003114-Import-files-to-the-file-browser).
7. For repeated imports, use **Plugin ZIP**. Drop one or more ZIP files anywhere in the open Figmafy plugin, including while another file is importing. Each capture keeps the browser coordinates and adds a frame to the right with a 120 px gap. Click the file picker instead to review the capture and optionally apply Auto Layout.

### Recording and layout checks

Choose **Current Tab** with **Full Page** or **Visible Viewport**. Keep the popup open until capture completes. Close sensitive overlays first. Motion recording and screenshots can include visible tab content.

- **Settings ? Motion GIFs** defaults to **Auto**. Figmafy checks for animations and media before opening a stream. Choose **Off** to skip recording or **Always** to sample even if detection misses an effect. **Viewport** records the current screen for four seconds. **Full Page** starts there and can sample two more screens with running effects, video or canvas content. Each changing region becomes a separate looping GIF above the editable layers. Use **Play GIF** in Capture Preview to check the result.
- Some completed CSS fade-ins can replay during recording. Scroll to the animation you care about before starting. Hover effects, scroll interactions and sound do not transfer to Figma. If nothing moves, check the capture warning.
- **Advanced settings → Hide cookie & chat widgets** temporarily hides known widgets during capture. It leaves consent choices unchanged. Close other overlays before recording.
- **Settings ? Add screenshot overlay to next capture** places a browser reference over the editable layers. Hide the **Browser reference** frame in Layers to edit and compare the design. The separate motion layer can also be hidden. Very long pages may have a partial reference. Check capture warnings.
- The importer adds a prototype starting point for each top-level frame. Select the frame and use **Present** to see [animated GIF playback](https://help.figma.com/hc/en-us/articles/360041486873-Use-animated-GIFs-in-prototypes). Figma controls the play icon and playback availability.

---

## Known Platform Limitations

The native exporters use `@figit/fig-kiwi` and depend on Figma's internal formats. Figma updates may affect compatibility. SVG paths and basic shapes become editable vectors. More complex SVGs with filters, masks or unsupported paints use image fills. The popup reports those conversions and missing images. Web fonts and complex layouts may differ. The plugin workflow remains available for additional SVG support and font fallback reporting.

- **CSS 1:1 Parity**: Complex CSS features without direct Figma equivalents (`clip-path`, `backdrop-filter`, CSS animations/transitions, `transform: matrix3d`, complex `grid-template-areas`, `<iframe>` / `<video>` internals) are approximated using bounding boxes and preserved in node metadata.
- **Cross-Origin Images (CORS)** may be missing when a CDN blocks access. Enable **Cross-Origin Image Fetch** in Settings and recapture the page to retry.
- **Custom Web Fonts** may require installation in Figma. The optional plugin reports substitutions.
- **Copy Design JSON**: Pasting raw JSON directly onto the Figma canvas will not create layers; always paste it into the **Paste Design JSON** tab inside the Web2Figma Figma Plugin.

---

## Additional Documentation

- [docs/INSTALLATION.md](docs/INSTALLATION.md) — Detailed installation steps and verification
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) — Architecture, schema reference, and testing checklist
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) — Common errors and fixes
- [apps/mcp-server/README.md](apps/mcp-server/README.md) — Claude (MCP) automation setup, tools and security
- [docs/MCP.md](docs/MCP.md) — MCP bridge architecture, tests and release process
