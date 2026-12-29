package handlers

import (
	"context"
	"errors"
	"fmt"
	"mime"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/jobs"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/permissions"
	"github.com/nexdrive/backend/internal/security"
	"github.com/nexdrive/backend/internal/storage"
)

func (h *Handler) ListNodes(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	q := r.URL.Query()

	view := strings.TrimSpace(q.Get("view"))
	if view == "" {
		view = "files"
	}
	switch view {
	case "files", "recent", "starred", "shared_with_me", "trash":
	default:
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "invalid view parameter")
		return
	}

	sortCol := strings.TrimSpace(q.Get("sort"))
	if sortCol == "" {
		sortCol = "name"
	}
	orderDir := strings.ToLower(strings.TrimSpace(q.Get("order")))
	if orderDir != "desc" {
		orderDir = "asc"
	}
	orderClause := buildNodeOrderClause(sortCol, orderDir)
	limit, offset := parsePagination(r, 50, 200)

	var spaceFilter *uuid.UUID
	if raw := strings.TrimSpace(q.Get("space_id")); raw != "" {
		id, err := uuid.Parse(raw)
		if err != nil {
			models.WriteError(w, http.StatusBadRequest, "INVALID_UUID", "invalid space_id")
			return
		}
		spaceFilter = &id
	}

	var parentFilter *uuid.UUID
	if raw := strings.TrimSpace(q.Get("parent_id")); raw != "" {
		id, err := uuid.Parse(raw)
		if err != nil {
			models.WriteError(w, http.StatusBadRequest, "INVALID_UUID", "invalid parent_id")
			return
		}
		parentFilter = &id
	}

	var breadcrumbs []models.BreadcrumbItem
	var total int64
	items := make([]models.Node, 0)

	switch view {
	case "files":
		var targetSpaceID uuid.UUID
		var effPerm string
		var shareStopID *uuid.UUID

		if parentFilter != nil {
			capab, parentNode, err := h.Perm.CheckNode(r.Context(), u.ID, *parentFilter)
			if err != nil {
				writePermError(w, err)
				return
			}
			if !parentNode.IsFolder || parentNode.TrashedAt != nil {
				models.WriteError(w, http.StatusBadRequest, "INVALID_PARENT", "parent_id must reference an active folder")
				return
			}
			if spaceFilter != nil && parentNode.SpaceID != *spaceFilter {
				models.WriteError(w, http.StatusBadRequest, "SPACE_MISMATCH", "parent_id does not belong to space_id")
				return
			}
			targetSpaceID = parentNode.SpaceID
			effPerm = capab.EffectiveRole
			if capab.ViaNodeShare {
				shareStopID = capab.ShareRootID
			}
			bc, err := h.loadNodeBreadcrumbs(r.Context(), parentNode.ID, shareStopID)
			if err == nil {
				breadcrumbs = bc
			}
		} else {
			if spaceFilter != nil {
				capab, _, err := h.Perm.CheckSpace(r.Context(), u.ID, *spaceFilter)
				if err != nil {
					writePermError(w, err)
					return
				}
				targetSpaceID = *spaceFilter
				effPerm = capab.EffectiveRole
			} else {
				err := h.Pool.QueryRow(r.Context(), `
					SELECT id FROM spaces WHERE owner_id = $1 AND type = 'personal' LIMIT 1
				`, u.ID).Scan(&targetSpaceID)
				if err != nil {
					models.WriteError(w, http.StatusNotFound, "SPACE_NOT_FOUND", "Personal space not found")
					return
				}
				effPerm = "manager"
			}
		}

		filesQuery := buildListNodesFilesQuery(orderClause)
		rows, err := h.Pool.Query(r.Context(), filesQuery, targetSpaceID, parentFilter, u.ID, limit, offset)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to query nodes")
			return
		}
		defer rows.Close()

		for rows.Next() {
			n, err := scanNodeRowWithTotal(rows, effPerm, &total)
			if err != nil {
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan node")
				return
			}
			items = append(items, n)
		}
		if err := rows.Err(); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to iterate nodes")
			return
		}
		if len(items) == 0 && offset > 0 {
			if err := h.Pool.QueryRow(r.Context(), `
				SELECT COUNT(*) FROM nodes n
				WHERE n.space_id = $1
				  AND COALESCE(n.parent_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE($2::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
				  AND n.trashed_at IS NULL
				  AND n.is_vault = FALSE
			`, targetSpaceID, parentFilter).Scan(&total); err != nil {
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to count nodes")
				return
			}
		}

	case "shared_with_me":
		rows, err := h.Pool.Query(r.Context(), fmt.Sprintf(`
			SELECT n.id, n.space_id, n.parent_id, n.name, n.is_folder, n.mime_type, n.size_bytes,
			       n.sha256, n.current_version_id, n.thumbnail_status, n.scan_status, n.quarantined_at, n.created_by,
			       (us.user_id IS NOT NULL) AS is_starred,
			       ns.permission,
			       n.trashed_at, n.trashed_by, n.original_parent_id, n.original_path,
			       n.created_at, n.updated_at,
			       COUNT(*) OVER() AS total_count
			FROM node_shares ns
			JOIN nodes n ON n.id = ns.node_id
			LEFT JOIN user_stars us ON us.node_id = n.id AND us.user_id = $1
			WHERE ns.shared_with_user_id = $1 AND n.trashed_at IS NULL AND n.is_vault = FALSE
			  AND ($2::uuid IS NULL OR n.space_id = $2::uuid)
			ORDER BY %s
			LIMIT $3 OFFSET $4
		`, orderClause), u.ID, spaceFilter, limit, offset)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to query shared nodes")
			return
		}
		defer rows.Close()

		for rows.Next() {
			n, err := scanNodeRowWithRoleAndTotal(rows, &total)
			if err != nil {
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan shared node")
				return
			}
			items = append(items, n)
		}
		if err := rows.Err(); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to iterate shared nodes")
			return
		}
		if len(items) == 0 && offset > 0 {
			if err := h.Pool.QueryRow(r.Context(), `
				SELECT COUNT(*)
				FROM node_shares ns
				JOIN nodes n ON n.id = ns.node_id
				WHERE ns.shared_with_user_id = $1 AND n.trashed_at IS NULL AND n.is_vault = FALSE
				  AND ($2::uuid IS NULL OR n.space_id = $2::uuid)
			`, u.ID, spaceFilter).Scan(&total); err != nil {
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to count shared nodes")
				return
			}
		}

	case "recent":
		if spaceFilter != nil {
			if _, _, err := h.Perm.CheckSpace(r.Context(), u.ID, *spaceFilter); err != nil {
				writePermError(w, err)
				return
			}
		}
		rows, err := h.Pool.Query(r.Context(), `
			SELECT n.id, n.space_id, n.parent_id, n.name, n.is_folder, n.mime_type, n.size_bytes,
			       n.sha256, n.current_version_id, n.thumbnail_status, n.scan_status, n.quarantined_at, n.created_by,
			       (us.user_id IS NOT NULL) AS is_starred,
			       CASE WHEN s.type = 'personal' AND s.owner_id = $1 THEN 'manager' ELSE COALESCE(sm.role, 'viewer') END,
			       n.trashed_at, n.trashed_by, n.original_parent_id, n.original_path,
			       n.created_at, n.updated_at,
			       COUNT(*) OVER() AS total_count
			FROM nodes n
			JOIN spaces s ON s.id = n.space_id
			LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $1
			LEFT JOIN user_stars us ON us.node_id = n.id AND us.user_id = $1
			WHERE n.trashed_at IS NULL AND n.is_folder = FALSE AND n.is_vault = FALSE
			  AND ((s.type = 'personal' AND s.owner_id = $1) OR (s.type = 'shared' AND sm.user_id IS NOT NULL))
			  AND ($2::uuid IS NULL OR n.space_id = $2::uuid)
			ORDER BY n.updated_at DESC
			LIMIT $3 OFFSET $4
		`, u.ID, spaceFilter, limit, offset)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to query recent files")
			return
		}
		defer rows.Close()

		for rows.Next() {
			n, err := scanNodeRowWithRoleAndTotal(rows, &total)
			if err != nil {
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan recent file")
				return
			}
			items = append(items, n)
		}
		if err := rows.Err(); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to iterate recent files")
			return
		}
		if len(items) == 0 && offset > 0 {
			if err := h.Pool.QueryRow(r.Context(), `
				SELECT COUNT(*)
				FROM nodes n
				JOIN spaces s ON s.id = n.space_id
				LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $1
				WHERE n.trashed_at IS NULL AND n.is_folder = FALSE AND n.is_vault = FALSE
				  AND ((s.type = 'personal' AND s.owner_id = $1) OR (s.type = 'shared' AND sm.user_id IS NOT NULL))
				  AND ($2::uuid IS NULL OR n.space_id = $2::uuid)
			`, u.ID, spaceFilter).Scan(&total); err != nil {
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to count recent files")
				return
			}
		}

	case "starred":
		if spaceFilter != nil {
			if _, _, err := h.Perm.CheckSpace(r.Context(), u.ID, *spaceFilter); err != nil {
				writePermError(w, err)
				return
			}
		}
		starredQuery := buildListStarredNodesQuery(orderClause)
		rows, err := h.Pool.Query(r.Context(), starredQuery, u.ID, spaceFilter, limit, offset)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to query starred nodes")
			return
		}
		defer rows.Close()

		for rows.Next() {
			n, err := scanNodeRowWithRoleAndTotal(rows, &total)
			if err != nil {
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan starred node")
				return
			}
			items = append(items, n)
		}
		if err := rows.Err(); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to iterate starred nodes")
			return
		}
		if len(items) == 0 && offset > 0 {
			if err := h.Pool.QueryRow(r.Context(), sharedBestCTE+`
				SELECT COUNT(*)
				FROM user_stars us
				JOIN nodes n ON n.id = us.node_id
				JOIN spaces s ON s.id = n.space_id
				LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $1
				LEFT JOIN shared_best sb ON sb.id = n.id
				WHERE us.user_id = $1 AND n.trashed_at IS NULL AND n.is_vault = FALSE
				  AND ($2::uuid IS NULL OR n.space_id = $2::uuid)
				  AND (
				    (s.type = 'personal' AND s.owner_id = $1)
				    OR (s.type = 'shared' AND sm.user_id IS NOT NULL)
				    OR sb.id IS NOT NULL
				  )
			`, u.ID, spaceFilter).Scan(&total); err != nil {
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to count starred nodes")
				return
			}
		}

	case "trash":
		if spaceFilter != nil {
			if _, _, err := h.Perm.CheckSpace(r.Context(), u.ID, *spaceFilter); err != nil {
				writePermError(w, err)
				return
			}
		}
		rows, err := h.Pool.Query(r.Context(), `
			SELECT n.id, n.space_id, n.parent_id, n.name, n.is_folder, n.mime_type, n.size_bytes,
			       n.sha256, n.current_version_id, n.thumbnail_status, n.scan_status, n.quarantined_at, n.created_by,
			       FALSE AS is_starred,
			       CASE WHEN s.type = 'personal' AND s.owner_id = $1 THEN 'manager' ELSE COALESCE(sm.role, 'viewer') END,
			       n.trashed_at, n.trashed_by, n.original_parent_id, n.original_path,
			       n.created_at, n.updated_at,
			       COUNT(*) OVER() AS total_count
			FROM nodes n
			JOIN spaces s ON s.id = n.space_id
			LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $1
			WHERE n.trashed_at IS NOT NULL
			  AND n.is_vault = FALSE
			  AND (n.parent_id IS NULL OR NOT EXISTS (SELECT 1 FROM nodes p WHERE p.id = n.parent_id AND p.trashed_at IS NOT NULL))
			  AND ((s.type = 'personal' AND s.owner_id = $1) OR (s.type = 'shared' AND sm.user_id IS NOT NULL))
			  AND ($2::uuid IS NULL OR n.space_id = $2::uuid)
			ORDER BY n.trashed_at DESC
			LIMIT $3 OFFSET $4
		`, u.ID, spaceFilter, limit, offset)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to query trash")
			return
		}
		defer rows.Close()

		for rows.Next() {
			n, err := scanNodeRowWithRoleAndTotal(rows, &total)
			if err != nil {
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan trashed node")
				return
			}
			items = append(items, n)
		}
		if err := rows.Err(); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to iterate trash")
			return
		}
		if len(items) == 0 && offset > 0 {
			if err := h.Pool.QueryRow(r.Context(), `
				SELECT COUNT(*)
				FROM nodes n
				JOIN spaces s ON s.id = n.space_id
				LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $1
				WHERE n.trashed_at IS NOT NULL
				  AND n.is_vault = FALSE
				  AND (n.parent_id IS NULL OR NOT EXISTS (SELECT 1 FROM nodes p WHERE p.id = n.parent_id AND p.trashed_at IS NOT NULL))
				  AND ((s.type = 'personal' AND s.owner_id = $1) OR (s.type = 'shared' AND sm.user_id IS NOT NULL))
				  AND ($2::uuid IS NULL OR n.space_id = $2::uuid)
			`, u.ID, spaceFilter).Scan(&total); err != nil {
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to count trash")
				return
			}
		}
	}

	if view == "files" || view == "recent" || view == "starred" || view == "shared_with_me" {
		h.enrichNodesMetadata(r.Context(), u.ID, items)
	}

	writeJSONWithETag(w, r, models.NodeListResponse{
		Items:       items,
		Breadcrumbs: breadcrumbs,
		Pagination: models.PaginationMeta{
			Total:  total,
			Limit:  limit,
			Offset: offset,
		},
	})
}

