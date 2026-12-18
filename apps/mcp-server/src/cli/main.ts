import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline/promises';
import { APP_VERSION, BRIDGE_PORTS, BRIDGE_PROTOCOL_VERSION } from '@web2figma/shared-schema';
import { BridgeManager, ControllerBridge, probeHealth } from '../bridge/manager.js';
import {
  configPath,
  DEFAULT_SETTINGS,
  figmafyHome,
  loadConfig,
  redactedConfig,
  SETTING_DESCRIPTIONS,
  updateConfig,
  validateSetting,
  type FigmafySettings,
} from '../config/config.js';
import { JobStore } from '../jobs/store.js';
import { TERMINAL_STATES } from '../jobs/types.js';
import {
  claudeCodeAddArgs,
  claudeCodeState,
  claudeDesktopConfigPath,
  PACKAGE_NAME,
  readDesktopConfig,
  runCommand,
  writeDesktopConfig,
} from './clients.js';

export interface CliIO {
  out: (text: string) => void;
  err: (text: string) => void;
  ask?: (question: string) => Promise<string>;
  isTTY: boolean;
}

const MIN_NODE_MAJOR = 20;

export const HELP = `Figmafy MCP ${APP_VERSION}
Capture websites in Chrome and import them into Figma from Claude.

Usage:
  figmafy-mcp                 Start the MCP server on stdio (MCP clients run this)
  figmafy-mcp setup [--yes]   Add Figmafy to Claude Desktop / Claude Code and pair devices
  figmafy-mcp doctor          Check Node.js, ports, configuration and connections
  figmafy-mcp status          Show the bridge, connected components and active jobs
  figmafy-mcp pair            Show a pairing code for the Chrome Extension and Figma Plugin
  figmafy-mcp config [show|get <key>|set <key> <value>|devices|revoke <id|all>]
  figmafy-mcp reset [--yes]   Delete local settings, paired devices and saved captures
  figmafy-mcp --version | --help

With npx:  npx -y ${PACKAGE_NAME} <command>
Claude Code:  claude mcp add --scope user figmafy -- npx -y ${PACKAGE_NAME}
Docs: see README.md in the package.`;

function defaultIO(): CliIO {
  return {
    out: text => process.stdout.write(`${text}\n`),
    err: text => process.stderr.write(`${text}\n`),
    isTTY: !!process.stdin.isTTY && !!process.stdout.isTTY,
    ask: async question => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
  };
}

async function confirm(io: CliIO, question: string, assumeYes: boolean): Promise<boolean> {
  if (assumeYes) {
    io.out(`${question} yes (--yes)`);
    return true;
  }
  if (!io.isTTY || !io.ask) {
    io.out(`${question} skipped (not an interactive terminal; pass --yes to accept).`);
    return false;
  }
  const answer = (await io.ask(`${question} [y/N] `)).trim().toLowerCase();
  return answer === 'y' || answer === 'yes';
}

function mark(ok: boolean | 'warn'): string {
  return ok === 'warn' ? '!' : ok ? '✓' : '✗';
}

/** Connects to a running hub as a controller, or returns null. */
async function connectToHub(): Promise<{ bridge: ControllerBridge; port: number; version: string } | null> {
  const config = loadConfig();
  for (const port of BRIDGE_PORTS) {
    const health = await probeHealth(port, 800);
    if (!health || health.protocol !== BRIDGE_PROTOCOL_VERSION) continue;
    const bridge = new ControllerBridge(port, config.adminToken, config.settings.maxTransferMB);
    try {
      await bridge.connect();
      return { bridge, port, version: health.version };
    } catch {
      await bridge.close();
    }
  }
  return null;
}

async function cmdStatus(io: CliIO): Promise<number> {
  io.out(`Figmafy MCP ${APP_VERSION}`);
  const hub = await connectToHub();
  if (!hub) {
    io.out('Bridge: not running. It starts when Claude launches Figmafy (or run "figmafy-mcp pair").');
  } else {
    const status = await hub.bridge.status();
    await hub.bridge.close();
    io.out(`Bridge: running on localhost:${hub.port} (version ${hub.version}, ${status.controllers} other Claude window(s))`);
    const ext = status.components.filter(c => c.role === 'extension');
    const figma = status.components.filter(c => c.role === 'figma');
    io.out(`Chrome Extension: ${ext.length ? `connected (${ext[0]!.client.version}, website access ${ext[0]!.client.hostPermission ? 'on' : 'off'})` : 'not connected'}`);
    io.out(`Figma Plugin: ${figma.length ? figma.map(f => `"${f.client.fileName ?? 'Untitled'}"`).join(', ') : 'not connected'}`);
  }
  const config = loadConfig();
  io.out(`Paired devices: ${config.devices.length ? config.devices.map(d => `${d.label} (${d.role})`).join(', ') : 'none'}`);
  const active = new JobStore().listJobs().filter(j => !TERMINAL_STATES.has(j.state));
  io.out(`Active jobs: ${active.length ? '' : 'none'}`);
  for (const job of active.slice(0, 10)) io.out(`  ${job.id}  ${job.state}  ${job.message}`);
  return 0;
}

