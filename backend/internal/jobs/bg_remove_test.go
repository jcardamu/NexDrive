package jobs

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/nexdrive/backend/internal/bgremover"
	"github.com/nexdrive/backend/internal/permissions"
	"github.com/nexdrive/backend/internal/security"
	"github.com/nexdrive/backend/internal/storage"
)

func makeTestPNG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetNRGBA(x, y, color.NRGBA{R: 10, G: 200, B: 100, A: 180})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestBuildBgCopyFilename(t *testing.T) {
	if got := buildBgCopyFilename("foto.jpg", "png"); got != "foto_sin_fondo.png" {
		t.Fatalf("got %q, want foto_sin_fondo.png", got)
	}
	if got := buildBgCopyFilename("producto.png", "webp"); got != "producto_sin_fondo.webp" {
		t.Fatalf("got %q, want producto_sin_fondo.webp", got)
	}
	if got := buildBgCopyFilename("archivo", "png"); got != "archivo_sin_fondo.png" {
		t.Fatalf("got %q, want archivo_sin_fondo.png", got)
	}
}

func TestImageRemoveBgBatchIntegration(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("NEXDRIVE_TEST_DATABASE_URL"))
	if dsn == "" {
		t.Skip("NEXDRIVE_TEST_DATABASE_URL not set; skipping DB-backed bg batch test")
	}

	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("connect db: %v", err)
	}
	defer pool.Close()

	baseDir := t.TempDir()
	store, err := storage.NewLocalStorage(
		filepath.Join(baseDir, "storage"),
		filepath.Join(baseDir, "thumbs"),
		filepath.Join(baseDir, "uploads"),
	)
	if err != nil {
		t.Fatal(err)
	}

	userID := uuid.New()
	spaceID := uuid.New()
	node1ID := uuid.New()
	ver1ID := uuid.New()
	missingID := uuid.New()

	email := "bgjob-" + userID.String() + "@example.test"
	if _, err := pool.Exec(ctx, `INSERT INTO users (id, email, name, password_hash, role, is_active) VALUES ($1, $2, 'BG Job', 'hash', 'user', TRUE)`, userID, email); err != nil {
		t.Fatal(err)
	}
	defer pool.Exec(ctx, `DELETE FROM users WHERE id = $1`, userID)

	if _, err := pool.Exec(ctx, `INSERT INTO spaces (id, name, slug, type, owner_id) VALUES ($1, 'Personal', $2, 'personal', $3)`, spaceID, "p-"+spaceID.String(), userID); err != nil {
		t.Fatal(err)
	}

	inputBytes := makeTestPNG(t, 12, 12)
	key1, err := storage.ActiveNodeStorageKey("p-"+spaceID.String(), []string{"retrato.jpg"})
	if err != nil {
		t.Fatal(err)
	}
	_, sha1, err := store.SaveStreamToKey(key1, bytes.NewReader(inputBytes))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO nodes (id, space_id, name, is_folder, mime_type, size_bytes, sha256, created_by) VALUES ($1, $2, 'retrato.jpg', FALSE, 'image/jpeg', $3, $4, $5)`, node1ID, spaceID, len(inputBytes), sha1, userID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO node_versions (id, node_id, version_number, size_bytes, sha256, storage_key, created_by) VALUES ($1, $2, 1, $3, $4, $5, $6)`, ver1ID, node1ID, len(inputBytes), sha1, key1, userID); err != nil {
		t.Fatal(err)
	}
	_, _ = pool.Exec(ctx, `UPDATE nodes SET current_version_id = $2 WHERE id = $1`, node1ID, ver1ID)
	_, _ = pool.Exec(ctx, `UPDATE users SET storage_used_bytes = $2 WHERE id = $1`, userID, len(inputBytes))
	_, _ = pool.Exec(ctx, `UPDATE spaces SET storage_used_bytes = $2 WHERE id = $1`, spaceID, len(inputBytes))

	cutoutBytes := makeTestPNG(t, 12, 12)
	aiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		w.Header().Set("X-Model-Used", "u2netp")
		w.Header().Set("X-Inference-Ms", "33")
		_, _ = w.Write(cutoutBytes)
	}))
	defer aiSrv.Close()

	deps := ProcessorDeps{
		Pool:        pool,
		Storage:     store,
		Perm:        permissions.NewEvaluator(pool),
		TempJobsDir: filepath.Join(baseDir, "tmp"),
	}
	proc := &ImageRemoveBgBatchProcessor{
		Deps:      deps,
		BGRemover: bgremover.NewClientWithURL(aiSrv.URL, true),
		Audit:     security.NewAuditLogger(pool, nil),
	}

	// 1. Copy mode with partial success (node1ID succeeds, missingID fails).
	copyPayload, _ := json.Marshal(RemoveBgBatchPayload{
		NodeIDs:      []uuid.UUID{node1ID, missingID},
		Profile:      "balanced",
		BgMode:       "transparent",
		OutputFormat: "png",
		Quality:      90,
		SaveMode:     "copy",
	})
	copyRes, err := proc.Process(ctx, ProcessRequest{
		JobID:       uuid.New(),
		UserID:      userID,
		InputNodeID: &node1ID,
		Payload:     copyPayload,
	})
	if err != nil {
		t.Fatalf("copy batch expected partial success, got error: %v", err)
	}
	if copyRes.OutputNodeID == nil {
		t.Fatal("expected OutputNodeID for copy batch")
	}
	if copyRes.ResultJSON["succeeded_count"] != 1 || copyRes.ResultJSON["failed_count"] != 1 {
		t.Fatalf("expected 1 ok / 1 fail, got %+v", copyRes.ResultJSON)
	}
	var copyName string
	if err := pool.QueryRow(ctx, `SELECT name FROM nodes WHERE id = $1`, *copyRes.OutputNodeID).Scan(&copyName); err != nil {
		t.Fatal(err)
	}
	if copyName != "retrato_sin_fondo.png" {
		t.Fatalf("expected retrato_sin_fondo.png, got %q", copyName)
	}

	// 2. new_version mode updates mime_type (image/jpeg -> image/png) and archives v1.
	verPayload, _ := json.Marshal(RemoveBgBatchPayload{
		NodeIDs:      []uuid.UUID{node1ID},
		Profile:      "portrait",
		BgMode:       "transparent",
		OutputFormat: "png",
		Quality:      90,
		SaveMode:     "new_version",
	})
	if _, err := proc.Process(ctx, ProcessRequest{
		JobID:       uuid.New(),
		UserID:      userID,
		InputNodeID: &node1ID,
		Payload:     verPayload,
	}); err != nil {
		t.Fatalf("new_version batch failed: %v", err)
	}

	var updatedMime string
	var verCount int
	if err := pool.QueryRow(ctx, `SELECT mime_type FROM nodes WHERE id = $1`, node1ID).Scan(&updatedMime); err != nil {
		t.Fatal(err)
	}
	if updatedMime != "image/png" {
		t.Fatalf("expected mime_type updated to image/png, got %q", updatedMime)
	}
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM node_versions WHERE node_id = $1`, node1ID).Scan(&verCount); err != nil {
		t.Fatal(err)
	}
	if verCount != 2 {
		t.Fatalf("expected 2 versions after new_version, got %d", verCount)
	}
	var archivedKey string
	if err := pool.QueryRow(ctx, `SELECT storage_key FROM node_versions WHERE id = $1`, ver1ID).Scan(&archivedKey); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(archivedKey, ".versions") {
		t.Fatalf("expected v1 archived under .versions/, got %q", archivedKey)
	}
}
