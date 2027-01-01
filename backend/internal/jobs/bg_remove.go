package jobs

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/nexdrive/backend/internal/bgremover"
	"github.com/nexdrive/backend/internal/events"
	"github.com/nexdrive/backend/internal/permissions"
	"github.com/nexdrive/backend/internal/security"
	"github.com/nexdrive/backend/internal/storage"
)

const (
	// JobTypeImageRemoveBgBatch is the registered job processor type for AI batch background removal.
	JobTypeImageRemoveBgBatch = "image.remove_bg_batch"

	maxSyncBgThumbBytes = 15 * 1024 * 1024
	msgBgUnavailableES  = "El motor de IA del servidor no está disponible en este momento."
)

// RemoveBgBatchPayload defines the background_jobs payload for image.remove_bg_batch.
type RemoveBgBatchPayload struct {
	NodeIDs      []uuid.UUID `json:"node_ids"`
	Profile      string      `json:"profile"`
	AlphaMatting bool        `json:"alpha_matting"`
	FgThreshold  int         `json:"fg_threshold"`
	BgThreshold  int         `json:"bg_threshold"`
	ErodeSize    int         `json:"erode_size"`
	BgMode       string      `json:"bg_mode"`
	BgColor      string      `json:"bg_color"`
	AutoCrop     bool        `json:"auto_crop"`
	PaddingPct   int         `json:"padding_pct"`
	OutputFormat string      `json:"output_format"`
	Quality      int         `json:"quality"`
	SaveMode     string      `json:"save_mode"`
}

// ImageRemoveBgBatchProcessor executes AI background removal on a batch of images.
type ImageRemoveBgBatchProcessor struct {
	Deps      ProcessorDeps
	BGRemover *bgremover.Client
	Thumbs    *ThumbnailGenerator
	Audit     *security.AuditLogger
}

func (p *ImageRemoveBgBatchProcessor) Type() string { return JobTypeImageRemoveBgBatch }

func (p *ImageRemoveBgBatchProcessor) Descriptor() ProcessorDescriptor {
	return ProcessorDescriptor{
		Type:        p.Type(),
		Name:        "AI Background Removal (Batch)",
		Description: "Remove image backgrounds in batch using the internal AI microservice",
		SupportedMimeTypes: []string{
			"image/jpeg", "image/png", "image/webp", "image/gif", "image/bmp", "image/tiff",
		},
		Enabled: p.BGRemover != nil && p.BGRemover.Enabled(),
	}
}

type bgBatchItemOutcome struct {
	NodeID       string `json:"node_id"`
	OutputNodeID string `json:"output_node_id,omitempty"`
	InputName    string `json:"input_name,omitempty"`
	OutputName   string `json:"output_name,omitempty"`
	SizeBytes    int64  `json:"size_bytes,omitempty"`
}

type bgBatchItemFailure struct {
	NodeID  string `json:"node_id"`
	Name    string `json:"name,omitempty"`
	Message string `json:"message"`
}

