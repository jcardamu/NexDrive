package handlers

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/permissions"
	"github.com/nexdrive/backend/internal/security"
	"github.com/nexdrive/backend/internal/storage"
)

func (h *Handler) SearchUsers(w http.ResponseWriter, r *http.Request) {
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if len([]rune(q)) < 2 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "q must be at least 2 characters")
		return
	}
	limit, _ := parsePagination(r, 10, 50)
	escaped := escapeLikePattern(q)

	rows, err := h.Pool.Query(r.Context(), `
		SELECT id, email, name
		FROM users
		WHERE is_active = TRUE
		  AND (email ILIKE '%' || $1 || '%' ESCAPE '\' OR name ILIKE '%' || $1 || '%' ESCAPE '\')
		ORDER BY LOWER(name) ASC
		LIMIT $2
	`, escaped, limit)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to search users")
		return
	}
	defer rows.Close()

	items := make([]models.UserSummary, 0)
	for rows.Next() {
		var u models.UserSummary
		if err := rows.Scan(&u.ID, &u.Email, &u.Name); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan user")
			return
		}
		items = append(items, u)
	}
	models.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) ListNodeShares(w http.ResponseWriter, r *http.Request) {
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
	if !capab.CanShare {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Sharing permission required")
		return
	}

	rows, err := h.Pool.Query(r.Context(), `
		SELECT ns.id, ns.node_id, ns.shared_by, ns.shared_with_user_id, ns.permission, ns.created_at,
		       u.id, u.email, u.name
		FROM node_shares ns
		JOIN users u ON u.id = ns.shared_with_user_id
		WHERE ns.node_id = $1
		ORDER BY ns.created_at DESC
	`, nodeID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to list shares")
		return
	}
	defer rows.Close()

	items := make([]models.NodeShare, 0)
	for rows.Next() {
		var s models.NodeShare
		var us models.UserSummary
		if err := rows.Scan(&s.ID, &s.NodeID, &s.SharedBy, &s.SharedWithUserID, &s.Permission, &s.CreatedAt, &us.ID, &us.Email, &us.Name); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan share")
			return
		}
		s.SharedWithUser = &us
		items = append(items, s)
	}
	models.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) CreateNodeShare(w http.ResponseWriter, r *http.Request) {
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
	if !capab.CanShare || node.TrashedAt != nil {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Sharing permission required on active node")
		return
	}

	var req models.CreateNodeShareRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	if req.Permission != "viewer" && req.Permission != "editor" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "permission must be viewer or editor")
		return
	}
	if req.SharedWithUserID == u.ID {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "Cannot share a node with yourself")
		return
	}

	var us models.UserSummary
	var isActive bool
	if err := h.Pool.QueryRow(r.Context(), `SELECT id, email, name, is_active FROM users WHERE id = $1`, req.SharedWithUserID).
		Scan(&us.ID, &us.Email, &us.Name, &isActive); err != nil || !isActive {
		models.WriteError(w, http.StatusNotFound, "USER_NOT_FOUND", "Target user not found or inactive")
		return
	}

	var share models.NodeShare
	err = h.Pool.QueryRow(r.Context(), `
		INSERT INTO node_shares (id, node_id, shared_by, shared_with_user_id, permission)
		VALUES ($1, $2, $3, $4, $5)
		RETURNING id, node_id, shared_by, shared_with_user_id, permission, created_at
	`, uuid.New(), nodeID, u.ID, req.SharedWithUserID, req.Permission).Scan(
		&share.ID, &share.NodeID, &share.SharedBy, &share.SharedWithUserID, &share.Permission, &share.CreatedAt,
	)
	if err != nil {
		if isUniqueViolation(err) {
			models.WriteError(w, http.StatusConflict, "SHARE_EXISTS", "Node is already shared with this user")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to create share")
		return
	}
	share.SharedWithUser = &us
	h.logActivity(r.Context(), h.Pool, &node.SpaceID, &node.ID, &u.ID, "node.shared", map[string]any{"shared_with": us.Email, "permission": req.Permission})
	h.emitAudit(r.Context(), r, security.SeverityMedium, security.EventPermissionChanged, &u.ID, "node:"+nodeID.String(), map[string]any{
		"action":              "node_share_created",
		"share_id":            share.ID.String(),
		"shared_with_user_id": req.SharedWithUserID.String(),
		"permission":          req.Permission,
	})
	models.WriteJSON(w, http.StatusCreated, share)
}

