package handlers

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/nexdrive/backend/internal/models"
)

func TestNormalizeSpaceDisplayNameAndParentPath(t *testing.T) {
	if got := normalizeSpaceDisplayName("My Drive"); got != "Mi Unidad" {
		t.Fatalf("normalizeSpaceDisplayName(My Drive) = %q, want Mi Unidad", got)
	}
	if got := normalizeSpaceDisplayName("  my drive "); got != "Mi Unidad" {
		t.Fatalf("normalizeSpaceDisplayName(my drive) = %q, want Mi Unidad", got)
	}
	if got := normalizeSpaceDisplayName("Equipo"); got != "Equipo" {
		t.Fatalf("normalizeSpaceDisplayName(Equipo) = %q, want Equipo", got)
	}

	if got := formatNodeParentPath("My Drive", "", false); got != "Mi Unidad" {
		t.Fatalf("root path = %q, want Mi Unidad", got)
	}
	if got := formatNodeParentPath("My Drive", "Fotos / 2026", true); got != "Mi Unidad / Fotos / 2026" {
		t.Fatalf("nested path = %q, want Mi Unidad / Fotos / 2026", got)
	}
	if got := formatNodeParentPath("Proyectos", "Docs", true); got != "Proyectos / Docs" {
		t.Fatalf("shared path = %q, want Proyectos / Docs", got)
	}
}

func TestReencodeLosslessPNGShrinksInflatedImage(t *testing.T) {
	const w, h = 256, 256
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			if (x/16+y/16)%2 == 0 {
				img.SetNRGBA(x, y, color.NRGBA{R: 20, G: 120, B: 240, A: 255})
			} else {
				img.SetNRGBA(x, y, color.NRGBA{R: 240, G: 245, B: 250, A: 128})
			}
		}
	}

	var uncompressed bytes.Buffer
	if err := (&png.Encoder{CompressionLevel: png.NoCompression}).Encode(&uncompressed, img); err != nil {
		t.Fatalf("encode uncompressed PNG: %v", err)
	}

	opt, ok := reencodeLosslessPNG(uncompressed.Bytes())
	if !ok {
		t.Fatalf("expected reencodeLosslessPNG to shrink %d-byte uncompressed PNG", uncompressed.Len())
	}
	if len(opt) >= uncompressed.Len() {
		t.Fatalf("expected optimized size %d < %d", len(opt), uncompressed.Len())
	}

	decoded, err := png.Decode(bytes.NewReader(opt))
	if err != nil {
		t.Fatalf("decode optimized PNG: %v", err)
	}
	if decoded.Bounds().Dx() != w || decoded.Bounds().Dy() != h {
		t.Fatalf("dimensions changed: got %dx%d, want %dx%d", decoded.Bounds().Dx(), decoded.Bounds().Dy(), w, h)
	}
	// Verify transparency preserved
	if _, _, _, a := decoded.At(20, 0).RGBA(); a == 0xffff {
		t.Fatalf("expected semi-transparent pixel alpha preserved, got opaque %d", a)
	}

	// File helper check + invalid input graceful fallback
	tmpDir := t.TempDir()
	pngPath := filepath.Join(tmpDir, "canvas.png")
	if err := os.WriteFile(pngPath, uncompressed.Bytes(), 0o644); err != nil {
		t.Fatalf("write temp png: %v", err)
	}
	newSize, optimized := maybeOptimizePNGFile(pngPath, "image/png", int64(uncompressed.Len()))
	if !optimized || newSize != int64(len(opt)) {
		t.Fatalf("maybeOptimizePNGFile = (%d, %v), want (%d, true)", newSize, optimized, len(opt))
	}

	badPath := filepath.Join(tmpDir, "bad.png")
	badData := []byte("not a valid png")
	if err := os.WriteFile(badPath, badData, 0o644); err != nil {
		t.Fatalf("write bad png: %v", err)
	}
	if sz, ok := maybeOptimizePNGFile(badPath, "image/png", int64(len(badData))); ok || sz != int64(len(badData)) {
		t.Fatalf("expected graceful skip on invalid PNG, got (%d, %v)", sz, ok)
	}
}

