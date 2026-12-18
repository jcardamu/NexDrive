package handlers

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"html"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/events"
	"github.com/nexdrive/backend/internal/jobs"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/permissions"
)

var (
	phase2PageRangeRe = regexp.MustCompile(`^[0-9,\-\s]+$`)
	phase2OcrLangsRe  = regexp.MustCompile(`^[a-zA-Z0-9_+]{2,64}$`)
	svgEventAttrRe    = regexp.MustCompile(`(?i)(?:^|[\s/"'>])on[a-z]{2,32}\s*=`)
)

// -----------------------------------------------------------------------------
// Signatures
// -----------------------------------------------------------------------------

func (h *Handler) ListSignatures(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	rows, err := h.Pool.Query(r.Context(), `
		SELECT id, user_id, name, data_url, created_at
		FROM user_signatures
		WHERE user_id = $1
		ORDER BY created_at DESC
	`, u.ID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to list signatures")
		return
	}
	defer rows.Close()

	items := make([]models.UserSignature, 0)
	for rows.Next() {
		var s models.UserSignature
		if err := rows.Scan(&s.ID, &s.UserID, &s.Name, &s.DataURL, &s.CreatedAt); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan signature")
			return
		}
		items = append(items, s)
	}
	models.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) CreateSignature(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.CreateSignatureRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	name := strings.TrimSpace(req.Name)
	dataURL := strings.TrimSpace(req.DataURL)
	if name == "" || len(name) > 120 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "name must be between 1 and 120 characters")
		return
	}
	if dataURL == "" || len(dataURL) > 524288 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "data_url must be between 1 and 524288 bytes")
		return
	}
	if !strings.HasPrefix(dataURL, "data:image/png;base64,") &&
		!strings.HasPrefix(dataURL, "data:image/svg+xml;base64,") &&
		!strings.HasPrefix(dataURL, "data:image/svg+xml,") &&
		!strings.HasPrefix(dataURL, "data:image/webp;base64,") {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "data_url must be a valid PNG, SVG, or WebP data URL")
		return
	}
	if err := validateSignatureSVG(dataURL); err != nil {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", err.Error())
		return
	}

	var sig models.UserSignature
	err := h.Pool.QueryRow(r.Context(), `
		INSERT INTO user_signatures (user_id, name, data_url)
		VALUES ($1, $2, $3)
		RETURNING id, user_id, name, data_url, created_at
	`, u.ID, name, dataURL).Scan(&sig.ID, &sig.UserID, &sig.Name, &sig.DataURL, &sig.CreatedAt)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to save signature")
		return
	}
	models.WriteJSON(w, http.StatusCreated, sig)
}

