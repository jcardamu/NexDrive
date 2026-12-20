package jobs

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/nexdrive/backend/internal/storage"
)

const jobCopyBufSize = 32 * 1024

var (
	// ErrSpoofedMime indicates file magic bytes do not match the claimed extension/format.
	ErrSpoofedMime = errors.New("file content does not match expected format signature")
	// ErrUnsafePath indicates a path traversal or symlink escape attempt.
	ErrUnsafePath = errors.New("unsafe path outside job workspace")
)

// CreateJobTempDir creates an isolated per-job workspace inside baseDir and returns its path and cleanup function.
func CreateJobTempDir(baseDir string, jobID uuid.UUID) (string, func(), error) {
	if strings.TrimSpace(baseDir) == "" {
		baseDir = "/tmp/nexdrive-jobs"
	}
	absBase, err := filepath.Abs(baseDir)
	if err != nil {
		return "", nil, fmt.Errorf("resolve temp jobs base dir: %w", err)
	}
	if err := os.MkdirAll(absBase, 0o755); err != nil {
		return "", nil, fmt.Errorf("create temp jobs base dir: %w", err)
	}
	jobDir := filepath.Join(absBase, jobID.String())
	if _, err := storage.EnsureContained(absBase, jobDir); err != nil {
		return "", nil, fmt.Errorf("%w: %v", ErrUnsafePath, err)
	}
	if err := os.MkdirAll(jobDir, 0o700); err != nil {
		return "", nil, fmt.Errorf("create job temp dir: %w", err)
	}
	cleanup := func() {
		_ = os.RemoveAll(jobDir)
	}
	return jobDir, cleanup, nil
}

// SafeJobFilePath allocates a UUID-named file path inside jobDir with the given extension.
func SafeJobFilePath(jobDir, ext string) (string, error) {
	cleanExt := sanitizeTempExt(ext)
	target := filepath.Join(jobDir, uuid.NewString()+cleanExt)
	return storage.EnsureContained(jobDir, target)
}

// CopyToJobTempFile streams srcPath into a UUID-named file inside jobDir using O(1) RAM.
func CopyToJobTempFile(srcPath, jobDir, ext string) (string, error) {
	dstPath, err := SafeJobFilePath(jobDir, ext)
	if err != nil {
		return "", err
	}
	in, err := os.Open(srcPath)
	if err != nil {
		return "", fmt.Errorf("open source file: %w", err)
	}
	defer in.Close()

	out, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return "", fmt.Errorf("create temp file: %w", err)
	}
	defer out.Close()

	buf := make([]byte, jobCopyBufSize)
	if _, err := io.CopyBuffer(out, in, buf); err != nil {
		_ = os.Remove(dstPath)
		return "", fmt.Errorf("copy to temp file: %w", err)
	}
	if err := out.Sync(); err != nil {
		_ = os.Remove(dstPath)
		return "", err
	}
	return dstPath, nil
}

func sanitizeTempExt(ext string) string {
	ext = strings.TrimSpace(strings.ToLower(ext))
	if ext == "" {
		return ""
	}
	if !strings.HasPrefix(ext, ".") {
		ext = "." + ext
	}
	var b strings.Builder
	b.WriteByte('.')
	for _, r := range ext[1:] {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '.' {
			b.WriteRune(r)
		}
	}
	out := b.String()
	if out == "." {
		return ""
	}
	return out
}

var (
	lowPrioOnce       sync.Once
	cachedNicePath    string
	cachedIonicePath  string
	heavyExternalBins = map[string]struct{}{
		"ffmpeg":        {},
		"gs":            {},
		"convert":       {},
		"magick":        {},
		"qpdf":          {},
		"7z":            {},
		"pandoc":        {},
		"ocrmypdf":      {},
		"pdftoppm":      {},
		"cwebp":         {},
		"heif-convert":  {},
		"vipsthumbnail": {},
	}
)

