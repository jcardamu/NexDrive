package handlers

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/nexdrive/backend/internal/config"
	"github.com/nexdrive/backend/internal/office"
	"github.com/nexdrive/backend/internal/permissions"
)

type fakeWOPIBackend struct {
	node          permissions.NodeRecord
	versionNumber int
	content       []byte
	canWrite      bool
	quotaBytes    int64
	stageDir      string
	savedCount    int
	lastSavedSha  string
	afterSaved    bool
}

func (f *fakeWOPIBackend) ValidatePublicLink(_ context.Context, _ uuid.UUID) (int, string, string) {
	return 0, "", ""
}

func (f *fakeWOPIBackend) LoadFile(_ context.Context, nodeID uuid.UUID) (wopiFileMetadata, int, string, string) {
	if nodeID != f.node.ID {
		return wopiFileMetadata{}, http.StatusNotFound, "NOT_FOUND", "File not found"
	}
	return wopiFileMetadata{
		Node:          f.node,
		VersionNumber: f.versionNumber,
		StorageKey:    "space/doc.docx",
	}, 0, "", ""
}

func (f *fakeWOPIBackend) CanWrite(_ context.Context, _, nodeID uuid.UUID) (bool, error) {
	return f.canWrite && nodeID == f.node.ID, nil
}

func (f *fakeWOPIBackend) ServeFile(w http.ResponseWriter, _ *http.Request, meta wopiFileMetadata, versionStr string) error {
	w.Header().Set("Content-Type", meta.Node.MimeType)
	w.Header().Set("X-WOPI-ItemVersion", versionStr)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(f.content)
	return nil
}

func (f *fakeWOPIBackend) StageDir() string {
	return f.stageDir
}

func (f *fakeWOPIBackend) SaveNewVersion(_ context.Context, _ uuid.UUID, _ permissions.NodeRecord, tmpPath string, size int64, shaHex string) wopiSaveResult {
	if f.quotaBytes > 0 && size > f.quotaBytes {
		return wopiSaveResult{
			HTTPStatus: http.StatusRequestEntityTooLarge,
			ErrorCode:  "QUOTA_EXCEEDED",
			ErrorMsg:   "User storage quota exceeded",
		}
	}
	b, err := os.ReadFile(tmpPath)
	if err != nil {
		return wopiSaveResult{
			HTTPStatus: http.StatusInternalServerError,
			ErrorCode:  "STORAGE_ERROR",
			ErrorMsg:   err.Error(),
		}
	}
	f.content = b
	f.versionNumber++
	f.savedCount++
	f.lastSavedSha = shaHex
	f.node.SizeBytes = int64(len(b))
	f.node.Sha256 = &shaHex
	f.node.UpdatedAt = time.Now().UTC()
	return wopiSaveResult{
		Updated:       f.node,
		VersionID:     uuid.New(),
		VersionNumber: f.versionNumber,
	}
}

func (f *fakeWOPIBackend) AfterSave(_ context.Context, _ *http.Request, _ uuid.UUID, _ wopiSaveResult, _ int64) {
	f.afterSaved = true
}

