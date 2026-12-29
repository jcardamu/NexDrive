package handlers

import (
	"context"
	"crypto/subtle"
	"encoding/xml"
	"errors"
	"fmt"
	"mime"
	"net/http"
	"net/url"
	"path"
	"path/filepath"
	"strings"
	"time"
	"unicode"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/storage"
)

const webdavMountPrefix = "/webdav"

func init() {
	for _, m := range []string{"PROPFIND", "PROPPATCH", "MKCOL", "MOVE", "COPY", "LOCK", "UNLOCK"} {
		chi.RegisterMethod(m)
	}
}

var errInvalidDAVPath = errors.New("invalid WebDAV path")

// cleanWebDAVPath validates and splits a URL path under /webdav/ into safe path segments.
func cleanWebDAVPath(rawURLPath string) ([]string, error) {
	if strings.ContainsAny(rawURLPath, "\\\x00") {
		return nil, errInvalidDAVPath
	}
	unescaped, err := url.PathUnescape(rawURLPath)
	if err != nil {
		return nil, errInvalidDAVPath
	}
	if strings.ContainsAny(unescaped, "\\\x00") {
		return nil, errInvalidDAVPath
	}
	p := unescaped
	if p == webdavMountPrefix {
		p = ""
	} else if strings.HasPrefix(p, webdavMountPrefix+"/") {
		p = strings.TrimPrefix(p, webdavMountPrefix)
	}
	rawParts := strings.Split(p, "/")
	out := make([]string, 0, len(rawParts))
	for _, seg := range rawParts {
		if seg == "" {
			continue
		}
		if seg == "." || seg == ".." {
			return nil, errInvalidDAVPath
		}
		if len(seg) > 255 {
			return nil, errInvalidDAVPath
		}
		for _, r := range seg {
			if unicode.IsControl(r) {
				return nil, errInvalidDAVPath
			}
		}
		out = append(out, seg)
	}
	return out, nil
}

type davNode struct {
	ID         uuid.UUID
	SpaceID    uuid.UUID
	ParentID   *uuid.UUID
	Name       string
	IsFolder   bool
	MimeType   string
	SizeBytes  int64
	VersionID  *uuid.UUID
	StorageKey *string
	Sha256     *string
	UpdatedAt  time.Time
}

func (h *Handler) authenticateWebDAV(ctx context.Context, r *http.Request) (user models.User, personalSpaceID uuid.UUID, ok bool) {
	email, appPass, hasAuth := r.BasicAuth()
	if !hasAuth {
		return user, uuid.Nil, false
	}
	email = strings.ToLower(strings.TrimSpace(email))
	appPass = strings.TrimSpace(appPass)
	if email == "" || appPass == "" {
		return user, uuid.Nil, false
	}
	passHash := hashAppPassword(appPass)

	var apID uuid.UUID
	var dbHash string
	err := h.Pool.QueryRow(ctx, `
		SELECT ap.id, ap.token_hash, u.id, u.email, u.name, u.role, u.is_active,
		       u.storage_quota_bytes, u.storage_used_bytes, s.id
		FROM app_passwords ap
		JOIN users u ON u.id = ap.user_id
		JOIN spaces s ON s.owner_id = u.id AND s.type = 'personal'
		WHERE LOWER(u.email) = $1
		  AND u.is_active = TRUE
		  AND ap.token_hash = $2
		LIMIT 1
	`, email, passHash).Scan(
		&apID, &dbHash, &user.ID, &user.Email, &user.Name, &user.Role, &user.IsActive,
		&user.StorageQuotaBytes, &user.StorageUsedBytes, &personalSpaceID,
	)
	if err != nil {
		return user, uuid.Nil, false
	}
	if subtle.ConstantTimeCompare([]byte(passHash), []byte(dbHash)) != 1 {
		return user, uuid.Nil, false
	}
	_, _ = h.Pool.Exec(ctx, `UPDATE app_passwords SET last_used_at = NOW() WHERE id = $1`, apID)
	return user, personalSpaceID, true
}

