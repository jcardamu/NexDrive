package jobs

import (
	"bytes"
	"context"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/google/uuid"
	_ "golang.org/x/image/bmp"
	"golang.org/x/image/draw"
	_ "golang.org/x/image/tiff"
	_ "golang.org/x/image/webp"

	"github.com/nexdrive/backend/internal/events"
)

const (
	MaxThumbnailDim     = 300
	thumbnailWebPQual   = "75"
	pdfThumbScaleToPx   = "600"
	pdfThumbDPI         = "72"
)

// WebPEncoder encodes a PNG byte slice into a WebP file at dstPath.
type WebPEncoder func(ctx context.Context, pngBytes []byte, dstPath string) error

// PDFRenderer renders page 1 of a PDF into a PNG byte slice.
type PDFRenderer func(ctx context.Context, pdfPath string) ([]byte, error)

// ThumbnailGenerator creates 300px WebP previews for supported images and PDFs.
type ThumbnailGenerator struct {
	Deps        ProcessorDeps
	EncodeWebP  WebPEncoder
	RenderPDF   PDFRenderer
	MaxDim      int
	DirectCwebp bool
}

func NewThumbnailGenerator(deps ProcessorDeps) *ThumbnailGenerator {
	return &ThumbnailGenerator{
		Deps:        deps,
		EncodeWebP:  encodeWithCwebp,
		RenderPDF:   renderPDFWithPdftoppm,
		MaxDim:      MaxThumbnailDim,
		DirectCwebp: true,
	}
}

// IsPreviewableMime reports whether NexDrive generates thumbnails for the given MIME type.
func IsPreviewableMime(mimeType string) bool {
	m := strings.ToLower(strings.TrimSpace(strings.SplitN(mimeType, ";", 2)[0]))
	switch m {
	case "image/jpeg", "image/jpg", "image/png", "image/gif", "image/webp", "image/bmp", "image/tiff", "application/pdf":
		return true
	default:
		return false
	}
}

// fitDimensions computes aspect-ratio-preserving dimensions inside maxDim x maxDim without upscaling.
func fitDimensions(w, h, maxDim int) (int, int, bool) {
	if maxDim <= 0 {
		maxDim = MaxThumbnailDim
	}
	if w <= 0 || h <= 0 {
		return w, h, false
	}
	if w <= maxDim && h <= maxDim {
		return w, h, false
	}

	var newW, newH int
	if w >= h {
		newW = maxDim
		newH = int(float64(h) * float64(maxDim) / float64(w))
	} else {
		newH = maxDim
		newW = int(float64(w) * float64(maxDim) / float64(h))
	}
	if newW < 1 {
		newW = 1
	}
	if newH < 1 {
		newH = 1
	}
	return newW, newH, true
}

// ResizeFit scales src to fit inside maxDim x maxDim while preserving aspect ratio.
func ResizeFit(src image.Image, maxDim int) image.Image {
	b := src.Bounds()
	newW, newH, needsResize := fitDimensions(b.Dx(), b.Dy(), maxDim)
	if !needsResize {
		return src
	}

	dst := image.NewNRGBA(image.Rect(0, 0, newW, newH))
	draw.BiLinear.Scale(dst, dst.Bounds(), src, b, draw.Over, nil)
	return dst
}

func isDirectCwebpMime(mime string) bool {
	switch mime {
	case "image/jpeg", "image/jpg", "image/png", "image/tiff", "image/webp":
		return true
	default:
		return false
	}
}

func buildDirectCwebpArgs(srcPath, dstPath string, maxDim int, width, height int) []string {
	// cwebp preserves PNG/WebP alpha channels natively by default (do not pass -noalpha or -blend_alpha).
	args := []string{"-quiet", "-q", thumbnailWebPQual, "-low_memory"}
	if newW, newH, needsResize := fitDimensions(width, height, maxDim); needsResize {
		args = append(args, "-resize", strconv.Itoa(newW), strconv.Itoa(newH))
	}
	args = append(args, srcPath, "-o", dstPath)
	return args
}

func decodeImageDimensions(srcPath string) (int, int, error) {
	f, err := os.Open(srcPath)
	if err != nil {
		return 0, 0, err
	}
	defer f.Close()
	cfg, _, err := image.DecodeConfig(f)
	if err != nil {
		return 0, 0, err
	}
	return cfg.Width, cfg.Height, nil
}

