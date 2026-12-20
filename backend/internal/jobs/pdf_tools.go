package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/google/uuid"
	"github.com/pdfcpu/pdfcpu/pkg/api"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu/color"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu/model"
	"github.com/pdfcpu/pdfcpu/pkg/pdfcpu/types"
)

var (
	pdfPageRangeRegex = regexp.MustCompile(`^[0-9,\-\s]+$`)
	ocrLangsRegex     = regexp.MustCompile(`^[a-zA-Z0-9_+]{2,64}$`)
)

type pdfCompressPayload struct {
	NodeID         uuid.UUID  `json:"node_id"`
	Level          string     `json:"level"`
	SaveMode       string     `json:"save_mode"`
	TargetSpaceID  *uuid.UUID `json:"target_space_id,omitempty"`
	TargetParentID *uuid.UUID `json:"target_parent_id,omitempty"`
	OutputName     *string    `json:"output_name,omitempty"`
}

type pdfProtectPayload struct {
	NodeID         uuid.UUID  `json:"node_id"`
	UserPassword   string     `json:"user_password"`
	OwnerPassword  *string    `json:"owner_password,omitempty"`
	SaveMode       string     `json:"save_mode"`
	TargetSpaceID  *uuid.UUID `json:"target_space_id,omitempty"`
	TargetParentID *uuid.UUID `json:"target_parent_id,omitempty"`
	OutputName     *string    `json:"output_name,omitempty"`
}

type pdfUnlockPayload struct {
	NodeID         uuid.UUID  `json:"node_id"`
	Password       string     `json:"password"`
	SaveMode       string     `json:"save_mode"`
	TargetSpaceID  *uuid.UUID `json:"target_space_id,omitempty"`
	TargetParentID *uuid.UUID `json:"target_parent_id,omitempty"`
	OutputName     *string    `json:"output_name,omitempty"`
}

type pdfWatermarkPayload struct {
	NodeID         uuid.UUID  `json:"node_id"`
	Text           string     `json:"text"`
	Angle          *float64   `json:"angle,omitempty"`
	Opacity        *float64   `json:"opacity,omitempty"`
	FontSize       *int       `json:"font_size,omitempty"`
	Color          *string    `json:"color,omitempty"`
	PageRange      *string    `json:"page_range,omitempty"`
	SaveMode       string     `json:"save_mode"`
	TargetSpaceID  *uuid.UUID `json:"target_space_id,omitempty"`
	TargetParentID *uuid.UUID `json:"target_parent_id,omitempty"`
	OutputName     *string    `json:"output_name,omitempty"`
}

type pdfPageNumbersPayload struct {
	NodeID         uuid.UUID  `json:"node_id"`
	Position       string     `json:"position"`
	Format         *string    `json:"format,omitempty"`
	StartNumber    *int       `json:"start_number,omitempty"`
	FontSize       *int       `json:"font_size,omitempty"`
	SaveMode       string     `json:"save_mode"`
	TargetSpaceID  *uuid.UUID `json:"target_space_id,omitempty"`
	TargetParentID *uuid.UUID `json:"target_parent_id,omitempty"`
	OutputName     *string    `json:"output_name,omitempty"`
}

type pdfExtractPayload struct {
	NodeID         uuid.UUID  `json:"node_id"`
	PageRange      string     `json:"page_range"`
	TargetSpaceID  *uuid.UUID `json:"target_space_id,omitempty"`
	TargetParentID *uuid.UUID `json:"target_parent_id,omitempty"`
	OutputName     *string    `json:"output_name,omitempty"`
}

type pdfMergePayload struct {
	NodeIDs        []uuid.UUID `json:"node_ids"`
	TargetSpaceID  *uuid.UUID  `json:"target_space_id,omitempty"`
	TargetParentID *uuid.UUID  `json:"target_parent_id,omitempty"`
	OutputName     string      `json:"output_name"`
}

type pdfOcrPayload struct {
	NodeID         uuid.UUID  `json:"node_id"`
	Languages      *string    `json:"languages,omitempty"`
	SaveMode       string     `json:"save_mode"`
	TargetSpaceID  *uuid.UUID `json:"target_space_id,omitempty"`
	TargetParentID *uuid.UUID `json:"target_parent_id,omitempty"`
	OutputName     *string    `json:"output_name,omitempty"`
}

// -----------------------------------------------------------------------------
// pdf.compress
// -----------------------------------------------------------------------------

type PdfCompressProcessor struct{ Deps ProcessorDeps }

