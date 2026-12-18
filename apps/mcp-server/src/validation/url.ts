import dns from 'node:dns/promises';
import net from 'node:net';

export class UrlPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UrlPolicyError';
  }
}

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

function inRange(ip: string, cidr: string): boolean {
  const [base, bitsText] = cidr.split('/');
  const bits = Number(bitsText);
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base!) & mask);
}

const PRIVATE_V4 = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/4', '240.0.0.0/4',
];

/** True for loopback, private, link-local, CGNAT, multicast and reserved addresses. */
export function isPrivateAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, '');
  if (net.isIPv4(ip)) return PRIVATE_V4.some(range => inRange(ip, range));
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]!);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(lower);
  }
  return false;
}

/**
 * Normalizes and checks a URL requested by the MCP client. Only http(s) is
 * allowed; credentials in URLs are rejected; private network targets require the
 * `allowPrivateNetwork` setting so a prompt cannot point Chrome at local services.
 */
export async function validateCaptureUrl(
  input: string,
  options: { allowPrivateNetwork: boolean; resolve?: boolean },
): Promise<string> {
  const trimmed = input.trim();
  if (!trimmed) throw new UrlPolicyError('URL is empty.');
  if (trimmed.length > 2048) throw new UrlPolicyError('URL is longer than 2048 characters.');
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new UrlPolicyError(`"${trimmed.slice(0, 200)}" is not a valid URL.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UrlPolicyError(`Only http and https URLs can be captured (got ${url.protocol}).`);
  }
  if (url.username || url.password) {
    throw new UrlPolicyError('URLs with embedded credentials are not allowed.');
  }
  const host = url.hostname.toLowerCase();
  if (!host) throw new UrlPolicyError('URL has no host name.');
  if (
    host === 'chrome.google.com' && url.pathname.startsWith('/webstore') ||
    host === 'chromewebstore.google.com'
  ) {
    throw new UrlPolicyError('Chrome Web Store pages cannot be captured by extensions.');
  }

  if (!options.allowPrivateNetwork) {
    const literal = host.replace(/^\[|\]$/g, '');
    const isLocalName = host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
      host.endsWith('.internal') || !host.includes('.') && !net.isIP(literal);
    if (isLocalName || (net.isIP(literal) && isPrivateAddress(literal))) {
      throw new UrlPolicyError(
        `${host} is a local or private network address. Run "figmafy-mcp config set allowPrivateNetwork true" to allow it.`,
      );
    }
    if (options.resolve !== false && !net.isIP(literal)) {
      try {
        const records = await dns.lookup(host, { all: true });
        if (records.length && records.every(r => isPrivateAddress(r.address))) {
          throw new UrlPolicyError(
            `${host} resolves to a private network address. Run "figmafy-mcp config set allowPrivateNetwork true" to allow it.`,
          );
        }
      } catch (error) {
        if (error instanceof UrlPolicyError) throw error;
        // DNS failures are reported by Chrome when it loads the page.
      }
    }
  }
  url.hash = '';
  return url.toString();
}

/** A readable Figma page name for a URL path, e.g. "/pricing/teams" -> "Pricing / Teams". */
export function pageNameFromUrl(input: string): string {
  try {
    const url = new URL(input);
    const parts = url.pathname.split('/').filter(Boolean).map(part => {
      const words = decodeURIComponent(part).replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' ').trim();
      return words ? words.charAt(0).toUpperCase() + words.slice(1) : '';
    }).filter(Boolean);
    return parts.length ? parts.join(' / ').slice(0, 80) : 'Home';
  } catch {
    return 'Home';
  }
}

export function domainOf(input: string): string {
  try {
    return new URL(input).hostname.replace(/^www\./, '');
  } catch {
    return 'website';
  }
}
