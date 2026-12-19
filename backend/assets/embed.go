package assets

import "embed"

// TemplatesFS embeds all built-in OOXML templates under templates/*.
//
//go:embed templates/*.docx templates/*.xlsx templates/*.pptx
var TemplatesFS embed.FS