func (h *Handler) UpdateNodeShare(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	shareID, ok := parseUUIDParam(w, r, "share_id")
	if !ok {
		return
	}

	var nodeID uuid.UUID
	if err := h.Pool.QueryRow(r.Context(), `SELECT node_id FROM node_shares WHERE id = $1`, shareID).Scan(&nodeID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Share not found")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to look up share")
		return
	}

	capab, _, err := h.Perm.CheckNode(r.Context(), u.ID, nodeID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanShare {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Sharing permission required")
		return
	}

	var req models.UpdateNodeShareRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	if req.Permission != "viewer" && req.Permission != "editor" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "permission must be viewer or editor")
		return
	}

	var share models.NodeShare
	var us models.UserSummary
	err = h.Pool.QueryRow(r.Context(), `
		UPDATE node_shares ns
		SET permission = $2
		FROM users u
		WHERE ns.id = $1 AND u.id = ns.shared_with_user_id
		RETURNING ns.id, ns.node_id, ns.shared_by, ns.shared_with_user_id, ns.permission, ns.created_at, u.id, u.email, u.name
	`, shareID, req.Permission).Scan(
		&share.ID, &share.NodeID, &share.SharedBy, &share.SharedWithUserID, &share.Permission, &share.CreatedAt,
		&us.ID, &us.Email, &us.Name,
	)
	if err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Share not found")
		return
	}
	share.SharedWithUser = &us
	if req.Permission == "viewer" && h.Office != nil {
		h.Office.ForceSaveNodeIfEditingAsync(nodeID)
	}
	h.emitAudit(r.Context(), r, security.SeverityMedium, security.EventPermissionChanged, &u.ID, "node:"+nodeID.String(), map[string]any{
		"action":     "node_share_updated",
		"share_id":   share.ID.String(),
		"permission": req.Permission,
	})
	models.WriteJSON(w, http.StatusOK, share)
}

func (h *Handler) DeleteNodeShare(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	shareID, ok := parseUUIDParam(w, r, "share_id")
	if !ok {
		return
	}

	var nodeID uuid.UUID
	if err := h.Pool.QueryRow(r.Context(), `SELECT node_id FROM node_shares WHERE id = $1`, shareID).Scan(&nodeID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Share not found")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to look up share")
		return
	}

	capab, _, err := h.Perm.CheckNode(r.Context(), u.ID, nodeID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanShare {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Sharing permission required")
		return
	}

	_, _ = h.Pool.Exec(r.Context(), `DELETE FROM node_shares WHERE id = $1`, shareID)
	if h.Office != nil {
		h.Office.ForceSaveNodeIfEditingAsync(nodeID)
	}
	h.emitAudit(r.Context(), r, security.SeverityMedium, security.EventPermissionChanged, &u.ID, "node:"+nodeID.String(), map[string]any{
		"action":   "node_share_deleted",
		"share_id": shareID.String(),
	})
	w.WriteHeader(http.StatusNoContent)
}

func isLocalhostBaseURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return true
	}
	host := strings.ToLower(u.Hostname())
	return host == "" || host == "localhost" || host == "127.0.0.1" || host == "::1"
}

func (h *Handler) resolvePublicBaseURL(r *http.Request) string {
	var cfgBase string
	if h.Cfg != nil {
		cfgBase = strings.TrimRight(strings.TrimSpace(h.Cfg.PublicURL), "/")
	}
	if cfgBase != "" && !isLocalhostBaseURL(cfgBase) {
		return cfgBase
	}
	if r != nil {
		host := strings.TrimSpace(r.Header.Get("X-Forwarded-Host"))
		if idx := strings.IndexByte(host, ','); idx >= 0 {
			host = strings.TrimSpace(host[:idx])
		}
		if host == "" {
			host = strings.TrimSpace(r.Host)
		}
		if host != "" {
			proto := strings.TrimSpace(r.Header.Get("X-Forwarded-Proto"))
			if idx := strings.IndexByte(proto, ','); idx >= 0 {
				proto = strings.TrimSpace(proto[:idx])
			}
			if proto != "http" && proto != "https" {
				if r.TLS != nil {
					proto = "https"
				} else {
					proto = "http"
				}
			}
			return proto + "://" + host
		}
	}
	return cfgBase
}

func (h *Handler) buildPublicLinkURL(r *http.Request, token, nodeName string) string {
	base := h.resolvePublicBaseURL(r)
	linkURL := base + "/s/" + token
	if clean := strings.TrimSpace(nodeName); clean != "" {
		linkURL += "/" + url.PathEscape(clean)
	}
	return linkURL
}

