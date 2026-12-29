package handlers

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"net"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/nexdrive/backend/internal/office"
)

func TestParseSearchQueryOperators(t *testing.T) {
	q := parseSearchQuery(`tipo:pdf tamaño:>10MB carpeta:"Facturas 2026" etiqueta:Urgente desde:2026-01-01 hasta:2026-12-31 contrato anual`)

	if q.TypeFilter != "pdf" {
		t.Fatalf("TypeFilter = %q, want pdf", q.TypeFilter)
	}
	wantMin := int64(10*1024*1024) + 1
	if q.MinSize == nil || *q.MinSize != wantMin {
		t.Fatalf("MinSize = %v, want %d", q.MinSize, wantMin)
	}
	if q.Folder != "Facturas 2026" {
		t.Fatalf("Folder = %q, want 'Facturas 2026'", q.Folder)
	}
	if q.Tag != "Urgente" {
		t.Fatalf("Tag = %q, want Urgente", q.Tag)
	}
	if q.From == nil || q.From.Format("2006-01-02") != "2026-01-01" {
		t.Fatalf("From = %v, want 2026-01-01", q.From)
	}
	if q.To == nil || q.To.Format("2006-01-02") != "2026-12-31" {
		t.Fatalf("To = %v, want 2026-12-31", q.To)
	}
	if q.Text != "contrato anual" {
		t.Fatalf("Text = %q, want 'contrato anual'", q.Text)
	}

	// Alias without tilde + max size + Spanish type aliases
	q2 := parseSearchQuery(`tipo:imagen tamano:<5MB vacaciones`)
	if q2.TypeFilter != "image" {
		t.Fatalf("TypeFilter = %q, want image", q2.TypeFilter)
	}
	wantMax := int64(5*1024*1024) - 1
	if q2.MaxSize == nil || *q2.MaxSize != wantMax {
		t.Fatalf("MaxSize = %v, want %d", q2.MaxSize, wantMax)
	}
	if q2.Text != "vacaciones" {
		t.Fatalf("Text = %q, want vacaciones", q2.Text)
	}

	// Unknown operators stay as free text
	q3 := parseSearchQuery(`tipo:desconocido tamano:abc foo:bar`)
	if q3.TypeFilter != "" || q3.MinSize != nil || q3.MaxSize != nil {
		t.Fatalf("expected invalid operators ignored, got %+v", q3)
	}
	if q3.Text != "tipo:desconocido tamano:abc foo:bar" {
		t.Fatalf("Text = %q", q3.Text)
	}
}

func TestSSRFURLBlocker(t *testing.T) {
	blockedIPs := []string{
		"127.0.0.1",
		"10.0.0.5",
		"172.16.0.1",
		"192.168.1.10",
		"169.254.169.254",
		"100.64.0.1",
		"0.0.0.0",
		"224.0.0.1",
		"::1",
		"fc00::1",
		"fe80::1",
	}
	for _, s := range blockedIPs {
		ip := net.ParseIP(s)
		if !isBlockedIP(ip) {
			t.Fatalf("expected IP %s to be blocked", s)
		}
	}
	if isBlockedIP(net.ParseIP("93.184.216.34")) {
		t.Fatal("expected public IP 93.184.216.34 to be allowed")
	}

	blockedURLs := []string{
		"file:///etc/passwd",
		"ftp://example.com/file.zip",
		"http://localhost/admin",
		"http://127.0.0.1:8080/api/v1/health",
		"http://169.254.169.254/latest/meta-data/",
		"http://10.20.30.40/secret",
		"http://192.168.0.1/",
		"http://[::1]:8080/",
		"https://user:pass@93.184.216.34/a",
		"http://sub.localhost/test",
		"http://internal.local/test",
	}
	for _, raw := range blockedURLs {
		if _, _, err := validateSafeRemoteURL(context.Background(), raw); err == nil {
			t.Fatalf("expected URL %q to be blocked by SSRF policy", raw)
		}
	}

	// Literal public IP should pass without needing external DNS
	if _, ips, err := validateSafeRemoteURL(context.Background(), "https://93.184.216.34/test.pdf"); err != nil || len(ips) != 1 {
		t.Fatalf("expected public IP URL to pass, got ips=%v err=%v", ips, err)
	}
}

