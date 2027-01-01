package bgremover

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestProfileHelpers(t *testing.T) {
	for _, p := range AvailableProfiles {
		if !IsValidProfile(p) {
			t.Fatalf("expected profile %q to be valid", p)
		}
	}
	if IsValidProfile("invalid") {
		t.Fatal("expected invalid profile to return false")
	}
	if got := NormalizeProfile("PORTRAIT", "balanced"); got != "portrait" {
		t.Fatalf("got %q, want portrait", got)
	}
	if got := NormalizeProfile("unknown", "anime"); got != "anime" {
		t.Fatalf("got %q, want anime", got)
	}
}

func TestClientStatusCachingAndInvalidation(t *testing.T) {
	var hits int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/status":
			atomic.AddInt32(&hits, 1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(StatusResponse{
				Status:            "ready",
				LoadedModels:      []string{"u2netp"},
				CachedModels:      []string{"u2netp"},
				SecondsUntilSleep: 120,
				RSSMB:             48.5,
			})
		case "/config":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		case "/sleep":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(StatusResponse{
				Status:       "sleeping",
				LoadedModels: []string{},
				CachedModels: []string{"u2netp"},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	c := NewClientWithURL(srv.URL, true)
	c.cacheTTL = 2 * time.Second

	st1, err := c.Status(context.Background())
	if err != nil {
		t.Fatalf("Status 1 failed: %v", err)
	}
	if st1.Status != "ready" || st1.RSSMB != 48.5 {
		t.Fatalf("unexpected status: %+v", st1)
	}
	if _, err := c.Status(context.Background()); err != nil {
		t.Fatalf("Status 2 failed: %v", err)
	}
	if atomic.LoadInt32(&hits) != 1 {
		t.Fatalf("expected cached status (1 hit), got %d", hits)
	}

	if err := c.UpdateConfig(context.Background(), 600); err != nil {
		t.Fatalf("UpdateConfig failed: %v", err)
	}
	if _, err := c.Status(context.Background()); err != nil {
		t.Fatalf("Status 3 failed: %v", err)
	}
	if atomic.LoadInt32(&hits) != 2 {
		t.Fatalf("expected cache invalidated after UpdateConfig (2 hits), got %d", hits)
	}

	sleepSt, err := c.Sleep(context.Background())
	if err != nil {
		t.Fatalf("Sleep failed: %v", err)
	}
	if sleepSt.Status != "sleeping" {
		t.Fatalf("expected sleeping, got %q", sleepSt.Status)
	}
}

func TestClientMaskAndRemove(t *testing.T) {
	tmp := t.TempDir()
	imgPath := filepath.Join(tmp, "sample.png")
	if err := os.WriteFile(imgPath, []byte("\x89PNG\r\n\x1a\nfake"), 0o600); err != nil {
		t.Fatal(err)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseMultipartForm(4 << 20); err != nil {
			t.Errorf("ParseMultipartForm: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch r.URL.Path {
		case "/mask":
			if r.FormValue("profile") != "portrait" {
				t.Errorf("expected profile=portrait, got %q", r.FormValue("profile"))
			}
			if r.FormValue("alpha_matting") != "true" {
				t.Errorf("expected alpha_matting=true, got %q", r.FormValue("alpha_matting"))
			}
			w.Header().Set("Content-Type", "image/png")
			w.Header().Set("X-Mask-Width", "100")
			w.Header().Set("X-Mask-Height", "80")
			w.Header().Set("X-Model-Used", "u2net_human_seg")
			w.Header().Set("X-Inference-Ms", "42")
			_, _ = w.Write([]byte("\x89PNG\r\n\x1a\nmask"))
		case "/remove":
			if r.FormValue("output_format") != "webp" {
				t.Errorf("expected output_format=webp, got %q", r.FormValue("output_format"))
			}
			if r.FormValue("auto_crop") != "true" {
				t.Errorf("expected auto_crop=true, got %q", r.FormValue("auto_crop"))
			}
			w.Header().Set("Content-Type", "image/webp")
			w.Header().Set("X-Model-Used", "silueta")
			w.Header().Set("X-Inference-Ms", "55")
			_, _ = w.Write([]byte("RIFF\x00\x00\x00\x00WEBPfake"))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	c := NewClientWithURL(srv.URL, true)
	mask, err := c.Mask(context.Background(), MaskRequest{
		FilePath:     imgPath,
		Filename:     "sample.png",
		Profile:      "portrait",
		AlphaMatting: true,
		FgThreshold:  240,
		BgThreshold:  10,
		ErodeSize:    10,
	})
	if err != nil {
		t.Fatalf("Mask failed: %v", err)
	}
	if mask.Width != 100 || mask.Height != 80 || mask.ModelUsed != "u2net_human_seg" || mask.InferenceMs != 42 {
		t.Fatalf("unexpected mask metadata: %+v", mask)
	}

	rem, err := c.Remove(context.Background(), RemoveRequest{
		FilePath:     imgPath,
		Filename:     "sample.png",
		Profile:      "product",
		BgMode:       "transparent",
		AutoCrop:     true,
		PaddingPct:   5,
		OutputFormat: "webp",
		Quality:      90,
	})
	if err != nil {
		t.Fatalf("Remove failed: %v", err)
	}
	if rem.ContentType != "image/webp" || rem.ModelUsed != "silueta" || rem.InferenceMs != 55 {
		t.Fatalf("unexpected remove result: %+v", rem)
	}
}

func TestClientUnavailableDoesNotLeakDialError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	deadURL := srv.URL
	srv.Close()

	c := NewClientWithURL(deadURL, true)
	_, err := c.Status(context.Background())
	if !errors.Is(err, ErrUnavailable) {
		t.Fatalf("expected ErrUnavailable, got %v", err)
	}
	lower := strings.ToLower(err.Error())
	if strings.Contains(lower, "dial tcp") || strings.Contains(lower, "connection refused") {
		t.Fatalf("error leaked internal transport details: %v", err)
	}

	disabled := NewClientWithURL("http://bg-remover:8083", false)
	if disabled.Enabled() {
		t.Fatal("expected disabled client Enabled()=false")
	}
	if _, err := disabled.Status(context.Background()); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("expected ErrUnavailable for disabled client, got %v", err)
	}
}