func (h *Handler) ListNodePublicLinks(w http.ResponseWriter, r *http.Request) {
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
	if !capab.CanShare {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Sharing permission required")
		return
	}

	rows, err := h.Pool.Query(r.Context(), `
		SELECT id, node_id, token, created_by, permission, (password_hash IS NOT NULL), expires_at, download_count,
		       allow_download, max_downloads, watermark_text, notify_on_access, created_at
		FROM public_links
		WHERE node_id = $1
		ORDER BY created_at DESC
	`, nodeID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to list public links")
		return
	}
	defer rows.Close()

	items := make([]models.PublicLink, 0)
	for rows.Next() {
		var pl models.PublicLink
		if err := rows.Scan(&pl.ID, &pl.NodeID, &pl.Token, &pl.CreatedBy, &pl.Permission, &pl.HasPassword, &pl.ExpiresAt, &pl.DownloadCount,
			&pl.AllowDownload, &pl.MaxDownloads, &pl.WatermarkText, &pl.NotifyOnAccess, &pl.CreatedAt); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan public link")
			return
		}
		pl.URL = h.buildPublicLinkURL(r, pl.Token, node.Name)
		items = append(items, pl)
	}
	models.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) CreateNodePublicLink(w http.ResponseWriter, r *http.Request) {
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
	if !capab.CanShare || node.TrashedAt != nil {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Sharing permission required on active node")
		return
	}

	var req models.CreatePublicLinkRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	if req.Permission != "viewer" && req.Permission != "upload" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "permission must be viewer or upload")
		return
	}
	if req.Permission == "upload" && !node.IsFolder {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "upload permission is only valid for folders")
		return
	}

	settings, sErr := h.getSystemSettings(r.Context())
	if sErr != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load system settings")
		return
	}
	if settings.PublicLinkRequirePassword && (req.Password == nil || strings.TrimSpace(*req.Password) == "") {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "A password is required for public links by system policy")
		return
	}
	if settings.PublicLinkMaxTTLDays != nil && *settings.PublicLinkMaxTTLDays > 0 {
		maxExp := time.Now().UTC().Add(time.Duration(*settings.PublicLinkMaxTTLDays) * 24 * time.Hour)
		if req.ExpiresAt == nil {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "An expiration timestamp is required by system public link policy")
			return
		}
		if req.ExpiresAt.After(maxExp.Add(1 * time.Minute)) {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "expires_at exceeds the maximum allowed public link TTL")
			return
		}
	}

	var passHash *string
	if req.Password != nil && *req.Password != "" {
		if len(*req.Password) < 4 || len(*req.Password) > 128 {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "password must be 4..128 characters")
			return
		}
		hash, err := auth.HashPassword(*req.Password)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "HASH_ERROR", "Failed to hash link password")
			return
		}
		passHash = &hash
	}

	token, err := generatePublicToken()
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "TOKEN_ERROR", "Failed to generate link token")
		return
	}

	allowDownload := true
	if req.AllowDownload != nil {
		allowDownload = *req.AllowDownload
	}
	var maxDownloads *int
	if req.MaxDownloads != nil {
		if *req.MaxDownloads <= 0 {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "max_downloads must be greater than 0")
			return
		}
		v := *req.MaxDownloads
		maxDownloads = &v
	}
	var watermarkText *string
	if req.WatermarkText != nil {
		wt := strings.TrimSpace(*req.WatermarkText)
		if len([]rune(wt)) > 200 {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "watermark_text cannot exceed 200 characters")
			return
		}
		if wt != "" {
			watermarkText = &wt
		}
	}
	notifyOnAccess := false
	if req.NotifyOnAccess != nil {
		notifyOnAccess = *req.NotifyOnAccess
	}

	var pl models.PublicLink
	err = h.Pool.QueryRow(r.Context(), `
		INSERT INTO public_links (id, node_id, token, created_by, permission, password_hash, expires_at,
		                          allow_download, max_downloads, watermark_text, notify_on_access)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
		RETURNING id, node_id, token, created_by, permission, (password_hash IS NOT NULL), expires_at, download_count,
		          allow_download, max_downloads, watermark_text, notify_on_access, created_at
	`, uuid.New(), nodeID, token, u.ID, req.Permission, passHash, req.ExpiresAt,
		allowDownload, maxDownloads, watermarkText, notifyOnAccess).Scan(
		&pl.ID, &pl.NodeID, &pl.Token, &pl.CreatedBy, &pl.Permission, &pl.HasPassword, &pl.ExpiresAt, &pl.DownloadCount,
		&pl.AllowDownload, &pl.MaxDownloads, &pl.WatermarkText, &pl.NotifyOnAccess, &pl.CreatedAt,
	)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to create public link")
		return
	}
	pl.URL = h.buildPublicLinkURL(r, pl.Token, node.Name)
	h.logActivity(r.Context(), h.Pool, &node.SpaceID, &node.ID, &u.ID, "public_link.created", map[string]any{"permission": req.Permission})
	h.emitAudit(r.Context(), r, security.SeverityInfo, security.EventPublicShareCreated, &u.ID, "node:"+nodeID.String(), map[string]any{
		"link_id":      pl.ID.String(),
		"permission":   req.Permission,
		"has_password": pl.HasPassword,
	})
	models.WriteJSON(w, http.StatusCreated, pl)
}

