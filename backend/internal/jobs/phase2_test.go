package jobs

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/pdfcpu/pdfcpu/pkg/api"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu/model"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu/types"

	"github.com/nexdrive/backend/internal/models"
)

func TestFormatMatrixAndRouting(t *testing.T) {
	resp := BuildConvertFormatsResponse(true, true)
	if !resp.OCREnabled || !resp.GotenbergEnabled {
		t.Fatal("expected OCR and Gotenberg flags to be true")
	}
	if len(resp.Rules) < 30 {
		t.Fatalf("expected comprehensive rules matrix, got %d rules", len(resp.Rules))
	}

	cases := []struct {
		src       string
		tgt       string
		gotenberg bool
		wantOK    bool
		wantEng   ConvertEngine
	}{
		{"heic", "jpg", true, true, EngineImage},
		{"png", "pdf", false, true, EngineImage},
		{"docx", "pdf", true, true, EngineGotenberg},
		{"docx", "pdf", false, false, ""},
		{"docx", "md", false, true, EnginePandoc},
		{"csv", "xlsx", false, true, EngineTabular},
		{"xlsx", "csv", false, true, EngineTabular},
		{"pdf", "webp", false, true, EnginePDFExport},
		{"mp4", "gif", false, true, EngineFFmpeg},
		{"mkv", "mp3", false, true, EngineFFmpeg},
		{"flac", "opus", false, true, EngineFFmpeg},
		{"mp3", "pdf", true, false, ""},
		{"txt", "txt", true, false, ""},
	}

	for _, tc := range cases {
		route, ok := LookupConvertRoute(tc.src, tc.tgt, tc.gotenberg)
		if ok != tc.wantOK {
			t.Fatalf("LookupConvertRoute(%q -> %q, gotenberg=%v) ok=%v, want %v", tc.src, tc.tgt, tc.gotenberg, ok, tc.wantOK)
		}
		if ok && route.Engine != tc.wantEng {
			t.Fatalf("LookupConvertRoute(%q -> %q) engine=%s, want %s", tc.src, tc.tgt, route.Engine, tc.wantEng)
		}
	}

	if got := SourceFormatFromFilename("archive.TAR.GZ"); got != "tar.gz" {
		t.Fatalf("expected tar.gz, got %q", got)
	}
	if got := NormalizeFormat(".JPEG"); got != "jpg" {
		t.Fatalf("expected jpg, got %q", got)
	}
}

func TestMagicByteDetectionAndSpoofRejection(t *testing.T) {
	dir := t.TempDir()

	writeBytes := func(name string, b []byte) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, b, 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}

	pdfPath := writeBytes("doc.pdf", []byte("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n"))
	pngPath := writeBytes("img.png", []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 0x0d})
	jpgPath := writeBytes("img.jpg", []byte{0xFF, 0xD8, 0xFF, 0xE0, 0, 16, 'J', 'F', 'I', 'F'})
	webpPath := writeBytes("img.webp", []byte("RIFF\x24\x00\x00\x00WEBPVP8 "))
	heicPath := writeBytes("img.heic", []byte{0, 0, 0, 24, 'f', 't', 'y', 'p', 'h', 'e', 'i', 'c', 0, 0, 0, 0})
	zipPath := writeBytes("arc.zip", []byte{'P', 'K', 0x03, 0x04, 0x14, 0x00})
	gzPath := writeBytes("arc.tar.gz", []byte{0x1f, 0x8b, 0x08, 0x00})
	sevenZPath := writeBytes("arc.7z", []byte{0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0, 4})
	elfDisguisedPng := writeBytes("evil.png", []byte{0x7f, 'E', 'L', 'F', 2, 1, 1, 0})
	htmlDisguisedPdf := writeBytes("evil.pdf", []byte("<html><body><script>alert(1)</script></body></html>"))
	binDisguisedTxt := writeBytes("evil.txt", []byte{0x00, 0x01, 0x02, 0xff, 0xfe, 0x00})
	validTxt := writeBytes("notes.txt", []byte("Hello NexDrive Phase 2!\n"))

	validPairs := []struct {
		path string
		ext  string
		mime string
	}{
		{pdfPath, "pdf", "application/pdf"},
		{pngPath, "png", "image/png"},
		{jpgPath, "jpg", "image/jpeg"},
		{webpPath, "webp", "image/webp"},
		{heicPath, "heic", "image/heic"},
		{zipPath, "zip", "application/zip"},
		{gzPath, "tar.gz", "application/gzip"},
		{sevenZPath, "7z", "application/x-7z-compressed"},
		{validTxt, "txt", "text/plain"},
	}

	for _, tc := range validPairs {
		gotMime, err := DetectRealMime(tc.path)
		if err != nil {
			t.Fatalf("DetectRealMime(%s): %v", tc.path, err)
		}
		if gotMime != tc.mime {
			t.Fatalf("DetectRealMime(%s) = %q, want %q", tc.path, gotMime, tc.mime)
		}
		if err := ValidateMagicForFormat(tc.path, tc.ext); err != nil {
			t.Fatalf("ValidateMagicForFormat(%s, %s) unexpected error: %v", tc.path, tc.ext, err)
		}
	}

	for _, spoof := range []struct {
		path string
		ext  string
	}{
		{elfDisguisedPng, "png"},
		{htmlDisguisedPdf, "pdf"},
		{zipPath, "pdf"},
		{pngPath, "jpg"},
		{binDisguisedTxt, "txt"},
	} {
		err := ValidateMagicForFormat(spoof.path, spoof.ext)
		if !errors.Is(err, ErrSpoofedMime) {
			t.Fatalf("expected ErrSpoofedMime for %s claimed as %s, got %v", spoof.path, spoof.ext, err)
		}
	}
}

