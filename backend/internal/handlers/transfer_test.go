package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/config"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/permissions"
	"github.com/nexdrive/backend/internal/storage"
)

// ---------------------------------------------------------------------------
// Pure unit tests (always run, no PostgreSQL required)
// ---------------------------------------------------------------------------

func TestSplitTransferFilename(t *testing.T) {
	tests := []struct {
		name     string
		input    string
		isFolder bool
		wantStem string
		wantExt  string
	}{
		{"normal file", "doc.pdf", false, "doc", ".pdf"},
		{"no extension", "README", false, "README", ""},
		{"dotfile no ext", ".env", false, ".env", ""},
		{"dotfile with ext", ".eslintrc.json", false, ".eslintrc", ".json"},
		{"folder with dot", "v1.0", true, "v1.0", ""},
		{"folder with tar.gz", "backups.tar.gz", true, "backups.tar.gz", ""},
		{"compound tar.gz", "backup.tar.gz", false, "backup", ".tar.gz"},
		{"compound tar.bz2", "archive.tar.bz2", false, "archive", ".tar.bz2"},
		{"compound tar.xz", "release.tar.xz", false, "release", ".tar.xz"},
		{"compound tar.zst", "dump.tar.zst", false, "dump", ".tar.zst"},
		{"compound d.ts", "types.d.ts", false, "types", ".d.ts"},
		{"compound nexdraw.json", "diagram.nexdraw.json", false, "diagram", ".nexdraw.json"},
		{"compound upper case preserved", "Backup.TAR.GZ", false, "Backup", ".TAR.GZ"},
		{"literal dot tar.gz stays stem", ".tar.gz", false, ".tar.gz", ""},
		{"trailing dot", "file.", false, "file.", ""},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			stem, ext := splitTransferFilename(tc.input, tc.isFolder)
			if stem != tc.wantStem || ext != tc.wantExt {
				t.Fatalf("splitTransferFilename(%q, %v) = (%q, %q), want (%q, %q)",
					tc.input, tc.isFolder, stem, ext, tc.wantStem, tc.wantExt)
			}
		})
	}
}

func TestGenerateUniqueTransferName(t *testing.T) {
	t.Run("keep_both multi-collision and reservation", func(t *testing.T) {
		used := map[string]struct{}{
			"doc.pdf": {},
		}
		got1 := generateUniqueTransferName("doc.pdf", false, used, false)
		got2 := generateUniqueTransferName("doc.pdf", false, used, false)
		if got1 != "doc (1).pdf" {
			t.Fatalf("got1 = %q, want %q", got1, "doc (1).pdf")
		}
		if got2 != "doc (2).pdf" {
			t.Fatalf("got2 = %q, want %q", got2, "doc (2).pdf")
		}
		// Free name is returned untouched and reserved
		gotFree := generateUniqueTransferName("notes.txt", false, used, false)
		if gotFree != "notes.txt" {
			t.Fatalf("gotFree = %q, want %q", gotFree, "notes.txt")
		}
		gotCollision := generateUniqueTransferName("Notes.TXT", false, used, false)
		if gotCollision != "Notes (1).TXT" {
			t.Fatalf("gotCollision = %q, want %q", gotCollision, "Notes (1).TXT")
		}
	})

	t.Run("compound extension and dotfiles and folders", func(t *testing.T) {
		used := map[string]struct{}{
			"backup.tar.gz":  {},
			".env":           {},
			".eslintrc.json": {},
			"v1.0":           {},
			"readme":         {},
		}
		if got := generateUniqueTransferName("backup.tar.gz", false, used, false); got != "backup (1).tar.gz" {
			t.Fatalf("backup.tar.gz -> %q", got)
		}
		if got := generateUniqueTransferName("backup.tar.gz", false, used, false); got != "backup (2).tar.gz" {
			t.Fatalf("backup.tar.gz 2 -> %q", got)
		}
		if got := generateUniqueTransferName(".env", false, used, false); got != ".env (1)" {
			t.Fatalf(".env -> %q", got)
		}
		if got := generateUniqueTransferName(".eslintrc.json", false, used, false); got != ".eslintrc (1).json" {
			t.Fatalf(".eslintrc.json -> %q", got)
		}
		if got := generateUniqueTransferName("v1.0", true, used, false); got != "v1.0 (1)" {
			t.Fatalf("v1.0 folder -> %q", got)
		}
		if got := generateUniqueTransferName("README", false, used, false); got != "README (1)" {
			t.Fatalf("README -> %q", got)
		}
	})

	t.Run("same-folder copy mode uses (copia) sequence", func(t *testing.T) {
		used := map[string]struct{}{
			"doc.pdf":        {},
			"backup.tar.gz":  {},
			"v1.0":           {},
		}
		if got := generateUniqueTransferName("doc.pdf", false, used, true); got != "doc (copia).pdf" {
			t.Fatalf("doc copy 1 -> %q", got)
		}
		if got := generateUniqueTransferName("doc.pdf", false, used, true); got != "doc (copia 2).pdf" {
			t.Fatalf("doc copy 2 -> %q", got)
		}
		if got := generateUniqueTransferName("backup.tar.gz", false, used, true); got != "backup (copia).tar.gz" {
			t.Fatalf("tar.gz copy 1 -> %q", got)
		}
		if got := generateUniqueTransferName("v1.0", true, used, true); got != "v1.0 (copia)" {
			t.Fatalf("folder copy 1 -> %q", got)
		}
	})
}