async function cmdPair(io: CliIO, args: string[]): Promise<number> {
  const noWait = args.includes('--no-wait');
  const manager = new BridgeManager();
  await manager.start();
  if (manager.mode === 'offline') {
    io.err('Could not start or reach the Figmafy bridge. Run "figmafy-mcp doctor".');
    return 1;
  }
  const code = await manager.createPairingCode();
  const before = loadConfig().devices.map(d => d.id);
  io.out('');
  io.out(`  Pairing code:  ${code.code}`);
  io.out(`  Valid until ${new Date(code.expiresAt).toLocaleTimeString()} (10 minutes, pairs up to 2 devices).`);
  io.out('');
  io.out('  Chrome: Figmafy icon > Settings > MCP Automation > turn on > enter the code > Pair.');
  io.out('  Figma:  open a Design file > Plugins > Figmafy > Claude panel > enter the code > Pair.');
  io.out('');
  if (noWait) {
    await manager.close();
    return 0;
  }
  io.out(manager.mode === 'hub'
    ? 'Waiting for devices (keep this window open; press Ctrl+C when done)...'
    : 'Waiting for devices (press Ctrl+C when done)...');
  const seen = new Set(before);
  const deadline = code.expiresAt;
  let paired = 0;
  while (Date.now() < deadline && paired < 2) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    for (const device of loadConfig().devices) {
      if (seen.has(device.id)) continue;
      seen.add(device.id);
      paired += 1;
      io.out(`  ✓ Paired ${device.label} (${device.role})`);
    }
  }
  io.out(paired ? 'Pairing finished.' : 'The code expired. Run "figmafy-mcp pair" for a new one.');
  await manager.close();
  return paired ? 0 : 1;
}