func TestParseFFmpegProgressLine(t *testing.T) {
	if pct, ok := ParseFFmpegProgressLine("frame=120", 10.0); ok || pct != 0 {
		t.Fatalf("expected non-progress line to be ignored, got pct=%d ok=%v", pct, ok)
	}
	if pct, ok := ParseFFmpegProgressLine("out_time_us=0", 10.0); !ok || pct != 0 {
		t.Fatalf("expected 0%%, got pct=%d ok=%v", pct, ok)
	}
	if pct, ok := ParseFFmpegProgressLine("out_time_us=5000000", 10.0); !ok || pct != 49 {
		t.Fatalf("expected 49%%, got pct=%d ok=%v", pct, ok)
	}
	if pct, ok := ParseFFmpegProgressLine("out_time_us=15000000", 10.0); !ok || pct != 99 {
		t.Fatalf("expected clamped 99%%, got pct=%d ok=%v", pct, ok)
	}
	if _, ok := ParseFFmpegProgressLine("out_time_us=5000000", 0); ok {
		t.Fatal("expected zero duration to return ok=false")
	}
}

func TestFFmpegFlagsAndStreamCopy(t *testing.T) {
	t.Setenv("FFMPEG_THREADS", "")
	if got := resolveFFmpegThreads(ConverterConfig{}); got != 2 {
		t.Fatalf("default FFmpeg threads = %d, want 2", got)
	}
	t.Setenv("FFMPEG_THREADS", "3")
	if got := resolveFFmpegThreads(ConverterConfig{}); got != 3 {
		t.Fatalf("env FFmpeg threads = %d, want 3", got)
	}
	if got := resolveFFmpegThreads(ConverterConfig{FFmpegThreads: 4}); got != 4 {
		t.Fatalf("cfg FFmpeg threads = %d, want 4", got)
	}
	t.Setenv("FFMPEG_THREADS", "invalid")
	if got := resolveFFmpegThreads(ConverterConfig{}); got != 2 {
		t.Fatalf("invalid env FFmpeg threads = %d, want 2", got)
	}

	t.Setenv("FFMPEG_X264_PRESET", "")
	if got := resolveX264Preset(); got != "veryfast" {
		t.Fatalf("default preset = %q, want veryfast", got)
	}
	t.Setenv("FFMPEG_X264_PRESET", "superfast")
	mp4Args := videoCodecArgs("mp4", nil)
	if !containsPair(mp4Args, "-preset", "superfast") {
		t.Fatalf("expected superfast preset in mp4 args, got %v", mp4Args)
	}
	t.Setenv("FFMPEG_X264_PRESET", "bogus;rm -rf /")
	mkvArgs := videoCodecArgs("mkv", nil)
	if !containsPair(mkvArgs, "-preset", "veryfast") {
		t.Fatalf("invalid preset must fallback to veryfast, got %v", mkvArgs)
	}

	webmArgs := videoCodecArgs("webm", nil)
	for _, pair := range [][2]string{{"-cpu-used", "4"}, {"-row-mt", "1"}, {"-deadline", "good"}} {
		if !containsPair(webmArgs, pair[0], pair[1]) {
			t.Fatalf("expected %s %s in webm args, got %v", pair[0], pair[1], webmArgs)
		}
	}

	// Video stream copy cases
	h264AAC := mediaProbeInfo{HasVideo: true, VideoCodec: "h264", PixFmt: "yuv420p", HasAudio: true, AudioCodec: "aac"}
	if got, ok := canStreamCopyVideo("mp4", h264AAC, nil); !ok || !reflect.DeepEqual(got, []string{"-c", "copy", "-movflags", "+faststart"}) {
		t.Fatalf("h264+aac -> mp4 copy: got ok=%v args=%v", ok, got)
	}
	removeAudio := true
	if got, ok := canStreamCopyVideo("mp4", h264AAC, &models.ConvertOptions{RemoveAudio: &removeAudio}); !ok || !reflect.DeepEqual(got, []string{"-c:v", "copy", "-an", "-movflags", "+faststart"}) {
		t.Fatalf("h264+aac -> mp4 strip audio copy: got ok=%v args=%v", ok, got)
	}
	res720 := "720p"
	if _, ok := canStreamCopyVideo("mp4", h264AAC, &models.ConvertOptions{Resolution: &res720}); ok {
		t.Fatal("resolution change must disable stream copy")
	}
	crf := 24
	if _, ok := canStreamCopyVideo("mp4", h264AAC, &models.ConvertOptions{CRF: &crf}); ok {
		t.Fatal("CRF override must disable stream copy")
	}
	yuv444 := mediaProbeInfo{HasVideo: true, VideoCodec: "h264", PixFmt: "yuv444p", HasAudio: true, AudioCodec: "aac"}
	if _, ok := canStreamCopyVideo("mp4", yuv444, nil); ok {
		t.Fatal("yuv444p -> mp4 must transcode for browser compatibility")
	}
	vp9Opus := mediaProbeInfo{HasVideo: true, VideoCodec: "vp9", HasAudio: true, AudioCodec: "opus"}
	if _, ok := canStreamCopyVideo("mp4", vp9Opus, nil); ok {
		t.Fatal("vp9+opus -> mp4 must transcode")
	}
	if got, ok := canStreamCopyVideo("webm", vp9Opus, nil); !ok || !reflect.DeepEqual(got, []string{"-c", "copy"}) {
		t.Fatalf("vp9+opus -> webm copy: got ok=%v args=%v", ok, got)
	}

	// Audio extraction stream copy cases
	if got, ok := canStreamCopyAudio("m4a", h264AAC, nil); !ok || !reflect.DeepEqual(got, []string{"-c:a", "copy", "-f", "mp4"}) {
		t.Fatalf("aac -> m4a copy: got ok=%v args=%v", ok, got)
	}
	if got, ok := canStreamCopyAudio("aac", h264AAC, nil); !ok || !reflect.DeepEqual(got, []string{"-c:a", "copy", "-f", "adts"}) {
		t.Fatalf("aac -> aac copy: got ok=%v args=%v", ok, got)
	}
	if _, ok := canStreamCopyAudio("mp3", h264AAC, nil); ok {
		t.Fatal("aac -> mp3 must transcode")
	}
	br := "128k"
	if _, ok := canStreamCopyAudio("m4a", h264AAC, &models.ConvertOptions{Bitrate: &br}); ok {
		t.Fatal("bitrate override must disable audio stream copy")
	}
}

