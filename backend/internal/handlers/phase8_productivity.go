package handlers

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"html"
	"image"
	_ "image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"log/slog"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/events"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/storage"
)

const (
	maxSearchContentBytes = 256 * 1024        // 256 KiB
	maxArchiveEntries     = 500
	maxRemoteFetchBytes   = 100 * 1024 * 1024 // 100 MiB
	maxRemoteRedirects    = 5
)

var (
	reTagColor    = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)
	reSizeFilter  = regexp.MustCompile(`^(>=|<=|>|<)?\s*([0-9]+(?:\.[0-9]+)?)\s*(b|kb|mb|gb|tb|kib|mib|gib|tib|k|m|g|t)?$`)
	reMentionMail = regexp.MustCompile(`@([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})`)
	reMentionName = regexp.MustCompile(`(?:^|\s)@([a-zA-Z0-9._\-]{2,40})`)
	reHTMLScript  = regexp.MustCompile(`(?is)<(script|style|noscript|svg)[^>]*>.*?</(script|style|noscript|svg)>`)
	reHTMLTitle   = regexp.MustCompile(`(?is)<title[^>]*>(.*?)</title>`)
	reHTMLHeading = regexp.MustCompile(`(?is)<h([1-6])[^>]*>(.*?)</h[1-6]>`)
	reHTMLAnchor  = regexp.MustCompile(`(?is)<a[^>]+href=["']([^"']+)["'][^>]*>(.*?)</a>`)
	reHTMLBr      = regexp.MustCompile(`(?i)<br\s*/?>`)
	reHTMLBlock   = regexp.MustCompile(`(?i)</?(p|div|section|article|header|footer|main|tr|blockquote|pre|ul|ol)[^>]*>`)
	reHTMLList    = regexp.MustCompile(`(?is)<li[^>]*>(.*?)</li>`)
	reHTMLTag     = regexp.MustCompile(`(?s)<[^>]+>`)
	reMultiNewln  = regexp.MustCompile(`\n{3,}`)
)

// ---------------------------------------------------------------------------
// 1. Search Inline Operator Parsing
// ---------------------------------------------------------------------------

type parsedSearchQuery struct {
	Text       string
	TypeFilter string
	MinSize    *int64
	MaxSize    *int64
	Folder     string
	Tag        string
	From       *time.Time
	To         *time.Time
}

func tokenizeSearchInput(raw string) []string {
	var tokens []string
	var cur strings.Builder
	inQuote := false
	for _, r := range raw {
		switch r {
		case '"':
			inQuote = !inQuote
		case ' ', '\t', '\n', '\r':
			if inQuote {
				cur.WriteRune(r)
			} else if cur.Len() > 0 {
				tokens = append(tokens, cur.String())
				cur.Reset()
			}
		default:
			cur.WriteRune(r)
		}
	}
	if cur.Len() > 0 {
		tokens = append(tokens, cur.String())
	}
	return tokens
}

func normalizeSearchTypeAlias(val string) string {
	switch strings.ToLower(strings.TrimSpace(val)) {
	case "pdf":
		return "pdf"
	case "imagen", "imagenes", "imágenes", "img", "image", "images", "foto", "fotos":
		return "image"
	case "video", "videos", "vídeo", "vídeos":
		return "video"
	case "audio", "musica", "música", "mp3":
		return "audio"
	case "doc", "docs", "documento", "documentos", "document", "office", "texto":
		return "document"
	case "zip", "archivo", "archivos", "archive", "comprimido", "tar", "rar":
		return "archive"
	case "carpeta", "carpetas", "folder", "dir":
		return "folder"
	case "codigo", "código", "code":
		return "code"
	default:
		return ""
	}
}

func parseByteSize(raw string) (int64, bool) {
	s := strings.ToLower(strings.TrimSpace(raw))
	m := reSizeFilter.FindStringSubmatch(s)
	if m == nil {
		return 0, false
	}
	val, err := strconv.ParseFloat(m[2], 64)
	if err != nil || val < 0 || math.IsNaN(val) || math.IsInf(val, 0) {
		return 0, false
	}
	var mult float64 = 1
	switch m[3] {
	case "", "b":
		mult = 1
	case "k", "kb", "kib":
		mult = 1024
	case "m", "mb", "mib":
		mult = 1024 * 1024
	case "g", "gb", "gib":
		mult = 1024 * 1024 * 1024
	case "t", "tb", "tib":
		mult = 1024 * 1024 * 1024 * 1024
	default:
		return 0, false
	}
	return int64(math.Round(val * mult)), true
}

func parseSearchDate(raw string, endOfDay bool) (time.Time, bool) {
	s := strings.TrimSpace(raw)
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t, true
	}
	if t, err := time.Parse("2006-01-02", s); err == nil {
		if endOfDay {
			return t.Add(24*time.Hour - time.Nanosecond), true
		}
		return t, true
	}
	return time.Time{}, false
}

func parseSearchQuery(raw string) parsedSearchQuery {
	var out parsedSearchQuery
	var free []string

	for _, tok := range tokenizeSearchInput(strings.TrimSpace(raw)) {
		colon := strings.IndexByte(tok, ':')
		if colon <= 0 || colon == len(tok)-1 {
			free = append(free, tok)
			continue
		}
		key := strings.ToLower(tok[:colon])
		val := strings.Trim(tok[colon+1:], `"`)
		if val == "" {
			free = append(free, tok)
			continue
		}

		switch key {
		case "tipo", "type":
			if norm := normalizeSearchTypeAlias(val); norm != "" {
				out.TypeFilter = norm
			} else {
				free = append(free, tok)
			}
		case "tamaño", "tamano", "size":
			op := ""
			numPart := val
			if strings.HasPrefix(val, ">=") || strings.HasPrefix(val, "<=") {
				op = val[:2]
				numPart = val[2:]
			} else if strings.HasPrefix(val, ">") || strings.HasPrefix(val, "<") {
				op = val[:1]
				numPart = val[1:]
			}
			bytesVal, ok := parseByteSize(numPart)
			if !ok {
				free = append(free, tok)
				continue
			}
			switch op {
			case ">":
				v := bytesVal + 1
				out.MinSize = &v
			case ">=":
				v := bytesVal
				out.MinSize = &v
			case "<":
				v := bytesVal - 1
				if v < 0 {
					v = 0
				}
				out.MaxSize = &v
			case "<=":
				v := bytesVal
				out.MaxSize = &v
			default:
				v := bytesVal
				out.MinSize = &v
			}
		case "carpeta", "folder":
			out.Folder = val
		case "etiqueta", "tag":
			out.Tag = val
		case "desde", "from":
			if t, ok := parseSearchDate(val, false); ok {
				out.From = &t
			} else {
				free = append(free, tok)
			}
		case "hasta", "to":
			if t, ok := parseSearchDate(val, true); ok {
				out.To = &t
			} else {
				free = append(free, tok)
			}
		default:
			free = append(free, tok)
		}
	}

	out.Text = strings.TrimSpace(strings.Join(free, " "))
	return out
}

// ---------------------------------------------------------------------------
// 2. Batch Node Metadata Enrichment (ParentPath + Tags, zero N+1)
// ---------------------------------------------------------------------------

func normalizeSpaceDisplayName(name string) string {
	if strings.EqualFold(strings.TrimSpace(name), "My Drive") {
		return "Mi Unidad"
	}
	return name
}

func formatNodeParentPath(spaceName, parentPath string, hasParent bool) string {
	spName := normalizeSpaceDisplayName(spaceName)
	if hasParent {
		switch {
		case spName != "" && parentPath != "":
			return spName + " / " + parentPath
		case parentPath != "":
			return parentPath
		default:
			return spName
		}
	}
	if spName == "" {
		return "Mi Unidad"
	}
	return spName
}

func (h *Handler) enrichNodesMetadata(ctx context.Context, userID uuid.UUID, items []models.Node) {
	if len(items) == 0 || h.Pool == nil {
		return
	}

	nodeIDs := make([]uuid.UUID, 0, len(items))
	parentSet := make(map[uuid.UUID]struct{})
	spaceSet := make(map[uuid.UUID]struct{})
	for i := range items {
		nodeIDs = append(nodeIDs, items[i].ID)
		spaceSet[items[i].SpaceID] = struct{}{}
		if items[i].ParentID != nil {
			parentSet[*items[i].ParentID] = struct{}{}
		}
	}

	// Batch load space names and types
	spaceNames := make(map[uuid.UUID]string, len(spaceSet))
	spaceTypes := make(map[uuid.UUID]string, len(spaceSet))
	spaceIDs := make([]uuid.UUID, 0, len(spaceSet))
	for sid := range spaceSet {
		spaceIDs = append(spaceIDs, sid)
	}
	if len(spaceIDs) > 0 {
		if rows, err := h.Pool.Query(ctx, `SELECT id, name, type FROM spaces WHERE id = ANY($1)`, spaceIDs); err == nil {
			for rows.Next() {
				var id uuid.UUID
				var name, spType string
				if err := rows.Scan(&id, &name, &spType); err == nil {
					spaceTypes[id] = spType
					norm := normalizeSpaceDisplayName(name)
					if spType == "personal" && strings.TrimSpace(norm) == "" {
						norm = "Mi Unidad"
					}
					spaceNames[id] = norm
				}
			}
			rows.Close()
		}
	}

	// Batch load parent folder full paths with a single recursive CTE
	parentPaths := make(map[uuid.UUID]string, len(parentSet))
	if len(parentSet) > 0 {
		parentIDs := make([]uuid.UUID, 0, len(parentSet))
		for pid := range parentSet {
			parentIDs = append(parentIDs, pid)
		}
		rows, err := h.Pool.Query(ctx, `
			WITH RECURSIVE anc AS (
				SELECT id, id AS target_id, parent_id, name, 0 AS depth
				FROM nodes
				WHERE id = ANY($1)
				UNION ALL
				SELECT p.id, a.target_id, p.parent_id, p.name, a.depth + 1
				FROM nodes p
				JOIN anc a ON p.id = a.parent_id
				WHERE a.depth < 32
			)
			SELECT target_id, string_agg(name, ' / ' ORDER BY depth DESC) AS full_path
			FROM anc
			GROUP BY target_id
		`, parentIDs)
		if err == nil {
			for rows.Next() {
				var tid uuid.UUID
				var fp string
				if err := rows.Scan(&tid, &fp); err == nil {
					parentPaths[tid] = fp
				}
			}
			rows.Close()
		}
	}

	// Batch load user-owned tags attached to these nodes
	tagsByNode := make(map[uuid.UUID][]models.Tag, len(nodeIDs))
	if tRows, err := h.Pool.Query(ctx, `
		SELECT nt.node_id, t.id, t.user_id, t.name, t.color, t.created_at
		FROM node_tags nt
		JOIN tags t ON t.id = nt.tag_id
		WHERE nt.node_id = ANY($1) AND t.user_id = $2
		ORDER BY LOWER(t.name) ASC
	`, nodeIDs, userID); err == nil {
		for tRows.Next() {
			var nid uuid.UUID
			var tg models.Tag
			if err := tRows.Scan(&nid, &tg.ID, &tg.UserID, &tg.Name, &tg.Color, &tg.CreatedAt); err == nil {
				tagsByNode[nid] = append(tagsByNode[nid], tg)
			}
		}
		tRows.Close()
	}

	for i := range items {
		pPath := ""
		if items[i].ParentID != nil {
			pPath = parentPaths[*items[i].ParentID]
		}
		spName := spaceNames[items[i].SpaceID]
		if items[i].ParentID == nil && spaceTypes[items[i].SpaceID] == "personal" && strings.TrimSpace(spName) == "" {
			spName = "Mi Unidad"
		}
		items[i].ParentPath = formatNodeParentPath(spName, pPath, items[i].ParentID != nil)
		if tgs, ok := tagsByNode[items[i].ID]; ok {
			items[i].Tags = tgs
		}
	}
}