func (h *Handler) CreateFolder(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.CreateFolderRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	name, err := validateNodeName(req.Name)
	if err != nil {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", err.Error())
		return
	}

	var effPerm string
	if req.ParentID != nil {
		capab, parentNode, err := h.Perm.CheckNode(r.Context(), u.ID, *req.ParentID)
		if err != nil {
			writePermError(w, err)
			return
		}
		if !capab.CanWrite {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission required")
			return
		}
		if !parentNode.IsFolder || parentNode.TrashedAt != nil {
			models.WriteError(w, http.StatusBadRequest, "INVALID_PARENT", "parent_id must reference an active folder")
			return
		}
		if parentNode.SpaceID != req.SpaceID {
			models.WriteError(w, http.StatusBadRequest, "SPACE_MISMATCH", "parent_id does not belong to space_id")
			return
		}
		effPerm = capab.EffectiveRole
	} else {
		capab, _, err := h.Perm.CheckSpace(r.Context(), u.ID, req.SpaceID)
		if err != nil {
			writePermError(w, err)
			return
		}
		if !capab.CanWrite {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission required")
			return
		}
		effPerm = capab.EffectiveRole
	}

	folderID := uuid.New()
	var n permissions.NodeRecord
	err = h.Pool.QueryRow(r.Context(), `
		INSERT INTO nodes (id, space_id, parent_id, name, is_folder, mime_type, size_bytes, thumbnail_status, created_by)
		VALUES ($1, $2, $3, $4, TRUE, 'inode/directory', 0, 'none', $5)
		RETURNING id, space_id, parent_id, name, is_folder, mime_type, size_bytes,
		          sha256, current_version_id, thumbnail_status, scan_status, quarantined_at, created_by,
		          trashed_at, trashed_by, original_parent_id, original_path,
		          created_at, updated_at
	`, folderID, req.SpaceID, req.ParentID, name, u.ID).Scan(
		&n.ID, &n.SpaceID, &n.ParentID, &n.Name, &n.IsFolder, &n.MimeType, &n.SizeBytes,
		&n.Sha256, &n.CurrentVersionID, &n.ThumbnailStatus, &n.ScanStatus, &n.QuarantinedAt, &n.CreatedBy,
		&n.TrashedAt, &n.TrashedBy, &n.OriginalParentID, &n.OriginalPath,
		&n.CreatedAt, &n.UpdatedAt,
	)
	if err != nil {
		if isUniqueViolation(err) {
			models.WriteError(w, http.StatusConflict, "NODE_ALREADY_EXISTS", "A file or folder with that name already exists here")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to create folder")
		return
	}

	if folderKey, kErr := storage.ResolveNodeActiveKey(r.Context(), h.Pool, req.SpaceID, req.ParentID, name); kErr == nil {
		_ = h.Storage.EnsureDir(folderKey)
	}

	h.logActivity(r.Context(), h.Pool, &req.SpaceID, &folderID, &u.ID, "folder.created", map[string]any{"name": name})
	isFolder := true
	h.publishNodeEvent(r.Context(), "node.created", req.SpaceID, folderID, req.ParentID, &isFolder, name, nil)

	models.WriteJSON(w, http.StatusCreated, nodeRecordToModel(n, false, effPerm, nil))
}

func (h *Handler) GetNode(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	capab, n, err := h.Perm.CheckNode(r.Context(), u.ID, nodeID)
	if err != nil {
		writePermError(w, err)
		return
	}
	var stopAt *uuid.UUID
	if capab.ViaNodeShare {
		stopAt = capab.ShareRootID
	}
	bc, _ := h.loadNodeBreadcrumbs(r.Context(), n.ID, stopAt)
	starred := h.isNodeStarred(r.Context(), u.ID, n.ID)
	writeJSONWithETag(w, r, nodeRecordToModel(n, starred, capab.EffectiveRole, bc))
}

func (h *Handler) UpdateNode(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}

	capab, node, err := h.Perm.CheckNode(r.Context(), u.ID, nodeID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanWrite {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission required")
		return
	}
	if capab.ViaNodeShare && capab.ShareRootID != nil && *capab.ShareRootID == node.ID {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Cannot rename or move the shared root item")
		return
	}
	if node.TrashedAt != nil {
		models.WriteError(w, http.StatusBadRequest, "NODE_TRASHED", "Cannot modify a trashed node; restore it first")
		return
	}

	var req models.UpdateNodeRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	newName := node.Name
	if req.Name != nil {
		validated, err := validateNodeName(*req.Name)
		if err != nil {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", err.Error())
			return
		}
		newName = validated
	}

	targetSpaceID := node.SpaceID
	if req.SpaceID != nil {
		targetSpaceID = *req.SpaceID
	}

	targetParentID := node.ParentID
	if req.ParentID.Set {
		if req.ParentID.Valid {
			v := req.ParentID.Value
			targetParentID = &v
		} else {
			targetParentID = nil
		}
	}

	movingLocation := targetSpaceID != node.SpaceID || !equalUUIDPtr(targetParentID, node.ParentID)
	if movingLocation {
		if targetSpaceID != node.SpaceID && !capab.CanDelete {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Delete permission required on source to move across spaces")
			return
		}
		if targetParentID != nil {
			if node.IsFolder {
				desc, err := h.Perm.IsDescendantOrSelf(r.Context(), node.ID, *targetParentID)
				if err != nil {
					models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to check folder hierarchy")
					return
				}
				if desc {
					models.WriteError(w, http.StatusBadRequest, "CANNOT_MOVE_INTO_DESCENDANT", "Cannot move a folder into itself or a descendant")
					return
				}
			}
			tCapab, tParent, err := h.Perm.CheckNode(r.Context(), u.ID, *targetParentID)
			if err != nil {
				writePermError(w, err)
				return
			}
			if !tCapab.CanWrite || !tParent.IsFolder || tParent.TrashedAt != nil {
				models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Target parent must be a writable active folder")
				return
			}
			if tParent.SpaceID != targetSpaceID {
				models.WriteError(w, http.StatusBadRequest, "SPACE_MISMATCH", "Target parent does not belong to target space")
				return
			}
		} else {
			tCapab, _, err := h.Perm.CheckSpace(r.Context(), u.ID, targetSpaceID)
			if err != nil {
				writePermError(w, err)
				return
			}
			if !tCapab.CanWrite {
				models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission required in target space")
				return
			}
		}
	}

	changedLocationOrName := newName != node.Name || movingLocation
	var oldFolderKeys []string
	if changedLocationOrName && node.IsFolder {
		oldFolderKeys, _ = storage.CollectActiveFolderKeys(r.Context(), h.Pool, node.ID)
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	if targetSpaceID != node.SpaceID {
		var subtreeBytes int64
		if err := tx.QueryRow(r.Context(), `
			WITH RECURSIVE sub AS (
				SELECT id FROM nodes WHERE id = $1
				UNION ALL
				SELECT c.id FROM nodes c JOIN sub s ON c.parent_id = s.id
			)
			SELECT COALESCE(SUM(nv.size_bytes), 0)
			FROM node_versions nv
			JOIN sub ON sub.id = nv.node_id
		`, node.ID).Scan(&subtreeBytes); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to calculate subtree size")
			return
		}

		var dstQuota *int64
		var dstUsed int64
		if err := tx.QueryRow(r.Context(), `SELECT storage_quota_bytes, storage_used_bytes FROM spaces WHERE id = $1 FOR UPDATE`, targetSpaceID).
			Scan(&dstQuota, &dstUsed); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to lock target space")
			return
		}
		if dstQuota != nil && *dstQuota > 0 && dstUsed+subtreeBytes > *dstQuota {
			models.WriteError(w, http.StatusRequestEntityTooLarge, "QUOTA_EXCEEDED", "Target space storage quota exceeded")
			return
		}

		if _, err := tx.Exec(r.Context(), `
			WITH RECURSIVE sub AS (
				SELECT id FROM nodes WHERE id = $1
				UNION ALL
				SELECT c.id FROM nodes c JOIN sub s ON c.parent_id = s.id
			)
			UPDATE nodes SET space_id = $2, updated_at = NOW()
			WHERE id IN (SELECT id FROM sub)
		`, node.ID, targetSpaceID); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to move subtree across spaces")
			return
		}

		if subtreeBytes > 0 {
			_, _ = tx.Exec(r.Context(), `UPDATE spaces SET storage_used_bytes = GREATEST(0, storage_used_bytes - $2) WHERE id = $1`, node.SpaceID, subtreeBytes)
			_, _ = tx.Exec(r.Context(), `UPDATE spaces SET storage_used_bytes = storage_used_bytes + $2 WHERE id = $1`, targetSpaceID, subtreeBytes)
		}
	}

	newMimeType := node.MimeType
	if !node.IsFolder && newName != node.Name &&
		!strings.EqualFold(filepath.Ext(newName), filepath.Ext(node.Name)) {
		newMimeType = inferMimeTypeFromFilename(newName, node.MimeType)
	}

	var updated permissions.NodeRecord
	err = tx.QueryRow(r.Context(), `
		UPDATE nodes
		SET name = $2, parent_id = $3, space_id = $4, mime_type = $5, updated_at = NOW()
		WHERE id = $1
		RETURNING id, space_id, parent_id, name, is_folder, mime_type, size_bytes,
		          sha256, current_version_id, thumbnail_status, scan_status, quarantined_at, created_by,
		          trashed_at, trashed_by, original_parent_id, original_path,
		          created_at, updated_at
	`, node.ID, newName, targetParentID, targetSpaceID, newMimeType).Scan(
		&updated.ID, &updated.SpaceID, &updated.ParentID, &updated.Name, &updated.IsFolder, &updated.MimeType, &updated.SizeBytes,
		&updated.Sha256, &updated.CurrentVersionID, &updated.ThumbnailStatus, &updated.ScanStatus, &updated.QuarantinedAt, &updated.CreatedBy,
		&updated.TrashedAt, &updated.TrashedBy, &updated.OriginalParentID, &updated.OriginalPath,
		&updated.CreatedAt, &updated.UpdatedAt,
	)
	if err != nil {
		if isUniqueViolation(err) {
			models.WriteError(w, http.StatusConflict, "NODE_ALREADY_EXISTS", "A file or folder with that name already exists in the destination")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to update node")
		return
	}

	if changedLocationOrName {
		if err := storage.SyncActiveSubtree(r.Context(), tx, h.Storage, updated.ID); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to synchronize storage paths on disk")
			return
		}
	}

	h.logActivity(r.Context(), tx, &updated.SpaceID, &updated.ID, &u.ID, "node.updated", map[string]any{"name": updated.Name})
	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit node update")
		return
	}

	for _, fk := range oldFolderKeys {
		_ = h.Storage.RemoveEmptyDir(fk)
	}

	h.publishNodeEvent(r.Context(), "node.updated", updated.SpaceID, updated.ID, updated.ParentID, &updated.IsFolder, updated.Name, updated.TrashedAt)
	starred := h.isNodeStarred(r.Context(), u.ID, updated.ID)
	models.WriteJSON(w, http.StatusOK, nodeRecordToModel(updated, starred, capab.EffectiveRole, nil))
}

func inferMimeTypeFromFilename(filename, fallback string) string {
	ext := strings.ToLower(strings.TrimSpace(filepath.Ext(filename)))
	switch ext {
	case ".md", ".markdown":
		return "text/markdown; charset=utf-8"
	case ".json":
		return "application/json"
	case ".yaml", ".yml":
		return "application/yaml"
	case ".txt", ".log", ".env", ".ini":
		return "text/plain; charset=utf-8"
	case ".csv":
		return "text/csv; charset=utf-8"
	case ".tsv":
		return "text/tab-separated-values; charset=utf-8"
	case ".xml":
		return "application/xml"
	case ".svg":
		return "image/svg+xml"
	case ".html", ".htm":
		return "text/html; charset=utf-8"
	case ".css", ".scss":
		return "text/css; charset=utf-8"
	case ".js", ".mjs", ".cjs", ".jsx":
		return "application/javascript"
	case ".ts", ".tsx":
		return "application/typescript"
	case ".py":
		return "text/x-python"
	case ".go":
		return "text/x-go"
	case ".sql":
		return "application/sql"
	case ".sh":
		return "application/x-sh"
	case ".toml":
		return "application/toml"
	case ".docx":
		return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
	case ".xlsx":
		return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
	case ".pptx":
		return "application/vnd.openxmlformats-officedocument.presentationml.presentation"
	case ".odt":
		return "application/vnd.oasis.opendocument.text"
	case ".ods":
		return "application/vnd.oasis.opendocument.spreadsheet"
	case ".odp":
		return "application/vnd.oasis.opendocument.presentation"
	case ".rtf":
		return "application/rtf"
	case ".pdf":
		return "application/pdf"
	}
	if ext != "" {
		if detected := mime.TypeByExtension(ext); detected != "" {
			return detected
		}
	}
	if fallback != "" {
		return fallback
	}
	return "application/octet-stream"
}

