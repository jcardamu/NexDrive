package handlers

import (
	"errors"
	"net/http"
	"regexp"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/permissions"
	"github.com/nexdrive/backend/internal/security"
	"github.com/nexdrive/backend/internal/storage"
)

var slugRegex = regexp.MustCompile(`^[a-z0-9-]+$`)

func (h *Handler) ListAdminUsers(w http.ResponseWriter, r *http.Request) {
	limit, offset := parsePagination(r, 50, 200)
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	escaped := escapeLikePattern(q)

	var total int64
	err := h.Pool.QueryRow(r.Context(), `
		SELECT COUNT(*) FROM users
		WHERE ($1 = '' OR email ILIKE '%' || $2 || '%' ESCAPE '\' OR name ILIKE '%' || $2 || '%' ESCAPE '\')
	`, q, escaped).Scan(&total)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to count users")
		return
	}

	rows, err := h.Pool.Query(r.Context(), `
		SELECT id, email, name, role, is_active, storage_quota_bytes, storage_used_bytes, totp_enabled,
		       (SELECT MAX(created_at) FROM user_sessions WHERE user_id = users.id) AS last_login_at,
		       created_at, updated_at
		FROM users
		WHERE ($1 = '' OR email ILIKE '%' || $2 || '%' ESCAPE '\' OR name ILIKE '%' || $2 || '%' ESCAPE '\')
		ORDER BY created_at DESC
		LIMIT $3 OFFSET $4
	`, q, escaped, limit, offset)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to query users")
		return
	}
	defer rows.Close()

	items := make([]models.User, 0)
	for rows.Next() {
		var u models.User
		if err := rows.Scan(&u.ID, &u.Email, &u.Name, &u.Role, &u.IsActive, &u.StorageQuotaBytes, &u.StorageUsedBytes, &u.TOTPEnabled, &u.LastLoginAt, &u.CreatedAt, &u.UpdatedAt); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan user")
			return
		}
		items = append(items, u)
	}

	models.WriteJSON(w, http.StatusOK, map[string]any{
		"items": items,
		"pagination": models.PaginationMeta{
			Total:  total,
			Limit:  limit,
			Offset: offset,
		},
	})
}

func (h *Handler) CreateAdminUser(w http.ResponseWriter, r *http.Request) {
	actor, _ := auth.UserFromContext(r.Context())
	var req models.AdminCreateUserRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	email, name, err := validateRegistrationFields(req.Email, req.Name, req.Password)
	if err != nil {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", err.Error())
		return
	}
	if h.Passwords != nil {
		minLen := 0
		if h.Cfg != nil && h.Cfg.PasswordMinLength > 0 {
			minLen = h.Cfg.PasswordMinLength
		}
		if pErr := h.Passwords.Validate(req.Password, email, name, minLen); pErr != nil {
			models.WriteError(w, http.StatusBadRequest, "WEAK_PASSWORD", pErr.Error())
			return
		}
	}
	role := strings.TrimSpace(req.Role)
	if role == "" {
		role = "user"
	}
	if role != "admin" && role != "user" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "role must be admin or user")
		return
	}
	if req.StorageQuotaBytes != nil && *req.StorageQuotaBytes < 0 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "storage_quota_bytes must be >= 0")
		return
	}

	hash, err := auth.HashPassword(req.Password)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "HASH_ERROR", "Failed to hash password")
		return
	}

	quota := req.StorageQuotaBytes
	if quota == nil {
		if settings, sErr := h.getSystemSettings(r.Context()); sErr == nil && settings.DefaultQuotaBytes > 0 {
			q := settings.DefaultQuotaBytes
			quota = &q
		}
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	uid := uuid.New()
	var user models.User
	err = tx.QueryRow(r.Context(), `
		INSERT INTO users (id, email, name, password_hash, role, is_active, storage_quota_bytes)
		VALUES ($1, $2, $3, $4, $5, TRUE, $6)
		RETURNING id, email, name, role, is_active, storage_quota_bytes, storage_used_bytes, totp_enabled, created_at, updated_at
	`, uid, email, name, hash, role, quota).Scan(
		&user.ID, &user.Email, &user.Name, &user.Role, &user.IsActive,
		&user.StorageQuotaBytes, &user.StorageUsedBytes, &user.TOTPEnabled, &user.CreatedAt, &user.UpdatedAt,
	)
	if err != nil {
		if isUniqueViolation(err) {
			models.WriteError(w, http.StatusConflict, "EMAIL_ALREADY_EXISTS", "A user with this email already exists")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to create user")
		return
	}

	if _, err := tx.Exec(r.Context(), `
		INSERT INTO spaces (id, name, slug, type, owner_id, storage_quota_bytes)
		VALUES ($1, 'My Drive', $2, 'personal', $3, $4)
	`, uuid.New(), "personal-"+uid.String(), uid, quota); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to create personal space")
		return
	}

	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit user")
		return
	}
	h.emitAudit(r.Context(), r, security.SeverityMedium, security.EventAdminAction, &actor.ID, "user:"+user.ID.String(), map[string]any{
		"action": "admin_create_user",
		"email":  user.Email,
		"role":   user.Role,
	})
	models.WriteJSON(w, http.StatusCreated, user)
}