// ---------------------------------------------------------------------------
// 3. Full-Text Content Indexing (Text, DOCX pure-Go, PDF via pdftotext)
// ---------------------------------------------------------------------------

func isTextIndexableFile(filename, mimeType string) bool {
	ext := strings.ToLower(filepath.Ext(filename))
	switch ext {
	case ".txt", ".md", ".markdown", ".json", ".yaml", ".yml", ".xml", ".csv", ".tsv",
		".html", ".htm", ".css", ".scss", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx",
		".go", ".py", ".rs", ".java", ".c", ".cpp", ".h", ".hpp", ".sql", ".sh", ".toml",
		".ini", ".cfg", ".conf", ".env", ".log", ".rtf":
		return true
	}
	mt := strings.ToLower(mimeType)
	return strings.HasPrefix(mt, "text/") ||
		mt == "application/json" ||
		mt == "application/xml" ||
		mt == "application/yaml" ||
		mt == "application/javascript" ||
		mt == "application/typescript" ||
		mt == "application/sql"
}

func sanitizeForTSVector(raw string) string {
	s := strings.ToValidUTF8(raw, " ")
	s = strings.ReplaceAll(s, "\x00", " ")
	if len(s) > maxSearchContentBytes {
		s = s[:maxSearchContentBytes]
		for len(s) > 0 && !utf8.ValidString(s) {
			s = s[:len(s)-1]
		}
	}
	return strings.TrimSpace(s)
}

func (h *Handler) updateNodeSearchContent(ctx context.Context, nodeID uuid.UUID, raw []byte) {
	if h.Pool == nil {
		return
	}
	text := sanitizeForTSVector(string(raw))
	if text == "" {
		return
	}
	dbCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	_, err := h.Pool.Exec(dbCtx, `
		UPDATE nodes
		SET search_content = to_tsvector('spanish', $2)
		WHERE id = $1
	`, nodeID, text)
	if err != nil {
		slog.Debug("search content index update failed", "node_id", nodeID, "err", err)
	}
}

func (h *Handler) indexNodeFileBestEffort(ctx context.Context, nodeID uuid.UUID, diskPath, filename, mimeType string) {
	if h.Pool == nil {
		return
	}
	ext := strings.ToLower(filepath.Ext(filename))
	switch {
	case isTextIndexableFile(filename, mimeType):
		f, err := os.Open(diskPath)
		if err != nil {
			return
		}
		defer f.Close()
		buf, err := io.ReadAll(io.LimitReader(f, maxSearchContentBytes))
		if err != nil || len(buf) == 0 {
			return
		}
		h.updateNodeSearchContent(ctx, nodeID, buf)

	case ext == ".docx":
		f, err := os.Open(diskPath)
		if err != nil {
			return
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil || info.Size() > 50*1024*1024 {
			return
		}
		text, err := extractDocxText(f, info.Size())
		if err != nil || text == "" {
			return
		}
		h.updateNodeSearchContent(ctx, nodeID, []byte(text))

	case ext == ".pdf" || strings.EqualFold(mimeType, "application/pdf"):
		pdfToTextBin, err := exec.LookPath("pdftotext")
		if err != nil {
			return
		}
		cmdCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		cmd := exec.CommandContext(cmdCtx, pdfToTextBin, "-enc", "UTF-8", "-nopgbrk", diskPath, "-")
		var stdout bytes.Buffer
		cmd.Stdout = &limitedWriter{w: &stdout, n: maxSearchContentBytes}
		_ = cmd.Run()
		if stdout.Len() > 0 {
			h.updateNodeSearchContent(ctx, nodeID, stdout.Bytes())
		}
	}
}

type limitedWriter struct {
	w io.Writer
	n int
}

func (l *limitedWriter) Write(p []byte) (int, error) {
	if l.n <= 0 {
		return len(p), nil
	}
	if len(p) > l.n {
		p = p[:l.n]
	}
	written, err := l.w.Write(p)
	l.n -= written
	return written, err
}

func extractDocxText(r io.ReaderAt, size int64) (string, error) {
	zr, err := zip.NewReader(r, size)
	if err != nil {
		return "", err
	}
	var docFile *zip.File
	for _, f := range zr.File {
		if f.Name == "word/document.xml" {
			docFile = f
			break
		}
	}
	if docFile == nil {
		return "", errors.New("word/document.xml not found")
	}
	rc, err := docFile.Open()
	if err != nil {
		return "", err
	}
	defer rc.Close()

	dec := xml.NewDecoder(io.LimitReader(rc, 10*1024*1024))
	var out strings.Builder
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		switch t := tok.(type) {
		case xml.CharData:
			if out.Len() < maxSearchContentBytes {
				out.Write(t)
				out.WriteByte(' ')
			}
		case xml.EndElement:
			if t.Name.Local == "p" || t.Name.Local == "tr" {
				out.WriteByte('\n')
			}
		}
		if out.Len() >= maxSearchContentBytes {
			break
		}
	}
	return sanitizeForTSVector(out.String()), nil
}

// ---------------------------------------------------------------------------
// 4. Folder Rules Automation & Notifications Helpers
// ---------------------------------------------------------------------------

func matchMimePattern(pattern, mimeType, filename string) bool {
	p := strings.ToLower(strings.TrimSpace(pattern))
	if p == "" || p == "*" || p == "*/*" {
		return true
	}
	mt := strings.ToLower(strings.TrimSpace(mimeType))
	fn := strings.ToLower(strings.TrimSpace(filename))

	if strings.HasPrefix(p, ".") {
		return strings.HasSuffix(fn, p)
	}
	if strings.HasPrefix(p, "*.") {
		return strings.HasSuffix(fn, p[1:])
	}
	if strings.HasSuffix(p, "/*") {
		return strings.HasPrefix(mt, strings.TrimSuffix(p, "*"))
	}
	if matched, err := path.Match(p, mt); err == nil && matched {
		return true
	}
	return mt == p
}

func mapRuleActionToJobType(actionType string) (string, map[string]any) {
	switch strings.ToLower(strings.TrimSpace(actionType)) {
	case "compress_pdf", "pdf.compress":
		return "pdf.compress", map[string]any{"level": "recommended", "save_mode": "copy"}
	case "ocr_pdf", "pdf.ocr":
		return "pdf.ocr", map[string]any{"languages": "spa+eng", "save_mode": "copy"}
	case "convert_image", "file.convert":
		return "file.convert", map[string]any{"target_format": "webp"}
	case "compress_archive", "archive.compress":
		return "archive.compress", map[string]any{"format": "zip"}
	default:
		return "", nil
	}
}

func (h *Handler) triggerFolderRulesBestEffort(ctx context.Context, folderID, nodeID, actorID uuid.UUID, filename, mimeType string) {
	if h.Pool == nil || h.Jobs == nil {
		return
	}
	rCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	rows, err := h.Pool.Query(rCtx, `
		SELECT id, trigger_mime_pattern, action_type, action_config_json
		FROM folder_rules
		WHERE folder_id = $1 AND enabled = TRUE
		ORDER BY created_at ASC
	`, folderID)
	if err != nil {
		return
	}
	type ruleRow struct {
		id         uuid.UUID
		pattern    string
		actionType string
		cfgRaw     []byte
	}
	var rules []ruleRow
	for rows.Next() {
		var rr ruleRow
		if err := rows.Scan(&rr.id, &rr.pattern, &rr.actionType, &rr.cfgRaw); err == nil {
			rules = append(rules, rr)
		}
	}
	rows.Close()

	for _, rr := range rules {
		if !matchMimePattern(rr.pattern, mimeType, filename) {
			continue
		}
		jobType, defaults := mapRuleActionToJobType(rr.actionType)
		if jobType == "" {
			continue
		}
		if h.Registry != nil {
			if proc, ok := h.Registry.Get(jobType); !ok || !proc.Descriptor().Enabled {
				continue
			}
		}
		payload := make(map[string]any)
		for k, v := range defaults {
			payload[k] = v
		}
		var custom map[string]any
		if len(rr.cfgRaw) > 0 {
			if err := json.Unmarshal(rr.cfgRaw, &custom); err == nil {
				for k, v := range custom {
					payload[k] = v
				}
			}
		}
		payload["node_id"] = nodeID.String()
		payload["rule_id"] = rr.id.String()
		payloadRaw, _ := json.Marshal(payload)

		jobID := uuid.New()
		_, err := h.Pool.Exec(rCtx, `
			INSERT INTO background_jobs (id, user_id, type, status, progress, input_node_id, payload_json)
			VALUES ($1, $2, $3, 'queued', 0, $4, $5)
		`, jobID, actorID, jobType, nodeID, payloadRaw)
		if err != nil {
			continue
		}
		if err := h.Jobs.EnqueueProcessorJob(rCtx, jobID); err != nil {
			_, _ = h.Pool.Exec(rCtx, `UPDATE background_jobs SET status = 'failed', error = $2 WHERE id = $1`, jobID, err.Error())
			continue
		}
		if h.Events != nil {
			p := 0
			inStr := nodeID.String()
			h.Events.PublishToUser(rCtx, actorID, events.Envelope{
				Event:     "job.updated",
				JobID:     jobID.String(),
				JobType:   jobType,
				Status:    "queued",
				Progress:  &p,
				InputID:   &inStr,
				Timestamp: time.Now().UTC(),
			})
		}
	}
}