func initLowPriorityTools() {
	lowPrioOnce.Do(func() {
		if p, err := exec.LookPath("nice"); err == nil {
			cachedNicePath = p
		}
		if p, err := exec.LookPath("ionice"); err == nil {
			cachedIonicePath = p
		}
	})
}

func isHeavyExternalBin(bin string) bool {
	base := strings.ToLower(filepath.Base(strings.TrimSpace(bin)))
	_, ok := heavyExternalBins[base]
	return ok
}

// wrapLowPriority prefixes heavy external commands with `nice -n 15` and/or `ionice -c 2 -n 7`
// using direct argv exec (never sh -c), with clean fallback when either wrapper is unavailable.
func wrapLowPriority(bin string, args []string) (string, []string) {
	if !isHeavyExternalBin(bin) {
		return bin, args
	}
	initLowPriorityTools()
	return wrapLowPriorityWithPaths(bin, args, cachedNicePath, cachedIonicePath)
}

func wrapLowPriorityWithPaths(bin string, args []string, nicePath, ionicePath string) (string, []string) {
	if !isHeavyExternalBin(bin) {
		return bin, args
	}
	if nicePath == "" && ionicePath == "" {
		return bin, args
	}

	wrapped := make([]string, 0, len(args)+8)
	outBin := bin
	if nicePath != "" {
		outBin = nicePath
		wrapped = append(wrapped, "-n", "15")
		if ionicePath != "" {
			wrapped = append(wrapped, ionicePath, "-c", "2", "-n", "7")
		}
	} else {
		outBin = ionicePath
		wrapped = append(wrapped, "-c", "2", "-n", "7")
	}
	wrapped = append(wrapped, bin)
	wrapped = append(wrapped, args...)
	return outBin, wrapped
}

// RunCommand executes an external binary directly via exec.CommandContext (never sh -c) inside jobDir.
func RunCommand(ctx context.Context, jobDir, bin string, args ...string) (string, error) {
	execBin, execArgs := wrapLowPriority(bin, args)
	cmd := exec.CommandContext(ctx, execBin, execArgs...)
	if jobDir != "" {
		cmd.Dir = jobDir
	}
	var stderr bytes.Buffer
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = strings.TrimSpace(stdout.String())
		}
		if len(msg) > 512 {
			msg = msg[len(msg)-512:]
		}
		if msg != "" {
			return stdout.String(), fmt.Errorf("%s failed: %w (%s)", bin, err, msg)
		}
		return stdout.String(), fmt.Errorf("%s failed: %w", bin, err)
	}
	return stdout.String(), nil
}

// DetectRealMime inspects magic bytes at the start of filePath to identify its true MIME type.
func DetectRealMime(filePath string) (string, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return "", err
	}
	defer f.Close()

	buf := make([]byte, 4096)
	n, err := io.ReadFull(f, buf)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return "", err
	}
	head := buf[:n]
	return DetectMimeFromBytes(head), nil
}

