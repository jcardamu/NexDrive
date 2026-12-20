package jobs

import (
	"bufio"
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/pdfcpu/pdfcpu/pkg/api"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu/model"
	"github.com/xuri/excelize/v2"

	"github.com/nexdrive/backend/internal/models"
)

var (
	ffmpegTimeRegex    = regexp.MustCompile(`^(\d{1,2}:)?\d{1,2}:\d{2}(\.\d{1,3})?$|^\d+(\.\d{1,3})?$`)
	ffmpegBitrateRegex = regexp.MustCompile(`^\d+[kKmM]?$`)
)

type FileConvertPayload struct {
	NodeID         uuid.UUID              `json:"node_id"`
	TargetFormat   string                 `json:"target_format"`
	TargetSpaceID  *uuid.UUID             `json:"target_space_id,omitempty"`
	TargetParentID *uuid.UUID             `json:"target_parent_id,omitempty"`
	OutputName     *string                `json:"output_name,omitempty"`
	Options        *models.ConvertOptions `json:"options,omitempty"`
}

type FileConvertBatchPayload struct {
	NodeIDs         []uuid.UUID            `json:"node_ids"`
	TargetFormat    string                 `json:"target_format"`
	BatchOutputMode string                 `json:"batch_output_mode"`
	TargetSpaceID   *uuid.UUID             `json:"target_space_id,omitempty"`
	TargetParentID  *uuid.UUID             `json:"target_parent_id,omitempty"`
	OutputName      *string                `json:"output_name,omitempty"`
	Options         *models.ConvertOptions `json:"options,omitempty"`
}

type ImagesToPdfPayload struct {
	NodeIDs        []uuid.UUID            `json:"node_ids"`
	TargetSpaceID  *uuid.UUID             `json:"target_space_id,omitempty"`
	TargetParentID *uuid.UUID             `json:"target_parent_id,omitempty"`
	OutputName     *string                `json:"output_name,omitempty"`
	Options        *models.ConvertOptions `json:"options,omitempty"`
}

type ConverterConfig struct {
	GotenbergURL  string
	FFmpegThreads int
	HTTPClient    *http.Client
}

// -----------------------------------------------------------------------------
// file.convert
// -----------------------------------------------------------------------------

type FileConvertProcessor struct {
	Deps ProcessorDeps
	Cfg  ConverterConfig
}

func (p *FileConvertProcessor) Type() string { return "file.convert" }

func (p *FileConvertProcessor) Descriptor() ProcessorDescriptor {
	return ProcessorDescriptor{
		Type:               p.Type(),
		Name:               "Universal File Converter",
		Description:        "Convert images, office docs, markup, spreadsheets, PDFs, video, and audio",
		SupportedMimeTypes: []string{"*/*"},
		Enabled:            true,
	}
}

func (p *FileConvertProcessor) Process(ctx context.Context, req ProcessRequest) (ProcessResult, error) {
	var payload FileConvertPayload
	if err := json.Unmarshal(req.Payload, &payload); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: invalid payload: %v", ErrSkipRetry, err)
	}
	nodeID := resolveSingleNodeID(payload.NodeID, req.InputNodeID)
	if nodeID == uuid.Nil {
		return ProcessResult{}, fmt.Errorf("%w: node_id is required", ErrSkipRetry)
	}

	_ = req.Report(ctx, 5)
	node, diskPath, err := p.Deps.GetReadableNodePath(ctx, req.UserID, nodeID)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	srcFmt := SourceFormatFromFilename(node.Name)
	targetFmt := NormalizeFormat(payload.TargetFormat)
	route, ok := LookupConvertRoute(srcFmt, targetFmt, p.Cfg.GotenbergURL != "")
	if !ok {
		return ProcessResult{}, fmt.Errorf("%w: unsupported conversion %q -> %q", ErrSkipRetry, srcFmt, targetFmt)
	}
	if err := ValidateMagicForFormat(diskPath, srcFmt); err != nil {
		return ProcessResult{}, err
	}

	dstSpaceID := node.SpaceID
	dstParentID := node.ParentID
	if payload.TargetSpaceID != nil {
		dstSpaceID = *payload.TargetSpaceID
		dstParentID = payload.TargetParentID
	}
	if err := p.Deps.checkTargetWriteAccess(ctx, req.UserID, dstSpaceID, dstParentID); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	jobDir, cleanup, err := CreateJobTempDir(p.Deps.TempJobsDir, req.JobID)
	if err != nil {
		return ProcessResult{}, err
	}
	defer cleanup()

	outFiles, err := runSingleConversion(ctx, p.Cfg, jobDir, diskPath, srcFmt, route, payload.Options, req.Report)
	if err != nil {
		return ProcessResult{}, err
	}
	if len(outFiles) == 0 {
		return ProcessResult{}, fmt.Errorf("conversion produced no output files")
	}

	_ = req.Report(ctx, 90)
	stem := strings.TrimSuffix(node.Name, filepath.Ext(node.Name))
	if payload.OutputName != nil && strings.TrimSpace(*payload.OutputName) != "" {
		stem = strings.TrimSuffix(strings.TrimSpace(*payload.OutputName), filepath.Ext(strings.TrimSpace(*payload.OutputName)))
	}

	if len(outFiles) == 1 {
		outName := stem + "." + targetFmt
		if payload.OutputName != nil && strings.TrimSpace(*payload.OutputName) != "" {
			outName = ensureExt(strings.TrimSpace(*payload.OutputName), targetFmt)
		}
		saved, err := p.Deps.SaveProcessedFromFile(ctx, req.UserID, dstSpaceID, dstParentID, outName, outFiles[0])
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
			},
		}, nil
	}

	// Multi-page export (e.g. PDF -> PNG/JPG/WebP with >1 pages): create folder and save pages inside.
	folderName := stem + "_pages"
	folderID, err := p.Deps.CreateProcessedFolder(ctx, req.UserID, dstSpaceID, dstParentID, folderName)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}
	outIDs := make([]string, 0, len(outFiles))
	for i, fPath := range outFiles {
		pageName := fmt.Sprintf("page-%03d.%s", i+1, targetFmt)
		saved, err := p.Deps.SaveProcessedFromFile(ctx, req.UserID, dstSpaceID, &folderID, pageName, fPath)
		if err != nil {
			return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
		}
		outIDs = append(outIDs, saved.NodeID.String())
	}

	return ProcessResult{
		OutputNodeID: &folderID,
		ResultJSON: map[string]any{
			"output_node_id":  folderID.String(),
			"output_node_ids": outIDs,
			"folder_id":       folderID.String(),
			"space_id":        dstSpaceID.String(),
			"parent_id":       uuidPtrString(dstParentID),
			"output_name":     folderName,
			"page_count":      len(outFiles),
		},
	}, nil
}

// -----------------------------------------------------------------------------
// file.convert_batch
// -----------------------------------------------------------------------------

type FileConvertBatchProcessor struct {
	Deps ProcessorDeps
	Cfg  ConverterConfig
}

func (p *FileConvertBatchProcessor) Type() string { return "file.convert_batch" }

func (p *FileConvertBatchProcessor) Descriptor() ProcessorDescriptor {
	return ProcessorDescriptor{
		Type:               p.Type(),
		Name:               "Batch File Converter",
		Description:        "Convert multiple files into a target format (same_folder, new_folder, or zip)",
		SupportedMimeTypes: []string{"*/*"},
		Enabled:            true,
	}
}

