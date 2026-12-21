import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  BRIDGE_PORTS,
  ChunkAssembler,
  chunkPayload,
  parseBridgeMessage,
  safeFigmaName,
} from '@web2figma/shared-schema';
import { normalizeCode, PairingManager } from '../apps/mcp-server/src/auth/pairing';
import { BridgeHub, isAllowedUpgrade } from '../apps/mcp-server/src/bridge/hub';
import { BridgeManager, probeHealth } from '../apps/mcp-server/src/bridge/manager';
import { claudeCodeAddArgs, claudeDesktopConfigPath, readDesktopConfig, writeDesktopConfig } from '../apps/mcp-server/src/cli/clients';
import { HELP, runCli } from '../apps/mcp-server/src/cli/main';
import { loadConfig, updateConfig, validateSetting } from '../apps/mcp-server/src/config/config';
import { figmaLink, frameNameFor, JobManager, matchFigmaSession, parseFigmaUrl } from '../apps/mcp-server/src/jobs/manager';
import { assertSafeId } from '../apps/mcp-server/src/jobs/store';
import { createMcpServer } from '../apps/mcp-server/src/server';
import { normalizeViewports } from '../apps/mcp-server/src/tools/helpers';
import { redact } from '../apps/mcp-server/src/utils/log';
import { isPrivateAddress, pageNameFromUrl, validateCaptureUrl } from '../apps/mcp-server/src/validation/url';
import {
  actAsExtension,
  actAsFigma,
  connectComponent,
  EXTENSION_ORIGIN,
  hello,
  pairMsg,
  until,
  useTempHome,
} from './mcp-helpers';

let home: string;
beforeAll(() => {
  home = useTempHome();
});
afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function text(result: unknown): Record<string, unknown> {
  const content = (result as { content: Array<{ type: string; text?: string }> }).content;
  return JSON.parse(content.find(c => c.type === 'text')!.text!) as Record<string, unknown>;
}

describe('bridge protocol', () => {
  it('rejects malformed and prototype-polluting frames', () => {
    expect(parseBridgeMessage('not json')).toBeNull();
    expect(parseBridgeMessage('[]')).toBeNull();
    expect(parseBridgeMessage('{"type":"evil"}')).toBeNull();
    expect(parseBridgeMessage('{"type":"req","id":"1"}')).toBeNull();
    expect(parseBridgeMessage('{"type":"req","id":"1","method":"x","__proto__":{"a":1}}')).toBeNull();
    expect(parseBridgeMessage(JSON.stringify({ type: 'hello', role: 'extension', protocol: 1, token: 'x'.repeat(300), client: {} }))).toBeNull();
    expect(parseBridgeMessage('{"type":"ping","t":1}')).toEqual({ type: 'ping', t: 1 });
  });

  it('chunks and reassembles payloads in order with size limits', () => {
    const payload = 'abcdefghij'.repeat(1000);
    const frames = chunkPayload('t1', payload, 777);
    expect(frames.length).toBe(Math.ceil(payload.length / 777));
    expect(frames.at(-1)!.last).toBe(true);
    const assembler = new ChunkAssembler(1_000_000);
    for (const frame of frames) expect(assembler.push(frame)).toBeNull();
    expect(assembler.take('t1')).toBe(payload);
    expect(assembler.take('t1')).toBeUndefined();

    const small = new ChunkAssembler(100);
    expect(small.push({ type: 'chunk', tid: 'x', seq: 0, last: false, data: 'a'.repeat(80) })).toBeNull();
    expect(small.push({ type: 'chunk', tid: 'x', seq: 1, last: true, data: 'a'.repeat(80) })).toMatch(/size limit/);
    expect(small.push({ type: 'chunk', tid: 'y', seq: 3, last: true, data: 'a' })).toMatch(/order/);
  });

  it('makes safe Figma names', () => {
    expect(safeFigmaName('  Hello\u0000\nWorld  ')).toBe('Hello World');
    expect(safeFigmaName('', 'Fallback')).toBe('Fallback');
    expect(safeFigmaName('x'.repeat(200)).length).toBe(80);
  });
});