func (h *Handler) insertNotificationBestEffort(ctx context.Context, userID uuid.UUID, notifType, title, body string, resourceID *string) {
	if h.Pool == nil {
		return
	}
	nCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	_, err := h.Pool.Exec(nCtx, `
		INSERT INTO notifications (id, user_id, type, title, body, resource_id)
		VALUES ($1, $2, $3, $4, $5, $6)
	`, uuid.New(), userID, notifType, title, body, resourceID)
	if err != nil {
		slog.Debug("notification insert failed", "user_id", userID, "type", notifType, "err", err)
	}
}

// ---------------------------------------------------------------------------
// 5. Storage Analytics (GET /storage/analytics)
// ---------------------------------------------------------------------------

func reconcileStorageTotalBytes(activeFilesBytes, versionsBytes, trashBytes, vaultBytes int64) int64 {
	return activeFilesBytes + versionsBytes + trashBytes + vaultBytes
}

func (h *Handler) GetStorageAnalytics(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())

	var spaceIDs []uuid.UUID
	var personalSpaceIDs []uuid.UUID
	var quotaBytes *int64
	rawSpace := strings.TrimSpace(r.URL.Query().Get("space_id"))

	if rawSpace != "" {
		sid, err := uuid.Parse(rawSpace)
		if err != nil {
			models.WriteError(w, http.StatusBadRequest, "INVALID_UUID", "invalid space_id")
			return
		}
		_, sp, err := h.Perm.CheckSpace(r.Context(), u.ID, sid)
		if err != nil {
			writePermError(w, err)
			return
		}
		spaceIDs = []uuid.UUID{sid}
		quotaBytes = sp.StorageQuotaBytes
	} else {
		rows, err := h.Pool.Query(r.Context(), `
			SELECT s.id, s.type, s.owner_id
			FROM spaces s
			LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $1
			WHERE (s.type = 'personal' AND s.owner_id = $1)
			   OR (s.type = 'shared' AND sm.user_id IS NOT NULL)
		`, u.ID)
		if err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to list accessible spaces")
			return
		}
		for rows.Next() {
			var sid uuid.UUID
			var spType string
			var ownerID *uuid.UUID
			if err := rows.Scan(&sid, &spType, &ownerID); err == nil {
				spaceIDs = append(spaceIDs, sid)
				if spType == "personal" && ownerID != nil && *ownerID == u.ID {
					personalSpaceIDs = append(personalSpaceIDs, sid)
				}
			}
		}
		rows.Close()
		_ = h.Pool.QueryRow(r.Context(), `SELECT storage_quota_bytes FROM users WHERE id = $1`, u.ID).Scan(&quotaBytes)
	}

	resp := models.StorageAnalyticsResponse{
		QuotaBytes:      quotaBytes,
		Categories:      make([]models.StorageCategoryStat, 0),
		LargestFiles:    make([]models.Node, 0),
		DuplicateGroups: make([]models.DuplicateGroup, 0),
	}

	// Self-heal persisted storage_used_bytes drift in global view using the authoritative
	// node_versions ledger (matches transfer/uploads/admin_spaces accounting).
	if rawSpace == "" {
		var trueUserBytes int64
		if err := h.Pool.QueryRow(r.Context(), `
			SELECT COALESCE(SUM(nv.size_bytes), 0)
			FROM node_versions nv
			JOIN nodes n ON n.id = nv.node_id
			JOIN spaces s ON s.id = n.space_id
			WHERE COALESCE(nv.created_by, s.owner_id) = $1
		`, u.ID).Scan(&trueUserBytes); err == nil {
			_, _ = h.Pool.Exec(r.Context(), `
				UPDATE users SET storage_used_bytes = $2
				WHERE id = $1 AND storage_used_bytes <> $2
			`, u.ID, trueUserBytes)
		}
		for _, pid := range personalSpaceIDs {
			var trueSpaceBytes int64
			if err := h.Pool.QueryRow(r.Context(), `
				SELECT COALESCE(SUM(nv.size_bytes), 0)
				FROM node_versions nv
				JOIN nodes n ON n.id = nv.node_id
				WHERE n.space_id = $1
			`, pid).Scan(&trueSpaceBytes); err == nil {
				_, _ = h.Pool.Exec(r.Context(), `
					UPDATE spaces SET storage_used_bytes = $2
					WHERE id = $1 AND storage_used_bytes <> $2
				`, pid, trueSpaceBytes)
			}
		}
	}

	if len(spaceIDs) == 0 {
		models.WriteJSON(w, http.StatusOK, resp)
		return
	}

	// Reconciled storage totals: active files, trash, vault, and historical versions.
	_ = h.Pool.QueryRow(r.Context(), `
		SELECT
			COALESCE(SUM(CASE WHEN trashed_at IS NULL AND is_folder = FALSE AND is_vault = FALSE THEN size_bytes ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN trashed_at IS NOT NULL AND is_folder = FALSE THEN size_bytes ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN trashed_at IS NULL AND is_folder = FALSE AND is_vault = TRUE THEN size_bytes ELSE 0 END), 0),
			COUNT(*) FILTER (WHERE trashed_at IS NULL AND is_folder = FALSE AND is_vault = FALSE),
			COUNT(*) FILTER (WHERE trashed_at IS NULL AND is_folder = TRUE AND is_vault = FALSE)
		FROM nodes
		WHERE space_id = ANY($1)
	`, spaceIDs).Scan(&resp.ActiveFilesBytes, &resp.TrashBytes, &resp.VaultBytes, &resp.FileCount, &resp.FolderCount)

	_ = h.Pool.QueryRow(r.Context(), `
		SELECT COALESCE(SUM(nv.size_bytes), 0)
		FROM node_versions nv
		JOIN nodes n ON n.id = nv.node_id
		WHERE n.space_id = ANY($1)
		  AND nv.id <> COALESCE(n.current_version_id, '00000000-0000-0000-0000-000000000000'::uuid)
	`, spaceIDs).Scan(&resp.VersionsBytes)

	resp.TotalUsedBytes = reconcileStorageTotalBytes(resp.ActiveFilesBytes, resp.VersionsBytes, resp.TrashBytes, resp.VaultBytes)

	// Category breakdown
	catRows, err := h.Pool.Query(r.Context(), `
		SELECT
			CASE
				WHEN mime_type LIKE 'image/%' THEN 'images'
				WHEN mime_type LIKE 'video/%' THEN 'videos'
				WHEN mime_type LIKE 'audio/%' THEN 'audio'
				WHEN mime_type = 'application/pdf' OR LOWER(name) LIKE '%.pdf' THEN 'pdfs'
				WHEN mime_type LIKE 'text/%'
				  OR mime_type LIKE 'application/vnd.openxmlformats-officedocument.%'
				  OR mime_type LIKE 'application/vnd.oasis.opendocument.%'
				  OR mime_type IN ('application/msword', 'application/rtf', 'application/vnd.ms-excel', 'application/vnd.ms-powerpoint')
				  THEN 'documents'
				WHEN mime_type IN ('application/zip', 'application/x-tar', 'application/gzip', 'application/x-7z-compressed', 'application/x-rar-compressed', 'application/vnd.rar')
				  OR LOWER(name) ~* '\.(zip|tar|gz|tgz|7z|rar)$'
				  THEN 'archives'
				ELSE 'other'
			END AS category,
			COUNT(*) AS file_count,
			COALESCE(SUM(size_bytes), 0) AS total_bytes
		FROM nodes
		WHERE space_id = ANY($1) AND trashed_at IS NULL AND is_folder = FALSE AND is_vault = FALSE
		GROUP BY 1
		ORDER BY total_bytes DESC
	`, spaceIDs)
	if err == nil {
		for catRows.Next() {
			var cs models.StorageCategoryStat
			if err := catRows.Scan(&cs.Category, &cs.FileCount, &cs.TotalBytes); err == nil {
				resp.Categories = append(resp.Categories, cs)
			}
		}
		catRows.Close()
	}

	// Largest files
	lRows, err := h.Pool.Query(r.Context(), `
		SELECT n.id, n.space_id, n.parent_id, n.name, n.is_folder, n.mime_type, n.size_bytes,
		       n.sha256, n.current_version_id, n.thumbnail_status, n.scan_status, n.quarantined_at, n.created_by,
		       FALSE, n.trashed_at, n.trashed_by, n.original_parent_id, n.original_path,
		       n.created_at, n.updated_at
		FROM nodes n
		WHERE n.space_id = ANY($1) AND n.trashed_at IS NULL AND n.is_folder = FALSE AND n.is_vault = FALSE
		ORDER BY n.size_bytes DESC, n.updated_at DESC
		LIMIT 10
	`, spaceIDs)
	if err == nil {
		for lRows.Next() {
			if n, sErr := scanNodeRow(lRows, "viewer"); sErr == nil {
				resp.LargestFiles = append(resp.LargestFiles, n)
			}
		}
		lRows.Close()
		h.enrichNodesMetadata(r.Context(), u.ID, resp.LargestFiles)
	}

	// Duplicate groups (SHA-256)
	dRows, err := h.Pool.Query(r.Context(), `
		SELECT sha256, MAX(size_bytes) AS file_size, COUNT(*) AS cnt
		FROM nodes
		WHERE space_id = ANY($1)
		  AND trashed_at IS NULL
		  AND is_folder = FALSE
		  AND is_vault = FALSE
		  AND size_bytes > 0
		  AND sha256 IS NOT NULL
		  AND sha256 != ''
		GROUP BY sha256
		HAVING COUNT(*) > 1
		ORDER BY (COUNT(*) - 1) * MAX(size_bytes) DESC
		LIMIT 50
	`, spaceIDs)
	if err == nil {
		type dupMeta struct {
			sha   string
			size  int64
			count int
		}
		var metas []dupMeta
		var hashes []string
		for dRows.Next() {
			var dm dupMeta
			if err := dRows.Scan(&dm.sha, &dm.size, &dm.count); err == nil {
				metas = append(metas, dm)
				hashes = append(hashes, dm.sha)
			}
		}
		dRows.Close()

		if len(hashes) > 0 {
			nodesBySha := make(map[string][]models.Node, len(hashes))
			var allDupNodes []models.Node
			nRows, nErr := h.Pool.Query(r.Context(), `
				SELECT n.id, n.space_id, n.parent_id, n.name, n.is_folder, n.mime_type, n.size_bytes,
				       n.sha256, n.current_version_id, n.thumbnail_status, n.scan_status, n.quarantined_at, n.created_by,
				       FALSE, n.trashed_at, n.trashed_by, n.original_parent_id, n.original_path,
				       n.created_at, n.updated_at
				FROM nodes n
				WHERE n.space_id = ANY($1)
				  AND n.trashed_at IS NULL
				  AND n.is_folder = FALSE
				  AND n.is_vault = FALSE
				  AND n.sha256 = ANY($2)
				ORDER BY n.updated_at ASC
			`, spaceIDs, hashes)
			if nErr == nil {
				for nRows.Next() {
					if n, sErr := scanNodeRow(nRows, "viewer"); sErr == nil {
						allDupNodes = append(allDupNodes, n)
					}
				}
				nRows.Close()
				h.enrichNodesMetadata(r.Context(), u.ID, allDupNodes)
				for _, n := range allDupNodes {
					if n.Sha256 != nil {
						nodesBySha[*n.Sha256] = append(nodesBySha[*n.Sha256], n)
					}
				}
			}

			for _, dm := range metas {
				wasted := int64(dm.count-1) * dm.size
				resp.DuplicateWasted += wasted
				grpNodes := nodesBySha[dm.sha]
				if grpNodes == nil {
					grpNodes = []models.Node{}
				}
				resp.DuplicateGroups = append(resp.DuplicateGroups, models.DuplicateGroup{
					Sha256:        dm.sha,
					FileSizeBytes: dm.size,
					Count:         dm.count,
					WastedBytes:   wasted,
					Nodes:         grpNodes,
				})
			}
		}
	}

	models.WriteJSON(w, http.StatusOK, resp)
}