func (p *FileConvertBatchProcessor) Process(ctx context.Context, req ProcessRequest) (ProcessResult, error) {
	var payload FileConvertBatchPayload
	if err := json.Unmarshal(req.Payload, &payload); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: invalid payload: %v", ErrSkipRetry, err)
	}
	if len(payload.NodeIDs) == 0 {
		return ProcessResult{}, fmt.Errorf("%w: node_ids is required", ErrSkipRetry)
	}
	targetFmt := NormalizeFormat(payload.TargetFormat)
	mode := strings.ToLower(strings.TrimSpace(payload.BatchOutputMode))
	if mode == "" {
		mode = "same_folder"
	}
	if mode != "same_folder" && mode != "new_folder" && mode != "zip" {
		return ProcessResult{}, fmt.Errorf("%w: invalid batch_output_mode %q", ErrSkipRetry, mode)
	}

	jobDir, cleanup, err := CreateJobTempDir(p.Deps.TempJobsDir, req.JobID)
	if err != nil {
		return ProcessResult{}, err
	}
	defer cleanup()

	type batchItem struct {
		nodeID   uuid.UUID
		spaceID  uuid.UUID
		parentID *uuid.UUID
		name     string
		diskPath string
		srcFmt   string
		route    ConvertRoute
	}

	items := make([]batchItem, 0, len(payload.NodeIDs))
	for _, nid := range payload.NodeIDs {
		node, diskPath, err := p.Deps.GetReadableNodePath(ctx, req.UserID, nid)
		if err != nil {
			return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
		}
		srcFmt := SourceFormatFromFilename(node.Name)
		route, ok := LookupConvertRoute(srcFmt, targetFmt, p.Cfg.GotenbergURL != "")
		if !ok {
			return ProcessResult{}, fmt.Errorf("%w: unsupported conversion %q -> %q for %s", ErrSkipRetry, srcFmt, targetFmt, node.Name)
		}
		if err := ValidateMagicForFormat(diskPath, srcFmt); err != nil {
			return ProcessResult{}, err
		}
		items = append(items, batchItem{
			nodeID:   node.ID,
			spaceID:  node.SpaceID,
			parentID: node.ParentID,
			name:     node.Name,
			diskPath: diskPath,
			srcFmt:   srcFmt,
			route:    route,
		})
	}

	baseSpaceID := items[0].spaceID
	baseParentID := items[0].parentID
	if payload.TargetSpaceID != nil {
		baseSpaceID = *payload.TargetSpaceID
		baseParentID = payload.TargetParentID
	}
	if err := p.Deps.checkTargetWriteAccess(ctx, req.UserID, baseSpaceID, baseParentID); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	var destFolderID *uuid.UUID
	var destFolderName string
	if mode == "new_folder" {
		destFolderName = fmt.Sprintf("Converted (%s)", strings.ToUpper(targetFmt))
		if payload.OutputName != nil && strings.TrimSpace(*payload.OutputName) != "" {
			destFolderName = strings.TrimSpace(*payload.OutputName)
		}
		fid, err := p.Deps.CreateProcessedFolder(ctx, req.UserID, baseSpaceID, baseParentID, destFolderName)
		if err != nil {
			return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
		}
		destFolderID = &fid
	}

	outIDs := make([]string, 0, len(items))
	var zipEntries []archiveSourceEntry
	seenZip := make(map[string]int)

	total := len(items)
	for i, it := range items {
		if ctx.Err() != nil {
			return ProcessResult{}, ctx.Err()
		}
		subDir := filepath.Join(jobDir, fmt.Sprintf("item-%d", i))
		if err := os.MkdirAll(subDir, 0o700); err != nil {
			return ProcessResult{}, err
		}
		// Scale item progress cleanly into overall 5..88% range
		itemReport := func(rCtx context.Context, pct int) error {
			if req.Report == nil {
				return nil
			}
			overall := 5 + ((i*100+pct)*83)/(total*100)
			return req.Report(rCtx, overall)
		}

		outFiles, err := runSingleConversion(ctx, p.Cfg, subDir, it.diskPath, it.srcFmt, it.route, payload.Options, itemReport)
		if err != nil {
			return ProcessResult{}, err
		}

		stem := strings.TrimSuffix(it.name, filepath.Ext(it.name))
		if mode == "zip" {
			if len(outFiles) == 1 {
				arcName := deduplicateArchiveName(stem+"."+targetFmt, seenZip)
				zipEntries = append(zipEntries, archiveSourceEntry{
					ArchivePath: arcName,
					DiskPath:    outFiles[0],
					ModTime:     time.Now().UTC(),
				})
			} else {
				folderStem := deduplicateArchiveName(stem, seenZip)
				for pi, fPath := range outFiles {
					zipEntries = append(zipEntries, archiveSourceEntry{
						ArchivePath: fmt.Sprintf("%s/page-%03d.%s", folderStem, pi+1, targetFmt),
						DiskPath:    fPath,
						ModTime:     time.Now().UTC(),
					})
				}
			}
			continue
		}

		saveSpace := it.spaceID
		saveParent := it.parentID
		if payload.TargetSpaceID != nil {
			saveSpace = *payload.TargetSpaceID
			saveParent = payload.TargetParentID
		}
		if mode == "new_folder" && destFolderID != nil {
			saveSpace = baseSpaceID
			saveParent = destFolderID
		}

		if len(outFiles) == 1 {
			saved, err := p.Deps.SaveProcessedFromFile(ctx, req.UserID, saveSpace, saveParent, stem+"."+targetFmt, outFiles[0])
			if err != nil {
				return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
			}
			outIDs = append(outIDs, saved.NodeID.String())
		} else {
			subFolderID, err := p.Deps.CreateProcessedFolder(ctx, req.UserID, saveSpace, saveParent, stem+"_pages")
			if err != nil {
				return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
			}
			for pi, fPath := range outFiles {
				saved, err := p.Deps.SaveProcessedFromFile(ctx, req.UserID, saveSpace, &subFolderID, fmt.Sprintf("page-%03d.%s", pi+1, targetFmt), fPath)
				if err != nil {
					return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
				}
				outIDs = append(outIDs, saved.NodeID.String())
			}
		}
	}

	if mode == "zip" {
		_ = req.Report(ctx, 90)
		zipName := fmt.Sprintf("converted-%s.zip", targetFmt)
		if payload.OutputName != nil && strings.TrimSpace(*payload.OutputName) != "" {
			zipName = ensureExt(strings.TrimSpace(*payload.OutputName), "zip")
		}
		zipPath, err := SafeJobFilePath(jobDir, ".zip")
		if err != nil {
			return ProcessResult{}, err
		}
		if err := writeZipArchive(ctx, zipPath, zipEntries, nil); err != nil {
			return ProcessResult{}, err
		}
		saved, err := p.Deps.SaveProcessedFromFile(ctx, req.UserID, baseSpaceID, baseParentID, zipName, zipPath)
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
				"converted_count": len(items),
			},
		}, nil
	}

	var primaryID *uuid.UUID
	resMap := map[string]any{
		"output_node_ids": outIDs,
		"space_id":        baseSpaceID.String(),
		"parent_id":       uuidPtrString(baseParentID),
		"converted_count": len(items),
	}
	if destFolderID != nil {
		primaryID = destFolderID
		resMap["folder_id"] = destFolderID.String()
		resMap["output_node_id"] = destFolderID.String()
		resMap["output_name"] = destFolderName
	} else if len(outIDs) > 0 {
		if parsed, err := uuid.Parse(outIDs[0]); err == nil {
			primaryID = &parsed
			resMap["output_node_id"] = parsed.String()
		}
	}

	return ProcessResult{
		OutputNodeID: primaryID,
		ResultJSON:   resMap,
	}, nil
}

