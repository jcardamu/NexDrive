package handlers

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/security"
)

const (
	vaultTokenIssuer   = "nexdrive"
	vaultTokenTyp      = "vault"
	vaultHeaderName    = "X-Vault-Token"
	vaultFailKeyPrefix = "nexdrive:vault:fail:"
	vaultLockKeyPrefix = "nexdrive:vault:lock:"
	vaultRevKeyPrefix  = "nexdrive:vault:revoked:"
	vaultMaxFailures   = 5
	vaultLockDuration  = 15 * time.Minute

	webauthnChallengeTTL  = 5 * time.Minute
	webauthnRegKeyPrefix  = "nexdrive:webauthn:reg:"
	webauthnAuthKeyPrefix = "nexdrive:webauthn:login:"

	appPasswordAlphabet = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	appPasswordLen      = 32
)

// ---------------------------------------------------------------------------
// Vault JWT helpers
// ---------------------------------------------------------------------------

type vaultClaims struct {
	Typ string `json:"typ"`
	jwt.RegisteredClaims
}

func (h *Handler) vaultJWTSecret() []byte {
	base := "nexdrive-dev-vault-secret"
	if h.Cfg != nil && strings.TrimSpace(h.Cfg.JWTSecret) != "" {
		base = h.Cfg.JWTSecret
	}
	sum := sha256.Sum256([]byte("nexdrive-vault:" + base))
	return sum[:]
}

func signVaultToken(secret []byte, userID uuid.UUID, ttl time.Duration) (tokenStr string, jti string, exp time.Time, err error) {
	if ttl <= 0 {
		ttl = 10 * time.Minute
	}
	now := time.Now().UTC()
	exp = now.Add(ttl)
	jti = uuid.NewString()
	claims := vaultClaims{
		Typ: vaultTokenTyp,
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    vaultTokenIssuer,
			Subject:   userID.String(),
			ID:        jti,
			IssuedAt:  jwt.NewNumericDate(now),
			ExpiresAt: jwt.NewNumericDate(exp),
		},
	}
	tok := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	tokenStr, err = tok.SignedString(secret)
	return tokenStr, jti, exp, err
}

func parseVaultToken(secret []byte, tokenStr string) (userID uuid.UUID, jti string, exp time.Time, err error) {
	trimmed := strings.TrimSpace(tokenStr)
	if trimmed == "" {
		return uuid.Nil, "", time.Time{}, errors.New("missing vault token")
	}
	claims := &vaultClaims{}
	tok, err := jwt.ParseWithClaims(trimmed, claims, func(t *jwt.Token) (any, error) {
		if _, ok := t.Method.(*jwt.SigningMethodHMAC); !ok || t.Method.Alg() != jwt.SigningMethodHS256.Alg() {
			return nil, fmt.Errorf("unexpected signing method: %v", t.Header["alg"])
		}
		return secret, nil
	}, jwt.WithIssuer(vaultTokenIssuer))
	if err != nil || !tok.Valid {
		return uuid.Nil, "", time.Time{}, errors.New("invalid or expired vault token")
	}
	if claims.Typ != vaultTokenTyp {
		return uuid.Nil, "", time.Time{}, errors.New("invalid vault token type")
	}
	uid, err := uuid.Parse(claims.Subject)
	if err != nil {
		return uuid.Nil, "", time.Time{}, errors.New("invalid vault token subject")
	}
	if claims.ExpiresAt != nil {
		exp = claims.ExpiresAt.Time
	}
	return uid, claims.ID, exp, nil
}

func (h *Handler) validateVaultRequest(ctx context.Context, r *http.Request, userID uuid.UUID) (jti string, exp time.Time, valid bool) {
	raw := strings.TrimSpace(r.Header.Get(vaultHeaderName))
	if raw == "" {
		return "", time.Time{}, false
	}
	uid, parsedJTI, parsedExp, err := parseVaultToken(h.vaultJWTSecret(), raw)
	if err != nil || uid != userID {
		return "", time.Time{}, false
	}
	if h.RDB != nil && parsedJTI != "" {
		exists, rErr := h.RDB.Exists(ctx, vaultRevKeyPrefix+parsedJTI).Result()
		if rErr == nil && exists > 0 {
			return "", time.Time{}, false
		}
	}
	return parsedJTI, parsedExp, true
}

// ---------------------------------------------------------------------------
// Vault ("Caja Fuerte") handlers
// ---------------------------------------------------------------------------

// GetVaultStatus handles GET /api/v1/vault/status.
func (h *Handler) GetVaultStatus(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())

	var autoLock int
	configured := false
	err := h.Pool.QueryRow(r.Context(), `
		SELECT auto_lock_minutes FROM vault_configs WHERE user_id = $1
	`, u.ID).Scan(&autoLock)
	if err == nil {
		configured = true
	} else if !errors.Is(err, pgx.ErrNoRows) {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load vault configuration")
		return
	}
	if autoLock <= 0 {
		autoLock = 10
	}

	var itemCount int
	_ = h.Pool.QueryRow(r.Context(), `
		SELECT COUNT(*)
		FROM nodes n
		JOIN spaces s ON s.id = n.space_id
		LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $1
		WHERE n.is_vault = TRUE
		  AND n.trashed_at IS NULL
		  AND ((s.type = 'personal' AND s.owner_id = $1) OR (s.type = 'shared' AND sm.user_id IS NOT NULL))
	`, u.ID).Scan(&itemCount)

	_, _, unlocked := h.validateVaultRequest(r.Context(), r, u.ID)

	models.WriteJSON(w, http.StatusOK, models.VaultStatusResponse{
		Configured:      configured,
		Unlocked:        unlocked && configured,
		AutoLockMinutes: autoLock,
		ItemCount:       itemCount,
	})
}