func TestArchiveEntryListingInMemoryZip(t *testing.T) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)

	addFile := func(name, content string) {
		t.Helper()
		w, err := zw.Create(name)
		if err != nil {
			t.Fatalf("zw.Create(%s): %v", name, err)
		}
		_, _ = w.Write([]byte(content))
	}
	_, _ = zw.Create("docs/")
	addFile("docs/readme.txt", "hola nexdrive")
	addFile("../evil/escape.txt", "sanitized")
	addFile("a/b/c.md", "# title")
	if err := zw.Close(); err != nil {
		t.Fatalf("zw.Close: %v", err)
	}

	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatalf("zip.NewReader: %v", err)
	}

	entries, totalFiles, totalSize, truncated := inspectZipReader(zr, 500)
	if truncated {
		t.Fatal("did not expect truncation")
	}
	if totalFiles != 3 {
		t.Fatalf("totalFiles = %d, want 3", totalFiles)
	}
	wantSize := int64(len("hola nexdrive") + len("sanitized") + len("# title"))
	if totalSize != wantSize {
		t.Fatalf("totalSize = %d, want %d", totalSize, wantSize)
	}
	if len(entries) != 4 {
		t.Fatalf("len(entries) = %d, want 4", len(entries))
	}
	for _, e := range entries {
		if strings.Contains(e.Path, "..") {
			t.Fatalf("entry path was not sanitized: %q", e.Path)
		}
	}

	// Verify truncation cap
	capped, _, _, trunc := inspectZipReader(zr, 2)
	if !trunc || len(capped) != 2 {
		t.Fatalf("expected truncated=true len=2, got truncated=%v len=%d", trunc, len(capped))
	}
}

func TestCollaboraDarkThemeActionURL(t *testing.T) {
	base := "/office/browser/hash/cool.html"
	wopiSrc := "http://backend:8080/api/v1/wopi/files/" + uuid.NewString()

	darkURL, err := office.BuildActionURLWithTheme(base, wopiSrc, "es", true, true)
	if err != nil {
		t.Fatalf("BuildActionURLWithTheme dark: %v", err)
	}
	uDark, err := url.Parse(darkURL)
	if err != nil {
		t.Fatalf("url.Parse dark: %v", err)
	}
	if got := uDark.Query().Get("ui_defaults"); got != "UIMode=notebookbar;DarkTheme=true" {
		t.Fatalf("dark ui_defaults = %q, want UIMode=notebookbar;DarkTheme=true", got)
	}
	if got := uDark.Query().Get("permission"); got != "" {
		t.Fatalf("expected empty permission in edit mode, got %q", got)
	}

	lightURL, err := office.BuildActionURLWithTheme(base, wopiSrc, "es", false, false)
	if err != nil {
		t.Fatalf("BuildActionURLWithTheme light: %v", err)
	}
	uLight, _ := url.Parse(lightURL)
	if got := uLight.Query().Get("ui_defaults"); got != "UIMode=notebookbar" {
		t.Fatalf("light ui_defaults = %q, want UIMode=notebookbar", got)
	}
	if got := uLight.Query().Get("permission"); got != "readonly" {
		t.Fatalf("expected readonly permission, got %q", got)
	}

	// Backward-compatible wrapper defaults to light mode
	compatURL, err := office.BuildActionURL(base, wopiSrc, "es", true)
	if err != nil {
		t.Fatalf("BuildActionURL compat: %v", err)
	}
	uCompat, _ := url.Parse(compatURL)
	if got := uCompat.Query().Get("ui_defaults"); got != "UIMode=notebookbar" {
		t.Fatalf("compat ui_defaults = %q, want UIMode=notebookbar", got)
	}
}

