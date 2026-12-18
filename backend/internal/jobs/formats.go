package jobs

import (
	"path/filepath"
	"slices"
	"strings"

	"github.com/nexdrive/backend/internal/models"
)

// ConvertEngine identifies which backend pipeline executes a conversion.
type ConvertEngine string

const (
	EngineImage      ConvertEngine = "imagemagick"
	EngineGotenberg  ConvertEngine = "gotenberg"
	EnginePandoc     ConvertEngine = "pandoc"
	EngineTabular    ConvertEngine = "go-tabular"
	EnginePDFExport  ConvertEngine = "poppler"
	EngineFFmpeg     ConvertEngine = "ffmpeg"
)

// ConvertRoute describes a validated source -> target conversion path.
type ConvertRoute struct {
	SourceFormat string
	TargetFormat string
	Category     string
	Engine       ConvertEngine
}

var (
	imageSourceFormats = []string{"png", "jpg", "jpeg", "webp", "heic", "heif", "avif", "tiff", "bmp", "gif", "svg", "ico"}
	imageTargetFormats = []string{"png", "jpg", "webp", "avif", "tiff", "bmp", "gif", "ico", "pdf"}
	imageOptions       = []string{"quality", "width", "height", "strip_exif", "dpi"}

	gotenbergOfficeSources = []string{"docx", "doc", "odt", "rtf", "xlsx", "xls", "ods", "pptx", "ppt", "odp", "html", "txt", "md"}

	pandocSources = []string{"md", "html", "docx", "odt", "rtf", "txt", "epub", "rst", "tex"}
	pandocTargets = []string{"docx", "html", "md", "txt", "odt", "rtf", "epub"}

	pdfExportTargets = []string{"png", "jpg", "webp", "txt", "docx"}
	pdfExportOptions = []string{"dpi", "page_range", "quality"}

	videoSources = []string{"mp4", "mkv", "webm", "mov", "avi", "m4v", "flv", "wmv"}
	videoTargets = []string{"mp4", "webm", "mkv", "mov", "gif", "mp3", "aac", "wav", "flac", "ogg", "m4a"}
	videoOptions = []string{"resolution", "crf", "remove_audio", "start_time", "end_time", "bitrate"}

	audioSources = []string{"mp3", "wav", "flac", "ogg", "m4a", "aac", "opus", "wma"}
	audioTargets = []string{"mp3", "wav", "flac", "ogg", "m4a", "aac", "opus"}
	audioOptions = []string{"bitrate", "start_time", "end_time"}
)

// NormalizeFormat normalizes format aliases and strips leading dots.
func NormalizeFormat(raw string) string {
	f := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(raw)), ".")
	switch f {
	case "jpeg":
		return "jpg"
	case "tif":
		return "tiff"
	case "htm":
		return "html"
	default:
		return f
	}
}

// SourceFormatFromFilename extracts the lowercase extension (or "tar.gz") from filename.
func SourceFormatFromFilename(filename string) string {
	lower := strings.ToLower(strings.TrimSpace(filename))
	if strings.HasSuffix(lower, ".tar.gz") {
		return "tar.gz"
	}
	ext := strings.TrimPrefix(filepath.Ext(lower), ".")
	if ext == "tif" {
		return "tiff"
	}
	if ext == "htm" {
		return "html"
	}
	return ext
}

// IsImageFormat reports whether format is a supported raster/vector image source format.
func IsImageFormat(format string) bool {
	f := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(format)), ".")
	return slices.Contains(imageSourceFormats, f)
}

