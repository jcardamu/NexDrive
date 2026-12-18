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
)

type ConverterPayload struct {
	TargetFormat string `json:"target_format"`
}

// SidecarConverterProcessor implements Phase 2 document conversion via an optional converter sidecar.
type SidecarConverterProcessor struct {
	SidecarURL string
	HTTPClient *http.Client
	Deps       ProcessorDeps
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
	if len(req.Payload) > 0 {
		if err := json.Unmarshal(req.Payload, &payload); err != nil {
			return ProcessResult{}, fmt.Errorf("invalid payload: %w", err)
		}
	}
	if payload.TargetFormat == "" {
		payload.TargetFormat = "pdf"
	}

	_ = req.Report(ctx, 15)

	node, storagePath, err := p.Deps.GetReadableNodePath(ctx, req.UserID, *req.InputNodeID)
	if err != nil {
		return ProcessResult{}, err
	}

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
	client := p.HTTPClient
	if client == nil {
		client = http.DefaultClient
	}
	resp, err := client.Do(httpReq)
	if err != nil {
		return ProcessResult{}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return ProcessResult{}, fmt.Errorf("sidecar returned %d: %s", resp.StatusCode, bytes.TrimSpace(msg))
	}

	_ = req.Report(ctx, 80)

	outName := strings.TrimSuffix(node.Name, filepath.Ext(node.Name)) + "." + payload.TargetFormat
	outNodeID, err := p.Deps.SaveProcessedOutputNode(ctx, req.UserID, node.SpaceID, node.ParentID, outName, resp.Body)
	if err != nil {
		return ProcessResult{}, err
	}

	return ProcessResult{OutputNodeID: &outNodeID}, nil
}
