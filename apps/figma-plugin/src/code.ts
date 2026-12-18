import { validateWeb2FigmaDocument } from '@web2figma/shared-schema';
import { FigmaDesignImporter, findOrCreatePage } from './importer/importOrchestrator.js';
import type { BridgeCallMethod, FileInfo, PluginToUiMessage, UiToPluginMessage } from './messages.js';

figma.showUI(__html__, {
  width: 440,
  height: 514,
  title: 'Figmafy Importer',
  themeColors: true,
});

const importer = new FigmaDesignImporter();
/** Request id of the Claude import that is running, if any. */
let activeRequestId: string | undefined;
/** Imports run one at a time, whether they come from a file drop or from Claude. */
let importChain: Promise<void> = Promise.resolve();
const STORAGE_KEYS = new Set(['figmafy_mcp_v1']);

function postToUi(message: PluginToUiMessage): void {
  figma.ui.postMessage(message);
}

function fileInfo(): FileInfo {
  let fileKey: string | undefined;
  try {
    // Only private and development plugins with enablePrivatePluginApi receive the key.
    fileKey = figma.fileKey || undefined;
  } catch {
    fileKey = undefined;
  }
  return { fileName: figma.root.name, fileKey, currentPageName: figma.currentPage.name };
}

// The UI asks for file info when the Claude bridge starts; page changes are pushed.
figma.on('currentpagechange', () => postToUi({ type: 'FILE_INFO', info: fileInfo() }));

// Claim only Figmafy packages. Returning false synchronously prevents the
// default ZIP-to-code-layer import while we read the bytes asynchronously.
let dropQueue = Promise.resolve();
figma.on('drop', ({ files }) => {
  if (!files.length || !files.every(file => /^figmafy-.*\.(zip|json)$/i.test(file.name))) return true;
  for (const file of files) {
    dropQueue = dropQueue.then(async () => {
      try {
        postToUi({ type: 'CANVAS_CAPTURE', name: file.name, bytes: await file.getBytesAsync() });
      } catch {
        figma.notify('Could not read ' + file.name + '. Choose it inside Figmafy.', { error: true });
      }
    });
  }
  return false;
});

class CallError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

async function sceneNode(nodeId: unknown): Promise<SceneNode> {
  if (typeof nodeId !== 'string' || !/^[\d:;I-]{3,80}$/.test(nodeId)) throw new CallError('BAD_REQUEST', 'Invalid node id.');
  const node = await figma.getNodeByIdAsync(nodeId);
  if (!node || node.type === 'DOCUMENT' || node.type === 'PAGE') throw new CallError('NODE_NOT_FOUND', 'The frame no longer exists.');
  return node as SceneNode;
}

function pageOf(node: BaseNode): PageNode | null {
  let current: BaseNode | null = node;
  while (current && current.type !== 'PAGE') current = current.parent;
  return current as PageNode | null;
}

/** Counts layers of an imported frame so the server can compare with the capture. */
function verify(node: SceneNode) {
  const counts = { descendantCount: 0, textCount: 0, emptyTextCount: 0, imageFillCount: 0, vectorCount: 0, frameCount: 0, autoLayoutCount: 0, hiddenCount: 0 };
  const visit = (n: SceneNode) => {
    if (!n.visible) counts.hiddenCount += 1;
    if (n.type === 'TEXT') {
      counts.textCount += 1;
      if (!n.characters.trim()) counts.emptyTextCount += 1;
    }
    if (n.type === 'VECTOR' || n.type === 'BOOLEAN_OPERATION' || n.type === 'STAR' || n.type === 'POLYGON' || n.type === 'LINE') counts.vectorCount += 1;
    if (n.type === 'FRAME') {
      counts.frameCount += 1;
      if (n.layoutMode !== 'NONE') counts.autoLayoutCount += 1;
    }
    if ('fills' in n && Array.isArray(n.fills) && (n.fills as readonly Paint[]).some(p => p.type === 'IMAGE')) counts.imageFillCount += 1;
    if ('children' in n) {
      for (const child of n.children) {
        counts.descendantCount += 1;
        visit(child);
      }
    }
  };
  visit(node);
  return {
    exists: true,
    nodeId: node.id,
    name: node.name,
    pageName: pageOf(node)?.name,
    width: node.width,
    height: node.height,
    ...counts,
  };
}