func (h *Handler) DeleteNode(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	permanent := strings.EqualFold(r.URL.Query().Get("permanent"), "true") || r.URL.Query().Get("permanent") == "1"

	capab, node, err := h.Perm.CheckNode(r.Context(), u.ID, nodeID)
	if err != nil {
		writePermError(w, err)
		return
	}

	if !permanent {
		if !capab.CanDelete {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Delete permission required")
			return
		}
		if node.TrashedAt != nil {
			w.WriteHeader(http.StatusNoContent)
			return
		}

		if err := h.trashNodeInternal(r.Context(), u.ID, node); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to trash node")
			return
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}

	// Permanent deletion
	if !capab.CanPurge {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Only space owners or managers can permanently delete items")
		return
	}

	if err := h.purgeSubtree(r.Context(), node.SpaceID, node.ID, &u.ID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to permanently delete node")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) CopyNode(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	srcID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}

	var req models.CopyNodeRequest
	if r.ContentLength > 0 {
		if err := models.DecodeJSON(w, r, &req); err != nil {
			models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
			return
		}
	}

	srcCapab, srcNode, err := h.Perm.CheckNode(r.Context(), u.ID, srcID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !srcCapab.CanRead || srcNode.TrashedAt != nil {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Cannot read source node")
		return
	}
	if srcNode.ScanStatus == "infected" {
		models.WriteError(w, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection")
		return
	}

	dstSpaceID := srcNode.SpaceID
	if req.TargetSpaceID != nil {
		dstSpaceID = *req.TargetSpaceID
	}
	dstParentID := srcNode.ParentID
	if req.TargetParentID.Set {
		if req.TargetParentID.Valid {
			v := req.TargetParentID.Value
			dstParentID = &v
		} else {
			dstParentID = nil
		}
	}

	var dstEffPerm string
	if dstParentID != nil {
		if srcNode.IsFolder {
			desc, err := h.Perm.IsDescendantOrSelf(r.Context(), srcNode.ID, *dstParentID)
			if err == nil && desc {
				models.WriteError(w, http.StatusBadRequest, "CANNOT_COPY_INTO_DESCENDANT", "Cannot copy folder into itself or a descendant")
				return
			}
		}
		dCapab, dParent, err := h.Perm.CheckNode(r.Context(), u.ID, *dstParentID)
		if err != nil {
			writePermError(w, err)
			return
		}
		if !dCapab.CanWrite || !dParent.IsFolder || dParent.TrashedAt != nil {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Destination folder is not writable")
			return
		}
		if dParent.SpaceID != dstSpaceID {
			models.WriteError(w, http.StatusBadRequest, "SPACE_MISMATCH", "target_parent_id does not belong to target_space_id")
			return
		}
		dstEffPerm = dCapab.EffectiveRole
	} else {
		dCapab, _, err := h.Perm.CheckSpace(r.Context(), u.ID, dstSpaceID)
		if err != nil {
			writePermError(w, err)
			return
		}
		if !dCapab.CanWrite {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Destination space is not writable")
			return
		}
		dstEffPerm = dCapab.EffectiveRole
	}

	desiredName := srcNode.Name
	if req.Name != nil {
		validated, err := validateNodeName(*req.Name)
		if err != nil {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", err.Error())
			return
		}
		desiredName = validated
	}

	type srcItem struct {
		ID               uuid.UUID
		ParentID         *uuid.UUID
		Name             string
		IsFolder         bool
		MimeType         string
		SizeBytes        int64
		Sha256           *string
		CurrentVersionID *uuid.UUID
		StorageKey       *string
	}

	rows, err := h.Pool.Query(r.Context(), `
		WITH RECURSIVE sub AS (
			SELECT id, parent_id, name, is_folder, mime_type, size_bytes, sha256, current_version_id, 0 AS depth
			FROM nodes WHERE id = $1 AND trashed_at IS NULL AND scan_status != 'infected'
			UNION ALL
			SELECT c.id, c.parent_id, c.name, c.is_folder, c.mime_type, c.size_bytes, c.sha256, c.current_version_id, s.depth + 1
			FROM nodes c JOIN sub s ON c.parent_id = s.id
			WHERE c.trashed_at IS NULL AND c.scan_status != 'infected'
		)
		SELECT sub.id, sub.parent_id, sub.name, sub.is_folder, sub.mime_type, sub.size_bytes, sub.sha256, sub.current_version_id, nv.storage_key
		FROM sub
		LEFT JOIN node_versions nv ON nv.id = sub.current_version_id
		ORDER BY sub.depth ASC
	`, srcNode.ID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to read source subtree")
		return
	}
	var srcItems []srcItem
	var totalBytes int64
	for rows.Next() {
		var it srcItem
		if err := rows.Scan(&it.ID, &it.ParentID, &it.Name, &it.IsFolder, &it.MimeType, &it.SizeBytes, &it.Sha256, &it.CurrentVersionID, &it.StorageKey); err != nil {
			rows.Close()
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan subtree item")
			return
		}
		if !it.IsFolder {
			totalBytes += it.SizeBytes
		}
		srcItems = append(srcItems, it)
	}
	rows.Close()

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start copy transaction")
		return
	}
	defer tx.Rollback(r.Context())

	var userQuota *int64
	var userUsed int64
	if err := tx.QueryRow(r.Context(), `SELECT storage_quota_bytes, storage_used_bytes FROM users WHERE id = $1 FOR UPDATE`, u.ID).
		Scan(&userQuota, &userUsed); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to check user quota")
		return
	}
	if userQuota != nil && *userQuota > 0 && userUsed+totalBytes > *userQuota {
		models.WriteError(w, http.StatusRequestEntityTooLarge, "QUOTA_EXCEEDED", "User storage quota exceeded")
		return
	}

	var spaceQuota *int64
	var spaceUsed int64
	if err := tx.QueryRow(r.Context(), `SELECT storage_quota_bytes, storage_used_bytes FROM spaces WHERE id = $1 FOR UPDATE`, dstSpaceID).
		Scan(&spaceQuota, &spaceUsed); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to check space quota")
		return
	}
	if spaceQuota != nil && *spaceQuota > 0 && spaceUsed+totalBytes > *spaceQuota {
		models.WriteError(w, http.StatusRequestEntityTooLarge, "QUOTA_EXCEEDED", "Space storage quota exceeded")
		return
	}

	rootName, err := jobs.ResolveUniqueNameTx(r.Context(), tx, dstSpaceID, dstParentID, desiredName)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to resolve destination name")
		return
	}
	dstSpaceRoot, err := storage.ResolveSpaceRoot(r.Context(), tx, dstSpaceID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to resolve destination space path")
		return
	}
	dstParentSegs, err := storage.ResolveParentSegments(r.Context(), tx, dstParentID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to resolve destination folder path")
		return
	}

	idMap := make(map[uuid.UUID]uuid.UUID, len(srcItems))
	segMap := make(map[uuid.UUID][]string, len(srcItems))
	var copiedKeys []string
	var createdFolderKeys []string
	var thumbJobs []struct{ nodeID, versionID uuid.UUID }
	var rootCreated permissions.NodeRecord

	cleanupBlobs := func() {
		for _, k := range copiedKeys {
			_ = h.Storage.DeleteBlob(k)
		}
		for i := len(createdFolderKeys) - 1; i >= 0; i-- {
			_ = h.Storage.RemoveEmptyDir(createdFolderKeys[i])
		}
	}

	for idx, it := range srcItems {
		newID := uuid.New()
		idMap[it.ID] = newID

		var newParent *uuid.UUID
		var segs []string
		nodeName := it.Name
		if idx == 0 {
			newParent = dstParentID
			nodeName = rootName
			segs = append(append([]string(nil), dstParentSegs...), nodeName)
		} else if it.ParentID != nil {
			if mapped, ok := idMap[*it.ParentID]; ok {
				newParent = &mapped
			}
			segs = append(append([]string(nil), segMap[*it.ParentID]...), nodeName)
		} else {
			segs = []string{nodeName}
		}
		segMap[it.ID] = segs

		itemKey, kErr := storage.ActiveNodeStorageKey(dstSpaceRoot, segs)
		if kErr != nil {
			cleanupBlobs()
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "Invalid destination path")
			return
		}

		if it.IsFolder {
			if mkErr := h.Storage.EnsureDir(itemKey); mkErr != nil {
				cleanupBlobs()
				models.WriteError(w, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to create copied folder")
				return
			}
			createdFolderKeys = append(createdFolderKeys, itemKey)
		}

		thumbStatus := "none"
		var newVerID *uuid.UUID
		if !it.IsFolder && it.StorageKey != nil {
			vid := uuid.New()
			newVerID = &vid
			if err := h.Storage.CopyBlobToKey(*it.StorageKey, itemKey); err != nil {
				cleanupBlobs()
				models.WriteError(w, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to copy file blob")
				return
			}
			copiedKeys = append(copiedKeys, itemKey)
			if jobs.IsPreviewableMime(it.MimeType) {
				thumbStatus = "pending"
				thumbJobs = append(thumbJobs, struct{ nodeID, versionID uuid.UUID }{newID, vid})
			}
		}

		var inserted permissions.NodeRecord
		err := tx.QueryRow(r.Context(), `
			INSERT INTO nodes (id, space_id, parent_id, name, is_folder, mime_type, size_bytes, sha256, thumbnail_status, created_by)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
			RETURNING id, space_id, parent_id, name, is_folder, mime_type, size_bytes,
			          sha256, current_version_id, thumbnail_status, scan_status, quarantined_at, created_by,
			          trashed_at, trashed_by, original_parent_id, original_path,
			          created_at, updated_at
		`, newID, dstSpaceID, newParent, nodeName, it.IsFolder, it.MimeType, it.SizeBytes, it.Sha256, thumbStatus, u.ID).Scan(
			&inserted.ID, &inserted.SpaceID, &inserted.ParentID, &inserted.Name, &inserted.IsFolder, &inserted.MimeType, &inserted.SizeBytes,
			&inserted.Sha256, &inserted.CurrentVersionID, &inserted.ThumbnailStatus, &inserted.ScanStatus, &inserted.QuarantinedAt, &inserted.CreatedBy,
			&inserted.TrashedAt, &inserted.TrashedBy, &inserted.OriginalParentID, &inserted.OriginalPath,
			&inserted.CreatedAt, &inserted.UpdatedAt,
		)
		if err != nil {
			cleanupBlobs()
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to insert copied node")
			return
		}

		if newVerID != nil {
			shaVal := ""
			if it.Sha256 != nil {
				shaVal = *it.Sha256
			}
			if _, err := tx.Exec(r.Context(), `
				INSERT INTO node_versions (id, node_id, version_number, size_bytes, sha256, storage_key, created_by)
				VALUES ($1, $2, 1, $3, $4, $5, $6)
			`, *newVerID, newID, it.SizeBytes, shaVal, itemKey, u.ID); err != nil {
				cleanupBlobs()
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to create copied node version")
				return
			}
			if _, err := tx.Exec(r.Context(), `UPDATE nodes SET current_version_id = $2 WHERE id = $1`, newID, *newVerID); err != nil {
				cleanupBlobs()
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to link copied version")
				return
			}
			inserted.CurrentVersionID = newVerID
		}

		if idx == 0 {
			rootCreated = inserted
		}
	}

	if totalBytes > 0 {
		_, _ = tx.Exec(r.Context(), `UPDATE users SET storage_used_bytes = storage_used_bytes + $2, updated_at = NOW() WHERE id = $1`, u.ID, totalBytes)
		_, _ = tx.Exec(r.Context(), `UPDATE spaces SET storage_used_bytes = storage_used_bytes + $2, updated_at = NOW() WHERE id = $1`, dstSpaceID, totalBytes)
	}

	h.logActivity(r.Context(), tx, &dstSpaceID, &rootCreated.ID, &u.ID, "node.copied", map[string]any{"source_id": srcNode.ID.String(), "name": rootCreated.Name})
	if err := tx.Commit(r.Context()); err != nil {
		cleanupBlobs()
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit copy")
		return
	}

	for _, tj := range thumbJobs {
		_ = h.Jobs.EnqueueThumbnail(r.Context(), tj.nodeID, tj.versionID)
	}
	h.publishNodeEvent(r.Context(), "node.created", rootCreated.SpaceID, rootCreated.ID, rootCreated.ParentID, &rootCreated.IsFolder, rootCreated.Name, nil)
	models.WriteJSON(w, http.StatusCreated, nodeRecordToModel(rootCreated, false, dstEffPerm, nil))
}

