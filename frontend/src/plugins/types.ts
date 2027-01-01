import type { ComponentType } from 'react';
import type { DriveNode } from '@/types/api';

export type { DriveNode };

export interface OpenEditorOptions {
  tab?: 'crop' | 'adjust' | 'resize' | 'background';
  autoExtract?: boolean;
}

export interface PluginContext {
  /** Upload a modified Blob as a new version (`replace`) or new sibling (`rename`). */
  saveNodeContent: (
    node: DriveNode,
    blob: Blob,
    options?: { conflictStrategy?: 'replace' | 'rename'; filename?: string; mimeType?: string }
  ) => Promise<DriveNode>;
  /** Enqueue a backend FileProcessor job (e.g. "convert.document"). */
  enqueueJob: (type: string, inputNodeId: string, payload?: Record<string, unknown>) => Promise<void>;
  /** Notify UI & refresh query cache. */
  toast: (message: string, variant?: 'info' | 'success' | 'error') => void;
  closeModal: () => void;
  downloadFile: (node: DriveNode) => void;
  openEditor?: (node: DriveNode, options?: OpenEditorOptions) => void;
  onNodeUpdated?: (node: DriveNode) => void;
}

export interface PluginViewerProps {
  node: DriveNode;
  downloadUrl: string;
  inlineUrl: string;
  ctx: PluginContext;
  canEdit?: boolean;
  onOpenEditor?: () => void;
}

export interface PluginEditorProps extends PluginViewerProps {
  canEdit: boolean;
  initialTab?: 'crop' | 'adjust' | 'resize' | 'background';
  autoExtractBackground?: boolean;
}

export interface PluginAction {
  id: string;
  label: string;
  /** Optional Lucide icon key */
  icon?: string;
  /** Hide or disable when user only has viewer access */
  requiresWrite?: boolean;
  /** Optional extra predicate (e.g. only when !node.is_folder) */
  isVisible?: (node: DriveNode) => boolean;
  onExecute: (node: DriveNode, ctx: PluginContext) => Promise<void> | void;
}

export interface FilePlugin {
  id: string;
  name: string;
  version?: string;
  icon?: string;
  kind?: 'viewer' | 'editor' | 'action';
  /** Supports exact MIME ("application/pdf"), wildcard ("image/*"), or any MIME */
  mimeTypes?: string[];
  /** Alias for mimeTypes */
  mimePatterns?: string[];
  extensions?: string[];
  /** Higher priority wins when multiple plugins match */
  priority?: number;
  Viewer?: ComponentType<PluginViewerProps>;
  Editor?: ComponentType<PluginEditorProps>;
  /** Alias for Viewer/Editor component */
  component?: ComponentType<PluginViewerProps>;
  actions?: PluginAction[];
  onAction?: (node: DriveNode, ctx: PluginContext) => Promise<void> | void;
}
