// Packs @figmafy/mcp and checks it like a user would get it: installed from the
// tarball into an empty folder outside the monorepo, run through npx, installed
// globally into a temporary prefix, and spoken to over MCP stdio.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
const isWin = process.platform === 'win32';
const npm = isWin ? 'npm.cmd' : 'npm';
const npx = isWin ? 'npx.cmd' : 'npx';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'figmafy-pack-'));
const home = path.join(work, 'figmafy-home');
const env = { ...process.env, FIGMAFY_HOME: home, FIGMAFY_PORTS: '39847', npm_config_yes: 'true' };
let failures = 0;

function check(ok, label, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
}

function run(cmd, args, options = {}) {
  // .cmd shims need cmd.exe on Windows; every argument here is a fixed path or flag.
  const [file, argv] = isWin ? ['cmd.exe', ['/d', '/s', '/c', [cmd, ...args].map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' ')]] : [cmd, args];
  const result = spawnSync(file, argv, { encoding: 'utf8', env, timeout: 300_000, windowsVerbatimArguments: isWin, ...options });
  return { ok: result.status === 0, out: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim(), stdout: (result.stdout ?? '').trim() };
}

if (!fs.existsSync(path.join(pkgDir, 'dist/cli.js'))) {
  execFileSync(process.execPath, [path.join(__dirname, 'build.mjs')], { stdio: 'inherit' });
}

// 1. Pack
const packed = run(npm, ['pack', '--json', '--pack-destination', work], { cwd: pkgDir });
check(packed.ok, 'npm pack', packed.ok ? '' : packed.out.slice(-500));
if (!packed.ok) process.exit(1);
const info = JSON.parse(packed.stdout.slice(packed.stdout.indexOf('[')))[0];
const tarball = path.join(work, info.filename);
const files = info.files.map(f => f.path).sort();
check(files.includes('dist/cli.js') && files.includes('package.json') && files.includes('README.md'), 'tarball contents', files.join(', '));
check(!files.some(f => f.startsWith('src/') || f.endsWith('.ts')), 'no sources or tests in tarball');
const deps = Object.keys(pkg.dependencies ?? {});
check(!deps.some(d => d.startsWith('@web2figma/')), 'no unpublished workspace dependencies', deps.join(', '));
const cli = fs.readFileSync(path.join(pkgDir, 'dist/cli.js'), 'utf8');
check(cli.startsWith('#!/usr/bin/env node'), 'executable shebang');
console.log(`  ${info.filename}: ${Math.round(info.size / 1024)} KB packed, ${Math.round(info.unpackedSize / 1024)} KB unpacked`);

// 2. Clean local install outside the monorepo
const project = path.join(work, 'project');
fs.mkdirSync(project);
fs.writeFileSync(path.join(project, 'package.json'), '{"name":"figmafy-verify","version":"1.0.0","private":true}');
const installed = run(npm, ['install', '--no-audit', '--no-fund', tarball], { cwd: project });
check(installed.ok, 'npm install from tarball (clean folder)', installed.ok ? '' : installed.out.slice(-800));
const bin = path.join(project, 'node_modules', '.bin', isWin ? 'figmafy-mcp.cmd' : 'figmafy-mcp');
const version = run(bin, ['--version'], { cwd: project });
check(version.stdout === pkg.version, 'figmafy-mcp --version', version.stdout);
const help = run(bin, ['--help'], { cwd: project });
check(help.ok && /figmafy-mcp doctor/.test(help.stdout), 'figmafy-mcp --help');
const config = run(bin, ['config'], { cwd: project });
check(config.ok && config.stdout.includes('(hidden)'), 'figmafy-mcp config (secrets hidden)');
const status = run(bin, ['status'], { cwd: project });
check(status.ok && /Figmafy MCP/.test(status.stdout), 'figmafy-mcp status');

// 3. npx straight from the tarball
const viaNpx = run(npx, ['-y', `./${info.filename}`, '--version'], { cwd: work });
check(viaNpx.stdout.endsWith(pkg.version), 'npx -y <package> --version', viaNpx.stdout.split('\n').pop());

// 4. Global install into a temporary prefix
const prefix = path.join(work, 'global');
const globalInstall = run(npm, ['install', '-g', '--prefix', prefix, '--no-audit', '--no-fund', tarball]);
const globalBin = isWin ? path.join(prefix, 'figmafy-mcp.cmd') : path.join(prefix, 'bin', 'figmafy-mcp');
const globalVersion = globalInstall.ok ? run(globalBin, ['--version']) : globalInstall;
check(globalVersion.stdout === pkg.version, 'npm install -g, then figmafy-mcp --version', globalVersion.ok ? globalVersion.stdout : globalVersion.out.slice(-500));

// 5. MCP stdio handshake and tool discovery with the official SDK client
const sdk = path.join(project, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm');
const { Client } = await import(pathToFileURL(path.join(sdk, 'client', 'index.js')).href);
const { StdioClientTransport } = await import(pathToFileURL(path.join(sdk, 'client', 'stdio.js')).href);
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(project, 'node_modules', '@figmafy', 'mcp', 'dist', 'cli.js')],
  env,
  stderr: 'pipe',
});
const client = new Client({ name: 'figmafy-verify', version: '1.0.0' });
try {
  await client.connect(transport);
  const server = client.getServerVersion();
  check(server?.name === 'figmafy' && server?.version === pkg.version, 'MCP initialize', `${server?.name} ${server?.version}`);
  const { tools } = await client.listTools();
  check(tools.length >= 20 && tools.some(t => t.name === 'capture_and_import'), 'MCP tools/list', `${tools.length} tools`);
  const result = await client.callTool({ name: 'get_connection_status', arguments: {} });
  const body = JSON.parse(result.content[0].text);
  check(body.bridge?.mode === 'hub', 'MCP tool call (bridge started on test port)', `mode ${body.bridge?.mode}, port ${body.bridge?.port}`);
} catch (error) {
  check(false, 'MCP stdio session', error instanceof Error ? error.message : String(error));
} finally {
  await client.close().catch(() => {});
}

fs.rmSync(work, { recursive: true, force: true });
console.log(failures ? `\n${failures} check(s) failed.` : '\nPackage verified.');
process.exit(failures ? 1 : 0);
