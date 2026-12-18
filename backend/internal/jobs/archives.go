package jobs

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/nexdrive/backend/internal/storage"
)

const (
	MaxArchiveEntries           = 10000
	MaxArchiveUncompressedBytes = int64(2) * 1024 * 1024 * 1024 // 2 GiB
	ArchiveRatioThresholdBytes  = int64(10) * 1024 * 1024       // 10 MiB
	MaxArchiveCompressionRatio  = int64(100)
)

var (
	ErrArchivePathTraversal = errors.New("ARCHIVE_PATH_TRAVERSAL: unsafe archive member path")
	ErrArchiveSymlink       = errors.New("ARCHIVE_SYMLINK_FORBIDDEN: symlinks and hardlinks are not allowed in archives")
	ErrArchiveTooManyFiles  = errors.New("ARCHIVE_TOO_MANY_ENTRIES: archive exceeds maximum entry limit")
	ErrArchiveSizeExceeded  = errors.New("ARCHIVE_SIZE_EXCEEDED: archive exceeds maximum allowed uncompressed size")
	ErrArchiveRatioExceeded = errors.New("ARCHIVE_RATIO_EXCEEDED: archive compression ratio exceeds safety threshold")
)

type ArchiveCompressPayload struct {
	NodeIDs        []uuid.UUID `json:"node_ids"`
	Format         string      `json:"format"`
	OutputName     string      `json:"output_name"`
	TargetSpaceID  *uuid.UUID  `json:"target_space_id,omitempty"`
	TargetParentID *uuid.UUID  `json:"target_parent_id,omitempty"`
}

type ArchiveExtractPayload struct {
	NodeID         uuid.UUID  `json:"node_id"`
	Mode           string     `json:"mode"`
	FolderName     *string    `json:"folder_name,omitempty"`
	TargetSpaceID  *uuid.UUID `json:"target_space_id,omitempty"`
	TargetParentID *uuid.UUID `json:"target_parent_id,omitempty"`
}

type ArchiveCompressProcessor struct {
	Deps ProcessorDeps
}

func (p *ArchiveCompressProcessor) Type() string { return "archive.compress" }

func (p *ArchiveCompressProcessor) Descriptor() ProcessorDescriptor {
	return ProcessorDescriptor{
		Type:               p.Type(),
		Name:               "Archive Compress",
		Description:        "Compress files and folders into .zip or .tar.gz archives",
		SupportedMimeTypes: []string{"*/*"},
		Enabled:            true,
	}
}

type archiveSourceEntry struct {
	ArchivePath string
	DiskPath    string
	IsFolder    bool
	ModTime     time.Time
	SizeBytes   int64
}

