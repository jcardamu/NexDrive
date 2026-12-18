# NexDrive Phase 2 Extensibility & Plugin Guide

NexDrive is architected with clean extension seams on both the **Frontend** (client-side viewers, editors, and context-menu actions) and the **Backend** (durable Asynq background `FileProcessor` workers and optional sidecar containers). Phase 1 ships the core registry interfaces and wiring so Phase 2 plugins drop in without refactoring core drive logic.

---

## 1. Frontend Plugins (`/frontend/src/plugins/`)

### 1.1 `FilePlugin` Interface

Defined in `/frontend/src/plugins/types.ts` and registered in `/frontend/src/plugins/registry.ts`:

```ts
import type { ComponentType } from 'react';
import type { components } from '../api/schema';

export type DriveNode = components['schemas']['Node'];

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
}

export interface PluginViewerProps {
  node: DriveNode;
  downloadUrl: string; // e.g. `/api/v1/nodes/${node.id}/download?inline=true`
  ctx: PluginContext;
}

export interface PluginEditorProps extends PluginViewerProps {
  canEdit: boolean;
}

export interface PluginAction {
  id: string;
  label: string;
  /** Optional Lucide icon key or React component */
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
  version: string;
  /** Supports exact MIME ("application/pdf"), wildcard ("image/*"), or extension fallback */
  mimeTypes: string[];
  extensions?: string[];
  /** Higher priority wins when multiple plugins match for default Viewer/Editor */
  priority?: number;
  Viewer?: ComponentType<PluginViewerProps>;
  Editor?: ComponentType<PluginEditorProps>;
  actions?: PluginAction[];
}
```

### 1.2 Registry (`/frontend/src/plugins/registry.ts`)

```ts
import type { DriveNode, FilePlugin, PluginAction } from './types';

class PluginRegistry {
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

  matches(plugin: FilePlugin, node: DriveNode): boolean {
    if (node.is_folder) return false;
    const mime = (node.mime_type || '').toLowerCase();
    const ext = node.name.includes('.') ? '.' + node.name.split('.').pop()!.toLowerCase() : '';

    const mimeHit = plugin.mimeTypes.some((pattern) => {
      const p = pattern.toLowerCase();
      if (p === '*/*') return true;
      if (p.endsWith('/*')) return mime.startsWith(p.slice(0, -1));
      return mime === p;
    });
    if (mimeHit) return true;

    return Boolean(ext && plugin.extensions?.some((e) => e.toLowerCase() === ext));
  }

  getViewer(node: DriveNode): FilePlugin | undefined {
    return this.plugins.find((p) => p.Viewer && this.matches(p, node));
  }

  getEditor(node: DriveNode): FilePlugin | undefined {
    return this.plugins.find((p) => p.Editor && this.matches(p, node));
  }

  getActions(node: DriveNode, canEdit: boolean): Array<{ pluginId: string; action: PluginAction }> {
    const out: Array<{ pluginId: string; action: PluginAction }> = [];
    for (const plugin of this.plugins) {
      if (!this.matches(plugin, node) || !plugin.actions) continue;
      for (const action of plugin.actions) {
        if (action.requiresWrite && !canEdit) continue;
        if (action.isVisible && !action.isVisible(node)) continue;
        out.push({ pluginId: plugin.id, action });
      }
    }
    return out;
  }
}

export const pluginRegistry = new PluginRegistry();
```

### 1.3 Example Plugin: Browser PDF Editor (`pdf-editor`)

A client-side PDF editor using `pdf-lib` / `pdfjs-dist` (runs completely in browser WASM/JS with zero server load):

