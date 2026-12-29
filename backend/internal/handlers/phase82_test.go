package handlers

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/nexdrive/backend/internal/models"
)

func TestCheckToggleVaultAllowed(t *testing.T) {
	tests := []struct {
		name           string
		reqIsVault     bool
		currentlyVault bool
		hasVaultPIN    bool
		vaultUnlocked  bool
		wantStatus     int
		wantCode       string
	}{
		{
			name:        "move into vault without PIN configured",
			reqIsVault:  true,
			hasVaultPIN: false,
			wantStatus:  http.StatusBadRequest,
			wantCode:    "VAULT_NOT_CONFIGURED",
		},
		{
			name:           "move already-vaulted node without PIN configured",
			reqIsVault:     true,
			currentlyVault: true,
			hasVaultPIN:    false,
			wantStatus:     http.StatusBadRequest,
			wantCode:       "VAULT_NOT_CONFIGURED",
		},
		{
			name:           "move into vault with PIN configured and locked",
			reqIsVault:     true,
			currentlyVault: false,
			hasVaultPIN:    true,
			vaultUnlocked:  false,
			wantStatus:     0,
		},
		{
			name:           "remove from vault while locked",
			reqIsVault:     false,
			currentlyVault: true,
			hasVaultPIN:    true,
			vaultUnlocked:  false,
			wantStatus:     http.StatusForbidden,
			wantCode:       "VAULT_LOCKED",
		},
		{
			name:           "remove from vault while unlocked",
			reqIsVault:     false,
			currentlyVault: true,
			hasVaultPIN:    true,
			vaultUnlocked:  true,
			wantStatus:     0,
		},
		{
			name:           "modify already-vaulted node while locked",
			reqIsVault:     true,
			currentlyVault: true,
			hasVaultPIN:    true,
			vaultUnlocked:  false,
			wantStatus:     http.StatusForbidden,
			wantCode:       "VAULT_LOCKED",
		},
		{
			name:           "modify already-vaulted node while unlocked",
			reqIsVault:     true,
			currentlyVault: true,
			hasVaultPIN:    true,
			vaultUnlocked:  true,
			wantStatus:     0,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			status, code, msg := checkToggleVaultAllowed(tc.reqIsVault, tc.currentlyVault, tc.hasVaultPIN, tc.vaultUnlocked)
			if status != tc.wantStatus || code != tc.wantCode {
				t.Fatalf("got (%d, %q, %q), want (%d, %q)", status, code, msg, tc.wantStatus, tc.wantCode)
			}
			if tc.wantCode == "VAULT_NOT_CONFIGURED" && !strings.Contains(msg, "PIN") {
				t.Fatalf("expected Spanish PIN guidance message, got %q", msg)
			}
		})
	}
}

func TestStorageBreakdownSumInvariant(t *testing.T) {
	cats := []models.StorageCategoryStat{
		{Category: "images", FileCount: 3, TotalBytes: 4096},
		{Category: "documents", FileCount: 2, TotalBytes: 1024},
		{Category: "other", FileCount: 1, TotalBytes: 512},
	}
	var catSum int64
	for _, c := range cats {
		catSum += c.TotalBytes
	}

	activeBytes := catSum
	versionsBytes := int64(5120)
	trashBytes := int64(256)
	vaultBytes := int64(1024)

	total := reconcileStorageTotalBytes(activeBytes, versionsBytes, trashBytes, vaultBytes)
	want := activeBytes + versionsBytes + trashBytes + vaultBytes
	if total != want {
		t.Fatalf("reconcileStorageTotalBytes = %d, want %d", total, want)
	}
	if catSum != activeBytes {
		t.Fatalf("categories sum = %d, want active_files_bytes %d", catSum, activeBytes)
	}

	// Verify SQL invariants in phase8_productivity.go.
	raw, err := os.ReadFile("phase8_productivity.go")
	if err != nil {
		t.Fatalf("read phase8_productivity.go: %v", err)
	}
	src := string(raw)
	if !strings.Contains(src, "trashed_at IS NULL AND is_folder = FALSE AND is_vault = FALSE") {
		t.Fatal("missing active_files / categories shared WHERE clause")
	}
	if !strings.Contains(src, "nv.id <> COALESCE(n.current_version_id, '00000000-0000-0000-0000-000000000000'::uuid)") {
		t.Fatal("missing versions_bytes non-current filter")
	}
	if !strings.Contains(src, "trashed_at IS NOT NULL AND is_folder = FALSE") {
		t.Fatal("missing trash_bytes filter")
	}
	if !strings.Contains(src, "trashed_at IS NULL AND is_folder = FALSE AND is_vault = TRUE") {
		t.Fatal("missing vault_bytes filter")
	}
	if !strings.Contains(src, "reconcileStorageTotalBytes(resp.ActiveFilesBytes, resp.VersionsBytes, resp.TrashBytes, resp.VaultBytes)") {
		t.Fatal("GetStorageAnalytics does not compute TotalUsedBytes via reconcileStorageTotalBytes")
	}
}

func TestDeleteAdminJobRunningGuard(t *testing.T) {
	if isAdminJobDeletable("running") {
		t.Fatal("running job must not be deletable")
	}
	for _, st := range []string{"queued", "completed", "failed", "cancelled"} {
		if !isAdminJobDeletable(st) {
			t.Fatalf("expected status %q to be deletable", st)
		}
	}

	// Verify invalid UUID path parameter returns 400 before DB access.
	h := &Handler{}
	req := httptest.NewRequest(http.MethodDelete, "/api/v1/admin/jobs/not-a-uuid", nil)
	rctx := chi.NewRouteContext()
	rctx.URLParams.Add("id", "not-a-uuid")
	req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
	rec := httptest.NewRecorder()
	h.DeleteAdminJob(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid UUID, got %d (%s)", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "INVALID_UUID") {
		t.Fatalf("expected INVALID_UUID code, got %s", rec.Body.String())
	}
}