func (p *ArchiveCompressProcessor) Process(ctx context.Context, req ProcessRequest) (ProcessResult, error) {
	var payload ArchiveCompressPayload
	if err := json.Unmarshal(req.Payload, &payload); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: invalid payload: %v", ErrSkipRetry, err)
	}
	if len(payload.NodeIDs) == 0 {
		return ProcessResult{}, fmt.Errorf("%w: node_ids is required", ErrSkipRetry)
	}
	format := strings.ToLower(strings.TrimSpace(payload.Format))
	if format == "" {
		format = "zip"
	}
	if format != "zip" && format != "tar.gz" {
		return ProcessResult{}, fmt.Errorf("%w: unsupported archive format %q", ErrSkipRetry, payload.Format)
	}
	outName := strings.TrimSpace(payload.OutputName)
	if outName == "" {
		outName = "archive." + format
	}
	if format == "zip" && !strings.HasSuffix(strings.ToLower(outName), ".zip") {
		outName += ".zip"
	}
	if format == "tar.gz" && !strings.HasSuffix(strings.ToLower(outName), ".tar.gz") && !strings.HasSuffix(strings.ToLower(outName), ".tgz") {
		outName += ".tar.gz"
	}

	_ = req.Report(ctx, 5)

	var defaultSpaceID uuid.UUID
	var defaultParentID *uuid.UUID
	var entries []archiveSourceEntry
	seenRoots := make(map[string]int)

	for i, nid := range payload.NodeIDs {
		capab, root, err := p.Deps.Perm.CheckNode(ctx, req.UserID, nid)
		if err != nil {
			return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
		}
		if !capab.CanRead || root.TrashedAt != nil {
			return ProcessResult{}, fmt.Errorf("%w: cannot read input node %s", ErrSkipRetry, nid)
		}
		if i == 0 {
			defaultSpaceID = root.SpaceID
			defaultParentID = root.ParentID
		}
		rootName := deduplicateArchiveName(root.Name, seenRoots)
		if err := p.collectSubtreeEntries(ctx, root.ID, rootName, &entries); err != nil {
			return ProcessResult{}, err
		}
	}

	targetSpaceID := defaultSpaceID
	targetParentID := defaultParentID
	if payload.TargetSpaceID != nil {
		targetSpaceID = *payload.TargetSpaceID
		targetParentID = payload.TargetParentID
	}
	if err := p.Deps.checkTargetWriteAccess(ctx, req.UserID, targetSpaceID, targetParentID); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	jobDir, cleanup, err := CreateJobTempDir(p.Deps.TempJobsDir, req.JobID)
	if err != nil {
		return ProcessResult{}, err
	}
	defer cleanup()

	tmpExt := ".zip"
	if format == "tar.gz" {
		tmpExt = ".tar.gz"
	}
	tmpArchivePath, err := SafeJobFilePath(jobDir, tmpExt)
	if err != nil {
		return ProcessResult{}, err
	}

	_ = req.Report(ctx, 20)
	if format == "zip" {
		err = writeZipArchive(ctx, tmpArchivePath, entries, req.Report)
	} else {
		err = writeTarGzArchive(ctx, tmpArchivePath, entries, req.Report)
	}
	if err != nil {
		return ProcessResult{}, err
	}

	_ = req.Report(ctx, 90)
	saved, err := p.Deps.SaveProcessedFromFile(ctx, req.UserID, targetSpaceID, targetParentID, outName, tmpArchivePath)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	return ProcessResult{
		OutputNodeID: &saved.NodeID,
		ResultJSON: map[string]any{
			"output_node_id": saved.NodeID.String(),
			"space_id":       saved.SpaceID.String(),
			"parent_id":      uuidPtrString(saved.ParentID),
			"output_name":    saved.Name,
			"output_size":    saved.SizeBytes,
			"entry_count":    len(entries),
		},
	}, nil
}

func (p *ArchiveCompressProcessor) collectSubtreeEntries(ctx context.Context, rootID uuid.UUID, rootName string, out *[]archiveSourceEntry) error {
	rows, err := p.Deps.Pool.Query(ctx, `
		WITH RECURSIVE tree AS (
			SELECT id, parent_id, name, is_folder, size_bytes, updated_at, current_version_id,
			       $2::text AS rel_path
			FROM nodes
			WHERE id = $1 AND trashed_at IS NULL
			UNION ALL
			SELECT c.id, c.parent_id, c.name, c.is_folder, c.size_bytes, c.updated_at, c.current_version_id,
			       t.rel_path || '/' || c.name AS rel_path
			FROM nodes c
			JOIN tree t ON c.parent_id = t.id
			WHERE c.trashed_at IS NULL
		)
		SELECT t.is_folder, t.rel_path, t.size_bytes, t.updated_at, nv.storage_key
		FROM tree t
		LEFT JOIN node_versions nv ON nv.id = t.current_version_id
		ORDER BY t.rel_path ASC
	`, rootID, rootName)
	if err != nil {
		return err
	}
	defer rows.Close()

	for rows.Next() {
		var isFolder bool
		var relPath string
		var sizeBytes int64
		var modTime time.Time
		var storageKey *string
		if err := rows.Scan(&isFolder, &relPath, &sizeBytes, &modTime, &storageKey); err != nil {
			return err
		}
		if isFolder {
			*out = append(*out, archiveSourceEntry{
				ArchivePath: relPath,
				IsFolder:    true,
				ModTime:     modTime,
			})
			continue
		}
		if storageKey == nil {
			continue
		}
		diskPath, err := p.Deps.Storage.ResolveStorageKey(*storageKey)
		if err != nil {
			return err
		}
		*out = append(*out, archiveSourceEntry{
			ArchivePath: relPath,
			DiskPath:    diskPath,
			IsFolder:    false,
			ModTime:     modTime,
			SizeBytes:   sizeBytes,
		})
	}
	return rows.Err()
}