// ---------------------------------------------------------------------------
// 6. Tags CRUD
// ---------------------------------------------------------------------------

func (h *Handler) ListTags(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	rows, err := h.Pool.Query(r.Context(), `
		SELECT id, user_id, name, color, created_at
		FROM tags
		WHERE user_id = $1
		ORDER BY LOWER(name) ASC
	`, u.ID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to list tags")
		return
	}
	defer rows.Close()

	items := make([]models.Tag, 0)
	for rows.Next() {
		var t models.Tag
		if err := rows.Scan(&t.ID, &t.UserID, &t.Name, &t.Color, &t.CreatedAt); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan tag")
			return
		}
		items = append(items, t)
	}
	models.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) CreateTag(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.CreateTagRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" || len([]rune(name)) > 50 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "name must be between 1 and 50 characters")
		return
	}
	color := strings.TrimSpace(req.Color)
	if color == "" {
		color = "#3b82f6"
	}
	if !reTagColor.MatchString(color) {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "color must be a valid hex color (#RRGGBB)")
		return
	}

	var t models.Tag
	err := h.Pool.QueryRow(r.Context(), `
		INSERT INTO tags (id, user_id, name, color)
		VALUES ($1, $2, $3, $4)
		RETURNING id, user_id, name, color, created_at
	`, uuid.New(), u.ID, name, color).Scan(&t.ID, &t.UserID, &t.Name, &t.Color, &t.CreatedAt)
	if err != nil {
		if isUniqueViolation(err) {
			models.WriteError(w, http.StatusConflict, "TAG_EXISTS", "A tag with that name already exists")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to create tag")
		return
	}
	models.WriteJSON(w, http.StatusCreated, t)
}

func (h *Handler) DeleteTag(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	tagID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	tag, err := h.Pool.Exec(r.Context(), `DELETE FROM tags WHERE id = $1 AND user_id = $2`, tagID, u.ID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to delete tag")
		return
	}
	if tag.RowsAffected() == 0 {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Tag not found")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) AttachNodeTag(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	tagID, ok := parseUUIDParam(w, r, "tag_id")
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

	var exists bool
	if err := h.Pool.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM tags WHERE id = $1 AND user_id = $2)`, tagID, u.ID).Scan(&exists); err != nil || !exists {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Tag not found")
		return
	}

	if _, err := h.Pool.Exec(r.Context(), `
		INSERT INTO node_tags (node_id, tag_id) VALUES ($1, $2) ON CONFLICT DO NOTHING
	`, nodeID, tagID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to attach tag")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) DetachNodeTag(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	tagID, ok := parseUUIDParam(w, r, "tag_id")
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

	var exists bool
	if err := h.Pool.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM tags WHERE id = $1 AND user_id = $2)`, tagID, u.ID).Scan(&exists); err != nil || !exists {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Tag not found")
		return
	}

	_, _ = h.Pool.Exec(r.Context(), `DELETE FROM node_tags WHERE node_id = $1 AND tag_id = $2`, nodeID, tagID)
	w.WriteHeader(http.StatusNoContent)
}

// ---------------------------------------------------------------------------
// 7. Archive Contents Inspector (GET /nodes/{id}/archive-contents)
// ---------------------------------------------------------------------------

func sanitizeArchiveEntryPath(raw string) string {
	s := strings.ReplaceAll(raw, "\\", "/")
	s = strings.ReplaceAll(s, "\x00", "")
	s = strings.TrimLeft(s, "/")
	parts := strings.Split(s, "/")
	clean := make([]string, 0, len(parts))
	for _, p := range parts {
		if p == "" || p == "." || p == ".." {
			continue
		}
		clean = append(clean, p)
	}
	return strings.Join(clean, "/")
}

func inspectZipReader(zr *zip.Reader, maxEntries int) ([]models.ArchiveEntry, int, int64, bool) {
	entries := make([]models.ArchiveEntry, 0, min(len(zr.File), maxEntries))
	totalFiles := 0
	var totalSize int64
	truncated := false

	for _, f := range zr.File {
		cleanPath := sanitizeArchiveEntryPath(f.Name)
		if cleanPath == "" {
			continue
		}
		isDir := f.FileInfo().IsDir() || strings.HasSuffix(f.Name, "/")
		if !isDir {
			totalFiles++
			totalSize += int64(f.UncompressedSize64)
		}
		if len(entries) >= maxEntries {
			truncated = true
			continue
		}
		mod := f.Modified
		var modPtr *time.Time
		if !mod.IsZero() {
			t := mod.UTC()
			modPtr = &t
		}
		entries = append(entries, models.ArchiveEntry{
			Path:           cleanPath,
			Name:           path.Base(cleanPath),
			IsDir:          isDir,
			SizeBytes:      int64(f.UncompressedSize64),
			CompressedSize: int64(f.CompressedSize64),
			ModifiedAt:     modPtr,
		})
	}
	return entries, totalFiles, totalSize, truncated
}

func inspectTarReader(tr *tar.Reader, maxEntries int) ([]models.ArchiveEntry, int, int64, bool, error) {
	entries := make([]models.ArchiveEntry, 0)
	totalFiles := 0
	var totalSize int64
	truncated := false

	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, 0, 0, false, err
		}
		cleanPath := sanitizeArchiveEntryPath(hdr.Name)
		if cleanPath == "" {
			continue
		}
		isDir := hdr.Typeflag == tar.TypeDir
		if !isDir && hdr.Typeflag == tar.TypeReg {
			totalFiles++
			if hdr.Size > 0 {
				totalSize += hdr.Size
			}
		}
		if len(entries) >= maxEntries {
			truncated = true
			continue
		}
		var modPtr *time.Time
		if !hdr.ModTime.IsZero() {
			t := hdr.ModTime.UTC()
			modPtr = &t
		}
		entries = append(entries, models.ArchiveEntry{
			Path:           cleanPath,
			Name:           path.Base(cleanPath),
			IsDir:          isDir,
			SizeBytes:      hdr.Size,
			CompressedSize: 0,
			ModifiedAt:     modPtr,
		})
	}
	return entries, totalFiles, totalSize, truncated, nil
}

func inspectArchiveFile(diskPath, filename string, maxEntries int) (string, []models.ArchiveEntry, int, int64, bool, error) {
	lower := strings.ToLower(filename)
	switch {
	case strings.HasSuffix(lower, ".zip"):
		zr, err := zip.OpenReader(diskPath)
		if err != nil {
			return "", nil, 0, 0, false, err
		}
		defer zr.Close()
		entries, totalFiles, totalSize, truncated := inspectZipReader(&zr.Reader, maxEntries)
		return "zip", entries, totalFiles, totalSize, truncated, nil

	case strings.HasSuffix(lower, ".tar.gz") || strings.HasSuffix(lower, ".tgz"):
		f, err := os.Open(diskPath)
		if err != nil {
			return "", nil, 0, 0, false, err
		}
		defer f.Close()
		gr, err := gzip.NewReader(f)
		if err != nil {
			return "", nil, 0, 0, false, err
		}
		defer gr.Close()
		entries, totalFiles, totalSize, truncated, err := inspectTarReader(tar.NewReader(gr), maxEntries)
		if err != nil {
			return "", nil, 0, 0, false, err
		}
		return "tar.gz", entries, totalFiles, totalSize, truncated, nil

	case strings.HasSuffix(lower, ".tar"):
		f, err := os.Open(diskPath)
		if err != nil {
			return "", nil, 0, 0, false, err
		}
		defer f.Close()
		entries, totalFiles, totalSize, truncated, err := inspectTarReader(tar.NewReader(f), maxEntries)
		if err != nil {
			return "", nil, 0, 0, false, err
		}
		return "tar", entries, totalFiles, totalSize, truncated, nil

	default:
		return "", nil, 0, 0, false, errors.New("unsupported archive format")
	}
}

func (h *Handler) GetArchiveContents(w http.ResponseWriter, r *http.Request) {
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
	if node.IsFolder || node.TrashedAt != nil || node.CurrentVersionID == nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Active file not found")
		return
	}
	if node.ScanStatus == "infected" {
		models.WriteError(w, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection")
		return
	}

	var storageKey string
	if err := h.Pool.QueryRow(r.Context(), `SELECT storage_key FROM node_versions WHERE id = $1`, *node.CurrentVersionID).Scan(&storageKey); err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "File version not found")
		return
	}
	diskPath, err := h.Storage.ResolveStorageKey(storageKey)
	if err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "File blob missing")
		return
	}

	format, entries, totalFiles, totalSize, truncated, err := inspectArchiveFile(diskPath, node.Name, maxArchiveEntries)
	if err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_ARCHIVE", "Failed to inspect archive: "+err.Error())
		return
	}

	models.WriteJSON(w, http.StatusOK, models.ArchiveContentsResponse{
		NodeID:     node.ID,
		Format:     format,
		TotalFiles: totalFiles,
		TotalSize:  totalSize,
		Truncated:  truncated,
		Entries:    entries,
	})
}