// -----------------------------------------------------------------------------
// images.to_pdf
// -----------------------------------------------------------------------------

type ImagesToPdfProcessor struct {
	Deps ProcessorDeps
	Cfg  ConverterConfig
}

func (p *ImagesToPdfProcessor) Type() string { return "images.to_pdf" }

func (p *ImagesToPdfProcessor) Descriptor() ProcessorDescriptor {
	return ProcessorDescriptor{
		Type:               p.Type(),
		Name:               "Images to PDF",
		Description:        "Combine one or more images into a single multi-page PDF document",
		SupportedMimeTypes: []string{"image/*"},
		Enabled:            true,
	}
}

func (p *ImagesToPdfProcessor) Process(ctx context.Context, req ProcessRequest) (ProcessResult, error) {
	var payload ImagesToPdfPayload
	if err := json.Unmarshal(req.Payload, &payload); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: invalid payload: %v", ErrSkipRetry, err)
	}
	if len(payload.NodeIDs) == 0 {
		return ProcessResult{}, fmt.Errorf("%w: node_ids is required", ErrSkipRetry)
	}

	jobDir, cleanup, err := CreateJobTempDir(p.Deps.TempJobsDir, req.JobID)
	if err != nil {
		return ProcessResult{}, err
	}
	defer cleanup()

	var targetSpaceID uuid.UUID
	var targetParentID *uuid.UUID
	var firstName string
	imgPaths := make([]string, 0, len(payload.NodeIDs))

	_ = req.Report(ctx, 10)
	for i, nid := range payload.NodeIDs {
		node, diskPath, err := p.Deps.GetReadableNodePath(ctx, req.UserID, nid)
		if err != nil {
			return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
		}
		srcFmt := SourceFormatFromFilename(node.Name)
		if !IsImageFormat(srcFmt) {
			return ProcessResult{}, fmt.Errorf("%w: %s is not a supported image format", ErrSkipRetry, node.Name)
		}
		if err := ValidateMagicForFormat(diskPath, srcFmt); err != nil {
			return ProcessResult{}, err
		}
		if i == 0 {
			targetSpaceID = node.SpaceID
			targetParentID = node.ParentID
			firstName = node.Name
		}

		subDir := filepath.Join(jobDir, fmt.Sprintf("img-%d", i))
		if err := os.MkdirAll(subDir, 0o700); err != nil {
			return ProcessResult{}, err
		}
		normImg, err := prepareRasterForPDF(ctx, subDir, diskPath, srcFmt, payload.Options)
		if err != nil {
			return ProcessResult{}, err
		}
		imgPaths = append(imgPaths, normImg)
		_ = req.Report(ctx, 10+((i+1)*60)/len(payload.NodeIDs))
	}

	if payload.TargetSpaceID != nil {
		targetSpaceID = *payload.TargetSpaceID
		targetParentID = payload.TargetParentID
	}
	if err := p.Deps.checkTargetWriteAccess(ctx, req.UserID, targetSpaceID, targetParentID); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	outPdfPath, err := SafeJobFilePath(jobDir, ".pdf")
	if err != nil {
		return ProcessResult{}, err
	}
	imp := pdfcpu.DefaultImportConfig()
	if err := api.ImportImagesFile(imgPaths, outPdfPath, imp, model.NewDefaultConfiguration()); err != nil {
		return ProcessResult{}, fmt.Errorf("import images to pdf: %w", err)
	}

	outName := "images.pdf"
	if len(payload.NodeIDs) == 1 && firstName != "" {
		outName = strings.TrimSuffix(firstName, filepath.Ext(firstName)) + ".pdf"
	}
	if payload.OutputName != nil && strings.TrimSpace(*payload.OutputName) != "" {
		outName = ensureExt(strings.TrimSpace(*payload.OutputName), "pdf")
	}

	_ = req.Report(ctx, 90)
	saved, err := p.Deps.SaveProcessedFromFile(ctx, req.UserID, targetSpaceID, targetParentID, outName, outPdfPath)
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
			"page_count":     len(imgPaths),
		},
	}, nil
}

// -----------------------------------------------------------------------------
// Conversion Pipelines
// -----------------------------------------------------------------------------

func runSingleConversion(ctx context.Context, cfg ConverterConfig, jobDir, srcDiskPath, srcFmt string, route ConvertRoute, opts *models.ConvertOptions, report ProgressReporter) ([]string, error) {
	switch route.Engine {
	case EngineImage:
		out, err := convertImageFile(ctx, jobDir, srcDiskPath, srcFmt, route.TargetFormat, opts, report)
		if err != nil {
			return nil, err
		}
		return []string{out}, nil
	case EngineGotenberg:
		out, err := convertWithGotenberg(ctx, cfg, jobDir, srcDiskPath, srcFmt, report)
		if err != nil {
			return nil, err
		}
		return []string{out}, nil
	case EnginePandoc:
		out, err := convertWithPandoc(ctx, jobDir, srcDiskPath, srcFmt, route.TargetFormat, report)
		if err != nil {
			return nil, err
		}
		return []string{out}, nil
	case EngineTabular:
		out, err := convertTabularGo(ctx, jobDir, srcDiskPath, srcFmt, route.TargetFormat, report)
		if err != nil {
			return nil, err
		}
		return []string{out}, nil
	case EnginePDFExport:
		return exportPDF(ctx, jobDir, srcDiskPath, route.TargetFormat, opts, report)
	case EngineFFmpeg:
		out, err := convertWithFFmpeg(ctx, cfg, jobDir, srcDiskPath, srcFmt, route.TargetFormat, opts, report)
		if err != nil {
			return nil, err
		}
		return []string{out}, nil
	default:
		return nil, fmt.Errorf("%w: unknown conversion engine %q", ErrSkipRetry, route.Engine)
	}
}