func (h *Handler) DeleteSignature(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	sigID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}

	var ownerID uuid.UUID
	err := h.Pool.QueryRow(r.Context(), `SELECT user_id FROM user_signatures WHERE id = $1`, sigID).Scan(&ownerID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Signature not found")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load signature")
		return
	}
	if ownerID != u.ID {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Cannot delete another user's signature")
		return
	}

	if _, err := h.Pool.Exec(r.Context(), `DELETE FROM user_signatures WHERE id = $1`, sigID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to delete signature")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// -----------------------------------------------------------------------------
// Universal Converter
// -----------------------------------------------------------------------------

func (h *Handler) GetConvertFormats(w http.ResponseWriter, r *http.Request) {
	resp := jobs.BuildConvertFormatsResponse(h.Cfg.EnableOCR, h.Cfg.GotenbergURL != "")
	models.WriteJSON(w, http.StatusOK, resp)
}

func (h *Handler) ConvertFiles(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.ConvertRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	nodeIDs := make([]uuid.UUID, 0, len(req.NodeIDs)+1)
	if req.NodeID != nil && *req.NodeID != uuid.Nil {
		nodeIDs = append(nodeIDs, *req.NodeID)
	}
	for _, id := range req.NodeIDs {
		if id != uuid.Nil {
			nodeIDs = append(nodeIDs, id)
		}
	}
	if len(nodeIDs) == 0 || len(nodeIDs) > 200 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "Provide between 1 and 200 node IDs")
		return
	}

	targetFmt := jobs.NormalizeFormat(req.TargetFormat)
	if targetFmt == "" || len(targetFmt) > 16 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "Invalid target_format")
		return
	}

	batchMode := strings.ToLower(strings.TrimSpace(req.BatchOutputMode))
	if batchMode == "" {
		batchMode = "same_folder"
	}
	switch batchMode {
	case "same_folder", "new_folder", "zip":
	default:
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "batch_output_mode must be same_folder, new_folder, or zip")
		return
	}

	nodes := make([]permissions.NodeRecord, 0, len(nodeIDs))
	gotenbergEnabled := h.Cfg.GotenbergURL != ""
	for _, nid := range nodeIDs {
		node, ok := h.requireReadableFile(w, r, u.ID, nid)
		if !ok {
			return
		}
		srcFmt := jobs.SourceFormatFromFilename(node.Name)
		if req.MergeImagesToPDF {
			if targetFmt != "pdf" || !jobs.IsImageFormat(srcFmt) {
				models.WriteError(w, http.StatusBadRequest, "UNSUPPORTED_CONVERSION", "merge_images_to_pdf requires image inputs and target_format=pdf")
				return
			}
		} else {
			if _, ok := jobs.LookupConvertRoute(srcFmt, targetFmt, gotenbergEnabled); !ok {
				models.WriteError(w, http.StatusBadRequest, "UNSUPPORTED_CONVERSION", "Unsupported conversion from "+srcFmt+" to "+targetFmt)
				return
			}
		}
		nodes = append(nodes, node)
	}

	// Verify destination write permission.
	if req.TargetSpaceID != nil {
		if !h.requireTargetWrite(w, r, u.ID, *req.TargetSpaceID, req.TargetParentID) {
			return
		}
	} else {
		if req.MergeImagesToPDF || batchMode == "new_folder" || batchMode == "zip" || len(nodes) == 1 {
			if !h.requireTargetWrite(w, r, u.ID, nodes[0].SpaceID, nodes[0].ParentID) {
				return
			}
		} else {
			for _, n := range nodes {
				if !h.requireTargetWrite(w, r, u.ID, n.SpaceID, n.ParentID) {
					return
				}
			}
		}
	}

	if req.OutputName != nil && strings.TrimSpace(*req.OutputName) != "" {
		if _, err := validateNodeName(*req.OutputName); err != nil {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", err.Error())
			return
		}
	}

	createdJobs := make([]models.BackgroundJob, 0, len(nodes))
	if req.MergeImagesToPDF && targetFmt == "pdf" {
		payload := jobs.ImagesToPdfPayload{
			NodeIDs:        nodeIDs,
			TargetSpaceID:  req.TargetSpaceID,
			TargetParentID: req.TargetParentID,
			OutputName:     req.OutputName,
			Options:        req.Options,
		}
		firstID := nodeIDs[0]
		j, ok := h.enqueuePhase2Job(w, r, u.ID, "images.to_pdf", &firstID, payload)
		if !ok {
			return
		}
		createdJobs = append(createdJobs, j)
	} else if len(nodes) == 1 && batchMode == "same_folder" {
		nid := nodes[0].ID
		payload := jobs.FileConvertPayload{
			NodeID:         nid,
			TargetFormat:   targetFmt,
			TargetSpaceID:  req.TargetSpaceID,
			TargetParentID: req.TargetParentID,
			OutputName:     req.OutputName,
			Options:        req.Options,
		}
		j, ok := h.enqueuePhase2Job(w, r, u.ID, "file.convert", &nid, payload)
		if !ok {
			return
		}
		createdJobs = append(createdJobs, j)
	} else if batchMode == "new_folder" || batchMode == "zip" {
		firstID := nodes[0].ID
		payload := jobs.FileConvertBatchPayload{
			NodeIDs:         nodeIDs,
			TargetFormat:    targetFmt,
			BatchOutputMode: batchMode,
			TargetSpaceID:   req.TargetSpaceID,
			TargetParentID:  req.TargetParentID,
			OutputName:      req.OutputName,
			Options:         req.Options,
		}
		j, ok := h.enqueuePhase2Job(w, r, u.ID, "file.convert_batch", &firstID, payload)
		if !ok {
			return
		}
		createdJobs = append(createdJobs, j)
	} else {
		// Batch in same_folder mode: enqueue one job per input file for independent progress tracking.
		for _, n := range nodes {
			nid := n.ID
			payload := jobs.FileConvertPayload{
				NodeID:         nid,
				TargetFormat:   targetFmt,
				TargetSpaceID:  req.TargetSpaceID,
				TargetParentID: req.TargetParentID,
				Options:        req.Options,
			}
			j, ok := h.enqueuePhase2Job(w, r, u.ID, "file.convert", &nid, payload)
			if !ok {
				return
			}
			createdJobs = append(createdJobs, j)
		}
	}

	resp := models.ConvertResponse{Jobs: createdJobs}
	if len(createdJobs) == 1 {
		single := createdJobs[0]
		resp.Job = &single
	}
	models.WriteJSON(w, http.StatusCreated, resp)
}