async function cmdDoctor(io: CliIO): Promise<number> {
  let problems = 0;
  const line = (ok: boolean | 'warn', text: string, fix?: string) => {
    if (ok === false) problems += 1;
    io.out(`${mark(ok)} ${text}`);
    if (fix && ok !== true) io.out(`    → ${fix}`);
  };
  io.out(`Figmafy MCP ${APP_VERSION} doctor\n`);
  const major = Number(process.versions.node.split('.')[0]);
  line(major >= MIN_NODE_MAJOR, `Node.js ${process.versions.node} (needs ${MIN_NODE_MAJOR} or newer)`, 'Install the current LTS from https://nodejs.org');

  try {
    loadConfig();
    fs.accessSync(figmafyHome(), fs.constants.W_OK);
    line(true, `Settings folder ${figmafyHome()}`);
  } catch (error) {
    line(false, `Settings folder ${figmafyHome()} is not writable`, error instanceof Error ? error.message : String(error));
  }

  const config = loadConfig();
  let hubPort: number | undefined;
  for (const port of BRIDGE_PORTS) {
    const health = await probeHealth(port, 800);
    if (health) {
      const compatible = health.protocol === BRIDGE_PROTOCOL_VERSION;
      line(compatible ? (health.version === APP_VERSION ? true : 'warn') : false,
        `Port ${port}: Figmafy bridge ${health.version}${health.version === APP_VERSION ? '' : ` (this CLI is ${APP_VERSION})`}`,
        compatible ? 'Restart Claude so every window uses the same Figmafy version.' : 'Restart Claude to load the latest Figmafy.');
      hubPort ??= compatible ? port : undefined;
      continue;
    }
    const free = await new Promise<boolean>(resolve => {
      const server = net.createServer();
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
    });
    line(free ? true : 'warn', `Port ${port}: ${free ? 'free' : 'used by another application'}`,
      free ? undefined : port === config.settings.port ? 'Figmafy will use the next free Figmafy port automatically.' : undefined);
  }

  if (hubPort) {
    const hub = await connectToHub();
    if (hub) {
      const status = await hub.bridge.status();
      await hub.bridge.close();
      const ext = status.components.find(c => c.role === 'extension');
      const figma = status.components.filter(c => c.role === 'figma');
      line(!!ext, `Chrome Extension ${ext ? `connected (${ext.client.version})` : 'not connected'}`,
        'In Chrome: Figmafy > Settings > MCP Automation > turn on. If it says "not paired", run "figmafy-mcp pair".');
      if (ext) {
        line(ext.client.hostPermission ? true : false, `Extension website access ${ext.client.hostPermission ? 'granted' : 'not granted'}`,
          'Figmafy > Settings > MCP Automation > "Allow website access".');
      }
      line(figma.length ? true : 'warn', `Figma Plugin ${figma.length ? `connected in ${figma.map(f => `"${f.client.fileName}"`).join(', ')}` : 'not connected'}`,
        'Open a Figma Design file and run Plugins > Figmafy. It only connects while open.');
    } else {
      line(false, 'Could not authenticate with the running bridge', 'Another user or an old version may own the port. Restart Claude.');
    }
  } else {
    line('warn', 'Bridge not running', 'It starts when Claude launches Figmafy. To test now, run "figmafy-mcp pair".');
  }

  const ext = config.devices.filter(d => d.role === 'extension').length;
  const fig = config.devices.filter(d => d.role === 'figma').length;
  line(ext ? true : 'warn', `Paired Chrome extensions: ${ext}`, 'Run "figmafy-mcp pair" and enter the code in the extension.');
  line(fig ? true : 'warn', `Paired Figma plugins: ${fig}`, 'Run "figmafy-mcp pair" and enter the code in the plugin.');

  const desktop = readDesktopConfig();
  if (desktop.error) line(false, desktop.error, 'Fix the JSON syntax in that file.');
  else if (desktop.appDirExists) {
    line(desktop.configured ? true : 'warn', `Claude Desktop config ${desktop.configured ? 'has figmafy' : 'does not list figmafy'} (${desktop.path})`,
      'Run "figmafy-mcp setup".');
  } else {
    io.out(`- Claude Desktop not found (${desktop.path})`);
  }
  const code = claudeCodeState();
  if (code.installed) {
    line(code.configured ? true : 'warn', `Claude Code ${code.configured ? 'has figmafy' : 'does not list figmafy'}`,
      `claude ${claudeCodeAddArgs().join(' ')}`);
  } else {
    io.out('- Claude Code CLI not found on PATH');
  }
  io.out(problems ? `\n${problems} problem(s) found.` : '\nNo blocking problems found.');
  return problems ? 1 : 0;
}

