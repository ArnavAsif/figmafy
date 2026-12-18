/**
 * Diagnostic logging. Everything goes to stderr: in MCP stdio mode stdout carries
 * only protocol messages.
 */

type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function threshold(): number {
  const env = (process.env.FIGMAFY_LOG_LEVEL || 'info').toLowerCase() as Level;
  return ORDER[env] ?? ORDER.info;
}

/** Removes secrets and data URIs from text before it is logged. */
export function redact(text: string): string {
  return text
    .replace(/data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{16,}/gi, 'data:[redacted]')
    .replace(/("?(?:token|adminToken|code|tokenHash)"?\s*[:=]\s*"?)[^",\s}]+/gi, '$1[redacted]')
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, '[redacted]');
}

function write(level: Level, scope: string, message: string, extra?: unknown): void {
  if (ORDER[level] < threshold()) return;
  let line = `[figmafy ${level}] ${scope}: ${message}`;
  if (extra !== undefined) {
    const detail = extra instanceof Error ? extra.message : typeof extra === 'string' ? extra : JSON.stringify(extra);
    line += ` ${detail}`;
  }
  process.stderr.write(`${redact(line)}\n`);
}

export function createLogger(scope: string) {
  return {
    debug: (message: string, extra?: unknown) => write('debug', scope, message, extra),
    info: (message: string, extra?: unknown) => write('info', scope, message, extra),
    warn: (message: string, extra?: unknown) => write('warn', scope, message, extra),
    error: (message: string, extra?: unknown) => write('error', scope, message, extra),
  };
}

export type Logger = ReturnType<typeof createLogger>;