func (h *Handler) StarNode(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	capab, _, err := h.Perm.CheckNode(r.Context(), u.ID, nodeID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanRead {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Read permission required")
		return
	}
	if _, err := h.Pool.Exec(r.Context(), `
		INSERT INTO user_stars (user_id, node_id) VALUES ($1, $2) ON CONFLICT DO NOTHING
	`, u.ID, nodeID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to star node")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) UnstarNode(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	if _, _, err := h.Perm.CheckNode(r.Context(), u.ID, nodeID); err != nil {
		writePermError(w, err)
		return
	}
	_, _ = h.Pool.Exec(r.Context(), `DELETE FROM user_stars WHERE user_id = $1 AND node_id = $2`, u.ID, nodeID)
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) BatchNodes(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.BatchNodesRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	if len(req.NodeIDs) == 0 || len(req.NodeIDs) > 500 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "node_ids must contain between 1 and 500 items")
		return
	}

	switch req.Action {
	case "move", "copy", "trash", "restore", "delete", "star", "unstar":
	default:
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "unsupported batch action")
		return
	}

	resp := models.BatchNodesResponse{
		SucceededIDs: make([]uuid.UUID, 0),
		Failed:       make([]models.BatchNodeFailure, 0),
	}

	for _, id := range req.NodeIDs {
		var opErr error
		switch req.Action {
		case "star":
			capab, _, err := h.Perm.CheckNode(r.Context(), u.ID, id)
			if err != nil {
				opErr = err
			} else if !capab.CanRead {
				opErr = permissions.ErrForbidden
			} else {
				_, opErr = h.Pool.Exec(r.Context(), `INSERT INTO user_stars (user_id, node_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, u.ID, id)
			}
		case "unstar":
			_, _, err := h.Perm.CheckNode(r.Context(), u.ID, id)
			if err != nil {
				opErr = err
			} else {
				_, opErr = h.Pool.Exec(r.Context(), `DELETE FROM user_stars WHERE user_id = $1 AND node_id = $2`, u.ID, id)
			}
		case "trash":
			capab, n, err := h.Perm.CheckNode(r.Context(), u.ID, id)
			if err != nil {
				opErr = err
			} else if !capab.CanDelete {
				opErr = permissions.ErrForbidden
			} else if n.TrashedAt == nil {
				opErr = h.trashNodeInternal(r.Context(), u.ID, n)
			}
		case "delete":
			capab, n, err := h.Perm.CheckNode(r.Context(), u.ID, id)
			if err != nil {
				opErr = err
			} else if !capab.CanPurge {
				opErr = permissions.ErrForbidden
			} else {
				opErr = h.purgeSubtree(r.Context(), n.SpaceID, n.ID, &u.ID)
			}
		case "restore":
			_, opErr = h.restoreNodeInternal(r.Context(), u.ID, id)
		case "move":
			opErr = h.batchMoveOne(r.Context(), u.ID, id, req.TargetSpaceID, req.TargetParentID)
		case "copy":
			opErr = h.batchCopyOne(r.Context(), u.ID, id, req.TargetSpaceID, req.TargetParentID)
		}

		if opErr != nil {
			code := "FAILED"
			if errors.Is(opErr, permissions.ErrNotFound) {
				code = "NOT_FOUND"
			} else if errors.Is(opErr, permissions.ErrForbidden) {
				code = "FORBIDDEN"
			}
			resp.Failed = append(resp.Failed, models.BatchNodeFailure{
				NodeID:  id,
				Code:    code,
				Message: opErr.Error(),
			})
		} else {
			resp.SucceededIDs = append(resp.SucceededIDs, id)
		}
	}

	if (req.Action == "trash" || req.Action == "delete") && len(resp.SucceededIDs) >= 5 {
		h.emitAudit(r.Context(), r, security.SeverityHigh, security.EventMassDelete, &u.ID, "batch:"+req.Action, map[string]any{
			"action": req.Action,
			"count":  len(resp.SucceededIDs),
		})
	}

	models.WriteJSON(w, http.StatusOK, resp)
}

func (h *Handler) batchMoveOne(ctx context.Context, userID, nodeID uuid.UUID, targetSpace *uuid.UUID, targetParent models.Optional[uuid.UUID]) error {
	capab, node, err := h.Perm.CheckNode(ctx, userID, nodeID)
	if err != nil {
		return err
	}
	if !capab.CanWrite || node.TrashedAt != nil {
		return permissions.ErrForbidden
	}
	if capab.ViaNodeShare && capab.ShareRootID != nil && *capab.ShareRootID == node.ID {
		return permissions.ErrForbidden
	}

	dstSpace := node.SpaceID
	if targetSpace != nil {
		dstSpace = *targetSpace
	}
	var dstParent *uuid.UUID
	if targetParent.Set {
		if targetParent.Valid {
			v := targetParent.Value
			dstParent = &v
		}
	} else {
		dstParent = node.ParentID
	}

	if dstParent != nil {
		if node.IsFolder {
			desc, err := h.Perm.IsDescendantOrSelf(ctx, node.ID, *dstParent)
			if err != nil {
				return err
			}
			if desc {
				return errors.New("cannot move folder into descendant")
			}
		}
		tCapab, tParent, err := h.Perm.CheckNode(ctx, userID, *dstParent)
		if err != nil {
			return err
		}
		if !tCapab.CanWrite || !tParent.IsFolder || tParent.TrashedAt != nil || tParent.SpaceID != dstSpace {
			return permissions.ErrForbidden
		}
	} else {
		tCapab, _, err := h.Perm.CheckSpace(ctx, userID, dstSpace)
		if err != nil {
			return err
		}
		if !tCapab.CanWrite {
			return permissions.ErrForbidden
		}
	}

	if dstSpace == node.SpaceID && equalUUIDPtr(dstParent, node.ParentID) {
		return nil
	}

	var oldFolderKeys []string
	if node.IsFolder {
		oldFolderKeys, _ = storage.CollectActiveFolderKeys(ctx, h.Pool, node.ID)
	}

	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)

	if dstSpace != node.SpaceID {
		if !capab.CanDelete {
			return permissions.ErrForbidden
		}
		var subtreeBytes int64
		_ = tx.QueryRow(ctx, `
			WITH RECURSIVE sub AS (SELECT id FROM nodes WHERE id = $1 UNION ALL SELECT c.id FROM nodes c JOIN sub s ON c.parent_id = s.id)
			SELECT COALESCE(SUM(nv.size_bytes), 0) FROM node_versions nv JOIN sub ON sub.id = nv.node_id
		`, node.ID).Scan(&subtreeBytes)
		var dstQuota *int64
		var dstUsed int64
		if err := tx.QueryRow(ctx, `SELECT storage_quota_bytes, storage_used_bytes FROM spaces WHERE id = $1 FOR UPDATE`, dstSpace).Scan(&dstQuota, &dstUsed); err != nil {
			return err
		}
		if dstQuota != nil && *dstQuota > 0 && dstUsed+subtreeBytes > *dstQuota {
			return errors.New("target space storage quota exceeded")
		}
		if _, err := tx.Exec(ctx, `
			WITH RECURSIVE sub AS (SELECT id FROM nodes WHERE id = $1 UNION ALL SELECT c.id FROM nodes c JOIN sub s ON c.parent_id = s.id)
			UPDATE nodes SET space_id = $2, updated_at = NOW() WHERE id IN (SELECT id FROM sub)
		`, node.ID, dstSpace); err != nil {
			return err
		}
		if subtreeBytes > 0 {
			_, _ = tx.Exec(ctx, `UPDATE spaces SET storage_used_bytes = GREATEST(0, storage_used_bytes - $2) WHERE id = $1`, node.SpaceID, subtreeBytes)
			_, _ = tx.Exec(ctx, `UPDATE spaces SET storage_used_bytes = storage_used_bytes + $2 WHERE id = $1`, dstSpace, subtreeBytes)
		}
	}

	if _, err := tx.Exec(ctx, `UPDATE nodes SET parent_id = $2, updated_at = NOW() WHERE id = $1`, node.ID, dstParent); err != nil {
		return err
	}
	if err := storage.SyncActiveSubtree(ctx, tx, h.Storage, node.ID); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	for _, fk := range oldFolderKeys {
		_ = h.Storage.RemoveEmptyDir(fk)
	}
	return nil
}

func (h *Handler) trashNodeInternal(ctx context.Context, actorID uuid.UUID, node permissions.NodeRecord) error {
	origPath := buildNodePathString(ctx, h.Pool, node.ID)
	now := time.Now().UTC()

	var oldFolderKeys []string
	if node.IsFolder {
		oldFolderKeys, _ = storage.CollectActiveFolderKeys(ctx, h.Pool, node.ID)
	}

	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)

	if _, err := tx.Exec(ctx, `
		WITH RECURSIVE sub AS (
			SELECT id FROM nodes WHERE id = $1
			UNION ALL
			SELECT c.id FROM nodes c JOIN sub s ON c.parent_id = s.id WHERE c.trashed_at IS NULL
		)
		UPDATE nodes
		SET trashed_at = $2, trashed_by = $3, updated_at = $2
		WHERE id IN (SELECT id FROM sub)
	`, node.ID, now, actorID); err != nil {
		return err
	}

	if _, err := tx.Exec(ctx, `
		UPDATE nodes SET original_parent_id = $2, original_path = $3 WHERE id = $1
	`, node.ID, node.ParentID, origPath); err != nil {
		return err
	}

	if err := storage.MoveSubtreeToTrash(ctx, tx, h.Storage, node.ID); err != nil {
		return err
	}

	h.logActivity(ctx, tx, &node.SpaceID, &node.ID, &actorID, "node.trashed", map[string]any{"name": node.Name})
	if err := tx.Commit(ctx); err != nil {
		return err
	}

	for _, fk := range oldFolderKeys {
		_ = h.Storage.RemoveEmptyDir(fk)
	}
	h.publishNodeEvent(ctx, "node.updated", node.SpaceID, node.ID, node.ParentID, &node.IsFolder, node.Name, &now)
	return nil
}

func (h *Handler) batchCopyOne(ctx context.Context, userID, nodeID uuid.UUID, targetSpace *uuid.UUID, targetParent models.Optional[uuid.UUID]) error {
	capab, src, err := h.Perm.CheckNode(ctx, userID, nodeID)
	if err != nil {
		return err
	}
	if !capab.CanRead || src.TrashedAt != nil || src.ScanStatus == "infected" {
		return permissions.ErrForbidden
	}
	dstSpace := src.SpaceID
	if targetSpace != nil {
		dstSpace = *targetSpace
	}
	var dstParent *uuid.UUID
	if targetParent.Set {
		if targetParent.Valid {
			v := targetParent.Value
			dstParent = &v
		}
	} else {
		dstParent = src.ParentID
	}
	if dstParent != nil {
		tCapab, tParent, err := h.Perm.CheckNode(ctx, userID, *dstParent)
		if err != nil {
			return err
		}
		if !tCapab.CanWrite || !tParent.IsFolder || tParent.TrashedAt != nil || tParent.SpaceID != dstSpace {
			return permissions.ErrForbidden
		}
	} else {
		tCapab, _, err := h.Perm.CheckSpace(ctx, userID, dstSpace)
		if err != nil {
			return err
		}
		if !tCapab.CanWrite {
			return permissions.ErrForbidden
		}
	}
	if src.IsFolder {
		// Delegate simple non-conflicting subtree copy via internal helper
		if dstParent != nil {
			desc, err := h.Perm.IsDescendantOrSelf(ctx, src.ID, *dstParent)
			if err == nil && desc {
				return errors.New("cannot copy folder into descendant")
			}
		}
	}
	// Reuse CopyNode SQL/blob logic by executing a focused copy transaction
	return h.copySubtreeInternal(ctx, userID, src, dstSpace, dstParent)
}

func (h *Handler) copySubtreeInternal(ctx context.Context, userID uuid.UUID, src permissions.NodeRecord, dstSpaceID uuid.UUID, dstParentID *uuid.UUID) error {
	type srcItem struct {
		ID               uuid.UUID
		ParentID         *uuid.UUID
		Name             string
		IsFolder         bool
		MimeType         string
		SizeBytes        int64
		Sha256           *string
		StorageKey       *string
	}
	rows, err := h.Pool.Query(ctx, `
		WITH RECURSIVE sub AS (
			SELECT id, parent_id, name, is_folder, mime_type, size_bytes, sha256, current_version_id, 0 AS depth
			FROM nodes WHERE id = $1 AND trashed_at IS NULL AND scan_status != 'infected'
			UNION ALL
			SELECT c.id, c.parent_id, c.name, c.is_folder, c.mime_type, c.size_bytes, c.sha256, c.current_version_id, s.depth + 1
			FROM nodes c JOIN sub s ON c.parent_id = s.id WHERE c.trashed_at IS NULL AND c.scan_status != 'infected'
		)
		SELECT sub.id, sub.parent_id, sub.name, sub.is_folder, sub.mime_type, sub.size_bytes, sub.sha256, nv.storage_key
		FROM sub LEFT JOIN node_versions nv ON nv.id = sub.current_version_id ORDER BY sub.depth ASC
	`, src.ID)
	if err != nil {
		return err
	}
	var srcItems []srcItem
	var totalBytes int64
	for rows.Next() {
		var it srcItem
		if err := rows.Scan(&it.ID, &it.ParentID, &it.Name, &it.IsFolder, &it.MimeType, &it.SizeBytes, &it.Sha256, &it.StorageKey); err != nil {
			rows.Close()
			return err
		}
		if !it.IsFolder {
			totalBytes += it.SizeBytes
		}
		srcItems = append(srcItems, it)
	}
	rows.Close()

	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)

	var uQ, sQ *int64
	var uU, sU int64
	if err := tx.QueryRow(ctx, `SELECT storage_quota_bytes, storage_used_bytes FROM users WHERE id = $1 FOR UPDATE`, userID).Scan(&uQ, &uU); err != nil {
		return err
	}
	if uQ != nil && *uQ > 0 && uU+totalBytes > *uQ {
		return errors.New("user storage quota exceeded")
	}
	if err := tx.QueryRow(ctx, `SELECT storage_quota_bytes, storage_used_bytes FROM spaces WHERE id = $1 FOR UPDATE`, dstSpaceID).Scan(&sQ, &sU); err != nil {
		return err
	}
	if sQ != nil && *sQ > 0 && sU+totalBytes > *sQ {
		return errors.New("space storage quota exceeded")
	}

	rootName, err := jobs.ResolveUniqueNameTx(ctx, tx, dstSpaceID, dstParentID, src.Name)
	if err != nil {
		return err
	}
	dstSpaceRoot, err := storage.ResolveSpaceRoot(ctx, tx, dstSpaceID)
	if err != nil {
		return err
	}
	dstParentSegs, err := storage.ResolveParentSegments(ctx, tx, dstParentID)
	if err != nil {
		return err
	}

	idMap := make(map[uuid.UUID]uuid.UUID, len(srcItems))
	segMap := make(map[uuid.UUID][]string, len(srcItems))
	var copiedKeys []string
	var createdFolderKeys []string
	var thumbJobs []struct{ nodeID, versionID uuid.UUID }
	cleanup := func() {
		for _, k := range copiedKeys {
			_ = h.Storage.DeleteBlob(k)
		}
		for i := len(createdFolderKeys) - 1; i >= 0; i-- {
			_ = h.Storage.RemoveEmptyDir(createdFolderKeys[i])
		}
	}

	for idx, it := range srcItems {
		newID := uuid.New()
		idMap[it.ID] = newID
		var newParent *uuid.UUID
		var segs []string
		nodeName := it.Name
		if idx == 0 {
			newParent = dstParentID
			nodeName = rootName
			segs = append(append([]string(nil), dstParentSegs...), nodeName)
		} else if it.ParentID != nil {
			if m, ok := idMap[*it.ParentID]; ok {
				newParent = &m
			}
			segs = append(append([]string(nil), segMap[*it.ParentID]...), nodeName)
		} else {
			segs = []string{nodeName}
		}
		segMap[it.ID] = segs

		itemKey, kErr := storage.ActiveNodeStorageKey(dstSpaceRoot, segs)
		if kErr != nil {
			cleanup()
			return kErr
		}
		if it.IsFolder {
			if mkErr := h.Storage.EnsureDir(itemKey); mkErr != nil {
				cleanup()
				return mkErr
			}
			createdFolderKeys = append(createdFolderKeys, itemKey)
		}

		thumbStatus := "none"
		var newVerID *uuid.UUID
		if !it.IsFolder && it.StorageKey != nil {
			vid := uuid.New()
			newVerID = &vid
			if err := h.Storage.CopyBlobToKey(*it.StorageKey, itemKey); err != nil {
				cleanup()
				return err
			}
			copiedKeys = append(copiedKeys, itemKey)
			if jobs.IsPreviewableMime(it.MimeType) {
				thumbStatus = "pending"
				thumbJobs = append(thumbJobs, struct{ nodeID, versionID uuid.UUID }{newID, vid})
			}
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO nodes (id, space_id, parent_id, name, is_folder, mime_type, size_bytes, sha256, thumbnail_status, created_by)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
		`, newID, dstSpaceID, newParent, nodeName, it.IsFolder, it.MimeType, it.SizeBytes, it.Sha256, thumbStatus, userID); err != nil {
			cleanup()
			return err
		}
		if newVerID != nil {
			shaVal := ""
			if it.Sha256 != nil {
				shaVal = *it.Sha256
			}
			if _, err := tx.Exec(ctx, `
				INSERT INTO node_versions (id, node_id, version_number, size_bytes, sha256, storage_key, created_by)
				VALUES ($1, $2, 1, $3, $4, $5, $6)
			`, *newVerID, newID, it.SizeBytes, shaVal, itemKey, userID); err != nil {
				cleanup()
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE nodes SET current_version_id = $2 WHERE id = $1`, newID, *newVerID); err != nil {
				cleanup()
				return err
			}
		}
	}
	if totalBytes > 0 {
		_, _ = tx.Exec(ctx, `UPDATE users SET storage_used_bytes = storage_used_bytes + $2 WHERE id = $1`, userID, totalBytes)
		_, _ = tx.Exec(ctx, `UPDATE spaces SET storage_used_bytes = storage_used_bytes + $2 WHERE id = $1`, dstSpaceID, totalBytes)
	}
	if err := tx.Commit(ctx); err != nil {
		cleanup()
		return err
	}
	for _, tj := range thumbJobs {
		_ = h.Jobs.EnqueueThumbnail(ctx, tj.nodeID, tj.versionID)
	}
	return nil
}

func (h *Handler) RestoreTrashedNode(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	restored, err := h.restoreNodeInternal(r.Context(), u.ID, nodeID)
	if err != nil {
		writePermError(w, err)
		return
	}
	models.WriteJSON(w, http.StatusOK, restored)
}

func (h *Handler) restoreNodeInternal(ctx context.Context, userID, nodeID uuid.UUID) (models.Node, error) {
	capab, node, err := h.Perm.CheckNode(ctx, userID, nodeID)
	if err != nil {
		return models.Node{}, err
	}
	if !capab.CanDelete {
		return models.Node{}, permissions.ErrForbidden
	}
	if node.TrashedAt == nil {
		return nodeRecordToModel(node, h.isNodeStarred(ctx, userID, node.ID), capab.EffectiveRole, nil), nil
	}

	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		return models.Node{}, err
	}
	defer tx.Rollback(ctx)

	var restoreParent *uuid.UUID
	if node.OriginalParentID != nil {
		var parentActive bool
		_ = tx.QueryRow(ctx, `
			SELECT EXISTS(SELECT 1 FROM nodes WHERE id = $1 AND trashed_at IS NULL AND is_folder = TRUE)
		`, *node.OriginalParentID).Scan(&parentActive)
		if parentActive {
			restoreParent = node.OriginalParentID
		}
	}

	finalName, err := jobs.ResolveUniqueNameTx(ctx, tx, node.SpaceID, restoreParent, node.Name)
	if err != nil {
		return models.Node{}, err
	}

	// Restore root node and descendants that were trashed in the same batch (matching trashed_at).
	if _, err := tx.Exec(ctx, `
		WITH RECURSIVE sub AS (
			SELECT id FROM nodes WHERE id = $1
			UNION ALL
			SELECT c.id FROM nodes c JOIN sub s ON c.parent_id = s.id WHERE c.trashed_at = $2
		)
		UPDATE nodes
		SET trashed_at = NULL, trashed_by = NULL, updated_at = NOW()
		WHERE id IN (SELECT id FROM sub)
	`, node.ID, *node.TrashedAt); err != nil {
		return models.Node{}, err
	}

	var restored permissions.NodeRecord
	err = tx.QueryRow(ctx, `
		UPDATE nodes
		SET parent_id = $2, name = $3, original_parent_id = NULL, original_path = NULL, updated_at = NOW()
		WHERE id = $1
		RETURNING id, space_id, parent_id, name, is_folder, mime_type, size_bytes,
		          sha256, current_version_id, thumbnail_status, scan_status, quarantined_at, created_by,
		          trashed_at, trashed_by, original_parent_id, original_path,
		          created_at, updated_at
	`, node.ID, restoreParent, finalName).Scan(
		&restored.ID, &restored.SpaceID, &restored.ParentID, &restored.Name, &restored.IsFolder, &restored.MimeType, &restored.SizeBytes,
		&restored.Sha256, &restored.CurrentVersionID, &restored.ThumbnailStatus, &restored.ScanStatus, &restored.QuarantinedAt, &restored.CreatedBy,
		&restored.TrashedAt, &restored.TrashedBy, &restored.OriginalParentID, &restored.OriginalPath,
		&restored.CreatedAt, &restored.UpdatedAt,
	)
	if err != nil {
		return models.Node{}, err
	}

	if err := storage.SyncActiveSubtree(ctx, tx, h.Storage, restored.ID); err != nil {
		return models.Node{}, err
	}

	h.logActivity(ctx, tx, &restored.SpaceID, &restored.ID, &userID, "node.restored", map[string]any{"name": restored.Name})
	if err := tx.Commit(ctx); err != nil {
		return models.Node{}, err
	}

	h.publishNodeEvent(ctx, "node.updated", restored.SpaceID, restored.ID, restored.ParentID, &restored.IsFolder, restored.Name, nil)
	return nodeRecordToModel(restored, h.isNodeStarred(ctx, userID, restored.ID), capab.EffectiveRole, nil), nil
}

func (h *Handler) EmptyTrash(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	rawSpace := strings.TrimSpace(r.URL.Query().Get("space_id"))

	var spaceIDs []uuid.UUID
	if rawSpace != "" {
		sid, err := uuid.Parse(rawSpace)
		if err != nil {
			models.WriteError(w, http.StatusBadRequest, "INVALID_UUID", "invalid space_id")
			return
		}
		capab, _, err := h.Perm.CheckSpace(r.Context(), u.ID, sid)
		if err != nil {
			writePermError(w, err)
			return
		}
		if !capab.CanPurge {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Manager or owner role required to empty trash")
			return
		}
		spaceIDs = []uuid.UUID{sid}
	} else {
		rows, err := h.Pool.Query(r.Context(), `
			SELECT s.id FROM spaces s
			LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $1
			WHERE (s.type = 'personal' AND s.owner_id = $1)
			   OR (s.type = 'shared' AND sm.role = 'manager')
		`, u.ID)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to resolve purgeable spaces")
			return
		}
		for rows.Next() {
			var sid uuid.UUID
			if err := rows.Scan(&sid); err == nil {
				spaceIDs = append(spaceIDs, sid)
			}
		}
		rows.Close()
	}

	if len(spaceIDs) == 0 {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	type blobRef struct {
		nodeID     uuid.UUID
		versionID  uuid.UUID
		spaceID    uuid.UUID
		parentID   *uuid.UUID
		ownerID    uuid.UUID
		createdBy  *uuid.UUID
		sizeBytes  int64
		storageKey string
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	nRows, err := tx.Query(r.Context(), `
		SELECT id, space_id, parent_id FROM nodes
		WHERE space_id = ANY($1) AND trashed_at IS NOT NULL
	`, spaceIDs)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to enumerate trashed nodes")
		return
	}
	var nodeIDs []uuid.UUID
	type delEvt struct {
		id, spaceID uuid.UUID
		parentID    *uuid.UUID
	}
	var delEvents []delEvt
	for nRows.Next() {
		var d delEvt
		if err := nRows.Scan(&d.id, &d.spaceID, &d.parentID); err == nil {
			nodeIDs = append(nodeIDs, d.id)
			delEvents = append(delEvents, d)
		}
	}
	nRows.Close()

	if len(nodeIDs) == 0 {
		_ = tx.Commit(r.Context())
		w.WriteHeader(http.StatusNoContent)
		return
	}

	bRows, err := tx.Query(r.Context(), `
		SELECT nv.node_id, nv.id, n.space_id, s.owner_id, nv.created_by, nv.size_bytes, nv.storage_key
		FROM node_versions nv
		JOIN nodes n ON n.id = nv.node_id
		JOIN spaces s ON s.id = n.space_id
		WHERE nv.node_id = ANY($1)
	`, nodeIDs)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to collect trashed blobs")
		return
	}
	var blobs []blobRef
	spaceDeltas := make(map[uuid.UUID]int64)
	userDeltas := make(map[uuid.UUID]int64)
	for bRows.Next() {
		var b blobRef
		if err := bRows.Scan(&b.nodeID, &b.versionID, &b.spaceID, &b.ownerID, &b.createdBy, &b.sizeBytes, &b.storageKey); err == nil {
			blobs = append(blobs, b)
			spaceDeltas[b.spaceID] += b.sizeBytes
			payer := b.ownerID
			if b.createdBy != nil {
				payer = *b.createdBy
			}
			userDeltas[payer] += b.sizeBytes
		}
	}
	bRows.Close()

	if _, err := tx.Exec(r.Context(), `UPDATE nodes SET current_version_id = NULL WHERE id = ANY($1)`, nodeIDs); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to unlink trashed versions")
		return
	}
	if _, err := tx.Exec(r.Context(), `DELETE FROM nodes WHERE id = ANY($1)`, nodeIDs); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to delete trashed nodes")
		return
	}
	for sid, delta := range spaceDeltas {
		if delta > 0 {
			_, _ = tx.Exec(r.Context(), `UPDATE spaces SET storage_used_bytes = GREATEST(0, storage_used_bytes - $2) WHERE id = $1`, sid, delta)
		}
	}
	for uid, delta := range userDeltas {
		if delta > 0 {
			_, _ = tx.Exec(r.Context(), `UPDATE users SET storage_used_bytes = GREATEST(0, storage_used_bytes - $2) WHERE id = $1`, uid, delta)
		}
	}

	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit empty trash")
		return
	}

	for _, b := range blobs {
		_ = h.Storage.DeleteBlob(b.storageKey)
		_ = h.Storage.DeleteThumbnail(b.nodeID, b.versionID)
	}
	for _, ev := range delEvents {
		h.publishNodeEvent(r.Context(), "node.deleted", ev.spaceID, ev.id, ev.parentID, nil, "", nil)
	}
	h.emitAudit(r.Context(), r, security.SeverityHigh, security.EventMassDelete, &u.ID, "trash", map[string]any{
		"action":        "empty_trash",
		"deleted_count": len(nodeIDs),
	})
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) purgeSubtree(ctx context.Context, spaceID, rootID uuid.UUID, actorID *uuid.UUID) error {
	oldFolderKeys, _ := storage.CollectActiveFolderKeys(ctx, h.Pool, rootID)

	tx, err := h.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)

	nRows, err := tx.Query(ctx, `
		WITH RECURSIVE sub AS (
			SELECT id, parent_id FROM nodes WHERE id = $1
			UNION ALL
			SELECT c.id, c.parent_id FROM nodes c JOIN sub s ON c.parent_id = s.id
		)
		SELECT id, parent_id FROM sub
	`, rootID)
	if err != nil {
		return err
	}
	var nodeIDs []uuid.UUID
	type delEvt struct {
		id       uuid.UUID
		parentID *uuid.UUID
	}
	var eventsList []delEvt
	for nRows.Next() {
		var d delEvt
		if err := nRows.Scan(&d.id, &d.parentID); err == nil {
			nodeIDs = append(nodeIDs, d.id)
			eventsList = append(eventsList, d)
		}
	}
	nRows.Close()
	if len(nodeIDs) == 0 {
		return tx.Commit(ctx)
	}

	type blobRef struct {
		nodeID     uuid.UUID
		versionID  uuid.UUID
		ownerID    uuid.UUID
		createdBy  *uuid.UUID
		sizeBytes  int64
		storageKey string
	}
	bRows, err := tx.Query(ctx, `
		SELECT nv.node_id, nv.id, s.owner_id, nv.created_by, nv.size_bytes, nv.storage_key
		FROM node_versions nv
		JOIN nodes n ON n.id = nv.node_id
		JOIN spaces s ON s.id = n.space_id
		WHERE nv.node_id = ANY($1)
	`, nodeIDs)
	if err != nil {
		return err
	}
	var blobs []blobRef
	var spaceDelta int64
	userDeltas := make(map[uuid.UUID]int64)
	for bRows.Next() {
		var b blobRef
		if err := bRows.Scan(&b.nodeID, &b.versionID, &b.ownerID, &b.createdBy, &b.sizeBytes, &b.storageKey); err == nil {
			blobs = append(blobs, b)
			spaceDelta += b.sizeBytes
			payer := b.ownerID
			if b.createdBy != nil {
				payer = *b.createdBy
			}
			userDeltas[payer] += b.sizeBytes
		}
	}
	bRows.Close()

	if _, err := tx.Exec(ctx, `UPDATE nodes SET current_version_id = NULL WHERE id = ANY($1)`, nodeIDs); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM nodes WHERE id = ANY($1)`, nodeIDs); err != nil {
		return err
	}
	if spaceDelta > 0 {
		_, _ = tx.Exec(ctx, `UPDATE spaces SET storage_used_bytes = GREATEST(0, storage_used_bytes - $2) WHERE id = $1`, spaceID, spaceDelta)
	}
	for uid, delta := range userDeltas {
		if delta > 0 {
			_, _ = tx.Exec(ctx, `UPDATE users SET storage_used_bytes = GREATEST(0, storage_used_bytes - $2) WHERE id = $1`, uid, delta)
		}
	}
	h.logActivity(ctx, tx, &spaceID, nil, actorID, "node.purged", map[string]any{"root_id": rootID.String()})

	if err := tx.Commit(ctx); err != nil {
		return err
	}
	for _, b := range blobs {
		_ = h.Storage.DeleteBlob(b.storageKey)
		_ = h.Storage.DeleteThumbnail(b.nodeID, b.versionID)
	}
	for _, fk := range oldFolderKeys {
		_ = h.Storage.RemoveEmptyDir(fk)
	}
	for _, ev := range eventsList {
		h.publishNodeEvent(ctx, "node.deleted", spaceID, ev.id, ev.parentID, nil, "", nil)
	}
	return nil
}

func (h *Handler) ListNodeVersions(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	capab, n, err := h.Perm.CheckNode(r.Context(), u.ID, nodeID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanRead || n.IsFolder {
		models.WriteError(w, http.StatusBadRequest, "INVALID_NODE", "Version history is only available for readable files")
		return
	}

	rows, err := h.Pool.Query(r.Context(), `
		SELECT id, node_id, version_number, size_bytes, sha256, created_by, created_at
		FROM node_versions
		WHERE node_id = $1
		ORDER BY version_number DESC
	`, nodeID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load versions")
		return
	}
	defer rows.Close()

	items := make([]models.NodeVersion, 0)
	for rows.Next() {
		var v models.NodeVersion
		if err := rows.Scan(&v.ID, &v.NodeID, &v.VersionNumber, &v.SizeBytes, &v.Sha256, &v.CreatedBy, &v.CreatedAt); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan version")
			return
		}
		items = append(items, v)
	}
	models.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) RestoreNodeVersion(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	verID, ok := parseUUIDParam(w, r, "version_id")
	if !ok {
		return
	}

	capab, node, err := h.Perm.CheckNode(r.Context(), u.ID, nodeID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanWrite {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission required")
		return
	}
	if node.IsFolder || node.TrashedAt != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_NODE", "Cannot restore version on a folder or trashed item")
		return
	}

	var srcSize int64
	var srcSha, srcKey string
	err = h.Pool.QueryRow(r.Context(), `
		SELECT size_bytes, sha256, storage_key
		FROM node_versions WHERE id = $1 AND node_id = $2
	`, verID, nodeID).Scan(&srcSize, &srcSha, &srcKey)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Version not found")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load version")
		return
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	var uQ, sQ *int64
	var uU, sU int64
	if err := tx.QueryRow(r.Context(), `SELECT storage_quota_bytes, storage_used_bytes FROM users WHERE id = $1 FOR UPDATE`, u.ID).Scan(&uQ, &uU); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Quota check failed")
		return
	}
	if uQ != nil && *uQ > 0 && uU+srcSize > *uQ {
		models.WriteError(w, http.StatusRequestEntityTooLarge, "QUOTA_EXCEEDED", "User storage quota exceeded")
		return
	}
	if err := tx.QueryRow(ctxOrBg(r), `SELECT storage_quota_bytes, storage_used_bytes FROM spaces WHERE id = $1 FOR UPDATE`, node.SpaceID).Scan(&sQ, &sU); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Space quota check failed")
		return
	}
	if sQ != nil && *sQ > 0 && sU+srcSize > *sQ {
		models.WriteError(w, http.StatusRequestEntityTooLarge, "QUOTA_EXCEEDED", "Space storage quota exceeded")
		return
	}

	newKey, err := storage.ResolveNodeActiveKey(r.Context(), tx, node.SpaceID, node.ParentID, node.Name)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to resolve active node path")
		return
	}

	// Archive current version out of the active path into .versions/ before writing the restored version.
	var archivedFrom, archivedTo string
	if node.CurrentVersionID != nil {
		var curVerNum int
		var curKey string
		if cErr := tx.QueryRow(r.Context(), `SELECT version_number, storage_key FROM node_versions WHERE id = $1`, *node.CurrentVersionID).Scan(&curVerNum, &curKey); cErr == nil && curKey != "" {
			archKey := storage.ArchivedVersionStorageKey(node.SpaceID, node.ID, *node.CurrentVersionID, curVerNum, node.Name)
			if mvErr := h.Storage.MoveBlob(curKey, archKey); mvErr == nil {
				archivedFrom = curKey
				archivedTo = archKey
				if _, uErr := tx.Exec(r.Context(), `UPDATE node_versions SET storage_key = $2 WHERE id = $1`, *node.CurrentVersionID, archKey); uErr != nil {
					_ = h.Storage.MoveBlob(archKey, curKey)
					models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to archive current version key")
					return
				}
				if verID == *node.CurrentVersionID {
					srcKey = archKey
				}
			}
		}
	}

	revertArchived := func() {
		if archivedFrom != "" && archivedTo != "" {
			_ = h.Storage.MoveBlob(archivedTo, archivedFrom)
		}
	}

	newVerID := uuid.New()
	if err := h.Storage.CopyBlobToKey(srcKey, newKey); err != nil {
		revertArchived()
		models.WriteError(w, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to duplicate version blob")
		return
	}

	var maxVer int
	_ = tx.QueryRow(r.Context(), `SELECT COALESCE(MAX(version_number), 0) FROM node_versions WHERE node_id = $1`, node.ID).Scan(&maxVer)

	if _, err := tx.Exec(r.Context(), `
		INSERT INTO node_versions (id, node_id, version_number, size_bytes, sha256, storage_key, created_by)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
	`, newVerID, node.ID, maxVer+1, srcSize, srcSha, newKey, u.ID); err != nil {
		_ = h.Storage.DeleteBlob(newKey)
		revertArchived()
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to create restored version")
		return
	}

	thumbStatus := "none"
	if jobs.IsPreviewableMime(node.MimeType) {
		thumbStatus = "pending"
	}

	var updated permissions.NodeRecord
	err = tx.QueryRow(r.Context(), `
		UPDATE nodes
		SET current_version_id = $2, size_bytes = $3, sha256 = $4, thumbnail_status = $5, updated_at = NOW()
		WHERE id = $1
		RETURNING id, space_id, parent_id, name, is_folder, mime_type, size_bytes,
		          sha256, current_version_id, thumbnail_status, scan_status, quarantined_at, created_by,
		          trashed_at, trashed_by, original_parent_id, original_path,
		          created_at, updated_at
	`, node.ID, newVerID, srcSize, srcSha, thumbStatus).Scan(
		&updated.ID, &updated.SpaceID, &updated.ParentID, &updated.Name, &updated.IsFolder, &updated.MimeType, &updated.SizeBytes,
		&updated.Sha256, &updated.CurrentVersionID, &updated.ThumbnailStatus, &updated.ScanStatus, &updated.QuarantinedAt, &updated.CreatedBy,
		&updated.TrashedAt, &updated.TrashedBy, &updated.OriginalParentID, &updated.OriginalPath,
		&updated.CreatedAt, &updated.UpdatedAt,
	)
	if err != nil {
		_ = h.Storage.DeleteBlob(newKey)
		revertArchived()
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to update node version")
		return
	}

	if srcSize > 0 {
		_, _ = tx.Exec(r.Context(), `UPDATE users SET storage_used_bytes = storage_used_bytes + $2 WHERE id = $1`, u.ID, srcSize)
		_, _ = tx.Exec(r.Context(), `UPDATE spaces SET storage_used_bytes = storage_used_bytes + $2 WHERE id = $1`, node.SpaceID, srcSize)
	}
	h.logActivity(r.Context(), tx, &updated.SpaceID, &updated.ID, &u.ID, "node.version_restored", map[string]any{"version_number": maxVer + 1})

	if err := tx.Commit(r.Context()); err != nil {
		_ = h.Storage.DeleteBlob(newKey)
		revertArchived()
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit version restore")
		return
	}

	if thumbStatus == "pending" {
		_ = h.Jobs.EnqueueThumbnail(r.Context(), updated.ID, newVerID)
	}
	h.publishNodeEvent(r.Context(), "node.updated", updated.SpaceID, updated.ID, updated.ParentID, &updated.IsFolder, updated.Name, nil)
	models.WriteJSON(w, http.StatusOK, nodeRecordToModel(updated, h.isNodeStarred(r.Context(), u.ID, updated.ID), capab.EffectiveRole, nil))
}