async function cmdSetup(io: CliIO, args: string[]): Promise<number> {
  const yes = args.includes('--yes') || args.includes('-y');
  io.out(`Figmafy MCP ${APP_VERSION} setup\n`);
  const major = Number(process.versions.node.split('.')[0]);
  if (major < MIN_NODE_MAJOR) {
    io.err(`Node.js ${MIN_NODE_MAJOR} or newer is required (found ${process.versions.node}). Install it from https://nodejs.org.`);
    return 1;
  }
  loadConfig();
  io.out(`✓ Settings folder: ${figmafyHome()}`);

  let configured = 0;
  const code = claudeCodeState();
  if (code.installed) {
    if (code.configured) {
      io.out('✓ Claude Code already lists figmafy.');
      configured += 1;
    } else if (await confirm(io, 'Add Figmafy to Claude Code for your user account?', yes)) {
      const result = runCommand('claude', claudeCodeAddArgs('user'), 60_000);
      if (result.ok) {
        io.out('✓ Added to Claude Code.');
        configured += 1;
      } else {
        io.err(`Claude Code returned an error: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
        io.err(`Run it yourself: claude ${claudeCodeAddArgs('user').join(' ')}`);
      }
    }
  } else {
    io.out(`- Claude Code not found. Later, run: claude ${claudeCodeAddArgs('user').join(' ')}`);
  }

  const desktop = readDesktopConfig();
  if (desktop.error) {
    io.err(`! ${desktop.error}`);
  } else if (desktop.configured) {
    io.out('✓ Claude Desktop already lists figmafy.');
    configured += 1;
  } else if (desktop.appDirExists) {
    if (await confirm(io, `Add Figmafy to Claude Desktop (${desktop.path})?`, yes)) {
      try {
        const { backup } = writeDesktopConfig(desktop.path);
        io.out(`✓ Added to Claude Desktop.${backup ? ` Backup: ${backup}` : ''} Restart Claude Desktop to load it.`);
        configured += 1;
      } catch (error) {
        io.err(error instanceof Error ? error.message : String(error));
      }
    }
  } else {
    io.out(`- Claude Desktop not found (${claudeDesktopConfigPath()}).`);
  }
  if (!configured) {
    io.out('\nNo MCP client was configured. See README for manual configuration.');
  }

  io.out('\nNext: install the Figmafy Chrome Extension and Figma Plugin, then pair them.');
  if (await confirm(io, 'Show a pairing code now?', yes && io.isTTY)) {
    return cmdPair(io, []);
  }
  io.out('Run "figmafy-mcp pair" any time, or ask Claude for a pairing code.');
  return 0;
}

async function cmdConfig(io: CliIO, args: string[]): Promise<number> {
  const [sub = 'show', key, value] = args;
  if (sub === 'show') {
    io.out(JSON.stringify(redactedConfig(loadConfig()), null, 2));
    io.out('\nSettings:');
    for (const [name, description] of Object.entries(SETTING_DESCRIPTIONS)) io.out(`  ${name}: ${description}`);
    return 0;
  }
  if (sub === 'path') {
    io.out(configPath());
    return 0;
  }
  if (sub === 'get') {
    if (!key || !(key in DEFAULT_SETTINGS)) {
      io.err(`Unknown setting. Known: ${Object.keys(DEFAULT_SETTINGS).join(', ')}`);
      return 1;
    }
    io.out(String(loadConfig().settings[key as keyof FigmafySettings]));
    return 0;
  }
  if (sub === 'set') {
    if (!key || value === undefined) {
      io.err('Usage: figmafy-mcp config set <key> <value>');
      return 1;
    }
    try {
      const parsed = validateSetting(key, value);
      updateConfig(config => {
        (config.settings as unknown as Record<string, unknown>)[key] = parsed;
      });
      io.out(`${key} = ${String(parsed)}. Restart Claude for bridge changes to apply.`);
      return 0;
    } catch (error) {
      io.err(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  if (sub === 'devices') {
    const devices = loadConfig().devices;
    if (!devices.length) io.out('No paired devices.');
    for (const d of devices) io.out(`${d.id}  ${d.role.padEnd(9)}  ${d.label}  paired ${d.createdAt}  last seen ${d.lastSeenAt ?? 'never'}`);
    return 0;
  }
  if (sub === 'revoke') {
    if (!key) {
      io.err('Usage: figmafy-mcp config revoke <device-id|all>');
      return 1;
    }
    let removed = 0;
    updateConfig(config => {
      const before = config.devices.length;
      config.devices = key === 'all' ? [] : config.devices.filter(d => d.id !== key);
      removed = before - config.devices.length;
    });
    io.out(removed ? `Revoked ${removed} device(s). They must pair again.` : 'No matching device.');
    return removed ? 0 : 1;
  }
  io.err(`Unknown config command "${sub}". Use show, get, set, devices, revoke or path.`);
  return 1;
}

async function cmdReset(io: CliIO, args: string[]): Promise<number> {
  const home = figmafyHome();
  const isDefault = path.basename(home) === '.figmafy' || !!process.env.FIGMAFY_HOME;
  if (!isDefault) {
    io.err(`Refusing to delete unexpected folder ${home}.`);
    return 1;
  }
  io.out(`This deletes ${home}: settings, paired devices (they must pair again) and saved captures.`);
  if (!(await confirm(io, 'Delete it?', args.includes('--yes')))) {
    io.out('Nothing was deleted.');
    return 1;
  }
  fs.rmSync(home, { recursive: true, force: true });
  io.out('Reset complete. Restart Claude so the bridge creates new settings.');
  return 0;
}

/** Runs a CLI command. Returns null when the MCP server should start instead. */
export async function runCli(argv: string[], io: CliIO = defaultIO()): Promise<number | null> {
  const [command, ...rest] = argv;
  switch (command) {
    case undefined:
    case 'serve':
    case 'start':
      return null;
    case '--version':
    case '-v':
    case 'version':
      io.out(APP_VERSION);
      return 0;
    case '--help':
    case '-h':
    case 'help':
      io.out(HELP);
      return 0;
    case 'setup':
      return cmdSetup(io, rest);
    case 'doctor':
      return cmdDoctor(io);
    case 'status':
      return cmdStatus(io);
    case 'pair':
      return cmdPair(io, rest);
    case 'config':
      return cmdConfig(io, rest);
    case 'reset':
      return cmdReset(io, rest);
    default:
      io.err(`Unknown command "${command}".\n`);
      io.err(HELP);
      return 2;
  }
}