// SetupVaultPIN handles POST /api/v1/vault/setup (requires Sudo Mode).
func (h *Handler) SetupVaultPIN(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	sudoOK, err := h.requireSudoMode(r.Context(), u.SessionID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to verify sudo state")
		return
	}
	if !sudoOK {
		models.WriteError(w, http.StatusForbidden, "SUDO_REQUIRED", "Recent password or 2FA verification (Sudo Mode) is required")
		return
	}

	var req models.VaultSetupRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	pin := strings.TrimSpace(req.PIN)
	if len(pin) < 4 || len(pin) > 32 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "PIN must be between 4 and 32 characters")
		return
	}

	autoLock := 10
	if req.AutoLockMinutes != nil {
		if *req.AutoLockMinutes < 1 || *req.AutoLockMinutes > 120 {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "auto_lock_minutes must be between 1 and 120")
			return
		}
		autoLock = *req.AutoLockMinutes
	}

	var existingHash string
	qErr := h.Pool.QueryRow(r.Context(), `SELECT pin_hash FROM vault_configs WHERE user_id = $1`, u.ID).Scan(&existingHash)
	if qErr == nil && strings.TrimSpace(req.CurrentPIN) != "" {
		ok, vErr := auth.VerifyPassword(strings.TrimSpace(req.CurrentPIN), existingHash)
		if vErr != nil || !ok {
			models.WriteError(w, http.StatusUnauthorized, "INVALID_PIN", "Current vault PIN is incorrect")
			return
		}
	}

	pinHash, err := auth.HashPassword(pin)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "HASH_ERROR", "Failed to hash vault PIN")
		return
	}

	if _, err := h.Pool.Exec(r.Context(), `
		INSERT INTO vault_configs (user_id, pin_hash, auto_lock_minutes, updated_at)
		VALUES ($1, $2, $3, NOW())
		ON CONFLICT (user_id) DO UPDATE
		SET pin_hash = EXCLUDED.pin_hash,
		    auto_lock_minutes = EXCLUDED.auto_lock_minutes,
		    updated_at = NOW()
	`, u.ID, pinHash, autoLock); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to save vault configuration")
		return
	}

	if h.RDB != nil {
		_ = h.RDB.Del(r.Context(), vaultFailKeyPrefix+u.ID.String(), vaultLockKeyPrefix+u.ID.String()).Err()
	}

	var itemCount int
	_ = h.Pool.QueryRow(r.Context(), `
		SELECT COUNT(*)
		FROM nodes n
		JOIN spaces s ON s.id = n.space_id
		WHERE s.owner_id = $1 AND n.is_vault = TRUE AND n.trashed_at IS NULL
	`, u.ID).Scan(&itemCount)

	h.auditLog(r.Context(), r, security.SeverityMedium, security.EventAdminAction, &u.ID, "vault:"+u.ID.String(), map[string]any{
		"action":            "vault_pin_configured",
		"auto_lock_minutes": autoLock,
	})

	models.WriteJSON(w, http.StatusOK, models.VaultStatusResponse{
		Configured:      true,
		Unlocked:        false,
		AutoLockMinutes: autoLock,
		ItemCount:       itemCount,
	})
}

// UnlockVault handles POST /api/v1/vault/unlock.
func (h *Handler) UnlockVault(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())

	lockKey := vaultLockKeyPrefix + u.ID.String()
	failKey := vaultFailKeyPrefix + u.ID.String()
	if h.RDB != nil {
		if ttl, err := h.RDB.TTL(r.Context(), lockKey).Result(); err == nil && ttl > 0 {
			w.Header().Set("Retry-After", fmt.Sprintf("%d", int(ttl.Seconds())+1))
			models.WriteError(w, http.StatusTooManyRequests, "VAULT_LOCKED", "Vault is temporarily locked due to too many failed PIN attempts")
			return
		}
	}

	var req models.VaultUnlockRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	pin := strings.TrimSpace(req.PIN)
	if pin == "" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "pin is required")
		return
	}

	var pinHash string
	var autoLock int
	err := h.Pool.QueryRow(r.Context(), `
		SELECT pin_hash, auto_lock_minutes FROM vault_configs WHERE user_id = $1
	`, u.ID).Scan(&pinHash, &autoLock)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusBadRequest, "VAULT_NOT_CONFIGURED", "Configure a vault PIN first")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load vault configuration")
		return
	}
	if autoLock <= 0 {
		autoLock = 10
	}

	ok, vErr := auth.VerifyPassword(pin, pinHash)
	if vErr != nil || !ok {
		if h.RDB != nil {
			fails, iErr := h.RDB.Incr(r.Context(), failKey).Result()
			if iErr == nil {
				_ = h.RDB.Expire(r.Context(), failKey, vaultLockDuration).Err()
				if fails >= vaultMaxFailures {
					_ = h.RDB.Set(r.Context(), lockKey, "1", vaultLockDuration).Err()
					_ = h.RDB.Del(r.Context(), failKey).Err()
					h.auditLog(r.Context(), r, security.SeverityHigh, security.EventAccountLocked, &u.ID, "vault:"+u.ID.String(), map[string]any{
						"reason": "vault_pin_failures",
					})
					w.Header().Set("Retry-After", fmt.Sprintf("%d", int(vaultLockDuration.Seconds())))
					models.WriteError(w, http.StatusTooManyRequests, "VAULT_LOCKED", "Too many failed vault PIN attempts")
					return
				}
			}
		}
		models.WriteError(w, http.StatusUnauthorized, "INVALID_PIN", "Incorrect vault PIN")
		return
	}

	if h.RDB != nil {
		_ = h.RDB.Del(r.Context(), failKey, lockKey).Err()
	}

	ttl := time.Duration(autoLock) * time.Minute
	token, _, exp, err := signVaultToken(h.vaultJWTSecret(), u.ID, ttl)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to generate vault token")
		return
	}

	models.WriteJSON(w, http.StatusOK, models.VaultUnlockResponse{
		VaultToken: token,
		ExpiresAt:  exp,
		ExpiresIn:  int(ttl.Seconds()),
	})
}