func (h *Handler) UpdatePublicLink(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	linkID, ok := parseUUIDParam(w, r, "link_id")
	if !ok {
		return
	}

	var cur permissions.PublicLinkRecord
	var curAllowDownload, curNotifyOnAccess bool
	var curMaxDownloads *int
	var curWatermarkText *string
	var isFolder bool
	var nodeName string
	err := h.Pool.QueryRow(r.Context(), `
		SELECT l.id, l.node_id, l.token, l.created_by, l.permission, l.password_hash, l.expires_at, l.download_count,
		       l.allow_download, l.max_downloads, l.watermark_text, l.notify_on_access, l.created_at, n.is_folder, n.name
		FROM public_links l
		JOIN nodes n ON n.id = l.node_id
		WHERE l.id = $1
	`, linkID).Scan(&cur.ID, &cur.NodeID, &cur.Token, &cur.CreatedBy, &cur.Permission, &cur.PasswordHash, &cur.ExpiresAt, &cur.DownloadCount,
		&curAllowDownload, &curMaxDownloads, &curWatermarkText, &curNotifyOnAccess, &cur.CreatedAt, &isFolder, &nodeName)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Public link not found")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load public link")
		return
	}

	capab, _, err := h.Perm.CheckNode(r.Context(), u.ID, cur.NodeID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanShare {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Sharing permission required")
		return
	}

	var req models.UpdatePublicLinkRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	if req.Permission != nil {
		if *req.Permission != "viewer" && *req.Permission != "upload" {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "permission must be viewer or upload")
			return
		}
		if *req.Permission == "upload" && !isFolder {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "upload permission is only valid for folders")
			return
		}
		cur.Permission = *req.Permission
	}

	if req.ClearPassword {
		cur.PasswordHash = nil
	} else if req.Password != nil && *req.Password != "" {
		if len(*req.Password) < 4 || len(*req.Password) > 128 {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "password must be 4..128 characters")
			return
		}
		hash, err := auth.HashPassword(*req.Password)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "HASH_ERROR", "Failed to hash password")
			return
		}
		cur.PasswordHash = &hash
	}

	if req.ExpiresAt.Set {
		if req.ExpiresAt.Valid {
			t := req.ExpiresAt.Value
			cur.ExpiresAt = &t
		} else {
			cur.ExpiresAt = nil
		}
	}

	if req.AllowDownload != nil {
		curAllowDownload = *req.AllowDownload
	}
	if req.MaxDownloads.Set {
		if req.MaxDownloads.Valid {
			if req.MaxDownloads.Value <= 0 {
				models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "max_downloads must be greater than 0")
				return
			}
			v := req.MaxDownloads.Value
			curMaxDownloads = &v
		} else {
			curMaxDownloads = nil
		}
	}
	if req.WatermarkText.Set {
		if req.WatermarkText.Valid {
			wt := strings.TrimSpace(req.WatermarkText.Value)
			if len([]rune(wt)) > 200 {
				models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "watermark_text cannot exceed 200 characters")
				return
			}
			if wt != "" {
				curWatermarkText = &wt
			} else {
				curWatermarkText = nil
			}
		} else {
			curWatermarkText = nil
		}
	}
	if req.NotifyOnAccess != nil {
		curNotifyOnAccess = *req.NotifyOnAccess
	}

	settings, sErr := h.getSystemSettings(r.Context())
	if sErr != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load system settings")
		return
	}
	if settings.PublicLinkRequirePassword && cur.PasswordHash == nil {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "A password is required for public links by system policy")
		return
	}
	if settings.PublicLinkMaxTTLDays != nil && *settings.PublicLinkMaxTTLDays > 0 {
		maxExp := time.Now().UTC().Add(time.Duration(*settings.PublicLinkMaxTTLDays) * 24 * time.Hour)
		if cur.ExpiresAt == nil || cur.ExpiresAt.After(maxExp.Add(1*time.Minute)) {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "expires_at exceeds the maximum allowed public link TTL")
			return
		}
	}

	var pl models.PublicLink
	err = h.Pool.QueryRow(r.Context(), `
		UPDATE public_links
		SET permission = $2, password_hash = $3, expires_at = $4,
		    allow_download = $5, max_downloads = $6, watermark_text = $7, notify_on_access = $8
		WHERE id = $1
		RETURNING id, node_id, token, created_by, permission, (password_hash IS NOT NULL), expires_at, download_count,
		          allow_download, max_downloads, watermark_text, notify_on_access, created_at
	`, linkID, cur.Permission, cur.PasswordHash, cur.ExpiresAt,
		curAllowDownload, curMaxDownloads, curWatermarkText, curNotifyOnAccess).Scan(
		&pl.ID, &pl.NodeID, &pl.Token, &pl.CreatedBy, &pl.Permission, &pl.HasPassword, &pl.ExpiresAt, &pl.DownloadCount,
		&pl.AllowDownload, &pl.MaxDownloads, &pl.WatermarkText, &pl.NotifyOnAccess, &pl.CreatedAt,
	)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to update public link")
		return
	}
	pl.URL = h.buildPublicLinkURL(r, pl.Token, nodeName)
	h.emitAudit(r.Context(), r, security.SeverityMedium, security.EventPermissionChanged, &u.ID, "public_link:"+linkID.String(), map[string]any{
		"action":       "public_link_updated",
		"node_id":      cur.NodeID.String(),
		"permission":   pl.Permission,
		"has_password": pl.HasPassword,
	})
	models.WriteJSON(w, http.StatusOK, pl)
}

