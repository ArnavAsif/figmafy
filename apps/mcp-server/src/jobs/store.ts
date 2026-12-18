import fs from 'node:fs';
import path from 'node:path';
import type { Web2FigmaDocument } from '@web2figma/shared-schema';
import { ensureHome } from '../config/config.js';
import { createLogger } from '../utils/log.js';
import type { CaptureRecordMeta, JobRecord } from './types.js';

const log = createLogger('store');
const ID_PATTERN = /^[a-z0-9-]{8,64}$/i;

/** Rejects ids that could escape the store directories. */
export function assertSafeId(id: string): string {
  if (!ID_PATTERN.test(id)) throw new Error(`Invalid id "${String(id).slice(0, 80)}".`);
  return id;
}

function writeAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Jobs and captured designs on disk under ~/.figmafy. */
export class JobStore {
  readonly home: string;

  constructor() {
    this.home = ensureHome();
  }

  private jobFile(id: string): string {
    return path.join(this.home, 'jobs', `${assertSafeId(id)}.json`);
  }

  private captureFile(id: string, kind: 'meta' | 'doc'): string {
    return path.join(this.home, 'captures', `${assertSafeId(id)}.${kind}.json`);
  }

  saveJob(job: JobRecord): void {
    writeAtomic(this.jobFile(job.id), JSON.stringify(job));
  }

  loadJob(id: string): JobRecord | undefined {
    try {
      return JSON.parse(fs.readFileSync(this.jobFile(id), 'utf8')) as JobRecord;
    } catch {
      return undefined;
    }
  }

  listJobs(): JobRecord[] {
    const dir = path.join(this.home, 'jobs');
    const jobs: JobRecord[] = [];
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const job = this.loadJob(name.slice(0, -5));
      if (job) jobs.push(job);
    }
    return jobs.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  /** Claims an interrupted job for this process. Returns false if another live process owns it. */
  claimJob(id: string): boolean {
    const lock = path.join(this.home, 'jobs', `${assertSafeId(id)}.lock`);
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
      return true;
    } catch {
      try {
        const owner = Number(fs.readFileSync(lock, 'utf8'));
        if (owner !== process.pid && isProcessAlive(owner)) return false;
        fs.writeFileSync(lock, String(process.pid));
        return true;
      } catch {
        return false;
      }
    }
  }

  releaseJob(id: string): void {
    try {
      fs.rmSync(path.join(this.home, 'jobs', `${assertSafeId(id)}.lock`), { force: true });
    } catch {
      // ignore
    }
  }

  saveCapture(meta: CaptureRecordMeta, document: Web2FigmaDocument): void {
    writeAtomic(this.captureFile(meta.id, 'doc'), JSON.stringify(document));
    writeAtomic(this.captureFile(meta.id, 'meta'), JSON.stringify(meta));
  }

  loadCaptureMeta(id: string): CaptureRecordMeta | undefined {
    try {
      return JSON.parse(fs.readFileSync(this.captureFile(id, 'meta'), 'utf8')) as CaptureRecordMeta;
    } catch {
      return undefined;
    }
  }

  loadCaptureDocument(id: string): Web2FigmaDocument | undefined {
    try {
      return JSON.parse(fs.readFileSync(this.captureFile(id, 'doc'), 'utf8')) as Web2FigmaDocument;
    } catch {
      return undefined;
    }
  }

  /** Deletes captures and finished jobs older than the retention period. */
  cleanup(retentionDays: number): { captures: number; jobs: number } {
    const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    let captures = 0;
    let jobs = 0;
    for (const [dir, isJob] of [['captures', false], ['jobs', true]] as const) {
      const full = path.join(this.home, dir);
      for (const name of fs.readdirSync(full)) {
        const file = path.join(full, name);
        try {
          const stat = fs.statSync(file);
          if (stat.mtimeMs >= cutoff) continue;
          if (name.endsWith('.tmp')) {
            fs.rmSync(file, { force: true });
            continue;
          }
          if (isJob && name.endsWith('.json')) {
            const job = this.loadJob(name.slice(0, -5));
            if (job && !['COMPLETED', 'PARTIALLY_COMPLETED', 'FAILED', 'CANCELLED'].includes(job.state)) continue;
            jobs += 1;
          } else if (!isJob && name.endsWith('.doc.json')) {
            captures += 1;
          }
          fs.rmSync(file, { force: true });
        } catch (error) {
          log.debug('Cleanup skipped a file', error);
        }
      }
    }
    return { captures, jobs };
  }
}