// LockVault handles POST /api/v1/vault/lock.
func (h *Handler) LockVault(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	if raw := strings.TrimSpace(r.Header.Get(vaultHeaderName)); raw != "" {
		if uid, jti, exp, err := parseVaultToken(h.vaultJWTSecret(), raw); err == nil && uid == u.ID && jti != "" && h.RDB != nil {
			rem := time.Until(exp)
			if rem < time.Second {
				rem = time.Second
			}
			_ = h.RDB.Set(r.Context(), vaultRevKeyPrefix+jti, "1", rem).Err()
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

// ListVaultNodes handles GET /api/v1/vault/nodes.
func (h *Handler) ListVaultNodes(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	if _, _, valid := h.validateVaultRequest(r.Context(), r, u.ID); !valid {
		models.WriteError(w, http.StatusForbidden, "VAULT_LOCKED", "Valid X-Vault-Token header is required to access vault files")
		return
	}

	limit, offset := parsePagination(r, 100, 500)

	var total int64
	if err := h.Pool.QueryRow(r.Context(), `
		SELECT COUNT(*)
		FROM nodes n
		JOIN spaces s ON s.id = n.space_id
		LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $1
		WHERE n.is_vault = TRUE
		  AND n.trashed_at IS NULL
		  AND ((s.type = 'personal' AND s.owner_id = $1) OR (s.type = 'shared' AND sm.user_id IS NOT NULL))
	`, u.ID).Scan(&total); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to count vault nodes")
		return
	}

	rows, err := h.Pool.Query(r.Context(), `
		SELECT n.id, n.space_id, n.parent_id, n.name, n.is_folder, n.mime_type, n.size_bytes,
		       n.sha256, n.current_version_id, n.thumbnail_status, n.scan_status, n.quarantined_at,
		       n.created_by, EXISTS(SELECT 1 FROM user_stars us WHERE us.user_id = $1 AND us.node_id = n.id) AS is_starred,
		       n.is_vault, n.created_at, n.updated_at
		FROM nodes n
		JOIN spaces s ON s.id = n.space_id
		LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $1
		WHERE n.is_vault = TRUE
		  AND n.trashed_at IS NULL
		  AND ((s.type = 'personal' AND s.owner_id = $1) OR (s.type = 'shared' AND sm.user_id IS NOT NULL))
		ORDER BY n.is_folder DESC, LOWER(n.name) ASC
		LIMIT $2 OFFSET $3
	`, u.ID, limit, offset)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to list vault nodes")
		return
	}
	defer rows.Close()

	items := make([]models.Node, 0)
	for rows.Next() {
		var n models.Node
		if err := rows.Scan(
			&n.ID, &n.SpaceID, &n.ParentID, &n.Name, &n.IsFolder, &n.MimeType, &n.SizeBytes,
			&n.Sha256, &n.CurrentVersionID, &n.ThumbnailStatus, &n.ScanStatus, &n.QuarantinedAt,
			&n.CreatedBy, &n.IsStarred, &n.IsVault, &n.CreatedAt, &n.UpdatedAt,
		); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan vault node")
			return
		}
		items = append(items, n)
	}
	if err := rows.Err(); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to read vault nodes")
		return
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

func checkToggleVaultAllowed(reqIsVault, currentlyVault, hasVaultPIN, vaultUnlocked bool) (status int, code string, msg string) {
	if reqIsVault && !hasVaultPIN {
		return http.StatusBadRequest, "VAULT_NOT_CONFIGURED", "Debes configurar primero un PIN en la Caja Fuerte antes de mover archivos."
	}
	if (!reqIsVault || currentlyVault) && !vaultUnlocked {
		return http.StatusForbidden, "VAULT_LOCKED", "Unlock your Vault (X-Vault-Token) to remove files from the Vault"
	}
	return 0, "", ""
}

// ToggleNodeVault handles POST /api/v1/nodes/{id}/vault.
func (h *Handler) ToggleNodeVault(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}

	var req models.ToggleVaultRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	capab, node, err := h.Perm.CheckNode(r.Context(), u.ID, nodeID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanWrite {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission required to move node into or out of the Vault")
		return
	}

	var currentlyVault bool
	if err := h.Pool.QueryRow(r.Context(), `SELECT is_vault FROM nodes WHERE id = $1`, nodeID).Scan(&currentlyVault); err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Node not found")
		return
	}

	hasVaultPIN := false
	if req.IsVault {
		var autoLock int
		cfgErr := h.Pool.QueryRow(r.Context(), `SELECT auto_lock_minutes FROM vault_configs WHERE user_id = $1`, u.ID).Scan(&autoLock)
		if cfgErr == nil {
			hasVaultPIN = true
		} else if !errors.Is(cfgErr, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load vault configuration")
			return
		}
	}

	vaultUnlocked := false
	if !req.IsVault || currentlyVault {
		_, _, vaultUnlocked = h.validateVaultRequest(r.Context(), r, u.ID)
	}

	if status, code, msg := checkToggleVaultAllowed(req.IsVault, currentlyVault, hasVaultPIN, vaultUnlocked); status != 0 {
		models.WriteError(w, status, code, msg)
		return
	}

	if _, err := h.Pool.Exec(r.Context(), `
		UPDATE nodes SET is_vault = $2, updated_at = NOW() WHERE id = $1
	`, nodeID, req.IsVault); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to update node vault status")
		return
	}

	out := nodeRecordToModel(node, h.isNodeStarred(r.Context(), u.ID, nodeID), capab.EffectiveRole, nil)
	out.IsVault = req.IsVault
	models.WriteJSON(w, http.StatusOK, out)
}

// ---------------------------------------------------------------------------
// App Passwords (WebDAV)
// ---------------------------------------------------------------------------

func generateAppPassword() (string, error) {
	buf := make([]byte, appPasswordLen)
	max := big.NewInt(int64(len(appPasswordAlphabet)))
	for i := 0; i < appPasswordLen; i++ {
		n, err := rand.Int(rand.Reader, max)
		if err != nil {
			return "", err
		}
		buf[i] = appPasswordAlphabet[n.Int64()]
	}
	return string(buf), nil
}

func hashAppPassword(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

// ListAppPasswords handles GET /api/v1/auth/app-passwords.
func (h *Handler) ListAppPasswords(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	rows, err := h.Pool.Query(r.Context(), `
		SELECT id, name, scopes, last_used_at, created_at
		FROM app_passwords
		WHERE user_id = $1
		ORDER BY created_at DESC
	`, u.ID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to list app passwords")
		return
	}
	defer rows.Close()

	items := make([]models.AppPassword, 0)
	for rows.Next() {
		var ap models.AppPassword
		if err := rows.Scan(&ap.ID, &ap.Name, &ap.Scopes, &ap.LastUsedAt, &ap.CreatedAt); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan app password")
			return
		}
		items = append(items, ap)
	}
	if err := rows.Err(); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to iterate app passwords")
		return
	}

	models.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

// CreateAppPassword handles POST /api/v1/auth/app-passwords.
func (h *Handler) CreateAppPassword(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.CreateAppPasswordRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	name := strings.TrimSpace(req.Name)
	if name == "" || len(name) > 80 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "name must be 1..80 characters")
		return
	}
	scopes := strings.TrimSpace(req.Scopes)
	if scopes == "" {
		scopes = "webdav"
	}

	raw, err := generateAppPassword()
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to generate app password")
		return
	}
	tokenHash := hashAppPassword(raw)

	var out models.CreateAppPasswordResponse
	if err := h.Pool.QueryRow(r.Context(), `
		INSERT INTO app_passwords (user_id, name, token_hash, scopes)
		VALUES ($1, $2, $3, $4)
		RETURNING id, name, scopes, created_at
	`, u.ID, name, tokenHash, scopes).Scan(&out.ID, &out.Name, &out.Scopes, &out.CreatedAt); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to create app password")
		return
	}
	out.Password = raw

	h.auditLog(r.Context(), r, security.SeverityLow, security.EventAdminAction, &u.ID, "app_password:"+out.ID.String(), map[string]any{
		"action": "app_password_created",
		"name":   name,
		"scopes": scopes,
	})
	models.WriteJSON(w, http.StatusCreated, out)
}

// DeleteAppPassword handles DELETE /api/v1/auth/app-passwords/{id}.
func (h *Handler) DeleteAppPassword(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	id, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}

	tag, err := h.Pool.Exec(r.Context(), `DELETE FROM app_passwords WHERE id = $1 AND user_id = $2`, id, u.ID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to delete app password")
		return
	}
	if tag.RowsAffected() == 0 {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "App password not found")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityLow, security.EventAdminAction, &u.ID, "app_password:"+id.String(), map[string]any{
		"action": "app_password_revoked",
	})
	w.WriteHeader(http.StatusNoContent)
}

// ---------------------------------------------------------------------------
// Minimal RFC 8949 CBOR decoder & COSE WebAuthn public key verification
// (pure Go stdlib — zero external WebAuthn dependencies)
// ---------------------------------------------------------------------------

type cborDecoder struct {
	data []byte
	pos  int
}

func (d *cborDecoder) readByte() (byte, error) {
	if d.pos >= len(d.data) {
		return 0, errors.New("cbor: unexpected EOF")
	}
	b := d.data[d.pos]
	d.pos++
	return b, nil
}