func (h *Handler) DeletePublicLink(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	linkID, ok := parseUUIDParam(w, r, "link_id")
	if !ok {
		return
	}

	var nodeID uuid.UUID
	if err := h.Pool.QueryRow(r.Context(), `SELECT node_id FROM public_links WHERE id = $1`, linkID).Scan(&nodeID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Public link not found")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to look up public link")
		return
	}

	capab, _, err := h.Perm.CheckNode(r.Context(), u.ID, nodeID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanShare {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Sharing permission required")
		return
	}

	_, _ = h.Pool.Exec(r.Context(), `DELETE FROM public_links WHERE id = $1`, linkID)
	if h.Office != nil {
		h.Office.ForceSaveNodeIfEditingAsync(nodeID)
	}
	h.emitAudit(r.Context(), r, security.SeverityMedium, security.EventPermissionChanged, &u.ID, "public_link:"+linkID.String(), map[string]any{
		"action":  "public_link_deleted",
		"node_id": nodeID.String(),
	})
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) GetPublicLinkInfo(w http.ResponseWriter, r *http.Request) {
	token := chi.URLParam(r, "token")
	link, rootNode, unlocked, err := h.Perm.CheckPublicLink(r.Context(), token, h.JWT, auth.ExtractPublicToken(r))
	if err != nil {
		writePermError(w, err)
		return
	}

	allowDownload := true
	var maxDownloads *int
	var watermarkText *string
	notifyOnAccess := false
	_ = h.Pool.QueryRow(r.Context(), `
		SELECT allow_download, max_downloads, watermark_text, notify_on_access
		FROM public_links WHERE id = $1
	`, link.ID).Scan(&allowDownload, &maxDownloads, &watermarkText, &notifyOnAccess)

	info := models.PublicLinkInfo{
		Token:            link.Token,
		Permission:       link.Permission,
		RequiresPassword: link.PasswordHash != nil,
		IsUnlocked:       unlocked,
		ExpiresAt:        link.ExpiresAt,
		AllowDownload:    allowDownload,
		MaxDownloads:     maxDownloads,
		WatermarkText:    watermarkText,
		NotifyOnAccess:   notifyOnAccess,
	}

	if !unlocked {
		models.WriteJSON(w, http.StatusOK, info)
		return
	}

	if link.Permission == "upload" {
		// File drop: expose only target folder display info, never children.
		m := nodeRecordToModel(rootNode, false, "upload", nil)
		info.Node = &m
		info.Children = []models.Node{}
		models.WriteJSON(w, http.StatusOK, info)
		return
	}

	// Viewer link: optional ?node_id= for navigating subfolders inside the shared root.
	targetNode := rootNode
	if rawNodeID := strings.TrimSpace(r.URL.Query().Get("node_id")); rawNodeID != "" {
		nid, err := uuid.Parse(rawNodeID)
		if err != nil {
			models.WriteError(w, http.StatusBadRequest, "INVALID_UUID", "invalid node_id")
			return
		}
		inSubtree, err := h.Perm.IsDescendantOrSelf(r.Context(), rootNode.ID, nid)
		if err != nil || !inSubtree {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Node not found in public share")
			return
		}
		loaded, err := h.loadNodeRecord(r.Context(), nid)
		if err != nil || loaded.TrashedAt != nil {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Node not found")
			return
		}
		targetNode = loaded
	}

	m := nodeRecordToModel(targetNode, false, "viewer", nil)
	info.Node = &m
	if targetNode.IsFolder {
		bc, err := h.loadNodeBreadcrumbs(r.Context(), targetNode.ID, &rootNode.ID)
		if err == nil {
			info.Breadcrumbs = bc
		}
		limit, offset := parsePagination(r, 100, 200)
		rows, err := h.Pool.Query(r.Context(), `
			SELECT id, space_id, parent_id, name, is_folder, mime_type, size_bytes,
			       sha256, current_version_id, thumbnail_status, scan_status, quarantined_at, created_by,
			       FALSE, trashed_at, trashed_by, original_parent_id, original_path,
			       created_at, updated_at
			FROM nodes
			WHERE parent_id = $1 AND trashed_at IS NULL
			ORDER BY is_folder DESC, LOWER(name) ASC
			LIMIT $2 OFFSET $3
		`, targetNode.ID, limit, offset)
		if err == nil {
			defer rows.Close()
			children := make([]models.Node, 0)
			for rows.Next() {
				if child, err := scanNodeRow(rows, "viewer"); err == nil {
					children = append(children, child)
				}
			}
			info.Children = children
		}
	}

	models.WriteJSON(w, http.StatusOK, info)
}