func containsPair(args []string, key, val string) bool {
	for i := 0; i+1 < len(args); i++ {
		if args[i] == key && args[i+1] == val {
			return true
		}
	}
	return false
}

func TestArchiveZipSlipAndBombGuards(t *testing.T) {
	badPaths := []string{
		"../etc/passwd",
		"subdir/../../outside.txt",
		"/abs/path.txt",
		`C:\Windows\System32\cmd.exe`,
		"bad\x00name.txt",
	}
	for _, p := range badPaths {
		if _, err := ValidateArchiveMemberPath(p); !errors.Is(err, ErrArchivePathTraversal) {
			t.Fatalf("expected ErrArchivePathTraversal for %q, got %v", p, err)
		}
	}
	if clean, err := ValidateArchiveMemberPath("folder/sub/file.txt"); err != nil || clean != "folder/sub/file.txt" {
		t.Fatalf("expected clean path, got %q err=%v", clean, err)
	}

	// Bomb checks
	if err := CheckArchiveBombLimits(MaxArchiveEntries+1, 1024, 100, MaxArchiveUncompressedBytes); !errors.Is(err, ErrArchiveTooManyFiles) {
		t.Fatalf("expected ErrArchiveTooManyFiles, got %v", err)
	}
	if err := CheckArchiveBombLimits(10, 200*1024*1024, 100*1024, MaxArchiveUncompressedBytes); !errors.Is(err, ErrArchiveRatioExceeded) {
		t.Fatalf("expected ErrArchiveRatioExceeded, got %v", err)
	}
	if err := CheckArchiveBombLimits(10, 50*1024*1024, 10*1024*1024, 20*1024*1024); !errors.Is(err, ErrArchiveSizeExceeded) {
		t.Fatalf("expected ErrArchiveSizeExceeded, got %v", err)
	}

	dir := t.TempDir()

	// 1. Zip Slip ZIP file
	slipZip := filepath.Join(dir, "slip.zip")
	writeTestZip(t, slipZip, []testZipEntry{
		{name: "../../evil.txt", body: []byte("pwn")},
	})
	if err := ExtractZipSafe(context.Background(), slipZip, filepath.Join(dir, "out1"), 100, 1024*1024); !errors.Is(err, ErrArchivePathTraversal) {
		t.Fatalf("expected ErrArchivePathTraversal from ExtractZipSafe, got %v", err)
	}

	// 2. Zip Symlink
	symZip := filepath.Join(dir, "sym.zip")
	writeTestZip(t, symZip, []testZipEntry{
		{name: "link.txt", body: []byte("/etc/passwd"), mode: os.ModeSymlink | 0o777},
	})
	if err := ExtractZipSafe(context.Background(), symZip, filepath.Join(dir, "out2"), 100, 1024*1024); !errors.Is(err, ErrArchiveSymlink) {
		t.Fatalf("expected ErrArchiveSymlink from ExtractZipSafe, got %v", err)
	}

	// 3. Zip Bomb exceeding maxAllowedBytes
	bombZip := filepath.Join(dir, "bomb.zip")
	writeTestZip(t, bombZip, []testZipEntry{
		{name: "big.bin", body: bytes.Repeat([]byte("A"), 4096)},
	})
	if err := ExtractZipSafe(context.Background(), bombZip, filepath.Join(dir, "out3"), 200, 1024); !errors.Is(err, ErrArchiveSizeExceeded) {
		t.Fatalf("expected ErrArchiveSizeExceeded from ExtractZipSafe, got %v", err)
	}

	// 4. Valid ZIP extraction
	goodZip := filepath.Join(dir, "good.zip")
	writeTestZip(t, goodZip, []testZipEntry{
		{name: "docs/hello.txt", body: []byte("hello world")},
	})
	outGood := filepath.Join(dir, "out4")
	if err := ExtractZipSafe(context.Background(), goodZip, outGood, 512, 1024*1024); err != nil {
		t.Fatalf("ExtractZipSafe valid archive failed: %v", err)
	}
	got, err := os.ReadFile(filepath.Join(outGood, "docs", "hello.txt"))
	if err != nil || string(got) != "hello world" {
		t.Fatalf("unexpected extracted content: %q err=%v", string(got), err)
	}

	// 5. Tar.gz Zip Slip & Symlink
	slipTar := filepath.Join(dir, "slip.tar.gz")
	writeTestTarGz(t, slipTar, "../escape.txt", tar.TypeReg, []byte("bad"))
	if err := ExtractTarSafe(context.Background(), slipTar, filepath.Join(dir, "out5"), true, 100, 1024*1024); !errors.Is(err, ErrArchivePathTraversal) {
		t.Fatalf("expected ErrArchivePathTraversal from ExtractTarSafe, got %v", err)
	}
	symTar := filepath.Join(dir, "sym.tar.gz")
	writeTestTarGz(t, symTar, "link", tar.TypeSymlink, nil)
	if err := ExtractTarSafe(context.Background(), symTar, filepath.Join(dir, "out6"), true, 100, 1024*1024); !errors.Is(err, ErrArchiveSymlink) {
		t.Fatalf("expected ErrArchiveSymlink from ExtractTarSafe, got %v", err)
	}
}

