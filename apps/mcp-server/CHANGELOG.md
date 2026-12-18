# Changelog

## 1.8.15

First release of the Figmafy MCP server.

- MCP server on stdio with 23 tools for capturing websites in Chrome and importing them into Figma.
- Local bridge on `localhost:3847` (falls back to 3848–3850) with pairing codes, hashed device tokens, origin and Host checks, rate and size limits, and chunked transfers.
- Several Claude windows share one bridge; another process takes over if the first exits.
- Jobs with retries, cancellation, duplicate detection, idempotent imports, and recovery after restart.
- `WAITING_FOR_FIGMA` state: jobs wait until the user opens the requested file with the plugin.
- Measured quality reports and browser/Figma preview images.
- CLI: `setup`, `doctor`, `status`, `pair`, `config`, `reset`.