func convertImageFile(ctx context.Context, jobDir, srcDiskPath, srcFmt, targetFmt string, opts *models.ConvertOptions, report ProgressReporter) (string, error) {
	_ = report(ctx, 20)
	if targetFmt == "pdf" {
		normImg, err := prepareRasterForPDF(ctx, jobDir, srcDiskPath, srcFmt, opts)
		if err != nil {
			return "", err
		}
		_ = report(ctx, 60)
		outPdf, err := SafeJobFilePath(jobDir, ".pdf")
		if err != nil {
			return "", err
		}
		if err := api.ImportImagesFile([]string{normImg}, outPdf, pdfcpu.DefaultImportConfig(), model.NewDefaultConfiguration()); err != nil {
			return "", fmt.Errorf("image to pdf failed: %w", err)
		}
		return outPdf, nil
	}

	inPath, curFmt, err := decodeSpecialImageInput(ctx, jobDir, srcDiskPath, srcFmt)
	if err != nil {
		return "", err
	}

	hasTransform := opts != nil && (opts.Width != nil || opts.Height != nil || (opts.StripExif != nil && *opts.StripExif) || opts.DPI != nil)
	if targetFmt == "webp" && !hasTransform && (curFmt == "png" || curFmt == "jpg" || curFmt == "jpeg" || curFmt == "tiff" || curFmt == "webp") {
		outWebp, err := SafeJobFilePath(jobDir, ".webp")
		if err != nil {
			return "", err
		}
		q := 85
		if opts != nil && opts.Quality != nil && *opts.Quality >= 1 && *opts.Quality <= 100 {
			q = *opts.Quality
		}
		_ = report(ctx, 50)
		if _, err := RunCommand(ctx, jobDir, "cwebp", "-quiet", "-q", strconv.Itoa(q), inPath, "-o", outWebp); err != nil {
			return "", err
		}
		return outWebp, nil
	}

	if targetFmt == "webp" {
		// Apply resize/strip/format normalization to PNG via ImageMagick first, then encode with cwebp.
		tmpPng, err := SafeJobFilePath(jobDir, ".png")
		if err != nil {
			return "", err
		}
		args := buildImageMagickArgs(inPath, tmpPng, "png", opts, false)
		_ = report(ctx, 45)
		if _, err := RunCommand(ctx, jobDir, "convert", args...); err != nil {
			return "", err
		}
		outWebp, err := SafeJobFilePath(jobDir, ".webp")
		if err != nil {
			return "", err
		}
		q := 85
		if opts != nil && opts.Quality != nil && *opts.Quality >= 1 && *opts.Quality <= 100 {
			q = *opts.Quality
		}
		_ = report(ctx, 70)
		if _, err := RunCommand(ctx, jobDir, "cwebp", "-quiet", "-q", strconv.Itoa(q), tmpPng, "-o", outWebp); err != nil {
			return "", err
		}
		return outWebp, nil
	}

	outPath, err := SafeJobFilePath(jobDir, "."+targetFmt)
	if err != nil {
		return "", err
	}
	args := buildImageMagickArgs(inPath, outPath, targetFmt, opts, true)
	_ = report(ctx, 55)
	if _, err := RunCommand(ctx, jobDir, "convert", args...); err != nil {
		return "", err
	}
	return outPath, nil
}

func decodeSpecialImageInput(ctx context.Context, jobDir, srcDiskPath, srcFmt string) (string, string, error) {
	inPath, err := CopyToJobTempFile(srcDiskPath, jobDir, "."+srcFmt)
	if err != nil {
		return "", "", err
	}
	if srcFmt == "heic" || srcFmt == "heif" {
		pngPath, err := SafeJobFilePath(jobDir, ".png")
		if err != nil {
			return "", "", err
		}
		if _, err := RunCommand(ctx, jobDir, "heif-convert", "-q", "95", inPath, pngPath); err != nil {
			return "", "", err
		}
		if _, sErr := os.Stat(pngPath); sErr != nil {
			stem := strings.TrimSuffix(pngPath, ".png")
			matches, _ := filepath.Glob(stem + "*.png")
			if len(matches) == 0 {
				return "", "", fmt.Errorf("heif-convert produced no PNG output")
			}
			pngPath = matches[0]
		}
		return pngPath, "png", nil
	}
	return inPath, srcFmt, nil
}

func prepareRasterForPDF(ctx context.Context, jobDir, srcDiskPath, srcFmt string, opts *models.ConvertOptions) (string, error) {
	inPath, curFmt, err := decodeSpecialImageInput(ctx, jobDir, srcDiskPath, srcFmt)
	if err != nil {
		return "", err
	}
	hasTransform := opts != nil && (opts.Width != nil || opts.Height != nil || opts.Quality != nil || (opts.StripExif != nil && *opts.StripExif))
	if (curFmt == "png" || curFmt == "jpg" || curFmt == "jpeg") && !hasTransform {
		return inPath, nil
	}
	targetExt := "png"
	if opts != nil && opts.Quality != nil {
		targetExt = "jpg"
	}
	outPath, err := SafeJobFilePath(jobDir, "."+targetExt)
	if err != nil {
		return "", err
	}
	args := buildImageMagickArgs(inPath, outPath, targetExt, opts, true)
	if _, err := RunCommand(ctx, jobDir, "convert", args...); err != nil {
		return "", err
	}
	return outPath, nil
}

func buildImageMagickArgs(inPath, outPath, targetFmt string, opts *models.ConvertOptions, applyQuality bool) []string {
	args := []string{inPath}
	if opts != nil {
		if opts.DPI != nil && *opts.DPI >= 36 && *opts.DPI <= 600 {
			args = append(args, "-density", strconv.Itoa(*opts.DPI))
		}
		if opts.Width != nil || opts.Height != nil {
			w := ""
			h := ""
			if opts.Width != nil && *opts.Width > 0 {
				w = strconv.Itoa(*opts.Width)
			}
			if opts.Height != nil && *opts.Height > 0 {
				h = strconv.Itoa(*opts.Height)
			}
			args = append(args, "-resize", w+"x"+h)
		}
		if opts.StripExif != nil && *opts.StripExif {
			args = append(args, "-strip")
		}
		if applyQuality && opts.Quality != nil && *opts.Quality >= 1 && *opts.Quality <= 100 {
			args = append(args, "-quality", strconv.Itoa(*opts.Quality))
		}
	}
	if targetFmt == "ico" && (opts == nil || (opts.Width == nil && opts.Height == nil)) {
		args = append(args, "-define", "icon:auto-resize=256,128,64,48,32,16")
	}
	args = append(args, outPath)
	return args
}