func (h *Handler) DownloadNodeVersion(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	verID, ok := parseUUIDParam(w, r, "version_id")
	if !ok {
		return
	}
	capab, node, err := h.Perm.CheckNode(r.Context(), u.ID, nodeID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanRead || node.IsFolder {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Cannot download this resource")
		return
	}
	if node.ScanStatus == "infected" {
		models.WriteError(w, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection")
		return
	}

	var storageKey string
	var modTime time.Time
	err = h.Pool.QueryRow(r.Context(), `SELECT storage_key, created_at FROM node_versions WHERE id = $1 AND node_id = $2`, verID, nodeID).Scan(&storageKey, &modTime)
	if err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Version not found")
		return
	}

	diskPath, err := h.Storage.ResolveStorageKey(storageKey)
	if err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Version blob missing")
		return
	}
	inline := strings.EqualFold(r.URL.Query().Get("inline"), "true") || r.URL.Query().Get("inline") == "1"
	w.Header().Set("Cache-Control", "no-cache")
	if err := storage.ServeFileContent(w, r, diskPath, node.Name, node.MimeType, modTime, inline); err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "File content not found on disk")
	}
}

func (h *Handler) DownloadNode(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	capab, node, err := h.Perm.CheckNode(r.Context(), u.ID, nodeID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanRead {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Read permission required")
		return
	}
	if node.ScanStatus == "infected" {
		models.WriteError(w, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection")
		return
	}
	if node.IsFolder || node.CurrentVersionID == nil {
		models.WriteError(w, http.StatusBadRequest, "CANNOT_DOWNLOAD_FOLDER", "Use POST /nodes/download-zip for folders")
		return
	}

	var storageKey string
	err = h.Pool.QueryRow(r.Context(), `SELECT storage_key FROM node_versions WHERE id = $1`, *node.CurrentVersionID).Scan(&storageKey)
	if err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "File version not found")
		return
	}
	diskPath, err := h.Storage.ResolveStorageKey(storageKey)
	if err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "File blob not found")
		return
	}
	inline := strings.EqualFold(r.URL.Query().Get("inline"), "true") || r.URL.Query().Get("inline") == "1"
	w.Header().Set("Cache-Control", "no-cache")
	if err := storage.ServeFileContent(w, r, diskPath, node.Name, node.MimeType, node.UpdatedAt, inline); err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "File not found on disk")
	}
}