func (p *PdfCompressProcessor) Type() string { return "pdf.compress" }
func (p *PdfCompressProcessor) Descriptor() ProcessorDescriptor {
	return ProcessorDescriptor{
		Type:               p.Type(),
		Name:               "PDF Compress",
		Description:        "Compress a PDF using Ghostscript presets (low, medium, high)",
		SupportedMimeTypes: []string{"application/pdf"},
		Enabled:            true,
	}
}

func (p *PdfCompressProcessor) Process(ctx context.Context, req ProcessRequest) (ProcessResult, error) {
	var payload pdfCompressPayload
	if err := json.Unmarshal(req.Payload, &payload); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: invalid payload: %v", ErrSkipRetry, err)
	}
	nodeID := resolveSingleNodeID(payload.NodeID, req.InputNodeID)
	if nodeID == uuid.Nil {
		return ProcessResult{}, fmt.Errorf("%w: node_id is required", ErrSkipRetry)
	}
	preset := "/ebook"
	switch strings.ToLower(strings.TrimSpace(payload.Level)) {
	case "low":
		preset = "/printer"
	case "", "medium":
		preset = "/ebook"
	case "high":
		preset = "/screen"
	default:
		return ProcessResult{}, fmt.Errorf("%w: invalid compression level %q", ErrSkipRetry, payload.Level)
	}

	_ = req.Report(ctx, 10)
	node, diskPath, err := p.Deps.GetReadableNodePath(ctx, req.UserID, nodeID)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}
	if err := ValidateMagicForFormat(diskPath, "pdf"); err != nil {
		return ProcessResult{}, err
	}

	jobDir, cleanup, err := CreateJobTempDir(p.Deps.TempJobsDir, req.JobID)
	if err != nil {
		return ProcessResult{}, err
	}
	defer cleanup()

	inPath, err := CopyToJobTempFile(diskPath, jobDir, ".pdf")
	if err != nil {
		return ProcessResult{}, err
	}
	outPath, err := SafeJobFilePath(jobDir, ".pdf")
	if err != nil {
		return ProcessResult{}, err
	}

	_ = req.Report(ctx, 30)
	if _, err := RunCommand(ctx, jobDir, "gs",
		"-sDEVICE=pdfwrite",
		"-dCompatibilityLevel=1.4",
		"-dPDFSETTINGS="+preset,
		"-dSAFER",
		"-dNumRenderingThreads=1",
		"-dBufferSpace=50000000",
		"-dNOPAUSE",
		"-dQUIET",
		"-dBATCH",
		"-sOutputFile="+outPath,
		inPath,
	); err != nil {
		return ProcessResult{}, err
	}

	_ = req.Report(ctx, 85)
	saved, err := savePdfResult(ctx, p.Deps, req.UserID, node.ID, node.SpaceID, node.ParentID, node.Name, "_compressed.pdf", payload.SaveMode, payload.TargetSpaceID, payload.TargetParentID, payload.OutputName, outPath)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	origSize := node.SizeBytes
	savingsPct := 0.0
	if origSize > 0 {
		savingsPct = math.Round(((float64(origSize-saved.SizeBytes)/float64(origSize))*100)*100) / 100
	}

	return ProcessResult{
		OutputNodeID: &saved.NodeID,
		ResultJSON: map[string]any{
			"output_node_id":  saved.NodeID.String(),
			"space_id":        saved.SpaceID.String(),
			"parent_id":       uuidPtrString(saved.ParentID),
			"output_name":     saved.Name,
			"original_size":   origSize,
			"output_size":     saved.SizeBytes,
			"savings_percent": savingsPct,
		},
	}, nil
}

// -----------------------------------------------------------------------------
// pdf.protect
// -----------------------------------------------------------------------------

type PdfProtectProcessor struct{ Deps ProcessorDeps }

func (p *PdfProtectProcessor) Type() string { return "pdf.protect" }
func (p *PdfProtectProcessor) Descriptor() ProcessorDescriptor {
	return ProcessorDescriptor{
		Type:               p.Type(),
		Name:               "PDF Protect",
		Description:        "Encrypt a PDF with AES-256 password protection using qpdf",
		SupportedMimeTypes: []string{"application/pdf"},
		Enabled:            true,
	}
}