func convertWithGotenberg(ctx context.Context, cfg ConverterConfig, jobDir, srcDiskPath, srcFmt string, report ProgressReporter) (string, error) {
	if strings.TrimSpace(cfg.GotenbergURL) == "" {
		return "", fmt.Errorf("%w: GOTENBERG_URL is not configured", ErrSkipRetry)
	}
	_ = report(ctx, 20)

	inPath, err := CopyToJobTempFile(srcDiskPath, jobDir, "."+srcFmt)
	if err != nil {
		return "", err
	}

	endpoint := strings.TrimRight(cfg.GotenbergURL, "/") + "/forms/libreoffice/convert"
	switch srcFmt {
	case "html", "htm":
		endpoint = strings.TrimRight(cfg.GotenbergURL, "/") + "/forms/chromium/convert/html"
	case "md":
		endpoint = strings.TrimRight(cfg.GotenbergURL, "/") + "/forms/chromium/convert/markdown"
	}

	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)
	go func() {
		defer pw.Close()
		defer mw.Close()

		switch srcFmt {
		case "html", "htm":
			part, err := mw.CreateFormFile("files", "index.html")
			if err != nil {
				_ = pw.CloseWithError(err)
				return
			}
			f, err := os.Open(inPath)
			if err != nil {
				_ = pw.CloseWithError(err)
				return
			}
			_, copyErr := io.CopyBuffer(part, f, make([]byte, jobCopyBufSize))
			_ = f.Close()
			if copyErr != nil {
				_ = pw.CloseWithError(copyErr)
				return
			}
		case "md":
			idxPart, err := mw.CreateFormFile("files", "index.html")
			if err != nil {
				_ = pw.CloseWithError(err)
				return
			}
			wrapperHTML := `<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:system-ui,-apple-system,sans-serif;max-width:800px;margin:2rem auto;line-height:1.6;color:#111;padding:0 1rem;}pre,code{background:#f4f4f5;padding:0.15rem 0.3rem;border-radius:4px;}pre code{display:block;padding:1rem;overflow-x:auto;}table{border-collapse:collapse;width:100%;}th,td{border:1px solid #d4d4d8;padding:0.4rem 0.6rem;}</style></head><body>{{ toHTML "input.md" }}</body></html>`
			if _, err := io.WriteString(idxPart, wrapperHTML); err != nil {
				_ = pw.CloseWithError(err)
				return
			}
			mdPart, err := mw.CreateFormFile("files", "input.md")
			if err != nil {
				_ = pw.CloseWithError(err)
				return
			}
			f, err := os.Open(inPath)
			if err != nil {
				_ = pw.CloseWithError(err)
				return
			}
			_, copyErr := io.CopyBuffer(mdPart, f, make([]byte, jobCopyBufSize))
			_ = f.Close()
			if copyErr != nil {
				_ = pw.CloseWithError(copyErr)
				return
			}
		default:
			part, err := mw.CreateFormFile("files", "input."+srcFmt)
			if err != nil {
				_ = pw.CloseWithError(err)
				return
			}
			f, err := os.Open(inPath)
			if err != nil {
				_ = pw.CloseWithError(err)
				return
			}
			_, copyErr := io.CopyBuffer(part, f, make([]byte, jobCopyBufSize))
			_ = f.Close()
			if copyErr != nil {
				_ = pw.CloseWithError(copyErr)
				return
			}
		}
	}()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, pr)
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())

	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 5 * time.Minute}
	}
	_ = report(ctx, 45)
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("gotenberg request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		return "", fmt.Errorf("gotenberg returned HTTP %d: %s", resp.StatusCode, bytes.TrimSpace(body))
	}

	outPath, err := SafeJobFilePath(jobDir, ".pdf")
	if err != nil {
		return "", err
	}
	outFile, err := os.OpenFile(outPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return "", err
	}
	defer outFile.Close()

	if _, err := io.CopyBuffer(outFile, resp.Body, make([]byte, jobCopyBufSize)); err != nil {
		return "", err
	}
	if err := outFile.Sync(); err != nil {
		return "", err
	}
	_ = report(ctx, 80)
	return outPath, nil
}

func convertWithPandoc(ctx context.Context, jobDir, srcDiskPath, srcFmt, targetFmt string, report ProgressReporter) (string, error) {
	inFmt, ok := pandocFormatName(srcFmt)
	if !ok {
		return "", fmt.Errorf("%w: unsupported pandoc source format %q", ErrSkipRetry, srcFmt)
	}
	outFmt, ok := pandocFormatName(targetFmt)
	if !ok {
		return "", fmt.Errorf("%w: unsupported pandoc target format %q", ErrSkipRetry, targetFmt)
	}

	_ = report(ctx, 25)
	inPath, err := CopyToJobTempFile(srcDiskPath, jobDir, "."+srcFmt)
	if err != nil {
		return "", err
	}
	outPath, err := SafeJobFilePath(jobDir, "."+targetFmt)
	if err != nil {
		return "", err
	}

	args := []string{"-f", inFmt, "-t", outFmt}
	if targetFmt == "html" {
		args = append(args, "--standalone")
	}
	args = append(args, "-o", outPath, inPath)

	_ = report(ctx, 50)
	if _, err := RunCommand(ctx, jobDir, "pandoc", args...); err != nil {
		return "", err
	}
	_ = report(ctx, 80)
	return outPath, nil
}

func pandocFormatName(ext string) (string, bool) {
	switch NormalizeFormat(ext) {
	case "md":
		return "markdown", true
	case "html":
		return "html", true
	case "docx":
		return "docx", true
	case "odt":
		return "odt", true
	case "rtf":
		return "rtf", true
	case "txt":
		return "plain", true
	case "epub":
		return "epub", true
	case "rst":
		return "rst", true
	case "tex":
		return "latex", true
	default:
		return "", false
	}
}

func convertTabularGo(ctx context.Context, jobDir, srcDiskPath, srcFmt, targetFmt string, report ProgressReporter) (string, error) {
	_ = report(ctx, 25)
	inPath, err := CopyToJobTempFile(srcDiskPath, jobDir, "."+srcFmt)
	if err != nil {
		return "", err
	}

	switch {
	case (srcFmt == "csv" || srcFmt == "tsv") && targetFmt == "xlsx":
		f, err := os.Open(inPath)
		if err != nil {
			return "", err
		}
		defer f.Close()
		cr := csv.NewReader(f)
		cr.FieldsPerRecord = -1
		if srcFmt == "tsv" {
			cr.Comma = '\t'
		}
		wb := excelize.NewFile()
		defer func() { _ = wb.Close() }()
		rowIdx := 1
		for {
			if ctx.Err() != nil {
				return "", ctx.Err()
			}
			rec, err := cr.Read()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return "", fmt.Errorf("%w: parse %s: %v", ErrSkipRetry, srcFmt, err)
			}
			vals := make([]any, len(rec))
			for i, v := range rec {
				vals[i] = v
			}
			cell, _ := excelize.CoordinatesToCellName(1, rowIdx)
			if err := wb.SetSheetRow("Sheet1", cell, &vals); err != nil {
				return "", err
			}
			rowIdx++
		}
		outPath, err := SafeJobFilePath(jobDir, ".xlsx")
		if err != nil {
			return "", err
		}
		_ = report(ctx, 70)
		if err := wb.SaveAs(outPath); err != nil {
			return "", err
		}
		return outPath, nil

	case srcFmt == "tsv" && targetFmt == "csv":
		f, err := os.Open(inPath)
		if err != nil {
			return "", err
		}
		defer f.Close()
		outPath, err := SafeJobFilePath(jobDir, ".csv")
		if err != nil {
			return "", err
		}
		outF, err := os.OpenFile(outPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
		if err != nil {
			return "", err
		}
		defer outF.Close()

		cr := csv.NewReader(f)
		cr.Comma = '\t'
		cr.FieldsPerRecord = -1
		cw := csv.NewWriter(outF)
		for {
			if ctx.Err() != nil {
				return "", ctx.Err()
			}
			rec, err := cr.Read()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return "", fmt.Errorf("%w: parse tsv: %v", ErrSkipRetry, err)
			}
			if err := cw.Write(rec); err != nil {
				return "", err
			}
		}
		cw.Flush()
		if err := cw.Error(); err != nil {
			return "", err
		}
		return outPath, outF.Sync()

	case srcFmt == "xlsx" && targetFmt == "csv":
		wb, err := excelize.OpenFile(inPath)
		if err != nil {
			return "", fmt.Errorf("%w: open xlsx: %v", ErrSkipRetry, err)
		}
		defer func() { _ = wb.Close() }()
		sheet := wb.GetSheetName(0)
		if sheet == "" {
			return "", fmt.Errorf("%w: workbook has no sheets", ErrSkipRetry)
		}
		rows, err := wb.GetRows(sheet)
		if err != nil {
			return "", err
		}
		outPath, err := SafeJobFilePath(jobDir, ".csv")
		if err != nil {
			return "", err
		}
		outF, err := os.OpenFile(outPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
		if err != nil {
			return "", err
		}
		defer outF.Close()

		cw := csv.NewWriter(outF)
		for _, r := range rows {
			if err := cw.Write(r); err != nil {
				return "", err
			}
		}
		cw.Flush()
		if err := cw.Error(); err != nil {
			return "", err
		}
		_ = report(ctx, 75)
		return outPath, outF.Sync()
	}

	return "", fmt.Errorf("%w: unsupported tabular conversion %s -> %s", ErrSkipRetry, srcFmt, targetFmt)
}