// -----------------------------------------------------------------------------
// PDF Tools
// -----------------------------------------------------------------------------

func (h *Handler) PdfCompress(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.PdfCompressRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	if req.Level == "" {
		req.Level = "medium"
	}
	switch req.Level {
	case "low", "medium", "high":
	default:
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "level must be low, medium, or high")
		return
	}
	node, saveMode, ok := h.validatePdfSingleTarget(w, r, u.ID, req.NodeID, req.SaveMode, req.TargetSpaceID, req.TargetParentID, req.OutputName)
	if !ok {
		return
	}
	req.SaveMode = saveMode
	j, ok := h.enqueuePhase2Job(w, r, u.ID, "pdf.compress", &node.ID, req)
	if !ok {
		return
	}
	models.WriteJSON(w, http.StatusCreated, j)
}

func (h *Handler) PdfProtect(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.PdfProtectRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	if req.UserPassword == "" || len(req.UserPassword) > 256 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "user_password must be between 1 and 256 characters")
		return
	}
	node, saveMode, ok := h.validatePdfSingleTarget(w, r, u.ID, req.NodeID, req.SaveMode, req.TargetSpaceID, req.TargetParentID, req.OutputName)
	if !ok {
		return
	}
	req.SaveMode = saveMode
	j, ok := h.enqueuePhase2Job(w, r, u.ID, "pdf.protect", &node.ID, req)
	if !ok {
		return
	}
	models.WriteJSON(w, http.StatusCreated, j)
}

func (h *Handler) PdfUnlock(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.PdfUnlockRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	if req.Password == "" || len(req.Password) > 256 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "password must be between 1 and 256 characters")
		return
	}
	node, saveMode, ok := h.validatePdfSingleTarget(w, r, u.ID, req.NodeID, req.SaveMode, req.TargetSpaceID, req.TargetParentID, req.OutputName)
	if !ok {
		return
	}
	req.SaveMode = saveMode
	j, ok := h.enqueuePhase2Job(w, r, u.ID, "pdf.unlock", &node.ID, req)
	if !ok {
		return
	}
	models.WriteJSON(w, http.StatusCreated, j)
}

