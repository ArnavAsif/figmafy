# Web2Figma

**Web2Figma** captures websites in Chrome and converts their DOM structure, CSS, typography and images into editable Figma layers. Copy into an open design or download a `.fig` file for Figma Drafts. Both actions work without installing a Figma plugin. For repeated imports, download a ZIP and drop it into Figmafy on the open design page.

All processing runs **100% locally** inside Chrome and Figma. No backend server, no paid API, no analytics, and no Chrome Web Store developer account are required.

For **Full Page Capture** at the current tab size, keep the tab active until capture finishes. With images enabled, Figmafy can briefly scroll to embedded players and widgets and save visible iframe crops as still images. It uses the active tab screenshot permission and keeps the surrounding page editable. Covered or oversized frames may be skipped. Close any unwanted dialogs before capture so they aren't included in the design.

---

## Architecture

```text
web2figma/
├── apps/
│   ├── chrome-extension/     # Manifest V3 Chrome Extension (React + TS + Vite)
│   └── figma-plugin/         # Official Figma Plugin API importer (TS + React + Vite)
├── packages/
│   ├── shared-schema/        # Versioned Web2Figma Design JSON schema, validator & sanitizer
│   ├── asset-manager/        # Asset registry, CORS-safe fetch, MIME detection, ZIP export/import
│   └── converter/            # DOM & Computed CSS -> Figma layout, paint, typography converter
├── tests/                    # Automated Vitest suite (schema, converter, assets, E2E archetypes)
└── docs/
    ├── INSTALLATION.md       # Step-by-step local Chrome & Figma setup
    ├── DEVELOPMENT.md        # Architecture, scripts, schema details & extension guide
    └── TROUBLESHOOTING.md    # Common issues, CORS, fonts, and Figma import fixes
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
  - **Pause Animations** (reversible CSS injection freezing animations/transitions during capture) & **Wait for Images & Fonts** (`document.fonts.ready` + pending image decode).
  - **Capture State Selector**: Current State, Hover State, Open Dropdown, Open Nav Menu, Open Modal, Expanded Accordion, or Selected Tab (with optional 3-second prep countdown — never executes untrusted scripts).
  - **Shadow DOM & Video Posters**: Traverses open Shadow DOM Web Components and extracts `<video poster="...">` or untainted video frames.
- **Responsive Viewport Options**:
  - **Current Tab** (captures the live tab at its exact current width)
  - **Simulated Viewport Window** (`Desktop 1440px`, `Laptop 1280px`, `Tablet 768px`, `Mobile 390px`, or `Custom 320–2560px`) — opens a temporary sized Chrome window so CSS responsive media queries genuinely re-evaluate before capture.
- **Visual Fidelity Validation & Capture Preview**:
  - Thumbnail preview, page dimensions, element/text/image/SVG/unsupported/missing-asset counters.
  - **Capture Quality Report**: Honest fidelity score (0–100, never falsely claiming 100% when mismatches exist), editable vs hybrid-partial node counts, Auto Layout vs coordinate fallback counts, unsupported CSS breakdown, and approximate viewport pixel similarity comparison against the real browser screenshot.
  - **Copy to Figma** and **Download .fig** use the same capture. **Download ZIP for Figmafy plugin** packages the design and assets. **JSON exports** contains Download JSON and Copy Design JSON.
- **Privacy & Minimum Permissions**:
  - Uses `activeTab`, `scripting`, `storage`, `downloads`, and `tabCapture`. The tab video stream is requested only for the motion and browser reference options. No audio is requested.
  - Optional `<all_urls>` host permission can be toggled in Settings solely to embed cross-origin CDN images blocked by page CORS.
  - Blocks Chrome internal pages (`chrome://`, `chrome-extension://`, Chrome Web Store).

### Figma Plugin (Official Figma Plugin API)
- **100% Local**: `networkAccess.allowedDomains: ["none"]`.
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
7. For repeated imports, use **Download ZIP for Figmafy plugin**. Drop one or more ZIP files anywhere in the open Figmafy plugin, including while another file is importing. Each capture keeps the browser coordinates and adds a frame to the right with a 120 px gap. Click the file picker instead to review the capture and optionally apply Auto Layout.

### Recording and layout checks

Choose **Current Tab** with **Full Page** or **Visible Viewport**. Keep the popup open until capture completes. Both visual options are optional and include visible tab content, so close sensitive overlays first.

- **Record motion** samples the starting viewport for four seconds before the page scrolls or animations pause. The changing region is a looping GIF above the editable layers. Scroll to the desired animation before capture. If nothing moves, the capture includes a warning. The recording has no live scripts, triggers or sound.
- **Browser reference** places a screenshot over the editable layers. Hide the **Browser reference** frame in Layers to edit and compare the design. The separate motion layer can also be hidden. Very long pages may have a partial reference. Check capture warnings.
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