func (h *Handler) VerifyPublicLinkPassword(w http.ResponseWriter, r *http.Request) {
	token := chi.URLParam(r, "token")
	ip := requestIP(r)

	if h.Lockout != nil {
		st, lErr := h.Lockout.CheckShare(r.Context(), token, ip)
		if lErr == nil && st.Locked {
			w.Header().Set("Retry-After", strconv.Itoa(st.RetryAfterSeconds))
			models.WriteError(w, http.StatusTooManyRequests, "PUBLIC_SHARE_LOCKED", "Too many failed password attempts; please try again later", map[string]any{
				"retry_after_seconds": st.RetryAfterSeconds,
			})
			return
		}
	}

	link, _, _, err := h.Perm.CheckPublicLink(r.Context(), token, nil, "")
	if err != nil {
		writePermError(w, err)
		return
	}

	var req models.PublicVerifyRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	if link.PasswordHash != nil {
		ok, err := auth.VerifyPassword(req.Password, *link.PasswordHash)
		if err != nil || !ok {
			if h.Lockout != nil {
				st, lErr := h.Lockout.RecordShareFailure(r.Context(), token, ip)
				if lErr == nil && st.Locked {
					h.emitAudit(r.Context(), r, security.SeverityHigh, security.EventPublicShareLocked, nil, "public_link:"+link.ID.String(), map[string]any{
						"token":               token,
						"escalation_count":    st.EscalationCount,
						"retry_after_seconds": st.RetryAfterSeconds,
						"reason":              st.Reason,
					})
					w.Header().Set("Retry-After", strconv.Itoa(st.RetryAfterSeconds))
					models.WriteError(w, http.StatusTooManyRequests, "PUBLIC_SHARE_LOCKED", "Too many failed password attempts; share link temporarily locked", map[string]any{
						"retry_after_seconds": st.RetryAfterSeconds,
					})
					return
				}
			}
			models.WriteError(w, http.StatusUnauthorized, "INVALID_PASSWORD", "Incorrect share password")
			return
		}
	}

	if h.Lockout != nil {
		_ = h.Lockout.ResetShare(r.Context(), token, ip)
	}

	pubTok, err := h.JWT.GeneratePublicToken(link.ID, link.Token)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "TOKEN_ERROR", "Failed to issue public session token")
		return
	}
	auth.SetPublicCookie(w, pubTok, h.Cfg.CookieSecure)
	models.WriteJSON(w, http.StatusOK, models.PublicVerifyResponse{
		PublicToken: pubTok,
		ExpiresIn:   int(auth.PublicTokenTTL.Seconds()),
	})
}