func TestNormalizeTransferName(t *testing.T) {
	if got := normalizeTransferName(" Foto.PNG "); got != normalizeTransferName("foto.png") {
		t.Fatalf("expected case-insensitive trimmed equality, got %q", got)
	}
	if got := normalizeTransferName("  Subcarpeta  "); got != "subcarpeta" {
		t.Fatalf("got %q, want %q", got, "subcarpeta")
	}
}

func TestDedupeUUIDsAndValidateRequestShape(t *testing.T) {
	a, b, c := uuid.New(), uuid.New(), uuid.New()
	op, deduped, errMsg := validateTransferRequestShape(" MOVE ", []uuid.UUID{a, b, a, uuid.Nil, c, b})
	if errMsg != "" {
		t.Fatalf("unexpected error: %s", errMsg)
	}
	if op != "move" {
		t.Fatalf("op = %q, want move", op)
	}
	if !reflect.DeepEqual(deduped, []uuid.UUID{a, b, c}) {
		t.Fatalf("deduped = %v, want [%v %v %v]", deduped, a, b, c)
	}
	if _, _, msg := validateTransferRequestShape("delete", []uuid.UUID{a}); msg == "" {
		t.Fatal("expected error for invalid operation")
	}
	if _, _, msg := validateTransferRequestShape("copy", nil); msg == "" {
		t.Fatal("expected error for empty node_ids")
	}
	tooMany := make([]uuid.UUID, 501)
	for i := range tooMany {
		tooMany[i] = uuid.New()
	}
	if _, _, msg := validateTransferRequestShape("copy", tooMany); msg == "" {
		t.Fatal("expected error for >500 node_ids")
	}
}

