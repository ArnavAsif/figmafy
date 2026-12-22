# Figmafy setup on a new PC (for Claude)

Claude: the user handed you this file to set up Figmafy on this computer. Follow it from top to
bottom. Do the steps marked **Claude** yourself; for steps marked **User**, tell the user exactly
what to click, wait for them, then check the result. The user writes in Banglish (Bengali in Latin
letters); reply the same way, short and plain.

Goal: the user can say "figmafy https://site.com" and get the whole site in a new Figma draft.
That workflow is described in `.claude/skills/figmafy/SKILL.md` (this repo). This file only sets
up the tools it needs.

Works in the **Claude Desktop app (Code tab)**: it needs the local MCP server, computer use (to
drive Figma Desktop) and a browser. In the Claude Code CLI the Figma Desktop steps have to be done
by hand. It does not work on claude.ai in a web browser (it cannot reach a local MCP server).

## How the parts fit

```text
Claude ──stdio──> Figmafy MCP server (this repo, apps/mcp-server)
                    └─ ws://localhost:3847 ──> Chrome extension (captures pages)
                                          └──> Figma plugin     (imports layers)
```

The npm package `@figmafy/mcp` is **not published**. Always run the server from this repo's build:
`node <repo>/apps/mcp-server/dist/cli.js`.

## 1. Check the computer (Claude)

- `node --version` → 20 or newer (22/24 LTS is best). If missing, ask the user to install Node.js
  LTS from nodejs.org, then continue.
- `git --version`, Google Chrome installed, Figma **Desktop** app installed and signed in
  (development plugins can only be imported in the desktop app).

## 2. Get the repo (Claude)

If this file is not already inside a clone of the repo:

```sh
git clone https://github.com/ArnavAsif/web2figma.git
```

Ask the user where to put it if unsure (on the first PC it was `D:\chrome extentions\web2figma`).
If the repo is private, the user must sign in to GitHub first. Below, `<repo>` means the absolute
path of this clone.

## 3. Install and build (Claude)

From `<repo>`:

```sh
npm install
npm run build
```

On Windows PowerShell, if scripts are blocked (`npm.ps1 cannot be loaded`), use `npm.cmd install`
and `npm.cmd run build`.

Check these exist before going on:
- `apps/chrome-extension/dist/manifest.json`
- `apps/figma-plugin/manifest.json` and `apps/figma-plugin/dist/code.js`
- `apps/mcp-server/dist/cli.js`

## 4. Register the MCP server with Claude (Claude)

```sh
claude mcp add --scope user figmafy -- node "<repo>/apps/mcp-server/dist/cli.js"
```

(`--scope user` = available in every folder.) If the `claude` command is not on PATH, add this
entry under `"mcpServers"` in `~/.claude.json` (Windows: `%USERPROFILE%\.claude.json`) instead,
keeping the rest of the file unchanged:

```json
"figmafy": { "type": "stdio", "command": "node", "args": ["<repo>\\apps\\mcp-server\\dist\\cli.js"], "env": {} }
```

Then run `node "<repo>/apps/mcp-server/dist/cli.js" doctor` and fix what it reports.

Claude starts the server by itself in every new session once it is registered. **The current
session does not get the new tools**: tell the user to start a new session (or restart the app),
and continue from step 5 there (the user can hand you this file again; say which step is next).

## 5. Chrome extension (User)

Tell the user:
1. Open `chrome://extensions/` in Chrome.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose `<repo>\apps\chrome-extension\dist`.
4. Pin **Figmafy** from the puzzle icon.
5. Open Figmafy → **Settings** → **MCP Automation**: turn it on, click **Allow website access**,
   and turn on **Allow batch capture**.

6. On Windows: open `chrome://flags/#calculate-native-win-occlusion`, set
   **Calculate window occlusion on Windows** to **Disabled**, and click **Relaunch**.
   Otherwise Chrome pauses animations and lazy loading in the capture window whenever another
   window (Claude, Figma) covers it, and captures come out with empty sections, skeleton boxes and
   grey text (the quality report then shows `PAGE_HIDDEN`).

(Claude cannot open `chrome://` pages or click extension settings.)

## 6. Figma plugin (User, or Claude with computer use)

In **Figma Desktop**: open any Design file → **Plugins → Development → Import plugin from
manifest…** → choose `<repo>\apps\figma-plugin\manifest.json`.
It then appears as **Plugins → Development → Figmafy**.

## 7. Pair Chrome and Figma (Claude + User)

- **Claude**: call `pair_components` (or run `node "<repo>/apps/mcp-server/dist/cli.js" pair`) and
  give the user the code. It is valid for 10 minutes and pairs up to two devices.
- **User, Chrome**: Figmafy → Settings → MCP Automation → enter the code → **Pair device**.
- **User, Figma**: in a Design file run Plugins → Development → Figmafy → **Claude** button → turn
  the connection on → enter the code → **Pair**, and keep **Accept imports from Claude** on.

## 8. Check (Claude)

Call `get_connection_status`. Done when `ready` is `true` (bridge, Chrome extension and Figma
plugin all connected). If not, follow its `nextSteps`, `doctor`, and `docs/TROUBLESHOOTING.md`.

## 9. The figmafy workflow

The skill `.claude/skills/figmafy/SKILL.md` loads when Claude is opened in `<repo>`. To make it
work from any folder too, copy that folder to `~/.claude/skills/figmafy/` (ask the user first).
Then the user can say "figmafy <link>".

## After `git pull` (updates)

Run `npm install` and `npm run build` again, then tell the user to click **Reload** on the
Figmafy card in `chrome://extensions/` and to re-run the plugin in Figma. If a copy of the skill
was put in `~/.claude/skills/figmafy/`, copy the new `SKILL.md` over it.
