package storage

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func newTestStorage(t *testing.T) *LocalStorage {
	t.Helper()
	base := t.TempDir()
	st, err := NewLocalStorage(
		filepath.Join(base, "storage"),
		filepath.Join(base, "thumbnails"),
		filepath.Join(base, "uploads"),
	)
	if err != nil {
		t.Fatalf("NewLocalStorage: %v", err)
	}
	return st
}

func TestPathContainmentAndKeys(t *testing.T) {
	st := newTestStorage(t)
	sid, nid, vid := uuid.New(), uuid.New(), uuid.New()

	key := BlobStorageKey(sid, nid, vid)
	resolved, err := st.ResolveStorageKey(key)
	if err != nil {
		t.Fatalf("ResolveStorageKey failed: %v", err)
	}
	if !strings.HasPrefix(resolved, st.StorageDir()) {
		t.Fatalf("resolved path %s outside storage dir %s", resolved, st.StorageDir())
	}

	if _, err := st.ResolveStorageKey("../etc/passwd"); err == nil {
		t.Fatal("expected invalid storage key error")
	}
	if _, err := EnsureContained(st.StorageDir(), filepath.Join(st.StorageDir(), "..", "escape")); err == nil {
		t.Fatal("expected path escape error")
	}
}

func TestChunkedWriteAndFinalize(t *testing.T) {
	st := newTestStorage(t)
	uploadID := uuid.New()
	spaceID := uuid.New()
	nodeID := uuid.New()
	versionID := uuid.New()

	if err := st.CreateUploadFile(uploadID); err != nil {
		t.Fatalf("CreateUploadFile: %v", err)
	}

	chunk0 := bytes.Repeat([]byte("A"), 64)
	chunk1 := []byte("HELLO-END")
	full := append(append([]byte{}, chunk0...), chunk1...)
	wantSum := sha256.Sum256(full)
	wantHex := hex.EncodeToString(wantSum[:])

	// Write chunk 1 before chunk 0 to verify offset random-access WriteAt.
	if err := st.WriteChunk(uploadID, 64, bytes.NewReader(chunk1), int64(len(chunk1))); err != nil {
		t.Fatalf("WriteChunk 1: %v", err)
	}
	if err := st.WriteChunk(uploadID, 0, bytes.NewReader(chunk0), int64(len(chunk0))); err != nil {
		t.Fatalf("WriteChunk 0: %v", err)
	}

	// Mismatched size on another upload must fail.
	badUploadID := uuid.New()
	_ = st.CreateUploadFile(badUploadID)
	if err := st.WriteChunk(badUploadID, 0, bytes.NewReader([]byte("short")), 10); err == nil {
		t.Fatal("expected size mismatch error")
	}

	gotHex, err := st.FinalizeUpload(uploadID, spaceID, nodeID, versionID, int64(len(full)))
	if err != nil {
		t.Fatalf("FinalizeUpload: %v", err)
	}
	if gotHex != wantHex {
		t.Fatalf("sha256 mismatch: got %s want %s", gotHex, wantHex)
	}

	// Temp upload file should have been moved away.
	upPath, _ := st.UploadPath(uploadID)
	if _, err := os.Stat(upPath); !os.IsNotExist(err) {
		t.Fatalf("expected upload temp file %s to be removed", upPath)
	}

	// Destination blob should contain exact bytes.
	dstPath, _ := st.BlobPath(spaceID, nodeID, versionID)
	data, err := os.ReadFile(dstPath)
	if err != nil {
		t.Fatalf("ReadFile blob: %v", err)
	}
	if !bytes.Equal(data, full) {
		t.Fatal("finalized blob content mismatch")
	}
}

func TestServeFileContentRangeAndZip(t *testing.T) {
	st := newTestStorage(t)
	sid, nid, vid := uuid.New(), uuid.New(), uuid.New()
	payload := []byte("0123456789abcdef")

	n, shaHex, err := st.SaveStream(sid, nid, vid, bytes.NewReader(payload))
	if err != nil || n != int64(len(payload)) || shaHex == "" {
		t.Fatalf("SaveStream failed: n=%d sha=%s err=%v", n, shaHex, err)
	}
	blobPath, _ := st.BlobPath(sid, nid, vid)

	// Range request test
	req := httptest.NewRequest(http.MethodGet, "/download", nil)
	req.Header.Set("Range", "bytes=4-7")
	rec := httptest.NewRecorder()
	if err := ServeFileContent(rec, req, blobPath, "report 2026.txt", "text/plain", time.Now(), false); err != nil {
		t.Fatalf("ServeFileContent: %v", err)
	}
	if rec.Code != http.StatusPartialContent {
		t.Fatalf("expected 206 Partial Content, got %d", rec.Code)
	}
	if rec.Body.String() != "4567" {
		t.Fatalf("expected range body '4567', got %q", rec.Body.String())
	}
	disp := rec.Header().Get("Content-Disposition")
	if !strings.Contains(disp, `attachment; filename="report 2026.txt"`) || !strings.Contains(disp, "filename*=UTF-8''") {
		t.Fatalf("unexpected Content-Disposition: %s", disp)
	}

	// Streaming ZIP test with duplicate archive path deduplication
	zipRec := httptest.NewRecorder()
	err = StreamZIP(zipRec, "bundle", []ZipEntry{
		{ArchivePath: "docs/a.txt", DiskPath: blobPath, ModTime: time.Now()},
		{ArchivePath: "docs/a.txt", DiskPath: blobPath, ModTime: time.Now()},
	})
	if err != nil {
		t.Fatalf("StreamZIP: %v", err)
	}
	zr, err := zip.NewReader(bytes.NewReader(zipRec.Body.Bytes()), int64(zipRec.Body.Len()))
	if err != nil {
		t.Fatalf("zip.NewReader: %v", err)
	}
	if len(zr.File) != 2 || zr.File[0].Name != "docs/a.txt" || zr.File[1].Name != "docs/a (1).txt" {
		t.Fatalf("unexpected zip entries: %+v", zr.File)
	}
	rc, _ := zr.File[0].Open()
	gotZipBytes, _ := io.ReadAll(rc)
	_ = rc.Close()
	if !bytes.Equal(gotZipBytes, payload) {
		t.Fatal("zip entry content mismatch")
	}
}