func (h *Handler) PdfWatermark(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.PdfWatermarkRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	if strings.TrimSpace(req.Text) == "" || len(req.Text) > 200 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "text must be between 1 and 200 characters")
		return
	}
	if req.PageRange != nil && strings.TrimSpace(*req.PageRange) != "" {
		if !phase2PageRangeRe.MatchString(strings.TrimSpace(*req.PageRange)) {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "invalid page_range")
			return
		}
	}
	node, saveMode, ok := h.validatePdfSingleTarget(w, r, u.ID, req.NodeID, req.SaveMode, req.TargetSpaceID, req.TargetParentID, req.OutputName)
	if !ok {
		return
	}
	req.SaveMode = saveMode
	j, ok := h.enqueuePhase2Job(w, r, u.ID, "pdf.watermark", &node.ID, req)
	if !ok {
		return
	}
	models.WriteJSON(w, http.StatusCreated, j)
}

func (h *Handler) PdfPageNumbers(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.PdfPageNumbersRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	if req.Position == "" {
		req.Position = "bottom_center"
	}
	switch req.Position {
	case "top_left", "top_center", "top_right", "bottom_left", "bottom_center", "bottom_right":
	default:
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "invalid position")
		return
	}
	node, saveMode, ok := h.validatePdfSingleTarget(w, r, u.ID, req.NodeID, req.SaveMode, req.TargetSpaceID, req.TargetParentID, req.OutputName)
	if !ok {
		return
	}
	req.SaveMode = saveMode
	j, ok := h.enqueuePhase2Job(w, r, u.ID, "pdf.page_numbers", &node.ID, req)
	if !ok {
		return
	}
	models.WriteJSON(w, http.StatusCreated, j)
}

func (h *Handler) PdfExtract(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.PdfExtractRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	pr := strings.TrimSpace(req.PageRange)
	if pr == "" || len(pr) > 120 || !phase2PageRangeRe.MatchString(pr) {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "invalid page_range")
		return
	}
	node, _, ok := h.validatePdfSingleTarget(w, r, u.ID, req.NodeID, "copy", req.TargetSpaceID, req.TargetParentID, req.OutputName)
	if !ok {
		return
	}
	j, ok := h.enqueuePhase2Job(w, r, u.ID, "pdf.extract", &node.ID, req)
	if !ok {
		return
	}
	models.WriteJSON(w, http.StatusCreated, j)
}

func (h *Handler) PdfMerge(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.PdfMergeRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	if len(req.NodeIDs) < 2 || len(req.NodeIDs) > 100 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "node_ids must contain between 2 and 100 PDF nodes")
		return
	}
	cleanOut, err := validateNodeName(req.OutputName)
	if err != nil {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", err.Error())
		return
	}
	req.OutputName = cleanOut

	var firstNode permissions.NodeRecord
	for i, nid := range req.NodeIDs {
		node, ok := h.requireReadablePDF(w, r, u.ID, nid)
		if !ok {
			return
		}
		if i == 0 {
			firstNode = node
		}
	}

	targetSpace := firstNode.SpaceID
	targetParent := firstNode.ParentID
	if req.TargetSpaceID != nil {
		targetSpace = *req.TargetSpaceID
		targetParent = req.TargetParentID
	}
	if !h.requireTargetWrite(w, r, u.ID, targetSpace, targetParent) {
		return
	}

	j, ok := h.enqueuePhase2Job(w, r, u.ID, "pdf.merge", &firstNode.ID, req)
	if !ok {
		return
	}
	models.WriteJSON(w, http.StatusCreated, j)
}

func (h *Handler) PdfOcr(w http.ResponseWriter, r *http.Request) {
	if !h.Cfg.EnableOCR {
		models.WriteError(w, http.StatusBadRequest, "OCR_DISABLED", "PDF OCR is disabled (ENABLE_OCR=false)")
		return
	}
	u, _ := auth.UserFromContext(r.Context())
	var req models.PdfOcrRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	if req.Languages != nil && strings.TrimSpace(*req.Languages) != "" {
		if !phase2OcrLangsRe.MatchString(strings.TrimSpace(*req.Languages)) {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "invalid languages format")
			return
		}
	}
	node, saveMode, ok := h.validatePdfSingleTarget(w, r, u.ID, req.NodeID, req.SaveMode, req.TargetSpaceID, req.TargetParentID, req.OutputName)
	if !ok {
		return
	}
	req.SaveMode = saveMode
	j, ok := h.enqueuePhase2Job(w, r, u.ID, "pdf.ocr", &node.ID, req)
	if !ok {
		return
	}
	models.WriteJSON(w, http.StatusCreated, j)
}

