package storage

import (
	"archive/zip"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
)

const copyBufSize = 32 * 1024 // 32 KiB fixed buffer for O(1) RAM streaming

var (
	ErrPathEscape     = errors.New("resolved path escapes storage root")
	ErrSizeMismatch   = errors.New("uploaded size does not match expected size")
	ErrInvalidKey     = errors.New("invalid storage key")
	ErrNotRegularFile = errors.New("target is not a regular file")
)

// LocalStorage manages UUID-keyed blobs, temporary upload assemblies, and WebP thumbnails on disk.
type LocalStorage struct {
	storageDir    string
	thumbnailsDir string
	uploadsDir    string
}

// NewLocalStorage ensures root directories exist and returns a LocalStorage manager.
func NewLocalStorage(storageDir, thumbnailsDir, uploadsDir string) (*LocalStorage, error) {
	absStorage, err := filepath.Abs(storageDir)
	if err != nil {
		return nil, fmt.Errorf("abs storage dir: %w", err)
	}
	absThumbs, err := filepath.Abs(thumbnailsDir)
	if err != nil {
		return nil, fmt.Errorf("abs thumbnails dir: %w", err)
	}
	absUploads, err := filepath.Abs(uploadsDir)
	if err != nil {
		return nil, fmt.Errorf("abs uploads dir: %w", err)
	}

	for _, dir := range []string{absStorage, absThumbs, absUploads} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return nil, fmt.Errorf("create storage dir %s: %w", dir, err)
		}
	}

	return &LocalStorage{
		storageDir:    absStorage,
		thumbnailsDir: absThumbs,
		uploadsDir:    absUploads,
	}, nil
}

func (s *LocalStorage) StorageDir() string    { return s.storageDir }
func (s *LocalStorage) ThumbnailsDir() string { return s.thumbnailsDir }
func (s *LocalStorage) UploadsDir() string    { return s.uploadsDir }

// EnsureContained verifies target resolves inside root.
func EnsureContained(root, target string) (string, error) {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	absTarget, err := filepath.Abs(target)
	if err != nil {
		return "", err
	}
	rel, err := filepath.Rel(absRoot, absTarget)
	if err != nil {
		return "", err
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || rel == "." {
		return "", ErrPathEscape
	}
	return absTarget, nil
}

// BlobStorageKey returns the canonical UUID-derived storage key "{space_id}/{node_uuid}/{version_uuid}".
func BlobStorageKey(spaceID, nodeID, versionID uuid.UUID) string {
	return fmt.Sprintf("%s/%s/%s", spaceID.String(), nodeID.String(), versionID.String())
}

// BlobPath returns the safe absolute filesystem path for a version blob.
func (s *LocalStorage) BlobPath(spaceID, nodeID, versionID uuid.UUID) (string, error) {
	// Parse/reformat via uuid.UUID guarantees only hex + hyphens.
	p := filepath.Join(s.storageDir, spaceID.String(), nodeID.String(), versionID.String())
	return EnsureContained(s.storageDir, p)
}

// ResolveStorageKey validates a stored key and resolves its safe disk path.
func (s *LocalStorage) ResolveStorageKey(storageKey string) (string, error) {
	parts := strings.Split(strings.TrimSpace(storageKey), "/")
	if len(parts) != 3 {
		return "", ErrInvalidKey
	}
	spaceID, err := uuid.Parse(parts[0])
	if err != nil {
		return "", ErrInvalidKey
	}
	nodeID, err := uuid.Parse(parts[1])
	if err != nil {
		return "", ErrInvalidKey
	}
	versionID, err := uuid.Parse(parts[2])
	if err != nil {
		return "", ErrInvalidKey
	}
	return s.BlobPath(spaceID, nodeID, versionID)
}

// UploadPath returns the safe temporary upload assembly path "{UPLOADS_DIR}/{upload_id}".
func (s *LocalStorage) UploadPath(uploadID uuid.UUID) (string, error) {
	p := filepath.Join(s.uploadsDir, uploadID.String())
	return EnsureContained(s.uploadsDir, p)
}

// ThumbnailPath returns the safe thumbnail path "{THUMBNAILS_DIR}/{node_uuid}_{version_uuid}.webp".
func (s *LocalStorage) ThumbnailPath(nodeID, versionID uuid.UUID) (string, error) {
	name := fmt.Sprintf("%s_%s.webp", nodeID.String(), versionID.String())
	p := filepath.Join(s.thumbnailsDir, name)
	return EnsureContained(s.thumbnailsDir, p)
}

// CreateUploadFile creates an empty temporary file for chunked assembly.
func (s *LocalStorage) CreateUploadFile(uploadID uuid.UUID) error {
	p, err := s.UploadPath(uploadID)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	return f.Close()
}

// WriteChunk streams a chunk directly to the byte offset via io.NewOffsetWriter with a 32 KiB buffer.
func (s *LocalStorage) WriteChunk(uploadID uuid.UUID, offset int64, r io.Reader, expectedBytes int64) error {
	if offset < 0 || expectedBytes < 0 {
		return ErrSizeMismatch
	}
	p, err := s.UploadPath(uploadID)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()

	ow := io.NewOffsetWriter(f, offset)
	buf := make([]byte, copyBufSize)
	n, err := io.CopyBuffer(ow, io.LimitReader(r, expectedBytes+1), buf)
	if err != nil {
		return err
	}
	if n != expectedBytes {
		return fmt.Errorf("%w: got %d bytes, expected %d", ErrSizeMismatch, n, expectedBytes)
	}
	return f.Sync()
}

// FinalizeUpload verifies total size, computes SHA-256 in O(1) RAM, and moves the file to permanent storage.
func (s *LocalStorage) FinalizeUpload(uploadID, spaceID, nodeID, versionID uuid.UUID, expectedTotalSize int64) (string, error) {
	srcPath, err := s.UploadPath(uploadID)
	if err != nil {
		return "", err
	}
	dstPath, err := s.BlobPath(spaceID, nodeID, versionID)
	if err != nil {
		return "", err
	}

	info, err := os.Stat(srcPath)
	if err != nil {
		return "", err
	}
	if info.Size() != expectedTotalSize {
		return "", fmt.Errorf("%w: assembled file size %d != expected %d", ErrSizeMismatch, info.Size(), expectedTotalSize)
	}

	shaHex, err := HashFileSHA256(srcPath)
	if err != nil {
		return "", err
	}

	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return "", err
	}

	if err := moveFile(srcPath, dstPath); err != nil {
		return "", err
	}
	return shaHex, nil
}