// ---------------------------------------------------------------------------
// 8. Remote Fetch with Strict Anti-SSRF (POST /nodes/remote-fetch)
// ---------------------------------------------------------------------------

var blockedCIDRs []*net.IPNet

func init() {
	for _, cidr := range []string{
		"0.0.0.0/8",
		"10.0.0.0/8",
		"100.64.0.0/10",
		"127.0.0.0/8",
		"169.254.0.0/16",
		"172.16.0.0/12",
		"192.0.0.0/24",
		"192.0.2.0/24",
		"192.168.0.0/16",
		"198.18.0.0/15",
		"224.0.0.0/4",
		"240.0.0.0/4",
		"::/128",
		"::1/128",
		"fc00::/7",
		"fe80::/10",
		"ff00::/8",
	} {
		_, n, err := net.ParseCIDR(cidr)
		if err == nil {
			blockedCIDRs = append(blockedCIDRs, n)
		}
	}
}

func isBlockedIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	if v4 := ip.To4(); v4 != nil {
		ip = v4
	}
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
		ip.IsMulticast() || ip.IsUnspecified() || ip.IsInterfaceLocalMulticast() {
		return true
	}
	for _, n := range blockedCIDRs {
		if n.Contains(ip) {
			return true
		}
	}
	return false
}

var errRemoteSSRF = errors.New("remote URL blocked by SSRF policy")

func validateSafeRemoteURL(ctx context.Context, rawURL string) (*url.URL, []net.IP, error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return nil, nil, fmt.Errorf("%w: invalid URL", errRemoteSSRF)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, nil, fmt.Errorf("%w: only http and https schemes are allowed", errRemoteSSRF)
	}
	if u.User != nil {
		return nil, nil, fmt.Errorf("%w: embedded credentials are not allowed", errRemoteSSRF)
	}
	host := strings.TrimSpace(u.Hostname())
	if host == "" {
		return nil, nil, fmt.Errorf("%w: missing hostname", errRemoteSSRF)
	}
	lowerHost := strings.ToLower(host)
	if lowerHost == "localhost" || strings.HasSuffix(lowerHost, ".localhost") || strings.HasSuffix(lowerHost, ".local") || strings.HasSuffix(lowerHost, ".internal") {
		return nil, nil, fmt.Errorf("%w: hostname %q is blocked", errRemoteSSRF, host)
	}

	if ip := net.ParseIP(host); ip != nil {
		if isBlockedIP(ip) {
			return nil, nil, fmt.Errorf("%w: IP %s is blocked", errRemoteSSRF, ip.String())
		}
		return u, []net.IP{ip}, nil
	}

	lookupCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	addrs, err := net.DefaultResolver.LookupIPAddr(lookupCtx, host)
	if err != nil || len(addrs) == 0 {
		return nil, nil, fmt.Errorf("failed to resolve host %q: %w", host, err)
	}
	var allowed []net.IP
	for _, a := range addrs {
		if isBlockedIP(a.IP) {
			return nil, nil, fmt.Errorf("%w: resolved IP %s is blocked", errRemoteSSRF, a.IP.String())
		}
		allowed = append(allowed, a.IP)
	}
	return u, allowed, nil
}

func newSafeRemoteHTTPClient(maxRedirects int) *http.Client {
	dialer := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
	tr := &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil || len(addrs) == 0 {
				return nil, fmt.Errorf("DNS lookup failed for %q", host)
			}
			for _, a := range addrs {
				if isBlockedIP(a.IP) {
					return nil, fmt.Errorf("%w: connection to %s blocked", errRemoteSSRF, a.IP.String())
				}
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(addrs[0].IP.String(), port))
		},
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 15 * time.Second,
		MaxIdleConns:          10,
	}
	return &http.Client{
		Transport: tr,
		Timeout:   60 * time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= maxRedirects {
				return fmt.Errorf("too many redirects (max %d)", maxRedirects)
			}
			if _, _, err := validateSafeRemoteURL(req.Context(), req.URL.String()); err != nil {
				return err
			}
			return nil
		},
	}
}

func htmlToMarkdown(rawHTML string) string {
	title := ""
	if m := reHTMLTitle.FindStringSubmatch(rawHTML); len(m) > 1 {
		title = strings.TrimSpace(html.UnescapeString(reHTMLTag.ReplaceAllString(m[1], "")))
	}
	s := reHTMLScript.ReplaceAllString(rawHTML, "")
	s = reHTMLHeading.ReplaceAllStringFunc(s, func(match string) string {
		sub := reHTMLHeading.FindStringSubmatch(match)
		if len(sub) < 3 {
			return match
		}
		level, _ := strconv.Atoi(sub[1])
		inner := strings.TrimSpace(reHTMLTag.ReplaceAllString(sub[2], ""))
		return "\n\n" + strings.Repeat("#", level) + " " + inner + "\n\n"
	})
	s = reHTMLAnchor.ReplaceAllStringFunc(s, func(match string) string {
		sub := reHTMLAnchor.FindStringSubmatch(match)
		if len(sub) < 3 {
			return match
		}
		href := strings.TrimSpace(sub[1])
		text := strings.TrimSpace(reHTMLTag.ReplaceAllString(sub[2], ""))
		if text == "" {
			text = href
		}
		if strings.HasPrefix(strings.ToLower(href), "javascript:") {
			return text
		}
		return fmt.Sprintf("[%s](%s)", text, href)
	})
	s = reHTMLList.ReplaceAllString(s, "\n- $1")
	s = reHTMLBr.ReplaceAllString(s, "\n")
	s = reHTMLBlock.ReplaceAllString(s, "\n\n")
	s = reHTMLTag.ReplaceAllString(s, "")
	s = html.UnescapeString(s)

	lines := strings.Split(s, "\n")
	cleaned := make([]string, 0, len(lines))
	for _, ln := range lines {
		t := strings.TrimSpace(ln)
		cleaned = append(cleaned, t)
	}
	body := strings.TrimSpace(reMultiNewln.ReplaceAllString(strings.Join(cleaned, "\n"), "\n\n"))
	if title != "" && !strings.HasPrefix(body, "# ") {
		return "# " + title + "\n\n" + body + "\n"
	}
	return body + "\n"
}

func (h *Handler) PostRemoteFetch(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.RemoteFetchRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	if strings.TrimSpace(req.URL) == "" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "url is required")
		return
	}

	// Verify destination write permission before performing outbound HTTP request.
	if req.ParentID != nil {
		capab, parent, err := h.Perm.CheckNode(r.Context(), u.ID, *req.ParentID)
		if err != nil {
			writePermError(w, err)
			return
		}
		if !capab.CanWrite || !parent.IsFolder || parent.TrashedAt != nil {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission on active parent folder required")
			return
		}
		if parent.SpaceID != req.SpaceID {
			models.WriteError(w, http.StatusBadRequest, "SPACE_MISMATCH", "parent_id does not belong to space_id")
			return
		}
	} else {
		capab, _, err := h.Perm.CheckSpace(r.Context(), u.ID, req.SpaceID)
		if err != nil {
			writePermError(w, err)
			return
		}
		if !capab.CanWrite {
			models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission on target space required")
			return
		}
	}

	parsedURL, _, err := validateSafeRemoteURL(r.Context(), req.URL)
	if err != nil {
		if errors.Is(err, errRemoteSSRF) {
			models.WriteError(w, http.StatusBadRequest, "SSRF_BLOCKED", err.Error())
			return
		}
		models.WriteError(w, http.StatusBadRequest, "FETCH_FAILED", err.Error())
		return
	}

	client := newSafeRemoteHTTPClient(maxRemoteRedirects)
	httpReq, err := http.NewRequestWithContext(r.Context(), http.MethodGet, parsedURL.String(), nil)
	if err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_URL", err.Error())
		return
	}
	httpReq.Header.Set("User-Agent", "NexDrive-RemoteFetch/1.0")

	resp, err := client.Do(httpReq)
	if err != nil {
		if errors.Is(err, errRemoteSSRF) {
			models.WriteError(w, http.StatusBadRequest, "SSRF_BLOCKED", err.Error())
			return
		}
		models.WriteError(w, http.StatusBadGateway, "FETCH_FAILED", "Failed to download remote resource: "+err.Error())
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		models.WriteError(w, http.StatusBadGateway, "FETCH_FAILED", fmt.Sprintf("Remote server returned HTTP %d", resp.StatusCode))
		return
	}
	if resp.ContentLength > maxRemoteFetchBytes {
		models.WriteError(w, http.StatusRequestEntityTooLarge, "CONTENT_TOO_LARGE", "Remote file exceeds maximum size of 100 MiB")
		return
	}

	// Read with strict 100 MiB cap
	rawData, err := io.ReadAll(io.LimitReader(resp.Body, maxRemoteFetchBytes+1))
	if err != nil {
		models.WriteError(w, http.StatusBadGateway, "FETCH_FAILED", "Failed reading remote response body")
		return
	}
	if int64(len(rawData)) > maxRemoteFetchBytes {
		models.WriteError(w, http.StatusRequestEntityTooLarge, "CONTENT_TOO_LARGE", "Remote file exceeds maximum size of 100 MiB")
		return
	}

	contentType := strings.TrimSpace(strings.Split(resp.Header.Get("Content-Type"), ";")[0])
	if contentType == "" {
		contentType = "application/octet-stream"
	}

	finalData := rawData
	finalMime := contentType
	isHTMLCapture := false
	desiredName := ""
	if req.Filename != nil {
		desiredName = strings.TrimSpace(*req.Filename)
	}
	if desiredName == "" {
		if cd := resp.Header.Get("Content-Disposition"); cd != "" {
			if idx := strings.Index(strings.ToLower(cd), "filename="); idx >= 0 {
				cand := strings.Trim(cd[idx+9:], ` "';`)
				desiredName = filepath.Base(cand)
			}
		}
	}
	if desiredName == "" {
		base := path.Base(parsedURL.Path)
		if base != "" && base != "/" && base != "." {
			desiredName = base
		} else {
			desiredName = parsedURL.Hostname()
		}
	}

	if strings.EqualFold(contentType, "text/html") || strings.EqualFold(contentType, "application/xhtml+xml") {
		isHTMLCapture = true
		finalData = []byte(htmlToMarkdown(string(rawData)))
		finalMime = "text/markdown; charset=utf-8"
		if !strings.HasSuffix(strings.ToLower(desiredName), ".md") {
			stem := strings.TrimSuffix(desiredName, filepath.Ext(desiredName))
			if stem == "" {
				stem = "captura"
			}
			desiredName = stem + ".md"
		}
	}

	safeName, err := validateNodeName(desiredName)
	if err != nil {
		safeName = "remote-file"
		if isHTMLCapture {
			safeName += ".md"
		}
	}
	finalName, err := h.pickNonConflictingName(r.Context(), req.SpaceID, req.ParentID, safeName)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to resolve target filename")
		return
	}

	nodeRec, status, code, msg := h.createNewFileNodeFromBytes(r.Context(), u.ID, req.SpaceID, req.ParentID, finalName, finalMime, finalData)
	if code != "" {
		models.WriteError(w, status, code, msg)
		return
	}

	if isTextIndexableFile(nodeRec.Name, finalMime) {
		h.updateNodeSearchContent(r.Context(), nodeRec.ID, finalData)
	}
	h.publishNodeEvent(r.Context(), "node.created", nodeRec.SpaceID, nodeRec.ID, nodeRec.ParentID, &nodeRec.IsFolder, nodeRec.Name, nil)

	// Record completed job row to match OpenAPI BackgroundJob (202) response schema.
	jobID := uuid.New()
	payloadMap := map[string]any{
		"url":       parsedURL.String(),
		"space_id":  req.SpaceID.String(),
		"parent_id": req.ParentID,
		"filename":  finalName,
	}
	resultMap := map[string]any{
		"node_id":          nodeRec.ID.String(),
		"name":             nodeRec.Name,
		"mime_type":        nodeRec.MimeType,
		"size_bytes":       nodeRec.SizeBytes,
		"html_to_markdown": isHTMLCapture,
	}
	pRaw, _ := json.Marshal(payloadMap)
	rRaw, _ := json.Marshal(resultMap)

	var job models.BackgroundJob
	job.ID = jobID
	job.UserID = &u.ID
	job.Type = "remote.fetch"
	job.Status = "completed"
	job.Progress = 100
	job.OutputNodeID = &nodeRec.ID
	job.PayloadJSON = payloadMap
	job.ResultJSON = resultMap
	job.CreatedAt = time.Now().UTC()
	job.UpdatedAt = job.CreatedAt

	_ = h.Pool.QueryRow(r.Context(), `
		INSERT INTO background_jobs (id, user_id, type, status, progress, output_node_id, payload_json, result_json)
		VALUES ($1, $2, 'remote.fetch', 'completed', 100, $3, $4, $5)
		RETURNING created_at, updated_at
	`, jobID, u.ID, nodeRec.ID, pRaw, rRaw).Scan(&job.CreatedAt, &job.UpdatedAt)

	models.WriteJSON(w, http.StatusAccepted, job)
}