func TestTempDirCleanupAndPdfcpuPureGo(t *testing.T) {
	base := t.TempDir()
	oldDir := filepath.Join(base, uuid.NewString())
	newDir := filepath.Join(base, uuid.NewString())
	if err := os.MkdirAll(oldDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(newDir, 0o700); err != nil {
		t.Fatal(err)
	}
	oldTime := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(oldDir, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}

	removed, err := CleanupTempJobsDir(base, time.Hour)
	if err != nil {
		t.Fatalf("CleanupTempJobsDir: %v", err)
	}
	if removed != 1 {
		t.Fatalf("expected 1 removed dir, got %d", removed)
	}
	if _, err := os.Stat(oldDir); !os.IsNotExist(err) {
		t.Fatal("expected oldDir to be removed")
	}
	if _, err := os.Stat(newDir); err != nil {
		t.Fatal("expected newDir to remain")
	}

	// Pure-Go pdfcpu smoke test: PNG -> PDF -> Watermark -> PageCount
	imgPath := filepath.Join(base, "tiny.png")
	img := image.NewRGBA(image.Rect(0, 0, 16, 16))
	img.Set(0, 0, color.RGBA{R: 255, G: 0, B: 0, A: 255})
	f, err := os.Create(imgPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(f, img); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	_ = f.Close()

	pdfPath := filepath.Join(base, "out.pdf")
	if err := api.ImportImagesFile([]string{imgPath}, pdfPath, pdfcpu.DefaultImportConfig(), model.NewDefaultConfiguration()); err != nil {
		t.Fatalf("pdfcpu ImportImagesFile: %v", err)
	}
	wmPdfPath := filepath.Join(base, "wm.pdf")
	wm, err := api.TextWatermark("CONFIDENTIAL", "", true, false, types.POINTS)
	if err != nil {
		t.Fatal(err)
	}
	wm.Scale = 1.0
	wm.ScaleAbs = true
	if err := api.AddWatermarksFile(pdfPath, wmPdfPath, nil, wm, model.NewDefaultConfiguration()); err != nil {
		t.Fatalf("pdfcpu AddWatermarksFile: %v", err)
	}
	pages, err := api.PageCountFile(wmPdfPath)
	if err != nil || pages != 1 {
		t.Fatalf("expected 1 PDF page, got %d err=%v", pages, err)
	}
	if err := ValidateMagicForFormat(wmPdfPath, "pdf"); err != nil {
		t.Fatalf("generated PDF failed magic check: %v", err)
	}
}

type testZipEntry struct {
	name string
	body []byte
	mode os.FileMode
}

func writeTestZip(t *testing.T, dst string, entries []testZipEntry) {
	t.Helper()
	f, err := os.Create(dst)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	zw := zip.NewWriter(f)
	for _, e := range entries {
		hdr := &zip.FileHeader{
			Name:   e.name,
			Method: zip.Deflate,
		}
		if e.mode != 0 {
			hdr.SetMode(e.mode)
		}
		fw, err := zw.CreateHeader(hdr)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := fw.Write(e.body); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
}

func writeTestTarGz(t *testing.T, dst, name string, typ byte, body []byte) {
	t.Helper()
	f, err := os.Create(dst)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	gw := gzip.NewWriter(f)
	tw := tar.NewWriter(gw)
	hdr := &tar.Header{
		Name:     name,
		Typeflag: typ,
		Mode:     0o644,
		Size:     int64(len(body)),
	}
	if typ == tar.TypeSymlink {
		hdr.Linkname = "/etc/passwd"
	}
	if err := tw.WriteHeader(hdr); err != nil {
		t.Fatal(err)
	}
	if len(body) > 0 && !strings.HasSuffix(name, "/") {
		if _, err := tw.Write(body); err != nil {
			t.Fatal(err)
		}
	}
	_ = tw.Close()
	_ = gw.Close()
}