// HashFileSHA256 streams a file through SHA-256 using a fixed 32 KiB buffer.
func HashFileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()

	h := sha256.New()
	buf := make([]byte, copyBufSize)
	if _, err := io.CopyBuffer(h, f, buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// CopyBlob copies an existing version blob to a new destination version blob in O(1) RAM.
func (s *LocalStorage) CopyBlob(srcKey string, dstSpaceID, dstNodeID, dstVersionID uuid.UUID) error {
	srcPath, err := s.ResolveStorageKey(srcKey)
	if err != nil {
		return err
	}
	dstPath, err := s.BlobPath(dstSpaceID, dstNodeID, dstVersionID)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return err
	}
	return copyFileStreaming(srcPath, dstPath)
}

// SaveStream writes an arbitrary reader directly to a new version blob while computing size and SHA-256.
func (s *LocalStorage) SaveStream(spaceID, nodeID, versionID uuid.UUID, r io.Reader) (int64, string, error) {
	dstPath, err := s.BlobPath(spaceID, nodeID, versionID)
	if err != nil {
		return 0, "", err
	}
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return 0, "", err
	}
	f, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return 0, "", err
	}
	defer f.Close()

	h := sha256.New()
	mw := io.MultiWriter(f, h)
	buf := make([]byte, copyBufSize)
	n, err := io.CopyBuffer(mw, r, buf)
	if err != nil {
		_ = os.Remove(dstPath)
		return 0, "", err
	}
	if err := f.Sync(); err != nil {
		_ = os.Remove(dstPath)
		return 0, "", err
	}
	return n, hex.EncodeToString(h.Sum(nil)), nil
}

// DeleteBlob deletes a blob by storage key (ignoring not-exist errors) and prunes empty parent dirs.
func (s *LocalStorage) DeleteBlob(storageKey string) error {
	p, err := s.ResolveStorageKey(storageKey)
	if err != nil {
		return err
	}
	if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	_ = os.Remove(filepath.Dir(p)) // best-effort remove empty node dir
	return nil
}