// BuildConvertFormatsResponse constructs the GET /api/v1/convert/formats payload.
func BuildConvertFormatsResponse(ocrEnabled, gotenbergEnabled bool) models.ConvertFormatsResponse {
	rules := make([]models.ConvertFormatRule, 0, 48)

	// 1. Images
	for _, src := range imageSourceFormats {
		eng := "imagemagick"
		if src == "heic" || src == "heif" {
			eng = "heif-convert"
		}
		rules = append(rules, models.ConvertFormatRule{
			SourceFormat:     src,
			Category:         "image",
			TargetFormats:    append([]string(nil), imageTargetFormats...),
			Engine:           eng,
			SupportedOptions: append([]string(nil), imageOptions...),
		})
	}

	// 2. Documents, Markup & Tabular (merged per source_format so lookups are unambiguous)
	docSet := make([]string, 0)
	// Office-only formats (Gotenberg -> pdf)
	for _, src := range []string{"doc", "xls", "pptx", "ppt", "odp"} {
		docSet = append(docSet, src)
		targets := []string{}
		if gotenbergEnabled {
			targets = []string{"pdf"}
		}
		rules = append(rules, models.ConvertFormatRule{
			SourceFormat:     src,
			Category:         "document",
			TargetFormats:    targets,
			Engine:           "gotenberg",
			SupportedOptions: []string{"dpi"},
		})
	}
	// Dual Office + Pandoc formats
	for _, src := range []string{"docx", "odt", "rtf"} {
		docSet = append(docSet, src)
		targets := make([]string, 0, len(pandocTargets)+1)
		if gotenbergEnabled {
			targets = append(targets, "pdf")
		}
		for _, t := range pandocTargets {
			if t != src {
				targets = append(targets, t)
			}
		}
		rules = append(rules, models.ConvertFormatRule{
			SourceFormat:     src,
			Category:         "document",
			TargetFormats:    targets,
			Engine:           "gotenberg+pandoc",
			SupportedOptions: []string{"dpi"},
		})
	}
	// Markup & text formats
	for _, src := range []string{"md", "html", "txt", "epub", "rst", "tex"} {
		docSet = append(docSet, src)
		targets := make([]string, 0, len(pandocTargets)+1)
		if gotenbergEnabled && (src == "md" || src == "html" || src == "txt") {
			targets = append(targets, "pdf")
		}
		for _, t := range pandocTargets {
			if t != src {
				targets = append(targets, t)
			}
		}
		rules = append(rules, models.ConvertFormatRule{
			SourceFormat:  src,
			Category:      "markup",
			TargetFormats: targets,
			Engine:        "pandoc",
		})
	}
	// Tabular formats
	for _, src := range []string{"csv", "tsv", "xlsx", "ods"} {
		docSet = append(docSet, src)
		var targets []string
		switch src {
		case "csv":
			targets = []string{"xlsx"}
		case "tsv":
			targets = []string{"csv", "xlsx"}
		case "xlsx":
			targets = []string{"csv"}
		case "ods":
			targets = []string{}
		}
		if gotenbergEnabled {
			targets = append(targets, "pdf")
		}
		rules = append(rules, models.ConvertFormatRule{
			SourceFormat:  src,
			Category:      "tabular",
			TargetFormats: targets,
			Engine:        "go-tabular",
		})
	}

	// 3. PDF Export
	rules = append(rules, models.ConvertFormatRule{
		SourceFormat:     "pdf",
		Category:         "pdf",
		TargetFormats:    append([]string(nil), pdfExportTargets...),
		Engine:           "poppler",
		SupportedOptions: append([]string(nil), pdfExportOptions...),
	})

	// 4. Video
	for _, src := range videoSources {
		rules = append(rules, models.ConvertFormatRule{
			SourceFormat:     src,
			Category:         "video",
			TargetFormats:    append([]string(nil), videoTargets...),
			Engine:           "ffmpeg",
			SupportedOptions: append([]string(nil), videoOptions...),
		})
	}

	// 5. Audio
	for _, src := range audioSources {
		rules = append(rules, models.ConvertFormatRule{
			SourceFormat:     src,
			Category:         "audio",
			TargetFormats:    append([]string(nil), audioTargets...),
			Engine:           "ffmpeg",
			SupportedOptions: append([]string(nil), audioOptions...),
		})
	}

	return models.ConvertFormatsResponse{
		OCREnabled:       ocrEnabled,
		GotenbergEnabled: gotenbergEnabled,
		ImageFormats:     append([]string(nil), imageSourceFormats...),
		DocumentFormats:  docSet,
		PDFExportFormats: append([]string(nil), pdfExportTargets...),
		VideoFormats:     append([]string(nil), videoSources...),
		AudioFormats:     append([]string(nil), audioSources...),
		Rules:            rules,
	}
}

// LookupConvertRoute resolves the conversion category and engine for a source -> target pair.
func LookupConvertRoute(srcExt, targetExt string, gotenbergEnabled bool) (ConvertRoute, bool) {
	rawSrc := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(srcExt)), ".")
	src := NormalizeFormat(rawSrc)
	tgt := NormalizeFormat(targetExt)
	if src == "" || tgt == "" {
		return ConvertRoute{}, false
	}

	// Images
	if IsImageFormat(rawSrc) && slices.Contains(imageTargetFormats, tgt) {
		return ConvertRoute{SourceFormat: rawSrc, TargetFormat: tgt, Category: "image", Engine: EngineImage}, true
	}

	// PDF Export
	if src == "pdf" && slices.Contains(pdfExportTargets, tgt) {
		return ConvertRoute{SourceFormat: "pdf", TargetFormat: tgt, Category: "pdf", Engine: EnginePDFExport}, true
	}

	// Tabular Go CSV/TSV <-> XLSX
	if (src == "csv" && tgt == "xlsx") || (src == "tsv" && (tgt == "xlsx" || tgt == "csv")) || (src == "xlsx" && tgt == "csv") {
		return ConvertRoute{SourceFormat: src, TargetFormat: tgt, Category: "tabular", Engine: EngineTabular}, true
	}

	// Gotenberg -> PDF
	if tgt == "pdf" && slices.Contains(gotenbergOfficeSources, src) {
		if !gotenbergEnabled {
			return ConvertRoute{}, false
		}
		return ConvertRoute{SourceFormat: src, TargetFormat: "pdf", Category: "document", Engine: EngineGotenberg}, true
	}

	// Pandoc markup & docs
	if slices.Contains(pandocSources, src) && slices.Contains(pandocTargets, tgt) && src != tgt {
		return ConvertRoute{SourceFormat: src, TargetFormat: tgt, Category: "markup", Engine: EnginePandoc}, true
	}

	// Video
	if slices.Contains(videoSources, src) && slices.Contains(videoTargets, tgt) {
		return ConvertRoute{SourceFormat: src, TargetFormat: tgt, Category: "video", Engine: EngineFFmpeg}, true
	}

	// Audio
	if slices.Contains(audioSources, src) && slices.Contains(audioTargets, tgt) {
		return ConvertRoute{SourceFormat: src, TargetFormat: tgt, Category: "audio", Engine: EngineFFmpeg}, true
	}

	return ConvertRoute{}, false
}