func exportPDF(ctx context.Context, jobDir, srcDiskPath, targetFmt string, opts *models.ConvertOptions, report ProgressReporter) ([]string, error) {
	inPath, err := CopyToJobTempFile(srcDiskPath, jobDir, ".pdf")
	if err != nil {
		return nil, err
	}
	_ = report(ctx, 20)

	if opts != nil && opts.PageRange != nil && strings.TrimSpace(*opts.PageRange) != "" {
		cleanRange, err := sanitizePageRange(*opts.PageRange)
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrSkipRetry, err)
		}
		subPdf, err := SafeJobFilePath(jobDir, ".pdf")
		if err != nil {
			return nil, err
		}
		if err := runQpdf(ctx, jobDir, subPdf, inPath, "--pages", ".", cleanRange, "--", subPdf); err != nil {
			return nil, fmt.Errorf("%w: %v", ErrSkipRetry, err)
		}
		inPath = subPdf
	}

	switch targetFmt {
	case "txt":
		outPath, err := SafeJobFilePath(jobDir, ".txt")
		if err != nil {
			return nil, err
		}
		_ = report(ctx, 50)
		if _, err := RunCommand(ctx, jobDir, "pdftotext", inPath, outPath); err != nil {
			return nil, err
		}
		return []string{outPath}, nil

	case "docx":
		txtPath, err := SafeJobFilePath(jobDir, ".txt")
		if err != nil {
			return nil, err
		}
		_ = report(ctx, 40)
		if _, err := RunCommand(ctx, jobDir, "pdftotext", inPath, txtPath); err != nil {
			return nil, err
		}
		outDocx, err := SafeJobFilePath(jobDir, ".docx")
		if err != nil {
			return nil, err
		}
		_ = report(ctx, 70)
		if _, err := RunCommand(ctx, jobDir, "pandoc", "-f", "plain", "-t", "docx", "-o", outDocx, txtPath); err != nil {
			return nil, err
		}
		return []string{outDocx}, nil

	case "png", "jpg", "webp":
		dpi := 150
		if opts != nil && opts.DPI != nil && *opts.DPI >= 36 && *opts.DPI <= 600 {
			dpi = *opts.DPI
		}
		pagesDir := filepath.Join(jobDir, "pdf-pages")
		if err := os.MkdirAll(pagesDir, 0o700); err != nil {
			return nil, err
		}
		prefix := filepath.Join(pagesDir, "page")
		_ = report(ctx, 40)
		if _, err := RunCommand(ctx, jobDir, "pdftoppm", "-png", "-r", strconv.Itoa(dpi), inPath, prefix); err != nil {
			return nil, err
		}
		pngFiles, err := filepath.Glob(filepath.Join(pagesDir, "page-*.png"))
		if err != nil {
			return nil, err
		}
		sort.Strings(pngFiles)
		if len(pngFiles) == 0 {
			return nil, fmt.Errorf("pdftoppm produced no page images")
		}
		if targetFmt == "png" {
			return pngFiles, nil
		}
		q := 85
		if opts != nil && opts.Quality != nil && *opts.Quality >= 1 && *opts.Quality <= 100 {
			q = *opts.Quality
		}
		outFiles := make([]string, 0, len(pngFiles))
		for i, pf := range pngFiles {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			outF, err := SafeJobFilePath(jobDir, "."+targetFmt)
			if err != nil {
				return nil, err
			}
			if targetFmt == "webp" {
				if _, err := RunCommand(ctx, jobDir, "cwebp", "-quiet", "-q", strconv.Itoa(q), pf, "-o", outF); err != nil {
					return nil, err
				}
			} else {
				if _, err := RunCommand(ctx, jobDir, "convert", pf, "-quality", strconv.Itoa(q), outF); err != nil {
					return nil, err
				}
			}
			outFiles = append(outFiles, outF)
			_ = report(ctx, 40+((i+1)*45)/len(pngFiles))
		}
		return outFiles, nil
	}

	return nil, fmt.Errorf("%w: unsupported pdf export format %q", ErrSkipRetry, targetFmt)
}

func convertWithFFmpeg(ctx context.Context, cfg ConverterConfig, jobDir, srcDiskPath, srcFmt, targetFmt string, opts *models.ConvertOptions, report ProgressReporter) (string, error) {
	inPath, err := CopyToJobTempFile(srcDiskPath, jobDir, "."+srcFmt)
	if err != nil {
		return "", err
	}

	threads := resolveFFmpegThreads(cfg)

	totalDuration, _ := probeDurationSeconds(ctx, jobDir, inPath)
	var trimArgs []string
	var startSec, endSec float64
	if opts != nil {
		if opts.StartTime != nil && strings.TrimSpace(*opts.StartTime) != "" {
			st := strings.TrimSpace(*opts.StartTime)
			if !ffmpegTimeRegex.MatchString(st) {
				return "", fmt.Errorf("%w: invalid start_time %q", ErrSkipRetry, st)
			}
			trimArgs = append(trimArgs, "-ss", st)
			startSec = parseTimestampToSeconds(st)
		}
		if opts.EndTime != nil && strings.TrimSpace(*opts.EndTime) != "" {
			et := strings.TrimSpace(*opts.EndTime)
			if !ffmpegTimeRegex.MatchString(et) {
				return "", fmt.Errorf("%w: invalid end_time %q", ErrSkipRetry, et)
			}
			trimArgs = append(trimArgs, "-to", et)
			endSec = parseTimestampToSeconds(et)
		}
	}
	hasTrim := len(trimArgs) > 0
	effDuration := totalDuration
	if endSec > 0 && (effDuration <= 0 || endSec < effDuration) {
		effDuration = endSec
	}
	if startSec > 0 && effDuration > startSec {
		effDuration -= startSec
	}

	outPath, err := SafeJobFilePath(jobDir, "."+targetFmt)
	if err != nil {
		return "", err
	}

	// Special 2-pass palettegen/paletteuse for crisp GIF
	if targetFmt == "gif" {
		palettePath, err := SafeJobFilePath(jobDir, ".png")
		if err != nil {
			return "", err
		}
		vf := "fps=12,scale=640:-1:flags=lanczos"
		if opts != nil && opts.Resolution != nil {
			if h := resolutionHeight(*opts.Resolution); h > 0 {
				vf = fmt.Sprintf("fps=12,scale=-2:%d:flags=lanczos", h)
			}
		}
		pass1 := []string{"-y", "-threads", strconv.Itoa(threads)}
		pass1 = append(pass1, trimArgs...)
		pass1 = append(pass1, "-i", inPath, "-vf", vf+",palettegen", palettePath)
		_ = report(ctx, 15)
		if _, err := RunCommand(ctx, jobDir, "ffmpeg", pass1...); err != nil {
			return "", err
		}

		pass2 := []string{"-y", "-threads", strconv.Itoa(threads)}
		pass2 = append(pass2, trimArgs...)
		pass2 = append(pass2, "-i", inPath, "-i", palettePath, "-lavfi", vf+"[x];[x][1:v]paletteuse", "-progress", "pipe:1", "-nostats", outPath)
		return outPath, runFFmpegWithProgress(ctx, jobDir, effDuration, report, pass2...)
	}

	args := []string{"-y", "-threads", strconv.Itoa(threads)}
	args = append(args, trimArgs...)
	args = append(args, "-i", inPath)

	// Prefer zero-transcode stream copy when container remuxing or extracting compatible audio.
	copied := false
	if !hasTrim && canAttemptStreamCopy(opts, isAudioTarget(targetFmt)) {
		if probe, pErr := probeMediaStreams(ctx, jobDir, inPath); pErr == nil {
			if isAudioTarget(targetFmt) {
				if copyArgs, ok := canStreamCopyAudio(targetFmt, probe, opts); ok {
					args = append(args, "-vn")
					args = append(args, copyArgs...)
					copied = true
				}
			} else if copyArgs, ok := canStreamCopyVideo(targetFmt, probe, opts); ok {
				args = append(args, copyArgs...)
				copied = true
			}
		}
	}

	if !copied {
		if isAudioTarget(targetFmt) {
			args = append(args, "-vn")
			args = append(args, audioCodecArgs(targetFmt, opts)...)
		} else {
			args = append(args, videoCodecArgs(targetFmt, opts)...)
		}
	}

	args = append(args, "-progress", "pipe:1", "-nostats", outPath)
	if err := runFFmpegWithProgress(ctx, jobDir, effDuration, report, args...); err != nil {
		return "", err
	}
	return outPath, nil
}

