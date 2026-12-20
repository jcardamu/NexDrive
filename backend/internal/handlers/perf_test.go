package handlers

import (
	"bytes"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestWeakETagAndMatching(t *testing.T) {
	payloadA := []byte(`{"items":[{"id":"1"}]}`)
	payloadB := []byte(`{"items":[{"id":"2"}]}`)
	etagA := computeWeakETag(payloadA)
	etagB := computeWeakETag(payloadB)

	if !strings.HasPrefix(etagA, `W/"`) || !strings.HasSuffix(etagA, `"`) {
		t.Fatalf("expected weak ETag format, got %q", etagA)
	}
	if etagA == etagB {
		t.Fatalf("expected distinct ETags for distinct payloads")
	}
	if !etagMatches(etagA, etagA) {
		t.Fatalf("expected exact weak ETag match")
	}
	if !etagMatches(strings.TrimPrefix(etagA, "W/"), etagA) {
		t.Fatalf("expected strong/weak RFC 9110 comparison match")
	}
	if !etagMatches(`W/"deadbeef", `+etagA, etagA) {
		t.Fatalf("expected comma-separated list ETag match")
	}
	if !etagMatches(`*`, etagA) {
		t.Fatalf("expected wildcard ETag match")
	}
	if etagMatches(etagB, etagA) || etagMatches("", etagA) {
		t.Fatalf("expected mismatch for non-matching or empty If-None-Match")
	}

	// Verify writeJSONWithETag returns 200 with ETag, then 304 on matching If-None-Match.
	body := map[string]any{"ok": true, "count": 3}
	req1 := httptest.NewRequest(http.MethodGet, "/api/v1/nodes", nil)
	rec1 := httptest.NewRecorder()
	writeJSONWithETag(rec1, req1, body)
	if rec1.Code != http.StatusOK {
		t.Fatalf("expected 200 OK, got %d", rec1.Code)
	}
	gotETag := rec1.Header().Get("ETag")
	if gotETag == "" {
		t.Fatal("expected ETag header on 200 response")
	}
	if cc := rec1.Header().Get("Cache-Control"); cc != "private, no-cache" {
		t.Fatalf("unexpected Cache-Control header: %q", cc)
	}

	req2 := httptest.NewRequest(http.MethodGet, "/api/v1/nodes", nil)
	req2.Header.Set("If-None-Match", gotETag)
	rec2 := httptest.NewRecorder()
	writeJSONWithETag(rec2, req2, body)
	if rec2.Code != http.StatusNotModified {
		t.Fatalf("expected 304 Not Modified, got %d", rec2.Code)
	}
	if rec2.Body.Len() != 0 {
		t.Fatalf("expected empty body on 304, got %d bytes", rec2.Body.Len())
	}
}

func TestSkipHealthLogger(t *testing.T) {
	called := 0
	fakeLogger := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			called++
			next.ServeHTTP(w, r)
		})
	}
	wrapped := skipHealthLogger(fakeLogger)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	recHealth := httptest.NewRecorder()
	wrapped.ServeHTTP(recHealth, httptest.NewRequest(http.MethodGet, "/api/v1/health", nil))
	if recHealth.Code != http.StatusOK || called != 0 {
		t.Fatalf("expected /api/v1/health to bypass logger (code=%d, called=%d)", recHealth.Code, called)
	}

	recNodes := httptest.NewRecorder()
	wrapped.ServeHTTP(recNodes, httptest.NewRequest(http.MethodGet, "/api/v1/nodes", nil))
	if recNodes.Code != http.StatusOK || called != 1 {
		t.Fatalf("expected /api/v1/nodes to invoke logger (code=%d, called=%d)", recNodes.Code, called)
	}
}

func TestReadBoundedFile(t *testing.T) {
	dir := t.TempDir()
	okPath := filepath.Join(dir, "ok.bin")
	data := bytes.Repeat([]byte("A"), 64)
	if err := os.WriteFile(okPath, data, 0o600); err != nil {
		t.Fatalf("write ok file: %v", err)
	}

	got, err := readBoundedFile(okPath, 64)
	if err != nil || !bytes.Equal(got, data) {
		t.Fatalf("expected exact boundary read to succeed, err=%v len=%d", err, len(got))
	}

	_, err = readBoundedFile(okPath, 63)
	if !errors.Is(err, errFileTooLarge) {
		t.Fatalf("expected errFileTooLarge when size exceeds limit, got %v", err)
	}

	if _, err := readBoundedFile(filepath.Join(dir, "missing.bin"), 64); err == nil {
		t.Fatal("expected error for missing file")
	}
}