func buildTestJPEGWithExif(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 16, 12))
	img.Set(0, 0, color.RGBA{R: 255, G: 0, B: 0, A: 255})
	var jpegBuf bytes.Buffer
	if err := jpeg.Encode(&jpegBuf, img, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatalf("jpeg.Encode: %v", err)
	}
	raw := jpegBuf.Bytes()

	// Build minimal little-endian TIFF payload with Make, Model, DateTime, Software, and GPS IFD.
	var tiff bytes.Buffer
	writeU16 := func(v uint16) { _ = binary.Write(&tiff, binary.LittleEndian, v) }
	writeU32 := func(v uint32) { _ = binary.Write(&tiff, binary.LittleEndian, v) }

	tiff.WriteString("II")
	writeU16(0x002A)
	writeU32(8) // IFD0 offset

	// IFD0 has 5 entries: Make, Model, Software, DateTime, GPSInfoIFDPointer
	numIFD0 := 5
	dataStart := uint32(8 + 2 + numIFD0*12 + 4)

	makeStr := "Canon\x00"
	modelStr := "EOS R6\x00"
	swStr := "NexTest 1.0\x00"
	dtStr := "2026:05:10 14:30:00\x00"

	makeOff := dataStart
	modelOff := makeOff + uint32(len(makeStr))
	swOff := modelOff + uint32(len(modelStr))
	dtOff := swOff + uint32(len(swStr))
	gpsIFDOff := dtOff + uint32(len(dtStr))

	writeU16(uint16(numIFD0))
	// Make (0x010F)
	writeU16(0x010F); writeU16(2); writeU32(uint32(len(makeStr))); writeU32(makeOff)
	// Model (0x0110)
	writeU16(0x0110); writeU16(2); writeU32(uint32(len(modelStr))); writeU32(modelOff)
	// Software (0x0131)
	writeU16(0x0131); writeU16(2); writeU32(uint32(len(swStr))); writeU32(swOff)
	// DateTime (0x0132)
	writeU16(0x0132); writeU16(2); writeU32(uint32(len(dtStr))); writeU32(dtOff)
	// GPS IFD Pointer (0x8825)
	writeU16(0x8825); writeU16(4); writeU32(1); writeU32(gpsIFDOff)
	// Next IFD = 0
	writeU32(0)

	tiff.WriteString(makeStr)
	tiff.WriteString(modelStr)
	tiff.WriteString(swStr)
	tiff.WriteString(dtStr)

	// GPS IFD: LatRef=N, Lat=40 deg 25' 0", LonRef=W, Lon=3 deg 42' 0"
	numGPS := 4
	gpsDataStart := gpsIFDOff + uint32(2+numGPS*12+4)
	latDataOff := gpsDataStart
	lonDataOff := latDataOff + 24

	writeU16(uint16(numGPS))
	writeU16(0x0001); writeU16(2); writeU32(2); tiff.Write([]byte{'N', 0, 0, 0})
	writeU16(0x0002); writeU16(5); writeU32(3); writeU32(latDataOff)
	writeU16(0x0003); writeU16(2); writeU32(2); tiff.Write([]byte{'W', 0, 0, 0})
	writeU16(0x0004); writeU16(5); writeU32(3); writeU32(lonDataOff)
	writeU32(0)

	// Lat rationals: 40/1, 25/1, 0/1
	writeU32(40); writeU32(1); writeU32(25); writeU32(1); writeU32(0); writeU32(1)
	// Lon rationals: 3/1, 42/1, 0/1
	writeU32(3); writeU32(1); writeU32(42); writeU32(1); writeU32(0); writeU32(1)

	app1Payload := append([]byte("Exif\x00\x00"), tiff.Bytes()...)
	var out bytes.Buffer
	out.Write(raw[:2]) // SOI
	out.Write([]byte{0xFF, 0xE1})
	_ = binary.Write(&out, binary.BigEndian, uint16(len(app1Payload)+2))
	out.Write(app1Payload)
	out.Write(raw[2:])
	return out.Bytes()
}