// DetectMimeFromBytes inspects header magic bytes and returns the detected MIME type.
func DetectMimeFromBytes(head []byte) string {
	if len(head) == 0 {
		return "application/octet-stream"
	}

	// PDF: %PDF-
	if bytes.HasPrefix(head, []byte("%PDF-")) {
		return "application/pdf"
	}
	// PNG
	if bytes.HasPrefix(head, []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}) {
		return "image/png"
	}
	// JPEG
	if len(head) >= 3 && head[0] == 0xFF && head[1] == 0xD8 && head[2] == 0xFF {
		return "image/jpeg"
	}
	// GIF
	if bytes.HasPrefix(head, []byte("GIF87a")) || bytes.HasPrefix(head, []byte("GIF89a")) {
		return "image/gif"
	}
	// BMP
	if bytes.HasPrefix(head, []byte("BM")) {
		return "image/bmp"
	}
	// TIFF
	if bytes.HasPrefix(head, []byte{'I', 'I', '*', 0x00}) || bytes.HasPrefix(head, []byte{'M', 'M', 0x00, '*'}) {
		return "image/tiff"
	}
	// ICO / CUR
	if len(head) >= 4 && head[0] == 0x00 && head[1] == 0x00 && (head[2] == 0x01 || head[2] == 0x02) && head[3] == 0x00 {
		return "image/x-icon"
	}
	// RIFF containers: WebP, WAV, AVI
	if len(head) >= 12 && bytes.Equal(head[0:4], []byte("RIFF")) {
		switch string(head[8:12]) {
		case "WEBP":
			return "image/webp"
		case "WAVE":
			return "audio/wav"
		case "AVI ":
			return "video/x-msvideo"
		}
	}
	// ISO Base Media File Format (ftyp): HEIC, HEIF, AVIF, MP4, MOV, M4A
	if len(head) >= 12 && bytes.Equal(head[4:8], []byte("ftyp")) {
		brand := string(head[8:12])
		// Check compatible brands in first 64 bytes as well.
		scanLen := len(head)
		if scanLen > 64 {
			scanLen = 64
		}
		ftypArea := strings.ToLower(string(head[8:scanLen]))
		switch {
		case brand == "avif" || brand == "avis" || strings.Contains(ftypArea, "avif"):
			return "image/avif"
		case brand == "heic" || brand == "heix" || brand == "hevc" || brand == "hevx":
			return "image/heic"
		case brand == "mif1" || brand == "msf1" || brand == "heif" || strings.Contains(ftypArea, "heic") || strings.Contains(ftypArea, "mif1"):
			return "image/heif"
		case brand == "M4A " || brand == "M4B ":
			return "audio/mp4"
		case brand == "qt  ":
			return "video/quicktime"
		default:
			return "video/mp4"
		}
	}
	// Matroska / WebM (EBML)
	if bytes.HasPrefix(head, []byte{0x1A, 0x45, 0xDF, 0xA3}) {
		if bytes.Contains(bytes.ToLower(head), []byte("webm")) {
			return "video/webm"
		}
		return "video/x-matroska"
	}
	// FLV
	if bytes.HasPrefix(head, []byte{'F', 'L', 'V', 0x01}) {
		return "video/x-flv"
	}
	// ASF (WMV / WMA)
	if bytes.HasPrefix(head, []byte{0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11}) {
		return "video/x-ms-wmv"
	}
	// FLAC
	if bytes.HasPrefix(head, []byte("fLaC")) {
		return "audio/flac"
	}
	// Ogg / Opus
	if bytes.HasPrefix(head, []byte("OggS")) {
		if bytes.Contains(head, []byte("OpusHead")) {
			return "audio/opus"
		}
		return "audio/ogg"
	}
	// MP3 (ID3 tag or MPEG sync)
	if bytes.HasPrefix(head, []byte("ID3")) ||
		(len(head) >= 2 && head[0] == 0xFF && (head[1]&0xE0) == 0xE0 && (head[1]&0x06) != 0x00) {
		// Distinguish ADTS AAC (layer == 00) from MP3 (layer != 00)
		return "audio/mpeg"
	}
	// AAC ADTS frame
	if len(head) >= 2 && head[0] == 0xFF && (head[1] == 0xF1 || head[1] == 0xF9) {
		return "audio/aac"
	}
	// 7z
	if bytes.HasPrefix(head, []byte{0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C}) {
		return "application/x-7z-compressed"
	}
	// GZIP
	if bytes.HasPrefix(head, []byte{0x1F, 0x8B}) {
		return "application/gzip"
	}
	// ZIP (also DOCX/XLSX/PPTX/ODT/ODS/ODP/EPUB)
	if bytes.HasPrefix(head, []byte{'P', 'K', 0x03, 0x04}) || bytes.HasPrefix(head, []byte{'P', 'K', 0x05, 0x06}) {
		return "application/zip"
	}
	// TAR ("ustar" at byte 257)
	if len(head) >= 263 && bytes.Equal(head[257:262], []byte("ustar")) {
		return "application/x-tar"
	}
	// Legacy OLE2 Compound Document (.doc, .xls, .ppt)
	if bytes.HasPrefix(head, []byte{0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1}) {
		return "application/x-ole-storage"
	}
	// RTF
	if bytes.HasPrefix(bytes.TrimSpace(head), []byte(`{\rtf`)) {
		return "application/rtf"
	}
	// SVG (XML or inline <svg)
	lower := bytes.ToLower(head)
	if bytes.Contains(lower, []byte("<svg")) && !bytes.Contains(lower, []byte("<html")) {
		return "image/svg+xml"
	}
	// Executables (reject when masquerading as text/media)
	if bytes.HasPrefix(head, []byte{0x7F, 'E', 'L', 'F'}) {
		return "application/x-elf"
	}
	if bytes.HasPrefix(head, []byte("MZ")) {
		return "application/x-msdownload"
	}

	detected := http.DetectContentType(head)
	if strings.HasPrefix(detected, "text/plain") && !utf8.Valid(head) && bytes.IndexByte(head, 0) >= 0 {
		return "application/octet-stream"
	}
	return strings.SplitN(detected, ";", 2)[0]
}