func TestVaultAndDuplicateSQLFilters(t *testing.T) {
	uid := uuid.New()
	now := time.Now().UTC()

	filesQ := buildListNodesFilesQuery("n.name ASC")
	if !strings.Contains(filesQ, "n.is_vault = FALSE") {
		t.Fatalf("buildListNodesFilesQuery missing is_vault = FALSE filter: %s", filesQ)
	}
	starredQ := buildListStarredNodesQuery("n.name ASC")
	if !strings.Contains(starredQ, "n.is_vault = FALSE") {
		t.Fatalf("buildListStarredNodesQuery missing is_vault = FALSE filter: %s", starredQ)
	}

	searchQ, _ := buildSearchNodesQuery(uid, "doc", "doc", nil, nil, &now, nil, "TRUE", 20, 0)
	if !strings.Contains(searchQ, "n.is_vault = FALSE") {
		t.Fatalf("buildSearchNodesQuery missing is_vault = FALSE filter: %s", searchQ)
	}
	searchCountQ, _ := buildSearchNodesCountQuery(uid, "doc", "doc", nil, nil, &now, nil, "TRUE")
	if !strings.Contains(searchCountQ, "n.is_vault = FALSE") {
		t.Fatalf("buildSearchNodesCountQuery missing is_vault = FALSE filter: %s", searchCountQ)
	}
	searchExQ, _ := buildSearchNodesQueryEx(uid, "doc", "doc", nil, nil, nil, nil, nil, parsedSearchQuery{Tag: "work"}, "TRUE", 20, 0)
	if !strings.Contains(searchExQ, "n.is_vault = FALSE") {
		t.Fatalf("buildSearchNodesQueryEx missing is_vault = FALSE filter: %s", searchExQ)
	}

	// Verify duplicate detection SQL in phase8_productivity.go excludes vault & never queries node_versions.sha256
	src, err := os.ReadFile("phase8_productivity.go")
	if err != nil {
		t.Fatalf("read phase8_productivity.go: %v", err)
	}
	text := string(src)
	if strings.Contains(text, "node_versions.sha256") || strings.Contains(text, "nv.sha256") {
		t.Fatal("duplicate detection must never inspect node_versions.sha256")
	}
	if !strings.Contains(text, "AND is_vault = FALSE") {
		t.Fatal("phase8_productivity.go storage analytics missing is_vault = FALSE filter")
	}
	if !strings.Contains(text, "AND n.is_vault = FALSE") {
		t.Fatal("phase8_productivity.go storage analytics node queries missing n.is_vault = FALSE filter")
	}
}

func TestFormatAuditTargetLabelAndEnrichJobs(t *testing.T) {
	cases := map[string]string{
		"auth_settings":  "Ajustes de autenticación",
		"config:google":  "Configuración OAuth (Google)",
		"config:github":  "Configuración OAuth (GitHub)",
		"webhook_config": "Configuración de alertas Webhook",
		"qr:abcdef1234":  "Sesión QR móvil",
		"other":          "",
	}
	for in, want := range cases {
		if got := formatAuditTargetLabel(in); got != want {
			t.Errorf("formatAuditTargetLabel(%q) = %q, want %q", in, got, want)
		}
	}

	var h Handler
	logs := []models.SecurityAuditLog{
		{TargetResource: "auth_settings", IPAddress: "8.8.8.8"},
		{TargetResource: "qr:1234", IPAddress: "127.0.0.1"},
	}
	h.enrichAuditLogs(nil, logs)
	if logs[0].TargetLabel != "Ajustes de autenticación" || logs[0].GeoLocation != "" {
		t.Fatalf("unexpected enriched log[0]: %+v", logs[0])
	}
	if logs[1].TargetLabel != "Sesión QR móvil" || logs[1].GeoLocation != "Red local" {
		t.Fatalf("unexpected enriched log[1]: %+v", logs[1])
	}

	inID := uuid.New()
	outID := uuid.New()
	jobs := []models.BackgroundJob{
		{
			InputNodeID:  &inID,
			OutputNodeID: &outID,
			PayloadJSON:  map[string]any{"target_format": "webp"},
			ResultJSON:   map[string]any{"size_bytes": float64(9933)},
		},
		{
			InputNodeID: &inID,
			PayloadJSON: map[string]any{"target_format": "pdf"},
		},
	}
	populateJobDerivedFields(jobs, map[uuid.UUID]string{
		inID:  "Paisaje-Demo.png",
		outID: "Paisaje-Demo.webp",
	})
	if jobs[0].InputNodeName != "Paisaje-Demo.png" || jobs[0].OutputNodeName != "Paisaje-Demo.webp" || jobs[0].TargetFormat != "webp" {
		t.Fatalf("unexpected job[0] names/format: %+v", jobs[0])
	}
	if jobs[0].DetailSummary != "Creado: Paisaje-Demo.webp (9.7 KB)" {
		t.Fatalf("job[0].DetailSummary = %q, want %q", jobs[0].DetailSummary, "Creado: Paisaje-Demo.webp (9.7 KB)")
	}
	if jobs[1].DetailSummary != "Paisaje-Demo.png → PDF" {
		t.Fatalf("job[1].DetailSummary = %q, want %q", jobs[1].DetailSummary, "Paisaje-Demo.png → PDF")
	}
}