func deduplicateArchiveName(name string, seen map[string]int) string {
	clean := strings.TrimSpace(name)
	if clean == "" {
		clean = "item"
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

func writeZipArchive(ctx context.Context, dstPath string, entries []archiveSourceEntry, report ProgressReporter) error {
	out, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer out.Close()

	zw := zip.NewWriter(out)
	buf := make([]byte, jobCopyBufSize)
	total := len(entries)
	lastPct := 20

	for idx, e := range entries {
		if ctx.Err() != nil {
			_ = zw.Close()
			return ctx.Err()
		}
		arcPath := strings.TrimLeft(filepath.ToSlash(e.ArchivePath), "/")
		if e.IsFolder {
			if !strings.HasSuffix(arcPath, "/") {
				arcPath += "/"
			}
			if _, err := zw.CreateHeader(&zip.FileHeader{
				Name:     arcPath,
				Method:   zip.Store,
				Modified: e.ModTime,
			}); err != nil {
				_ = zw.Close()
				return err
			}
		} else {
			f, err := os.Open(e.DiskPath)
			if err != nil {
				_ = zw.Close()
				return err
			}
			hdr := &zip.FileHeader{
				Name:     arcPath,
				Method:   zip.Deflate,
				Modified: e.ModTime,
			}
			fw, err := zw.CreateHeader(hdr)
			if err != nil {
				_ = f.Close()
				_ = zw.Close()
				return err
			}
			_, copyErr := io.CopyBuffer(fw, f, buf)
			_ = f.Close()
			if copyErr != nil {
				_ = zw.Close()
				return copyErr
			}
		}
		if report != nil && total > 0 {
			pct := 20 + ((idx+1)*65)/total
			if pct >= lastPct+5 {
				lastPct = pct
				_ = report(ctx, pct)
			}
		}
	}
	if err := zw.Close(); err != nil {
		return err
	}
	return out.Sync()
}

func writeTarGzArchive(ctx context.Context, dstPath string, entries []archiveSourceEntry, report ProgressReporter) error {
	out, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer out.Close()

	gw := gzip.NewWriter(out)
	tw := tar.NewWriter(gw)
	buf := make([]byte, jobCopyBufSize)
	total := len(entries)
	lastPct := 20

	for idx, e := range entries {
		if ctx.Err() != nil {
			_ = tw.Close()
			_ = gw.Close()
			return ctx.Err()
		}
		arcPath := strings.TrimLeft(filepath.ToSlash(e.ArchivePath), "/")
		if e.IsFolder {
			if !strings.HasSuffix(arcPath, "/") {
				arcPath += "/"
			}
			if err := tw.WriteHeader(&tar.Header{
				Name:     arcPath,
				Mode:     0o755,
				Typeflag: tar.TypeDir,
				ModTime:  e.ModTime,
			}); err != nil {
				_ = tw.Close()
				_ = gw.Close()
				return err
			}
		} else {
			f, err := os.Open(e.DiskPath)
			if err != nil {
				_ = tw.Close()
				_ = gw.Close()
				return err
			}
			info, err := f.Stat()
			if err != nil {
				_ = f.Close()
				_ = tw.Close()
				_ = gw.Close()
				return err
			}
			hdr := &tar.Header{
				Name:     arcPath,
				Size:     info.Size(),
				Mode:     0o644,
				Typeflag: tar.TypeReg,
				ModTime:  e.ModTime,
			}
			if err := tw.WriteHeader(hdr); err != nil {
				_ = f.Close()
				_ = tw.Close()
				_ = gw.Close()
				return err
			}
			_, copyErr := io.CopyBuffer(tw, f, buf)
			_ = f.Close()
			if copyErr != nil {
				_ = tw.Close()
				_ = gw.Close()
				return copyErr
			}
		}
		if report != nil && total > 0 {
			pct := 20 + ((idx+1)*65)/total
			if pct >= lastPct+5 {
				lastPct = pct
				_ = report(ctx, pct)
			}
		}
	}
	if err := tw.Close(); err != nil {
		_ = gw.Close()
		return err
	}
	if err := gw.Close(); err != nil {
		return err
	}
	return out.Sync()
}

type ArchiveExtractProcessor struct {
	Deps ProcessorDeps
}

func (p *ArchiveExtractProcessor) Type() string { return "archive.extract" }

func (p *ArchiveExtractProcessor) Descriptor() ProcessorDescriptor {
	return ProcessorDescriptor{
		Type:        p.Type(),
		Name:        "Archive Extract",
		Description: "Extract .zip, .tar.gz, .tar, and .7z archives with Zip Slip and Zip Bomb protection",
		SupportedMimeTypes: []string{
			"application/zip",
			"application/gzip",
			"application/x-gzip",
			"application/x-tar",
			"application/x-7z-compressed",
		},
		Enabled: true,
	}
}

func (p *ArchiveExtractProcessor) Process(ctx context.Context, req ProcessRequest) (ProcessResult, error) {
	var payload ArchiveExtractPayload
	if err := json.Unmarshal(req.Payload, &payload); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: invalid payload: %v", ErrSkipRetry, err)
	}
	nodeID := payload.NodeID
	if nodeID == uuid.Nil && req.InputNodeID != nil {
		nodeID = *req.InputNodeID
	}
	if nodeID == uuid.Nil {
		return ProcessResult{}, fmt.Errorf("%w: node_id is required", ErrSkipRetry)
	}
	mode := strings.ToLower(strings.TrimSpace(payload.Mode))
	if mode == "" {
		mode = "new_folder"
	}
	if mode != "here" && mode != "new_folder" && mode != "target_folder" {
		return ProcessResult{}, fmt.Errorf("%w: invalid extraction mode %q", ErrSkipRetry, mode)
	}

	_ = req.Report(ctx, 5)
	node, diskPath, err := p.Deps.GetReadableNodePath(ctx, req.UserID, nodeID)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	archiveFormat := detectArchiveFormatFromName(node.Name)
	if archiveFormat == "" {
		return ProcessResult{}, fmt.Errorf("%w: unsupported archive extension for %q", ErrSkipRetry, node.Name)
	}
	if err := ValidateMagicForFormat(diskPath, archiveFormat); err != nil {
		return ProcessResult{}, err
	}

	targetSpaceID := node.SpaceID
	targetParentID := node.ParentID
	if mode == "target_folder" {
		if payload.TargetSpaceID == nil {
			return ProcessResult{}, fmt.Errorf("%w: target_space_id is required for target_folder mode", ErrSkipRetry)
		}
		targetSpaceID = *payload.TargetSpaceID
		targetParentID = payload.TargetParentID
	}
	if err := p.Deps.checkTargetWriteAccess(ctx, req.UserID, targetSpaceID, targetParentID); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	maxBytes := p.computeRemainingQuotaLimit(ctx, req.UserID, targetSpaceID)
	info, err := os.Stat(diskPath)
	if err != nil {
		return ProcessResult{}, err
	}

	jobDir, cleanup, err := CreateJobTempDir(p.Deps.TempJobsDir, req.JobID)
	if err != nil {
		return ProcessResult{}, err
	}
	defer cleanup()

	extractDir := filepath.Join(jobDir, "extracted")
	if err := os.MkdirAll(extractDir, 0o700); err != nil {
		return ProcessResult{}, err
	}

	_ = req.Report(ctx, 15)
	switch archiveFormat {
	case "zip":
		err = ExtractZipSafe(ctx, diskPath, extractDir, info.Size(), maxBytes)
	case "tar":
		err = ExtractTarSafe(ctx, diskPath, extractDir, false, info.Size(), maxBytes)
	case "tar.gz":
		err = ExtractTarSafe(ctx, diskPath, extractDir, true, info.Size(), maxBytes)
	case "7z":
		err = Extract7zSafe(ctx, jobDir, diskPath, extractDir, info.Size(), maxBytes)
	}
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	_ = req.Report(ctx, 60)

	var createdFolderID *uuid.UUID
	destParentID := targetParentID
	if mode == "new_folder" {
		folderName := stripArchiveExtension(node.Name)
		if payload.FolderName != nil && strings.TrimSpace(*payload.FolderName) != "" {
			folderName = strings.TrimSpace(*payload.FolderName)
		}
		fid, err := p.Deps.CreateProcessedFolder(ctx, req.UserID, targetSpaceID, targetParentID, folderName)
		if err != nil {
			return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
		}
		createdFolderID = &fid
		destParentID = &fid
	}

	extractedCount, firstNodeID, err := p.importExtractedTree(ctx, req.UserID, targetSpaceID, destParentID, extractDir, req.Report)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	outID := createdFolderID
	if outID == nil {
		outID = firstNodeID
	}

	resMap := map[string]any{
		"space_id":        targetSpaceID.String(),
		"parent_id":       uuidPtrString(destParentID),
		"extracted_count": extractedCount,
	}
	if createdFolderID != nil {
		resMap["folder_id"] = createdFolderID.String()
	}
	if outID != nil {
		resMap["output_node_id"] = outID.String()
	}

	return ProcessResult{
		OutputNodeID: outID,
		ResultJSON:   resMap,
	}, nil
}

func (p *ArchiveExtractProcessor) computeRemainingQuotaLimit(ctx context.Context, userID, spaceID uuid.UUID) int64 {
	limit := MaxArchiveUncompressedBytes
	var uQuota *int64
	var uUsed int64
	if err := p.Deps.Pool.QueryRow(ctx, `SELECT storage_quota_bytes, storage_used_bytes FROM users WHERE id = $1`, userID).Scan(&uQuota, &uUsed); err == nil {
		if uQuota != nil && *uQuota > 0 {
			rem := *uQuota - uUsed
			if rem < 0 {
				rem = 0
			}
			if rem < limit {
				limit = rem
			}
		}
	}
	var sQuota *int64
	var sUsed int64
	if err := p.Deps.Pool.QueryRow(ctx, `SELECT storage_quota_bytes, storage_used_bytes FROM spaces WHERE id = $1`, spaceID).Scan(&sQuota, &sUsed); err == nil {
		if sQuota != nil && *sQuota > 0 {
			rem := *sQuota - sUsed
			if rem < 0 {
				rem = 0
			}
			if rem < limit {
				limit = rem
			}
		}
	}
	return limit
}

func (p *ArchiveExtractProcessor) importExtractedTree(ctx context.Context, userID, spaceID uuid.UUID, rootParentID *uuid.UUID, extractDir string, report ProgressReporter) (int, *uuid.UUID, error) {
	dirCache := map[string]*uuid.UUID{
		".": rootParentID,
	}

	type fileItem struct {
		relDir   string
		name     string
		diskPath string
	}
	var files []fileItem

	err := filepath.WalkDir(extractDir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if path == extractDir {
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			return ErrArchiveSymlink
		}
		rel, err := filepath.Rel(extractDir, path)
		if err != nil {
			return err
		}
		relSlash := filepath.ToSlash(rel)
		if d.IsDir() {
			parentRel := filepath.ToSlash(filepath.Dir(rel))
			parentID, ok := dirCache[parentRel]
			if !ok {
				parentID = rootParentID
			}
			fid, err := p.Deps.EnsureProcessedSubfolder(ctx, userID, spaceID, parentID, d.Name())
			if err != nil {
				return err
			}
			dirCache[relSlash] = &fid
			return nil
		}
		files = append(files, fileItem{
			relDir:   filepath.ToSlash(filepath.Dir(rel)),
			name:     d.Name(),
			diskPath: path,
		})
		return nil
	})
	if err != nil {
		return 0, nil, err
	}

	var firstNodeID *uuid.UUID
	total := len(files)
	lastPct := 60
	for i, f := range files {
		if ctx.Err() != nil {
			return i, firstNodeID, ctx.Err()
		}
		parentID, ok := dirCache[f.relDir]
		if !ok {
			parentID = rootParentID
		}
		saved, err := p.Deps.SaveProcessedFromFile(ctx, userID, spaceID, parentID, f.name, f.diskPath)
		if err != nil {
			return i, firstNodeID, err
		}
		if firstNodeID == nil {
			idCopy := saved.NodeID
			firstNodeID = &idCopy
		}
		if report != nil && total > 0 {
			pct := 60 + ((i+1)*35)/total
			if pct >= lastPct+5 {
				lastPct = pct
				_ = report(ctx, pct)
			}
		}
	}
	return len(files), firstNodeID, nil
}