func writeDAVUnauthorized(w http.ResponseWriter) {
	w.Header().Set("WWW-Authenticate", `Basic realm="NexDrive WebDAV"`)
	http.Error(w, "Unauthorized", http.StatusUnauthorized)
}

// HandleWebDAV serves RFC 4918 WebDAV endpoints under /webdav/* backed by PostgreSQL + LocalStorage.
// Vault nodes (is_vault = TRUE) and trashed nodes are strictly hidden.
func (h *Handler) HandleWebDAV(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodOptions {
		w.Header().Set("DAV", "1")
		w.Header().Set("MS-Author-Via", "DAV")
		w.Header().Set("Allow", "OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, MOVE, COPY, PROPFIND, PROPPATCH")
		w.WriteHeader(http.StatusOK)
		return
	}

	user, spaceID, ok := h.authenticateWebDAV(r.Context(), r)
	if !ok {
		writeDAVUnauthorized(w)
		return
	}

	segs, err := cleanWebDAVPath(r.URL.Path)
	if err != nil {
		http.Error(w, "Invalid path", http.StatusBadRequest)
		return
	}

	switch r.Method {
	case "PROPFIND":
		h.davPropfind(w, r, spaceID, segs)
	case "PROPPATCH":
		h.davProppatch(w, r, spaceID, segs)
	case http.MethodGet, http.MethodHead:
		h.davGet(w, r, spaceID, segs)
	case http.MethodPut:
		h.davPut(w, r, user, spaceID, segs)
	case "MKCOL":
		h.davMkcol(w, r, user, spaceID, segs)
	case http.MethodDelete:
		h.davDelete(w, r, user, spaceID, segs)
	case "MOVE":
		h.davMoveOrCopy(w, r, user, spaceID, segs, false)
	case "COPY":
		h.davMoveOrCopy(w, r, user, spaceID, segs, true)
	default:
		w.Header().Set("Allow", "OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, MOVE, COPY, PROPFIND, PROPPATCH")
		http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
	}
}

func (h *Handler) resolveDAVNode(ctx context.Context, spaceID uuid.UUID, segs []string) (*davNode, error) {
	if len(segs) == 0 {
		return nil, nil // root space collection
	}
	var curID *uuid.UUID
	var node davNode
	for i, seg := range segs {
		var row pgx.Row
		if curID == nil {
			row = h.Pool.QueryRow(ctx, `
				SELECT n.id, n.space_id, n.parent_id, n.name, n.is_folder, n.mime_type, n.size_bytes,
				       n.current_version_id, nv.storage_key, n.sha256, n.updated_at
				FROM nodes n
				LEFT JOIN node_versions nv ON nv.id = n.current_version_id
				WHERE n.space_id = $1 AND n.parent_id IS NULL AND n.name = $2
				  AND n.trashed_at IS NULL AND n.is_vault = FALSE
				LIMIT 1
			`, spaceID, seg)
		} else {
			row = h.Pool.QueryRow(ctx, `
				SELECT n.id, n.space_id, n.parent_id, n.name, n.is_folder, n.mime_type, n.size_bytes,
				       n.current_version_id, nv.storage_key, n.sha256, n.updated_at
				FROM nodes n
				LEFT JOIN node_versions nv ON nv.id = n.current_version_id
				WHERE n.space_id = $1 AND n.parent_id = $2 AND n.name = $3
				  AND n.trashed_at IS NULL AND n.is_vault = FALSE
				LIMIT 1
			`, spaceID, *curID, seg)
		}
		if err := row.Scan(
			&node.ID, &node.SpaceID, &node.ParentID, &node.Name, &node.IsFolder, &node.MimeType,
			&node.SizeBytes, &node.VersionID, &node.StorageKey, &node.Sha256, &node.UpdatedAt,
		); err != nil {
			return nil, err
		}
		if i < len(segs)-1 && !node.IsFolder {
			return nil, pgx.ErrNoRows
		}
		idCopy := node.ID
		curID = &idCopy
	}
	return &node, nil
}

