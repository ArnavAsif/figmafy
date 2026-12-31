# Web2Figma Troubleshooting

## Chrome Extension Issues

### "Chrome restricts extensions from capturing internal browser pages"
Chrome blocks all extensions from injecting scripts into `chrome://`, `chrome-extension://`, `edge://`, `about:`, and Chrome Web Store pages. Navigate to a regular `http://` or `https://` website and try again.

### Images appear as gray dashed placeholders in Figma
Many websites serve images from CDNs with strict CORS headers (`Access-Control-Allow-Origin` omitted), which prevents page content scripts from reading raw image bytes.
- **Fix**: Open the Web2Figma popup → **Settings (gear icon)** → click **Enable** on **Cross-Origin Image Fetch**. Then recapture the page and export as **ZIP**.
- Note: Images in WebP/AVIF format are automatically transcoded to PNG inside Chrome when accessible so Figma's `createImage()` can decode them.

### "Stopped DOM capture at 4000 elements" warning
Very large pages (such as infinite feeds or massive tables) hit the default performance guard (`4000` nodes).
- **Fix**: Open **Settings** in the popup and raise **Max Captured Elements** (up to `10,000`), or use **Selected Section Capture** to capture individual sections cleanly.

### Section Picker overlay closed my popup — where is my capture?
Chrome automatically closes extension popups when you click on the page. After clicking a section on the webpage, wait a moment until the Web2Figma toolbar icon shows a green **OK** badge, then click the Web2Figma icon again — your completed **Capture Preview** will open immediately!

### A theme preview (ThemeForest) asks for website access
The preview page is a thin bar over a frame with the real website in it. Figmafy opens that website in a background tab and captures all of it, which needs website access: choose **Allow** once. The section picker and "visible viewport" still work on the preview page itself.

### Chrome shows "Figmafy started debugging this browser"
This is expected while a page is captured at a chosen width, or when you switch away from the tab being captured. Figmafy uses it to set the width and to keep the page rendering in the background. Leave the bar open: **Cancel** stops the capture. It closes by itself when the capture is done.

### Extension doesn't pick up changes after `npm run build`
Go to `chrome://extensions/`, find **Web2Figma**, and click the circular **Reload** icon on the extension card, then refresh your target webpage tab.

---

## Figma Plugin Issues

### "Import plugin from manifest..." is disabled or missing
Figma only supports importing local development plugins in the **Figma Desktop App**, not in Figma inside a web browser.

### Pasting copied JSON directly onto the Figma canvas pastes plain text
Figma's canvas clipboard cannot parse raw Web2Figma Design JSON directly. Open **Plugins → Development → Web2Figma**, switch to the **Paste Design JSON** tab, paste there, and click **Validate & Preview Design**.

### Fonts look different from the original website
Figma can only load fonts that are installed on your operating system (with Figma Font Helper / Desktop App) or built into Figma. Whenever a captured web font is unavailable, Web2Figma safely falls back to `Inter` or `Roboto` and displays every substitution under **Font Fallbacks Used** in the import summary.

### PowerShell blocks `npm` commands on Windows
If Windows PowerShell reports `npm.ps1 cannot be loaded because running scripts is disabled`:
- Use `npm.cmd install`, `npm.cmd run build`, and `npm.cmd test`, or run commands from Command Prompt (`cmd.exe`) / Git Bash.