async function bridgeCall(method: BridgeCallMethod, params: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case 'getFileInfo':
      return fileInfo();
    case 'listPages': {
      const pages = [];
      for (const page of figma.root.children) {
        await page.loadAsync();
        pages.push({
          id: page.id,
          name: page.name,
          topLevelFrames: page.children.length,
          current: page.id === figma.currentPage.id,
          figmafyFrames: page.children.filter(n => !!n.getPluginData('figmafyKey')).map(n => n.name).slice(0, 50),
        });
      }
      return pages;
    }
    case 'createPage': {
      const name = typeof params.name === 'string' ? params.name : '';
      if (!name.trim()) throw new CallError('BAD_REQUEST', 'A page name is required.');
      const { page, created } = await findOrCreatePage(name);
      return { id: page.id, name: page.name, created };
    }
    case 'verify': {
      try {
        return verify(await sceneNode(params.nodeId));
      } catch (error) {
        if (error instanceof CallError && error.code === 'NODE_NOT_FOUND') return { exists: false, nodeId: String(params.nodeId) };
        throw error;
      }
    }
    case 'exportNode': {
      const node = await sceneNode(params.nodeId);
      const width = Math.max(32, Math.min(1600, Number(params.width) || 400, Math.ceil(node.width)));
      const bytes = await node.exportAsync({ format: 'PNG', constraint: { type: 'WIDTH', value: width } });
      return { bytes, nodeWidth: node.width, nodeHeight: node.height, exportWidth: width };
    }
    case 'storageGet': {
      const key = String(params.key);
      if (!STORAGE_KEYS.has(key)) throw new CallError('BAD_REQUEST', 'Unknown storage key.');
      return (await figma.clientStorage.getAsync(key)) ?? null;
    }
    case 'storageSet': {
      const key = String(params.key);
      if (!STORAGE_KEYS.has(key)) throw new CallError('BAD_REQUEST', 'Unknown storage key.');
      await figma.clientStorage.setAsync(key, params.value);
      return true;
    }
    default:
      throw new CallError('UNSUPPORTED', `Unknown call ${String(method)}.`);
  }
}

function runImport(msg: Extract<UiToPluginMessage, { type: 'IMPORT_DESIGN' }>): Promise<void> {
  const requestId = msg.requestId;
  // Re-validate inside the plugin sandbox as defense-in-depth
  const validation = validateWeb2FigmaDocument(msg.document);
  if (!validation.valid || !validation.sanitized) {
    postToUi({
      type: 'IMPORT_ERROR',
      error: validation.errors[0]?.message ?? 'Invalid Figmafy Design JSON.',
      requestId,
    });
    return Promise.resolve();
  }
  const document = validation.sanitized;
  return (async () => {
    activeRequestId = requestId;
    try {
      const report = await importer.importDocument(
        document,
        msg.binaryAssets ?? {},
        msg.svgAssets ?? {},
        msg.options,
        (payload) => postToUi({ type: 'IMPORT_PROGRESS', payload, requestId }),
        msg.placement,
      );

      if (!report) {
        postToUi({ type: 'IMPORT_CANCELLED', requestId });
        return;
      }

      figma.notify(
        report.placement?.skipped
          ? `Figmafy: "${report.rootFrameName}" was already imported.`
          : `Figmafy imported ${report.createdCount} layers (${report.failedCount} failed).`,
      );
      postToUi({ type: 'IMPORT_COMPLETE', report, requestId });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      figma.notify(`Figmafy import error: ${message}`, { error: true });
      postToUi({ type: 'IMPORT_ERROR', error: message, requestId });
    } finally {
      activeRequestId = undefined;
    }
  })();
}

figma.ui.onmessage = async (msg: UiToPluginMessage) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'RESIZE_UI') {
    figma.ui.resize(
      Math.max(360, Math.min(800, msg.width)),
      Math.max(240, Math.min(900, msg.height)),
    );
    return;
  }

  if (msg.type === 'CANCEL_IMPORT') {
    // A Claude cancel only stops its own import, never a manual one.
    if (!msg.requestId || msg.requestId === activeRequestId) importer.cancel();
    return;
  }

  if (msg.type === 'BRIDGE_CALL') {
    try {
      const result = await bridgeCall(msg.method, msg.params ?? {});
      postToUi({ type: 'BRIDGE_RESULT', requestId: msg.requestId, ok: true, result });
    } catch (error) {
      postToUi({
        type: 'BRIDGE_RESULT',
        requestId: msg.requestId,
        ok: false,
        code: error instanceof CallError ? error.code : 'INTERNAL',
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  if (msg.type === 'IMPORT_DESIGN') {
    importChain = importChain.then(() => runImport(msg));
  }
};