func detectArchiveFormatFromName(name string) string {
	lower := strings.ToLower(strings.TrimSpace(name))
	switch {
	case strings.HasSuffix(lower, ".tar.gz") || strings.HasSuffix(lower, ".tgz"):
		return "tar.gz"
	case strings.HasSuffix(lower, ".zip"):
		return "zip"
	case strings.HasSuffix(lower, ".tar"):
		return "tar"
	case strings.HasSuffix(lower, ".7z"):
		return "7z"
	default:
		return ""
	}
}

func stripArchiveExtension(name string) string {
	lower := strings.ToLower(name)
	for _, suf := range []string{".tar.gz", ".tgz", ".zip", ".tar", ".7z"} {
		if strings.HasSuffix(lower, suf) {
			stem := strings.TrimSpace(name[:len(name)-len(suf)])
			if stem != "" {
				return stem
			}
		}
	}
	return "extracted"
}

// ValidateArchiveMemberPath enforces strict Zip Slip path safety for archive entries.
func ValidateArchiveMemberPath(raw string) (string, error) {
	if strings.ContainsRune(raw, '\x00') {
		return "", fmt.Errorf("%w: NUL byte in path", ErrArchivePathTraversal)
	}
	norm := strings.ReplaceAll(raw, "\\", "/")
	norm = strings.TrimSuffix(norm, "/")
	if norm == "" || norm == "." {
		return "", nil
	}
	if strings.HasPrefix(norm, "/") {
		return "", fmt.Errorf("%w: absolute path %q", ErrArchivePathTraversal, raw)
	}
	// Reject Windows drive letter prefixes (e.g. C:/foo)
	if len(norm) >= 2 && ((norm[0] >= 'a' && norm[0] <= 'z') || (norm[0] >= 'A' && norm[0] <= 'Z')) && norm[1] == ':' {
		return "", fmt.Errorf("%w: drive-prefixed path %q", ErrArchivePathTraversal, raw)
	}
	parts := strings.Split(norm, "/")
	cleanParts := make([]string, 0, len(parts))
	for _, seg := range parts {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			return "", fmt.Errorf("%w: parent traversal in %q", ErrArchivePathTraversal, raw)
		}
		cleanParts = append(cleanParts, seg)
	}
	if len(cleanParts) == 0 {
		return "", nil
	}
	return strings.Join(cleanParts, "/"), nil
}

