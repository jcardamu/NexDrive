import {
  CANONICAL_OFFICE_EXTENSIONS,
  subscribeCapabilities,
} from '@/stores/capabilitiesStore';
import { pluginRegistry } from './registry';
import { imageViewerPlugin } from './builtins/imageViewer';
import { imageStudioPlugin } from './builtins/imageStudio';
import { pdfViewerPlugin } from './builtins/pdfViewer';
import { pdfStudioPlugin } from './builtins/pdfStudio';
import { mediaViewerPlugin } from './builtins/mediaViewer';
import { codeTextViewerPlugin } from './builtins/codeTextViewer';
import { nativeTextEditorPlugin } from './builtins/nativeTextEditor';
import { safeWebViewerPlugin } from './builtins/safeWebViewer';
import { fallbackViewerPlugin } from './builtins/fallbackViewer';
import {
  createOfficeFallbackPlugin,
  createOfficeStudioPlugin,
  OFFICE_FALLBACK_PLUGIN_ID,
  OFFICE_STUDIO_PLUGIN_ID,
} from './builtins/officeStudio';

let registered = false;
let subscribed = false;

export function syncOfficePlugins(opts: {
  officeEnabled: boolean;
  officeExtensions?: string[];
}): void {
  if (opts.officeEnabled) {
    const exts =
      opts.officeExtensions && opts.officeExtensions.length > 0
        ? opts.officeExtensions
        : [...CANONICAL_OFFICE_EXTENSIONS];
    pluginRegistry.unregister(OFFICE_FALLBACK_PLUGIN_ID);
    pluginRegistry.register(createOfficeStudioPlugin(exts));
  } else {
    pluginRegistry.unregister(OFFICE_STUDIO_PLUGIN_ID);
    pluginRegistry.register(createOfficeFallbackPlugin());
  }
}

export function registerBuiltinPlugins(): void {
  if (!registered) {
    registered = true;
    pluginRegistry.register(imageViewerPlugin);
    pluginRegistry.register(imageStudioPlugin);
    pluginRegistry.register(pdfViewerPlugin);
    pluginRegistry.register(pdfStudioPlugin);
    pluginRegistry.register(mediaViewerPlugin);
    pluginRegistry.register(safeWebViewerPlugin);
    pluginRegistry.register(codeTextViewerPlugin);
    pluginRegistry.register(nativeTextEditorPlugin);
    pluginRegistry.register(fallbackViewerPlugin);
    // Start safely in Mode OFF fallback until runtime GET /api/v1/capabilities responds
    syncOfficePlugins({ officeEnabled: false });
  }

  if (!subscribed) {
    subscribed = true;
    subscribeCapabilities(({ officeEnabled, officeExtensions }) => {
      syncOfficePlugins({ officeEnabled, officeExtensions });
    });
  }
}

registerBuiltinPlugins();

export { pluginRegistry, PluginRegistry } from './registry';
export type {
  FilePlugin,
  PluginAction,
  PluginContext,
  PluginViewerProps,
  PluginEditorProps,
} from './types';
