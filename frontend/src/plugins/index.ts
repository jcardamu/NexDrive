import { pluginRegistry } from './registry';
import { imageViewerPlugin } from './builtins/imageViewer';
import { imageStudioPlugin } from './builtins/imageStudio';
import { pdfViewerPlugin } from './builtins/pdfViewer';
import { pdfStudioPlugin } from './builtins/pdfStudio';
import { mediaViewerPlugin } from './builtins/mediaViewer';
import { codeTextViewerPlugin } from './builtins/codeTextViewer';
import { safeWebViewerPlugin } from './builtins/safeWebViewer';
import { fallbackViewerPlugin } from './builtins/fallbackViewer';

let registered = false;

export function registerBuiltinPlugins(): void {
  if (registered) return;
  registered = true;
  pluginRegistry.register(imageViewerPlugin);
  pluginRegistry.register(imageStudioPlugin);
  pluginRegistry.register(pdfViewerPlugin);
  pluginRegistry.register(pdfStudioPlugin);
  pluginRegistry.register(mediaViewerPlugin);
  pluginRegistry.register(safeWebViewerPlugin);
  pluginRegistry.register(codeTextViewerPlugin);
  pluginRegistry.register(fallbackViewerPlugin);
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