func TestWOPIHandlersEndToEnd(t *testing.T) {
	secret := "wopi-handler-test-secret-at-least-32-bytes-long!"
	nodeID := uuid.New()
	otherNodeID := uuid.New()
	userID := uuid.New()
	verID := uuid.New()
	initial := []byte("hello-docx-v1")
	sumInit := sha256.Sum256(initial)
	shaInit := hex.EncodeToString(sumInit[:])

	fake := &fakeWOPIBackend{
		node: permissions.NodeRecord{
			ID:               nodeID,
			SpaceID:          uuid.New(),
			Name:             "reporte.docx",
			MimeType:         "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
			SizeBytes:        int64(len(initial)),
			Sha256:           &shaInit,
			CurrentVersionID: &verID,
			ScanStatus:       "clean",
			CreatedBy:        &userID,
			UpdatedAt:        time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC),
		},
		versionNumber: 1,
		content:       append([]byte(nil), initial...),
		canWrite:      true,
		quotaBytes:    100,
		stageDir:      t.TempDir(),
	}

	cfg := &config.Config{
		PublicURL:            "https://drive.example.com",
		EnableOfficeSuite:    true,
		OfficeJWTSecret:      secret,
		CollaboraInternalURL: "http://collabora:9980",
	}
	h := &Handler{
		Cfg:    cfg,
		Office: office.NewService(cfg, nil, nil, nil, nil, nil, nil),
		WOPI:   fake,
	}
	router := h.Router()

	editTok, _, err := office.SignWOPIToken(secret, office.WOPIClaims{
		NodeID:        nodeID.String(),
		UserID:        userID.String(),
		UserName:      "Tester",
		CanEdit:       true,
		VersionNumber: 1,
		PublicOrigin:  "https://drive.example.com",
	}, time.Hour)
	if err != nil {
		t.Fatalf("SignWOPIToken edit: %v", err)
	}

	viewTok, _, err := office.SignWOPIToken(secret, office.WOPIClaims{
		NodeID:       nodeID.String(),
		UserID:       userID.String(),
		UserName:     "Viewer",
		CanEdit:      false,
		PublicOrigin: "https://drive.example.com",
	}, time.Hour)
	if err != nil {
		t.Fatalf("SignWOPIToken view: %v", err)
	}

	// 1. Missing token -> 401
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/wopi/files/"+nodeID.String(), nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("missing token expected 401, got %d: %s", rec.Code, rec.Body.String())
	}

	// 2. Mismatched node_id -> 401
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/wopi/files/"+otherNodeID.String()+"?access_token="+editTok, nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("mismatched node expected 401, got %d: %s", rec.Code, rec.Body.String())
	}

	// 3. CheckFileInfo (Bearer token) -> 200
	reqInfo := httptest.NewRequest(http.MethodGet, "/api/v1/wopi/files/"+nodeID.String(), nil)
	reqInfo.Header.Set("Authorization", "Bearer "+editTok)
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, reqInfo)
	if rec.Code != http.StatusOK {
		t.Fatalf("CheckFileInfo expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var info WOPICheckFileInfoResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &info); err != nil {
		t.Fatalf("decode CheckFileInfo: %v", err)
	}
	if info.BaseFileName != "reporte.docx" || !info.UserCanWrite || info.ReadOnly || !info.UserCanNotWriteRelative || !info.SupportsUpdate || info.SupportsRename || info.Version != "1" || info.PostMessageOrigin != "https://drive.example.com" {
		t.Fatalf("unexpected CheckFileInfo: %+v", info)
	}

	// 4. GetFile -> 200 with exact bytes & X-WOPI-ItemVersion
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/wopi/files/"+nodeID.String()+"/contents?access_token="+editTok, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GetFile expected 200, got %d", rec.Code)
	}
	if !bytes.Equal(rec.Body.Bytes(), initial) || rec.Header().Get("X-WOPI-ItemVersion") != "1" {
		t.Fatalf("unexpected GetFile response: body=%q ver=%q", rec.Body.String(), rec.Header().Get("X-WOPI-ItemVersion"))
	}

	// 5. Read-only token PutFile -> 403 (and CSRF exempt!)
	reqRO := httptest.NewRequest(http.MethodPost, "/api/v1/wopi/files/"+nodeID.String()+"/contents?access_token="+viewTok, bytes.NewReader([]byte("nope")))
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, reqRO)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("readonly PutFile expected 403, got %d: %s", rec.Code, rec.Body.String())
	}

	// 6. Edit token PutFile WITHOUT CSRF header/cookie -> 200, version 2, SHA-256 updated
	v2 := []byte("updated-docx-v2")
	sumV2 := sha256.Sum256(v2)
	wantShaV2 := hex.EncodeToString(sumV2[:])
	reqPut := httptest.NewRequest(http.MethodPost, "/api/v1/wopi/files/"+nodeID.String()+"/contents?access_token="+editTok, bytes.NewReader(v2))
	// Attach auth cookie to prove CSRF middleware strictly exempts /api/v1/wopi/
	reqPut.AddCookie(&http.Cookie{Name: "nexdrive_access", Value: "dummy"})
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, reqPut)
	if rec.Code != http.StatusOK {
		t.Fatalf("PutFile expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var putResp WOPIPutFileResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &putResp); err != nil {
		t.Fatalf("decode PutFile: %v", err)
	}
	if putResp.ItemVersion != "2" || rec.Header().Get("X-WOPI-ItemVersion") != "2" || putResp.LastModifiedTime == "" {
		t.Fatalf("unexpected PutFile response: %+v hdr=%q", putResp, rec.Header().Get("X-WOPI-ItemVersion"))
	}
	if !bytes.Equal(fake.content, v2) || fake.lastSavedSha != wantShaV2 || !fake.afterSaved || fake.savedCount != 1 {
		t.Fatalf("unexpected backend state after PutFile: savedCount=%d sha=%q afterSaved=%v", fake.savedCount, fake.lastSavedSha, fake.afterSaved)
	}

	// 7. Sequential versioning -> 3
	reqPut3 := httptest.NewRequest(http.MethodPost, "/api/v1/wopi/files/"+nodeID.String()+"/contents?access_token="+editTok, bytes.NewReader([]byte("v3")))
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, reqPut3)
	if rec.Code != http.StatusOK || rec.Header().Get("X-WOPI-ItemVersion") != strconv.Itoa(3) {
		t.Fatalf("expected version 3 on second save, got status=%d ver=%q", rec.Code, rec.Header().Get("X-WOPI-ItemVersion"))
	}

	// 8. Quota exceeded -> 413, existing file bytes untouched
	tooBig := bytes.Repeat([]byte("X"), 150)
	reqBig := httptest.NewRequest(http.MethodPost, "/api/v1/wopi/files/"+nodeID.String()+"/contents?access_token="+editTok, bytes.NewReader(tooBig))
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, reqBig)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("quota exceeded expected 413, got %d: %s", rec.Code, rec.Body.String())
	}
	if !bytes.Equal(fake.content, []byte("v3")) || fake.versionNumber != 3 {
		t.Fatalf("existing file must remain untouched on quota error, got %q ver=%d", string(fake.content), fake.versionNumber)
	}

	// 9. Office suite disabled -> 503
	cfgOff := &config.Config{EnableOfficeSuite: false}
	hOff := &Handler{Cfg: cfgOff, Office: office.NewService(cfgOff, nil, nil, nil, nil, nil, nil), WOPI: fake}
	rec = httptest.NewRecorder()
	hOff.Router().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/wopi/files/"+nodeID.String()+"?access_token="+editTok, nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("disabled office expected 503, got %d: %s", rec.Code, rec.Body.String())
	}
}