func (h *Handler) listDAVChildren(ctx context.Context, spaceID uuid.UUID, parentID *uuid.UUID) ([]davNode, error) {
	var rows pgx.Rows
	var err error
	if parentID == nil {
		rows, err = h.Pool.Query(ctx, `
			SELECT n.id, n.space_id, n.parent_id, n.name, n.is_folder, n.mime_type, n.size_bytes,
			       n.current_version_id, nv.storage_key, n.sha256, n.updated_at
			FROM nodes n
			LEFT JOIN node_versions nv ON nv.id = n.current_version_id
			WHERE n.space_id = $1 AND n.parent_id IS NULL
			  AND n.trashed_at IS NULL AND n.is_vault = FALSE
			ORDER BY n.is_folder DESC, LOWER(n.name) ASC
		`, spaceID)
	} else {
		rows, err = h.Pool.Query(ctx, `
			SELECT n.id, n.space_id, n.parent_id, n.name, n.is_folder, n.mime_type, n.size_bytes,
			       n.current_version_id, nv.storage_key, n.sha256, n.updated_at
			FROM nodes n
			LEFT JOIN node_versions nv ON nv.id = n.current_version_id
			WHERE n.space_id = $1 AND n.parent_id = $2
			  AND n.trashed_at IS NULL AND n.is_vault = FALSE
			ORDER BY n.is_folder DESC, LOWER(n.name) ASC
		`, spaceID, *parentID)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	items := make([]davNode, 0)
	for rows.Next() {
		var n davNode
		if err := rows.Scan(
			&n.ID, &n.SpaceID, &n.ParentID, &n.Name, &n.IsFolder, &n.MimeType,
			&n.SizeBytes, &n.VersionID, &n.StorageKey, &n.Sha256, &n.UpdatedAt,
		); err != nil {
			return nil, err
		}
		items = append(items, n)
	}
	return items, rows.Err()
}

func buildDAVHref(segs []string, isDir bool) string {
	if len(segs) == 0 {
		return webdavMountPrefix + "/"
	}
	esc := make([]string, 0, len(segs))
	for _, s := range segs {
		esc = append(esc, url.PathEscape(s))
	}
	href := webdavMountPrefix + "/" + strings.Join(esc, "/")
	if isDir {
		href += "/"
	}
	return href
}

type davMultiStatus struct {
	XMLName   xml.Name      `xml:"D:multistatus"`
	NS        string        `xml:"xmlns:D,attr"`
	Responses []davResponse `xml:"D:response"`
}

type davResponse struct {
	Href     string      `xml:"D:href"`
	Propstat davPropstat `xml:"D:propstat"`
}

type davPropstat struct {
	Prop   davProp `xml:"D:prop"`
	Status string  `xml:"D:status"`
}

type davProp struct {
	DisplayName      string          `xml:"D:displayname"`
	ResourceType     davResourceType `xml:"D:resourcetype"`
	GetContentLength *int64          `xml:"D:getcontentlength,omitempty"`
	GetContentType   string          `xml:"D:getcontenttype,omitempty"`
	GetLastModified  string          `xml:"D:getlastmodified,omitempty"`
	GetETag          string          `xml:"D:getetag,omitempty"`
}

type davResourceType struct {
	Collection *struct{} `xml:"D:collection,omitempty"`
}

func (h *Handler) davPropfind(w http.ResponseWriter, r *http.Request, spaceID uuid.UUID, segs []string) {
	depth := strings.ToLower(strings.TrimSpace(r.Header.Get("Depth")))
	if depth == "" || depth == "infinity" {
		depth = "1"
	}

	ms := davMultiStatus{
		NS:        "DAV:",
		Responses: make([]davResponse, 0),
	}

	if len(segs) == 0 {
		ms.Responses = append(ms.Responses, davResponse{
			Href: buildDAVHref(nil, true),
			Propstat: davPropstat{
				Status: "HTTP/1.1 200 OK",
				Prop: davProp{
					DisplayName:     "NexDrive",
					ResourceType:    davResourceType{Collection: &struct{}{}},
					GetLastModified: time.Now().UTC().Format(http.TimeFormat),
				},
			},
		})
		if depth != "0" {
			children, err := h.listDAVChildren(r.Context(), spaceID, nil)
			if err != nil {
				http.Error(w, "DB Error", http.StatusInternalServerError)
				return
			}
			for _, ch := range children {
				ms.Responses = append(ms.Responses, nodeToDAVResponse(append([]string(nil), ch.Name), ch))
			}
		}
	} else {
		node, err := h.resolveDAVNode(r.Context(), spaceID, segs)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		ms.Responses = append(ms.Responses, nodeToDAVResponse(segs, *node))
		if node.IsFolder && depth != "0" {
			children, err := h.listDAVChildren(r.Context(), spaceID, &node.ID)
			if err != nil {
				http.Error(w, "DB Error", http.StatusInternalServerError)
				return
			}
			for _, ch := range children {
				childSegs := make([]string, len(segs)+1)
				copy(childSegs, segs)
				childSegs[len(segs)] = ch.Name
				ms.Responses = append(ms.Responses, nodeToDAVResponse(childSegs, ch))
			}
		}
	}

	w.Header().Set("Content-Type", "application/xml; charset=utf-8")
	w.WriteHeader(http.StatusMultiStatus)
	_, _ = w.Write([]byte(xml.Header))
	_ = xml.NewEncoder(w).Encode(ms)
}

func (h *Handler) davProppatch(w http.ResponseWriter, r *http.Request, spaceID uuid.UUID, segs []string) {
	isDir := true
	if len(segs) > 0 {
		node, err := h.resolveDAVNode(r.Context(), spaceID, segs)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		isDir = node.IsFolder
	}
	ms := davMultiStatus{
		NS: "DAV:",
		Responses: []davResponse{
			{
				Href: buildDAVHref(segs, isDir),
				Propstat: davPropstat{
					Prop:   davProp{},
					Status: "HTTP/1.1 200 OK",
				},
			},
		},
	}
	w.Header().Set("Content-Type", "application/xml; charset=utf-8")
	w.WriteHeader(http.StatusMultiStatus)
	_, _ = w.Write([]byte(xml.Header))
	_ = xml.NewEncoder(w).Encode(ms)
}

func nodeToDAVResponse(segs []string, n davNode) davResponse {
	prop := davProp{
		DisplayName:     n.Name,
		GetLastModified: n.UpdatedAt.UTC().Format(http.TimeFormat),
	}
	if n.IsFolder {
		prop.ResourceType = davResourceType{Collection: &struct{}{}}
	} else {
		sz := n.SizeBytes
		prop.GetContentLength = &sz
		if n.MimeType != "" {
			prop.GetContentType = n.MimeType
		} else {
			prop.GetContentType = "application/octet-stream"
		}
		if n.Sha256 != nil && *n.Sha256 != "" {
			prop.GetETag = fmt.Sprintf(`"%s"`, *n.Sha256)
		} else if n.VersionID != nil {
			prop.GetETag = fmt.Sprintf(`"%s"`, n.VersionID.String())
		}
	}
	return davResponse{
		Href: buildDAVHref(segs, n.IsFolder),
		Propstat: davPropstat{
			Prop:   prop,
			Status: "HTTP/1.1 200 OK",
		},
	}
}

func (h *Handler) davGet(w http.ResponseWriter, r *http.Request, spaceID uuid.UUID, segs []string) {
	if len(segs) == 0 {
		w.WriteHeader(http.StatusOK)
		return
	}
	node, err := h.resolveDAVNode(r.Context(), spaceID, segs)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	if node.IsFolder {
		http.Error(w, "Cannot GET a collection", http.StatusMethodNotAllowed)
		return
	}
	if node.StorageKey == nil || *node.StorageKey == "" {
		http.NotFound(w, r)
		return
	}
	filePath, err := h.Storage.ResolveStorageKey(*node.StorageKey)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	if r.Method == http.MethodHead {
		w.Header().Set("Content-Type", node.MimeType)
		w.Header().Set("Content-Length", fmt.Sprintf("%d", node.SizeBytes))
		w.Header().Set("Last-Modified", node.UpdatedAt.UTC().Format(http.TimeFormat))
		if node.Sha256 != nil && *node.Sha256 != "" {
			w.Header().Set("ETag", fmt.Sprintf(`"%s"`, *node.Sha256))
		}
		w.WriteHeader(http.StatusOK)
		return
	}
	if err := storage.ServeFileContent(w, r, filePath, node.Name, node.MimeType, node.UpdatedAt, false); err != nil {
		http.NotFound(w, r)
	}
}

func (h *Handler) davPut(w http.ResponseWriter, r *http.Request, user models.User, spaceID uuid.UUID, segs []string) {
	if len(segs) == 0 {
		http.Error(w, "Cannot PUT to root", http.StatusMethodNotAllowed)
		return
	}
	parentSegs := segs[:len(segs)-1]
	fileName := segs[len(segs)-1]

	var parentID *uuid.UUID
	if len(parentSegs) > 0 {
		parentNode, err := h.resolveDAVNode(r.Context(), spaceID, parentSegs)
		if err != nil || !parentNode.IsFolder {
			http.Error(w, "Parent collection not found", http.StatusConflict)
			return
		}
		idCopy := parentNode.ID
		parentID = &idCopy
	}

	existing, err := h.resolveDAVNode(r.Context(), spaceID, segs)
	existed := (err == nil && existing != nil)
	if existed && existing.IsFolder {
		http.Error(w, "Cannot overwrite a collection", http.StatusMethodNotAllowed)
		return
	}

	spaceRoot, err := storage.ResolveSpaceRoot(r.Context(), h.Pool, spaceID)
	if err != nil {
		http.Error(w, "Storage error", http.StatusInternalServerError)
		return
	}
	dstKey, err := storage.ActiveNodeStorageKey(spaceRoot, segs)
	if err != nil {
		http.Error(w, "Invalid storage key", http.StatusBadRequest)
		return
	}

	sizeBytes, shaHex, err := h.Storage.SaveStreamToKey(dstKey, r.Body)
	if err != nil {
		http.Error(w, "Failed to save file", http.StatusInternalServerError)
		return
	}

	mimeType := strings.TrimSpace(r.Header.Get("Content-Type"))
	if mimeType == "" || mimeType == "application/octet-stream" {
		if detected := mime.TypeByExtension(filepath.Ext(fileName)); detected != "" {
			mimeType = detected
		} else {
			mimeType = "application/octet-stream"
		}
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		http.Error(w, "DB Error", http.StatusInternalServerError)
		return
	}
	defer tx.Rollback(r.Context())

	var nodeID uuid.UUID
	versionID := uuid.New()
	var oldSize int64

	if existed {
		nodeID = existing.ID
		oldSize = existing.SizeBytes
		var nextVer int
		_ = tx.QueryRow(r.Context(), `SELECT COALESCE(MAX(version_number), 0) + 1 FROM node_versions WHERE node_id = $1`, nodeID).Scan(&nextVer)
		if nextVer < 1 {
			nextVer = 1
		}
		if _, err := tx.Exec(r.Context(), `
			INSERT INTO node_versions (id, node_id, version_number, storage_key, size_bytes, sha256, created_by)
			VALUES ($1, $2, $3, $4, $5, $6, $7)
		`, versionID, nodeID, nextVer, dstKey, sizeBytes, shaHex, user.ID); err != nil {
			http.Error(w, "DB Error", http.StatusInternalServerError)
			return
		}
		if _, err := tx.Exec(r.Context(), `
			UPDATE nodes
			SET size_bytes = $2, mime_type = $3, sha256 = $4, current_version_id = $5, updated_at = NOW()
			WHERE id = $1
		`, nodeID, sizeBytes, mimeType, shaHex, versionID); err != nil {
			http.Error(w, "DB Error", http.StatusInternalServerError)
			return
		}
	} else {
		nodeID = uuid.New()
		if _, err := tx.Exec(r.Context(), `
			INSERT INTO nodes (id, space_id, parent_id, name, is_folder, mime_type, size_bytes, sha256, created_by)
			VALUES ($1, $2, $3, $4, FALSE, $5, $6, $7, $8)
		`, nodeID, spaceID, parentID, fileName, mimeType, sizeBytes, shaHex, user.ID); err != nil {
			http.Error(w, "DB Error", http.StatusInternalServerError)
			return
		}
		if _, err := tx.Exec(r.Context(), `
			INSERT INTO node_versions (id, node_id, version_number, storage_key, size_bytes, sha256, created_by)
			VALUES ($1, $2, 1, $3, $4, $5, $6)
		`, versionID, nodeID, dstKey, sizeBytes, shaHex, user.ID); err != nil {
			http.Error(w, "DB Error", http.StatusInternalServerError)
			return
		}
		if _, err := tx.Exec(r.Context(), `
			UPDATE nodes SET current_version_id = $2 WHERE id = $1
		`, nodeID, versionID); err != nil {
			http.Error(w, "DB Error", http.StatusInternalServerError)
			return
		}
	}

	_ = oldSize
	if sizeBytes > 0 {
		_, _ = tx.Exec(r.Context(), `UPDATE spaces SET storage_used_bytes = GREATEST(0, storage_used_bytes + $2) WHERE id = $1`, spaceID, sizeBytes)
		_, _ = tx.Exec(r.Context(), `UPDATE users SET storage_used_bytes = GREATEST(0, storage_used_bytes + $2) WHERE id = $1`, user.ID, sizeBytes)
	}

	if err := tx.Commit(r.Context()); err != nil {
		http.Error(w, "DB Error", http.StatusInternalServerError)
		return
	}

	if h.Jobs != nil {
		_ = h.Jobs.EnqueueThumbnail(r.Context(), nodeID, versionID)
	}
	isFolder := false
	evt := "node.created"
	if existed {
		evt = "node.updated"
	}
	h.publishNodeEvent(r.Context(), evt, spaceID, nodeID, parentID, &isFolder, fileName, nil)

	if existed {
		w.WriteHeader(http.StatusNoContent)
	} else {
		w.WriteHeader(http.StatusCreated)
	}
}

func (h *Handler) davMkcol(w http.ResponseWriter, r *http.Request, user models.User, spaceID uuid.UUID, segs []string) {
	if len(segs) == 0 {
		http.Error(w, "Root already exists", http.StatusMethodNotAllowed)
		return
	}
	if _, err := h.resolveDAVNode(r.Context(), spaceID, segs); err == nil {
		http.Error(w, "Already exists", http.StatusMethodNotAllowed)
		return
	}
	parentSegs := segs[:len(segs)-1]
	name := segs[len(segs)-1]
	var parentID *uuid.UUID
	if len(parentSegs) > 0 {
		pNode, err := h.resolveDAVNode(r.Context(), spaceID, parentSegs)
		if err != nil || !pNode.IsFolder {
			http.Error(w, "Parent collection missing", http.StatusConflict)
			return
		}
		idCopy := pNode.ID
		parentID = &idCopy
	}

	spaceRoot, err := storage.ResolveSpaceRoot(r.Context(), h.Pool, spaceID)
	if err == nil {
		if key, kErr := storage.ActiveNodeStorageKey(spaceRoot, segs); kErr == nil {
			_ = h.Storage.EnsureDir(key)
		}
	}

	nodeID := uuid.New()
	if _, err := h.Pool.Exec(r.Context(), `
		INSERT INTO nodes (id, space_id, parent_id, name, is_folder, mime_type, size_bytes, created_by)
		VALUES ($1, $2, $3, $4, TRUE, 'inode/directory', 0, $5)
	`, nodeID, spaceID, parentID, name, user.ID); err != nil {
		http.Error(w, "DB Error", http.StatusInternalServerError)
		return
	}
	isFolder := true
	h.publishNodeEvent(r.Context(), "node.created", spaceID, nodeID, parentID, &isFolder, name, nil)
	w.WriteHeader(http.StatusCreated)
}

func (h *Handler) davDelete(w http.ResponseWriter, r *http.Request, user models.User, spaceID uuid.UUID, segs []string) {
	if len(segs) == 0 {
		http.Error(w, "Cannot delete root", http.StatusForbidden)
		return
	}
	node, err := h.resolveDAVNode(r.Context(), spaceID, segs)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	now := time.Now().UTC()
	origPath := "/" + path.Join(segs...)
	if _, err := h.Pool.Exec(r.Context(), `
		UPDATE nodes
		SET trashed_at = $2, trashed_by = $3, original_parent_id = parent_id, original_path = $4, updated_at = NOW()
		WHERE id = $1
	`, node.ID, now, user.ID, origPath); err != nil {
		http.Error(w, "DB Error", http.StatusInternalServerError)
		return
	}
	isFolder := node.IsFolder
	h.publishNodeEvent(r.Context(), "node.trashed", spaceID, node.ID, node.ParentID, &isFolder, node.Name, &now)
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) davMoveOrCopy(w http.ResponseWriter, r *http.Request, user models.User, spaceID uuid.UUID, srcSegs []string, isCopy bool) {
	if len(srcSegs) == 0 {
		http.Error(w, "Cannot move/copy root", http.StatusForbidden)
		return
	}
	destHeader := strings.TrimSpace(r.Header.Get("Destination"))
	if destHeader == "" {
		http.Error(w, "Destination header required", http.StatusBadRequest)
		return
	}
	destURL, err := url.Parse(destHeader)
	if err != nil {
		http.Error(w, "Invalid Destination header", http.StatusBadRequest)
		return
	}
	dstSegs, err := cleanWebDAVPath(destURL.Path)
	if err != nil || len(dstSegs) == 0 {
		http.Error(w, "Invalid destination path", http.StatusBadRequest)
		return
	}

	srcNode, err := h.resolveDAVNode(r.Context(), spaceID, srcSegs)
	if err != nil {
		http.NotFound(w, r)
		return
	}

	dstParentSegs := dstSegs[:len(dstSegs)-1]
	dstName := dstSegs[len(dstSegs)-1]
	var dstParentID *uuid.UUID
	if len(dstParentSegs) > 0 {
		pNode, err := h.resolveDAVNode(r.Context(), spaceID, dstParentSegs)
		if err != nil || !pNode.IsFolder {
			http.Error(w, "Destination parent missing", http.StatusConflict)
			return
		}
		idCopy := pNode.ID
		dstParentID = &idCopy
	}

	overwrite := !strings.EqualFold(strings.TrimSpace(r.Header.Get("Overwrite")), "F")
	existingDst, dstErr := h.resolveDAVNode(r.Context(), spaceID, dstSegs)
	existed := (dstErr == nil && existingDst != nil)
	if existed {
		if !overwrite {
			http.Error(w, "Precondition Failed", http.StatusPreconditionFailed)
			return
		}
		if existingDst.ID != srcNode.ID {
			_, _ = h.Pool.Exec(r.Context(), `UPDATE nodes SET trashed_at = NOW(), trashed_by = $2 WHERE id = $1`, existingDst.ID, user.ID)
		}
	}

	spaceRoot, err := storage.ResolveSpaceRoot(r.Context(), h.Pool, spaceID)
	if err != nil {
		http.Error(w, "Storage error", http.StatusInternalServerError)
		return
	}
	dstKey, err := storage.ActiveNodeStorageKey(spaceRoot, dstSegs)
	if err != nil {
		http.Error(w, "Invalid destination key", http.StatusBadRequest)
		return
	}

	if isCopy {
		if srcNode.IsFolder {
			http.Error(w, "Recursive WebDAV COPY for folders is not supported", http.StatusNotImplemented)
			return
		}
		if srcNode.StorageKey == nil {
			http.NotFound(w, r)
			return
		}
		if err := h.Storage.CopyBlobToKey(*srcNode.StorageKey, dstKey); err != nil {
			http.Error(w, "Failed to copy file", http.StatusInternalServerError)
			return
		}
		newNodeID := uuid.New()
		newVerID := uuid.New()
		tx, err := h.Pool.Begin(r.Context())
		if err != nil {
			http.Error(w, "DB Error", http.StatusInternalServerError)
			return
		}
		defer tx.Rollback(r.Context())
		if _, err := tx.Exec(r.Context(), `
			INSERT INTO nodes (id, space_id, parent_id, name, is_folder, mime_type, size_bytes, sha256, created_by)
			VALUES ($1, $2, $3, $4, FALSE, $5, $6, $7, $8)
		`, newNodeID, spaceID, dstParentID, dstName, srcNode.MimeType, srcNode.SizeBytes, srcNode.Sha256, user.ID); err != nil {
			http.Error(w, "DB Error", http.StatusInternalServerError)
			return
		}
		shaVal := ""
		if srcNode.Sha256 != nil {
			shaVal = *srcNode.Sha256
		}
		if _, err := tx.Exec(r.Context(), `
			INSERT INTO node_versions (id, node_id, version_number, storage_key, size_bytes, sha256, created_by)
			VALUES ($1, $2, 1, $3, $4, $5, $6)
		`, newVerID, newNodeID, dstKey, srcNode.SizeBytes, shaVal, user.ID); err != nil {
			http.Error(w, "DB Error", http.StatusInternalServerError)
			return
		}
		_, _ = tx.Exec(r.Context(), `UPDATE nodes SET current_version_id = $2 WHERE id = $1`, newNodeID, newVerID)
		_, _ = tx.Exec(r.Context(), `UPDATE spaces SET storage_used_bytes = storage_used_bytes + $2 WHERE id = $1`, spaceID, srcNode.SizeBytes)
		_, _ = tx.Exec(r.Context(), `UPDATE users SET storage_used_bytes = storage_used_bytes + $2 WHERE id = $1`, user.ID, srcNode.SizeBytes)
		if err := tx.Commit(r.Context()); err != nil {
			http.Error(w, "DB Error", http.StatusInternalServerError)
			return
		}
	} else {
		// MOVE
		if _, err := h.Pool.Exec(r.Context(), `
			UPDATE nodes SET parent_id = $2, name = $3, updated_at = NOW() WHERE id = $1
		`, srcNode.ID, dstParentID, dstName); err != nil {
			http.Error(w, "DB Error", http.StatusInternalServerError)
			return
		}
		if !srcNode.IsFolder && srcNode.StorageKey != nil && srcNode.VersionID != nil {
			if err := h.Storage.MoveBlob(*srcNode.StorageKey, dstKey); err == nil {
				_, _ = h.Pool.Exec(r.Context(), `UPDATE node_versions SET storage_key = $2 WHERE id = $1`, *srcNode.VersionID, dstKey)
			}
		} else if srcNode.IsFolder {
			_ = storage.SyncActiveSubtree(r.Context(), h.Pool, h.Storage, srcNode.ID)
		}
	}

	if existed {
		w.WriteHeader(http.StatusNoContent)
	} else {
		w.WriteHeader(http.StatusCreated)
	}
}