// ---------------------------------------------------------------------------
// 9. Comments & Node Activity
// ---------------------------------------------------------------------------

func (h *Handler) ListNodeComments(w http.ResponseWriter, r *http.Request) {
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

	rows, err := h.Pool.Query(r.Context(), `
		SELECT c.id, c.node_id, c.user_id, c.body, c.created_at, c.updated_at,
		       u.id, u.email, u.name
		FROM node_comments c
		JOIN users u ON u.id = c.user_id
		WHERE c.node_id = $1
		ORDER BY c.created_at ASC
	`, nodeID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load comments")
		return
	}
	defer rows.Close()

	items := make([]models.NodeComment, 0)
	for rows.Next() {
		var c models.NodeComment
		if err := rows.Scan(&c.ID, &c.NodeID, &c.UserID, &c.Body, &c.CreatedAt, &c.UpdatedAt,
			&c.User.ID, &c.User.Email, &c.User.Name); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan comment")
			return
		}
		items = append(items, c)
	}
	models.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) CreateNodeComment(w http.ResponseWriter, r *http.Request) {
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
	if !capab.CanRead || node.TrashedAt != nil {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Read permission on active node required")
		return
	}

	var req models.CreateCommentRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	body := strings.TrimSpace(req.Body)
	if body == "" || len([]rune(body)) > 4000 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "body must be between 1 and 4000 characters")
		return
	}

	var c models.NodeComment
	err = h.Pool.QueryRow(r.Context(), `
		INSERT INTO node_comments (id, node_id, user_id, body)
		VALUES ($1, $2, $3, $4)
		RETURNING id, node_id, user_id, body, created_at, updated_at
	`, uuid.New(), nodeID, u.ID, body).Scan(&c.ID, &c.NodeID, &c.UserID, &c.Body, &c.CreatedAt, &c.UpdatedAt)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to create comment")
		return
	}
	_ = h.Pool.QueryRow(r.Context(), `SELECT id, email, name FROM users WHERE id = $1`, u.ID).Scan(&c.User.ID, &c.User.Email, &c.User.Name)

	// Detect @email and @name mentions and create notifications
	h.notifyCommentMentions(r.Context(), u.ID, c.User.Name, node.ID, node.Name, body)

	h.logActivity(r.Context(), h.Pool, &node.SpaceID, &node.ID, &u.ID, "node.comment_created", map[string]any{
		"comment_id": c.ID.String(),
	})
	models.WriteJSON(w, http.StatusCreated, c)
}

func (h *Handler) notifyCommentMentions(ctx context.Context, authorID uuid.UUID, authorName string, nodeID uuid.UUID, nodeName, body string) {
	seen := make(map[uuid.UUID]bool)
	notified := func(targetID uuid.UUID) {
		if targetID == authorID || seen[targetID] {
			return
		}
		seen[targetID] = true
		resID := nodeID.String()
		display := authorName
		if display == "" {
			display = "Alguien"
		}
		preview := body
		if len([]rune(preview)) > 140 {
			preview = string([]rune(preview)[:140]) + "..."
		}
		h.insertNotificationBestEffort(ctx, targetID, "mention",
			fmt.Sprintf("%s te mencionó en %s", display, nodeName),
			preview, &resID)
	}

	for _, m := range reMentionMail.FindAllStringSubmatch(body, 10) {
		email := strings.ToLower(m[1])
		var tid uuid.UUID
		if err := h.Pool.QueryRow(ctx, `SELECT id FROM users WHERE LOWER(email) = $1 AND is_active = TRUE`, email).Scan(&tid); err == nil {
			notified(tid)
		}
	}
	for _, m := range reMentionName.FindAllStringSubmatch(body, 10) {
		tok := strings.TrimSpace(m[1])
		if tok == "" || strings.Contains(tok, "@") {
			continue
		}
		escaped := escapeLikePattern(tok)
		rows, err := h.Pool.Query(ctx, `
			SELECT id FROM users
			WHERE is_active = TRUE
			  AND (LOWER(name) = LOWER($1) OR LOWER(SPLIT_PART(email, '@', 1)) = LOWER($1) OR name ILIKE $2 || '%' ESCAPE '\')
			LIMIT 3
		`, tok, escaped)
		if err != nil {
			continue
		}
		for rows.Next() {
			var tid uuid.UUID
			if err := rows.Scan(&tid); err == nil {
				notified(tid)
			}
		}
		rows.Close()
	}
}

func (h *Handler) DeleteNodeComment(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	nodeID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	commentID, ok := parseUUIDParam(w, r, "comment_id")
	if !ok {
		return
	}
	capab, _, err := h.Perm.CheckNode(r.Context(), u.ID, nodeID)
	if err != nil {
		writePermError(w, err)
		return
	}

	var ownerID uuid.UUID
	err = h.Pool.QueryRow(r.Context(), `
		SELECT user_id FROM node_comments WHERE id = $1 AND node_id = $2
	`, commentID, nodeID).Scan(&ownerID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Comment not found")
			return
		}
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load comment")
		return
	}
	if ownerID != u.ID && !capab.CanManage && u.Role != "admin" {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Only the comment author or a manager can delete this comment")
		return
	}

	_, _ = h.Pool.Exec(r.Context(), `DELETE FROM node_comments WHERE id = $1`, commentID)
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) ListNodeActivity(w http.ResponseWriter, r *http.Request) {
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
	limit, _ := parsePagination(r, 50, 200)

	rows, err := h.Pool.Query(r.Context(), `
		SELECT a.id, a.action, a.actor_id, u.email, a.details_json, a.created_at
		FROM activity_logs a
		LEFT JOIN users u ON u.id = a.actor_id
		WHERE a.node_id = $1
		ORDER BY a.created_at DESC
		LIMIT $2
	`, nodeID, limit)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to load activity")
		return
	}
	defer rows.Close()

	items := make([]models.NodeActivityItem, 0)
	for rows.Next() {
		var it models.NodeActivityItem
		var rawMeta []byte
		if err := rows.Scan(&it.ID, &it.EventType, &it.ActorUserID, &it.ActorEmail, &rawMeta, &it.Timestamp); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan activity item")
			return
		}
		it.Severity = "info"
		it.Description = describeNodeActivity(it.EventType, it.ActorEmail)
		if len(rawMeta) > 0 {
			_ = json.Unmarshal(rawMeta, &it.Metadata)
		}
		items = append(items, it)
	}
	models.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

func describeNodeActivity(action string, actorEmail *string) string {
	who := "Sistema"
	if actorEmail != nil && *actorEmail != "" {
		who = *actorEmail
	}
	switch action {
	case "file.uploaded":
		return who + " subió el archivo"
	case "file.version_uploaded":
		return who + " subió una nueva versión"
	case "node.updated":
		return who + " modificó el elemento"
	case "node.restored":
		return who + " restauró el elemento"
	case "node.content_saved":
		return who + " guardó cambios de contenido"
	case "node.shared":
		return who + " compartió el elemento"
	case "public_link.created":
		return who + " creó un enlace público"
	case "node.comment_created":
		return who + " añadió un comentario"
	case "node.exif_stripped":
		return who + " eliminó metadatos EXIF/GPS"
	case "folder.created":
		return who + " creó la carpeta"
	case "office.document_created":
		return who + " creó el documento"
	default:
		return who + " · " + action
	}
}

// ---------------------------------------------------------------------------
// 10. EXIF Pure-Go Parser & Stripper
// ---------------------------------------------------------------------------