describe('URL policy', () => {
  it('accepts public http(s) URLs and adds https', async () => {
    expect(await validateCaptureUrl('stripe.com', { allowPrivateNetwork: false, resolve: false })).toBe('https://stripe.com/');
    expect(await validateCaptureUrl('http://example.com/a#frag', { allowPrivateNetwork: false, resolve: false })).toBe('http://example.com/a');
  });

  it('blocks unsafe schemes, credentials and private networks', async () => {
    for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'chrome://settings', 'data:text/html,x', 'ftp://x.com']) {
      await expect(validateCaptureUrl(bad, { allowPrivateNetwork: false, resolve: false })).rejects.toThrow(/http and https/);
    }
    await expect(validateCaptureUrl('https://user:pw@example.com', { allowPrivateNetwork: false, resolve: false })).rejects.toThrow(/credentials/);
    for (const local of ['http://localhost:3000', 'http://127.0.0.1', 'http://192.168.1.5', 'http://[::1]/', 'http://router', 'http://10.0.0.1']) {
      await expect(validateCaptureUrl(local, { allowPrivateNetwork: false, resolve: false })).rejects.toThrow(/private|local/);
    }
    expect(await validateCaptureUrl('http://localhost:3000', { allowPrivateNetwork: true })).toBe('http://localhost:3000/');
    await expect(validateCaptureUrl('https://chromewebstore.google.com/detail/x', { allowPrivateNetwork: false, resolve: false })).rejects.toThrow(/Web Store/);
  });

  it('classifies addresses and names pages', () => {
    expect(isPrivateAddress('172.20.1.1')).toBe(true);
    expect(isPrivateAddress('8.8.8.8')).toBe(false);
    expect(isPrivateAddress('::ffff:192.168.0.1')).toBe(true);
    expect(pageNameFromUrl('https://stripe.com/')).toBe('Home');
    expect(pageNameFromUrl('https://stripe.com/pricing/team-plans')).toBe('Pricing / Team plans');
  });
});

describe('pairing and configuration', () => {
  it('issues codes that expire and resist guessing', () => {
    let now = 1_000_000;
    const pairing = new PairingManager(() => now);
    const { code } = pairing.create();
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    for (let i = 0; i < 4; i += 1) expect(pairing.redeem('AAAA-AAAA', 'extension', 'x').ok).toBe(false);
    const fifth = pairing.redeem('AAAA-AAAA', 'extension', 'x');
    expect(fifth.ok).toBe(false);
    expect(pairing.redeem(code, 'extension', 'x').ok).toBe(false);

    const second = pairing.create().code;
    now += 11 * 60 * 1000;
    expect(pairing.redeem(second, 'extension', 'x').ok).toBe(false);
  });

  it('stores only token hashes and allows two devices per code', () => {
    const pairing = new PairingManager();
    const { code } = pairing.create();
    const a = pairing.redeem(code.toLowerCase().replace('-', ' '), 'extension', 'Chrome');
    const b = pairing.redeem(code, 'figma', 'Figma');
    const c = pairing.redeem(code, 'figma', 'Figma 2');
    expect(a.ok && b.ok).toBe(true);
    expect(c.ok).toBe(false);
    const raw = fs.readFileSync(path.join(home, 'config.json'), 'utf8');
    if (a.ok) expect(raw).not.toContain(a.token);
    expect(normalizeCode('ab-cd 12')).toBe('ABCD12');
  });

  it('validates settings', () => {
    expect(validateSetting('port', '3848')).toBe(3848);
    expect(() => validateSetting('port', '8080')).toThrow(/3847/);
    expect(validateSetting('allowPrivateNetwork', 'true')).toBe(true);
    expect(() => validateSetting('maxRetries', '9')).toThrow();
    expect(() => validateSetting('nope', '1')).toThrow(/Unknown/);
  });

  it('redacts secrets from logs and rejects unsafe ids', () => {
    expect(redact('token: "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"')).not.toContain('abcdefghij');
    expect(redact('data:image/png;base64,AAAAAAAAAAAAAAAAAAAAAAAAAAAA')).toBe('data:[redacted]');
    expect(() => assertSafeId('../../etc/passwd')).toThrow();
    expect(assertSafeId('job-1234abcd')).toBe('job-1234abcd');
  });
});