func (p *PdfProtectProcessor) Process(ctx context.Context, req ProcessRequest) (ProcessResult, error) {
	var payload pdfProtectPayload
	if err := json.Unmarshal(req.Payload, &payload); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: invalid payload: %v", ErrSkipRetry, err)
	}
	nodeID := resolveSingleNodeID(payload.NodeID, req.InputNodeID)
	if nodeID == uuid.Nil || payload.UserPassword == "" {
		return ProcessResult{}, fmt.Errorf("%w: node_id and user_password are required", ErrSkipRetry)
	}
	ownerPw := payload.UserPassword
	if payload.OwnerPassword != nil && *payload.OwnerPassword != "" {
		ownerPw = *payload.OwnerPassword
	}

	_ = req.Report(ctx, 10)
	node, diskPath, err := p.Deps.GetReadableNodePath(ctx, req.UserID, nodeID)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}
	if err := ValidateMagicForFormat(diskPath, "pdf"); err != nil {
		return ProcessResult{}, err
	}

	jobDir, cleanup, err := CreateJobTempDir(p.Deps.TempJobsDir, req.JobID)
	if err != nil {
		return ProcessResult{}, err
	}
	defer cleanup()

	inPath, err := CopyToJobTempFile(diskPath, jobDir, ".pdf")
	if err != nil {
		return ProcessResult{}, err
	}
	outPath, err := SafeJobFilePath(jobDir, ".pdf")
	if err != nil {
		return ProcessResult{}, err
	}

	_ = req.Report(ctx, 40)
	if err := runQpdfEncrypt(ctx, jobDir, inPath, outPath, payload.UserPassword, ownerPw); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	_ = req.Report(ctx, 85)
	saved, err := savePdfResult(ctx, p.Deps, req.UserID, node.ID, node.SpaceID, node.ParentID, node.Name, "_protected.pdf", payload.SaveMode, payload.TargetSpaceID, payload.TargetParentID, payload.OutputName, outPath)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	return pdfStandardResult(saved), nil
}

// -----------------------------------------------------------------------------
// pdf.unlock
// -----------------------------------------------------------------------------

type PdfUnlockProcessor struct{ Deps ProcessorDeps }

func (p *PdfUnlockProcessor) Type() string { return "pdf.unlock" }
func (p *PdfUnlockProcessor) Descriptor() ProcessorDescriptor {
	return ProcessorDescriptor{
		Type:               p.Type(),
		Name:               "PDF Unlock",
		Description:        "Decrypt a password-protected PDF using qpdf",
		SupportedMimeTypes: []string{"application/pdf"},
		Enabled:            true,
	}
}

func (p *PdfUnlockProcessor) Process(ctx context.Context, req ProcessRequest) (ProcessResult, error) {
	var payload pdfUnlockPayload
	if err := json.Unmarshal(req.Payload, &payload); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: invalid payload: %v", ErrSkipRetry, err)
	}
	nodeID := resolveSingleNodeID(payload.NodeID, req.InputNodeID)
	if nodeID == uuid.Nil || payload.Password == "" {
		return ProcessResult{}, fmt.Errorf("%w: node_id and password are required", ErrSkipRetry)
	}

	_ = req.Report(ctx, 10)
	node, diskPath, err := p.Deps.GetReadableNodePath(ctx, req.UserID, nodeID)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}
	if err := ValidateMagicForFormat(diskPath, "pdf"); err != nil {
		return ProcessResult{}, err
	}

	jobDir, cleanup, err := CreateJobTempDir(p.Deps.TempJobsDir, req.JobID)
	if err != nil {
		return ProcessResult{}, err
	}
	defer cleanup()

	inPath, err := CopyToJobTempFile(diskPath, jobDir, ".pdf")
	if err != nil {
		return ProcessResult{}, err
	}
	outPath, err := SafeJobFilePath(jobDir, ".pdf")
	if err != nil {
		return ProcessResult{}, err
	}

	_ = req.Report(ctx, 40)
	if err := runQpdfDecrypt(ctx, jobDir, inPath, outPath, payload.Password); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	_ = req.Report(ctx, 85)
	saved, err := savePdfResult(ctx, p.Deps, req.UserID, node.ID, node.SpaceID, node.ParentID, node.Name, "_unlocked.pdf", payload.SaveMode, payload.TargetSpaceID, payload.TargetParentID, payload.OutputName, outPath)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	return pdfStandardResult(saved), nil
}

// -----------------------------------------------------------------------------
// pdf.watermark
// -----------------------------------------------------------------------------

type PdfWatermarkProcessor struct{ Deps ProcessorDeps }

func (p *PdfWatermarkProcessor) Type() string { return "pdf.watermark" }
func (p *PdfWatermarkProcessor) Descriptor() ProcessorDescriptor {
	return ProcessorDescriptor{
		Type:               p.Type(),
		Name:               "PDF Watermark",
		Description:        "Apply a diagonal or positioned text watermark onto PDF pages",
		SupportedMimeTypes: []string{"application/pdf"},
		Enabled:            true,
	}
}

