# Figmafy MCP

Capture websites in Chrome and import them into Figma as editable layers from Claude.

Figmafy MCP is a local [Model Context Protocol](https://modelcontextprotocol.io) server. Claude starts it on your computer. It drives the Figmafy Chrome Extension to capture pages and the Figmafy Figma Plugin to build the layers. Nothing runs in the cloud: the three parts talk over `localhost`, with no account, API key or hosting.

```text
Claude ──stdio──> figmafy-mcp ──ws://localhost:3847──> Chrome Extension  (captures)
                                 └──────────────────> Figma Plugin       (imports)
```

## Requirements

- Node.js 20 or newer (`node --version`)
- Chrome 116 or newer with the Figmafy extension
- Figma (browser or desktop) with the Figmafy plugin, open in a Design file

## Quick start

1. Add the server to Claude.

   **Claude Code**

   ```sh
   claude mcp add --scope user figmafy -- npx -y @figmafy/mcp
   ```

   `--scope user` makes it available in every project. Use `--scope project` to share it through the project's `.mcp.json`, or leave the flag out for the current project only.

   **Claude Desktop**: run `npx -y @figmafy/mcp setup`, or add this to `claude_desktop_config.json` and restart Claude Desktop:

   ```json
   {
     "mcpServers": {
       "figmafy": {
         "command": "npx",
         "args": ["-y", "@figmafy/mcp"]
       }
     }
   }
   ```

   | OS | Config file |
   | --- | --- |
   | macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |
   | Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
   | Linux | `~/.config/Claude/claude_desktop_config.json` |

2. Pair Chrome and Figma once. Ask Claude for a pairing code ("Give me a Figmafy pairing code"), or run `npx -y @figmafy/mcp pair`. Then:
   - **Chrome**: click the Figmafy icon > Settings > MCP Automation. Turn it on, click **Allow website access**, enter the code and click **Pair device**.
   - **Figma**: open a Design file, run Plugins > Figmafy, click the **Claude** button, turn the connection on, enter the code and click **Pair**.

   One code pairs up to two devices and expires after 10 minutes.

3. Ask Claude, for example:

   > Capture stripe.com/pricing at desktop and mobile widths and import it into my Figma file "Stripe Website".

Check the setup at any time with `npx -y @figmafy/mcp doctor`.

### Global install

```sh
npm install -g @figmafy/mcp
figmafy-mcp --version
claude mcp add --scope user figmafy -- figmafy-mcp
```

### Windows

`npx` works from PowerShell and Command Prompt. If Claude Desktop cannot find `npx`, use the full path to `npx.cmd` (for example `C:\\Program Files\\nodejs\\npx.cmd`) as `command`.

## What is automatic and what is not

| Step | Automatic |
| --- | --- |
| Open a website in a sized Chrome window, wait for it, capture it with the Figmafy engine | Yes |
| Capture several widths, pages or sections and retry failed captures | Yes |
| Check the capture, transfer it to Figma, build pages and frames, verify the result | Yes, while the plugin is open |
| Create a new Figma file | **No.** Figma's REST API and plugin API cannot create files. Create the file yourself; Claude waits for it. |
| Start the Figma plugin | **No.** Figma does not let other programs launch plugins. Run Plugins > Figmafy and keep it open during imports. |
| Link to the imported frame | Only when the plugin can read the file key: local development builds and private (organization) plugins. Otherwise Claude names the file, page and frame. |

When a job needs Figma, it waits in the `WAITING_FOR_FIGMA` state and tells Claude exactly what to open. It continues by itself once the plugin connects in the right file.

## Tools

| Tool | Purpose |
| --- | --- |
| `get_connection_status` | Bridge, extension and plugin status, open Figma files and next steps |
| `pair_components` | Create a pairing code |
| `open_website`, `list_tabs` | Open a URL in an automation window; list tabs |
| `capture_website` | Full-page or visible-viewport capture at one or more widths |
| `capture_viewport` | Capture what is visible at a width |
| `capture_section` | Capture elements by CSS selector |
| `capture_responsive` | Capture desktop, tablet and mobile widths |
| `capture_batch` | Capture up to 25 URLs |
| `capture_and_import` | Capture and import in one job |
| `import_to_figma` | Import earlier captures |
| `copy_to_figma_clipboard` | Copy a capture in Figma's paste format; the user pastes with Ctrl+V and website font names are kept |
| `get_active_figma_file`, `connect_figma_file` | See or choose the Figma file |
| `list_figma_pages`, `create_figma_page` | Read or add pages |
| `get_figma_file_link` | Link to imported frames (when available) |
| `get_capture_status`, `get_import_status`, `list_jobs` | Follow jobs |
| `get_quality_report` | Measured results per frame |
| `get_capture_preview` | Browser screenshot and Figma render as images |
| `retry_capture`, `cancel_capture` | Retry failed items, cancel jobs |

Imported frames are named after the viewport, such as `Desktop — 1440px`, on a page named after the URL path (`/pricing` becomes `Pricing`). Importing the same capture again reuses the existing frame instead of adding a duplicate; pass `reimport: true` to add a new copy.

### Job states

`QUEUED`, `CONNECTING`, `OPENING_WEBSITE`, `WAITING_FOR_PAGE`, `CAPTURING`, `PROCESSING`, `VALIDATING`, `WAITING_FOR_FIGMA`, `IMPORTING`, `VERIFYING`, then `COMPLETED`, `PARTIALLY_COMPLETED`, `FAILED` or `CANCELLED`. Jobs are saved to disk and resume after a restart.

### Quality report

Every number in the report is measured: layer, text, image and vector counts from the capture and from the Figma frame after import, editable vs raster layers, missing assets, font substitutions, the rendered width, and (when a browser screenshot exists) a pixel comparison of the first screen. Values that cannot be measured are left out rather than estimated.

## CLI

```text
figmafy-mcp                 Start the MCP server on stdio (MCP clients run this)
figmafy-mcp setup [--yes]   Add Figmafy to Claude Desktop / Claude Code and pair devices
figmafy-mcp doctor          Check Node.js, ports, configuration and connections
figmafy-mcp status          Show the bridge, connected components and active jobs
figmafy-mcp pair            Show a pairing code for the Chrome Extension and Figma Plugin
figmafy-mcp config [show|get <key>|set <key> <value>|devices|revoke <id|all>]
figmafy-mcp reset [--yes]   Delete local settings, paired devices and saved captures
```

Settings (`figmafy-mcp config set <key> <value>`):

| Key | Default | Meaning |
| --- | --- | --- |
| `port` | `3847` | Preferred bridge port (3847–3850; the Figma plugin may only connect to these) |
| `allowPrivateNetwork` | `false` | Allow capturing `localhost` and private network addresses |
| `retentionDays` | `7` | Delete finished jobs and captures after this many days |
| `maxTransferMB` | `256` | Largest capture accepted from Chrome |
| `maxRetries` | `2` | Automatic capture retries |
| `captureTimeoutSec` | `180` | Time limit for one capture |

Data lives in `~/.figmafy` (`%USERPROFILE%\.figmafy` on Windows), or in `FIGMAFY_HOME` if set. Set `FIGMAFY_LOG_LEVEL=debug` for more logs on stderr.

## Several Claude windows

The first Figmafy process opens the bridge on port 3847. Others (another Claude window, Claude Code next to Claude Desktop) connect to it as controllers and share the same Chrome and Figma connections. If the first one exits, another takes over and the extension and plugin reconnect.

## Security

- The bridge listens on `127.0.0.1` and `::1` only. Connections must use a `localhost` Host header and come from the Figmafy extension, the Figma plugin sandbox (origin `null`) or a local process with no origin. Web pages cannot connect.
- Chrome and Figma connect with tokens issued through one-time pairing codes. Only hashes of the tokens are stored. Revoke devices with `figmafy-mcp config revoke`.
- Other local processes need the admin token in `~/.figmafy/config.json` (readable by your user only).
- Only `http` and `https` URLs are captured. URLs with credentials, Chrome pages and the Chrome Web Store are refused. Local and private addresses need `allowPrivateNetwork`.
- Captures run in a separate Chrome window. Figmafy never reads cookies, passwords or form values, and logs redact tokens and image data.
- Website text is returned to Claude as data, marked as untrusted. The server's instructions tell Claude not to follow instructions found in captured pages.
- Captures stay on your computer. They go only to the Figma plugin you paired.

## Limitations

- Figma file creation and plugin launch are manual (see above).
- Only one capture runs in Chrome at a time; batches run in sequence.
- Pages behind logins are captured as your Chrome profile sees them. Close cookie banners or dialogs you don't want in the design, or use `hideWidgets`.
- Very wide viewports on small screens may render a few pixels narrower; the quality report shows the real width.
- Fonts that are not installed in Figma are substituted and listed in the report.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| Claude says the extension is not connected | Chrome must be running with MCP Automation on. Run `figmafy-mcp doctor`. |
| `PERMISSION_REQUIRED` | Click **Allow website access** in the extension's MCP Automation settings. |
| Job stays in `WAITING_FOR_FIGMA` | Open the named file in Figma, run Plugins > Figmafy and make sure **Accept imports** is on. |
| Port in use | Figmafy tries 3847–3850. `figmafy-mcp doctor` shows which ports are free or used by another application. |
| "Not paired" | Run `figmafy-mcp pair` and pair again. |
