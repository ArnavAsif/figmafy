import { validateWeb2FigmaDocument } from '@web2figma/shared-schema';
import { FigmaDesignImporter } from './importer/importOrchestrator.js';
import type { PluginToUiMessage, UiToPluginMessage } from './messages.js';

figma.showUI(__html__, {
  width: 440,
  height: 620,
  title: 'Figmafy Importer',
  themeColors: true,
});

const importer = new FigmaDesignImporter();

function postToUi(message: PluginToUiMessage): void {
  figma.ui.postMessage(message);
}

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

figma.ui.onmessage = async (msg: UiToPluginMessage) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'RESIZE_UI') {
    figma.ui.resize(
      Math.max(360, Math.min(800, msg.width)),
      Math.max(420, Math.min(900, msg.height)),
    );
    return;
  }

  if (msg.type === 'CANCEL_IMPORT') {
    importer.cancel();
    return;
  }

  if (msg.type === 'IMPORT_DESIGN') {
    // Re-validate inside the plugin sandbox as defense-in-depth
    const validation = validateWeb2FigmaDocument(msg.document);
    if (!validation.valid || !validation.sanitized) {
      postToUi({
        type: 'IMPORT_ERROR',
        error: validation.errors[0]?.message ?? 'Invalid Figmafy Design JSON.',
      });
      return;
    }

    try {
      const report = await importer.importDocument(
        validation.sanitized,
        msg.binaryAssets ?? {},
        msg.svgAssets ?? {},
        msg.options,
        (payload) => postToUi({ type: 'IMPORT_PROGRESS', payload }),
      );

      if (!report) {
        postToUi({ type: 'IMPORT_CANCELLED' });
        return;
      }

      figma.notify(
        `Figmafy imported ${report.createdCount} layers (${report.failedCount} failed).`,
      );
      postToUi({ type: 'IMPORT_COMPLETE', report });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      figma.notify(`Figmafy import error: ${message}`, { error: true });
      postToUi({ type: 'IMPORT_ERROR', error: message });
    }
  }
};