func (p *PdfWatermarkProcessor) Process(ctx context.Context, req ProcessRequest) (ProcessResult, error) {
	var payload pdfWatermarkPayload
	if err := json.Unmarshal(req.Payload, &payload); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: invalid payload: %v", ErrSkipRetry, err)
	}
	nodeID := resolveSingleNodeID(payload.NodeID, req.InputNodeID)
	text := strings.TrimSpace(payload.Text)
	if nodeID == uuid.Nil || text == "" {
		return ProcessResult{}, fmt.Errorf("%w: node_id and text are required", ErrSkipRetry)
	}

	_ = req.Report(ctx, 10)
	node, diskPath, err := p.Deps.GetReadableNodePath(ctx, req.UserID, nodeID)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}
	if err := ValidateMagicForFormat(diskPath, "pdf"); err != nil {
		return ProcessResult{}, err
	}

	jobDir, cleanup, err := CreateJobTempDir(p.Deps.TempJobsDir, req.JobID)
	if err != nil {
		return ProcessResult{}, err
	}
	defer cleanup()

	inPath, err := CopyToJobTempFile(diskPath, jobDir, ".pdf")
	if err != nil {
		return ProcessResult{}, err
	}
	outPath, err := SafeJobFilePath(jobDir, ".pdf")
	if err != nil {
		return ProcessResult{}, err
	}

	wm, err := api.TextWatermark(text, "", true, false, types.POINTS)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: invalid watermark text: %v", ErrSkipRetry, err)
	}
	wm.Pos = types.Center
	wm.FontName = "Helvetica"
	wm.FontSize = 48
	if payload.FontSize != nil && *payload.FontSize >= 6 && *payload.FontSize <= 200 {
		wm.FontSize = *payload.FontSize
	}
	wm.Scale = 1.0
	wm.ScaleAbs = true
	wm.Opacity = 0.3
	if payload.Opacity != nil && *payload.Opacity >= 0.05 && *payload.Opacity <= 1.0 {
		wm.Opacity = *payload.Opacity
	}
	wm.Rotation = -45
	wm.UserRotOrDiagonal = true
	if payload.Angle != nil && *payload.Angle >= -180 && *payload.Angle <= 180 {
		wm.Rotation = *payload.Angle
	}
	c := parseHexColorOrDefault(payload.Color, color.SimpleColor{R: 0.5, G: 0.5, B: 0.5})
	wm.Color = c
	wm.FillColor = c

	var selectedPages []string
	if payload.PageRange != nil && strings.TrimSpace(*payload.PageRange) != "" {
		cleanRange, err := sanitizePageRange(*payload.PageRange)
		if err != nil {
			return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
		}
		for _, part := range strings.Split(cleanRange, ",") {
			if p := strings.TrimSpace(part); p != "" {
				selectedPages = append(selectedPages, p)
			}
		}
	}

	_ = req.Report(ctx, 45)
	if err := api.AddWatermarksFile(inPath, outPath, selectedPages, wm, model.NewDefaultConfiguration()); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: pdfcpu watermark failed: %v", ErrSkipRetry, err)
	}

	_ = req.Report(ctx, 85)
	saved, err := savePdfResult(ctx, p.Deps, req.UserID, node.ID, node.SpaceID, node.ParentID, node.Name, "_watermarked.pdf", payload.SaveMode, payload.TargetSpaceID, payload.TargetParentID, payload.OutputName, outPath)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	return pdfStandardResult(saved), nil
}

// -----------------------------------------------------------------------------
// pdf.page_numbers
// -----------------------------------------------------------------------------

type PdfPageNumbersProcessor struct{ Deps ProcessorDeps }

func (p *PdfPageNumbersProcessor) Type() string { return "pdf.page_numbers" }
func (p *PdfPageNumbersProcessor) Descriptor() ProcessorDescriptor {
	return ProcessorDescriptor{
		Type:               p.Type(),
		Name:               "PDF Page Numbers",
		Description:        "Stamp sequential page numbers onto a PDF",
		SupportedMimeTypes: []string{"application/pdf"},
		Enabled:            true,
	}
}