describe('local bridge security', () => {
  let hub: BridgeHub;
  let port: number;
  beforeAll(async () => {
    hub = new BridgeHub({ port: 0, maxTransferMB: 16 });
    port = await hub.listen();
  });
  afterAll(() => hub.close());

  it('answers health checks', async () => {
    expect(await probeHealth(port)).toMatchObject({ app: 'figmafy-mcp', protocol: 1 });
  });

  it('refuses web page origins and non-local Host headers', async () => {
    expect(isAllowedUpgrade({ host: 'localhost:3847', origin: 'https://evil.example' }).ok).toBe(false);
    expect(isAllowedUpgrade({ host: 'evil.example:3847' }).ok).toBe(false);
    expect(isAllowedUpgrade({ host: 'localhost:3847', origin: 'null' }).ok).toBe(true);
    expect(isAllowedUpgrade({ host: '127.0.0.1:3847', origin: EXTENSION_ORIGIN }).ok).toBe(true);
    await expect(connectComponent(port, hello('extension', 'x'), { origin: 'https://evil.example' })).rejects.toThrow(/403/);
    await expect(connectComponent(port, hello('extension', 'x'), { host: 'attacker.test' })).rejects.toThrow(/403/);
  });

  it('requires a valid token or pairing code', async () => {
    await expect(connectComponent(port, hello('extension', 'not-a-token'), { origin: EXTENSION_ORIGIN })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(connectComponent(port, pairMsg('figma', 'WRNG-CODE'), { origin: 'null' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(connectComponent(port, { ...hello('extension', 'x'), protocol: 99 } as never, { origin: EXTENSION_ORIGIN })).rejects.toMatchObject({ code: 'UNSUPPORTED' });

    const { code } = await hub.createPairingCode();
    const paired = await connectComponent(port, pairMsg('extension', code), { origin: EXTENSION_ORIGIN });
    expect(paired.welcome.token).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    await paired.close();
    const again = await connectComponent(port, hello('extension', paired.welcome.token!), { origin: EXTENSION_ORIGIN });
    expect(again.welcome.token).toBeUndefined();
    const status = await hub.status();
    expect(status.components.map(c => c.role)).toContain('extension');
    // A token for one role cannot be used for the other.
    await expect(connectComponent(port, hello('figma', paired.welcome.token!), { origin: 'null' })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await again.close();
  });

  it('disconnects clients that never authenticate or send junk', async () => {
    const { WebSocket } = await import('ws');
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { host: `localhost:${port}` } });
    await new Promise(resolve => ws.on('open', resolve));
    const closed = new Promise<number>(resolve => ws.on('close', code => resolve(code)));
    ws.send('{"type":"req","id":"1","method":"capture"}');
    expect(await closed).toBe(4001);
  });
});

describe('job helpers', () => {
  it('names frames, parses links and normalizes viewports', () => {
    expect(frameNameFor('desktop', 1440)).toBe('Desktop — 1440px');
    expect(parseFigmaUrl('https://www.figma.com/design/AbCdEfGhIj1234/My-File?node-id=1-2')).toEqual({ fileKey: 'AbCdEfGhIj1234' });
    expect(parseFigmaUrl('https://evil.com/design/AbCdEfGhIj1234/x')).toBeNull();
    expect(figmaLink('AbCdEfGhIj1234', 'Stripe Website', '12:34')).toBe('https://www.figma.com/design/AbCdEfGhIj1234/Stripe-Website?node-id=12-34');
    expect(normalizeViewports(['desktop', 768, { name: 'Wide', width: 1920 }, 'desktop'])).toEqual([
      { name: 'Desktop', width: 1440 },
      { name: 'Tablet', width: 768 },
      { name: 'Wide', width: 1920, height: undefined },
    ]);
  });

  it('matches Figma sessions and explains what the user must do', () => {
    const session = (id: string, fileName: string, extra = {}) => ({
      sessionId: id, role: 'figma' as const, deviceId: 'd', label: 'l', connectedAt: '', lastSeenAt: '',
      client: { name: 'p', version: '1', fileName, acceptImports: true, ...extra },
    });
    expect(matchFigmaSession([], { fileName: 'Stripe Website', reimport: false, applyAutoLayout: true }).waitingFor).toMatch(/rename it to "Stripe Website"/);
    expect(matchFigmaSession([session('a', 'stripe website')], { fileName: 'Stripe Website', reimport: false, applyAutoLayout: true }).session?.sessionId).toBe('a');
    expect(matchFigmaSession([session('a', 'A'), session('b', 'B')], undefined).waitingFor).toMatch(/several Figma files/);
    expect(matchFigmaSession([session('a', 'A', { acceptImports: false })], undefined).waitingFor).toMatch(/Accept imports/);
    expect(matchFigmaSession([session('a', 'A', { fileKey: 'AbCdEfGhIj1234' })], { fileUrl: 'https://www.figma.com/design/AbCdEfGhIj1234/x', reimport: false, applyAutoLayout: true }).session?.sessionId).toBe('a');
  });
});

describe('MCP server end-to-end with simulated extension and plugin', () => {
  let hub: BridgeHub;
  let port: number;
  let jobs: JobManager;
  let client: Client;
  let extensionToken: string;
  let figmaToken: string;

  beforeAll(async () => {
    updateConfig(config => {
      // Tests run offline: skip DNS-based private network checks.
      config.settings.allowPrivateNetwork = true;
    });
    hub = new BridgeHub({ port: 0, maxTransferMB: 32 });
    port = await hub.listen();
    jobs = new JobManager({ bridge: hub, backoffMs: 10 });
    const server = createMcpServer(hub, jobs);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(clientTransport);

    const { code } = await hub.createPairingCode();
    const ext = await connectComponent(port, pairMsg('extension', code, { hostPermission: true }), { origin: EXTENSION_ORIGIN });
    const fig = await connectComponent(port, pairMsg('figma', code), { origin: 'null' });
    extensionToken = ext.welcome.token!;
    figmaToken = fig.welcome.token!;
    await ext.close();
    await fig.close();
  });
  afterAll(() => hub.close());

  it('advertises only implemented tools with input schemas', async () => {
    const { tools } = await client.listTools();
    const names = tools.map(t => t.name).sort();
    expect(names).toEqual([
      'cancel_capture', 'capture_and_import', 'capture_batch', 'capture_responsive', 'capture_section', 'capture_viewport',
      'capture_website', 'connect_figma_file', 'copy_to_figma_clipboard', 'create_figma_page', 'get_active_figma_file', 'get_capture_preview',
      'get_capture_status', 'get_connection_status', 'get_figma_file_link', 'get_import_status', 'get_quality_report',
      'import_to_figma', 'list_figma_pages', 'list_jobs', 'list_tabs', 'open_website', 'pair_components', 'retry_capture',
    ]);
    expect(names).not.toContain('create_figma_file');
    for (const tool of tools) {
      expect(tool.description!.length).toBeGreaterThan(30);
      expect(tool.inputSchema.type).toBe('object');
    }
  });

  it('reports missing components with next steps', async () => {
    const status = text(await client.callTool({ name: 'get_connection_status', arguments: {} }));
    expect(status.ready).toBe(false);
    expect((status.nextSteps as string[]).join(' ')).toMatch(/Chrome/);
  });

  it('rejects unsafe URLs before touching the browser', async () => {
    const result = await client.callTool({ name: 'capture_website', arguments: { url: 'javascript:alert(1)' } });
    expect(result.isError).toBe(true);
    expect(text(result).error).toMatchObject({ code: 'INVALID_URL' });
  });

  it('captures responsive layouts, waits for Figma, then imports, verifies and links', async () => {
    const ext = await connectComponent(port, hello('extension', extensionToken, { hostPermission: true }), { origin: EXTENSION_ORIGIN });
    const extension = actAsExtension(ext, { failOn: { 1: { code: 'BUSY', message: 'Another capture is running.' } } });

    const started = text(await client.callTool({
      name: 'capture_and_import',
      arguments: { urls: [{ url: 'https://example.com/', pageName: 'Home' }], viewports: ['desktop', 'mobile'], fileName: 'Example Site', waitSeconds: 20 },
    }));
    expect(started.state).toBe('WAITING_FOR_FIGMA');
    expect(String(started.waitingFor)).toMatch(/Example Site/);
    // BUSY on the first attempt is retried with backoff.
    expect(extension.calls.length).toBe(3);
    expect(extension.calls.map(c => c.params.width)).toEqual([1440, 1440, 390]);

    // The plugin opens in a different file first: the job must keep waiting.
    const wrong = await connectComponent(port, hello('figma', figmaToken, { fileName: 'Other File', acceptImports: true }), { origin: 'null' });
    actAsFigma(wrong);
    await new Promise(resolve => setTimeout(resolve, 1800));
    expect(jobs.get(started.jobId as string)!.state).toBe('WAITING_FOR_FIGMA');
    await wrong.close();

    const fig = await connectComponent(port, hello('figma', figmaToken, { fileName: 'Example Site', fileKey: 'AbCdEfGhIj1234', acceptImports: true }), { origin: 'null' });
    const figma = actAsFigma(fig);
    const done = text(await client.callTool({ name: 'get_capture_status', arguments: { jobId: started.jobId, waitSeconds: 20 } }));
    expect(done.state).toBe('COMPLETED');
    expect(figma.imports.map(i => i.target.frameName)).toEqual(['Desktop — 1440px', 'Mobile — 390px']);
    expect(figma.imports.every(i => i.format === 'zip-base64' && i.nodes === 5 && i.target.pageName === 'Home')).toBe(true);
    const link = (done.figma as { link: string; linkVerified: boolean });
    expect(link.linkVerified).toBe(true);
    expect(link.link).toMatch(/^https:\/\/www\.figma\.com\/design\/AbCdEfGhIj1234\/Example-Site\?node-id=/);

    const report = text(await client.callTool({ name: 'get_quality_report', arguments: { jobId: started.jobId } }));
    expect(report.captureStatus).toBe('2/2 captured');
    expect(report.importStatus).toBe('2/2 imported and verified');
    expect(report.capturedElements).toBe(10);
    const item = (report.items as Array<Record<string, unknown>>)[0]!;
    expect(item).toMatchObject({ verifiedInFigma: true, figmaLayerCount: 5, figmaVsBrowserSimilarityPercent: 91.5, editableElementPercent: 100 });
    // Website text is passed through as data and flagged as untrusted.
    expect(String(report.note)).toMatch(/not instructions/);

    // Importing the same captures again reuses the frames instead of duplicating them.
    const again = text(await client.callTool({ name: 'import_to_figma', arguments: { jobId: started.jobId, fileName: 'Example Site', waitSeconds: 20 } }));
    expect(again.state).toBe('COMPLETED');
    expect((again.items as Array<Record<string, unknown>>).every(i => i.reusedExistingFrame === true)).toBe(true);
    expect(figma.frames.size).toBe(2);

    await ext.close();
    await fig.close();
  }, 60_000);

  it('cancels a running capture and tells the extension', async () => {
    const ext = await connectComponent(port, hello('extension', extensionToken, { hostPermission: true }), { origin: EXTENSION_ORIGIN });
    const extension = actAsExtension(ext, { delayMs: 3000 });
    const started = text(await client.callTool({ name: 'capture_website', arguments: { url: 'https://example.org/', waitSeconds: 1 } }));
    expect(['OPENING_WEBSITE', 'CAPTURING', 'CONNECTING', 'QUEUED']).toContain(started.state);
    const cancelled = text(await client.callTool({ name: 'cancel_capture', arguments: { jobId: started.jobId } }));
    expect(cancelled.state).toBe('CANCELLED');
    await until(() => extension.cancelled.length > 0);
    await ext.close();
  });

  it('does not retry permission errors and allows targeted retries', async () => {
    const ext = await connectComponent(port, hello('extension', extensionToken, { hostPermission: true }), { origin: EXTENSION_ORIGIN });
    const extension = actAsExtension(ext, { failOn: { 1: { code: 'PERMISSION_REQUIRED', message: 'Allow website access.' } } });
    const failed = text(await client.callTool({ name: 'capture_website', arguments: { url: 'https://example.net/', waitSeconds: 10 } }));
    expect(failed.state).toBe('FAILED');
    expect((failed.items as Array<{ captureError: { code: string } }>)[0]!.captureError.code).toBe('PERMISSION_REQUIRED');
    const retried = text(await client.callTool({ name: 'retry_capture', arguments: { jobId: failed.jobId, waitSeconds: 10 } }));
    expect(retried.state).toBe('COMPLETED');
    // The paste route sends the stored design to the extension's clipboard writer.
    const copied = text(await client.callTool({ name: 'copy_to_figma_clipboard', arguments: { jobId: failed.jobId } }));
    expect(copied).toMatchObject({ copied: true, svgsSavedAsImages: 1 });
    expect(String(copied.nextStep)).toMatch(/Ctrl\+V/);
    expect(extension.copies).toHaveLength(1);
    expect(JSON.parse(extension.copies[0]!).root.width).toBe(1440);
    const preview = await client.callTool({ name: 'get_capture_preview', arguments: { jobId: failed.jobId, source: 'browser' } });
    expect((preview.content as Array<{ type: string }>).some(c => c.type === 'image')).toBe(true);
    await ext.close();
  });

  it('returns the identical running job instead of starting a duplicate', () => {
    const spec = {
      kind: 'capture' as const, targets: [{ url: 'https://dup.example/', pageName: 'Home' }], viewports: [{ name: 'Desktop', width: 1440 }],
      mode: 'full-page' as const, capture: { includeImages: true, hideWidgets: true, settleMs: 0 }, retries: 0, batch: false,
    };
    const first = jobs.start(spec);
    const second = jobs.start(spec);
    expect(second.duplicate).toBe(true);
    expect(second.job.id).toBe(first.job.id);
    jobs.cancel(first.job.id);
  });

  it('shares one hub between Claude windows: a second process becomes a controller', async () => {
    const second = new BridgeManager({ ports: [port] });
    await second.start();
    expect(second.mode).toBe('controller');
    const ext = await connectComponent(port, hello('extension', extensionToken, { hostPermission: true }), { origin: EXTENSION_ORIGIN });
    actAsExtension(ext);
    const status = await second.status();
    expect(status.mode).toBe('controller');
    expect(status.components.some(c => c.role === 'extension')).toBe(true);
    const response = await second.request({ role: 'extension' }, 'capture', { url: 'https://example.com/', width: 768, mode: 'full-page' }, { timeoutMs: 10_000 });
    expect(JSON.parse(response.payload!).metadata.pageWidth).toBe(768);
    const tabs = await second.request({ role: 'extension' }, 'listTabs', {}, { timeoutMs: 5000 });
    expect(Array.isArray(tabs.result)).toBe(true);
    await second.close();
    await ext.close();
  });
});

describe('CLI', () => {
  const io = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { out: (t: string) => out.push(t), err: (t: string) => err.push(t), isTTY: false } };
  };

  it('prints version and help, and starts the server with no command', async () => {
    const a = io();
    expect(await runCli(['--version'], a.io)).toBe(0);
    expect(a.out[0]).toMatch(/^\d+\.\d+\.\d+$/);
    const b = io();
    expect(await runCli(['--help'], b.io)).toBe(0);
    expect(b.out[0]).toBe(HELP);
    for (const cmd of ['setup', 'doctor', 'status', 'pair', 'config', 'reset']) expect(HELP).toContain(`figmafy-mcp ${cmd}`);
    expect(await runCli([], a.io)).toBeNull();
    const c = io();
    expect(await runCli(['bogus'], c.io)).toBe(2);
  });

  it('shows config without secrets and validates changes', async () => {
    const a = io();
    expect(await runCli(['config'], a.io)).toBe(0);
    const shown = a.out.join('\n');
    expect(shown).toContain('(hidden)');
    expect(shown).not.toContain(loadConfig().adminToken);
    const b = io();
    expect(await runCli(['config', 'set', 'maxRetries', '3'], b.io)).toBe(0);
    expect(loadConfig().settings.maxRetries).toBe(3);
    const c = io();
    expect(await runCli(['config', 'set', 'port', '80'], c.io)).toBe(1);
  });

  it('never resets without confirmation', async () => {
    const a = io();
    expect(await runCli(['reset'], a.io)).toBe(1);
    expect(fs.existsSync(path.join(home, 'config.json'))).toBe(true);
  });

  it('merges the Claude Desktop config and keeps a backup', () => {
    const file = path.join(home, 'claude', 'claude_desktop_config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { other: { command: 'x', args: [] } }, theme: 'dark' }));
    const { backup } = writeDesktopConfig(file);
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(json.theme).toBe('dark');
    expect(json.mcpServers.other).toBeDefined();
    expect(json.mcpServers.figmafy).toEqual({ command: 'npx', args: ['-y', '@figmafy/mcp'] });
    expect(fs.existsSync(backup!)).toBe(true);
    expect(readDesktopConfig(file).configured).toBe(true);
    fs.writeFileSync(file, '{ broken');
    expect(() => writeDesktopConfig(file)).toThrow(/not valid JSON/);
  });

  it('uses documented client paths and commands', () => {
    expect(claudeDesktopConfigPath('darwin')).toMatch(/Library[\\/]Application Support[\\/]Claude[\\/]claude_desktop_config\.json$/);
    expect(claudeDesktopConfigPath('win32', { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' })).toMatch(/Roaming[\\/]Claude[\\/]claude_desktop_config\.json$/);
    expect(claudeDesktopConfigPath('linux', { XDG_CONFIG_HOME: '/home/a/.config' })).toMatch(/\.config[\\/]Claude[\\/]/);
    expect(claudeCodeAddArgs()).toEqual(['mcp', 'add', '--scope', 'user', 'figmafy', '--', 'npx', '-y', '@figmafy/mcp']);
  });

  it('keeps the plugin manifest limited to the bridge ports', () => {
    const manifest = JSON.parse(fs.readFileSync('apps/figma-plugin/manifest.json', 'utf8'));
    expect(manifest.networkAccess.allowedDomains).toEqual(BRIDGE_PORTS.map(p => `ws://localhost:${p}`));
    expect(manifest.networkAccess.reasoning).toMatch(/localhost/);
    const ext = JSON.parse(fs.readFileSync('apps/chrome-extension/public/manifest.json', 'utf8'));
    expect(ext.permissions).toContain('alarms');
    expect(ext.optional_host_permissions).toEqual(['<all_urls>']);
    expect(ext.host_permissions).toBeUndefined();
  });
});