func TestSQLQueryOptimizations(t *testing.T) {
	filesSQL := buildListNodesFilesQuery("n.is_folder DESC, LOWER(n.name) ASC")
	if !strings.Contains(filesSQL, "COUNT(*) OVER()") {
		t.Fatalf("expected ListNodes files query to use COUNT(*) OVER(): %s", filesSQL)
	}
	if !strings.Contains(filesSQL, "COALESCE(n.parent_id, '00000000-0000-0000-0000-000000000000'::uuid)") {
		t.Fatalf("expected ListNodes files query to match expression index: %s", filesSQL)
	}

	starredSQL := buildListStarredNodesQuery("n.is_folder DESC, LOWER(n.name) ASC")
	if !strings.Contains(starredSQL, "shared_best AS") || !strings.Contains(starredSQL, "LEFT JOIN shared_best sb") {
		t.Fatalf("expected starred query to hoist shared_best CTE: %s", starredSQL)
	}
	if strings.Contains(starredSQL, "WITH RECURSIVE anc") {
		t.Fatalf("expected no correlated per-row recursive anc CTE in starred query: %s", starredSQL)
	}

	uid := uuid.New()
	emptySearchSQL, emptyArgs := buildSearchNodesQuery(uid, "", "", nil, nil, nil, nil, "TRUE", 50, 0)
	if strings.Contains(emptySearchSQL, "ILIKE") || strings.Contains(emptySearchSQL, "similarity(") || strings.Contains(emptySearchSQL, " % ") {
		t.Fatalf("expected empty search query to skip ILIKE/trigram operators: %s", emptySearchSQL)
	}
	if len(emptyArgs) != 7 {
		t.Fatalf("expected 7 args for empty search, got %d", len(emptyArgs))
	}

	termSearchSQL, termArgs := buildSearchNodesQuery(uid, "report", "report", nil, nil, nil, nil, "TRUE", 50, 0)
	if !strings.Contains(termSearchSQL, "n.name % $2") {
		t.Fatalf("expected search query to use GIN-compatible %% operator: %s", termSearchSQL)
	}
	if !strings.Contains(termSearchSQL, "shared_best AS") || strings.Contains(termSearchSQL, "WITH RECURSIVE anc") {
		t.Fatalf("expected search query to hoist shared_best CTE without per-row anc CTE: %s", termSearchSQL)
	}
	if !strings.Contains(termSearchSQL, "COUNT(*) OVER()") {
		t.Fatalf("expected search query to use COUNT(*) OVER(): %s", termSearchSQL)
	}
	if len(termArgs) != 9 {
		t.Fatalf("expected 9 args for term search, got %d", len(termArgs))
	}

	emptyAuditSQL, emptyAuditArgs := buildAuditLogsQuery(auditLogFilter{}, 50, 0)
	if strings.Contains(emptyAuditSQL, "ILIKE") || strings.Contains(emptyAuditSQL, "metadata_json::text") {
		t.Fatalf("expected empty audit filter to short-circuit ILIKE: %s", emptyAuditSQL)
	}
	if len(emptyAuditArgs) != 7 {
		t.Fatalf("expected 7 args for empty audit query, got %d", len(emptyAuditArgs))
	}

	termAuditSQL, termAuditArgs := buildAuditLogsQuery(auditLogFilter{q: "login"}, 50, 0)
	if !strings.Contains(termAuditSQL, "ILIKE") || !strings.Contains(termAuditSQL, "COUNT(*) OVER()") {
		t.Fatalf("expected filtered audit query to retain ILIKE and COUNT(*) OVER(): %s", termAuditSQL)
	}
	if len(termAuditArgs) != 8 {
		t.Fatalf("expected 8 args for filtered audit query, got %d", len(termAuditArgs))
	}
}