func (p *PdfPageNumbersProcessor) Process(ctx context.Context, req ProcessRequest) (ProcessResult, error) {
	var payload pdfPageNumbersPayload
	if err := json.Unmarshal(req.Payload, &payload); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: invalid payload: %v", ErrSkipRetry, err)
	}
	nodeID := resolveSingleNodeID(payload.NodeID, req.InputNodeID)
	if nodeID == uuid.Nil {
		return ProcessResult{}, fmt.Errorf("%w: node_id is required", ErrSkipRetry)
	}

	pos := strings.ToLower(strings.TrimSpace(payload.Position))
	if pos == "" {
		pos = "bottom_center"
	}
	anchor, dx, dy, ok := mapPageNumberPosition(pos)
	if !ok {
		return ProcessResult{}, fmt.Errorf("%w: invalid page number position %q", ErrSkipRetry, payload.Position)
	}

	formatStr := "{n} / {total}"
	if payload.Format != nil && strings.TrimSpace(*payload.Format) != "" {
		formatStr = strings.TrimSpace(*payload.Format)
	}
	startNum := 1
	if payload.StartNumber != nil && *payload.StartNumber >= 1 {
		startNum = *payload.StartNumber
	}
	fontSize := 11
	if payload.FontSize != nil && *payload.FontSize >= 6 && *payload.FontSize <= 72 {
		fontSize = *payload.FontSize
	}

	_ = req.Report(ctx, 10)
	node, diskPath, err := p.Deps.GetReadableNodePath(ctx, req.UserID, nodeID)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}
	if err := ValidateMagicForFormat(diskPath, "pdf"); err != nil {
		return ProcessResult{}, err
	}

	jobDir, cleanup, err := CreateJobTempDir(p.Deps.TempJobsDir, req.JobID)
	if err != nil {
		return ProcessResult{}, err
	}
	defer cleanup()

	inPath, err := CopyToJobTempFile(diskPath, jobDir, ".pdf")
	if err != nil {
		return ProcessResult{}, err
	}
	outPath, err := SafeJobFilePath(jobDir, ".pdf")
	if err != nil {
		return ProcessResult{}, err
	}

	pageCount, err := api.PageCountFile(inPath)
	if err != nil || pageCount <= 0 {
		return ProcessResult{}, fmt.Errorf("%w: inspect PDF page count: %v", ErrSkipRetry, err)
	}

	wmMap := make(map[int]*model.Watermark, pageCount)
	totalDisplay := startNum + pageCount - 1
	for pageIdx := 1; pageIdx <= pageCount; pageIdx++ {
		num := startNum + pageIdx - 1
		label := formatPageNumberLabel(formatStr, num, totalDisplay)
		wm, err := api.TextWatermark(label, "", true, false, types.POINTS)
		if err != nil {
			return ProcessResult{}, fmt.Errorf("%w: build page number watermark: %v", ErrSkipRetry, err)
		}
		wm.Pos = anchor
		wm.Dx = dx
		wm.Dy = dy
		wm.FontName = "Helvetica"
		wm.FontSize = fontSize
		wm.Scale = 1.0
		wm.ScaleAbs = true
		wm.Opacity = 0.85
		wm.Rotation = 0
		wm.UserRotOrDiagonal = true
		c := color.SimpleColor{R: 0.2, G: 0.2, B: 0.2}
		wm.Color = c
		wm.FillColor = c
		wmMap[pageIdx] = wm
	}

	_ = req.Report(ctx, 50)
	if err := api.AddWatermarksMapFile(inPath, outPath, wmMap, model.NewDefaultConfiguration()); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: pdfcpu page numbers failed: %v", ErrSkipRetry, err)
	}

	_ = req.Report(ctx, 85)
	saved, err := savePdfResult(ctx, p.Deps, req.UserID, node.ID, node.SpaceID, node.ParentID, node.Name, "_numbered.pdf", payload.SaveMode, payload.TargetSpaceID, payload.TargetParentID, payload.OutputName, outPath)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	return pdfStandardResult(saved), nil
}

// -----------------------------------------------------------------------------
// pdf.extract
// -----------------------------------------------------------------------------

type PdfExtractProcessor struct{ Deps ProcessorDeps }

func (p *PdfExtractProcessor) Type() string { return "pdf.extract" }
func (p *PdfExtractProcessor) Descriptor() ProcessorDescriptor {
	return ProcessorDescriptor{
		Type:               p.Type(),
		Name:               "PDF Extract Pages",
		Description:        "Extract a specific page range into a new PDF file using qpdf",
		SupportedMimeTypes: []string{"application/pdf"},
		Enabled:            true,
	}
}