func (d *cborDecoder) readBytes(n int) ([]byte, error) {
	if n < 0 || d.pos+n > len(d.data) {
		return nil, errors.New("cbor: unexpected EOF reading bytes")
	}
	out := d.data[d.pos : d.pos+n]
	d.pos += n
	return out, nil
}

func (d *cborDecoder) readArg(ai byte) (uint64, error) {
	switch {
	case ai < 24:
		return uint64(ai), nil
	case ai == 24:
		b, err := d.readByte()
		return uint64(b), err
	case ai == 25:
		bs, err := d.readBytes(2)
		if err != nil {
			return 0, err
		}
		return uint64(binary.BigEndian.Uint16(bs)), nil
	case ai == 26:
		bs, err := d.readBytes(4)
		if err != nil {
			return 0, err
		}
		return uint64(binary.BigEndian.Uint32(bs)), nil
	case ai == 27:
		bs, err := d.readBytes(8)
		if err != nil {
			return 0, err
		}
		return binary.BigEndian.Uint64(bs), nil
	default:
		return 0, fmt.Errorf("cbor: unsupported additional info %d", ai)
	}
}

func (d *cborDecoder) decode() (any, error) {
	if d.pos >= len(d.data) {
		return nil, errors.New("cbor: unexpected EOF")
	}
	ib := d.data[d.pos]
	d.pos++
	major := ib >> 5
	ai := ib & 0x1f

	switch major {
	case 0: // unsigned integer
		val, err := d.readArg(ai)
		if err != nil {
			return nil, err
		}
		return val, nil
	case 1: // negative integer (-1 - n)
		val, err := d.readArg(ai)
		if err != nil {
			return nil, err
		}
		return -1 - int64(val), nil
	case 2: // byte string
		n, err := d.readArg(ai)
		if err != nil {
			return nil, err
		}
		if n > 1<<20 {
			return nil, errors.New("cbor: byte string too large")
		}
		bs, err := d.readBytes(int(n))
		if err != nil {
			return nil, err
		}
		cp := make([]byte, len(bs))
		copy(cp, bs)
		return cp, nil
	case 3: // text string
		n, err := d.readArg(ai)
		if err != nil {
			return nil, err
		}
		if n > 1<<20 {
			return nil, errors.New("cbor: text string too large")
		}
		bs, err := d.readBytes(int(n))
		if err != nil {
			return nil, err
		}
		return string(bs), nil
	case 4: // array
		n, err := d.readArg(ai)
		if err != nil {
			return nil, err
		}
		if n > 10000 {
			return nil, errors.New("cbor: array too large")
		}
		arr := make([]any, 0, int(n))
		for i := uint64(0); i < n; i++ {
			v, err := d.decode()
			if err != nil {
				return nil, err
			}
			arr = append(arr, v)
		}
		return arr, nil
	case 5: // map
		n, err := d.readArg(ai)
		if err != nil {
			return nil, err
		}
		if n > 10000 {
			return nil, errors.New("cbor: map too large")
		}
		m := make(map[any]any, int(n))
		for i := uint64(0); i < n; i++ {
			k, err := d.decode()
			if err != nil {
				return nil, err
			}
			v, err := d.decode()
			if err != nil {
				return nil, err
			}
			m[k] = v
		}
		return m, nil
	case 6: // semantic tag (skip tag number, decode content)
		if _, err := d.readArg(ai); err != nil {
			return nil, err
		}
		return d.decode()
	case 7: // simple / float
		switch ai {
		case 20:
			return false, nil
		case 21:
			return true, nil
		case 22, 23:
			return nil, nil
		case 24:
			b, err := d.readByte()
			return b, err
		case 25:
			_, err := d.readBytes(2)
			return nil, err
		case 26:
			_, err := d.readBytes(4)
			return nil, err
		case 27:
			_, err := d.readBytes(8)
			return nil, err
		default:
			return nil, fmt.Errorf("cbor: unsupported simple value %d", ai)
		}
	default:
		return nil, fmt.Errorf("cbor: unknown major type %d", major)
	}
}

func cborDecode(data []byte) (any, error) {
	dec := &cborDecoder{data: data}
	return dec.decode()
}

func cborMapIntKey(m map[any]any, key int64) (any, bool) {
	if key >= 0 {
		if v, ok := m[uint64(key)]; ok {
			return v, true
		}
	}
	v, ok := m[key]
	return v, ok
}

func cborToInt64(v any) (int64, bool) {
	switch n := v.(type) {
	case uint64:
		return int64(n), true
	case int64:
		return n, true
	default:
		return 0, false
	}
}

// parseCOSEPublicKey parses a CBOR-encoded COSE_Key (ES256 P-256 or RS256).
func parseCOSEPublicKey(coseBytes []byte) (crypto.PublicKey, int64, error) {
	val, err := cborDecode(coseBytes)
	if err != nil {
		return nil, 0, fmt.Errorf("decode COSE key: %w", err)
	}
	m, ok := val.(map[any]any)
	if !ok {
		return nil, 0, errors.New("COSE key is not a CBOR map")
	}

	ktyRaw, ok := cborMapIntKey(m, 1)
	if !ok {
		return nil, 0, errors.New("COSE key missing kty (1)")
	}
	kty, ok := cborToInt64(ktyRaw)
	if !ok {
		return nil, 0, errors.New("COSE key invalid kty")
	}

	var alg int64
	if algRaw, ok := cborMapIntKey(m, 3); ok {
		alg, _ = cborToInt64(algRaw)
	}

	switch kty {
	case 2: // EC2
		crvRaw, ok := cborMapIntKey(m, -1)
		if !ok {
			return nil, 0, errors.New("COSE EC2 key missing crv (-1)")
		}
		crv, ok := cborToInt64(crvRaw)
		if !ok || crv != 1 {
			return nil, 0, fmt.Errorf("unsupported COSE EC2 curve %v (only P-256 supported)", crvRaw)
		}
		xRaw, okX := cborMapIntKey(m, -2)
		yRaw, okY := cborMapIntKey(m, -3)
		xBytes, okXB := xRaw.([]byte)
		yBytes, okYB := yRaw.([]byte)
		if !okX || !okY || !okXB || !okYB || len(xBytes) == 0 || len(yBytes) == 0 {
			return nil, 0, errors.New("COSE EC2 key missing x/y coordinates")
		}
		curve := elliptic.P256()
		x := new(big.Int).SetBytes(xBytes)
		y := new(big.Int).SetBytes(yBytes)
		if !curve.IsOnCurve(x, y) {
			return nil, 0, errors.New("COSE EC2 public key point is not on P-256 curve")
		}
		if alg == 0 {
			alg = -7 // ES256
		}
		return &ecdsa.PublicKey{Curve: curve, X: x, Y: y}, alg, nil

	case 3: // RSA
		nRaw, okN := cborMapIntKey(m, -1)
		eRaw, okE := cborMapIntKey(m, -2)
		nBytes, okNB := nRaw.([]byte)
		eBytes, okEB := eRaw.([]byte)
		if !okN || !okE || !okNB || !okEB || len(nBytes) == 0 || len(eBytes) == 0 {
			return nil, 0, errors.New("COSE RSA key missing n/e parameters")
		}
		n := new(big.Int).SetBytes(nBytes)
		eInt := new(big.Int).SetBytes(eBytes)
		if !eInt.IsInt64() || eInt.Int64() <= 0 || eInt.Int64() > (1<<31-1) {
			return nil, 0, errors.New("invalid COSE RSA exponent")
		}
		if alg == 0 {
			alg = -257 // RS256
		}
		return &rsa.PublicKey{N: n, E: int(eInt.Int64())}, alg, nil

	default:
		return nil, 0, fmt.Errorf("unsupported COSE key type %d", kty)
	}
}