func (p *ImageRemoveBgBatchProcessor) Process(ctx context.Context, req ProcessRequest) (ProcessResult, error) {
	if p.BGRemover == nil || !p.BGRemover.Enabled() {
		return ProcessResult{}, fmt.Errorf("%w: %s", ErrSkipRetry, msgBgUnavailableES)
	}

	var payload RemoveBgBatchPayload
	if err := json.Unmarshal(req.Payload, &payload); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: invalid payload: %v", ErrSkipRetry, err)
	}
	if len(payload.NodeIDs) == 0 {
		return ProcessResult{}, fmt.Errorf("%w: se requiere al menos una imagen", ErrSkipRetry)
	}

	profile := bgremover.NormalizeProfile(payload.Profile, "balanced")
	bgMode := strings.ToLower(strings.TrimSpace(payload.BgMode))
	if bgMode != "solid" {
		bgMode = "transparent"
	}
	outFmt := normalizeBgOutputFormat(payload.OutputFormat)
	outMime := mimeForBgOutputFormat(outFmt)
	saveMode := strings.ToLower(strings.TrimSpace(payload.SaveMode))
	if saveMode != "new_version" {
		saveMode = "copy"
	}
	quality := payload.Quality
	if quality < 1 || quality > 100 {
		quality = 90
	}
	padding := payload.PaddingPct
	if padding < 0 {
		padding = 0
	}
	if padding > 25 {
		padding = 25
	}

	total := len(payload.NodeIDs)
	succeeded := make([]bgBatchItemOutcome, 0, total)
	failed := make([]bgBatchItemFailure, 0)
	outputNodeIDs := make([]string, 0, total)
	fileNames := make([]string, 0, total)
	var firstOutputID *uuid.UUID
	var firstOutputName string
	var totalBytes int64
	unavailableCount := 0

	if req.Report != nil {
		_ = req.Report(ctx, 2)
	}

	for idx, nodeID := range payload.NodeIDs {
		if ctx.Err() != nil {
			return ProcessResult{}, ctx.Err()
		}

		outcome, name, err := p.processSingle(ctx, req.UserID, nodeID, payload, profile, bgMode, outFmt, outMime, saveMode, quality, padding)
		if err != nil {
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				return ProcessResult{}, err
			}
			if errors.Is(err, bgremover.ErrUnavailable) {
				unavailableCount++
			}
			failed = append(failed, bgBatchItemFailure{
				NodeID:  nodeID.String(),
				Name:    name,
				Message: friendlyBgBatchErrorES(err),
			})
		} else {
			succeeded = append(succeeded, outcome)
			outputNodeIDs = append(outputNodeIDs, outcome.OutputNodeID)
			totalBytes += outcome.SizeBytes
			if outcome.OutputName != "" {
				fileNames = append(fileNames, outcome.OutputName)
			} else if name != "" {
				fileNames = append(fileNames, name)
			}
			if firstOutputID == nil {
				if parsed, pErr := uuid.Parse(outcome.OutputNodeID); pErr == nil {
					firstOutputID = &parsed
					firstOutputName = outcome.OutputName
				}
			}
		}

		if req.Report != nil {
			pct := ((idx + 1) * 95) / total
			if pct < 5 {
				pct = 5
			}
			if pct > 98 {
				pct = 98
			}
			_ = req.Report(ctx, pct)
		}
	}

	if len(succeeded) > 0 && p.Audit != nil {
		targetResource := "bg_remove:copy"
		if saveMode == "new_version" {
			targetResource = "bg_remove:new_version"
		}
		actorID := req.UserID
		_ = p.Audit.Log(ctx, security.AuditEvent{
			Severity:       security.SeverityInfo,
			EventType:      security.EventImageBgRemoved,
			ActorUserID:    &actorID,
			TargetResource: targetResource,
			Metadata: map[string]any{
				"save_mode":       saveMode,
				"profile":         profile,
				"output_format":   outFmt,
				"bg_mode":         bgMode,
				"auto_crop":       payload.AutoCrop,
				"file_names":      fileNames,
				"succeeded_count": len(succeeded),
				"failed_count":    len(failed),
			},
		})
	}

	resultJSON := map[string]any{
		"total":           total,
		"succeeded_count": len(succeeded),
		"failed_count":    len(failed),
		"succeeded":       succeeded,
		"failed":          failed,
		"output_node_ids": outputNodeIDs,
		"save_mode":       saveMode,
		"output_format":   outFmt,
		"profile":         profile,
		"size_bytes":      totalBytes,
	}
	if firstOutputID != nil {
		resultJSON["output_node_id"] = firstOutputID.String()
	}
	if firstOutputName != "" {
		resultJSON["output_name"] = firstOutputName
	}

	if len(succeeded) == 0 {
		if unavailableCount == total {
			return ProcessResult{ResultJSON: resultJSON}, fmt.Errorf("%w: %s", ErrSkipRetry, msgBgUnavailableES)
		}
		firstMsg := "No se pudo procesar ninguna imagen."
		if len(failed) > 0 && failed[0].Message != "" {
			firstMsg = failed[0].Message
		}
		return ProcessResult{ResultJSON: resultJSON}, fmt.Errorf("%w: %s", ErrSkipRetry, firstMsg)
	}

	return ProcessResult{
		OutputNodeID: firstOutputID,
		ResultJSON:   resultJSON,
	}, nil
}