func (h *Handler) GetNodeThumbnail(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	capab, node, err := h.Perm.CheckNode(r.Context(), u.ID, nodeID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanRead || node.CurrentVersionID == nil || node.ThumbnailStatus != "ready" {
		models.WriteError(w, http.StatusNotFound, "THUMBNAIL_NOT_FOUND", "Thumbnail is not available")
		return
	}
	if node.ScanStatus == "infected" {
		models.WriteError(w, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection")
		return
	}
	thumbPath, err := h.Storage.ThumbnailPath(node.ID, *node.CurrentVersionID)
	if err != nil {
		models.WriteError(w, http.StatusNotFound, "THUMBNAIL_NOT_FOUND", "Thumbnail path invalid")
		return
	}
	if strings.TrimSpace(r.URL.Query().Get("v")) != "" {
		w.Header().Set("Cache-Control", "private, max-age=604800, immutable")
	} else {
		w.Header().Set("Cache-Control", "private, max-age=86400")
	}
	if err := storage.ServeFileContent(w, r, thumbPath, node.ID.String()+".webp", "image/webp", node.UpdatedAt, true); err != nil {
		models.WriteError(w, http.StatusNotFound, "THUMBNAIL_NOT_FOUND", "Thumbnail file not found")
	}
}

func (h *Handler) DownloadNodesZip(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.DownloadZipRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	if len(req.NodeIDs) == 0 || len(req.NodeIDs) > 500 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "node_ids must contain 1..500 UUIDs")
		return
	}

	var entries []storage.ZipEntry
	for _, id := range req.NodeIDs {
		capab, node, err := h.Perm.CheckNode(r.Context(), u.ID, id)
		if err != nil {
			writePermError(w, err)
			return
		}
		if !capab.CanRead || node.TrashedAt != nil {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Cannot access requested node")
			return
		}
		if node.ScanStatus == "infected" {
			models.WriteError(w, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection")
			return
		}
		nodeEntries, err := h.collectZipEntries(r.Context(), node, "")
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "ZIP_ERROR", "Failed to collect files for ZIP")
			return
		}
		entries = append(entries, nodeEntries...)
	}

	_ = storage.StreamZIP(w, req.ArchiveName, entries)
}

func (h *Handler) collectZipEntries(ctx context.Context, root permissions.NodeRecord, basePrefix string) ([]storage.ZipEntry, error) {
	rows, err := h.Pool.Query(ctx, `
		WITH RECURSIVE tree AS (
			SELECT id, parent_id, name, is_folder, current_version_id, updated_at,
			       CASE WHEN $2 = '' THEN name ELSE $2 || '/' || name END AS rel_path
			FROM nodes
			WHERE id = $1 AND trashed_at IS NULL AND scan_status != 'infected'
			UNION ALL
			SELECT c.id, c.parent_id, c.name, c.is_folder, c.current_version_id, c.updated_at,
			       t.rel_path || '/' || c.name
			FROM nodes c
			JOIN tree t ON c.parent_id = t.id
			WHERE c.trashed_at IS NULL AND c.scan_status != 'infected'
		)
		SELECT t.is_folder, t.rel_path, t.updated_at, nv.storage_key
		FROM tree t
		LEFT JOIN node_versions nv ON nv.id = t.current_version_id
		ORDER BY t.rel_path ASC
	`, root.ID, strings.Trim(basePrefix, "/"))
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var entries []storage.ZipEntry
	for rows.Next() {
		var isFolder bool
		var relPath string
		var modTime time.Time
		var storageKey *string
		if err := rows.Scan(&isFolder, &relPath, &modTime, &storageKey); err != nil {
			return nil, err
		}
		if isFolder {
			entries = append(entries, storage.ZipEntry{ArchivePath: relPath + "/", ModTime: modTime})
			continue
		}
		if storageKey == nil {
			continue
		}
		diskPath, err := h.Storage.ResolveStorageKey(*storageKey)
		if err != nil {
			continue
		}
		entries = append(entries, storage.ZipEntry{
			ArchivePath: relPath,
			DiskPath:    diskPath,
			ModTime:     modTime,
		})
	}
	return entries, rows.Err()
}

