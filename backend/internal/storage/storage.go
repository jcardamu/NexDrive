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
	"unicode"

	"github.com/google/uuid"

	"github.com/nexdrive/backend/internal/security"
)

const copyBufSize = 32 * 1024 // 32 KiB fixed buffer for O(1) RAM streaming

var (
	ErrPathEscape     = errors.New("resolved path escapes storage root")
	ErrSizeMismatch   = errors.New("uploaded size does not match expected size")
	ErrInvalidKey     = errors.New("invalid storage key")
	ErrNotRegularFile = errors.New("target is not a regular file")
)

// LocalStorage manages POSIX-organized files, archived versions, trashed blobs, upload assemblies, and thumbnails on disk.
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

// EnsureContained verifies target resolves strictly inside root.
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

// SanitizeSpaceSegment normalizes a space root directory name (email or slug) safely.
func SanitizeSpaceSegment(raw string) string {
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	var b strings.Builder
	for _, r := range trimmed {
		switch {
		case r == '/' || r == '\\' || r == '\x00' || unicode.IsControl(r):
			b.WriteByte('_')
		default:
			b.WriteRune(r)
		}
	}
	out := strings.Trim(b.String(), ". ")
	if out == "" || out == "." || out == ".." {
		return "space"
	}
	return out
}

// SanitizeArchiveFilename normalizes a filename suffix used inside .versions/ or .trash/.
func SanitizeArchiveFilename(name string) string {
	trimmed := strings.TrimSpace(name)
	var b strings.Builder
	for _, r := range trimmed {
		switch {
		case r == '/' || r == '\\' || r == '\x00' || unicode.IsControl(r):
			b.WriteByte('_')
		default:
			b.WriteRune(r)
		}
	}
	out := strings.TrimSpace(b.String())
	if out == "" || out == "." || out == ".." {
		out = "file"
	}
	// Keep plenty of headroom under Linux 255-byte filename limit after v<num>_<uuid>_ prefix.
	if len(out) > 120 {
		ext := filepath.Ext(out)
		if len(ext) > 20 {
			ext = ""
		}
		stem := strings.TrimSuffix(out, ext)
		maxStem := 120 - len(ext)
		if maxStem < 1 {
			maxStem = 120
			ext = ""
		}
		// Truncate safely on rune boundary.
		runes := []rune(stem)
		for len(string(runes)) > maxStem && len(runes) > 1 {
			runes = runes[:len(runes)-1]
		}
		out = string(runes) + ext
	}
	return out
}

// SpaceRootKey returns "users/<safe_email>" for personal spaces or "spaces/<safe_slug>" for shared spaces.
func SpaceRootKey(spaceType, ownerEmail, spaceSlug string) string {
	if spaceType == "personal" {
		return "users/" + SanitizeSpaceSegment(ownerEmail)
	}
	return "spaces/" + SanitizeSpaceSegment(spaceSlug)
}

// ActiveNodeStorageKey builds and validates a human-readable relative key under spaceRoot.
func ActiveNodeStorageKey(spaceRoot string, pathSegments []string) (string, error) {
	rootSegs, err := splitValidateKeySegments(spaceRoot)
	if err != nil || len(rootSegs) != 2 || (rootSegs[0] != "users" && rootSegs[0] != "spaces") {
		return "", fmt.Errorf("%w: invalid space root %q", ErrInvalidKey, spaceRoot)
	}
	if len(pathSegments) == 0 {
		return "", fmt.Errorf("%w: empty path segments", ErrInvalidKey)
	}
	all := make([]string, 0, len(rootSegs)+len(pathSegments))
	all = append(all, rootSegs...)
	for _, seg := range pathSegments {
		if !isSafePathSegment(seg) {
			return "", fmt.Errorf("%w: unsafe segment %q", ErrInvalidKey, seg)
		}
		all = append(all, seg)
	}
	return strings.Join(all, "/"), nil
}

// ArchivedVersionStorageKey returns ".versions/{space_id}/{node_id}/v{num}_{version_id}_{filename}".
func ArchivedVersionStorageKey(spaceID, nodeID, versionID uuid.UUID, versionNumber int, filename string) string {
	return fmt.Sprintf(".versions/%s/%s/v%d_%s_%s",
		spaceID.String(), nodeID.String(), versionNumber, versionID.String(), SanitizeArchiveFilename(filename))
}

// TrashedBlobStorageKey returns ".trash/{space_id}/{node_id}/{version_id}_{filename}".
func TrashedBlobStorageKey(spaceID, nodeID, versionID uuid.UUID, filename string) string {
	return fmt.Sprintf(".trash/%s/%s/%s_%s",
		spaceID.String(), nodeID.String(), versionID.String(), SanitizeArchiveFilename(filename))
}