// CheckArchiveBombLimits verifies entry count, total uncompressed bytes, and compression ratio guards.
func CheckArchiveBombLimits(entries int, totalUncompressed, compressedSize, maxAllowedBytes int64) error {
	if entries > MaxArchiveEntries {
		return fmt.Errorf("%w: %d > %d", ErrArchiveTooManyFiles, entries, MaxArchiveEntries)
	}
	if totalUncompressed > maxAllowedBytes {
		return fmt.Errorf("%w: %d > %d", ErrArchiveSizeExceeded, totalUncompressed, maxAllowedBytes)
	}
	if totalUncompressed > ArchiveRatioThresholdBytes {
		if compressedSize <= 0 || totalUncompressed/compressedSize > MaxArchiveCompressionRatio {
			return fmt.Errorf("%w: uncompressed=%d compressed=%d", ErrArchiveRatioExceeded, totalUncompressed, compressedSize)
		}
	}
	return nil
}

// ExtractZipSafe extracts a ZIP archive into dstDir enforcing Zip Slip and Zip Bomb guards.
func ExtractZipSafe(ctx context.Context, srcZipPath, dstDir string, compressedSize, maxAllowedBytes int64) error {
	if maxAllowedBytes <= 0 || maxAllowedBytes > MaxArchiveUncompressedBytes {
		maxAllowedBytes = MaxArchiveUncompressedBytes
	}
	r, err := zip.OpenReader(srcZipPath)
	if err != nil {
		return fmt.Errorf("open zip: %w", err)
	}
	defer r.Close()

	if len(r.File) > MaxArchiveEntries {
		return fmt.Errorf("%w: %d > %d", ErrArchiveTooManyFiles, len(r.File), MaxArchiveEntries)
	}

	var totalBytes int64
	buf := make([]byte, jobCopyBufSize)

	for idx, zf := range r.File {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if zf.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: %s", ErrArchiveSymlink, zf.Name)
		}
		rel, err := ValidateArchiveMemberPath(zf.Name)
		if err != nil {
			return err
		}
		if rel == "" {
			continue
		}
		targetPath, err := storage.EnsureContained(dstDir, filepath.Join(dstDir, filepath.FromSlash(rel)))
		if err != nil {
			return fmt.Errorf("%w: %v", ErrArchivePathTraversal, err)
		}

		if zf.FileInfo().IsDir() || strings.HasSuffix(zf.Name, "/") {
			if err := os.MkdirAll(targetPath, 0o755); err != nil {
				return err
			}
			continue
		}

		if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
			return err
		}

		rc, err := zf.Open()
		if err != nil {
			return err
		}
		remaining := maxAllowedBytes - totalBytes
		if remaining < 0 {
			_ = rc.Close()
			return ErrArchiveSizeExceeded
		}
		outFile, err := os.OpenFile(targetPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
		if err != nil {
			_ = rc.Close()
			return err
		}
		n, copyErr := io.CopyBuffer(outFile, io.LimitReader(rc, remaining+1), buf)
		_ = outFile.Close()
		_ = rc.Close()
		if copyErr != nil {
			return copyErr
		}
		totalBytes += n
		if err := CheckArchiveBombLimits(idx+1, totalBytes, compressedSize, maxAllowedBytes); err != nil {
			return err
		}
	}
	return nil
}

