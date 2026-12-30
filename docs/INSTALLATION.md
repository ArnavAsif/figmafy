# Web2Figma Local Installation Guide

This guide walks through installing and running **Figmafy** locally with zero paid services and without publishing to the Chrome Web Store or Figma Community.

---

## 1. Prerequisites

| Requirement | Version / Notes |
| --- | --- |
| Node.js | v22 or v24 LTS recommended |
| npm | v9+ (bundled with Node.js) |
| Google Chrome | Latest stable version |
| Figma Design | Browser or desktop. The desktop app is required only for the optional development plugin. |

Check your local versions:
```bash
node -v
npm -v
```

---

## 2. Install & Build

From the repository root (`web2figma/`):

```bash
npm install
npm run build
```

Verify the build artifacts exist:
- Chrome Extension output: `apps/chrome-extension/dist/manifest.json`, `popup.html`, `background.js`, `content.js`, `icons/`
- Figma Plugin output: `apps/figma-plugin/manifest.json`, `apps/figma-plugin/dist/code.js`, `apps/figma-plugin/dist/ui.html`

---

## 3. Install the Chrome Extension (Unpacked)

1. Open Google Chrome and navigate to `chrome://extensions/`.
2. Enable **Developer mode** using the toggle in the top-right corner.
3. Click **Load unpacked**.
4. Browse to and select `apps/chrome-extension/dist`.
5. Click the Extensions puzzle icon in Chrome's toolbar and pin **Figmafy** for quick access.

### Optional: Enable Cross-Origin Image Embedding
If you capture sites that host images on external CDNs with strict CORS policies:
1. Open the **Figmafy** popup.
2. Click the **Settings** gear icon in the top-right corner.
3. Click **Enable** next to **Cross-Origin Image Fetch** and accept Chrome's permission prompt.
4. You can click **Revoke** at any time to remove this optional host permission.

---

## 4. Optional plugin for ZIP and JSON

1. Open the **Figma Desktop App** (Figma's browser version does not allow importing local manifest files).
2. Open any Figma design file.
3. In the top menu bar, click **Plugins → Development → Import plugin from manifest...**
4. Browse to `apps/figma-plugin/manifest.json` and open it.
5. Launch it anytime via **Plugins → Development → Figmafy**.

---

## 5. Run Your First Capture-to-Figma Flow

1. Open a website in Chrome (e.g. a landing page, documentation site, or storefront).
2. Open **Figmafy** from the toolbar.
3. Select **Current Tab** and **Full Page**. Figmafy automatically checks for motion. Use **Settings** to disable recording or add a screenshot overlay for one capture. Click **Capture Website**. The popup may close; the toolbar icon shows the progress and **OK** when the capture is ready.
4. Wait for the progress bar to complete and review the **Capture Preview**.
5. Choose **Copy to Figma** and press Ctrl+V or Cmd+V on a Figma Design canvas, or use **Download .fig** and drop the saved file into Figma Drafts in the file browser to create a new design.
6. To stay in your design, choose **Plugin ZIP**. Run Figmafy in the desktop design and drop the ZIP into its window. Drop additional ZIPs to append frames. While Figmafy is open, it also handles canvas drops of files named figmafy-*.zip. Clicking the upload area lets you preview settings before import.
7. Select the imported frame and click **Present** to play recorded motion. Hide **Browser reference** and **Motion** in Layers to work on the underlying editable design.
8. Verify you can double-click text layers to edit text, inspect Auto Layout frames in the right sidebar, and move/resize individual components.