// -----------------------------------------------------------------------------
// Archives
// -----------------------------------------------------------------------------

func (h *Handler) ArchiveCompress(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.ArchiveCompressRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	if len(req.NodeIDs) == 0 || len(req.NodeIDs) > 500 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "node_ids must contain between 1 and 500 items")
		return
	}
	if req.Format == "" {
		req.Format = "zip"
	}
	if req.Format != "zip" && req.Format != "tar.gz" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "format must be zip or tar.gz")
		return
	}
	cleanOut, err := validateNodeName(req.OutputName)
	if err != nil {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", err.Error())
		return
	}
	req.OutputName = cleanOut

	var firstNode permissions.NodeRecord
	for i, nid := range req.NodeIDs {
		capab, node, err := h.Perm.CheckNode(r.Context(), u.ID, nid)
		if err != nil {
			writePermError(w, err)
			return
		}
		if !capab.CanRead || node.TrashedAt != nil {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Cannot read input node")
			return
		}
		if node.ScanStatus == "infected" {
			models.WriteError(w, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection")
			return
		}
		if i == 0 {
			firstNode = node
		}
	}

	targetSpace := firstNode.SpaceID
	targetParent := firstNode.ParentID
	if req.TargetSpaceID != nil {
		targetSpace = *req.TargetSpaceID
		targetParent = req.TargetParentID
	}
	if !h.requireTargetWrite(w, r, u.ID, targetSpace, targetParent) {
		return
	}

	j, ok := h.enqueuePhase2Job(w, r, u.ID, "archive.compress", &firstNode.ID, req)
	if !ok {
		return
	}
	models.WriteJSON(w, http.StatusCreated, j)
}

func (h *Handler) ArchiveExtract(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.ArchiveExtractRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	if req.Mode == "" {
		req.Mode = "new_folder"
	}
	switch req.Mode {
	case "here", "new_folder", "target_folder":
	default:
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "mode must be here, new_folder, or target_folder")
		return
	}
	if req.FolderName != nil && strings.TrimSpace(*req.FolderName) != "" {
		if _, err := validateNodeName(*req.FolderName); err != nil {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", err.Error())
			return
		}
	}

	node, ok := h.requireReadableFile(w, r, u.ID, req.NodeID)
	if !ok {
		return
	}
	lower := strings.ToLower(node.Name)
	if !strings.HasSuffix(lower, ".zip") && !strings.HasSuffix(lower, ".tar.gz") &&
		!strings.HasSuffix(lower, ".tgz") && !strings.HasSuffix(lower, ".tar") && !strings.HasSuffix(lower, ".7z") {
		models.WriteError(w, http.StatusBadRequest, "UNSUPPORTED_ARCHIVE", "Only .zip, .tar.gz, .tgz, .tar, and .7z archives are supported")
		return
	}

	targetSpace := node.SpaceID
	targetParent := node.ParentID
	if req.Mode == "target_folder" {
		if req.TargetSpaceID == nil {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "target_space_id is required for target_folder mode")
			return
		}
		targetSpace = *req.TargetSpaceID
		targetParent = req.TargetParentID
	}
	if !h.requireTargetWrite(w, r, u.ID, targetSpace, targetParent) {
		return
	}

	j, ok := h.enqueuePhase2Job(w, r, u.ID, "archive.extract", &node.ID, req)
	if !ok {
		return
	}
	models.WriteJSON(w, http.StatusCreated, j)
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