func encodeFileDirectWithCwebp(ctx context.Context, srcPath, dstPath string, maxDim int) error {
	w, h, err := decodeImageDimensions(srcPath)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return err
	}
	args := buildDirectCwebpArgs(srcPath, dstPath, maxDim, w, h)
	if _, err := RunCommand(ctx, "", "cwebp", args...); err != nil {
		return err
	}
	return nil
}

// GenerateFromFile decodes srcPath (image or PDF), resizes to max 300px, and writes WebP to dstPath.
func (g *ThumbnailGenerator) GenerateFromFile(ctx context.Context, srcPath, mimeType, dstPath string) error {
	m := strings.ToLower(strings.TrimSpace(strings.SplitN(mimeType, ";", 2)[0]))
	var img image.Image
	var err error

	if m == "application/pdf" {
		// Fast direct path: pdftoppm (-r 72 -scale-to 600) -> cwebp (-resize) without Go pixel decode/re-encode.
		if g.DirectCwebp {
			if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
				return err
			}
			tmpDir, tErr := os.MkdirTemp("", "nexdrive-pdf-*")
			if tErr != nil {
				return tErr
			}
			defer os.RemoveAll(tmpDir)
			prefix := filepath.Join(tmpDir, "page")
			if _, rErr := RunCommand(ctx, tmpDir, "pdftoppm", "-png", "-r", pdfThumbDPI, "-scale-to", pdfThumbScaleToPx, "-f", "1", "-l", "1", "-singlefile", srcPath, prefix); rErr != nil {
				return rErr
			}
			if cErr := encodeFileDirectWithCwebp(ctx, prefix+".png", dstPath, g.MaxDim); cErr == nil {
				return nil
			}
			// Fall back to Go decode + BiLinear + EncodeWebP if direct cwebp path fails.
			pngBytes, rErr := os.ReadFile(prefix + ".png")
			if rErr != nil {
				return rErr
			}
			img, _, err = image.Decode(bytes.NewReader(pngBytes))
			if err != nil {
				return fmt.Errorf("decode rendered pdf png: %w", err)
			}
		} else {
			if g.RenderPDF == nil {
				return fmt.Errorf("pdf renderer unavailable")
			}
			pngBytes, rErr := g.RenderPDF(ctx, srcPath)
			if rErr != nil {
				return rErr
			}
			img, _, err = image.Decode(bytes.NewReader(pngBytes))
			if err != nil {
				return fmt.Errorf("decode rendered pdf png: %w", err)
			}
		}
	} else {
		// Fast direct path for formats natively supported by cwebp (avoids full Go decode + PNG re-encode).
		if g.DirectCwebp && isDirectCwebpMime(m) {
			if cErr := encodeFileDirectWithCwebp(ctx, srcPath, dstPath, g.MaxDim); cErr == nil {
				return nil
			}
		}
		f, oErr := os.Open(srcPath)
		if oErr != nil {
			return oErr
		}
		defer f.Close()
		img, _, err = image.Decode(f)
		if err != nil {
			return fmt.Errorf("decode image (%s): %w", m, err)
		}
	}

	resized := ResizeFit(img, g.MaxDim)
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, resized); err != nil {
		return fmt.Errorf("encode png buffer: %w", err)
	}

	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return err
	}
	if g.EncodeWebP == nil {
		return fmt.Errorf("webp encoder unavailable")
	}
	return g.EncodeWebP(ctx, pngBuf.Bytes(), dstPath)
}

