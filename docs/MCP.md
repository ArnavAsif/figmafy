# Figmafy MCP: architecture, security and release

User documentation for the server is in [apps/mcp-server/README.md](../apps/mcp-server/README.md). This page is for contributors.

## Components

| Part | Location | Role |
| --- | --- | --- |
| MCP server | `apps/mcp-server` | stdio MCP server, CLI, local bridge hub, jobs |
| Bridge protocol | `packages/shared-schema/src/bridge.ts` | Message types, validation, chunking (shared by all three) |
| Extension bridge | `apps/chrome-extension/src/background/mcpBridge.ts` | WebSocket client in the service worker |
| Extension automation | `apps/chrome-extension/src/background/automation.ts` | Opens sized windows and runs the existing capture engine |
| Plugin bridge | `apps/figma-plugin/src/ui/bridge.ts` | WebSocket client in the plugin UI iframe |
| Plugin import | `apps/figma-plugin/src/code.ts`, `importer/importOrchestrator.ts` | Existing importer plus page/frame placement and verification |

```text
Claude ─stdio─> MCP server (hub) ─ws─┬─> Chrome service worker ─> content script (capture engine)
Claude ─stdio─> MCP server (controller) ─┘└─> Figma plugin UI ─postMessage─> plugin main (importer)
```

## Bridge

- WebSocket on `127.0.0.1`/`::1`, port 3847 (3848–3850 as fallbacks). The Figma manifest allows only these four `ws://localhost` origins, as required by Figma's `networkAccess.allowedDomains`.
- `GET /figmafy/health` identifies a running hub. A new MCP process that finds a hub connects as a `controller` with the admin token in `~/.figmafy/config.json`; otherwise it becomes the hub.
- Upgrade checks: Host must be `localhost`, `127.0.0.1` or `[::1]` (DNS rebinding). Origin must be absent, `null` (Figma plugin iframe) or `chrome-extension://<id>`; web origins get HTTP 403.
- First frame must be `hello` (token) or `pair` (code) within 10 s. Unknown or malformed frames close the socket.
- Pairing codes: 8 characters, 10 minutes, at most two devices, invalidated after 5 wrong attempts. Device tokens are 256-bit random values; only SHA-256 hashes are saved.
- Requests are correlated by id and support progress events and cancellation. Payloads over 512 KB are sent as ordered `chunk` frames and reassembled with a size limit.
- The extension sends a message every 20 s, which keeps the Manifest V3 service worker alive during a session (Chrome 116+). A one-minute alarm reconnects after the worker is stopped.

## Jobs

`apps/mcp-server/src/jobs/manager.ts` runs jobs through the states listed in the README. Jobs and captures are JSON files in `~/.figmafy/jobs` and `~/.figmafy/captures`, with lock files so only one process runs a job. Interrupted jobs of exited processes are resumed.

Capture: one at a time in Chrome; retryable errors (`BUSY`, `TIMEOUT`, navigation failures, empty captures) back off and retry. Each document is validated with the shared schema validator before it is stored.

Import: the server builds the same ZIP the extension exports (`exportDesignToZip`) and sends it to the plugin, which uses the existing `importDesignFromZip` and importer. The root frame carries plugin data `figmafyKey = capture:<captureId>`; importing the same key again returns the existing frame. After import, the server asks the plugin to count the frame's layers and compares them with the capture.

## Security notes

- URL policy (`src/validation/url.ts`): http(s) only, no credentials, no Chrome Web Store; private, loopback and link-local addresses (after DNS resolution) are refused unless `allowPrivateNetwork` is set.
- Captured text that is returned to Claude passes through `untrustedText` and the report states that it is page content, not instructions.
- Log output goes to stderr (stdout is the MCP channel) and redacts tokens, codes, data URIs and long base64 strings.
- `reset` deletes only the Figmafy settings folder and asks for confirmation.
- The plugin's storage bridge is limited to its own settings key.

## Platform limits (verified against official documentation)

- Figma REST API has no endpoint to create files or write nodes. Creating files is manual.
- Figma plugins cannot be started by other programs; the plugin must be open in the target file.
- `figma.fileKey` is available only to private plugins and local development plugins (`enablePrivatePluginApi`). Public Community plugins cannot build file links.
- Chrome optional host permissions need a user click; the MCP Automation settings ask for `<all_urls>` with a button.

## Tests

```sh
npm test                               # includes tests/mcp-server.test.ts
npm run verify:mcp-package             # npm pack, clean install, npx, global install, MCP handshake
```

`tests/mcp-server.test.ts` covers the protocol, URL policy, pairing, bridge security, the controller mode, the CLI, and an end-to-end capture-and-import job through the MCP SDK client with simulated extension and plugin connections. It does not run Chrome or Figma.

## Releasing the npm package

Publishing needs explicit approval. Before the first release:

1. Create the npm organization `figmafy` (the `@figmafy` scope does not exist yet), or rename the package (for example `figmafy-mcp`) in `apps/mcp-server/package.json` and every `@figmafy/mcp` reference.
2. Choose a license. The package is `UNLICENSED` until then.
3. Configure npm trusted publishing for `.github/workflows/release-mcp.yml`, or add an `NPM_TOKEN` secret.

Then bump the version as described in `AGENTS.md`, run the checks above, and push a tag `mcp-v<version>` or run the workflow manually. The workflow verifies that the tag and package versions match and publishes with provenance.