func parseImageExif(data []byte, nodeID uuid.UUID) (res models.ExifMetadataResponse) {
	res.NodeID = nodeID
	defer func() {
		if r := recover(); r != nil {
			// Malformed EXIF must never panic the handler.
		}
	}()

	// Dimensions via stdlib image.DecodeConfig
	if cfg, _, err := image.DecodeConfig(bytes.NewReader(data)); err == nil && cfg.Width > 0 && cfg.Height > 0 {
		w, h := cfg.Width, cfg.Height
		res.Width = &w
		res.Height = &h
	}

	// Only JPEG APP1 carries standard EXIF TIFF payload here
	if len(data) < 4 || data[0] != 0xFF || data[1] != 0xD8 {
		return res
	}

	pos := 2
	for pos+4 <= len(data) {
		if data[pos] != 0xFF {
			break
		}
		marker := data[pos+1]
		pos += 2
		if marker == 0xDA || marker == 0xD9 { // SOS or EOI
			break
		}
		if marker == 0x01 || (marker >= 0xD0 && marker <= 0xD7) {
			continue
		}
		if pos+2 > len(data) {
			break
		}
		segLen := int(binary.BigEndian.Uint16(data[pos : pos+2]))
		if segLen < 2 || pos+segLen > len(data) {
			break
		}
		seg := data[pos+2 : pos+segLen]
		pos += segLen

		if marker == 0xE1 && len(seg) > 14 && string(seg[:6]) == "Exif\x00\x00" {
			parseTIFFExif(seg[6:], &res)
			return res
		}
	}
	return res
}

func parseTIFFExif(tiff []byte, res *models.ExifMetadataResponse) {
	if len(tiff) < 8 {
		return
	}
	var bo binary.ByteOrder
	switch string(tiff[:2]) {
	case "II":
		bo = binary.LittleEndian
	case "MM":
		bo = binary.BigEndian
	default:
		return
	}
	if bo.Uint16(tiff[2:4]) != 0x002A {
		return
	}
	ifd0Offset := int(bo.Uint32(tiff[4:8]))
	if ifd0Offset < 8 || ifd0Offset >= len(tiff) {
		return
	}

	res.HasExif = true
	raw := make(map[string]any)
	var exifIFDOff, gpsIFDOff int

	readIFD := func(offset int, fn func(tag uint16, typ uint16, count uint32, valOff int, valBytes []byte)) {
		if offset < 0 || offset+2 > len(tiff) {
			return
		}
		n := int(bo.Uint16(tiff[offset : offset+2]))
		pos := offset + 2
		for i := 0; i < n; i++ {
			if pos+12 > len(tiff) {
				break
			}
			tag := bo.Uint16(tiff[pos : pos+2])
			typ := bo.Uint16(tiff[pos+2 : pos+4])
			count := bo.Uint32(tiff[pos+4 : pos+8])
			valBytes := tiff[pos+8 : pos+12]
			valOff := int(bo.Uint32(valBytes))
			fn(tag, typ, count, valOff, valBytes)
			pos += 12
		}
	}

	readASCII := func(count uint32, valOff int, valBytes []byte) string {
		if count == 0 || count > 4096 {
			return ""
		}
		var b []byte
		if count <= 4 {
			b = valBytes[:count]
		} else {
			if valOff < 0 || valOff+int(count) > len(tiff) {
				return ""
			}
			b = tiff[valOff : valOff+int(count)]
		}
		return strings.TrimSpace(strings.TrimRight(string(b), "\x00"))
	}

	readRational := func(valOff int) (num, den uint32, ok bool) {
		if valOff < 0 || valOff+8 > len(tiff) {
			return 0, 0, false
		}
		return bo.Uint32(tiff[valOff : valOff+4]), bo.Uint32(tiff[valOff+4 : valOff+8]), true
	}

	readShort := func(valBytes []byte) int {
		return int(bo.Uint16(valBytes[:2]))
	}

	readGPSCoord := func(count uint32, valOff int) (float64, bool) {
		if count != 3 || valOff < 0 || valOff+24 > len(tiff) {
			return 0, false
		}
		dN, dD := bo.Uint32(tiff[valOff:valOff+4]), bo.Uint32(tiff[valOff+4:valOff+8])
		mN, mD := bo.Uint32(tiff[valOff+8:valOff+12]), bo.Uint32(tiff[valOff+12:valOff+16])
		sN, sD := bo.Uint32(tiff[valOff+16:valOff+20]), bo.Uint32(tiff[valOff+20:valOff+24])
		if dD == 0 || mD == 0 || sD == 0 {
			return 0, false
		}
		return float64(dN)/float64(dD) + (float64(mN)/float64(mD))/60.0 + (float64(sN)/float64(sD))/3600.0, true
	}

	readIFD(ifd0Offset, func(tag, typ uint16, count uint32, valOff int, valBytes []byte) {
		switch tag {
		case 0x010F: // Make
			res.Make = readASCII(count, valOff, valBytes)
		case 0x0110: // Model
			res.Model = readASCII(count, valOff, valBytes)
		case 0x0112: // Orientation
			o := readShort(valBytes)
			res.Orientation = &o
		case 0x0131: // Software
			res.Software = readASCII(count, valOff, valBytes)
		case 0x0132: // DateTime
			res.DateTime = readASCII(count, valOff, valBytes)
		case 0x8769: // ExifIFD
			exifIFDOff = valOff
		case 0x8825: // GPS IFD
			gpsIFDOff = valOff
			res.HasGPS = true
		}
	})

	if exifIFDOff > 0 {
		readIFD(exifIFDOff, func(tag, typ uint16, count uint32, valOff int, valBytes []byte) {
			switch tag {
			case 0x829A: // ExposureTime
				if n, d, ok := readRational(valOff); ok && d > 0 {
					if n >= d {
						res.Exposure = fmt.Sprintf("%.1fs", float64(n)/float64(d))
					} else {
						res.Exposure = fmt.Sprintf("1/%d", int(math.Round(float64(d)/float64(n))))
					}
				}
			case 0x829D: // FNumber
				if n, d, ok := readRational(valOff); ok && d > 0 {
					res.FNumber = fmt.Sprintf("f/%.1f", float64(n)/float64(d))
				}
			case 0x8827: // ISO
				iso := readShort(valBytes)
				res.ISO = &iso
			case 0x9003: // DateTimeOriginal
				if s := readASCII(count, valOff, valBytes); s != "" {
					res.DateTime = s
				}
			case 0x920A: // FocalLength
				if n, d, ok := readRational(valOff); ok && d > 0 {
					res.FocalLength = fmt.Sprintf("%.1fmm", float64(n)/float64(d))
				}
			}
		})
	}

	if gpsIFDOff > 0 {
		var latRef, lonRef string
		var latVal, lonVal *float64
		readIFD(gpsIFDOff, func(tag, typ uint16, count uint32, valOff int, valBytes []byte) {
			switch tag {
			case 0x0001:
				latRef = readASCII(count, valOff, valBytes)
			case 0x0002:
				if v, ok := readGPSCoord(count, valOff); ok {
					latVal = &v
				}
			case 0x0003:
				lonRef = readASCII(count, valOff, valBytes)
			case 0x0004:
				if v, ok := readGPSCoord(count, valOff); ok {
					lonVal = &v
				}
			}
		})
		if latVal != nil {
			v := *latVal
			if strings.EqualFold(latRef, "S") {
				v = -v
			}
			res.Latitude = &v
		}
		if lonVal != nil {
			v := *lonVal
			if strings.EqualFold(lonRef, "W") {
				v = -v
			}
			res.Longitude = &v
		}
	}

	if res.Make != "" {
		raw["make"] = res.Make
	}
	if res.Model != "" {
		raw["model"] = res.Model
	}
	if res.DateTime != "" {
		raw["date_time"] = res.DateTime
	}
	if res.Software != "" {
		raw["software"] = res.Software
	}
	if len(raw) > 0 {
		res.Raw = raw
	}
}

func stripImageExifBytes(data []byte, mimeType, filename string) ([]byte, string, error) {
	img, format, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, "", fmt.Errorf("failed to decode image: %w", err)
	}
	ext := strings.ToLower(filepath.Ext(filename))
	var out bytes.Buffer

	switch {
	case format == "jpeg" || ext == ".jpg" || ext == ".jpeg" || strings.EqualFold(mimeType, "image/jpeg"):
		if err := jpeg.Encode(&out, img, &jpeg.Options{Quality: 92}); err != nil {
			return nil, "", err
		}
		return out.Bytes(), "image/jpeg", nil
	case format == "png" || ext == ".png" || strings.EqualFold(mimeType, "image/png"):
		if err := png.Encode(&out, img); err != nil {
			return nil, "", err
		}
		return out.Bytes(), "image/png", nil
	default:
		return nil, "", errors.New("only JPEG and PNG images are supported for EXIF stripping")
	}
}

func (h *Handler) GetNodeExif(w http.ResponseWriter, r *http.Request) {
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
	if !capab.CanRead || node.IsFolder || node.TrashedAt != nil || node.CurrentVersionID == nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Active image file not found")
		return
	}
	if !strings.HasPrefix(strings.ToLower(node.MimeType), "image/") {
		models.WriteError(w, http.StatusBadRequest, "UNSUPPORTED_MEDIA", "EXIF metadata is only available for images")
		return
	}

	var storageKey string
	if err := h.Pool.QueryRow(r.Context(), `SELECT storage_key FROM node_versions WHERE id = $1`, *node.CurrentVersionID).Scan(&storageKey); err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Version not found")
		return
	}
	diskPath, err := h.Storage.ResolveStorageKey(storageKey)
	if err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Blob missing")
		return
	}

	// Read up to 4 MiB (EXIF APP1 is always near the start of JPEG)
	f, err := os.Open(diskPath)
	if err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "File missing on disk")
		return
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, 4*1024*1024))
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "IO_ERROR", "Failed to read image header")
		return
	}

	models.WriteJSON(w, http.StatusOK, parseImageExif(data, node.ID))
}

