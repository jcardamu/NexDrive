import { pluginRegistry } from './registry';
import { imageViewerPlugin } from './builtins/imageViewer';
import { pdfViewerPlugin } from './builtins/pdfViewer';
import { mediaViewerPlugin } from './builtins/mediaViewer';
import { codeTextViewerPlugin } from './builtins/codeTextViewer';
import { fallbackViewerPlugin } from './builtins/fallbackViewer';

let registered = false;

export function registerBuiltinPlugins(): void {
  if (registered) return;
  registered = true;
  pluginRegistry.register(imageViewerPlugin);
  pluginRegistry.register(pdfViewerPlugin);
  pluginRegistry.register(mediaViewerPlugin);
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