```ts
// frontend/src/plugins/examples/pdfEditorPlugin.tsx
import React, { useState } from 'react';
import type { FilePlugin, PluginEditorProps } from '../types';

const PdfEditorView: React.FC<PluginEditorProps> = ({ node, downloadUrl, canEdit, ctx }) => {
  const [saving, setSaving] = useState(false);

  async function handleRotateAndSave() {
    setSaving(true);
    try {
      // Phase 2 implementation loads `pdf-lib` dynamically:
      // const { PDFDocument, degrees } = await import('pdf-lib');
      // const bytes = await fetch(downloadUrl, { credentials: 'include' }).then((r) => r.arrayBuffer());
      // const pdfDoc = await PDFDocument.load(bytes);
      // pdfDoc.getPages().forEach((p) => p.setRotation(degrees((p.getRotation().angle + 90) % 360)));
      // const outBytes = await pdfDoc.save();
      // await ctx.saveNodeContent(node, new Blob([outBytes], { type: 'application/pdf' }), {
      //   conflictStrategy: 'replace', // creates a new NodeVersion automatically
      // });
      ctx.toast('Saved new PDF version', 'success');
      ctx.closeModal();
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-col h-full gap-3">
      <div className="flex items-center justify-between border-b pb-2">
        <span className="font-medium truncate">{node.name}</span>
        {canEdit && (
          <button
            onClick={handleRotateAndSave}
            disabled={saving}
            className="px-3 py-1.5 rounded bg-blue-600 text-white text-sm"
          >
            {saving ? 'Saving version...' : 'Rotate & Save Version'}
          </button>
        )}
      </div>
      <iframe title={node.name} src={downloadUrl} className="w-full flex-1 rounded border" />
    </div>
  );
};

export const pdfEditorPlugin: FilePlugin = {
  id: 'builtin.pdf-editor',
  name: 'PDF Viewer & Editor',
  version: '1.0.0',
  mimeTypes: ['application/pdf'],
  extensions: ['.pdf'],
  priority: 50,
  Editor: PdfEditorView,
  actions: [
    {
      id: 'pdf.extract-text',
      label: 'Extract Text / OCR',
      requiresWrite: true,
      onExecute: async (node, ctx) => {
        await ctx.enqueueJob('convert.pdf_ocr', node.id, { language: 'eng' });
        ctx.toast('OCR job queued', 'info');
      },
    },
  ],
};
```

---

## 2. Backend `FileProcessor` & Background Jobs (`/backend/internal/jobs/`)

### 2.1 `FileProcessor` Interface

Defined in `/backend/internal/jobs/processor.go`:

```go
package jobs

import (
	"context"
	"encoding/json"

	"github.com/google/uuid"
)

type ProcessorDescriptor struct {
	Type               string         `json:"type"`
	Name               string         `json:"name"`
	Description        string         `json:"description"`
	SupportedMimeTypes []string       `json:"supported_mime_types"`
	Enabled            bool           `json:"enabled"`
	ParamsSchema       map[string]any `json:"params_schema,omitempty"`
}

type ProgressReporter func(ctx context.Context, progress int) error

type ProcessRequest struct {
	JobID       uuid.UUID
	UserID      uuid.UUID
	InputNodeID *uuid.UUID
	Payload     json.RawMessage
	Report      ProgressReporter
}

type ProcessResult struct {
	OutputNodeID *uuid.UUID
}

type FileProcessor interface {
	Type() string
	Descriptor() ProcessorDescriptor
	Process(ctx context.Context, req ProcessRequest) (ProcessResult, error)
}
```

### 2.2 Job Lifecycle (`background_jobs` + Asynq + SSE)

1. **Discovery**: `GET /api/v1/jobs/processors` returns `registry.List()` so the frontend can dynamically surface context-menu actions or conversion options only when enabled.
2. **Submission**: `POST /api/v1/jobs`:
   - Validates the requested `type` exists and is enabled in the registry.
   - If `input_node_id` is set, verifies the caller has `CanRead` (and `CanWrite` in the target folder if producing an output node).
   - Inserts a `background_jobs` row (`status = 'queued'`, `progress = 0`).
   - Enqueues Asynq task `"nexdrive:job"` with `{ "job_id": "<uuid>" }` (max retry `2`, configurable timeout).
   - Publishes initial `job.updated` SSE event to `nexdrive:events:user:{user_id}`.
3. **Worker Execution** (`MODE=all` or `MODE=worker`):
   - Loads `background_jobs` row, transitions to `status = 'running'`, publishes `job.updated`.
   - Calls `processor.Process(ctx, req)`.
   - `req.Report(ctx, pct)` updates `background_jobs.progress` in PostgreSQL and publishes `job.updated` over Redis Pub/Sub.
   - On completion: updates `status = 'completed'`, `progress = 100`, `output_node_id = result.OutputNodeID`, publishes `job.updated` (and `node.created` if a new output file was produced).
   - On cancellation (`DELETE /api/v1/jobs/{id}`): marks `status = 'cancelled'` (and cancels Asynq task / context).
   - On error: marks `status = 'failed'`, stores sanitized error in `background_jobs.error`, publishes `job.updated`.