func (p *PdfExtractProcessor) Process(ctx context.Context, req ProcessRequest) (ProcessResult, error) {
	var payload pdfExtractPayload
	if err := json.Unmarshal(req.Payload, &payload); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: invalid payload: %v", ErrSkipRetry, err)
	}
	nodeID := resolveSingleNodeID(payload.NodeID, req.InputNodeID)
	if nodeID == uuid.Nil {
		return ProcessResult{}, fmt.Errorf("%w: node_id is required", ErrSkipRetry)
	}
	cleanRange, err := sanitizePageRange(payload.PageRange)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	_ = req.Report(ctx, 10)
	node, diskPath, err := p.Deps.GetReadableNodePath(ctx, req.UserID, nodeID)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}
	if err := ValidateMagicForFormat(diskPath, "pdf"); err != nil {
		return ProcessResult{}, err
	}

	jobDir, cleanup, err := CreateJobTempDir(p.Deps.TempJobsDir, req.JobID)
	if err != nil {
		return ProcessResult{}, err
	}
	defer cleanup()

	inPath, err := CopyToJobTempFile(diskPath, jobDir, ".pdf")
	if err != nil {
		return ProcessResult{}, err
	}
	outPath, err := SafeJobFilePath(jobDir, ".pdf")
	if err != nil {
		return ProcessResult{}, err
	}

	_ = req.Report(ctx, 40)
	if err := runQpdf(ctx, jobDir, outPath, inPath, "--pages", ".", cleanRange, "--", outPath); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	_ = req.Report(ctx, 85)
	saved, err := savePdfResult(ctx, p.Deps, req.UserID, node.ID, node.SpaceID, node.ParentID, node.Name, "_extracted.pdf", "copy", payload.TargetSpaceID, payload.TargetParentID, payload.OutputName, outPath)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	return pdfStandardResult(saved), nil
}

// -----------------------------------------------------------------------------
// pdf.merge
// -----------------------------------------------------------------------------

type PdfMergeProcessor struct{ Deps ProcessorDeps }

func (p *PdfMergeProcessor) Type() string { return "pdf.merge" }
func (p *PdfMergeProcessor) Descriptor() ProcessorDescriptor {
	return ProcessorDescriptor{
		Type:               p.Type(),
		Name:               "PDF Merge",
		Description:        "Merge multiple PDF documents into a single PDF using qpdf",
		SupportedMimeTypes: []string{"application/pdf"},
		Enabled:            true,
	}
}

func (p *PdfMergeProcessor) Process(ctx context.Context, req ProcessRequest) (ProcessResult, error) {
	var payload pdfMergePayload
	if err := json.Unmarshal(req.Payload, &payload); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: invalid payload: %v", ErrSkipRetry, err)
	}
	if len(payload.NodeIDs) < 2 {
		return ProcessResult{}, fmt.Errorf("%w: at least 2 node_ids are required", ErrSkipRetry)
	}

	jobDir, cleanup, err := CreateJobTempDir(p.Deps.TempJobsDir, req.JobID)
	if err != nil {
		return ProcessResult{}, err
	}
	defer cleanup()

	var targetSpaceID uuid.UUID
	var targetParentID *uuid.UUID
	inPaths := make([]string, 0, len(payload.NodeIDs))

	_ = req.Report(ctx, 10)
	for i, nid := range payload.NodeIDs {
		node, diskPath, err := p.Deps.GetReadableNodePath(ctx, req.UserID, nid)
		if err != nil {
			return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
		}
		if err := ValidateMagicForFormat(diskPath, "pdf"); err != nil {
			return ProcessResult{}, err
		}
		if i == 0 {
			targetSpaceID = node.SpaceID
			targetParentID = node.ParentID
		}
		cp, err := CopyToJobTempFile(diskPath, jobDir, ".pdf")
		if err != nil {
			return ProcessResult{}, err
		}
		inPaths = append(inPaths, cp)
	}

	if payload.TargetSpaceID != nil {
		targetSpaceID = *payload.TargetSpaceID
		targetParentID = payload.TargetParentID
	}

	outPath, err := SafeJobFilePath(jobDir, ".pdf")
	if err != nil {
		return ProcessResult{}, err
	}

	args := make([]string, 0, len(inPaths)+4)
	args = append(args, "--empty", "--pages")
	args = append(args, inPaths...)
	args = append(args, "--", outPath)

	_ = req.Report(ctx, 45)
	if err := runQpdf(ctx, jobDir, outPath, args...); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	outName := strings.TrimSpace(payload.OutputName)
	if outName == "" {
		outName = "merged.pdf"
	}
	if !strings.HasSuffix(strings.ToLower(outName), ".pdf") {
		outName += ".pdf"
	}

	_ = req.Report(ctx, 85)
	saved, err := p.Deps.SaveProcessedFromFile(ctx, req.UserID, targetSpaceID, targetParentID, outName, outPath)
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
			"merged_count":   len(payload.NodeIDs),
		},
	}, nil
}