func (p *ImageRemoveBgBatchProcessor) processSingle(
	ctx context.Context,
	userID, nodeID uuid.UUID,
	payload RemoveBgBatchPayload,
	profile, bgMode, outFmt, outMime, saveMode string,
	quality, padding int,
) (bgBatchItemOutcome, string, error) {
	node, diskPath, err := p.Deps.GetReadableNodePath(ctx, userID, nodeID)
	if err != nil {
		return bgBatchItemOutcome{}, node.Name, err
	}
	if node.ScanStatus == "infected" {
		return bgBatchItemOutcome{}, node.Name, fmt.Errorf("archivo en cuarentena por malware")
	}

	if saveMode == "new_version" {
		capab, _, pErr := p.Deps.Perm.CheckNode(ctx, userID, nodeID)
		if pErr != nil {
			return bgBatchItemOutcome{}, node.Name, pErr
		}
		if !capab.CanWrite {
			return bgBatchItemOutcome{}, node.Name, permissions.ErrForbidden
		}
	} else {
		if wErr := p.Deps.checkTargetWriteAccess(ctx, userID, node.SpaceID, node.ParentID); wErr != nil {
			return bgBatchItemOutcome{}, node.Name, wErr
		}
	}

	res, err := p.BGRemover.Remove(ctx, bgremover.RemoveRequest{
		FilePath:     diskPath,
		Filename:     node.Name,
		Profile:      profile,
		AlphaMatting: payload.AlphaMatting,
		FgThreshold:  payload.FgThreshold,
		BgThreshold:  payload.BgThreshold,
		ErodeSize:    payload.ErodeSize,
		BgMode:       bgMode,
		BgColor:      payload.BgColor,
		AutoCrop:     payload.AutoCrop,
		PaddingPct:   padding,
		OutputFormat: outFmt,
		Quality:      quality,
	})
	if err != nil {
		return bgBatchItemOutcome{}, node.Name, err
	}

	var saved SavedOutput
	if saveMode == "new_version" {
		saved, err = p.saveBgNewVersion(ctx, userID, nodeID, outMime, res.Data)
	} else {
		outName := buildBgCopyFilename(node.Name, outFmt)
		saved, err = p.Deps.SaveProcessedOutputNodeDetailed(ctx, userID, node.SpaceID, node.ParentID, outName, bytes.NewReader(res.Data))
	}
	if err != nil {
		return bgBatchItemOutcome{}, node.Name, err
	}

	return bgBatchItemOutcome{
		NodeID:       nodeID.String(),
		OutputNodeID: saved.NodeID.String(),
		InputName:    node.Name,
		OutputName:   saved.Name,
		SizeBytes:    saved.SizeBytes,
	}, node.Name, nil
}