func TestConflictClassificationAndResolution(t *testing.T) {
	// file_vs_file
	ct, allowed := classifyTransferConflict(false, false)
	if ct != "file_vs_file" || !reflect.DeepEqual(allowed, []string{"replace_version", "keep_both", "skip"}) {
		t.Fatalf("file_vs_file mismatch: %s %v", ct, allowed)
	}
	// folder_vs_folder
	ct, allowed = classifyTransferConflict(true, true)
	if ct != "folder_vs_folder" || !reflect.DeepEqual(allowed, []string{"merge", "keep_both", "skip"}) {
		t.Fatalf("folder_vs_folder mismatch: %s %v", ct, allowed)
	}
	// type_mismatch
	ct, allowed = classifyTransferConflict(true, false)
	if ct != "type_mismatch" || !reflect.DeepEqual(allowed, []string{"keep_both", "skip"}) {
		t.Fatalf("type_mismatch mismatch: %s %v", ct, allowed)
	}

	// isIdenticalTransferContent
	shaA := "  AbCdEf1234 "
	shaB := "abcdef1234"
	shaEmpty := "   "
	if !isIdenticalTransferContent(false, false, &shaA, &shaB) {
		t.Fatal("expected identical SHA-256 to match case-insensitively")
	}
	if isIdenticalTransferContent(true, true, &shaA, &shaB) {
		t.Fatal("folders must never report identical content")
	}
	if isIdenticalTransferContent(false, false, &shaEmpty, &shaEmpty) {
		t.Fatal("empty hashes must never report identical content")
	}

	// Incompatible explicit resolution flagged invalid
	mismatch := models.TransferConflict{
		ConflictID:     "src::dst",
		ConflictKey:    "item",
		ConflictType:   "type_mismatch",
		AllowedActions: []string{"keep_both", "skip"},
	}
	if act, invalid := resolveTransferConflictAction(mismatch, map[string]string{"src::dst": "replace_version"}, ""); !invalid || act != "" {
		t.Fatalf("expected invalid explicit replace_version on type_mismatch, got (%q, %v)", act, invalid)
	}
	if act, invalid := resolveTransferConflictAction(mismatch, map[string]string{"item": "merge"}, ""); !invalid || act != "" {
		t.Fatalf("expected invalid explicit merge on type_mismatch, got (%q, %v)", act, invalid)
	}
	// Incompatible default_resolution must NOT apply to type_mismatch (returns empty so caller emits 409)
	if act, invalid := resolveTransferConflictAction(mismatch, nil, "replace_version"); invalid || act != "" {
		t.Fatalf("expected incompatible default_resolution ignored, got (%q, %v)", act, invalid)
	}
	// Compatible default_resolution applies cleanly
	if act, invalid := resolveTransferConflictAction(mismatch, nil, "keep_both"); invalid || act != "keep_both" {
		t.Fatalf("expected keep_both default applied, got (%q, %v)", act, invalid)
	}

	// Parent folder resolved to skip/keep_both does not require nested conflict resolutions
	pid := "f1::f2"
	conflicts := []models.TransferConflict{
		{ConflictID: pid, ConflictKey: "fotos", ConflictType: "folder_vs_folder"},
		{ConflictID: "p1::p2", ConflictKey: "fotos/a.png", ParentConflictID: &pid, ConflictType: "file_vs_file"},
	}
	if inv, unres := checkReachableConflictResolutions(conflicts, map[string]string{"fotos": "skip"}, ""); inv || unres {
		t.Fatalf("skip parent should ignore nested conflict, got inv=%v unres=%v", inv, unres)
	}
	if inv, unres := checkReachableConflictResolutions(conflicts, map[string]string{"fotos": "merge"}, ""); inv || !unres {
		t.Fatalf("merge parent should require nested conflict resolution, got inv=%v unres=%v", inv, unres)
	}
	if inv, unres := checkReachableConflictResolutions(conflicts, map[string]string{"fotos": "merge", "fotos/a.png": "replace_version"}, ""); inv || unres {
		t.Fatalf("merge parent with nested resolution should pass, got inv=%v unres=%v", inv, unres)
	}
}

func TestComputeAvailableQuotaBytesAndVaultGuard(t *testing.T) {
	q1000 := int64(1000)
	q500 := int64(500)
	if got := computeAvailableQuotaBytes(nil, 200, nil, 300); got != nil {
		t.Fatalf("expected nil for unlimited quota, got %v", *got)
	}
	if got := computeAvailableQuotaBytes(&q1000, 200, &q500, 100); got == nil || *got != 400 {
		t.Fatalf("expected min(800, 400)=400, got %v", got)
	}
	if got := computeAvailableQuotaBytes(&q500, 900, nil, 0); got == nil || *got != 0 {
		t.Fatalf("expected clamped 0, got %v", got)
	}

	// Vault guard matrix
	if c, _ := evaluateVaultGuard(false, false, false); c != "" {
		t.Fatalf("non-vault should pass, got %q", c)
	}
	if c, _ := evaluateVaultGuard(true, false, false); c != "VAULT_NOT_CONFIGURED" {
		t.Fatalf("missing config should return VAULT_NOT_CONFIGURED, got %q", c)
	}
	if c, _ := evaluateVaultGuard(true, true, false); c != "VAULT_LOCKED" {
		t.Fatalf("locked vault should return VAULT_LOCKED, got %q", c)
	}
	if c, _ := evaluateVaultGuard(true, true, true); c != "" {
		t.Fatalf("unlocked vault should pass, got %q", c)
	}
}

