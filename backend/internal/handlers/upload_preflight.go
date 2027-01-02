package handlers

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/models"
)

const maxUploadPreflightItems = 2000

var uploadRootSentinelID = uuid.Nil

type uploadExistingNode struct {
	ID        uuid.UUID
	ParentID  *uuid.UUID
	Name      string
	IsFolder  bool
	MimeType  string
	SizeBytes int64
	Sha256    *string
	UpdatedAt time.Time
}

type normalizedUploadItem struct {
	ClientID     string
	RelativePath string
	Filename     string
	FolderSegs   []string
	SizeBytes    int64
	LastModified int64
	Sha256       string
}

func extractUploadFolderSegments(relativePath, filename string) ([]string, error) {
	segments, err := sanitizeRelativePath(relativePath)
	if err != nil {
		return nil, err
	}
	if len(segments) > 0 && strings.EqualFold(strings.TrimSpace(segments[len(segments)-1]), strings.TrimSpace(filename)) {
		segments = segments[:len(segments)-1]
	}
	out := make([]string, 0, len(segments))
	for _, seg := range segments {
		clean, err := validateNodeName(seg)
		if err != nil {
			return nil, err
		}
		out = append(out, clean)
	}
	return out, nil
}

func uploadPathKey(folderSegs []string) string {
	if len(folderSegs) == 0 {
		return ""
	}
	parts := make([]string, len(folderSegs))
	for i, s := range folderSegs {
		parts[i] = strings.ToLower(strings.TrimSpace(s))
	}
	return strings.Join(parts, "/")
}

func classifyUploadConflict(existing uploadExistingNode, sourceSize int64, sourceSha string) (conflictType, reason string, identical bool, allowed []string) {
	if existing.IsFolder {
		return "type_mismatch", "target_is_folder", false, []string{"keep_both", "skip"}
	}
	identical = false
	if sourceSize == existing.SizeBytes && existing.Sha256 != nil {
		src := strings.ToLower(strings.TrimSpace(sourceSha))
		dst := strings.ToLower(strings.TrimSpace(*existing.Sha256))
		if src != "" && src == dst {
			identical = true
		}
	}
	return "file_vs_file", "name_collision", identical, []string{"replace_version", "keep_both", "skip"}
}

func parentUUIDOrNil(parentID *uuid.UUID) uuid.UUID {
	if parentID == nil {
		return uploadRootSentinelID
	}
	return *parentID
}

func (h *Handler) queryDirectChildrenByLowerNames(
	ctx context.Context,
	spaceID uuid.UUID,
	parentID *uuid.UUID,
	lowerNames []string,
) (map[string]uploadExistingNode, error) {
	out := make(map[string]uploadExistingNode, len(lowerNames))
	if len(lowerNames) == 0 {
		return out, nil
	}
	rows, err := h.Pool.Query(ctx, `
		SELECT id, parent_id, name, is_folder, mime_type, size_bytes, sha256, updated_at
		FROM nodes
		WHERE space_id = $1
		  AND COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid) = $2
		  AND LOWER(name) = ANY($3)
		  AND trashed_at IS NULL
	`, spaceID, parentUUIDOrNil(parentID), lowerNames)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	for rows.Next() {
		var n uploadExistingNode
		if err := rows.Scan(&n.ID, &n.ParentID, &n.Name, &n.IsFolder, &n.MimeType, &n.SizeBytes, &n.Sha256, &n.UpdatedAt); err != nil {
			return nil, err
		}
		out[strings.ToLower(strings.TrimSpace(n.Name))] = n
	}
	return out, rows.Err()
}