### 2.3 Example Processor: File Converter Sidecar (`convert.document`)

An optional sidecar container (e.g., LibreOffice/Gotenberg or FFmpeg microservice on the internal Docker network, configured via `CONVERTER_SIDECAR_URL=http://converter:3000`):

```go
package jobs

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/google/uuid"
)

type ConverterPayload struct {
	TargetFormat string `json:"target_format"` // e.g. "pdf", "docx", "png"
}

type SidecarConverterProcessor struct {
	SidecarURL string
	HTTPClient *http.Client
	Deps       ProcessorDeps // DB pool, Storage, Events publisher
}

func (p *SidecarConverterProcessor) Type() string { return "convert.document" }

func (p *SidecarConverterProcessor) Descriptor() ProcessorDescriptor {
	return ProcessorDescriptor{
		Type:               p.Type(),
		Name:               "Document Converter",
		Description:        "Convert office documents to PDF or images via converter sidecar",
		SupportedMimeTypes: []string{"application/vnd.openxmlformats-officedocument.*", "application/msword", "text/*"},
		Enabled:            p.SidecarURL != "",
		ParamsSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"target_format": map[string]any{"type": "string", "enum": []string{"pdf", "png"}},
			},
			"required": []string{"target_format"},
		},
	}
}

func (p *SidecarConverterProcessor) Process(ctx context.Context, req ProcessRequest) (ProcessResult, error) {
	if p.SidecarURL == "" {
		return ProcessResult{}, fmt.Errorf("converter sidecar is not configured")
	}
	if req.InputNodeID == nil {
		return ProcessResult{}, fmt.Errorf("input_node_id is required")
	}

	var payload ConverterPayload
	if err := json.Unmarshal(req.Payload, &payload); err != nil {
		return ProcessResult{}, fmt.Errorf("invalid payload: %w", err)
	}
	if payload.TargetFormat == "" {
		payload.TargetFormat = "pdf"
	}

	_ = req.Report(ctx, 15)

	// 1. Load input node & current storage_key from PostgreSQL
	node, storagePath, err := p.Deps.GetReadableNodePath(ctx, req.UserID, *req.InputNodeID)
	if err != nil {
		return ProcessResult{}, err
	}

	// 2. Stream input file to sidecar multipart endpoint
	f, err := os.Open(storagePath)
	if err != nil {
		return ProcessResult{}, err
	}
	defer f.Close()

	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)
	go func() {
		defer pw.Close()
		defer mw.Close()
		part, err := mw.CreateFormFile("file", node.Name)
		if err != nil {
			_ = pw.CloseWithError(err)
			return
		}
		if _, err := io.Copy(part, f); err != nil {
			_ = pw.CloseWithError(err)
			return
		}
		_ = mw.WriteField("format", payload.TargetFormat)
	}()

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(p.SidecarURL, "/")+"/convert", pr)
	if err != nil {
		return ProcessResult{}, err
	}
	httpReq.Header.Set("Content-Type", mw.FormDataContentType())

	_ = req.Report(ctx, 45)
	resp, err := p.HTTPClient.Do(httpReq)
	if err != nil {
		return ProcessResult{}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return ProcessResult{}, fmt.Errorf("sidecar returned %d: %s", resp.StatusCode, bytes.TrimSpace(msg))
	}

	_ = req.Report(ctx, 80)

	// 3. Stream converted output into a new sibling node in the same space/parent
	outName := strings.TrimSuffix(node.Name, filepath.Ext(node.Name)) + "." + payload.TargetFormat
	outNodeID, err := p.Deps.SaveProcessedOutputNode(ctx, req.UserID, node.SpaceID, node.ParentID, outName, resp.Body)
	if err != nil {
		return ProcessResult{}, err
	}

	return ProcessResult{OutputNodeID: &outNodeID}, nil
}
```