func (h *Handler) UpdateAdminUser(w http.ResponseWriter, r *http.Request) {
	actor, _ := auth.UserFromContext(r.Context())
	targetID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	var req models.AdminUpdateUserRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	var email, name, role string
	var passHash *string
	var isActive bool
	var quota *int64
	err = tx.QueryRow(r.Context(), `
		SELECT email, name, role, is_active, storage_quota_bytes, password_hash
		FROM users WHERE id = $1 FOR UPDATE
	`, targetID).Scan(&email, &name, &role, &isActive, &quota, &passHash)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "User not found")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load user")
		return
	}

	prevIsActive := isActive
	passwordChanged := false

	if req.Name != nil {
		t := strings.TrimSpace(*req.Name)
		if t == "" || len(t) > 120 {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "name must be 1..120 characters")
			return
		}
		name = t
	}
	if req.Role != nil {
		if *req.Role != "admin" && *req.Role != "user" {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "role must be admin or user")
			return
		}
		role = *req.Role
	}
	if req.IsActive != nil {
		isActive = *req.IsActive
	}
	if req.StorageQuotaBytes.Set {
		if !req.StorageQuotaBytes.Valid {
			quota = nil
		} else {
			if req.StorageQuotaBytes.Value < 0 {
				models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "storage_quota_bytes must be >= 0")
				return
			}
			v := req.StorageQuotaBytes.Value
			quota = &v
		}
	}
	if req.Password != nil {
		if h.Passwords != nil {
			minLen := 0
			if h.Cfg != nil && h.Cfg.PasswordMinLength > 0 {
				minLen = h.Cfg.PasswordMinLength
			}
			if pErr := h.Passwords.Validate(*req.Password, email, name, minLen); pErr != nil {
				models.WriteError(w, http.StatusBadRequest, "WEAK_PASSWORD", pErr.Error())
				return
			}
		} else if len(*req.Password) < 8 || len(*req.Password) > 256 {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "password must be 8..256 characters")
			return
		}
		hVal, err := auth.HashPassword(*req.Password)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "HASH_ERROR", "Failed to hash password")
			return
		}
		passHash = &hVal
		passwordChanged = true
	}

	var user models.User
	err = tx.QueryRow(r.Context(), `
		UPDATE users
		SET name = $2, role = $3, is_active = $4, storage_quota_bytes = $5, password_hash = $6, updated_at = NOW()
		WHERE id = $1
		RETURNING id, email, name, role, is_active, storage_quota_bytes, storage_used_bytes, totp_enabled, created_at, updated_at
	`, targetID, name, role, isActive, quota, passHash).Scan(
		&user.ID, &user.Email, &user.Name, &user.Role, &user.IsActive,
		&user.StorageQuotaBytes, &user.StorageUsedBytes, &user.TOTPEnabled, &user.CreatedAt, &user.UpdatedAt,
	)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to update user")
		return
	}

	if passwordChanged || (prevIsActive && !isActive) {
		_, _ = tx.Exec(r.Context(), `UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`, targetID)
		_, _ = tx.Exec(r.Context(), `UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`, targetID)
	}

	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit user update")
		return
	}
	h.emitAudit(r.Context(), r, security.SeverityMedium, security.EventAdminAction, &actor.ID, "user:"+user.ID.String(), map[string]any{
		"action":           "admin_update_user",
		"role":             user.Role,
		"is_active":        user.IsActive,
		"password_changed": passwordChanged,
	})
	models.WriteJSON(w, http.StatusOK, user)
}