func (h *Handler) DownloadPublicLink(w http.ResponseWriter, r *http.Request) {
	token := chi.URLParam(r, "token")
	link, rootNode, unlocked, err := h.Perm.CheckPublicLink(r.Context(), token, h.JWT, auth.ExtractPublicToken(r))
	if err != nil {
		writePermError(w, err)
		return
	}
	if link.Permission != "viewer" {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Upload-only link does not allow downloads")
		return
	}
	if !unlocked {
		models.WriteError(w, http.StatusUnauthorized, "PUBLIC_PASSWORD_REQUIRED", "Password verification required")
		return
	}

	target := rootNode
	if rawNodeID := strings.TrimSpace(r.URL.Query().Get("node_id")); rawNodeID != "" {
		nid, err := uuid.Parse(rawNodeID)
		if err != nil {
			models.WriteError(w, http.StatusBadRequest, "INVALID_UUID", "invalid node_id")
			return
		}
		inSubtree, err := h.Perm.IsDescendantOrSelf(r.Context(), rootNode.ID, nid)
		if err != nil || !inSubtree {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Node not found in public share")
			return
		}
		loaded, err := h.loadNodeRecord(r.Context(), nid)
		if err != nil || loaded.TrashedAt != nil {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Node not found")
			return
		}
		target = loaded
	}

	if target.ScanStatus == "infected" {
		models.WriteError(w, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection")
		return
	}

	allowDownload := true
	var maxDownloads *int
	var watermarkText *string
	notifyOnAccess := false
	_ = h.Pool.QueryRow(r.Context(), `
		SELECT allow_download, max_downloads, watermark_text, notify_on_access
		FROM public_links WHERE id = $1
	`, link.ID).Scan(&allowDownload, &maxDownloads, &watermarkText, &notifyOnAccess)

	if maxDownloads != nil && *maxDownloads > 0 && link.DownloadCount >= int64(*maxDownloads) {
		models.WriteError(w, http.StatusGone, "LINK_EXHAUSTED", "Maximum download limit reached for this link")
		return
	}

	inline := strings.EqualFold(r.URL.Query().Get("inline"), "true") ||
		r.URL.Query().Get("inline") == "1" ||
		strings.EqualFold(r.URL.Query().Get("disposition"), "inline")
	forceDownload := r.URL.Query().Get("download") == "1" || strings.EqualFold(r.URL.Query().Get("download"), "true")
	if forceDownload {
		inline = false
	}

	if !allowDownload && !inline {
		models.WriteError(w, http.StatusForbidden, "DOWNLOAD_DISABLED", "Downloads are disabled for this public link")
		return
	}

	if watermarkText != nil && *watermarkText != "" {
		safeWM := strings.ReplaceAll(strings.ReplaceAll(*watermarkText, "\r", " "), "\n", " ")
		w.Header().Set("X-NexDrive-Watermark", safeWM)
	}

	rangeHdr := r.Header.Get("Range")
	isFullHit := rangeHdr == "" || strings.HasPrefix(rangeHdr, "bytes=0-")
	if isFullHit && !inline {
		var newCount int64
		err := h.Pool.QueryRow(r.Context(), `
			UPDATE public_links
			SET download_count = download_count + 1
			WHERE id = $1 AND (max_downloads IS NULL OR max_downloads <= 0 OR download_count < max_downloads)
			RETURNING download_count
		`, link.ID).Scan(&newCount)
		if errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusGone, "LINK_EXHAUSTED", "Maximum download limit reached for this link")
			return
		}
	} else if isFullHit {
		_, _ = h.Pool.Exec(r.Context(), `UPDATE public_links SET download_count = download_count + 1 WHERE id = $1`, link.ID)
	}

	if notifyOnAccess && isFullHit {
		resID := target.ID.String()
		actionWord := "visualizado"
		if !inline {
			actionWord = "descargado"
		}
		h.insertNotificationBestEffort(r.Context(), link.CreatedBy, "public_link_access",
			"Acceso a enlace público",
			"El archivo \""+target.Name+"\" fue "+actionWord+" desde un enlace público.",
			&resID)
	}

	if target.IsFolder {
		entries, err := h.collectZipEntries(r.Context(), target, "")
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "ZIP_ERROR", "Failed to build ZIP")
			return
		}
		_ = storage.StreamZIP(w, target.Name+".zip", entries)
		return
	}

	if target.CurrentVersionID == nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "File has no version")
		return
	}
	var storageKey string
	if err := h.Pool.QueryRow(r.Context(), `SELECT storage_key FROM node_versions WHERE id = $1`, *target.CurrentVersionID).Scan(&storageKey); err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Version not found")
		return
	}
	diskPath, err := h.Storage.ResolveStorageKey(storageKey)
	if err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Blob missing")
		return
	}
	if err := storage.ServeFileContent(w, r, diskPath, target.Name, target.MimeType, target.UpdatedAt, inline); err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "File missing on disk")
	}
}