func (h *Handler) SearchNodes(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	q := r.URL.Query()
	rawQueryText := strings.TrimSpace(q.Get("q"))
	parsed := parseSearchQuery(rawQueryText)
	queryText := parsed.Text

	typeFilter := strings.TrimSpace(q.Get("type"))
	if typeFilter == "" || typeFilter == "all" {
		if parsed.TypeFilter != "" {
			typeFilter = parsed.TypeFilter
		} else {
			typeFilter = "all"
		}
	}
	limit, offset := parsePagination(r, 50, 200)

	var spaceFilter, ownerFilter, tagIDFilter *uuid.UUID
	if raw := strings.TrimSpace(q.Get("space_id")); raw != "" {
		id, err := uuid.Parse(raw)
		if err != nil {
			models.WriteError(w, http.StatusBadRequest, "INVALID_UUID", "invalid space_id")
			return
		}
		spaceFilter = &id
	}
	if raw := strings.TrimSpace(q.Get("owner_id")); raw != "" {
		id, err := uuid.Parse(raw)
		if err != nil {
			models.WriteError(w, http.StatusBadRequest, "INVALID_UUID", "invalid owner_id")
			return
		}
		ownerFilter = &id
	}
	if raw := strings.TrimSpace(q.Get("tag_id")); raw != "" {
		id, err := uuid.Parse(raw)
		if err != nil {
			models.WriteError(w, http.StatusBadRequest, "INVALID_UUID", "invalid tag_id")
			return
		}
		tagIDFilter = &id
	}
	fromTime := parsed.From
	if raw := strings.TrimSpace(q.Get("from")); raw != "" {
		t, err := time.Parse(time.RFC3339, raw)
		if err != nil {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "invalid from RFC3339 timestamp")
			return
		}
		fromTime = &t
	}
	toTime := parsed.To
	if raw := strings.TrimSpace(q.Get("to")); raw != "" {
		t, err := time.Parse(time.RFC3339, raw)
		if err != nil {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "invalid to RFC3339 timestamp")
			return
		}
		toTime = &t
	}

	typeSQL := buildTypeFilterSQL(typeFilter)
	if typeSQL == "" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "invalid type filter")
		return
	}

	escapedQuery := escapeLikePattern(queryText)
	hasExtFilters := tagIDFilter != nil || parsed.MinSize != nil || parsed.MaxSize != nil || parsed.Folder != "" || parsed.Tag != ""
	var searchSQL string
	var searchArgs []any
	if hasExtFilters {
		searchSQL, searchArgs = buildSearchNodesQueryEx(u.ID, queryText, escapedQuery, spaceFilter, ownerFilter, tagIDFilter, fromTime, toTime, parsed, typeSQL, limit, offset)
	} else {
		searchSQL, searchArgs = buildSearchNodesQuery(u.ID, queryText, escapedQuery, spaceFilter, ownerFilter, fromTime, toTime, typeSQL, limit, offset)
	}

	var total int64
	items := make([]models.Node, 0)

	if queryText != "" {
		tx, err := h.Pool.BeginTx(r.Context(), pgx.TxOptions{AccessMode: pgx.ReadOnly})
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Search transaction failed")
			return
		}
		defer tx.Rollback(r.Context())

		if _, err := tx.Exec(r.Context(), `SELECT set_config('pg_trgm.similarity_threshold', '0.15', true)`); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to configure search threshold")
			return
		}

		rows, err := tx.Query(r.Context(), searchSQL, searchArgs...)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Search query failed")
			return
		}
		for rows.Next() {
			n, err := scanNodeRowWithRoleAndTotal(rows, &total)
			if err != nil {
				rows.Close()
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan search result")
				return
			}
			items = append(items, n)
		}
		rowsErr := rows.Err()
		rows.Close()
		if rowsErr != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Search iteration failed")
			return
		}
		if len(items) == 0 && offset > 0 {
			var countSQL string
			var countArgs []any
			if hasExtFilters {
				countSQL, countArgs = buildSearchNodesCountQueryEx(u.ID, queryText, escapedQuery, spaceFilter, ownerFilter, tagIDFilter, fromTime, toTime, parsed, typeSQL)
			} else {
				countSQL, countArgs = buildSearchNodesCountQuery(u.ID, queryText, escapedQuery, spaceFilter, ownerFilter, fromTime, toTime, typeSQL)
			}
			if err := tx.QueryRow(r.Context(), countSQL, countArgs...).Scan(&total); err != nil {
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Search count failed")
				return
			}
		}
		_ = tx.Commit(r.Context())
	} else {
		rows, err := h.Pool.Query(r.Context(), searchSQL, searchArgs...)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Search query failed")
			return
		}
		for rows.Next() {
			n, err := scanNodeRowWithRoleAndTotal(rows, &total)
			if err != nil {
				rows.Close()
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan search result")
				return
			}
			items = append(items, n)
		}
		rowsErr := rows.Err()
		rows.Close()
		if rowsErr != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Search iteration failed")
			return
		}
		if len(items) == 0 && offset > 0 {
			var countSQL string
			var countArgs []any
			if hasExtFilters {
				countSQL, countArgs = buildSearchNodesCountQueryEx(u.ID, queryText, escapedQuery, spaceFilter, ownerFilter, tagIDFilter, fromTime, toTime, parsed, typeSQL)
			} else {
				countSQL, countArgs = buildSearchNodesCountQuery(u.ID, queryText, escapedQuery, spaceFilter, ownerFilter, fromTime, toTime, typeSQL)
			}
			if err := h.Pool.QueryRow(r.Context(), countSQL, countArgs...).Scan(&total); err != nil {
				models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Search count failed")
				return
			}
		}
	}

	h.enrichNodesMetadata(r.Context(), u.ID, items)

	bcCache := make(map[uuid.UUID][]models.BreadcrumbItem)
	for i := range items {
		if items[i].ParentID != nil {
			if cached, ok := bcCache[*items[i].ParentID]; ok {
				items[i].Breadcrumbs = cached
			} else if bc, bcErr := h.loadNodeBreadcrumbs(r.Context(), *items[i].ParentID, nil); bcErr == nil {
				bcCache[*items[i].ParentID] = bc
				items[i].Breadcrumbs = bc
			}
		}
	}

	models.WriteJSON(w, http.StatusOK, models.NodeListResponse{
		Items: items,
		Pagination: models.PaginationMeta{
			Total:  total,
			Limit:  limit,
			Offset: offset,
		},
	})
}

const sharedBestCTE = `
	WITH RECURSIVE shared_tree AS (
		SELECT n.id, ns.permission, 0 AS depth
		FROM node_shares ns
		JOIN nodes n ON n.id = ns.node_id
		WHERE ns.shared_with_user_id = $1 AND n.trashed_at IS NULL AND n.is_vault = FALSE
		UNION ALL
		SELECT c.id, st.permission, st.depth + 1
		FROM nodes c
		JOIN shared_tree st ON c.parent_id = st.id
		WHERE c.trashed_at IS NULL AND c.is_vault = FALSE
	),
	shared_best AS (
		SELECT DISTINCT ON (id) id, permission
		FROM shared_tree
		ORDER BY id, CASE WHEN permission = 'editor' THEN 0 ELSE 1 END, depth ASC
	)
`

func buildListNodesFilesQuery(orderClause string) string {
	return fmt.Sprintf(`
		SELECT n.id, n.space_id, n.parent_id, n.name, n.is_folder, n.mime_type, n.size_bytes,
		       n.sha256, n.current_version_id, n.thumbnail_status, n.scan_status, n.quarantined_at, n.created_by,
		       (us.user_id IS NOT NULL) AS is_starred,
		       n.trashed_at, n.trashed_by, n.original_parent_id, n.original_path,
		       n.created_at, n.updated_at,
		       COUNT(*) OVER() AS total_count
		FROM nodes n
		LEFT JOIN user_stars us ON us.node_id = n.id AND us.user_id = $3
		WHERE n.space_id = $1
		  AND COALESCE(n.parent_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE($2::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
		  AND n.trashed_at IS NULL
		  AND n.is_vault = FALSE
		ORDER BY %s
		LIMIT $4 OFFSET $5
	`, orderClause)
}

func buildListStarredNodesQuery(orderClause string) string {
	return sharedBestCTE + fmt.Sprintf(`
		SELECT n.id, n.space_id, n.parent_id, n.name, n.is_folder, n.mime_type, n.size_bytes,
		       n.sha256, n.current_version_id, n.thumbnail_status, n.scan_status, n.quarantined_at, n.created_by,
		       TRUE AS is_starred,
		       CASE
		         WHEN s.type = 'personal' AND s.owner_id = $1 THEN 'manager'
		         WHEN sm.role IS NOT NULL THEN sm.role
		         ELSE COALESCE(sb.permission, 'viewer')
		       END,
		       n.trashed_at, n.trashed_by, n.original_parent_id, n.original_path,
		       n.created_at, n.updated_at,
		       COUNT(*) OVER() AS total_count
		FROM user_stars us
		JOIN nodes n ON n.id = us.node_id
		JOIN spaces s ON s.id = n.space_id
		LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $1
		LEFT JOIN shared_best sb ON sb.id = n.id
		WHERE us.user_id = $1 AND n.trashed_at IS NULL AND n.is_vault = FALSE
		  AND ($2::uuid IS NULL OR n.space_id = $2::uuid)
		  AND (
		    (s.type = 'personal' AND s.owner_id = $1)
		    OR (s.type = 'shared' AND sm.user_id IS NOT NULL)
		    OR sb.id IS NOT NULL
		  )
		ORDER BY %s
		LIMIT $3 OFFSET $4
	`, orderClause)
}

func buildSearchWhereClause(queryText, escapedQuery string, spaceFilter, ownerFilter, tagIDFilter *uuid.UUID, fromTime, toTime *time.Time, parsed parsedSearchQuery, typeSQL string, args *[]any) string {
	nextArg := func(v any) string {
		*args = append(*args, v)
		return fmt.Sprintf("$%d", len(*args))
	}

	conds := []string{
		"n.trashed_at IS NULL",
		"n.is_vault = FALSE",
		`((s.type = 'personal' AND s.owner_id = $1) OR (s.type = 'shared' AND sm.user_id IS NOT NULL) OR sb.id IS NOT NULL)`,
		typeSQL,
	}

	if spaceFilter != nil {
		p := nextArg(*spaceFilter)
		conds = append(conds, fmt.Sprintf("n.space_id = %s::uuid", p))
	}
	if ownerFilter != nil {
		p := nextArg(*ownerFilter)
		conds = append(conds, fmt.Sprintf("n.created_by = %s::uuid", p))
	}
	if fromTime != nil {
		p := nextArg(*fromTime)
		conds = append(conds, fmt.Sprintf("n.updated_at >= %s::timestamptz", p))
	}
	if toTime != nil {
		p := nextArg(*toTime)
		conds = append(conds, fmt.Sprintf("n.updated_at <= %s::timestamptz", p))
	}
	if parsed.MinSize != nil {
		p := nextArg(*parsed.MinSize)
		conds = append(conds, fmt.Sprintf("n.is_folder = FALSE AND n.size_bytes >= %s::bigint", p))
	}
	if parsed.MaxSize != nil {
		p := nextArg(*parsed.MaxSize)
		conds = append(conds, fmt.Sprintf("n.is_folder = FALSE AND n.size_bytes <= %s::bigint", p))
	}
	if parsed.Folder != "" {
		p := nextArg(escapeLikePattern(parsed.Folder))
		conds = append(conds, fmt.Sprintf("EXISTS (SELECT 1 FROM nodes pf WHERE pf.id = n.parent_id AND pf.name ILIKE '%%' || %s || '%%' ESCAPE '\\')", p))
	}
	if tagIDFilter != nil {
		p := nextArg(*tagIDFilter)
		conds = append(conds, fmt.Sprintf("EXISTS (SELECT 1 FROM node_tags nt JOIN tags t ON t.id = nt.tag_id WHERE nt.node_id = n.id AND t.id = %s::uuid AND t.user_id = $1)", p))
	}
	if parsed.Tag != "" {
		p := nextArg(escapeLikePattern(parsed.Tag))
		conds = append(conds, fmt.Sprintf("EXISTS (SELECT 1 FROM node_tags nt JOIN tags t ON t.id = nt.tag_id WHERE nt.node_id = n.id AND t.user_id = $1 AND t.name ILIKE '%%' || %s || '%%' ESCAPE '\\')", p))
	}
	if queryText != "" {
		pq := nextArg(queryText)
		pe := nextArg(escapedQuery)
		conds = append(conds, fmt.Sprintf("(n.name ILIKE '%%' || %s || '%%' ESCAPE '\\' OR n.name %% %s OR (n.search_content IS NOT NULL AND n.search_content @@ plainto_tsquery('spanish', %s)))", pe, pq, pq))
	}

	return strings.Join(conds, "\n\t\t  AND ")
}

func buildSearchNodesQuery(userID uuid.UUID, queryText, escapedQuery string, spaceFilter, ownerFilter *uuid.UUID, fromTime, toTime *time.Time, typeSQL string, limit, offset int) (string, []any) {
	if queryText == "" {
		sqlStr := sharedBestCTE + fmt.Sprintf(`
			SELECT n.id, n.space_id, n.parent_id, n.name, n.is_folder, n.mime_type, n.size_bytes,
			       n.sha256, n.current_version_id, n.thumbnail_status, n.scan_status, n.quarantined_at, n.created_by,
			       (us.user_id IS NOT NULL) AS is_starred,
			       CASE
			         WHEN s.type = 'personal' AND s.owner_id = $1 THEN 'manager'
			         WHEN sm.role IS NOT NULL THEN sm.role
			         ELSE COALESCE(sb.permission, 'viewer')
			       END,
			       n.trashed_at, n.trashed_by, n.original_parent_id, n.original_path,
			       n.created_at, n.updated_at,
			       COUNT(*) OVER() AS total_count
			FROM nodes n
			JOIN spaces s ON s.id = n.space_id
			LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $1
			LEFT JOIN user_stars us ON us.node_id = n.id AND us.user_id = $1
			LEFT JOIN shared_best sb ON sb.id = n.id
			WHERE n.trashed_at IS NULL AND n.is_vault = FALSE
			  AND (
			    (s.type = 'personal' AND s.owner_id = $1)
			    OR (s.type = 'shared' AND sm.user_id IS NOT NULL)
			    OR sb.id IS NOT NULL
			  )
			  AND ($2::uuid IS NULL OR n.space_id = $2::uuid)
			  AND ($3::uuid IS NULL OR n.created_by = $3::uuid)
			  AND ($4::timestamptz IS NULL OR n.updated_at >= $4::timestamptz)
			  AND ($5::timestamptz IS NULL OR n.updated_at <= $5::timestamptz)
			  AND %s
			ORDER BY n.is_folder DESC, n.updated_at DESC
			LIMIT $6 OFFSET $7
		`, typeSQL)
		return sqlStr, []any{userID, spaceFilter, ownerFilter, fromTime, toTime, limit, offset}
	}

	sqlStr := sharedBestCTE + fmt.Sprintf(`
		SELECT n.id, n.space_id, n.parent_id, n.name, n.is_folder, n.mime_type, n.size_bytes,
		       n.sha256, n.current_version_id, n.thumbnail_status, n.scan_status, n.quarantined_at, n.created_by,
		       (us.user_id IS NOT NULL) AS is_starred,
		       CASE
		         WHEN s.type = 'personal' AND s.owner_id = $1 THEN 'manager'
		         WHEN sm.role IS NOT NULL THEN sm.role
		         ELSE COALESCE(sb.permission, 'viewer')
		       END,
		       n.trashed_at, n.trashed_by, n.original_parent_id, n.original_path,
		       n.created_at, n.updated_at,
		       COUNT(*) OVER() AS total_count
		FROM nodes n
		JOIN spaces s ON s.id = n.space_id
		LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $1
		LEFT JOIN user_stars us ON us.node_id = n.id AND us.user_id = $1
		LEFT JOIN shared_best sb ON sb.id = n.id
		WHERE n.trashed_at IS NULL AND n.is_vault = FALSE
		  AND (
		    (s.type = 'personal' AND s.owner_id = $1)
		    OR (s.type = 'shared' AND sm.user_id IS NOT NULL)
		    OR sb.id IS NOT NULL
		  )
		  AND (n.name ILIKE '%%' || $7 || '%%' ESCAPE '\' OR n.name %% $2 OR (n.search_content IS NOT NULL AND n.search_content @@ plainto_tsquery('spanish', $2)))
		  AND ($3::uuid IS NULL OR n.space_id = $3::uuid)
		  AND ($4::uuid IS NULL OR n.created_by = $4::uuid)
		  AND ($5::timestamptz IS NULL OR n.updated_at >= $5::timestamptz)
		  AND ($6::timestamptz IS NULL OR n.updated_at <= $6::timestamptz)
		  AND %s
		ORDER BY CASE WHEN n.name ILIKE '%%' || $7 || '%%' ESCAPE '\' THEN 2 ELSE 0 END + CASE WHEN n.search_content IS NOT NULL AND n.search_content @@ plainto_tsquery('spanish', $2) THEN 1 ELSE 0 END DESC, similarity(n.name, $2) DESC, n.is_folder DESC, n.updated_at DESC
		LIMIT $8 OFFSET $9
	`, typeSQL)
	return sqlStr, []any{userID, queryText, spaceFilter, ownerFilter, fromTime, toTime, escapedQuery, limit, offset}
}