func TestExifParseAndStrip(t *testing.T) {
	nid := uuid.New()
	withExif := buildTestJPEGWithExif(t)

	meta := parseImageExif(withExif, nid)
	if !meta.HasExif {
		t.Fatal("expected HasExif=true")
	}
	if !meta.HasGPS {
		t.Fatal("expected HasGPS=true")
	}
	if meta.Make != "Canon" || meta.Model != "EOS R6" || meta.Software != "NexTest 1.0" {
		t.Fatalf("unexpected camera metadata: %+v", meta)
	}
	if meta.DateTime != "2026:05:10 14:30:00" {
		t.Fatalf("DateTime = %q", meta.DateTime)
	}
	if meta.Width == nil || *meta.Width != 16 || meta.Height == nil || *meta.Height != 12 {
		t.Fatalf("unexpected dimensions: %v x %v", meta.Width, meta.Height)
	}
	if meta.Latitude == nil || *meta.Latitude < 40.41 || *meta.Latitude > 40.42 {
		t.Fatalf("unexpected latitude: %v", meta.Latitude)
	}
	if meta.Longitude == nil || *meta.Longitude > -3.69 || *meta.Longitude < -3.71 {
		t.Fatalf("unexpected longitude: %v", meta.Longitude)
	}

	// Strip EXIF and re-parse
	cleaned, outMime, err := stripImageExifBytes(withExif, "image/jpeg", "photo.jpg")
	if err != nil {
		t.Fatalf("stripImageExifBytes: %v", err)
	}
	if outMime != "image/jpeg" {
		t.Fatalf("outMime = %q, want image/jpeg", outMime)
	}
	after := parseImageExif(cleaned, nid)
	if after.HasExif || after.HasGPS || after.Latitude != nil || after.Make != "" {
		t.Fatalf("expected stripped metadata, got %+v", after)
	}
	if after.Width == nil || *after.Width != 16 || after.Height == nil || *after.Height != 12 {
		t.Fatalf("dimensions lost after strip: %v x %v", after.Width, after.Height)
	}

	// PNG dimensions check & strip
	var pngBuf bytes.Buffer
	_ = png.Encode(&pngBuf, image.NewRGBA(image.Rect(0, 0, 8, 5)))
	pMeta := parseImageExif(pngBuf.Bytes(), nid)
	if pMeta.Width == nil || *pMeta.Width != 8 || pMeta.Height == nil || *pMeta.Height != 5 || pMeta.HasExif {
		t.Fatalf("unexpected PNG meta: %+v", pMeta)
	}

	// Malformed bytes must not panic
	_ = parseImageExif([]byte{0xFF, 0xD8, 0xFF, 0xE1, 0x00, 0x10, 'E', 'x', 'i', 'f', 0, 0, 'I', 'I', 0x2A, 0x00}, nid)
	_ = parseImageExif([]byte{}, nid)
}

func TestHTMLToMarkdownAndDocxTextAndMimePattern(t *testing.T) {
	md := htmlToMarkdown(`<html><head><title>Factura</title><script>alert(1)</script></head><body><h2>Resumen</h2><p>Visitar <a href="https://example.com">Ejemplo</a></p><ul><li>Uno</li><li>Dos</li></ul></body></html>`)
	if strings.Contains(md, "alert(1)") || strings.Contains(md, "<script") {
		t.Fatalf("script tag leaked into markdown: %q", md)
	}
	if !strings.Contains(md, "# Factura") || !strings.Contains(md, "[Ejemplo](https://example.com)") || !strings.Contains(md, "- Uno") {
		t.Fatalf("unexpected markdown output: %q", md)
	}

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, _ := zw.Create("word/document.xml")
	_, _ = w.Write([]byte(`<w:document><w:body><w:p><w:r><w:t>Contrato</w:t></w:r><w:r><w:t>confidencial</w:t></w:r></w:p></w:body></w:document>`))
	_ = zw.Close()

	txt, err := extractDocxText(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil || !strings.Contains(txt, "Contrato") || !strings.Contains(txt, "confidencial") {
		t.Fatalf("extractDocxText failed: txt=%q err=%v", txt, err)
	}

	if !matchMimePattern("application/pdf", "application/pdf", "a.pdf") {
		t.Fatal("expected exact mime match")
	}
	if !matchMimePattern("image/*", "image/png", "photo.png") {
		t.Fatal("expected wildcard mime match")
	}
	if !matchMimePattern("*.pdf", "application/octet-stream", "scan.PDF") {
		t.Fatal("expected extension match")
	}
	if matchMimePattern("image/*", "application/pdf", "doc.pdf") {
		t.Fatal("did not expect mismatch to match")
	}
}

// Keep unused time import safeguard if needed
var _ = time.Second