func (h *Handler) PostStripExif(w http.ResponseWriter, r *http.Request) {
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
	if node.IsFolder || node.TrashedAt != nil || node.CurrentVersionID == nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Active image file not found")
		return
	}
	if node.ScanStatus == "infected" {
		models.WriteError(w, http.StatusLocked, "FILE_QUARANTINED", "File is quarantined due to malware detection")
		return
	}

	var storageKey string
	if err := h.Pool.QueryRow(r.Context(), `SELECT storage_key FROM node_versions WHERE id = $1`, *node.CurrentVersionID).Scan(&storageKey); err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Version not found")
		return
	}
	diskPath, err := h.Storage.ResolveStorageKey(storageKey)
	if err != nil {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Blob missing")
		return
	}
	srcBytes, err := readBoundedFile(diskPath, 50*1024*1024)
	if err != nil {
		models.WriteError(w, http.StatusBadRequest, "IMAGE_TOO_LARGE", "Failed to read image (max 50 MiB)")
		return
	}

	cleanBytes, _, err := stripImageExifBytes(srcBytes, node.MimeType, node.Name)
	if err != nil {
		models.WriteError(w, http.StatusBadRequest, "UNSUPPORTED_MEDIA", err.Error())
		return
	}

	sum := sha256.Sum256(cleanBytes)
	shaHex := hex.EncodeToString(sum[:])

	tmpFile, err := os.CreateTemp(h.Storage.UploadsDir(), "exif-strip-*.tmp")
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to create temporary file")
		return
	}
	tmpPath := tmpFile.Name()
	defer os.Remove(tmpPath)
	if _, err := tmpFile.Write(cleanBytes); err != nil {
		_ = tmpFile.Close()
		models.WriteError(w, http.StatusInternalServerError, "STORAGE_ERROR", "Failed to write cleaned image")
		return
	}
	_ = tmpFile.Close()

	updated, newVerID, _, status, code, msg := h.saveNewVersionFromTempFile(r.Context(), u.ID, node, tmpPath, int64(len(cleanBytes)), shaHex, nil)
	if code != "" {
		models.WriteError(w, status, code, msg)
		return
	}
	h.logActivity(r.Context(), h.Pool, &updated.SpaceID, &updated.ID, &u.ID, "node.exif_stripped", map[string]any{
		"version_id": newVerID.String(),
		"size_bytes": len(cleanBytes),
	})
	h.publishNodeEvent(r.Context(), "node.updated", updated.SpaceID, updated.ID, updated.ParentID, &updated.IsFolder, updated.Name, nil)
	models.WriteJSON(w, http.StatusOK, nodeRecordToModel(updated, h.isNodeStarred(r.Context(), u.ID, updated.ID), capab.EffectiveRole, nil))
}

// ---------------------------------------------------------------------------
// 11. Folder Automation Rules
// ---------------------------------------------------------------------------

func (h *Handler) ListFolderRules(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	folderID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	capab, node, err := h.Perm.CheckNode(r.Context(), u.ID, folderID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanRead || !node.IsFolder {
		models.WriteError(w, http.StatusBadRequest, "INVALID_FOLDER", "Folder rules require a readable folder")
		return
	}

	rows, err := h.Pool.Query(r.Context(), `
		SELECT id, folder_id, created_by, trigger_mime_pattern, action_type, action_config_json, enabled, created_at
		FROM folder_rules
		WHERE folder_id = $1
		ORDER BY created_at DESC
	`, folderID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to list folder rules")
		return
	}
	defer rows.Close()

	items := make([]models.FolderRule, 0)
	for rows.Next() {
		var fr models.FolderRule
		var cfgRaw []byte
		if err := rows.Scan(&fr.ID, &fr.FolderID, &fr.CreatedBy, &fr.TriggerMimePattern, &fr.ActionType, &cfgRaw, &fr.Enabled, &fr.CreatedAt); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan folder rule")
			return
		}
		fr.ActionConfigJSON = decodePayloadMap(cfgRaw)
		items = append(items, fr)
	}
	models.WriteJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (h *Handler) CreateFolderRule(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	folderID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	capab, node, err := h.Perm.CheckNode(r.Context(), u.ID, folderID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanWrite || !node.IsFolder || node.TrashedAt != nil {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission on active folder required")
		return
	}

	var req models.CreateFolderRuleRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}
	pattern := strings.TrimSpace(req.TriggerMimePattern)
	if pattern == "" || len(pattern) > 128 {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "trigger_mime_pattern is required (1..128 chars)")
		return
	}
	actionType := strings.TrimSpace(req.ActionType)
	if jobType, _ := mapRuleActionToJobType(actionType); jobType == "" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", "unsupported action_type (use compress_pdf, ocr_pdf, convert_image, compress_archive)")
		return
	}
	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}
	cfgMap := req.ActionConfigJSON
	if cfgMap == nil {
		cfgMap = map[string]any{}
	}
	cfgRaw, _ := json.Marshal(cfgMap)

	var fr models.FolderRule
	var outCfg []byte
	err = h.Pool.QueryRow(r.Context(), `
		INSERT INTO folder_rules (id, folder_id, created_by, trigger_mime_pattern, action_type, action_config_json, enabled)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
		RETURNING id, folder_id, created_by, trigger_mime_pattern, action_type, action_config_json, enabled, created_at
	`, uuid.New(), folderID, u.ID, pattern, actionType, cfgRaw, enabled).Scan(
		&fr.ID, &fr.FolderID, &fr.CreatedBy, &fr.TriggerMimePattern, &fr.ActionType, &outCfg, &fr.Enabled, &fr.CreatedAt,
	)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to create folder rule")
		return
	}
	fr.ActionConfigJSON = decodePayloadMap(outCfg)
	models.WriteJSON(w, http.StatusCreated, fr)
}

func (h *Handler) DeleteFolderRule(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	folderID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	ruleID, ok := parseUUIDParam(w, r, "rule_id")
	if !ok {
		return
	}
	capab, _, err := h.Perm.CheckNode(r.Context(), u.ID, folderID)
	if err != nil {
		writePermError(w, err)
		return
	}
	if !capab.CanWrite {
		models.WriteError(w, http.StatusForbidden, "FORBIDDEN", "Write permission required")
		return
	}
	tag, err := h.Pool.Exec(r.Context(), `DELETE FROM folder_rules WHERE id = $1 AND folder_id = $2`, ruleID, folderID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to delete folder rule")
		return
	}
	if tag.RowsAffected() == 0 {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Folder rule not found")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// ---------------------------------------------------------------------------
// 12. Notifications
// ---------------------------------------------------------------------------

func (h *Handler) ListNotifications(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	limit, offset := parsePagination(r, 30, 100)
	unreadOnly := strings.EqualFold(r.URL.Query().Get("unread_only"), "true") || r.URL.Query().Get("unread_only") == "1"

	var unreadCount int
	_ = h.Pool.QueryRow(r.Context(), `SELECT COUNT(*) FROM notifications WHERE user_id = $1 AND read_at IS NULL`, u.ID).Scan(&unreadCount)

	query := `
		SELECT id, user_id, type, title, body, resource_id, read_at, created_at
		FROM notifications
		WHERE user_id = $1
		ORDER BY created_at DESC
		LIMIT $2 OFFSET $3
	`
	if unreadOnly {
		query = `
			SELECT id, user_id, type, title, body, resource_id, read_at, created_at
			FROM notifications
			WHERE user_id = $1 AND read_at IS NULL
			ORDER BY created_at DESC
			LIMIT $2 OFFSET $3
		`
	}

	rows, err := h.Pool.Query(r.Context(), query, u.ID, limit, offset)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to list notifications")
		return
	}
	defer rows.Close()

	items := make([]models.NotificationItem, 0)
	for rows.Next() {
		var it models.NotificationItem
		if err := rows.Scan(&it.ID, &it.UserID, &it.Type, &it.Title, &it.Body, &it.ResourceID, &it.ReadAt, &it.CreatedAt); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to scan notification")
			return
		}
		items = append(items, it)
	}
	models.WriteJSON(w, http.StatusOK, map[string]any{
		"items":        items,
		"unread_count": unreadCount,
	})
}

func (h *Handler) MarkNotificationRead(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	notifID, ok := parseUUIDParam(w, r, "id")
	if !ok {
		return
	}
	tag, err := h.Pool.Exec(r.Context(), `
		UPDATE notifications SET read_at = COALESCE(read_at, NOW())
		WHERE id = $1 AND user_id = $2
	`, notifID, u.ID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to update notification")
		return
	}
	if tag.RowsAffected() == 0 {
		models.WriteError(w, http.StatusNotFound, "NOT_FOUND", "Notification not found")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) MarkAllNotificationsRead(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	if _, err := h.Pool.Exec(r.Context(), `
		UPDATE notifications SET read_at = NOW()
		WHERE user_id = $1 AND read_at IS NULL
	`, u.ID); err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to mark notifications read")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// ---------------------------------------------------------------------------
// 13. Takeout ZIP (GET /auth/takeout)
// ---------------------------------------------------------------------------

func (h *Handler) DownloadUserTakeout(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())

	var personalSpaceID uuid.UUID
	var spaceName string
	err := h.Pool.QueryRow(r.Context(), `
		SELECT id, name FROM spaces WHERE owner_id = $1 AND type = 'personal' LIMIT 1
	`, u.ID).Scan(&personalSpaceID, &spaceName)
	if err != nil {
		models.WriteError(w, http.StatusNotFound, "SPACE_NOT_FOUND", "Personal space not found")
		return
	}

	rows, err := h.Pool.Query(r.Context(), `
		WITH RECURSIVE tree AS (
			SELECT id, parent_id, name, is_folder, current_version_id, updated_at, name AS rel_path
			FROM nodes
			WHERE space_id = $1 AND parent_id IS NULL AND trashed_at IS NULL AND scan_status != 'infected'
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
	`, personalSpaceID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "Failed to collect personal files")
		return
	}
	defer rows.Close()

	entries := make([]storage.ZipEntry, 0)
	for rows.Next() {
		var isFolder bool
		var relPath string
		var modTime time.Time
		var storageKey *string
		if err := rows.Scan(&isFolder, &relPath, &modTime, &storageKey); err != nil {
			continue
		}
		if isFolder {
			entries = append(entries, storage.ZipEntry{ArchivePath: relPath + "/", ModTime: modTime})
			continue
		}
		if storageKey == nil {
			continue
		}
		diskPath, rErr := h.Storage.ResolveStorageKey(*storageKey)
		if rErr != nil {
			continue
		}
		entries = append(entries, storage.ZipEntry{
			ArchivePath: relPath,
			DiskPath:    diskPath,
			ModTime:     modTime,
		})
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].ArchivePath < entries[j].ArchivePath })

	archiveName := "nexdrive-takeout-" + time.Now().UTC().Format("20060102") + ".zip"
	_ = storage.StreamZIP(w, archiveName, entries)
}