func parseStoredWebAuthnPublicKey(raw []byte) (crypto.PublicKey, error) {
	if pub, _, err := parseCOSEPublicKey(raw); err == nil {
		return pub, nil
	}
	return x509.ParsePKIXPublicKey(raw)
}

type parsedAuthData struct {
	rpIDHash    []byte
	flags       byte
	signCount   uint32
	credID      []byte
	coseKeyData []byte
}

func parseAuthenticatorData(authData []byte) (parsedAuthData, error) {
	if len(authData) < 37 {
		return parsedAuthData{}, errors.New("authenticatorData too short")
	}
	out := parsedAuthData{
		rpIDHash:  authData[0:32],
		flags:     authData[32],
		signCount: binary.BigEndian.Uint32(authData[33:37]),
	}
	const flagAttestedCredData = 0x40
	if out.flags&flagAttestedCredData != 0 {
		// 37..53: 16-byte AAGUID, 53..55: credIDLen
		if len(authData) < 55 {
			return parsedAuthData{}, errors.New("attested credential data truncated")
		}
		credIDLen := int(binary.BigEndian.Uint16(authData[53:55]))
		if len(authData) < 55+credIDLen {
			return parsedAuthData{}, errors.New("credential ID truncated")
		}
		out.credID = make([]byte, credIDLen)
		copy(out.credID, authData[55:55+credIDLen])
		rest := authData[55+credIDLen:]
		if len(rest) > 0 {
			out.coseKeyData = make([]byte, len(rest))
			copy(out.coseKeyData, rest)
		}
	}
	return out, nil
}

func decodeBase64URL(s string) ([]byte, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(s), "=")
	if trimmed == "" {
		return nil, errors.New("empty base64url string")
	}
	if b, err := base64.RawURLEncoding.DecodeString(trimmed); err == nil {
		return b, nil
	}
	return base64.RawStdEncoding.DecodeString(trimmed)
}

type webauthnClientData struct {
	Type      string `json:"type"`
	Challenge string `json:"challenge"`
	Origin    string `json:"origin"`
}

func verifyClientDataJSON(raw []byte, expectedType, expectedChallenge string, allowedOrigins []string) (webauthnClientData, error) {
	var cd webauthnClientData
	if err := json.Unmarshal(raw, &cd); err != nil {
		return cd, fmt.Errorf("invalid clientDataJSON: %w", err)
	}
	if cd.Type != expectedType {
		return cd, fmt.Errorf("unexpected clientData type %q (want %q)", cd.Type, expectedType)
	}
	gotChal := strings.TrimRight(strings.TrimSpace(cd.Challenge), "=")
	wantChal := strings.TrimRight(strings.TrimSpace(expectedChallenge), "=")
	if gotChal == "" || subtle.ConstantTimeCompare([]byte(gotChal), []byte(wantChal)) != 1 {
		return cd, errors.New("clientData challenge mismatch")
	}
	originNorm := strings.TrimRight(strings.ToLower(strings.TrimSpace(cd.Origin)), "/")
	originOK := false
	for _, ao := range allowedOrigins {
		if strings.TrimRight(strings.ToLower(strings.TrimSpace(ao)), "/") == originNorm {
			originOK = true
			break
		}
	}
	if !originOK {
		return cd, fmt.Errorf("clientData origin %q is not allowed", cd.Origin)
	}
	return cd, nil
}

func verifyWebAuthnSignature(storedKeyBytes, authData, clientDataJSON, signature []byte) error {
	pub, err := parseStoredWebAuthnPublicKey(storedKeyBytes)
	if err != nil {
		return fmt.Errorf("parse stored public key: %w", err)
	}
	cdHash := sha256.Sum256(clientDataJSON)
	signed := make([]byte, 0, len(authData)+len(cdHash))
	signed = append(signed, authData...)
	signed = append(signed, cdHash[:]...)
	digest := sha256.Sum256(signed)

	switch k := pub.(type) {
	case *ecdsa.PublicKey:
		if !ecdsa.VerifyASN1(k, digest[:], signature) {
			return errors.New("ECDSA signature verification failed")
		}
		return nil
	case *rsa.PublicKey:
		if err := rsa.VerifyPKCS1v15(k, crypto.SHA256, digest[:], signature); err != nil {
			return fmt.Errorf("RSA signature verification failed: %w", err)
		}
		return nil
	default:
		return errors.New("unsupported public key type")
	}
}

func (h *Handler) webauthnRPIDAndOrigins(r *http.Request) (rpID string, allowedOrigins []string) {
	originSet := make(map[string]struct{})
	addOrigin := func(raw string) {
		trimmed := strings.TrimRight(strings.TrimSpace(raw), "/")
		if trimmed != "" {
			originSet[strings.ToLower(trimmed)] = struct{}{}
		}
	}

	if h.Cfg != nil && strings.TrimSpace(h.Cfg.PublicURL) != "" {
		if u, err := url.Parse(strings.TrimSpace(h.Cfg.PublicURL)); err == nil && u.Host != "" {
			rpID = u.Hostname()
			addOrigin(u.Scheme + "://" + u.Host)
		}
	}
	if r != nil {
		if reqOrigin := strings.TrimSpace(r.Header.Get("Origin")); reqOrigin != "" {
			if u, err := url.Parse(reqOrigin); err == nil && u.Host != "" {
				// Allow matching hostname (e.g. localhost or PUBLIC_URL hostname)
				if rpID == "" || strings.EqualFold(u.Hostname(), rpID) || strings.EqualFold(u.Hostname(), "localhost") {
					if rpID == "" {
						rpID = u.Hostname()
					}
					addOrigin(u.Scheme + "://" + u.Host)
				}
			}
		}
		if rpID == "" && r.Host != "" {
			host := r.Host
			if hOnly, _, err := net.SplitHostPort(host); err == nil {
				host = hOnly
			}
			rpID = host
			scheme := "http"
			if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
				scheme = "https"
			}
			addOrigin(scheme + "://" + r.Host)
		}
	}
	if rpID == "" {
		rpID = "localhost"
	}
	for o := range originSet {
		allowedOrigins = append(allowedOrigins, o)
	}
	return rpID, allowedOrigins
}

