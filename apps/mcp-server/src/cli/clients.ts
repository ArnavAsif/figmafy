import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PACKAGE_NAME = '@figmafy/mcp';
export const SERVER_KEY = 'figmafy';

export interface McpServerEntry {
  command: string;
  args: string[];
}

/** The launch command MCP clients should use. */
export function serverEntry(): McpServerEntry {
  return { command: 'npx', args: ['-y', PACKAGE_NAME] };
}

/** Claude Desktop's config file for this platform (per the MCP docs). */
export function claudeDesktopConfigPath(platform: NodeJS.Platform = process.platform, env = process.env): string {
  if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'Claude', 'claude_desktop_config.json');
  }
  const configHome = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(configHome, 'Claude', 'claude_desktop_config.json');
}

export interface DesktopConfigState {
  path: string;
  appDirExists: boolean;
  configured: boolean;
  entry?: unknown;
  error?: string;
}

export function readDesktopConfig(file = claudeDesktopConfigPath()): DesktopConfigState {
  const state: DesktopConfigState = { path: file, appDirExists: fs.existsSync(path.dirname(file)), configured: false };
  if (!fs.existsSync(file)) return state;
  try {
    const json = JSON.parse(fs.readFileSync(file, 'utf8')) as { mcpServers?: Record<string, unknown> };
    state.entry = json.mcpServers?.[SERVER_KEY];
    state.configured = !!state.entry;
  } catch (error) {
    state.error = `Could not parse ${file}: ${error instanceof Error ? error.message : String(error)}`;
  }
  return state;
}

/**
 * Adds the Figmafy entry to Claude Desktop's config, keeping every other setting.
 * Writes a timestamped backup first. Refuses to touch a file it cannot parse.
 */
export function writeDesktopConfig(file = claudeDesktopConfigPath()): { backup?: string } {
  let json: Record<string, unknown> = {};
  let backup: string | undefined;
  if (fs.existsSync(file)) {
    const text = fs.readFileSync(file, 'utf8');
    try {
      json = text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      throw new Error(`${file} is not valid JSON. Fix or remove it, then run setup again.`);
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error(`${file} does not contain a JSON object.`);
    backup = `${file}.figmafy-backup-${Date.now()}`;
    fs.copyFileSync(file, backup);
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  const servers = (json.mcpServers && typeof json.mcpServers === 'object' ? json.mcpServers : {}) as Record<string, unknown>;
  servers[SERVER_KEY] = serverEntry();
  json.mcpServers = servers;
  fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
  return { backup };
}

export interface CommandResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
  missing?: boolean;
}

/**
 * Runs a CLI such as `claude`. On Windows, npm installs it as a .cmd shim, which
 * needs cmd.exe. Only fixed arguments from this file are passed, never user input.
 */
export function runCommand(command: string, args: string[], timeoutMs = 20_000): CommandResult {
  const isWin = process.platform === 'win32';
  const result = isWin
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', [command, ...args].join(' ')], {
        encoding: 'utf8', timeout: timeoutMs, windowsHide: true, windowsVerbatimArguments: true,
      })
    : spawnSync(command, args, { encoding: 'utf8', timeout: timeoutMs });
  const missing = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ||
    (process.platform === 'win32' && result.status === 1 && /not recognized/i.test(result.stderr ?? ''));
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    missing,
  };
}

export function claudeCodeState(): { installed: boolean; configured: boolean; detail?: string } {
  const version = runCommand('claude', ['--version'], 15_000);
  if (!version.ok) return { installed: false, configured: false, detail: version.missing ? undefined : version.stderr.trim().slice(0, 200) };
  const get = runCommand('claude', ['mcp', 'get', SERVER_KEY], 30_000);
  return { installed: true, configured: get.ok, detail: version.stdout.trim() };
}

/** The exact command documented for Claude Code. */
export function claudeCodeAddArgs(scope: 'user' | 'project' | 'local' = 'user'): string[] {
  const entry = serverEntry();
  return ['mcp', 'add', '--scope', scope, SERVER_KEY, '--', entry.command, ...entry.args];
}