// TemplateStorageKey returns ".templates/{user_id}/{template_id}.{ext}".
func TemplateStorageKey(userID, templateID uuid.UUID, ext string) string {
	cleanExt := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(ext), "."))
	if cleanExt == "" {
		cleanExt = "docx"
	}
	return fmt.Sprintf(".templates/%s/%s.%s", userID.String(), templateID.String(), cleanExt)
}

// BlobStorageKey returns the legacy UUID-derived storage key "{space_id}/{node_uuid}/{version_uuid}".
func BlobStorageKey(spaceID, nodeID, versionID uuid.UUID) string {
	return fmt.Sprintf("%s/%s/%s", spaceID.String(), nodeID.String(), versionID.String())
}

// IsLegacyUUIDKey reports whether storageKey has the legacy "{space_uuid}/{node_uuid}/{version_uuid}" format.
func IsLegacyUUIDKey(storageKey string) bool {
	parts := strings.Split(strings.TrimSpace(storageKey), "/")
	if len(parts) != 3 {
		return false
	}
	for _, p := range parts {
		if _, err := uuid.Parse(p); err != nil {
			return false
		}
	}
	return true
}

// IsManagedInternalKey reports whether storageKey resides in .versions/, .trash/, .templates/, or legacy UUID trees
// where empty parent directories should be pruned automatically when blobs are moved/deleted.
func IsManagedInternalKey(storageKey string) bool {
	k := strings.TrimSpace(storageKey)
	return strings.HasPrefix(k, ".versions/") || strings.HasPrefix(k, ".trash/") || strings.HasPrefix(k, ".templates/") || IsLegacyUUIDKey(k)
}