func extractAuthDataFromAttestation(attObj []byte) ([]byte, error) {
	val, err := cborDecode(attObj)
	if err != nil {
		return nil, fmt.Errorf("decode attestationObject: %w", err)
	}
	m, ok := val.(map[any]any)
	if !ok {
		return nil, errors.New("attestationObject is not a CBOR map")
	}
	raw, ok := m["authData"]
	if !ok {
		return nil, errors.New("attestationObject missing authData")
	}
	bs, ok := raw.([]byte)
	if !ok || len(bs) == 0 {
		return nil, errors.New("attestationObject authData is invalid")
	}
	return bs, nil
}

// ---------------------------------------------------------------------------
// WebAuthn Passkey handlers
// ---------------------------------------------------------------------------

type webauthnChallengeRecord struct {
	Challenge string `json:"challenge"`
	RPID      string `json:"rp_id"`
	UserID    string `json:"user_id,omitempty"`
}

// ListPasskeys handles GET /api/v1/auth/passkeys.
func (h *Handler) ListPasskeys(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	rows, err := h.Pool.Query(r.Context(), `
		SELECT id, credential_id, name, transports, created_at, last_used_at
		FROM webauthn_credentials
		WHERE user_id = $1
		ORDER BY created_at DESC
	`, u.ID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to list passkeys")
		return
	}
	defer rows.Close()

	items := make([]models.WebAuthnCredentialInfo, 0)
	for rows.Next() {
		var c models.WebAuthnCredentialInfo
		if err := rows.Scan(&c.ID, &c.CredentialID, &c.Name, &c.Transports, &c.CreatedAt, &c.LastUsedAt); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan passkey")
			return
		}
		items = append(items, c)
	}
	if err := rows.Err(); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to iterate passkeys")
		return
	}

	models.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

// DeletePasskey handles DELETE /api/v1/auth/passkeys/{id}.
func (h *Handler) DeletePasskey(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	id, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}

	tag, err := h.Pool.Exec(r.Context(), `DELETE FROM webauthn_credentials WHERE id = $1 AND user_id = $2`, id, u.ID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to delete passkey")
		return
	}
	if tag.RowsAffected() == 0 {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Passkey not found")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityMedium, security.EventAdminAction, &u.ID, "passkey:"+id.String(), map[string]any{
		"action": "passkey_deleted",
	})
	w.WriteHeader(http.StatusNoContent)
}

// BeginPasskeyRegister handles POST /api/v1/auth/passkeys/register/begin.
func (h *Handler) BeginPasskeyRegister(w http.ResponseWriter, r *http.Request) {
	if h.RDB == nil {
		models.WriteError(w, http.StatusServiceUnavailable, "REDIS_UNAVAILABLE", "Challenge store is unavailable")
		return
	}
	u, _ := auth.UserFromContext(r.Context())
	user, err := h.loadUserByID(r.Context(), u.ID)
	if err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "User not found")
		return
	}

	chalBytes := make([]byte, 32)
	if _, err := rand.Read(chalBytes); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to generate WebAuthn challenge")
		return
	}
	challenge := base64.RawURLEncoding.EncodeToString(chalBytes)
	rpID, _ := h.webauthnRPIDAndOrigins(r)

	rec := webauthnChallengeRecord{
		Challenge: challenge,
		RPID:      rpID,
		UserID:    user.ID.String(),
	}
	rawRec, _ := json.Marshal(rec)
	if err := h.RDB.Set(r.Context(), webauthnRegKeyPrefix+challenge, rawRec, webauthnChallengeTTL).Err(); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "REDIS_ERROR", "Failed to store WebAuthn challenge")
		return
	}

	exclude := make([]map[string]any, 0)
	if rows, qErr := h.Pool.Query(r.Context(), `SELECT credential_id FROM webauthn_credentials WHERE user_id = $1`, user.ID); qErr == nil {
		for rows.Next() {
			var cid string
			if err := rows.Scan(&cid); err == nil {
				exclude = append(exclude, map[string]any{"type": "public-key", "id": cid})
			}
		}
		rows.Close()
	}

	models.WriteJSON(w, http.StatusOK, map[string]any{
		"challenge": challenge,
		"rp": map[string]any{
			"name": "NexDrive",
			"id":   rpID,
		},
		"user": map[string]any{
			"id":          base64.RawURLEncoding.EncodeToString([]byte(user.ID.String())),
			"name":        user.Email,
			"displayName": user.Name,
		},
		"pubKeyCredParams": []map[string]any{
			{"type": "public-key", "alg": -7},
			{"type": "public-key", "alg": -257},
		},
		"timeout":     60000,
		"attestation": "none",
		"authenticatorSelection": map[string]any{
			"residentKey":      "preferred",
			"userVerification": "preferred",
		},
		"excludeCredentials": exclude,
	})
}