func (h *Handler) requireReadableFile(w http.ResponseWriter, r *http.Request, userID, nodeID uuid.UUID) (permissions.NodeRecord, bool) {
	capab, node, err := h.Perm.CheckNode(r.Context(), userID, nodeID)
	if err != nil {
		writePermError(w, err)
		return node, false
	}
	if !capab.CanRead || node.TrashedAt != nil {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Cannot read input node")
		return node, false
	}
	if node.ScanStatus == "infected" {
		models.WriteError(w, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection")
		return node, false
	}
	if node.IsFolder || node.CurrentVersionID == nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_NODE", "Input node must be an active file")
		return node, false
	}
	return node, true
}

func (h *Handler) requireReadablePDF(w http.ResponseWriter, r *http.Request, userID, nodeID uuid.UUID) (permissions.NodeRecord, bool) {
	node, ok := h.requireReadableFile(w, r, userID, nodeID)
	if !ok {
		return node, false
	}
	if !strings.EqualFold(node.MimeType, "application/pdf") && !strings.HasSuffix(strings.ToLower(node.Name), ".pdf") {
		models.WriteError(w, http.StatusBadRequest, "INVALID_PDF", "Input node must be a PDF file")
		return node, false
	}
	return node, true
}

func (h *Handler) requireTargetWrite(w http.ResponseWriter, r *http.Request, userID, spaceID uuid.UUID, parentID *uuid.UUID) bool {
	if parentID != nil {
		capab, parent, err := h.Perm.CheckNode(r.Context(), userID, *parentID)
		if err != nil {
			writePermError(w, err)
			return false
		}
		if !capab.CanWrite || !parent.IsFolder || parent.TrashedAt != nil || parent.SpaceID != spaceID {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Target parent must be a writable active folder in the target space")
			return false
		}
		return true
	}
	capab, _, err := h.Perm.CheckSpace(r.Context(), userID, spaceID)
	if err != nil {
		writePermError(w, err)
		return false
	}
	if !capab.CanWrite {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission required on target space")
		return false
	}
	return true
}

func (h *Handler) validatePdfSingleTarget(w http.ResponseWriter, r *http.Request, userID, nodeID uuid.UUID, saveMode string, targetSpaceID, targetParentID *uuid.UUID, outputName *string) (permissions.NodeRecord, string, bool) {
	node, ok := h.requireReadablePDF(w, r, userID, nodeID)
	if !ok {
		return node, "", false
	}
	mode := strings.ToLower(strings.TrimSpace(saveMode))
	if mode == "" {
		mode = "copy"
	}
	switch mode {
	case "new_version":
		capab, _, err := h.Perm.CheckNode(r.Context(), userID, nodeID)
		if err != nil {
			writePermError(w, err)
			return node, "", false
		}
		if !capab.CanWrite {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission required to overwrite with a new version")
			return node, "", false
		}
	case "copy":
		targetSpace := node.SpaceID
		targetParent := node.ParentID
		if targetSpaceID != nil {
			targetSpace = *targetSpaceID
			targetParent = targetParentID
		}
		if !h.requireTargetWrite(w, r, userID, targetSpace, targetParent) {
			return node, "", false
		}
	default:
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "save_mode must be new_version or copy")
		return node, "", false
	}

	if outputName != nil && strings.TrimSpace(*outputName) != "" {
		if _, err := validateNodeName(*outputName); err != nil {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", err.Error())
			return node, "", false
		}
	}
	return node, mode, true
}