func buildSearchNodesCountQuery(userID uuid.UUID, queryText, escapedQuery string, spaceFilter, ownerFilter *uuid.UUID, fromTime, toTime *time.Time, typeSQL string) (string, []any) {
	if queryText == "" {
		sqlStr := sharedBestCTE + fmt.Sprintf(`
			SELECT COUNT(*)
			FROM nodes n
			JOIN spaces s ON s.id = n.space_id
			LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $1
			LEFT JOIN shared_best sb ON sb.id = n.id
			WHERE n.trashed_at IS NULL AND n.is_vault = FALSE
			  AND (
			    (s.type = 'personal' AND s.owner_id = $1)
			    OR (s.type = 'shared' AND sm.user_id IS NOT NULL)
			    OR sb.id IS NOT NULL
			  )
			  AND ($2::uuid IS NULL OR n.space_id = $2::uuid)
			  AND ($3::uuid IS NULL OR n.created_by = $3::uuid)
			  AND ($4::timestamptz IS NULL OR n.updated_at >= $4::timestamptz)
			  AND ($5::timestamptz IS NULL OR n.updated_at <= $5::timestamptz)
			  AND %s
		`, typeSQL)
		return sqlStr, []any{userID, spaceFilter, ownerFilter, fromTime, toTime}
	}

	sqlStr := sharedBestCTE + fmt.Sprintf(`
		SELECT COUNT(*)
		FROM nodes n
		JOIN spaces s ON s.id = n.space_id
		LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $1
		LEFT JOIN shared_best sb ON sb.id = n.id
		WHERE n.trashed_at IS NULL AND n.is_vault = FALSE
		  AND (
		    (s.type = 'personal' AND s.owner_id = $1)
		    OR (s.type = 'shared' AND sm.user_id IS NOT NULL)
		    OR sb.id IS NOT NULL
		  )
		  AND (n.name ILIKE '%%' || $7 || '%%' ESCAPE '\' OR n.name %% $2 OR (n.search_content IS NOT NULL AND n.search_content @@ plainto_tsquery('spanish', $2)))
		  AND ($3::uuid IS NULL OR n.space_id = $3::uuid)
		  AND ($4::uuid IS NULL OR n.created_by = $4::uuid)
		  AND ($5::timestamptz IS NULL OR n.updated_at >= $5::timestamptz)
		  AND ($6::timestamptz IS NULL OR n.updated_at <= $6::timestamptz)
		  AND %s
	`, typeSQL)
	return sqlStr, []any{userID, queryText, spaceFilter, ownerFilter, fromTime, toTime, escapedQuery}
}

func buildSearchNodesQueryEx(userID uuid.UUID, queryText, escapedQuery string, spaceFilter, ownerFilter, tagIDFilter *uuid.UUID, fromTime, toTime *time.Time, parsed parsedSearchQuery, typeSQL string, limit, offset int) (string, []any) {
	args := []any{userID}
	whereSQL := buildSearchWhereClause(queryText, escapedQuery, spaceFilter, ownerFilter, tagIDFilter, fromTime, toTime, parsed, typeSQL, &args)

	orderSQL := "n.is_folder DESC, n.updated_at DESC"
	if queryText != "" {
		pRank := fmt.Sprintf("$%d", len(args)+1)
		args = append(args, queryText)
		orderSQL = fmt.Sprintf(
			"CASE WHEN n.name ILIKE '%%' || %s || '%%' THEN 2 ELSE 0 END + CASE WHEN n.search_content IS NOT NULL AND n.search_content @@ plainto_tsquery('spanish', %s) THEN 1 ELSE 0 END DESC, similarity(n.name, %s) DESC, n.is_folder DESC, n.updated_at DESC",
			pRank, pRank, pRank,
		)
	}

	pLimit := fmt.Sprintf("$%d", len(args)+1)
	pOffset := fmt.Sprintf("$%d", len(args)+2)
	args = append(args, limit, offset)

	sqlStr := sharedBestCTE + fmt.Sprintf(`
		SELECT n.id, n.space_id, n.parent_id, n.name, n.is_folder, n.mime_type, n.size_bytes,
		       n.sha256, n.current_version_id, n.thumbnail_status, n.scan_status, n.quarantined_at, n.created_by,
		       (us.user_id IS NOT NULL) AS is_starred,
		       CASE
		         WHEN s.type = 'personal' AND s.owner_id = $1 THEN 'manager'
		         WHEN sm.role IS NOT NULL THEN sm.role
		         ELSE COALESCE(sb.permission, 'viewer')
		       END,
		       n.trashed_at, n.trashed_by, n.original_parent_id, n.original_path,
		       n.created_at, n.updated_at,
		       COUNT(*) OVER() AS total_count
		FROM nodes n
		JOIN spaces s ON s.id = n.space_id
		LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $1
		LEFT JOIN user_stars us ON us.node_id = n.id AND us.user_id = $1
		LEFT JOIN shared_best sb ON sb.id = n.id
		WHERE %s
		ORDER BY %s
		LIMIT %s OFFSET %s
	`, whereSQL, orderSQL, pLimit, pOffset)
	return sqlStr, args
}

func buildSearchNodesCountQueryEx(userID uuid.UUID, queryText, escapedQuery string, spaceFilter, ownerFilter, tagIDFilter *uuid.UUID, fromTime, toTime *time.Time, parsed parsedSearchQuery, typeSQL string) (string, []any) {
	args := []any{userID}
	whereSQL := buildSearchWhereClause(queryText, escapedQuery, spaceFilter, ownerFilter, tagIDFilter, fromTime, toTime, parsed, typeSQL, &args)

	sqlStr := sharedBestCTE + fmt.Sprintf(`
		SELECT COUNT(*)
		FROM nodes n
		JOIN spaces s ON s.id = n.space_id
		LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $1
		LEFT JOIN shared_best sb ON sb.id = n.id
		WHERE %s
	`, whereSQL)
	return sqlStr, args
}

func buildTypeFilterSQL(t string) string {
	switch strings.ToLower(strings.TrimSpace(t)) {
	case "all":
		return "TRUE"
	case "folder":
		return "n.is_folder = TRUE"
	case "pdf":
		return "n.is_folder = FALSE AND (n.mime_type = 'application/pdf' OR LOWER(n.name) LIKE '%.pdf')"
	case "image":
		return "n.is_folder = FALSE AND n.mime_type LIKE 'image/%'"
	case "video":
		return "n.is_folder = FALSE AND n.mime_type LIKE 'video/%'"
	case "audio":
		return "n.is_folder = FALSE AND n.mime_type LIKE 'audio/%'"
	case "document":
		return "n.is_folder = FALSE AND (n.mime_type = 'application/pdf' OR n.mime_type LIKE 'text/%' OR n.mime_type LIKE 'application/vnd.openxmlformats-officedocument.%' OR n.mime_type LIKE 'application/vnd.oasis.opendocument.%' OR n.mime_type IN ('application/msword', 'application/rtf'))"
	case "archive":
		return "n.is_folder = FALSE AND n.mime_type IN ('application/zip', 'application/x-tar', 'application/gzip', 'application/x-7z-compressed', 'application/x-rar-compressed', 'application/vnd.rar')"
	case "code":
		return "n.is_folder = FALSE AND (n.mime_type IN ('application/json', 'application/javascript', 'application/xml', 'application/x-sh', 'text/x-go', 'text/x-python', 'text/typescript', 'text/css', 'text/html') OR n.name ~* '\\.(go|ts|tsx|js|jsx|py|rs|java|c|cpp|h|hpp|sh|sql|yaml|yml|toml|json|md)$')"
	default:
		return ""
	}
}

func buildNodeOrderClause(sortCol, orderDir string) string {
	dir := "ASC"
	if orderDir == "desc" {
		dir = "DESC"
	}
	switch sortCol {
	case "size":
		return fmt.Sprintf("n.is_folder DESC, n.size_bytes %s, LOWER(n.name) ASC", dir)
	case "updated_at":
		return fmt.Sprintf("n.is_folder DESC, n.updated_at %s, LOWER(n.name) ASC", dir)
	case "created_at":
		return fmt.Sprintf("n.is_folder DESC, n.created_at %s, LOWER(n.name) ASC", dir)
	case "type":
		return fmt.Sprintf("n.is_folder DESC, n.mime_type %s, LOWER(n.name) ASC", dir)
	default:
		return fmt.Sprintf("n.is_folder DESC, LOWER(n.name) %s", dir)
	}
}

func scanNodeRow(rows pgx.Rows, effPerm string) (models.Node, error) {
	var n permissions.NodeRecord
	var isStarred bool
	err := rows.Scan(
		&n.ID, &n.SpaceID, &n.ParentID, &n.Name, &n.IsFolder, &n.MimeType, &n.SizeBytes,
		&n.Sha256, &n.CurrentVersionID, &n.ThumbnailStatus, &n.ScanStatus, &n.QuarantinedAt, &n.CreatedBy,
		&isStarred,
		&n.TrashedAt, &n.TrashedBy, &n.OriginalParentID, &n.OriginalPath,
		&n.CreatedAt, &n.UpdatedAt,
	)
	if err != nil {
		return models.Node{}, err
	}
	return nodeRecordToModel(n, isStarred, effPerm, nil), nil
}

func scanNodeRowWithRole(rows pgx.Rows) (models.Node, error) {
	var n permissions.NodeRecord
	var isStarred bool
	var effPerm string
	err := rows.Scan(
		&n.ID, &n.SpaceID, &n.ParentID, &n.Name, &n.IsFolder, &n.MimeType, &n.SizeBytes,
		&n.Sha256, &n.CurrentVersionID, &n.ThumbnailStatus, &n.ScanStatus, &n.QuarantinedAt, &n.CreatedBy,
		&isStarred, &effPerm,
		&n.TrashedAt, &n.TrashedBy, &n.OriginalParentID, &n.OriginalPath,
		&n.CreatedAt, &n.UpdatedAt,
	)
	if err != nil {
		return models.Node{}, err
	}
	return nodeRecordToModel(n, isStarred, effPerm, nil), nil
}

func scanNodeRowWithTotal(rows pgx.Rows, effPerm string, total *int64) (models.Node, error) {
	var n permissions.NodeRecord
	var isStarred bool
	err := rows.Scan(
		&n.ID, &n.SpaceID, &n.ParentID, &n.Name, &n.IsFolder, &n.MimeType, &n.SizeBytes,
		&n.Sha256, &n.CurrentVersionID, &n.ThumbnailStatus, &n.ScanStatus, &n.QuarantinedAt, &n.CreatedBy,
		&isStarred,
		&n.TrashedAt, &n.TrashedBy, &n.OriginalParentID, &n.OriginalPath,
		&n.CreatedAt, &n.UpdatedAt,
		total,
	)
	if err != nil {
		return models.Node{}, err
	}
	return nodeRecordToModel(n, isStarred, effPerm, nil), nil
}

func scanNodeRowWithRoleAndTotal(rows pgx.Rows, total *int64) (models.Node, error) {
	var n permissions.NodeRecord
	var isStarred bool
	var effPerm string
	err := rows.Scan(
		&n.ID, &n.SpaceID, &n.ParentID, &n.Name, &n.IsFolder, &n.MimeType, &n.SizeBytes,
		&n.Sha256, &n.CurrentVersionID, &n.ThumbnailStatus, &n.ScanStatus, &n.QuarantinedAt, &n.CreatedBy,
		&isStarred, &effPerm,
		&n.TrashedAt, &n.TrashedBy, &n.OriginalParentID, &n.OriginalPath,
		&n.CreatedAt, &n.UpdatedAt,
		total,
	)
	if err != nil {
		return models.Node{}, err
	}
	return nodeRecordToModel(n, isStarred, effPerm, nil), nil
}

func equalUUIDPtr(a, b *uuid.UUID) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return *a == *b
}

func ctxOrBg(r *http.Request) context.Context {
	return r.Context()
}

// unused imports safeguard
var _ = strconv.Itoa
var _ = filepath.Ext