// DeleteThumbnail removes a thumbnail WebP file if present.
func (s *LocalStorage) DeleteThumbnail(nodeID, versionID uuid.UUID) error {
	p, err := s.ThumbnailPath(nodeID, versionID)
	if err != nil {
		return err
	}
	if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// DeleteUploadFile removes a temporary upload file if present.
func (s *LocalStorage) DeleteUploadFile(uploadID uuid.UUID) error {
	p, err := s.UploadPath(uploadID)
	if err != nil {
		return err
	}
	if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// ServeFileContent streams a file with HTTP Range support and RFC 5987 Content-Disposition.
func ServeFileContent(w http.ResponseWriter, r *http.Request, filePath, filename, mimeType string, modTime time.Time, inline bool) error {
	f, err := os.Open(filePath)
	if err != nil {
		return err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return ErrNotRegularFile
	}

	if mimeType == "" {
		mimeType = "application/octet-stream"
	}
	w.Header().Set("Content-Type", mimeType)
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Disposition", FormatContentDisposition(filename, inline))

	if modTime.IsZero() {
		modTime = info.ModTime()
	}
	http.ServeContent(w, r, filename, modTime, f)
	return nil
}

// FormatContentDisposition formats an RFC 5987 Content-Disposition header safely.
func FormatContentDisposition(filename string, inline bool) string {
	dispType := "attachment"
	if inline {
		dispType = "inline"
	}
	asciiName := sanitizeASCIIFilename(filename)
	encoded := url.PathEscape(filename)
	return fmt.Sprintf(`%s; filename="%s"; filename*=UTF-8''%s`, dispType, asciiName, encoded)
}

func sanitizeASCIIFilename(name string) string {
	var b strings.Builder
	for _, r := range name {
		if r >= 0x20 && r <= 0x7e && r != '"' && r != '\\' && r != ';' {
			b.WriteRune(r)
		} else if r > 0x7e {
			b.WriteByte('_')
		}
	}
	out := strings.TrimSpace(b.String())
	if out == "" {
		return "download"
	}
	return out
}

// ZipEntry describes a single file to stream into a ZIP response.
type ZipEntry struct {
	ArchivePath string
	DiskPath    string
	ModTime     time.Time
}

// StreamZIP writes a ZIP archive directly to w without creating any temporary archive file on disk.
func StreamZIP(w http.ResponseWriter, archiveName string, entries []ZipEntry) error {
	if archiveName == "" {
		archiveName = "nexdrive-archive.zip"
	}
	if !strings.HasSuffix(strings.ToLower(archiveName), ".zip") {
		archiveName += ".zip"
	}

	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", FormatContentDisposition(archiveName, false))
	w.Header().Set("X-Accel-Buffering", "no")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)

	zw := zip.NewWriter(w)
	buf := make([]byte, copyBufSize)
	seen := make(map[string]int)

	for _, entry := range entries {
		arcPath := deduplicateZipPath(entry.ArchivePath, seen)
		if entry.DiskPath == "" {
			// Empty directory entry
			if !strings.HasSuffix(arcPath, "/") {
				arcPath += "/"
			}
			hdr := &zip.FileHeader{
				Name:     arcPath,
				Method:   zip.Store,
				Modified: entry.ModTime,
			}
			if _, err := zw.CreateHeader(hdr); err != nil {
				_ = zw.Close()
				return err
			}
			continue
		}

		f, err := os.Open(entry.DiskPath)
		if err != nil {
			_ = zw.Close()
			return err
		}
		info, statErr := f.Stat()
		if statErr != nil {
			_ = f.Close()
			_ = zw.Close()
			return statErr
		}
		mod := entry.ModTime
		if mod.IsZero() {
			mod = info.ModTime()
		}
		hdr := &zip.FileHeader{
			Name:     arcPath,
			Method:   zip.Deflate,
			Modified: mod,
		}
		fw, err := zw.CreateHeader(hdr)
		if err != nil {
			_ = f.Close()
			_ = zw.Close()
			return err
		}
		if _, err := io.CopyBuffer(fw, f, buf); err != nil {
			_ = f.Close()
			_ = zw.Close()
			return err
		}
		_ = f.Close()
	}

	return zw.Close()
}

func deduplicateZipPath(p string, seen map[string]int) string {
	clean := strings.TrimLeft(filepath.ToSlash(p), "/")
	if clean == "" {
		clean = "file"
	}
	count := seen[clean]
	seen[clean] = count + 1
	if count == 0 {
		return clean
	}
	ext := filepath.Ext(clean)
	stem := strings.TrimSuffix(clean, ext)
	return fmt.Sprintf("%s (%d)%s", stem, count, ext)
}

func moveFile(src, dst string) error {
	if err := os.Rename(src, dst); err == nil {
		return nil
	}
	if err := copyFileStreaming(src, dst); err != nil {
		return err
	}
	return os.Remove(src)
}

func copyFileStreaming(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	defer out.Close()

	buf := make([]byte, copyBufSize)
	if _, err := io.CopyBuffer(out, in, buf); err != nil {
		_ = os.Remove(dst)
		return err
	}
	return out.Sync()
}