// ExtractTarSafe extracts a .tar or .tar.gz archive into dstDir enforcing Zip Slip and Zip Bomb guards.
func ExtractTarSafe(ctx context.Context, srcTarPath, dstDir string, gzipped bool, compressedSize, maxAllowedBytes int64) error {
	if maxAllowedBytes <= 0 || maxAllowedBytes > MaxArchiveUncompressedBytes {
		maxAllowedBytes = MaxArchiveUncompressedBytes
	}
	f, err := os.Open(srcTarPath)
	if err != nil {
		return err
	}
	defer f.Close()

	var tr *tar.Reader
	if gzipped {
		gr, err := gzip.NewReader(f)
		if err != nil {
			return fmt.Errorf("open gzip stream: %w", err)
		}
		defer gr.Close()
		tr = tar.NewReader(gr)
	} else {
		tr = tar.NewReader(f)
	}

	var entries int
	var totalBytes int64
	buf := make([]byte, jobCopyBufSize)

	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return fmt.Errorf("read tar header: %w", err)
		}
		entries++
		if err := CheckArchiveBombLimits(entries, totalBytes, compressedSize, maxAllowedBytes); err != nil {
			return err
		}

		if hdr.Typeflag == tar.TypeSymlink || hdr.Typeflag == tar.TypeLink {
			return fmt.Errorf("%w: %s", ErrArchiveSymlink, hdr.Name)
		}
		rel, err := ValidateArchiveMemberPath(hdr.Name)
		if err != nil {
			return err
		}
		if rel == "" {
			continue
		}
		targetPath, err := storage.EnsureContained(dstDir, filepath.Join(dstDir, filepath.FromSlash(rel)))
		if err != nil {
			return fmt.Errorf("%w: %v", ErrArchivePathTraversal, err)
		}

		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(targetPath, 0o755); err != nil {
				return err
			}
		case tar.TypeReg, tar.TypeRegA:
			if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
				return err
			}
			remaining := maxAllowedBytes - totalBytes
			if remaining < 0 {
				return ErrArchiveSizeExceeded
			}
			outFile, err := os.OpenFile(targetPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
			if err != nil {
				return err
			}
			n, copyErr := io.CopyBuffer(outFile, io.LimitReader(tr, remaining+1), buf)
			_ = outFile.Close()
			if copyErr != nil {
				return copyErr
			}
			totalBytes += n
			if err := CheckArchiveBombLimits(entries, totalBytes, compressedSize, maxAllowedBytes); err != nil {
				return err
			}
		}
	}
	return nil
}