func isSafePathSegment(seg string) bool {
	if seg == "" || seg == "." || seg == ".." {
		return false
	}
	if strings.ContainsAny(seg, "/\\\x00") {
		return false
	}
	for _, r := range seg {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

func splitValidateKeySegments(relKey string) ([]string, error) {
	trimmed := strings.TrimSpace(relKey)
	if trimmed == "" || strings.HasPrefix(trimmed, "/") || strings.HasSuffix(trimmed, "/") {
		return nil, ErrInvalidKey
	}
	if strings.ContainsAny(trimmed, "\\\x00") {
		return nil, ErrInvalidKey
	}
	parts := strings.Split(trimmed, "/")
	for _, p := range parts {
		if !isSafePathSegment(p) {
			return nil, ErrInvalidKey
		}
	}
	return parts, nil
}

// BlobPath returns the safe absolute filesystem path for a legacy UUID version blob.
func (s *LocalStorage) BlobPath(spaceID, nodeID, versionID uuid.UUID) (string, error) {
	p := filepath.Join(s.storageDir, spaceID.String(), nodeID.String(), versionID.String())
	return EnsureContained(s.storageDir, p)
}

// ResolveStorageKey validates a stored key (POSIX active path, .versions, .trash, or legacy UUID)
// and resolves its safe absolute disk path inside storageDir.
func (s *LocalStorage) ResolveStorageKey(storageKey string) (string, error) {
	parts, err := splitValidateKeySegments(storageKey)
	if err != nil || len(parts) < 3 {
		return "", ErrInvalidKey
	}

	switch parts[0] {
	case "users", "spaces", ".versions", ".trash", ".templates":
		// Valid managed root namespace.
	default:
		if !IsLegacyUUIDKey(storageKey) {
			return "", ErrInvalidKey
		}
	}

	fullParts := append([]string{s.storageDir}, parts...)
	p := filepath.Join(fullParts...)
	return EnsureContained(s.storageDir, p)
}

// ResolveDirKey validates a directory key (e.g. "users/<email>" or "users/<email>/Folder") inside storageDir.
func (s *LocalStorage) ResolveDirKey(relKey string) (string, error) {
	parts, err := splitValidateKeySegments(relKey)
	if err != nil || len(parts) < 2 {
		return "", ErrInvalidKey
	}
	switch parts[0] {
	case "users", "spaces", ".versions", ".trash", ".templates":
	default:
		return "", ErrInvalidKey
	}
	fullParts := append([]string{s.storageDir}, parts...)
	p := filepath.Join(fullParts...)
	return EnsureContained(s.storageDir, p)
}

// EnsureDir creates a directory on disk corresponding to a relative folder key (e.g. "users/a@b/Docs").
func (s *LocalStorage) EnsureDir(relKey string) error {
	p, err := s.ResolveDirKey(relKey)
	if err != nil {
		return err
	}
	return os.MkdirAll(p, 0o755)
}

// RemoveEmptyDir removes an empty directory at relKey (never removing a top-level space root like "users/<email>").
func (s *LocalStorage) RemoveEmptyDir(relKey string) error {
	parts, err := splitValidateKeySegments(relKey)
	if err != nil || len(parts) < 3 {
		return nil
	}
	p, err := s.ResolveDirKey(relKey)
	if err != nil {
		return err
	}
	err = os.Remove(p)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil // non-empty directories are intentionally left untouched
	}
	return nil
}

// DeleteSpaceDir removes empty/owned directories for a deleted shared space or user.
func (s *LocalStorage) DeleteSpaceDir(spaceRoot string, spaceID uuid.UUID) {
	if p, err := s.ResolveDirKey(spaceRoot); err == nil {
		_ = os.RemoveAll(p)
	}
	if p, err := s.ResolveDirKey(".versions/" + spaceID.String()); err == nil {
		_ = os.RemoveAll(p)
	}
	if p, err := s.ResolveDirKey(".trash/" + spaceID.String()); err == nil {
		_ = os.RemoveAll(p)
	}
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

// FinalizeUpload verifies total size, computes SHA-256 in O(1) RAM, and moves the file to legacy UUID storage.
func (s *LocalStorage) FinalizeUpload(uploadID, spaceID, nodeID, versionID uuid.UUID, expectedTotalSize int64) (string, error) {
	return s.FinalizeUploadToKey(uploadID, BlobStorageKey(spaceID, nodeID, versionID), expectedTotalSize)
}

// FinalizeUploadToKey verifies total size, computes SHA-256 in O(1) RAM, and moves the file to dstKey.
func (s *LocalStorage) FinalizeUploadToKey(uploadID uuid.UUID, dstKey string, expectedTotalSize int64) (string, error) {
	srcPath, err := s.UploadPath(uploadID)
	if err != nil {
		return "", err
	}
	dstPath, err := s.ResolveStorageKey(dstKey)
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

// MoveBlob moves a stored blob from srcKey to dstKey cleanly.
func (s *LocalStorage) MoveBlob(srcKey, dstKey string) error {
	if srcKey == dstKey {
		return nil
	}
	srcPath, err := s.ResolveStorageKey(srcKey)
	if err != nil {
		return err
	}
	dstPath, err := s.ResolveStorageKey(dstKey)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return err
	}
	if err := moveFile(srcPath, dstPath); err != nil {
		return err
	}
	if IsManagedInternalKey(srcKey) {
		s.pruneManagedParents(srcPath)
	}
	return nil
}

// CopyBlob copies an existing version blob to a new legacy UUID destination version blob in O(1) RAM.
func (s *LocalStorage) CopyBlob(srcKey string, dstSpaceID, dstNodeID, dstVersionID uuid.UUID) error {
	return s.CopyBlobToKey(srcKey, BlobStorageKey(dstSpaceID, dstNodeID, dstVersionID))
}

// CopyBlobToKey copies an existing version blob at srcKey to dstKey in O(1) RAM.
func (s *LocalStorage) CopyBlobToKey(srcKey, dstKey string) error {
	srcPath, err := s.ResolveStorageKey(srcKey)
	if err != nil {
		return err
	}
	dstPath, err := s.ResolveStorageKey(dstKey)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return err
	}
	return copyFileStreaming(srcPath, dstPath)
}

// SaveStream writes an arbitrary reader directly to a new legacy UUID version blob while computing size and SHA-256.
func (s *LocalStorage) SaveStream(spaceID, nodeID, versionID uuid.UUID, r io.Reader) (int64, string, error) {
	return s.SaveStreamToKey(BlobStorageKey(spaceID, nodeID, versionID), r)
}

// SaveStreamToKey writes an arbitrary reader directly to dstKey while computing size and SHA-256.
func (s *LocalStorage) SaveStreamToKey(dstKey string, r io.Reader) (int64, string, error) {
	dstPath, err := s.ResolveStorageKey(dstKey)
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

// DeleteBlob deletes a blob by storage key (ignoring not-exist errors) and prunes empty managed parent dirs.
func (s *LocalStorage) DeleteBlob(storageKey string) error {
	p, err := s.ResolveStorageKey(storageKey)
	if err != nil {
		return err
	}
	if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if IsManagedInternalKey(storageKey) {
		s.pruneManagedParents(p)
	}
	return nil
}

func (s *LocalStorage) pruneManagedParents(filePath string) {
	dir := filepath.Dir(filePath)
	// Prune at most 2 levels (.versions/<space>/<node> or .trash/<space>/<node> or legacy <space>/<node>)
	for i := 0; i < 2; i++ {
		if dir == s.storageDir || !strings.HasPrefix(dir, s.storageDir+string(filepath.Separator)) {
			break
		}
		if err := os.Remove(dir); err != nil {
			break
		}
		dir = filepath.Dir(dir)
	}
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
	effectiveInline := security.ApplySafeFileHeaders(w, filename, mimeType, inline)
	w.Header().Set("Content-Type", mimeType)
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Content-Disposition", FormatContentDisposition(filename, effectiveInline))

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