var validX264Presets = map[string]struct{}{
	"ultrafast": {},
	"superfast": {},
	"veryfast":  {},
	"faster":    {},
	"fast":      {},
	"medium":    {},
	"slow":      {},
	"slower":    {},
	"veryslow":  {},
}

func resolveFFmpegThreads(cfg ConverterConfig) int {
	if cfg.FFmpegThreads >= 1 {
		return cfg.FFmpegThreads
	}
	if raw := strings.TrimSpace(os.Getenv("FFMPEG_THREADS")); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n >= 1 && n <= 64 {
			return n
		}
	}
	return 2
}

func resolveX264Preset() string {
	cand := strings.ToLower(strings.TrimSpace(os.Getenv("FFMPEG_X264_PRESET")))
	if _, ok := validX264Presets[cand]; ok {
		return cand
	}
	return "veryfast"
}

type mediaProbeInfo struct {
	VideoCodec string
	AudioCodec string
	PixFmt     string
	HasVideo   bool
	HasAudio   bool
}

func canAttemptStreamCopy(opts *models.ConvertOptions, audioOnly bool) bool {
	if opts == nil {
		return true
	}
	if opts.Bitrate != nil && strings.TrimSpace(*opts.Bitrate) != "" {
		return false
	}
	if audioOnly {
		return true
	}
	if opts.Resolution != nil && strings.TrimSpace(*opts.Resolution) != "" {
		return false
	}
	if opts.CRF != nil {
		return false
	}
	return true
}

func canStreamCopyAudio(targetFmt string, probe mediaProbeInfo, opts *models.ConvertOptions) ([]string, bool) {
	if !probe.HasAudio || !canAttemptStreamCopy(opts, true) {
		return nil, false
	}
	codec := strings.ToLower(strings.TrimSpace(probe.AudioCodec))
	switch targetFmt {
	case "mp3":
		if codec == "mp3" {
			return []string{"-c:a", "copy"}, true
		}
	case "aac":
		if codec == "aac" {
			return []string{"-c:a", "copy", "-f", "adts"}, true
		}
	case "m4a":
		if codec == "aac" {
			return []string{"-c:a", "copy", "-f", "mp4"}, true
		}
	case "flac":
		if codec == "flac" {
			return []string{"-c:a", "copy"}, true
		}
	case "ogg":
		if codec == "vorbis" {
			return []string{"-c:a", "copy"}, true
		}
	case "opus":
		if codec == "opus" {
			return []string{"-c:a", "copy"}, true
		}
	case "wav":
		if codec == "pcm_s16le" {
			return []string{"-c:a", "copy"}, true
		}
	}
	return nil, false
}

func canStreamCopyVideo(targetFmt string, probe mediaProbeInfo, opts *models.ConvertOptions) ([]string, bool) {
	if !probe.HasVideo || !canAttemptStreamCopy(opts, false) {
		return nil, false
	}
	vCodec := strings.ToLower(strings.TrimSpace(probe.VideoCodec))
	aCodec := strings.ToLower(strings.TrimSpace(probe.AudioCodec))
	pixFmt := strings.ToLower(strings.TrimSpace(probe.PixFmt))
	removeAudio := opts != nil && opts.RemoveAudio != nil && *opts.RemoveAudio

	var videoOK, audioOK bool
	switch targetFmt {
	case "mp4", "mov":
		videoOK = vCodec == "h264" || vCodec == "hevc"
		if targetFmt == "mp4" && pixFmt != "" && pixFmt != "yuv420p" {
			videoOK = false
		}
		audioOK = !probe.HasAudio || removeAudio || aCodec == "aac" || aCodec == "mp3"
	case "mkv":
		videoOK = vCodec == "h264" || vCodec == "hevc" || vCodec == "vp9" || vCodec == "vp8" || vCodec == "av1"
		audioOK = !probe.HasAudio || removeAudio || aCodec == "aac" || aCodec == "mp3" || aCodec == "opus" || aCodec == "vorbis" || aCodec == "flac" || aCodec == "pcm_s16le"
	case "webm":
		videoOK = vCodec == "vp9" || vCodec == "vp8" || vCodec == "av1"
		audioOK = !probe.HasAudio || removeAudio || aCodec == "opus" || aCodec == "vorbis"
	default:
		return nil, false
	}
	if !videoOK || !audioOK {
		return nil, false
	}

	var args []string
	if removeAudio {
		args = []string{"-c:v", "copy", "-an"}
	} else {
		args = []string{"-c", "copy"}
	}
	if targetFmt == "mp4" {
		args = append(args, "-movflags", "+faststart")
	}
	return args, true
}