// Extract7zSafe validates a .7z archive listing for Zip Slip/symlinks/bombs, then extracts it with 7z.
func Extract7zSafe(ctx context.Context, jobDir, src7zPath, dstDir string, compressedSize, maxAllowedBytes int64) error {
	if maxAllowedBytes <= 0 || maxAllowedBytes > MaxArchiveUncompressedBytes {
		maxAllowedBytes = MaxArchiveUncompressedBytes
	}
	stdout, err := RunCommand(ctx, jobDir, "7z", "l", "-slt", src7zPath)
	if err != nil {
		return err
	}

	if err := validate7zListing(stdout, compressedSize, maxAllowedBytes); err != nil {
		return err
	}

	if _, err := RunCommand(ctx, jobDir, "7z", "x", "-y", "-snl", "-o"+dstDir, src7zPath); err != nil {
		return err
	}

	// Post-extraction verification pass on actual extracted filesystem tree.
	var actualEntries int
	var actualSize int64
	err = filepath.WalkDir(dstDir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if path == dstDir {
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			return ErrArchiveSymlink
		}
		if _, err := storage.EnsureContained(dstDir, path); err != nil {
			return fmt.Errorf("%w: %v", ErrArchivePathTraversal, err)
		}
		actualEntries++
		if !d.IsDir() {
			if info, iErr := d.Info(); iErr == nil {
				actualSize += info.Size()
			}
		}
		return CheckArchiveBombLimits(actualEntries, actualSize, compressedSize, maxAllowedBytes)
	})
	return err
}

