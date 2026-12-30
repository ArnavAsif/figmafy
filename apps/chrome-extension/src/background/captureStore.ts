import type { StoredCaptureState } from '../utils/messages.js';

/**
 * Chrome stops an idle service worker after 30 seconds, which used to lose a
 * finished capture when the popup was closed. The design is kept in IndexedDB
 * (it can exceed the storage.session quota) until the browser closes.
 */
const META_KEY = 'figmafy_capture_v1';
const DB = 'figmafy';
const STORE = 'capture';

type Meta = Omit<StoredCaptureState, 'document' | 'progress'>;

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

async function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await database();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = work(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

const available = () => typeof indexedDB !== 'undefined' && typeof chrome !== 'undefined' && !!chrome.storage?.session;

// Writes run in order, so an old capture cannot overwrite a newer state.
let queue: Promise<unknown> = Promise.resolve();

export function saveCaptureState({ document, progress: _progress, ...meta }: StoredCaptureState): Promise<void> {
  if (!available()) return Promise.resolve();
  const next = queue.then(async () => {
    if (document) await run('readwrite', store => store.put(document, 'last'));
    else await run('readwrite', store => store.delete('last'));
    await chrome.storage.session.set({ [META_KEY]: meta satisfies Meta });
  }).catch(() => {});
  queue = next;
  return next;
}

/** The state before the worker was stopped, or undefined in a new browser session. */
export async function loadCaptureState(): Promise<StoredCaptureState | undefined> {
  if (!available()) return undefined;
  try {
    const meta = (await chrome.storage.session.get(META_KEY))[META_KEY] as Meta | undefined;
    if (!meta) {
      await run('readwrite', store => store.delete('last'));
      return undefined;
    }
    if (meta.status !== 'completed') return meta;
    const document = await run('readonly', store => store.get('last'));
    return document ? { ...meta, document } : undefined;
  } catch {
    return undefined;
  }
}