func (h *Handler) DeleteAdminUser(w http.ResponseWriter, r *http.Request) {
	actor, _ := auth.UserFromContext(r.Context())
	targetID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	if actor.ID == targetID {
		models.WriteError(w, http.StatusBadRequest, "CANNOT_DELETE_SELF", "Cannot delete your own admin account")
		return
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	var exists bool
	if err := tx.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM users WHERE id = $1)`, targetID).Scan(&exists); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to look up user")
		return
	}
	if !exists {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "User not found")
		return
	}

	// Transfer ownership of shared spaces that have another manager; remaining owned spaces will be deleted.
	rows, err := tx.Query(r.Context(), `SELECT id FROM spaces WHERE owner_id = $1 AND type = 'shared'`, targetID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to query user spaces")
		return
	}
	var sharedIDs []uuid.UUID
	for rows.Next() {
		var sid uuid.UUID
		if err := rows.Scan(&sid); err == nil {
			sharedIDs = append(sharedIDs, sid)
		}
	}
	rows.Close()

	for _, sid := range sharedIDs {
		var newOwner uuid.UUID
		err := tx.QueryRow(r.Context(), `
			SELECT user_id FROM space_members
			WHERE space_id = $1 AND user_id != $2
			ORDER BY CASE role WHEN 'manager' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END
			LIMIT 1
		`, sid, targetID).Scan(&newOwner)
		if err == nil {
			_, _ = tx.Exec(r.Context(), `UPDATE spaces SET owner_id = $2 WHERE id = $1`, sid, newOwner)
			_, _ = tx.Exec(r.Context(), `
				INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'manager')
				ON CONFLICT (space_id, user_id) DO UPDATE SET role = 'manager'
			`, sid, newOwner)
		}
	}

	// Collect physical blobs, thumbnails, and owned space directories for all spaces still owned by targetID.
	type spaceDirRef struct {
		id   uuid.UUID
		root string
	}
	var ownedSpaceDirs []spaceDirRef
	if sRows, sErr := tx.Query(r.Context(), `
		SELECT s.id, s.type, s.slug, u.email
		FROM spaces s JOIN users u ON u.id = s.owner_id
		WHERE s.owner_id = $1
	`, targetID); sErr == nil {
		for sRows.Next() {
			var sid uuid.UUID
			var stype, sslug, semail string
			if err := sRows.Scan(&sid, &stype, &sslug, &semail); err == nil {
				ownedSpaceDirs = append(ownedSpaceDirs, spaceDirRef{
					id:   sid,
					root: storage.SpaceRootKey(stype, semail, sslug),
				})
			}
		}
		sRows.Close()
	}

	type blobRef struct {
		nodeID     uuid.UUID
		versionID  uuid.UUID
		storageKey string
	}
	var blobs []blobRef
	bRows, err := tx.Query(r.Context(), `
		SELECT nv.node_id, nv.id, nv.storage_key
		FROM node_versions nv
		JOIN nodes n ON n.id = nv.node_id
		JOIN spaces s ON s.id = n.space_id
		WHERE s.owner_id = $1
	`, targetID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to collect user storage blobs")
		return
	}
	for bRows.Next() {
		var br blobRef
		if err := bRows.Scan(&br.nodeID, &br.versionID, &br.storageKey); err == nil {
			blobs = append(blobs, br)
		}
	}
	bRows.Close()

	if _, err := tx.Exec(r.Context(), `
		UPDATE nodes SET current_version_id = NULL
		WHERE space_id IN (SELECT id FROM spaces WHERE owner_id = $1)
	`, targetID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to unlink versions")
		return
	}
	if _, err := tx.Exec(r.Context(), `DELETE FROM spaces WHERE owner_id = $1`, targetID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to delete user spaces")
		return
	}
	if _, err := tx.Exec(r.Context(), `DELETE FROM users WHERE id = $1`, targetID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to delete user")
		return
	}

	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit user deletion")
		return
	}

	for _, br := range blobs {
		_ = h.Storage.DeleteBlob(br.storageKey)
		_ = h.Storage.DeleteThumbnail(br.nodeID, br.versionID)
	}
	for _, sd := range ownedSpaceDirs {
		h.Storage.DeleteSpaceDir(sd.root, sd.id)
	}
	h.emitAudit(r.Context(), r, security.SeverityMedium, security.EventAdminAction, &actor.ID, "user:"+targetID.String(), map[string]any{
		"action": "admin_delete_user",
	})
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) GetAdminSettings(w http.ResponseWriter, r *http.Request) {
	settings, err := h.getSystemSettings(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load system settings")
		return
	}
	models.WriteJSON(w, http.StatusOK, settings)
}

func (h *Handler) UpdateAdminSettings(w http.ResponseWriter, r *http.Request) {
	actor, _ := auth.UserFromContext(r.Context())
	if !h.requireSudo(r.Context(), actor.SessionID) {
		models.WriteError(w, http.StatusForbidden, "SUDO_REQUIRED", "Sudo mode verification is required to modify system settings")
		return
	}

	var req models.UpdateSystemSettingsRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	cur, err := h.getSystemSettings(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load system settings")
		return
	}

	if req.RegistrationOpen != nil {
		cur.RegistrationOpen = *req.RegistrationOpen
	}
	if req.DefaultQuotaBytes != nil {
		if *req.DefaultQuotaBytes < 0 {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "default_quota_bytes must be >= 0")
			return
		}
		cur.DefaultQuotaBytes = *req.DefaultQuotaBytes
	}
	if req.MaxUploadChunkMB != nil {
		if *req.MaxUploadChunkMB < 1 || *req.MaxUploadChunkMB > 100 {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "max_upload_chunk_mb must be between 1 and 100")
			return
		}
		cur.MaxUploadChunkMB = *req.MaxUploadChunkMB
	}
	if req.TrashRetentionDays != nil {
		if *req.TrashRetentionDays < 1 {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "trash_retention_days must be >= 1")
			return
		}
		cur.TrashRetentionDays = *req.TrashRetentionDays
	}
	if req.Require2FAForAdmins != nil {
		cur.Require2FAForAdmins = *req.Require2FAForAdmins
	}
	if req.Require2FAForAll != nil {
		cur.Require2FAForAll = *req.Require2FAForAll
	}
	if req.PublicLinkMaxTTLDays.Set {
		if !req.PublicLinkMaxTTLDays.Valid {
			cur.PublicLinkMaxTTLDays = nil
		} else {
			if req.PublicLinkMaxTTLDays.Value < 1 {
				models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "public_link_max_ttl_days must be >= 1")
				return
			}
			v := req.PublicLinkMaxTTLDays.Value
			cur.PublicLinkMaxTTLDays = &v
		}
	}
	if req.PublicLinkRequirePassword != nil {
		cur.PublicLinkRequirePassword = *req.PublicLinkRequirePassword
	}

	err = h.Pool.QueryRow(r.Context(), `
		UPDATE system_settings
		SET registration_open = $1,
		    default_quota_bytes = $2,
		    max_upload_chunk_mb = $3,
		    trash_retention_days = $4,
		    require_2fa_for_admins = $5,
		    require_2fa_for_all = $6,
		    public_link_max_ttl_days = $7,
		    public_link_require_password = $8,
		    updated_at = NOW()
		WHERE id = 1
		RETURNING registration_open, default_quota_bytes, max_upload_chunk_mb, trash_retention_days,
		          require_2fa_for_admins, require_2fa_for_all, public_link_max_ttl_days, public_link_require_password,
		          updated_at
	`, cur.RegistrationOpen, cur.DefaultQuotaBytes, cur.MaxUploadChunkMB, cur.TrashRetentionDays,
		cur.Require2FAForAdmins, cur.Require2FAForAll, cur.PublicLinkMaxTTLDays, cur.PublicLinkRequirePassword).Scan(
		&cur.RegistrationOpen, &cur.DefaultQuotaBytes, &cur.MaxUploadChunkMB, &cur.TrashRetentionDays,
		&cur.Require2FAForAdmins, &cur.Require2FAForAll, &cur.PublicLinkMaxTTLDays, &cur.PublicLinkRequirePassword,
		&cur.UpdatedAt,
	)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to update system settings")
		return
	}
	h.emitAudit(r.Context(), r, security.SeverityMedium, security.EventAdminAction, &actor.ID, "system_settings", map[string]any{
		"action":                       "update_system_settings",
		"registration_open":            cur.RegistrationOpen,
		"require_2fa_for_admins":       cur.Require2FAForAdmins,
		"require_2fa_for_all":          cur.Require2FAForAll,
		"public_link_max_ttl_days":     cur.PublicLinkMaxTTLDays,
		"public_link_require_password": cur.PublicLinkRequirePassword,
	})
	models.WriteJSON(w, http.StatusOK, cur)
}

func (h *Handler) GetAdminStats(w http.ResponseWriter, r *http.Request) {
	var st models.AdminStats
	err := h.Pool.QueryRow(r.Context(), `
		SELECT
			(SELECT COUNT(*) FROM users),
			(SELECT COUNT(*) FROM users WHERE is_active = TRUE),
			(SELECT COUNT(*) FROM spaces),
			(SELECT COUNT(*) FROM nodes WHERE is_folder = FALSE),
			(SELECT COUNT(*) FROM nodes WHERE is_folder = TRUE),
			(SELECT COALESCE(SUM(storage_used_bytes), 0) FROM spaces),
			(SELECT COUNT(*) FROM background_jobs WHERE status IN ('queued', 'running'))
	`).Scan(
		&st.TotalUsers, &st.ActiveUsers, &st.TotalSpaces,
		&st.TotalFiles, &st.TotalFolders, &st.TotalStorageUsedBytes, &st.ActiveJobs,
	)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to compute admin stats")
		return
	}
	models.WriteJSON(w, http.StatusOK, st)
}

func (h *Handler) ListSpaces(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	rows, err := h.Pool.Query(r.Context(), `
		SELECT s.id, s.name, s.slug, s.type, s.owner_id,
		       CASE WHEN s.type = 'personal' AND s.owner_id = $1 THEN 'manager' ELSE sm.role END AS my_role,
		       s.storage_quota_bytes, s.storage_used_bytes, s.created_at, s.updated_at
		FROM spaces s
		LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $1
		WHERE (s.type = 'personal' AND s.owner_id = $1)
		   OR (s.type = 'shared' AND sm.user_id IS NOT NULL)
		ORDER BY CASE WHEN s.type = 'personal' THEN 0 ELSE 1 END, LOWER(s.name) ASC
	`, u.ID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to list spaces")
		return
	}
	defer rows.Close()

	items := make([]models.Space, 0)
	for rows.Next() {
		var sp models.Space
		if err := rows.Scan(
			&sp.ID, &sp.Name, &sp.Slug, &sp.Type, &sp.OwnerID, &sp.MyRole,
			&sp.StorageQuotaBytes, &sp.StorageUsedBytes, &sp.CreatedAt, &sp.UpdatedAt,
		); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan space")
			return
		}
		items = append(items, sp)
	}
	models.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) CreateSpace(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.CreateSpaceRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	name := strings.TrimSpace(req.Name)
	if name == "" || len(name) > 120 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "name must be 1..120 characters")
		return
	}

	var slug string
	if req.Slug != nil && strings.TrimSpace(*req.Slug) != "" {
		slug = strings.ToLower(strings.TrimSpace(*req.Slug))
		if !slugRegex.MatchString(slug) {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "slug must match ^[a-z0-9-]+$")
			return
		}
	} else {
		slug = slugify(name) + "-" + uuid.New().String()[:8]
	}

	if req.StorageQuotaBytes != nil && *req.StorageQuotaBytes < 0 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "storage_quota_bytes must be >= 0")
		return
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	spaceID := uuid.New()
	var sp models.Space
	err = tx.QueryRow(r.Context(), `
		INSERT INTO spaces (id, name, slug, type, owner_id, storage_quota_bytes)
		VALUES ($1, $2, $3, 'shared', $4, $5)
		RETURNING id, name, slug, type, owner_id, storage_quota_bytes, storage_used_bytes, created_at, updated_at
	`, spaceID, name, slug, u.ID, req.StorageQuotaBytes).Scan(
		&sp.ID, &sp.Name, &sp.Slug, &sp.Type, &sp.OwnerID,
		&sp.StorageQuotaBytes, &sp.StorageUsedBytes, &sp.CreatedAt, &sp.UpdatedAt,
	)
	if err != nil {
		if isUniqueViolation(err) {
			models.WriteError(w, http.StatusConflict, "SLUG_EXISTS", "A space with this slug already exists")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to create shared space")
		return
	}

	if _, err := tx.Exec(r.Context(), `
		INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'manager')
	`, spaceID, u.ID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to add creator as space manager")
		return
	}

	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit space")
		return
	}
	mgr := "manager"
	sp.MyRole = &mgr
	models.WriteJSON(w, http.StatusCreated, sp)
}

func (h *Handler) GetSpace(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	spaceID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	capab, sp, err := h.Perm.CheckSpace(r.Context(), u.ID, spaceID)
	if err != nil {
		writePermError(w, err)
		return
	}
	role := capab.EffectiveRole
	models.WriteJSON(w, http.StatusOK, models.Space{
		ID:                sp.ID,
		Name:              sp.Name,
		Slug:              sp.Slug,
		Type:              sp.Type,
		OwnerID:           sp.OwnerID,
		MyRole:            &role,
		StorageQuotaBytes: sp.StorageQuotaBytes,
		StorageUsedBytes:  sp.StorageUsedBytes,
		CreatedAt:         sp.CreatedAt,
		UpdatedAt:         sp.UpdatedAt,
	})
}

func (h *Handler) UpdateSpace(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	spaceID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	capab, sp, err := h.Perm.CheckSpace(r.Context(), u.ID, spaceID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanManage || sp.Type != "shared" {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Only shared space managers can update space settings")
		return
	}

	var req models.UpdateSpaceRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	name := sp.Name
	if req.Name != nil {
		t := strings.TrimSpace(*req.Name)
		if t == "" || len(t) > 120 {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "name must be 1..120 characters")
			return
		}
		name = t
	}
	quota := sp.StorageQuotaBytes
	if req.StorageQuotaBytes.Set {
		if !req.StorageQuotaBytes.Valid {
			quota = nil
		} else {
			if req.StorageQuotaBytes.Value < 0 {
				models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "storage_quota_bytes must be >= 0")
				return
			}
			v := req.StorageQuotaBytes.Value
			quota = &v
		}
	}

	var out models.Space
	err = h.Pool.QueryRow(r.Context(), `
		UPDATE spaces SET name = $2, storage_quota_bytes = $3, updated_at = NOW()
		WHERE id = $1
		RETURNING id, name, slug, type, owner_id, storage_quota_bytes, storage_used_bytes, created_at, updated_at
	`, spaceID, name, quota).Scan(
		&out.ID, &out.Name, &out.Slug, &out.Type, &out.OwnerID,
		&out.StorageQuotaBytes, &out.StorageUsedBytes, &out.CreatedAt, &out.UpdatedAt,
	)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to update space")
		return
	}
	role := capab.EffectiveRole
	out.MyRole = &role
	models.WriteJSON(w, http.StatusOK, out)
}

func (h *Handler) DeleteSpace(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	spaceID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	capab, sp, err := h.Perm.CheckSpace(r.Context(), u.ID, spaceID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if sp.Type == "personal" {
		models.WriteError(w, http.StatusBadRequest, "CANNOT_DELETE_PERSONAL_SPACE", "Personal spaces cannot be deleted")
		return
	}
	if !capab.CanManage {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Manager role required to delete shared space")
		return
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())

	spaceRoot, _ := storage.ResolveSpaceRoot(r.Context(), tx, spaceID)

	type blobRef struct {
		nodeID     uuid.UUID
		versionID  uuid.UUID
		storageKey string
		sizeBytes  int64
		createdBy  *uuid.UUID
	}
	rows, err := tx.Query(r.Context(), `
		SELECT nv.node_id, nv.id, nv.storage_key, nv.size_bytes, nv.created_by
		FROM node_versions nv
		JOIN nodes n ON n.id = nv.node_id
		WHERE n.space_id = $1
	`, spaceID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to enumerate space blobs")
		return
	}
	var blobs []blobRef
	userDeltas := make(map[uuid.UUID]int64)
	for rows.Next() {
		var b blobRef
		if err := rows.Scan(&b.nodeID, &b.versionID, &b.storageKey, &b.sizeBytes, &b.createdBy); err == nil {
			blobs = append(blobs, b)
			payer := sp.OwnerID
			if b.createdBy != nil {
				payer = *b.createdBy
			}
			userDeltas[payer] += b.sizeBytes
		}
	}
	rows.Close()

	if _, err := tx.Exec(r.Context(), `UPDATE nodes SET current_version_id = NULL WHERE space_id = $1`, spaceID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to unlink node versions")
		return
	}
	if _, err := tx.Exec(r.Context(), `DELETE FROM spaces WHERE id = $1`, spaceID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to delete space")
		return
	}
	for uid, delta := range userDeltas {
		if delta > 0 {
			_, _ = tx.Exec(r.Context(), `
				UPDATE users SET storage_used_bytes = GREATEST(0, storage_used_bytes - $2), updated_at = NOW()
				WHERE id = $1
			`, uid, delta)
		}
	}

	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit space deletion")
		return
	}

	for _, b := range blobs {
		_ = h.Storage.DeleteBlob(b.storageKey)
		_ = h.Storage.DeleteThumbnail(b.nodeID, b.versionID)
	}
	if spaceRoot != "" {
		h.Storage.DeleteSpaceDir(spaceRoot, spaceID)
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) ListSpaceMembers(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	spaceID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	if _, _, err := h.Perm.CheckSpace(r.Context(), u.ID, spaceID); err != nil {
		writePermError(w, err)
		return
	}

	rows, err := h.Pool.Query(r.Context(), `
		SELECT sm.space_id, sm.user_id, sm.role, sm.created_at, u.id, u.email, u.name
		FROM space_members sm
		JOIN users u ON u.id = sm.user_id
		WHERE sm.space_id = $1
		ORDER BY CASE sm.role WHEN 'manager' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, LOWER(u.name) ASC
	`, spaceID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to list space members")
		return
	}
	defer rows.Close()

	items := make([]models.SpaceMember, 0)
	for rows.Next() {
		var m models.SpaceMember
		if err := rows.Scan(&m.SpaceID, &m.UserID, &m.Role, &m.CreatedAt, &m.User.ID, &m.User.Email, &m.User.Name); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan member")
			return
		}
		items = append(items, m)
	}
	models.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) AddSpaceMember(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	spaceID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	capab, sp, err := h.Perm.CheckSpace(r.Context(), u.ID, spaceID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanManage || sp.Type != "shared" {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Only shared space managers can add members")
		return
	}

	var req models.AddSpaceMemberRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	if !isValidMemberRole(req.Role) {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "role must be manager, editor, or viewer")
		return
	}

	var target models.UserSummary
	var isActive bool
	err = h.Pool.QueryRow(r.Context(), `SELECT id, email, name, is_active FROM users WHERE id = $1`, req.UserID).
		Scan(&target.ID, &target.Email, &target.Name, &isActive)
	if err != nil || !isActive {
		models.WriteError(w, http.StatusNotFound, "USER_NOT_FOUND", "Target user not found or inactive")
		return
	}

	var m models.SpaceMember
	err = h.Pool.QueryRow(r.Context(), `
		INSERT INTO space_members (space_id, user_id, role)
		VALUES ($1, $2, $3)
		RETURNING space_id, user_id, role, created_at
	`, spaceID, req.UserID, req.Role).Scan(&m.SpaceID, &m.UserID, &m.Role, &m.CreatedAt)
	if err != nil {
		if isUniqueViolation(err) {
			models.WriteError(w, http.StatusConflict, "MEMBER_EXISTS", "User is already a member of this space")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to add member")
		return
	}
	m.User = target
	h.emitAudit(r.Context(), r, security.SeverityMedium, security.EventPermissionChanged, &u.ID, "space:"+spaceID.String(), map[string]any{
		"action":         "space_member_added",
		"target_user_id": req.UserID.String(),
		"role":           req.Role,
	})
	models.WriteJSON(w, http.StatusCreated, m)
}

func (h *Handler) UpdateSpaceMember(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	spaceID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	targetUID, ok := parseUUIDParam(w, r, "user_id")
	if !ok {
		return
	}

	capab, sp, err := h.Perm.CheckSpace(r.Context(), u.ID, spaceID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanManage || sp.Type != "shared" {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Only shared space managers can update members")
		return
	}

	var req models.UpdateSpaceMemberRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	if !isValidMemberRole(req.Role) {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "role must be manager, editor, or viewer")
		return
	}

	if req.Role != "manager" {
		var otherManagers int
		_ = h.Pool.QueryRow(r.Context(), `
			SELECT COUNT(*) FROM space_members
			WHERE space_id = $1 AND role = 'manager' AND user_id != $2
		`, spaceID, targetUID).Scan(&otherManagers)
		if otherManagers == 0 {
			models.WriteError(w, http.StatusBadRequest, "LAST_MANAGER", "Space must retain at least one manager")
			return
		}
	}

	var m models.SpaceMember
	err = h.Pool.QueryRow(r.Context(), `
		UPDATE space_members sm
		SET role = $3
		FROM users u
		WHERE sm.space_id = $1 AND sm.user_id = $2 AND u.id = sm.user_id
		RETURNING sm.space_id, sm.user_id, sm.role, sm.created_at, u.id, u.email, u.name
	`, spaceID, targetUID, req.Role).Scan(&m.SpaceID, &m.UserID, &m.Role, &m.CreatedAt, &m.User.ID, &m.User.Email, &m.User.Name)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Space member not found")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to update member")
		return
	}
	if req.Role == "viewer" && h.Office != nil {
		h.Office.ForceSaveSpaceForUserAsync(spaceID, targetUID)
	}
	h.emitAudit(r.Context(), r, security.SeverityMedium, security.EventPermissionChanged, &u.ID, "space:"+spaceID.String(), map[string]any{
		"action":         "space_member_updated",
		"target_user_id": targetUID.String(),
		"role":           req.Role,
	})
	models.WriteJSON(w, http.StatusOK, m)
}

func (h *Handler) RemoveSpaceMember(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	spaceID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	targetUID, ok := parseUUIDParam(w, r, "user_id")
	if !ok {
		return
	}

	capab, sp, err := h.Perm.CheckSpace(r.Context(), u.ID, spaceID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanManage || sp.Type != "shared" {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Only shared space managers can remove members")
		return
	}

	var otherManagers int
	_ = h.Pool.QueryRow(r.Context(), `
		SELECT COUNT(*) FROM space_members
		WHERE space_id = $1 AND role = 'manager' AND user_id != $2
	`, spaceID, targetUID).Scan(&otherManagers)
	if otherManagers == 0 {
		models.WriteError(w, http.StatusBadRequest, "LAST_MANAGER", "Space must retain at least one manager")
		return
	}

	tag, err := h.Pool.Exec(r.Context(), `DELETE FROM space_members WHERE space_id = $1 AND user_id = $2`, spaceID, targetUID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to remove member")
		return
	}
	if tag.RowsAffected() == 0 {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Space member not found")
		return
	}
	if h.Office != nil {
		h.Office.ForceSaveSpaceForUserAsync(spaceID, targetUID)
	}
	h.emitAudit(r.Context(), r, security.SeverityMedium, security.EventPermissionChanged, &u.ID, "space:"+spaceID.String(), map[string]any{
		"action":         "space_member_removed",
		"target_user_id": targetUID.String(),
	})
	w.WriteHeader(http.StatusNoContent)
}

func isValidMemberRole(role string) bool {
	return role == "manager" || role == "editor" || role == "viewer"
}

func slugify(s string) string {
	var b strings.Builder
	lastDash := false
	for _, r := range strings.ToLower(s) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			lastDash = false
		} else if !lastDash && b.Len() > 0 {
			b.WriteByte('-')
			lastDash = true
		}
	}
	out := strings.Trim(b.String(), "-")
	if out == "" {
		return "space"
	}
	return out
}

// suppress unused warning if permissions isn't referenced directly outside CheckSpace
var _ = permissions.ErrForbidden