// -----------------------------------------------------------------------------
// pdf.ocr
// -----------------------------------------------------------------------------

type PdfOcrProcessor struct {
	Deps    ProcessorDeps
	Enabled bool
}

func (p *PdfOcrProcessor) Type() string { return "pdf.ocr" }
func (p *PdfOcrProcessor) Descriptor() ProcessorDescriptor {
	return ProcessorDescriptor{
		Type:               p.Type(),
		Name:               "PDF OCR",
		Description:        "Add a searchable OCR text layer to scanned PDFs via ocrmypdf",
		SupportedMimeTypes: []string{"application/pdf"},
		Enabled:            p.Enabled,
	}
}

func (p *PdfOcrProcessor) Process(ctx context.Context, req ProcessRequest) (ProcessResult, error) {
	if !p.Enabled {
		return ProcessResult{}, fmt.Errorf("%w: pdf.ocr is disabled (ENABLE_OCR=false)", ErrSkipRetry)
	}
	var payload pdfOcrPayload
	if err := json.Unmarshal(req.Payload, &payload); err != nil {
		return ProcessResult{}, fmt.Errorf("%w: invalid payload: %v", ErrSkipRetry, err)
	}
	nodeID := resolveSingleNodeID(payload.NodeID, req.InputNodeID)
	if nodeID == uuid.Nil {
		return ProcessResult{}, fmt.Errorf("%w: node_id is required", ErrSkipRetry)
	}
	langs := "eng"
	if payload.Languages != nil && strings.TrimSpace(*payload.Languages) != "" {
		langs = strings.TrimSpace(*payload.Languages)
		if !ocrLangsRegex.MatchString(langs) {
			return ProcessResult{}, fmt.Errorf("%w: invalid OCR languages %q", ErrSkipRetry, langs)
		}
	}

	_ = req.Report(ctx, 10)
	node, diskPath, err := p.Deps.GetReadableNodePath(ctx, req.UserID, nodeID)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}
	if err := ValidateMagicForFormat(diskPath, "pdf"); err != nil {
		return ProcessResult{}, err
	}

	jobDir, cleanup, err := CreateJobTempDir(p.Deps.TempJobsDir, req.JobID)
	if err != nil {
		return ProcessResult{}, err
	}
	defer cleanup()

	inPath, err := CopyToJobTempFile(diskPath, jobDir, ".pdf")
	if err != nil {
		return ProcessResult{}, err
	}
	outPath, err := SafeJobFilePath(jobDir, ".pdf")
	if err != nil {
		return ProcessResult{}, err
	}

	_ = req.Report(ctx, 35)
	if _, err := RunCommand(ctx, jobDir, "ocrmypdf", "-l", langs, "--skip-text", inPath, outPath); err != nil {
		return ProcessResult{}, err
	}

	_ = req.Report(ctx, 85)
	saved, err := savePdfResult(ctx, p.Deps, req.UserID, node.ID, node.SpaceID, node.ParentID, node.Name, "_ocr.pdf", payload.SaveMode, payload.TargetSpaceID, payload.TargetParentID, payload.OutputName, outPath)
	if err != nil {
		return ProcessResult{}, fmt.Errorf("%w: %v", ErrSkipRetry, err)
	}

	return pdfStandardResult(saved), nil
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

func resolveSingleNodeID(primary uuid.UUID, fallback *uuid.UUID) uuid.UUID {
	if primary != uuid.Nil {
		return primary
	}
	if fallback != nil {
		return *fallback
	}
	return uuid.Nil
}

func runQpdfEncrypt(ctx context.Context, jobDir, inPath, outPath, userPw, ownerPw string) error {
	spec := map[string]any{
		"inputFile":  inPath,
		"outputFile": outPath,
		"encrypt": map[string]any{
			"userPassword":  userPw,
			"ownerPassword": ownerPw,
			"256bit":        map[string]any{},
		},
	}
	return runQpdfJobJSON(ctx, jobDir, outPath, spec)
}

func runQpdfDecrypt(ctx context.Context, jobDir, inPath, outPath, password string) error {
	spec := map[string]any{
		"inputFile":  inPath,
		"outputFile": outPath,
		"password":   password,
		"decrypt":    "",
	}
	return runQpdfJobJSON(ctx, jobDir, outPath, spec)
}