// ProcessNode generates a thumbnail for a specific node + version and updates DB + SSE.
func (g *ThumbnailGenerator) ProcessNode(ctx context.Context, nodeID, versionID uuid.UUID) error {
	var spaceID uuid.UUID
	var mimeType, storageKey string
	err := g.Deps.Pool.QueryRow(ctx, `
		SELECT n.space_id, n.mime_type, nv.storage_key
		FROM nodes n
		JOIN node_versions nv ON nv.id = $2 AND nv.node_id = n.id
		WHERE n.id = $1 AND n.trashed_at IS NULL
	`, nodeID, versionID).Scan(&spaceID, &mimeType, &storageKey)
	if err != nil {
		return fmt.Errorf("load node version for thumbnail: %w", err)
	}

	if !IsPreviewableMime(mimeType) {
		_, _ = g.Deps.Pool.Exec(ctx, `UPDATE nodes SET thumbnail_status = 'none' WHERE id = $1`, nodeID)
		return nil
	}

	srcPath, err := g.Deps.Storage.ResolveStorageKey(storageKey)
	if err != nil {
		g.markFailed(ctx, spaceID, nodeID, versionID)
		return err
	}
	dstPath, err := g.Deps.Storage.ThumbnailPath(nodeID, versionID)
	if err != nil {
		g.markFailed(ctx, spaceID, nodeID, versionID)
		return err
	}

	if err := g.GenerateFromFile(ctx, srcPath, mimeType, dstPath); err != nil {
		g.markFailed(ctx, spaceID, nodeID, versionID)
		return err
	}

	if _, err := g.Deps.Pool.Exec(ctx, `
		UPDATE nodes SET thumbnail_status = 'ready', updated_at = NOW()
		WHERE id = $1 AND current_version_id = $2
	`, nodeID, versionID); err != nil {
		return err
	}

	if g.Deps.Events != nil {
		g.Deps.Events.PublishToSpace(ctx, spaceID, events.Envelope{
			Event:     "thumbnail.ready",
			SpaceID:   spaceID.String(),
			NodeID:    nodeID.String(),
			VersionID: versionID.String(),
			ThumbStat: "ready",
		})
	}
	return nil
}

func (g *ThumbnailGenerator) markFailed(ctx context.Context, spaceID, nodeID, versionID uuid.UUID) {
	_, _ = g.Deps.Pool.Exec(ctx, `
		UPDATE nodes SET thumbnail_status = 'failed'
		WHERE id = $1 AND current_version_id = $2
	`, nodeID, versionID)
	if g.Deps.Events != nil {
		g.Deps.Events.PublishToSpace(ctx, spaceID, events.Envelope{
			Event:     "thumbnail.ready",
			SpaceID:   spaceID.String(),
			NodeID:    nodeID.String(),
			VersionID: versionID.String(),
			ThumbStat: "failed",
		})
	}
}

func encodeWithCwebp(ctx context.Context, pngBytes []byte, dstPath string) error {
	// cwebp preserves alpha channels from PNG stdin natively by default (do not pass -noalpha or -blend_alpha).
	execBin, execArgs := wrapLowPriority("cwebp", []string{"-quiet", "-q", thumbnailWebPQual, "-low_memory", "-o", dstPath, "--", "-"})
	cmd := exec.CommandContext(ctx, execBin, execArgs...)
	cmd.Stdin = bytes.NewReader(pngBytes)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("cwebp failed: %w (%s)", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}

func renderPDFWithPdftoppm(ctx context.Context, pdfPath string) ([]byte, error) {
	tmpDir, err := os.MkdirTemp("", "nexdrive-pdf-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmpDir)

	prefix := filepath.Join(tmpDir, "page")
	if _, err := RunCommand(ctx, tmpDir, "pdftoppm", "-png", "-r", pdfThumbDPI, "-scale-to", pdfThumbScaleToPx, "-f", "1", "-l", "1", "-singlefile", pdfPath, prefix); err != nil {
		return nil, err
	}
	return os.ReadFile(prefix + ".png")
}

// ThumbnailProcessor exposes thumbnail generation as a registered FileProcessor (`thumbnail.generate`).
type ThumbnailProcessor struct {
	Gen *ThumbnailGenerator
}

func (p *ThumbnailProcessor) Type() string { return "thumbnail.generate" }

func (p *ThumbnailProcessor) Descriptor() ProcessorDescriptor {
	return ProcessorDescriptor{
		Type:        p.Type(),
		Name:        "Thumbnail Generator",
		Description: "Generate 300px WebP preview thumbnail for images and PDFs",
		SupportedMimeTypes: []string{
			"image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp", "image/tiff", "application/pdf",
		},
		Enabled: true,
	}
}

func (p *ThumbnailProcessor) Process(ctx context.Context, req ProcessRequest) (ProcessResult, error) {
	if req.InputNodeID == nil {
		return ProcessResult{}, fmt.Errorf("input_node_id is required")
	}
	_ = req.Report(ctx, 10)
	node, _, err := p.Gen.Deps.GetReadableNodePath(ctx, req.UserID, *req.InputNodeID)
	if err != nil {
		return ProcessResult{}, err
	}
	_ = req.Report(ctx, 35)
	if err := p.Gen.ProcessNode(ctx, node.ID, *node.CurrentVersionID); err != nil {
		return ProcessResult{}, err
	}
	_ = req.Report(ctx, 100)
	return ProcessResult{}, nil
}