// FinishPasskeyRegister handles POST /api/v1/auth/passkeys/register/finish.
func (h *Handler) FinishPasskeyRegister(w http.ResponseWriter, r *http.Request) {
	if h.RDB == nil {
		models.WriteError(w, http.StatusServiceUnavailable, "REDIS_UNAVAILABLE", "Challenge store is unavailable")
		return
	}
	u, _ := auth.UserFromContext(r.Context())

	var payload struct {
		ID            string `json:"id"`
		RawID         string `json:"rawId"`
		Name          string `json:"name"`
		PublicKeySPKI string `json:"public_key_spki"`
		Transports    []string `json:"transports"`
		Response      struct {
			ClientDataJSON    string   `json:"clientDataJSON"`
			AttestationObject string   `json:"attestationObject"`
			AuthenticatorData string   `json:"authenticatorData"`
			PublicKey         string   `json:"publicKey"`
			Transports        []string `json:"transports"`
		} `json:"response"`
	}
	if err := models.DecodeJSON(w, r, &payload); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	credID := strings.TrimSpace(payload.ID)
	if credID == "" {
		credID = strings.TrimSpace(payload.RawID)
	}
	if credID == "" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "credential id is required")
		return
	}

	cdBytes, err := decodeBase64URL(payload.Response.ClientDataJSON)
	if err != nil {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "invalid clientDataJSON encoding")
		return
	}
	var peekCD webauthnClientData
	if err := json.Unmarshal(cdBytes, &peekCD); err != nil || strings.TrimSpace(peekCD.Challenge) == "" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "invalid clientDataJSON payload")
		return
	}
	chalKey := strings.TrimRight(strings.TrimSpace(peekCD.Challenge), "=")

	rawRec, err := h.RDB.GetDel(r.Context(), webauthnRegKeyPrefix+chalKey).Result()
	if err != nil || rawRec == "" {
		models.WriteError(w, http.StatusBadRequest, "INVALID_CHALLENGE", "WebAuthn challenge expired or not found")
		return
	}
	var rec webauthnChallengeRecord
	if err := json.Unmarshal([]byte(rawRec), &rec); err != nil || rec.UserID != u.ID.String() {
		models.WriteError(w, http.StatusForbidden, "INVALID_CHALLENGE", "WebAuthn challenge does not belong to this user")
		return
	}

	rpID, allowedOrigins := h.webauthnRPIDAndOrigins(r)
	if rec.RPID != "" {
		rpID = rec.RPID
	}
	if _, err := verifyClientDataJSON(cdBytes, "webauthn.create", rec.Challenge, allowedOrigins); err != nil {
		models.WriteError(w, http.StatusBadRequest, "WEBAUTHN_VERIFY_FAILED", err.Error())
		return
	}

	var storedKeyBytes []byte
	if strings.TrimSpace(payload.Response.AttestationObject) != "" {
		attBytes, aErr := decodeBase64URL(payload.Response.AttestationObject)
		if aErr != nil {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "invalid attestationObject encoding")
			return
		}
		authDataBytes, eErr := extractAuthDataFromAttestation(attBytes)
		if eErr != nil {
			models.WriteError(w, http.StatusBadRequest, "WEBAUTHN_VERIFY_FAILED", eErr.Error())
			return
		}
		ad, pErr := parseAuthenticatorData(authDataBytes)
		if pErr != nil {
			models.WriteError(w, http.StatusBadRequest, "WEBAUTHN_VERIFY_FAILED", pErr.Error())
			return
		}
		wantRPIDHash := sha256.Sum256([]byte(rpID))
		if subtle.ConstantTimeCompare(ad.rpIDHash, wantRPIDHash[:]) != 1 {
			models.WriteError(w, http.StatusBadRequest, "WEBAUTHN_VERIFY_FAILED", "rpIdHash mismatch")
			return
		}
		if ad.flags&0x01 == 0 {
			models.WriteError(w, http.StatusBadRequest, "WEBAUTHN_VERIFY_FAILED", "user presence flag not set")
			return
		}
		if len(ad.coseKeyData) > 0 {
			if _, _, kErr := parseCOSEPublicKey(ad.coseKeyData); kErr == nil {
				storedKeyBytes = ad.coseKeyData
			}
		}
	}

	// Fallback: accept client-supplied SPKI DER public key if attestationObject omitted COSE key.
	if len(storedKeyBytes) == 0 {
		spkiB64 := strings.TrimSpace(payload.PublicKeySPKI)
		if spkiB64 == "" {
			spkiB64 = strings.TrimSpace(payload.Response.PublicKey)
		}
		if spkiB64 == "" {
			models.WriteError(w, http.StatusBadRequest, "WEBAUTHN_VERIFY_FAILED", "No valid COSE or SPKI public key found in registration response")
			return
		}
		spkiBytes, sErr := decodeBase64URL(spkiB64)
		if sErr != nil {
			models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "invalid public key encoding")
			return
		}
		if _, err := parseStoredWebAuthnPublicKey(spkiBytes); err != nil {
			models.WriteError(w, http.StatusBadRequest, "WEBAUTHN_VERIFY_FAILED", "invalid public key: "+err.Error())
			return
		}
		storedKeyBytes = spkiBytes
	}

	name := strings.TrimSpace(payload.Name)
	if name == "" {
		name = "Passkey"
	}
	if len(name) > 100 {
		name = name[:100]
	}
	transports := payload.Response.Transports
	if len(transports) == 0 {
		transports = payload.Transports
	}
	transportsStr := strings.Join(transports, ",")

	var info models.WebAuthnCredentialInfo
	err = h.Pool.QueryRow(r.Context(), `
		INSERT INTO webauthn_credentials (user_id, credential_id, public_key_cose, sign_count, name, transports)
		VALUES ($1, $2, $3, 0, $4, $5)
		RETURNING id, credential_id, name, transports, created_at, last_used_at
	`, u.ID, credID, storedKeyBytes, name, transportsStr).Scan(
		&info.ID, &info.CredentialID, &info.Name, &info.Transports, &info.CreatedAt, &info.LastUsedAt,
	)
	if err != nil {
		if isUniqueViolation(err) {
			models.WriteError(w, http.StatusConflict, "PASSKEY_EXISTS", "This passkey is already registered")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to save passkey")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityMedium, security.EventAdminAction, &u.ID, "passkey:"+info.ID.String(), map[string]any{
		"action": "passkey_registered",
		"name":   name,
	})
	models.WriteJSON(w, http.StatusCreated, info)
}

// BeginPasskeyLogin handles POST /api/v1/auth/passkeys/login/begin (public route).
func (h *Handler) BeginPasskeyLogin(w http.ResponseWriter, r *http.Request) {
	if h.RDB == nil {
		models.WriteError(w, http.StatusServiceUnavailable, "REDIS_UNAVAILABLE", "Challenge store is unavailable")
		return
	}
	var req struct {
		Email string `json:"email"`
	}
	if r.Body != nil && r.ContentLength != 0 {
		_ = models.DecodeJSON(w, r, &req)
	}

	chalBytes := make([]byte, 32)
	if _, err := rand.Read(chalBytes); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to generate challenge")
		return
	}
	challenge := base64.RawURLEncoding.EncodeToString(chalBytes)
	rpID, _ := h.webauthnRPIDAndOrigins(r)

	rec := webauthnChallengeRecord{
		Challenge: challenge,
		RPID:      rpID,
	}
	allow := make([]map[string]any, 0)
	if email := strings.ToLower(strings.TrimSpace(req.Email)); email != "" {
		if rows, err := h.Pool.Query(r.Context(), `
			SELECT wc.credential_id, wc.transports
			FROM webauthn_credentials wc
			JOIN users u ON u.id = wc.user_id
			WHERE LOWER(u.email) = $1 AND u.is_active = TRUE
		`, email); err == nil {
			for rows.Next() {
				var cid, trans string
				if err := rows.Scan(&cid, &trans); err == nil {
					entry := map[string]any{"type": "public-key", "id": cid}
					if strings.TrimSpace(trans) != "" {
						entry["transports"] = strings.Split(trans, ",")
					}
					allow = append(allow, entry)
				}
			}
			rows.Close()
		}
	}

	rawRec, _ := json.Marshal(rec)
	if err := h.RDB.Set(r.Context(), webauthnAuthKeyPrefix+challenge, rawRec, webauthnChallengeTTL).Err(); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "REDIS_ERROR", "Failed to store WebAuthn challenge")
		return
	}

	models.WriteJSON(w, http.StatusOK, map[string]any{
		"challenge":        challenge,
		"rpId":             rpID,
		"timeout":          60000,
		"userVerification": "preferred",
		"allowCredentials": allow,
	})
}