// UploadPreflight checks a batch of local files/folders against existing nodes
// in the target space/folder before any chunks are uploaded.
func (h *Handler) UploadPreflight(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())

	var req models.UploadPreflightRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	if req.SpaceID == uuid.Nil {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "space_id is required")
		return
	}
	if len(req.Items) > maxUploadPreflightItems {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "Too many items in single preflight request")
		return
	}

	var targetFolderName string
	if req.ParentID != nil {
		capab, parent, err := h.Perm.CheckNode(r.Context(), u.ID, *req.ParentID)
		if err != nil {
			writePermError(w, err)
			return
		}
		if !capab.CanWrite || !parent.IsFolder || parent.TrashedAt != nil {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Target parent folder is not writable")
			return
		}
		if parent.SpaceID != req.SpaceID {
			models.WriteError(w, http.StatusBadRequest, "SPACE_MISMATCH", "parent_id does not belong to space_id")
			return
		}
		targetFolderName = parent.Name
	} else {
		capab, space, err := h.Perm.CheckSpace(r.Context(), u.ID, req.SpaceID)
		if err != nil {
			writePermError(w, err)
			return
		}
		if !capab.CanWrite {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission required in space")
			return
		}
		targetFolderName = normalizeSpaceDisplayName(space.Name)
	}

	var spaceQuota *int64
	var spaceUsed int64
	if err := h.Pool.QueryRow(r.Context(), `
		SELECT storage_quota_bytes, storage_used_bytes FROM spaces WHERE id = $1
	`, req.SpaceID).Scan(&spaceQuota, &spaceUsed); err != nil {
		models.WriteError(w, http.StatusNotFound, "SPACE_NOT_FOUND", "Target space not found")
		return
	}
	var userQuota *int64
	var userUsed int64
	if err := h.Pool.QueryRow(r.Context(), `
		SELECT storage_quota_bytes, storage_used_bytes FROM users WHERE id = $1
	`, u.ID).Scan(&userQuota, &userUsed); err != nil {
		models.WriteError(w, http.StatusNotFound, "USER_NOT_FOUND", "User not found")
		return
	}

	normalized := make([]normalizedUploadItem, 0, len(req.Items))
	var totalBytes int64
	for _, raw := range req.Items {
		if raw.SizeBytes < 0 {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "size_bytes must be >= 0")
			return
		}
		filename, err := validateNodeName(raw.Filename)
		if err != nil {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", err.Error())
			return
		}
		folderSegs, err := extractUploadFolderSegments(raw.RelativePath, filename)
		if err != nil {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", err.Error())
			return
		}
		totalBytes += raw.SizeBytes
		normalized = append(normalized, normalizedUploadItem{
			ClientID:     raw.ClientID,
			RelativePath: strings.ReplaceAll(strings.TrimSpace(raw.RelativePath), "\\", "/"),
			Filename:     filename,
			FolderSegs:   folderSegs,
			SizeBytes:    raw.SizeBytes,
			LastModified: raw.LastModified,
			Sha256:       strings.TrimSpace(raw.Sha256),
		})
	}

	resp := models.UploadPreflightResponse{
		SpaceID:             req.SpaceID,
		ParentID:            req.ParentID,
		TargetFolderName:    targetFolderName,
		TotalFiles:          len(normalized),
		TotalBytesRequired:  totalBytes,
		AvailableQuotaBytes: computeAvailableQuotaBytes(userQuota, userUsed, spaceQuota, spaceUsed),
		Conflicts:           make([]models.UploadConflictItem, 0),
	}

	if len(normalized) == 0 {
		models.WriteJSON(w, http.StatusOK, resp)
		return
	}

	// Resolve intermediate folder paths level-by-level strictly for folders referenced by items.
	type resolvedDir struct {
		exists          bool
		folderID        *uuid.UUID
		blockedByFile   *uploadExistingNode
		blockingSegment string
	}

	resolvedDirs := map[string]resolvedDir{
		"": {exists: true, folderID: req.ParentID},
	}

	maxDepth := 0
	for _, it := range normalized {
		if len(it.FolderSegs) > maxDepth {
			maxDepth = len(it.FolderSegs)
		}
	}

	for depth := 0; depth < maxDepth; depth++ {
		// Group distinct child lower-names by their parent resolved path key.
		type lookupEdge struct {
			parentKey  string
			parentID   *uuid.UUID
			childKey   string
			childLower string
			childRaw   string
		}
		byParent := make(map[string]map[string]lookupEdge)

		for _, it := range normalized {
			if depth >= len(it.FolderSegs) {
				continue
			}
			parentKey := uploadPathKey(it.FolderSegs[:depth])
			parentInfo, ok := resolvedDirs[parentKey]
			if !ok || !parentInfo.exists || parentInfo.blockedByFile != nil {
				// Propagate missing or blocked state without hitting DB.
				childKey := uploadPathKey(it.FolderSegs[:depth+1])
				if _, seen := resolvedDirs[childKey]; !seen {
					if parentInfo.blockedByFile != nil {
						resolvedDirs[childKey] = resolvedDir{
							exists:          true,
							blockedByFile:   parentInfo.blockedByFile,
							blockingSegment: parentInfo.blockingSegment,
						}
					} else {
						resolvedDirs[childKey] = resolvedDir{exists: false}
					}
				}
				continue
			}

			childSeg := it.FolderSegs[depth]
			childLower := strings.ToLower(strings.TrimSpace(childSeg))
			childKey := uploadPathKey(it.FolderSegs[:depth+1])
			if _, seen := resolvedDirs[childKey]; seen {
				continue
			}
			if byParent[parentKey] == nil {
				byParent[parentKey] = make(map[string]lookupEdge)
			}
			byParent[parentKey][childLower] = lookupEdge{
				parentKey:  parentKey,
				parentID:   parentInfo.folderID,
				childKey:   childKey,
				childLower: childLower,
				childRaw:   childSeg,
			}
		}

		for _, edges := range byParent {
			var parentID *uuid.UUID
			names := make([]string, 0, len(edges))
			for _, edge := range edges {
				parentID = edge.parentID
				names = append(names, edge.childLower)
			}
			children, err := h.queryDirectChildrenByLowerNames(r.Context(), req.SpaceID, parentID, names)
			if err != nil {
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to inspect target folders")
				return
			}
			for lower, edge := range edges {
				node, found := children[lower]
				if !found {
					resolvedDirs[edge.childKey] = resolvedDir{exists: false}
					continue
				}
				if !node.IsFolder {
					nCopy := node
					resolvedDirs[edge.childKey] = resolvedDir{
						exists:          true,
						blockedByFile:   &nCopy,
						blockingSegment: edge.childRaw,
					}
					continue
				}
				nid := node.ID
				resolvedDirs[edge.childKey] = resolvedDir{
					exists:   true,
					folderID: &nid,
				}
			}
		}
	}

	// Query candidate existing files inside every existing target directory.
	filesByDir := make(map[string]map[string]struct{})
	dirParentIDs := make(map[string]*uuid.UUID)
	for _, it := range normalized {
		dirKey := uploadPathKey(it.FolderSegs)
		dirInfo := resolvedDirs[dirKey]
		if !dirInfo.exists || dirInfo.blockedByFile != nil {
			continue
		}
		dirParentIDs[dirKey] = dirInfo.folderID
		if filesByDir[dirKey] == nil {
			filesByDir[dirKey] = make(map[string]struct{})
		}
		filesByDir[dirKey][strings.ToLower(strings.TrimSpace(it.Filename))] = struct{}{}
	}

	existingByDir := make(map[string]map[string]uploadExistingNode, len(filesByDir))
	for dirKey, nameSet := range filesByDir {
		names := make([]string, 0, len(nameSet))
		for n := range nameSet {
			names = append(names, n)
		}
		children, err := h.queryDirectChildrenByLowerNames(r.Context(), req.SpaceID, dirParentIDs[dirKey], names)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to inspect target files")
			return
		}
		existingByDir[dirKey] = children
	}

	// Build conflict items preserving client input order.
	for _, it := range normalized {
		dirKey := uploadPathKey(it.FolderSegs)
		dirInfo := resolvedDirs[dirKey]

		var srcUpdated *time.Time
		if it.LastModified > 0 {
			t := time.UnixMilli(it.LastModified).UTC()
			srcUpdated = &t
		}

		if dirInfo.blockedByFile != nil {
			b := dirInfo.blockedByFile
			resp.Conflicts = append(resp.Conflicts, models.UploadConflictItem{
				ClientID:        it.ClientID,
				RelativePath:    it.RelativePath,
				Filename:        it.Filename,
				SourceSizeBytes: it.SizeBytes,
				SourceUpdatedAt: srcUpdated,
				ConflictType:    "type_mismatch",
				Reason:          "path_segment_is_file",
				BlockingSegment: dirInfo.blockingSegment,
				TargetMeta: models.UploadConflictTargetMeta{
					ID:        b.ID,
					Name:      b.Name,
					SizeBytes: b.SizeBytes,
					UpdatedAt: b.UpdatedAt,
					MimeType:  b.MimeType,
					Sha256:    b.Sha256,
					IsFolder:  b.IsFolder,
				},
				IsIdenticalContent: false,
				AllowedActions:     []string{"skip"},
			})
			continue
		}

		if !dirInfo.exists {
			continue
		}

		existing, found := existingByDir[dirKey][strings.ToLower(strings.TrimSpace(it.Filename))]
		if !found {
			continue
		}

		cType, reason, identical, allowed := classifyUploadConflict(existing, it.SizeBytes, it.Sha256)
		resp.Conflicts = append(resp.Conflicts, models.UploadConflictItem{
			ClientID:        it.ClientID,
			RelativePath:    it.RelativePath,
			Filename:        it.Filename,
			SourceSizeBytes: it.SizeBytes,
			SourceUpdatedAt: srcUpdated,
			ConflictType:    cType,
			Reason:          reason,
			TargetMeta: models.UploadConflictTargetMeta{
				ID:        existing.ID,
				Name:      existing.Name,
				SizeBytes: existing.SizeBytes,
				UpdatedAt: existing.UpdatedAt,
				MimeType:  existing.MimeType,
				Sha256:    existing.Sha256,
				IsFolder:  existing.IsFolder,
			},
			IsIdenticalContent: identical,
			AllowedActions:     allowed,
		})
	}

	resp.NewFilesCount = len(normalized) - len(resp.Conflicts)
	models.WriteJSON(w, http.StatusOK, resp)
}