// ValidateMagicForFormat rejects disguised/spoofed payloads where magic bytes do not match expected format ext.
func ValidateMagicForFormat(filePath, ext string) error {
	realMime, err := DetectRealMime(filePath)
	if err != nil {
		return fmt.Errorf("inspect magic bytes: %w", err)
	}
	ext = strings.TrimPrefix(strings.ToLower(strings.TrimSpace(ext)), ".")

	switch ext {
	case "pdf":
		if realMime != "application/pdf" {
			return fmt.Errorf("%w: %w: expected PDF, detected %s", ErrSkipRetry, ErrSpoofedMime, realMime)
		}
	case "png":
		if realMime != "image/png" {
			return fmt.Errorf("%w: %w: expected PNG, detected %s", ErrSkipRetry, ErrSpoofedMime, realMime)
		}
	case "jpg", "jpeg":
		if realMime != "image/jpeg" {
			return fmt.Errorf("%w: %w: expected JPEG, detected %s", ErrSkipRetry, ErrSpoofedMime, realMime)
		}
	case "webp":
		if realMime != "image/webp" {
			return fmt.Errorf("%w: %w: expected WebP, detected %s", ErrSkipRetry, ErrSpoofedMime, realMime)
		}
	case "gif":
		if realMime != "image/gif" {
			return fmt.Errorf("%w: %w: expected GIF, detected %s", ErrSkipRetry, ErrSpoofedMime, realMime)
		}
	case "bmp":
		if realMime != "image/bmp" {
			return fmt.Errorf("%w: %w: expected BMP, detected %s", ErrSkipRetry, ErrSpoofedMime, realMime)
		}
	case "tiff", "tif":
		if realMime != "image/tiff" {
			return fmt.Errorf("%w: %w: expected TIFF, detected %s", ErrSkipRetry, ErrSpoofedMime, realMime)
		}
	case "ico":
		if realMime != "image/x-icon" {
			return fmt.Errorf("%w: %w: expected ICO, detected %s", ErrSkipRetry, ErrSpoofedMime, realMime)
		}
	case "heic", "heif":
		if realMime != "image/heic" && realMime != "image/heif" {
			return fmt.Errorf("%w: %w: expected HEIC/HEIF, detected %s", ErrSkipRetry, ErrSpoofedMime, realMime)
		}
	case "avif":
		if realMime != "image/avif" && realMime != "image/heif" {
			return fmt.Errorf("%w: %w: expected AVIF, detected %s", ErrSkipRetry, ErrSpoofedMime, realMime)
		}
	case "svg":
		if realMime != "image/svg+xml" {
			return fmt.Errorf("%w: %w: expected SVG, detected %s", ErrSkipRetry, ErrSpoofedMime, realMime)
		}
	case "zip", "docx", "xlsx", "pptx", "odt", "ods", "odp", "epub":
		if realMime != "application/zip" {
			return fmt.Errorf("%w: %w: expected ZIP/container for .%s, detected %s", ErrSkipRetry, ErrSpoofedMime, ext, realMime)
		}
	case "tar.gz", "tgz", "gz":
		if realMime != "application/gzip" {
			return fmt.Errorf("%w: %w: expected GZIP for .%s, detected %s", ErrSkipRetry, ErrSpoofedMime, ext, realMime)
		}
	case "tar":
		if realMime != "application/x-tar" {
			return fmt.Errorf("%w: %w: expected TAR, detected %s", ErrSkipRetry, ErrSpoofedMime, realMime)
		}
	case "7z":
		if realMime != "application/x-7z-compressed" {
			return fmt.Errorf("%w: %w: expected 7z, detected %s", ErrSkipRetry, ErrSpoofedMime, realMime)
		}
	case "doc", "xls", "ppt":
		if realMime != "application/x-ole-storage" && realMime != "application/zip" {
			return fmt.Errorf("%w: %w: expected Office binary for .%s, detected %s", ErrSkipRetry, ErrSpoofedMime, ext, realMime)
		}
	case "rtf":
		if realMime != "application/rtf" {
			return fmt.Errorf("%w: %w: expected RTF, detected %s", ErrSkipRetry, ErrSpoofedMime, realMime)
		}
	case "mp4", "m4v", "mov":
		if realMime != "video/mp4" && realMime != "video/quicktime" {
			return fmt.Errorf("%w: %w: expected MP4/MOV container for .%s, detected %s", ErrSkipRetry, ErrSpoofedMime, ext, realMime)
		}
	case "mkv", "webm":
		if realMime != "video/x-matroska" && realMime != "video/webm" {
			return fmt.Errorf("%w: %w: expected Matroska/WebM for .%s, detected %s", ErrSkipRetry, ErrSpoofedMime, ext, realMime)
		}
	case "avi":
		if realMime != "video/x-msvideo" {
			return fmt.Errorf("%w: %w: expected AVI, detected %s", ErrSkipRetry, ErrSpoofedMime, realMime)
		}
	case "flv":
		if realMime != "video/x-flv" {
			return fmt.Errorf("%w: %w: expected FLV, detected %s", ErrSkipRetry, ErrSpoofedMime, realMime)
		}
	case "wmv", "wma":
		if realMime != "video/x-ms-wmv" {
			return fmt.Errorf("%w: %w: expected ASF/WMV/WMA, detected %s", ErrSkipRetry, ErrSpoofedMime, realMime)
		}
	case "wav":
		if realMime != "audio/wav" {
			return fmt.Errorf("%w: %w: expected WAV, detected %s", ErrSkipRetry, ErrSpoofedMime, realMime)
		}
	case "flac":
		if realMime != "audio/flac" {
			return fmt.Errorf("%w: %w: expected FLAC, detected %s", ErrSkipRetry, ErrSpoofedMime, realMime)
		}
	case "ogg", "opus":
		if realMime != "audio/ogg" && realMime != "audio/opus" {
			return fmt.Errorf("%w: %w: expected Ogg/Opus, detected %s", ErrSkipRetry, ErrSpoofedMime, realMime)
		}
	case "mp3", "aac", "m4a":
		if !strings.HasPrefix(realMime, "audio/") && realMime != "video/mp4" {
			return fmt.Errorf("%w: %w: expected audio stream for .%s, detected %s", ErrSkipRetry, ErrSpoofedMime, ext, realMime)
		}
	case "txt", "md", "csv", "tsv", "html", "htm", "rst", "tex":
		if !strings.HasPrefix(realMime, "text/") {
			if realMime == "application/octet-stream" {
				if info, sErr := os.Stat(filePath); sErr == nil && info.Size() == 0 {
					return nil
				}
			}
			return fmt.Errorf("%w: %w: expected text content for .%s, detected %s", ErrSkipRetry, ErrSpoofedMime, ext, realMime)
		}
	}
	return nil
}