func (h *Handler) enqueuePhase2Job(w http.ResponseWriter, r *http.Request, userID uuid.UUID, jobType string, inputNodeID *uuid.UUID, payloadObj any) (models.BackgroundJob, bool) {
	payloadRaw, err := json.Marshal(payloadObj)
	if err != nil {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "Invalid job payload")
		return models.BackgroundJob{}, false
	}

	jobID := uuid.New()
	var j models.BackgroundJob
	var outPayloadRaw, outResultRaw []byte
	err = h.Pool.QueryRow(r.Context(), `
		INSERT INTO background_jobs (id, user_id, type, status, progress, input_node_id, payload_json)
		VALUES ($1, $2, $3, 'queued', 0, $4, $5)
		RETURNING id, user_id, type, status, progress, input_node_id, output_node_id, payload_json, result_json, error, created_at, updated_at
	`, jobID, userID, jobType, inputNodeID, payloadRaw).Scan(
		&j.ID, &j.UserID, &j.Type, &j.Status, &j.Progress,
		&j.InputNodeID, &j.OutputNodeID, &outPayloadRaw, &outResultRaw, &j.Error, &j.CreatedAt, &j.UpdatedAt,
	)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to create background job")
		return models.BackgroundJob{}, false
	}
	j.PayloadJSON = decodePayloadMap(outPayloadRaw)
	j.ResultJSON = decodePayloadMap(outResultRaw)

	if err := h.Jobs.EnqueueProcessorJob(r.Context(), jobID); err != nil {
		_, _ = h.Pool.Exec(r.Context(), `UPDATE background_jobs SET status = 'failed', error = $2 WHERE id = $1`, jobID, err.Error())
		models.WriteError(w, http.StatusInternalServerError, "QUEUE_ERROR", "Failed to enqueue background job")
		return models.BackgroundJob{}, false
	}

	if h.Events != nil {
		p := 0
		var inStr *string
		if j.InputNodeID != nil {
			s := j.InputNodeID.String()
			inStr = &s
		}
		h.Events.PublishToUser(context.Background(), userID, events.Envelope{
			Event:      "job.updated",
			JobID:      j.ID.String(),
			JobType:    j.Type,
			Status:     j.Status,
			Progress:   &p,
			InputID:    inStr,
			ResultJSON: j.ResultJSON,
			Timestamp:  time.Now().UTC(),
		})
	}
	return j, true
}

func validateSignatureSVG(dataURL string) error {
	var svgRaw string
	switch {
	case strings.HasPrefix(dataURL, "data:image/svg+xml;base64,"):
		encoded := strings.TrimPrefix(dataURL, "data:image/svg+xml;base64,")
		b, err := base64.StdEncoding.DecodeString(encoded)
		if err != nil {
			b, err = base64.RawStdEncoding.DecodeString(encoded)
			if err != nil {
				return errors.New("invalid base64 SVG signature payload")
			}
		}
		svgRaw = string(b)
	case strings.HasPrefix(dataURL, "data:image/svg+xml,"):
		encoded := strings.TrimPrefix(dataURL, "data:image/svg+xml,")
		decoded, err := url.PathUnescape(encoded)
		if err != nil {
			return errors.New("invalid URL-encoded SVG signature payload")
		}
		svgRaw = decoded
	default:
		return nil
	}

	return ValidateSafeSVG(svgRaw)
}

// ValidateSafeSVG rejects SVG payloads containing scripts, event handlers, or dangerous active elements.
func ValidateSafeSVG(raw string) error {
	// Check both raw and HTML-entity-unescaped forms to defeat obfuscation like &#x3c;script or jav&#x61;script:.
	cleaned := strings.ReplaceAll(raw, "\x00", "")
	unescaped := strings.ReplaceAll(html.UnescapeString(cleaned), "\x00", "")

	for _, candidate := range []string{cleaned, unescaped} {
		lower := strings.ToLower(candidate)
		if !strings.Contains(lower, "<svg") || strings.Contains(lower, "<html") {
			return errors.New("SVG payload must contain a valid <svg> root")
		}
		for _, forbidden := range []string{
			"<script", "</script",
			"javascript:", "vbscript:", "data:text/html",
			"<foreignobject", "<iframe", "<object", "<embed",
			"<applet", "<meta", "<base", "<form",
			"<set ", "<animate",
		} {
			if strings.Contains(lower, forbidden) {
				return errors.New("SVG signature contains disallowed executable or active content")
			}
		}
		if svgEventAttrRe.MatchString(candidate) {
			return errors.New("SVG signature contains disallowed event handler attributes")
		}
	}
	return nil
}