func runQpdfJobJSON(ctx context.Context, jobDir, outPath string, spec map[string]any) error {
	jobFile, err := SafeJobFilePath(jobDir, ".json")
	if err != nil {
		return err
	}
	raw, err := json.Marshal(spec)
	if err != nil {
		return err
	}
	if err := os.WriteFile(jobFile, raw, 0o600); err != nil {
		return err
	}
	defer func() { _ = os.Remove(jobFile) }()
	return runQpdf(ctx, jobDir, outPath, "--job-json-file="+jobFile)
}

func runQpdf(ctx context.Context, jobDir, outPath string, args ...string) error {
	_, err := RunCommand(ctx, jobDir, "qpdf", args...)
	if err == nil {
		return nil
	}
	// qpdf exits with code 3 when it succeeds with minor warnings.
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && exitErr.ExitCode() == 3 {
		if info, sErr := os.Stat(outPath); sErr == nil && info.Size() > 0 {
			return nil
		}
	}
	return err
}

func savePdfResult(ctx context.Context, deps ProcessorDeps, userID, srcNodeID, srcSpaceID uuid.UUID, srcParentID *uuid.UUID, srcName, defaultSuffix, saveMode string, targetSpaceID, targetParentID *uuid.UUID, outputName *string, outPath string) (SavedOutput, error) {
	if strings.EqualFold(strings.TrimSpace(saveMode), "new_version") {
		return deps.SaveProcessedNewVersionFromFile(ctx, userID, srcNodeID, outPath)
	}
	dstSpace := srcSpaceID
	dstParent := srcParentID
	if targetSpaceID != nil {
		dstSpace = *targetSpaceID
		dstParent = targetParentID
	}
	finalName := strings.TrimSuffix(srcName, filepath.Ext(srcName)) + defaultSuffix
	if outputName != nil && strings.TrimSpace(*outputName) != "" {
		finalName = strings.TrimSpace(*outputName)
		if !strings.HasSuffix(strings.ToLower(finalName), ".pdf") {
			finalName += ".pdf"
		}
	}
	return deps.SaveProcessedFromFile(ctx, userID, dstSpace, dstParent, finalName, outPath)
}

func pdfStandardResult(saved SavedOutput) ProcessResult {
	return ProcessResult{
		OutputNodeID: &saved.NodeID,
		ResultJSON: map[string]any{
			"output_node_id": saved.NodeID.String(),
			"space_id":       saved.SpaceID.String(),
			"parent_id":      uuidPtrString(saved.ParentID),
			"output_name":    saved.Name,
		},
	}
}

func sanitizePageRange(raw string) (string, error) {
	cleaned := strings.ReplaceAll(strings.TrimSpace(raw), " ", "")
	if cleaned == "" || !pdfPageRangeRegex.MatchString(cleaned) {
		return "", fmt.Errorf("invalid page_range %q", raw)
	}
	return cleaned, nil
}

func parseHexColorOrDefault(raw *string, fallback color.SimpleColor) color.SimpleColor {
	if raw == nil {
		return fallback
	}
	s := strings.TrimPrefix(strings.TrimSpace(*raw), "#")
	if len(s) != 6 {
		return fallback
	}
	r, err1 := strconv.ParseUint(s[0:2], 16, 8)
	g, err2 := strconv.ParseUint(s[2:4], 16, 8)
	b, err3 := strconv.ParseUint(s[4:6], 16, 8)
	if err1 != nil || err2 != nil || err3 != nil {
		return fallback
	}
	return color.SimpleColor{
		R: float32(r) / 255.0,
		G: float32(g) / 255.0,
		B: float32(b) / 255.0,
	}
}

func mapPageNumberPosition(pos string) (types.Anchor, float64, float64, bool) {
	switch pos {
	case "top_left":
		return types.TopLeft, 24, -18, true
	case "top_center":
		return types.TopCenter, 0, -18, true
	case "top_right":
		return types.TopRight, -24, -18, true
	case "bottom_left":
		return types.BottomLeft, 24, 18, true
	case "bottom_center":
		return types.BottomCenter, 0, 18, true
	case "bottom_right":
		return types.BottomRight, -24, 18, true
	default:
		return 0, 0, 0, false
	}
}

func formatPageNumberLabel(tmpl string, pageNum, totalPages int) string {
	r := strings.NewReplacer(
		"{n}", strconv.Itoa(pageNum),
		"{total}", strconv.Itoa(totalPages),
		"%p", strconv.Itoa(pageNum),
		"%P", strconv.Itoa(totalPages),
	)
	out := r.Replace(tmpl)
	if out == tmpl && !strings.Contains(tmpl, strconv.Itoa(pageNum)) {
		return fmt.Sprintf("%s %d", tmpl, pageNum)
	}
	return out
}