func probeMediaStreams(ctx context.Context, jobDir, inPath string) (mediaProbeInfo, error) {
	out, err := RunCommand(ctx, jobDir, "ffprobe",
		"-v", "error",
		"-show_entries", "stream=codec_type,codec_name,pix_fmt",
		"-of", "json",
		inPath,
	)
	if err != nil {
		return mediaProbeInfo{}, err
	}
	var parsed struct {
		Streams []struct {
			CodecType string `json:"codec_type"`
			CodecName string `json:"codec_name"`
			PixFmt    string `json:"pix_fmt"`
		} `json:"streams"`
	}
	if err := json.Unmarshal([]byte(out), &parsed); err != nil {
		return mediaProbeInfo{}, err
	}
	var info mediaProbeInfo
	for _, s := range parsed.Streams {
		switch strings.ToLower(strings.TrimSpace(s.CodecType)) {
		case "video":
			if !info.HasVideo {
				info.HasVideo = true
				info.VideoCodec = strings.ToLower(strings.TrimSpace(s.CodecName))
				info.PixFmt = strings.ToLower(strings.TrimSpace(s.PixFmt))
			}
		case "audio":
			if !info.HasAudio {
				info.HasAudio = true
				info.AudioCodec = strings.ToLower(strings.TrimSpace(s.CodecName))
			}
		}
	}
	return info, nil
}

func isAudioTarget(fmtName string) bool {
	switch fmtName {
	case "mp3", "aac", "wav", "flac", "ogg", "m4a", "opus":
		return true
	default:
		return false
	}
}

func audioCodecArgs(targetFmt string, opts *models.ConvertOptions) []string {
	var args []string
	switch targetFmt {
	case "mp3":
		args = append(args, "-c:a", "libmp3lame")
	case "aac":
		args = append(args, "-c:a", "aac", "-f", "adts")
	case "m4a":
		args = append(args, "-c:a", "aac", "-f", "mp4")
	case "wav":
		args = append(args, "-c:a", "pcm_s16le")
	case "flac":
		args = append(args, "-c:a", "flac")
	case "ogg":
		args = append(args, "-c:a", "libvorbis")
	case "opus":
		args = append(args, "-c:a", "libopus")
	}
	if targetFmt != "wav" && targetFmt != "flac" {
		br := "192k"
		if opts != nil && opts.Bitrate != nil {
			cand := strings.TrimSpace(*opts.Bitrate)
			if ffmpegBitrateRegex.MatchString(cand) {
				br = cand
			}
		}
		args = append(args, "-b:a", br)
	}
	return args
}

func videoCodecArgs(targetFmt string, opts *models.ConvertOptions) []string {
	var args []string
	if opts != nil && opts.Resolution != nil {
		if h := resolutionHeight(*opts.Resolution); h > 0 {
			args = append(args, "-vf", fmt.Sprintf("scale=-2:%d", h))
		}
	}
	crf := 23
	if targetFmt == "webm" {
		crf = 32
	}
	if opts != nil && opts.CRF != nil && *opts.CRF >= 0 && *opts.CRF <= 51 {
		crf = *opts.CRF
	}
	preset := resolveX264Preset()
	switch targetFmt {
	case "mp4", "mov":
		args = append(args, "-c:v", "libx264", "-preset", preset, "-pix_fmt", "yuv420p", "-crf", strconv.Itoa(crf))
		if targetFmt == "mp4" {
			args = append(args, "-movflags", "+faststart")
		}
	case "mkv":
		args = append(args, "-c:v", "libx264", "-preset", preset, "-crf", strconv.Itoa(crf))
	case "webm":
		args = append(args, "-c:v", "libvpx-vp9", "-b:v", "0", "-crf", strconv.Itoa(crf), "-cpu-used", "4", "-row-mt", "1", "-deadline", "good")
	}
	if opts != nil && opts.Bitrate != nil {
		cand := strings.TrimSpace(*opts.Bitrate)
		if ffmpegBitrateRegex.MatchString(cand) {
			args = append(args, "-b:v", cand)
		}
	}
	if opts != nil && opts.RemoveAudio != nil && *opts.RemoveAudio {
		args = append(args, "-an")
	} else {
		if targetFmt == "webm" {
			args = append(args, "-c:a", "libopus")
		} else {
			args = append(args, "-c:a", "aac")
		}
	}
	return args
}

func resolutionHeight(res string) int {
	switch strings.ToLower(strings.TrimSpace(res)) {
	case "1080p":
		return 1080
	case "720p":
		return 720
	case "480p":
		return 480
	case "360p":
		return 360
	default:
		return 0
	}
}

func probeDurationSeconds(ctx context.Context, jobDir, inPath string) (float64, error) {
	out, err := RunCommand(ctx, jobDir, "ffprobe",
		"-v", "error",
		"-show_entries", "format=duration",
		"-of", "default=noprint_wrappers=1:nokey=1",
		inPath,
	)
	if err != nil {
		return 0, err
	}
	val, err := strconv.ParseFloat(strings.TrimSpace(out), 64)
	if err != nil {
		return 0, err
	}
	return val, nil
}

// ParseFFmpegProgressLine parses a single `ffmpeg -progress pipe:1` line into a 0..99 percentage.
func ParseFFmpegProgressLine(line string, totalDurationSec float64) (int, bool) {
	trimmed := strings.TrimSpace(line)
	if !strings.HasPrefix(trimmed, "out_time_us=") {
		return 0, false
	}
	if totalDurationSec <= 0 {
		return 0, false
	}
	usStr := strings.TrimPrefix(trimmed, "out_time_us=")
	us, err := strconv.ParseInt(usStr, 10, 64)
	if err != nil || us < 0 {
		return 0, false
	}
	elapsedSec := float64(us) / 1_000_000.0
	pct := int((elapsedSec / totalDurationSec) * 99.0)
	if pct < 0 {
		pct = 0
	}
	if pct > 99 {
		pct = 99
	}
	return pct, true
}

func runFFmpegWithProgress(ctx context.Context, jobDir string, totalDurationSec float64, report ProgressReporter, args ...string) error {
	execBin, execArgs := wrapLowPriority("ffmpeg", args)
	cmd := exec.CommandContext(ctx, execBin, execArgs...)
	cmd.Dir = jobDir
	cmd.WaitDelay = 2 * time.Second

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr

	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start ffmpeg: %w", err)
	}

	lastPct := 0
	lastReport := time.Now()
	scanner := bufio.NewScanner(stdout)
	for scanner.Scan() {
		if pct, ok := ParseFFmpegProgressLine(scanner.Text(), totalDurationSec); ok {
			if pct >= lastPct+2 || time.Since(lastReport) >= time.Second {
				lastPct = pct
				lastReport = time.Now()
				if report != nil {
					_ = report(ctx, pct)
				}
			}
		}
	}

	if err := cmd.Wait(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if len(msg) > 512 {
			msg = msg[len(msg)-512:]
		}
		if msg != "" {
			return fmt.Errorf("ffmpeg failed: %w (%s)", err, msg)
		}
		return fmt.Errorf("ffmpeg failed: %w", err)
	}
	return nil
}

func parseTimestampToSeconds(ts string) float64 {
	if !strings.Contains(ts, ":") {
		v, _ := strconv.ParseFloat(ts, 64)
		return v
	}
	parts := strings.Split(ts, ":")
	total := 0.0
	for _, p := range parts {
		v, _ := strconv.ParseFloat(p, 64)
		total = total*60.0 + v
	}
	return total
}

func ensureExt(name, ext string) string {
	ext = strings.TrimPrefix(strings.ToLower(ext), ".")
	if strings.HasSuffix(strings.ToLower(name), "."+ext) {
		return name
	}
	return strings.TrimSuffix(name, filepath.Ext(name)) + "." + ext
}