// saveBgNewVersion archives the previous active version into .versions/, writes content as version N+1,
// updates nodes.mime_type (in case output format changed, e.g. JPG -> PNG), reconciles user and space quotas,
// preserves public_links/tags/comments/stars, regenerates a transparent WebP thumbnail synchronously,
// and emits node.updated.
func (p *ImageRemoveBgBatchProcessor) saveBgNewVersion(ctx context.Context, userID, nodeID uuid.UUID, newMimeType string, data []byte) (SavedOutput, error) {
	tx, err := p.Deps.Pool.Begin(ctx)
	if err != nil {
		return SavedOutput{}, err
	}
	defer tx.Rollback(ctx)

	var spaceID uuid.UUID
	var parentID *uuid.UUID
	var name string
	var prevVerID *uuid.UUID
	if err := tx.QueryRow(ctx, `
		SELECT space_id, parent_id, name, current_version_id
		FROM nodes
		WHERE id = $1 AND trashed_at IS NULL AND is_folder = FALSE
		FOR UPDATE
	`, nodeID).Scan(&spaceID, &parentID, &name, &prevVerID); err != nil {
		return SavedOutput{}, fmt.Errorf("lock node for new version: %w", err)
	}

	// Strict lock order: users -> spaces.
	var userQuota *int64
	var userUsed int64
	if err := tx.QueryRow(ctx, `SELECT storage_quota_bytes, storage_used_bytes FROM users WHERE id = $1 FOR UPDATE`, userID).Scan(&userQuota, &userUsed); err != nil {
		return SavedOutput{}, err
	}
	var spaceQuota *int64
	var spaceUsed int64
	if err := tx.QueryRow(ctx, `SELECT storage_quota_bytes, storage_used_bytes FROM spaces WHERE id = $1 FOR UPDATE`, spaceID).Scan(&spaceQuota, &spaceUsed); err != nil {
		return SavedOutput{}, err
	}

	var maxVer int
	if err := tx.QueryRow(ctx, `SELECT COALESCE(MAX(version_number), 0) FROM node_versions WHERE node_id = $1`, nodeID).Scan(&maxVer); err != nil {
		return SavedOutput{}, err
	}
	nextVer := maxVer + 1
	newVerID := uuid.New()

	activeKey, err := storage.ResolveNodeActiveKey(ctx, tx, spaceID, parentID, name)
	if err != nil {
		return SavedOutput{}, err
	}

	var archivedFrom, archivedTo string
	if prevVerID != nil {
		var prevVerNum int
		var prevKey string
		if err := tx.QueryRow(ctx, `SELECT version_number, storage_key FROM node_versions WHERE id = $1`, *prevVerID).Scan(&prevVerNum, &prevKey); err == nil && prevKey != "" {
			archKey := storage.ArchivedVersionStorageKey(spaceID, nodeID, *prevVerID, prevVerNum, name)
			if mvErr := p.Deps.Storage.MoveBlob(prevKey, archKey); mvErr == nil {
				archivedFrom = prevKey
				archivedTo = archKey
				if _, uErr := tx.Exec(ctx, `UPDATE node_versions SET storage_key = $2 WHERE id = $1`, *prevVerID, archKey); uErr != nil {
					_ = p.Deps.Storage.MoveBlob(archKey, prevKey)
					return SavedOutput{}, uErr
				}
			}
		}
	}

	revertArchived := func() {
		if archivedFrom != "" && archivedTo != "" {
			_ = p.Deps.Storage.MoveBlob(archivedTo, archivedFrom)
		}
	}

	sizeBytes, shaHex, err := p.Deps.Storage.SaveStreamToKey(activeKey, io.NopCloser(bytes.NewReader(data)))
	if err != nil {
		revertArchived()
		return SavedOutput{}, fmt.Errorf("save new version stream: %w", err)
	}

	if userQuota != nil && *userQuota > 0 && userUsed+sizeBytes > *userQuota {
		_ = p.Deps.Storage.DeleteBlob(activeKey)
		revertArchived()
		return SavedOutput{}, fmt.Errorf("cuota de almacenamiento del usuario superada")
	}
	if spaceQuota != nil && *spaceQuota > 0 && spaceUsed+sizeBytes > *spaceQuota {
		_ = p.Deps.Storage.DeleteBlob(activeKey)
		revertArchived()
		return SavedOutput{}, fmt.Errorf("cuota de almacenamiento del espacio superada")
	}

	thumbStatus := "none"
	if IsPreviewableMime(newMimeType) {
		thumbStatus = "pending"
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO node_versions (id, node_id, version_number, size_bytes, sha256, storage_key, created_by)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
	`, newVerID, nodeID, nextVer, sizeBytes, shaHex, activeKey, userID); err != nil {
		_ = p.Deps.Storage.DeleteBlob(activeKey)
		revertArchived()
		return SavedOutput{}, err
	}

	if _, err := tx.Exec(ctx, `
		UPDATE nodes
		SET current_version_id = $2, size_bytes = $3, sha256 = $4, mime_type = $5, thumbnail_status = $6, updated_at = NOW()
		WHERE id = $1
	`, nodeID, newVerID, sizeBytes, shaHex, newMimeType, thumbStatus); err != nil {
		_ = p.Deps.Storage.DeleteBlob(activeKey)
		revertArchived()
		return SavedOutput{}, err
	}

	if sizeBytes > 0 {
		if _, err := tx.Exec(ctx, `UPDATE users SET storage_used_bytes = storage_used_bytes + $2, updated_at = NOW() WHERE id = $1`, userID, sizeBytes); err != nil {
			_ = p.Deps.Storage.DeleteBlob(activeKey)
			revertArchived()
			return SavedOutput{}, err
		}
		if _, err := tx.Exec(ctx, `UPDATE spaces SET storage_used_bytes = storage_used_bytes + $2, updated_at = NOW() WHERE id = $1`, spaceID, sizeBytes); err != nil {
			_ = p.Deps.Storage.DeleteBlob(activeKey)
			revertArchived()
			return SavedOutput{}, err
		}
	}

	if err := tx.Commit(ctx); err != nil {
		_ = p.Deps.Storage.DeleteBlob(activeKey)
		revertArchived()
		return SavedOutput{}, err
	}

	finalThumbStatus := thumbStatus
	if thumbStatus == "pending" {
		syncOK := false
		if p.Thumbs != nil && sizeBytes <= maxSyncBgThumbBytes {
			tCtx, tCancel := context.WithTimeout(ctx, 5*time.Second)
			if tErr := p.Thumbs.ProcessNode(tCtx, nodeID, newVerID); tErr == nil {
				finalThumbStatus = "ready"
				syncOK = true
			}
			tCancel()
		}
		if !syncOK && p.Deps.Jobs != nil {
			_ = p.Deps.Jobs.EnqueueThumbnail(ctx, nodeID, newVerID)
		}
	}

	if p.Deps.Events != nil {
		var pStr *string
		if parentID != nil {
			s := parentID.String()
			pStr = &s
		}
		isFolder := false
		p.Deps.Events.PublishToSpace(ctx, spaceID, events.Envelope{
			Event:     "node.updated",
			SpaceID:   spaceID.String(),
			NodeID:    nodeID.String(),
			ParentID:  pStr,
			VersionID: newVerID.String(),
			IsFolder:  &isFolder,
			Name:      name,
			ThumbStat: finalThumbStatus,
		})
	}

	return SavedOutput{
		NodeID:    nodeID,
		VersionID: newVerID,
		SpaceID:   spaceID,
		ParentID:  parentID,
		Name:      name,
		MimeType:  newMimeType,
		SizeBytes: sizeBytes,
	}, nil
}

func buildBgCopyFilename(originalName, outputFormat string) string {
	ext := filepath.Ext(originalName)
	stem := strings.TrimSuffix(originalName, ext)
	stem = strings.TrimSpace(stem)
	if stem == "" {
		stem = "imagen"
	}
	return fmt.Sprintf("%s_sin_fondo.%s", stem, normalizeBgOutputFormat(outputFormat))
}

func normalizeBgOutputFormat(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "webp":
		return "webp"
	default:
		return "png"
	}
}

func mimeForBgOutputFormat(fmtName string) string {
	if normalizeBgOutputFormat(fmtName) == "webp" {
		return "image/webp"
	}
	return "image/png"
}

func friendlyBgBatchErrorES(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, bgremover.ErrUnavailable) {
		return msgBgUnavailableES
	}
	if errors.Is(err, permissions.ErrForbidden) {
		return "Sin permisos suficientes para procesar este archivo."
	}
	if errors.Is(err, permissions.ErrNotFound) {
		return "Archivo no encontrado o eliminado."
	}
	lower := strings.ToLower(err.Error())
	if strings.Contains(lower, "dial tcp") || strings.Contains(lower, "connection refused") || strings.Contains(lower, "no such host") {
		return msgBgUnavailableES
	}
	return err.Error()
}