func validate7zListing(sltOutput string, compressedSize, maxAllowedBytes int64) error {
	lines := strings.Split(sltOutput, "\n")
	var entries int64
	var totalUncompressed int64
	inEntries := false
	for _, rawLine := range lines {
		line := strings.TrimSpace(rawLine)
		if line == "----------" {
			inEntries = true
			continue
		}
		if !inEntries || line == "" {
			continue
		}
		if strings.HasPrefix(line, "Path = ") {
			entries++
			memberPath := strings.TrimPrefix(line, "Path = ")
			if _, err := ValidateArchiveMemberPath(memberPath); err != nil {
				return err
			}
		} else if strings.HasPrefix(line, "Size = ") {
			szStr := strings.TrimSpace(strings.TrimPrefix(line, "Size = "))
			if sz, err := strconv.ParseInt(szStr, 10, 64); err == nil && sz > 0 {
				totalUncompressed += sz
			}
		} else if strings.HasPrefix(line, "Symbolic Link = ") {
			return ErrArchiveSymlink
		} else if strings.HasPrefix(line, "Mode = ") {
			mode := strings.TrimSpace(strings.TrimPrefix(line, "Mode = "))
			if strings.HasPrefix(mode, "l") {
				return ErrArchiveSymlink
			}
		}
	}
	return CheckArchiveBombLimits(int(entries), totalUncompressed, compressedSize, maxAllowedBytes)
}

func uuidPtrString(id *uuid.UUID) any {
	if id == nil {
		return nil
	}
	return id.String()
}
