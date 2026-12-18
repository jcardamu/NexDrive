import { getFileExtension } from '@/lib/format';
import type { DriveNode, FilePlugin, PluginAction, PluginViewerProps } from './types';
import type { ComponentType } from 'react';

export interface RegisteredPluginAction {
  pluginId: string;
  pluginName: string;
  action: PluginAction;
}

export class PluginRegistry {
  private plugins: FilePlugin[] = [];

  register(plugin: FilePlugin): void {
    const idx = this.plugins.findIndex((p) => p.id === plugin.id);
    if (idx >= 0) {
      this.plugins[idx] = plugin;
    } else {
      this.plugins.push(plugin);
    }
    this.plugins.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
  }

  unregister(id: string): void {
    this.plugins = this.plugins.filter((p) => p.id !== id);
  }

  clear(): void {
    this.plugins = [];
  }

  list(): FilePlugin[] {
    return [...this.plugins];
  }

  matchesMime(
    patterns: string[],
    mime: string,
    filename = '',
    extensions?: string[]
  ): boolean {
    const normalizedMime = (mime || '').toLowerCase().split(';')[0].trim();
    const mimeHit = patterns.some((rawPattern) => {
      const p = rawPattern.toLowerCase().trim();
      if (!p) return false;
      if (p === '*/*') return true;
      if (p.endsWith('/*')) {
        const prefix = p.slice(0, -1); // e.g. "image/"
        return normalizedMime.startsWith(prefix);
      }
      return normalizedMime === p;
    });
    if (mimeHit) return true;

    if (filename && extensions && extensions.length > 0) {
      const ext = getFileExtension(filename);
      if (ext && extensions.some((e) => e.toLowerCase() === ext)) {
        return true;
      }
    }
    return false;
  }

  matches(plugin: FilePlugin, node: DriveNode): boolean {
    if (node.is_folder) return false;
    const patterns = [...(plugin.mimeTypes ?? []), ...(plugin.mimePatterns ?? [])];
    return this.matchesMime(patterns, node.mime_type, node.name, plugin.extensions);
  }

  getViewerComponent(plugin: FilePlugin): ComponentType<PluginViewerProps> | undefined {
    return plugin.Viewer ?? plugin.component;
  }

  getViewer(node: DriveNode): FilePlugin | undefined {
    return this.plugins.find(
      (p) => Boolean(this.getViewerComponent(p)) && this.matches(p, node)
    );
  }

  getDefaultViewer(mime: string, filename = ''): FilePlugin | undefined {
    return this.plugins.find((p) => {
      if (!this.getViewerComponent(p)) return false;
      const patterns = [...(p.mimeTypes ?? []), ...(p.mimePatterns ?? [])];
      return this.matchesMime(patterns, mime, filename, p.extensions);
    });
  }

  getViewersForMime(mime: string, filename = ''): FilePlugin[] {
    return this.plugins.filter((p) => {
      if (!this.getViewerComponent(p)) return false;
      const patterns = [...(p.mimeTypes ?? []), ...(p.mimePatterns ?? [])];
      return this.matchesMime(patterns, mime, filename, p.extensions);
    });
  }

  getEditor(node: DriveNode): FilePlugin | undefined {
    return this.plugins.find((p) => Boolean(p.Editor) && this.matches(p, node));
  }

  getActions(node: DriveNode, canEdit = false): RegisteredPluginAction[] {
    if (node.is_folder) return [];
    const out: RegisteredPluginAction[] = [];
    for (const plugin of this.plugins) {
      if (!this.matches(plugin, node)) continue;
      if (plugin.actions) {
        for (const action of plugin.actions) {
          if (action.requiresWrite && !canEdit) continue;
          if (action.isVisible && !action.isVisible(node)) continue;
          out.push({ pluginId: plugin.id, pluginName: plugin.name, action });
        }
      }
      if (plugin.onAction) {
        out.push({
          pluginId: plugin.id,
          pluginName: plugin.name,
          action: {
            id: `${plugin.id}.default`,
            label: plugin.name,
            icon: plugin.icon,
            onExecute: plugin.onAction,
          },
        });
      }
    }
    return out;
  }

  getActionsForMime(
    mime: string,
    filename = '',
    canEdit = false
  ): RegisteredPluginAction[] {
    const out: RegisteredPluginAction[] = [];
    for (const plugin of this.plugins) {
      const patterns = [...(plugin.mimeTypes ?? []), ...(plugin.mimePatterns ?? [])];
      if (!this.matchesMime(patterns, mime, filename, plugin.extensions)) continue;
      if (plugin.actions) {
        for (const action of plugin.actions) {
          if (action.requiresWrite && !canEdit) continue;
          out.push({ pluginId: plugin.id, pluginName: plugin.name, action });
        }
      }
      if (plugin.onAction) {
        out.push({
          pluginId: plugin.id,
          pluginName: plugin.name,
          action: {
            id: `${plugin.id}.default`,
            label: plugin.name,
            icon: plugin.icon,
            onExecute: plugin.onAction,
          },
        });
      }
    }
    return out;
  }
}

export const pluginRegistry = new PluginRegistry();