func (h *Handler) GetPublicLinkThumbnail(w http.ResponseWriter, r *http.Request) {
	token := chi.URLParam(r, "token")
	link, rootNode, unlocked, err := h.Perm.CheckPublicLink(r.Context(), token, h.JWT, auth.ExtractPublicToken(r))
	if err != nil {
		writePermError(w, err)
		return
	}
	if link.Permission != "viewer" {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Upload-only link does not allow thumbnail access")
		return
	}
	if !unlocked {
		models.WriteError(w, http.StatusUnauthorized, "PUBLIC_PASSWORD_REQUIRED", "Password verification required")
		return
	}

	target := rootNode
	if rawNodeID := strings.TrimSpace(r.URL.Query().Get("node_id")); rawNodeID != "" {
		nid, err := uuid.Parse(rawNodeID)
		if err != nil {
			models.WriteError(w, http.StatusBadRequest, "INVALID_UUID", "invalid node_id")
			return
		}
		inSubtree, err := h.Perm.IsDescendantOrSelf(r.Context(), rootNode.ID, nid)
		if err != nil || !inSubtree {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Node not found in public share")
			return
		}
		loaded, err := h.loadNodeRecord(r.Context(), nid)
		if err != nil || loaded.TrashedAt != nil {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Node not found")
			return
		}
		target = loaded
	}

	if target.CurrentVersionID == nil || target.ThumbnailStatus != "ready" {
		models.WriteError(w, http.StatusNotFound, "THUMBNAIL_NOT_FOUND", "Thumbnail unavailable")
		return
	}
	if target.ScanStatus == "infected" {
		models.WriteError(w, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection")
		return
	}
	thumbPath, err := h.Storage.ThumbnailPath(target.ID, *target.CurrentVersionID)
	if err != nil {
		models.WriteError(w, http.StatusNotFound, "THUMBNAIL_NOT_FOUND", "Thumbnail invalid")
		return
	}
	if strings.TrimSpace(r.URL.Query().Get("v")) != "" {
		w.Header().Set("Cache-Control", "private, max-age=86400, immutable")
	} else {
		w.Header().Set("Cache-Control", "private, no-cache")
	}
	if err := storage.ServeFileContent(w, r, thumbPath, target.ID.String()+".webp", "image/webp", target.UpdatedAt, true); err != nil {
		models.WriteError(w, http.StatusNotFound, "THUMBNAIL_NOT_FOUND", "Thumbnail file missing")
	}
}

func (h *Handler) CreatePublicUploadSession(w http.ResponseWriter, r *http.Request) {
	token := chi.URLParam(r, "token")
	link, rootNode, unlocked, err := h.Perm.CheckPublicLink(r.Context(), token, h.JWT, auth.ExtractPublicToken(r))
	if err != nil {
		writePermError(w, err)
		return
	}
	if link.Permission != "upload" || !rootNode.IsFolder {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "This public link does not permit file uploads")
		return
	}
	if !unlocked {
		models.WriteError(w, http.StatusUnauthorized, "PUBLIC_PASSWORD_REQUIRED", "Password verification required")
		return
	}

	var req models.CreatePublicUploadRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	// Never allow overwriting existing files via public file drop.
	strategy := req.ConflictStrategy
	if strategy != "fail" {
		strategy = "rename"
	}

	sess, status, code, msg := h.initUploadSession(r.Context(), nil, &link.ID, rootNode.SpaceID, &rootNode.ID, req.RelativePath, req.Filename, req.MimeType, req.TotalSize, req.ChunkSize, strategy)
	if status != 0 {
		models.WriteError(w, status, code, msg)
		return
	}
	models.WriteJSON(w, http.StatusCreated, sess)
}

func (h *Handler) loadNodeRecord(ctx context.Context, nodeID uuid.UUID) (permissions.NodeRecord, error) {
	var n permissions.NodeRecord
	err := h.Pool.QueryRow(ctx, `
		SELECT id, space_id, parent_id, name, is_folder, mime_type, size_bytes,
		       sha256, current_version_id, thumbnail_status, scan_status, quarantined_at, created_by,
		       trashed_at, trashed_by, original_parent_id, original_path,
		       created_at, updated_at
		FROM nodes WHERE id = $1
	`, nodeID).Scan(
		&n.ID, &n.SpaceID, &n.ParentID, &n.Name, &n.IsFolder, &n.MimeType, &n.SizeBytes,
		&n.Sha256, &n.CurrentVersionID, &n.ThumbnailStatus, &n.ScanStatus, &n.QuarantinedAt, &n.CreatedBy,
		&n.TrashedAt, &n.TrashedBy, &n.OriginalParentID, &n.OriginalPath,
		&n.CreatedAt, &n.UpdatedAt,
	)
	return n, err
}

func generatePublicToken() (string, error) {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}