func TestTransferRoutesRegistered(t *testing.T) {
	cfg := &config.Config{
		PublicURL:        "http://localhost:8080",
		JWTSecret:        "0123456789abcdef0123456789abcdef",
		EnableMobileAPI:  true,
	}
	h := &Handler{
		Cfg: cfg,
		JWT: auth.NewJWTManager(cfg.JWTSecret),
	}
	router := h.Router()

	for _, path := range []string{"/api/v1/nodes/transfer/preflight", "/api/v1/nodes/transfer/execute"} {
		req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader([]byte(`{}`)))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer invalid-token")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		// Without auth token, routes must return 401 (NOT 404 or 405).
		if rec.Code == http.StatusNotFound || rec.Code == http.StatusMethodNotAllowed {
			t.Fatalf("route %s not properly registered: status=%d body=%s", path, rec.Code, rec.Body.String())
		}
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("route %s expected 401 without auth, got %d (%s)", path, rec.Code, rec.Body.String())
		}
	}
}

// ---------------------------------------------------------------------------
// DB-backed integration tests (skipped cleanly when NEXDRIVE_TEST_DATABASE_URL is unset)
// ---------------------------------------------------------------------------

func openTransferTestEnv(t *testing.T) (*Handler, *pgxpool.Pool, uuid.UUID, uuid.UUID, func()) {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("NEXDRIVE_TEST_DATABASE_URL"))
	if dsn == "" {
		t.Skip("NEXDRIVE_TEST_DATABASE_URL not set; skipping DB-backed transfer integration tests")
	}

	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}

	tmpDir := t.TempDir()
	store, err := storage.NewLocalStorage(tmpDir+"/storage", tmpDir+"/thumbs", tmpDir+"/uploads")
	if err != nil {
		pool.Close()
		t.Fatalf("create temp storage: %v", err)
	}

	userID := uuid.New()
	spaceID := uuid.New()
	email := "transfer-" + userID.String()[:8] + "@test.local"

	if _, err := pool.Exec(ctx, `
		INSERT INTO users (id, email, name, password_hash, role, is_active, storage_quota_bytes, storage_used_bytes)
		VALUES ($1, $2, 'Transfer Test', 'hash', 'user', TRUE, 104857600, 0)
	`, userID, email); err != nil {
		pool.Close()
		t.Fatalf("insert test user: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO spaces (id, name, slug, type, owner_id, storage_quota_bytes, storage_used_bytes)
		VALUES ($1, 'My Drive', $2, 'personal', $3, 104857600, 0)
	`, spaceID, "personal-"+userID.String()[:8], userID); err != nil {
		_, _ = pool.Exec(ctx, `DELETE FROM users WHERE id = $1`, userID)
		pool.Close()
		t.Fatalf("insert test space: %v", err)
	}

	h := &Handler{
		Cfg: &config.Config{
			JWTSecret: "0123456789abcdef0123456789abcdef",
			PublicURL: "http://localhost:8080",
		},
		Pool:    pool,
		Storage: store,
		Perm:    permissions.NewEvaluator(pool),
	}
	cleanup := func() {
		_, _ = pool.Exec(ctx, `DELETE FROM spaces WHERE id = $1`, spaceID)
		_, _ = pool.Exec(ctx, `DELETE FROM users WHERE id = $1`, userID)
		pool.Close()
	}
	return h, pool, userID, spaceID, cleanup
}

func doAuthedTransferJSON(t *testing.T, fn http.HandlerFunc, userID uuid.UUID, body any) *httptest.ResponseRecorder {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal body: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/", bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	ctx := auth.WithUser(req.Context(), auth.AuthUser{ID: userID, Role: "user"})
	req = req.WithContext(ctx)
	rec := httptest.NewRecorder()
	fn(rec, req)
	return rec
}

func seedTestFolder(t *testing.T, pool *pgxpool.Pool, store *storage.LocalStorage, spaceID, userID uuid.UUID, parentID *uuid.UUID, name string) uuid.UUID {
	t.Helper()
	ctx := context.Background()
	id := uuid.New()
	if _, err := pool.Exec(ctx, `
		INSERT INTO nodes (id, space_id, parent_id, name, is_folder, mime_type, size_bytes, thumbnail_status, created_by)
		VALUES ($1, $2, $3, $4, TRUE, 'inode/directory', 0, 'none', $5)
	`, id, spaceID, parentID, name, userID); err != nil {
		t.Fatalf("seed folder %q: %v", name, err)
	}
	if key, err := storage.ResolveNodeActiveKey(ctx, pool, spaceID, parentID, name); err == nil {
		_ = store.EnsureDir(key)
	}
	return id
}

func seedTestFile(t *testing.T, pool *pgxpool.Pool, store *storage.LocalStorage, spaceID, userID uuid.UUID, parentID *uuid.UUID, name, content string) (uuid.UUID, uuid.UUID) {
	t.Helper()
	ctx := context.Background()
	nodeID := uuid.New()
	verID := uuid.New()
	key, err := storage.ResolveNodeActiveKey(ctx, pool, spaceID, parentID, name)
	if err != nil {
		t.Fatalf("resolve key %q: %v", name, err)
	}
	size, sha, err := store.SaveStreamToKey(key, strings.NewReader(content))
	if err != nil {
		t.Fatalf("save blob %q: %v", name, err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO nodes (id, space_id, parent_id, name, is_folder, mime_type, size_bytes, sha256, thumbnail_status, created_by)
		VALUES ($1, $2, $3, $4, FALSE, 'text/plain', $5, $6, 'none', $7)
	`, nodeID, spaceID, parentID, name, size, sha, userID); err != nil {
		t.Fatalf("insert file %q: %v", name, err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO node_versions (id, node_id, version_number, size_bytes, sha256, storage_key, created_by)
		VALUES ($1, $2, 1, $3, $4, $5, $6)
	`, verID, nodeID, size, sha, key, userID); err != nil {
		t.Fatalf("insert version %q: %v", name, err)
	}
	_, _ = pool.Exec(ctx, `UPDATE nodes SET current_version_id = $2 WHERE id = $1`, nodeID, verID)
	_, _ = pool.Exec(ctx, `UPDATE spaces SET storage_used_bytes = storage_used_bytes + $2 WHERE id = $1`, spaceID, size)
	_, _ = pool.Exec(ctx, `UPDATE users SET storage_used_bytes = storage_used_bytes + $2 WHERE id = $1`, userID, size)
	return nodeID, verID
}

func assertStorageReconciled(t *testing.T, pool *pgxpool.Pool, userID, spaceID uuid.UUID) {
	t.Helper()
	ctx := context.Background()
	var spaceUsed, spaceSum int64
	_ = pool.QueryRow(ctx, `SELECT storage_used_bytes FROM spaces WHERE id = $1`, spaceID).Scan(&spaceUsed)
	_ = pool.QueryRow(ctx, `
		SELECT COALESCE(SUM(nv.size_bytes), 0)
		FROM node_versions nv JOIN nodes n ON n.id = nv.node_id WHERE n.space_id = $1
	`, spaceID).Scan(&spaceSum)
	if spaceUsed != spaceSum {
		t.Fatalf("space storage mismatch: column=%d actual_versions_sum=%d", spaceUsed, spaceSum)
	}
	var userUsed, userSum int64
	_ = pool.QueryRow(ctx, `SELECT storage_used_bytes FROM users WHERE id = $1`, userID).Scan(&userUsed)
	_ = pool.QueryRow(ctx, `
		SELECT COALESCE(SUM(nv.size_bytes), 0)
		FROM node_versions nv JOIN nodes n ON n.id = nv.node_id JOIN spaces s ON s.id = n.space_id
		WHERE COALESCE(nv.created_by, s.owner_id) = $1
	`, userID).Scan(&userSum)
	if userUsed != userSum {
		t.Fatalf("user storage mismatch: column=%d actual_versions_sum=%d", userUsed, userSum)
	}
}

func TestTransferIntegrationMoveAndCopyReplaceVersion(t *testing.T) {
	h, pool, userID, spaceID, cleanup := openTransferTestEnv(t)
	defer cleanup()
	ctx := context.Background()

	srcDir := seedTestFolder(t, pool, h.Storage, spaceID, userID, nil, "Inbox")
	dstDir := seedTestFolder(t, pool, h.Storage, spaceID, userID, nil, "Docs")

	srcFile, _ := seedTestFile(t, pool, h.Storage, spaceID, userID, &srcDir, "Report.TXT", "new-version-payload")
	dstFile, dstVer1 := seedTestFile(t, pool, h.Storage, spaceID, userID, &dstDir, "report.txt", "old-v1")

	// Attach public link, tag, and comment to target node
	var tagID uuid.UUID
	_ = pool.QueryRow(ctx, `INSERT INTO tags (user_id, name, color) VALUES ($1, 'Importante', '#ef4444') RETURNING id`, userID).Scan(&tagID)
	_, _ = pool.Exec(ctx, `INSERT INTO node_tags (node_id, tag_id) VALUES ($1, $2)`, dstFile, tagID)
	_, _ = pool.Exec(ctx, `INSERT INTO node_comments (node_id, user_id, body) VALUES ($1, $2, 'Keep me')`, dstFile, userID)
	_, _ = pool.Exec(ctx, `INSERT INTO public_links (node_id, token, created_by, permission) VALUES ($1, $2, $3, 'viewer')`, dstFile, "tok-"+uuid.NewString()[:8], userID)

	// Case-insensitive conflict preflight
	preRec := doAuthedTransferJSON(t, h.TransferPreflight, userID, map[string]any{
		"operation":        "copy",
		"node_ids":         []uuid.UUID{srcFile},
		"target_space_id":  spaceID,
		"target_parent_id": dstDir,
	})
	if preRec.Code != http.StatusOK {
		t.Fatalf("preflight copy status=%d body=%s", preRec.Code, preRec.Body.String())
	}
	var pre models.TransferPreflightResponse
	_ = json.Unmarshal(preRec.Body.Bytes(), &pre)
	if len(pre.Conflicts) != 1 || pre.Conflicts[0].ConflictType != "file_vs_file" {
		t.Fatalf("expected 1 file_vs_file conflict, got %+v", pre.Conflicts)
	}

	// Copy with replace_version -> independent blob, source preserved
	cid := pre.Conflicts[0].ConflictID
	execRec := doAuthedTransferJSON(t, h.TransferExecute, userID, map[string]any{
		"operation":        "copy",
		"node_ids":         []uuid.UUID{srcFile},
		"target_space_id":  spaceID,
		"target_parent_id": dstDir,
		"resolutions":      map[string]string{cid: "replace_version"},
	})
	if execRec.Code != http.StatusOK {
		t.Fatalf("copy replace_version status=%d body=%s", execRec.Code, execRec.Body.String())
	}
	assertStorageReconciled(t, pool, userID, spaceID)

	// Move with replace_version -> target keeps ID, link, tag, comment; old versions archived; source removed
	srcFile2, _ := seedTestFile(t, pool, h.Storage, spaceID, userID, &srcDir, "REPORT.txt", "move-v3-content")
	execRec2 := doAuthedTransferJSON(t, h.TransferExecute, userID, map[string]any{
		"operation":        "move",
		"node_ids":         []uuid.UUID{srcFile2},
		"target_space_id":  spaceID,
		"target_parent_id": dstDir,
		"resolutions":      map[string]string{srcFile2.String() + "::" + dstFile.String(): "replace_version"},
	})
	if execRec2.Code != http.StatusOK {
		t.Fatalf("move replace_version status=%d body=%s", execRec2.Code, execRec2.Body.String())
	}
	var srcExists bool
	_ = pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM nodes WHERE id = $1)`, srcFile2).Scan(&srcExists)
	if srcExists {
		t.Fatal("moved source node should be removed after replace_version")
	}
	var verCount, tagCount, commentCount, linkCount int
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM node_versions WHERE node_id = $1`, dstFile).Scan(&verCount)
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM node_tags WHERE node_id = $1`, dstFile).Scan(&tagCount)
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM node_comments WHERE node_id = $1`, dstFile).Scan(&commentCount)
	_ = pool.QueryRow(ctx, `SELECT COUNT(*) FROM public_links WHERE node_id = $1`, dstFile).Scan(&linkCount)
	if verCount != 3 || tagCount != 1 || commentCount != 1 || linkCount != 1 {
		t.Fatalf("target invariants broken: ver=%d tag=%d comment=%d link=%d", verCount, tagCount, commentCount, linkCount)
	}
	var oldKey string
	_ = pool.QueryRow(ctx, `SELECT storage_key FROM node_versions WHERE id = $1`, dstVer1).Scan(&oldKey)
	if !strings.HasPrefix(oldKey, ".versions/") {
		t.Fatalf("expected archived v1 key in .versions/, got %q", oldKey)
	}
	assertStorageReconciled(t, pool, userID, spaceID)
}

func TestTransferIntegrationMergeSkipCycleAndTOCTOU(t *testing.T) {
	h, pool, userID, spaceID, cleanup := openTransferTestEnv(t)
	defer cleanup()
	ctx := context.Background()

	srcRoot := seedTestFolder(t, pool, h.Storage, spaceID, userID, nil, "From")
	dstRoot := seedTestFolder(t, pool, h.Storage, spaceID, userID, nil, "To")
	srcSub := seedTestFolder(t, pool, h.Storage, spaceID, userID, &srcRoot, "Fotos")
	dstSub := seedTestFolder(t, pool, h.Storage, spaceID, userID, &dstRoot, "fotos")

	seedTestFile(t, pool, h.Storage, spaceID, userID, &srcSub, "keep.txt", "keep-data")
	seedTestFile(t, pool, h.Storage, spaceID, userID, &srcSub, "move.txt", "move-data")
	seedTestFile(t, pool, h.Storage, spaceID, userID, &dstSub, "keep.txt", "dst-keep")

	// Cycle check: moving srcRoot into srcSub must be blocked
	cycRec := doAuthedTransferJSON(t, h.TransferPreflight, userID, map[string]any{
		"operation":        "move",
		"node_ids":         []uuid.UUID{srcRoot},
		"target_space_id":  spaceID,
		"target_parent_id": srcSub,
	})
	var cyc models.TransferPreflightResponse
	_ = json.Unmarshal(cycRec.Body.Bytes(), &cyc)
	if cyc.CanProceed || len(cyc.BlockedErrors) == 0 || cyc.BlockedErrors[0].Code != "CYCLE_DETECTED" {
		t.Fatalf("expected CYCLE_DETECTED, got %+v", cyc)
	}

	// Simulated TOCTOU: execute without resolution returns 409 with fresh preflight
	toctouRec := doAuthedTransferJSON(t, h.TransferExecute, userID, map[string]any{
		"operation":        "move",
		"node_ids":         []uuid.UUID{srcSub},
		"target_space_id":  spaceID,
		"target_parent_id": dstRoot,
	})
	if toctouRec.Code != http.StatusConflict {
		t.Fatalf("expected 409 TOCTOU conflict, got %d (%s)", toctouRec.Code, toctouRec.Body.String())
	}

	// Merge with nested skip -> source folder retained because keep.txt stays inside
	mergeRec := doAuthedTransferJSON(t, h.TransferExecute, userID, map[string]any{
		"operation":        "move",
		"node_ids":         []uuid.UUID{srcSub},
		"target_space_id":  spaceID,
		"target_parent_id": dstRoot,
		"resolutions": map[string]string{
			"fotos":          "merge",
			"fotos/keep.txt": "skip",
		},
	})
	if mergeRec.Code != http.StatusOK {
		t.Fatalf("merge failed status=%d body=%s", mergeRec.Code, mergeRec.Body.String())
	}
	var srcSubExists bool
	_ = pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM nodes WHERE id = $1)`, srcSub).Scan(&srcSubExists)
	if !srcSubExists {
		t.Fatal("source folder must be retained when nested child is skipped")
	}
	assertStorageReconciled(t, pool, userID, spaceID)

	// Same-folder move no-op & copy auto-duplicate
	sameMoveRec := doAuthedTransferJSON(t, h.TransferPreflight, userID, map[string]any{
		"operation":        "move",
		"node_ids":         []uuid.UUID{dstSub},
		"target_space_id":  spaceID,
		"target_parent_id": dstRoot,
	})
	var sm models.TransferPreflightResponse
	_ = json.Unmarshal(sameMoveRec.Body.Bytes(), &sm)
	if len(sm.SameFolderNoOps) != 1 || len(sm.Conflicts) != 0 {
		t.Fatalf("expected 1 no-op and 0 conflicts, got %+v", sm)
	}
	sameCopyRec := doAuthedTransferJSON(t, h.TransferPreflight, userID, map[string]any{
		"operation":        "copy",
		"node_ids":         []uuid.UUID{dstSub},
		"target_space_id":  spaceID,
		"target_parent_id": dstRoot,
	})
	var sc models.TransferPreflightResponse
	_ = json.Unmarshal(sameCopyRec.Body.Bytes(), &sc)
	if len(sc.SameFolderAutoDuplicates) != 1 || sc.SameFolderAutoDuplicates[0].PlannedName != "fotos (copia)" {
		t.Fatalf("expected auto duplicate 'fotos (copia)', got %+v", sc)
	}
}