// FinishPasskeyLogin handles POST /api/v1/auth/passkeys/login/finish (public route).
func (h *Handler) FinishPasskeyLogin(w http.ResponseWriter, r *http.Request) {
	if h.RDB == nil {
		models.WriteError(w, http.StatusServiceUnavailable, "REDIS_UNAVAILABLE", "Challenge store is unavailable")
		return
	}
	var payload struct {
		ID         string `json:"id"`
		RawID      string `json:"rawId"`
		ClientType string `json:"client_type"`
		Response   struct {
			ClientDataJSON    string `json:"clientDataJSON"`
			AuthenticatorData string `json:"authenticatorData"`
			Signature         string `json:"signature"`
			UserHandle        string `json:"userHandle"`
		} `json:"response"`
	}
	if err := models.DecodeJSON(w, r, &payload); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	credID := strings.TrimSpace(payload.ID)
	if credID == "" {
		credID = strings.TrimSpace(payload.RawID)
	}
	if credID == "" {
		models.WriteError(w, http.StatusUnauthorized, "WEBAUTHN_VERIFY_FAILED", "Missing credential ID")
		return
	}

	cdBytes, err := decodeBase64URL(payload.Response.ClientDataJSON)
	if err != nil {
		models.WriteError(w, http.StatusUnauthorized, "WEBAUTHN_VERIFY_FAILED", "Invalid clientDataJSON encoding")
		return
	}
	var peekCD webauthnClientData
	if err := json.Unmarshal(cdBytes, &peekCD); err != nil || strings.TrimSpace(peekCD.Challenge) == "" {
		models.WriteError(w, http.StatusUnauthorized, "WEBAUTHN_VERIFY_FAILED", "Invalid clientDataJSON payload")
		return
	}
	chalKey := strings.TrimRight(strings.TrimSpace(peekCD.Challenge), "=")

	rawRec, err := h.RDB.GetDel(r.Context(), webauthnAuthKeyPrefix+chalKey).Result()
	if err != nil || rawRec == "" {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_CHALLENGE", "WebAuthn challenge expired or already used")
		return
	}
	var rec webauthnChallengeRecord
	if err := json.Unmarshal([]byte(rawRec), &rec); err != nil {
		models.WriteError(w, http.StatusUnauthorized, "INVALID_CHALLENGE", "Invalid WebAuthn challenge state")
		return
	}

	rpID, allowedOrigins := h.webauthnRPIDAndOrigins(r)
	if rec.RPID != "" {
		rpID = rec.RPID
	}
	if _, err := verifyClientDataJSON(cdBytes, "webauthn.get", rec.Challenge, allowedOrigins); err != nil {
		models.WriteError(w, http.StatusUnauthorized, "WEBAUTHN_VERIFY_FAILED", err.Error())
		return
	}

	authDataBytes, err := decodeBase64URL(payload.Response.AuthenticatorData)
	if err != nil {
		models.WriteError(w, http.StatusUnauthorized, "WEBAUTHN_VERIFY_FAILED", "Invalid authenticatorData encoding")
		return
	}
	sigBytes, err := decodeBase64URL(payload.Response.Signature)
	if err != nil {
		models.WriteError(w, http.StatusUnauthorized, "WEBAUTHN_VERIFY_FAILED", "Invalid signature encoding")
		return
	}

	ad, err := parseAuthenticatorData(authDataBytes)
	if err != nil {
		models.WriteError(w, http.StatusUnauthorized, "WEBAUTHN_VERIFY_FAILED", err.Error())
		return
	}
	wantRPIDHash := sha256.Sum256([]byte(rpID))
	if subtle.ConstantTimeCompare(ad.rpIDHash, wantRPIDHash[:]) != 1 {
		models.WriteError(w, http.StatusUnauthorized, "WEBAUTHN_VERIFY_FAILED", "rpIdHash mismatch")
		return
	}
	if ad.flags&0x01 == 0 {
		models.WriteError(w, http.StatusUnauthorized, "WEBAUTHN_VERIFY_FAILED", "user presence flag not set")
		return
	}

	var dbCredID uuid.UUID
	var storedKey []byte
	var storedSignCount int64
	var user models.User
	err = h.Pool.QueryRow(r.Context(), `
		SELECT wc.id, wc.public_key_cose, wc.sign_count,
		       u.id, u.email, u.name, u.role, u.is_active,
		       u.storage_quota_bytes, u.storage_used_bytes, u.totp_enabled,
		       (u.password_hash IS NOT NULL AND u.password_hash <> ''),
		       EXISTS(SELECT 1 FROM user_security_pins p WHERE p.user_id = u.id),
		       u.created_at, u.updated_at
		FROM webauthn_credentials wc
		JOIN users u ON u.id = wc.user_id
		WHERE wc.credential_id = $1
	`, credID).Scan(
		&dbCredID, &storedKey, &storedSignCount,
		&user.ID, &user.Email, &user.Name, &user.Role, &user.IsActive,
		&user.StorageQuotaBytes, &user.StorageUsedBytes, &user.TOTPEnabled,
		&user.HasPassword, &user.HasSecurityPIN, &user.CreatedAt, &user.UpdatedAt,
	)
	if err != nil {
		models.WriteError(w, http.StatusUnauthorized, "WEBAUTHN_VERIFY_FAILED", "Passkey not recognized")
		return
	}
	if !user.IsActive {
		models.WriteError(w, http.StatusForbidden, "ACCOUNT_INACTIVE", "Account is inactive")
		return
	}

	if err := verifyWebAuthnSignature(storedKey, authDataBytes, cdBytes, sigBytes); err != nil {
		h.auditLog(r.Context(), r, security.SeverityMedium, security.EventLoginFailed, &user.ID, "passkey:"+dbCredID.String(), map[string]any{
			"reason": "invalid_passkey_signature",
		})
		models.WriteError(w, http.StatusUnauthorized, "WEBAUTHN_VERIFY_FAILED", err.Error())
		return
	}

	newCount := int64(ad.signCount)
	if storedSignCount > 0 && newCount > 0 && newCount <= storedSignCount {
		h.auditLog(r.Context(), r, security.SeverityHigh, security.EventTokenReuseDetected, &user.ID, "passkey:"+dbCredID.String(), map[string]any{
			"reason":       "sign_count_regression",
			"stored_count": storedSignCount,
			"got_count":    newCount,
		})
		models.WriteError(w, http.StatusUnauthorized, "WEBAUTHN_CLONE_DETECTED", "Authenticator signature counter did not advance")
		return
	}

	_, _ = h.Pool.Exec(r.Context(), `
		UPDATE webauthn_credentials
		SET sign_count = GREATEST(sign_count, $2), last_used_at = NOW()
		WHERE id = $1
	`, dbCredID, newCount)

	clientType := h.normalizeClientType(payload.ClientType)
	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to start session")
		return
	}
	defer tx.Rollback(r.Context())

	authResp, err := h.issueTokensTxWithOpts(r.Context(), tx, w, r, user, uuid.Nil, uuid.Nil, time.Time{}, issueTokenOptions{
		ClientType:  clientType,
		AuthMethod:  "passkey",
		MFAVerified: true,
	})
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "AUTH_ERROR", "Failed to issue session tokens")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to commit passkey session")
		return
	}

	h.auditLog(r.Context(), r, security.SeverityInfo, security.EventLoginSuccess, &user.ID, "passkey:"+dbCredID.String(), map[string]any{
		"auth_method": "passkey",
		"client_type": clientType,
	})
	models.WriteJSON(w, http.StatusOK, authResp)
}
