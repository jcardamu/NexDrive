package office

import (
	"fmt"
	"strings"

	"github.com/nexdrive/backend/assets"
)

// TemplateMeta describes a built-in embedded OOXML template.
type TemplateMeta struct {
	ID          string `json:"id"`
	Source      string `json:"source"`
	Filename    string `json:"-"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Category    string `json:"category"`
	DocType     string `json:"doc_type"`
	Extension   string `json:"extension"`
	MimeType    string `json:"mime_type"`
	SizeBytes   int64  `json:"size_bytes"`
}

var builtinCatalog = []TemplateMeta{
	{
		ID:          "blank-docx",
		Source:      "builtin",
		Filename:    "templates/blank.docx",
		Name:        "Documento en blanco",
		Description: "Documento Word limpio listo para editar",
		Category:    "blank",
		DocType:     "word",
		Extension:   "docx",
		MimeType:    MimeForExt("docx"),
	},
	{
		ID:          "blank-xlsx",
		Source:      "builtin",
		Filename:    "templates/blank.xlsx",
		Name:        "Hoja de cálculo en blanco",
		Description: "Libro Excel vacío listo para trabajar",
		Category:    "blank",
		DocType:     "cell",
		Extension:   "xlsx",
		MimeType:    MimeForExt("xlsx"),
	},
	{
		ID:          "blank-pptx",
		Source:      "builtin",
		Filename:    "templates/blank.pptx",
		Name:        "Presentación en blanco",
		Description: "Presentación PowerPoint 16:9 vacía",
		Category:    "blank",
		DocType:     "slide",
		Extension:   "pptx",
		MimeType:    MimeForExt("pptx"),
	},
	{
		ID:          "carta-formal",
		Source:      "builtin",
		Filename:    "templates/carta-formal.docx",
		Name:        "Carta formal",
		Description: "Membrete, fecha, destinatario, cuerpo y firma",
		Category:    "business",
		DocType:     "word",
		Extension:   "docx",
		MimeType:    MimeForExt("docx"),
	},
	{
		ID:          "cv-moderno",
		Source:      "builtin",
		Filename:    "templates/cv-moderno.docx",
		Name:        "CV moderno",
		Description: "Currículum vitae profesional con perfil, experiencia, formación e idiomas",
		Category:    "personal",
		DocType:     "word",
		Extension:   "docx",
		MimeType:    MimeForExt("docx"),
	},
	{
		ID:          "acta-reunion",
		Source:      "builtin",
		Filename:    "templates/acta-reunion.docx",
		Name:        "Acta de reunión",
		Description: "Fecha, asistentes, orden del día, acuerdos y tabla de tareas",
		Category:    "business",
		DocType:     "word",
		Extension:   "docx",
		MimeType:    MimeForExt("docx"),
	},
	{
		ID:          "factura-presupuesto",
		Source:      "builtin",
		Filename:    "templates/factura-presupuesto.xlsx",
		Name:        "Factura / Presupuesto",
		Description: "Conceptos, cantidades, precios, fórmulas SUM y cálculo automático de 21% IVA",
		Category:    "finance",
		DocType:     "cell",
		Extension:   "xlsx",
		MimeType:    MimeForExt("xlsx"),
	},
	{
		ID:          "gastos-mensuales",
		Source:      "builtin",
		Filename:    "templates/gastos-mensuales.xlsx",
		Name:        "Control de gastos mensuales",
		Description: "Categorías de presupuesto frente a gasto real con fórmulas SUM",
		Category:    "finance",
		DocType:     "cell",
		Extension:   "xlsx",
		MimeType:    MimeForExt("xlsx"),
	},
	{
		ID:          "presentacion-ejecutiva",
		Source:      "builtin",
		Filename:    "templates/presentacion-ejecutiva.pptx",
		Name:        "Presentación ejecutiva",
		Description: "Portada, agenda, métricas clave, hoja de ruta y cierre (16:9)",
		Category:    "business",
		DocType:     "slide",
		Extension:   "pptx",
		MimeType:    MimeForExt("pptx"),
	},
}

var templateAliases = map[string]string{
	"curriculum-vitae":    "cv-moderno",
	"presupuesto-mensual": "gastos-mensuales",
}

// BuiltinTemplates returns metadata for all embedded OOXML templates with accurate byte sizes.
func BuiltinTemplates() []TemplateMeta {
	out := make([]TemplateMeta, 0, len(builtinCatalog))
	for _, meta := range builtinCatalog {
		if data, err := assets.TemplatesFS.ReadFile(meta.Filename); err == nil {
			meta.SizeBytes = int64(len(data))
		}
		out = append(out, meta)
	}
	return out
}

// LookupBuiltinTemplate finds a built-in template by canonical ID (or supported alias).
func LookupBuiltinTemplate(id string) (TemplateMeta, bool) {
	norm := strings.ToLower(strings.TrimSpace(id))
	if alias, ok := templateAliases[norm]; ok {
		norm = alias
	}
	for _, meta := range builtinCatalog {
		if meta.ID == norm {
			if data, err := assets.TemplatesFS.ReadFile(meta.Filename); err == nil {
				meta.SizeBytes = int64(len(data))
			}
			return meta, true
		}
	}
	return TemplateMeta{}, false
}

// ReadBuiltinTemplate returns metadata and raw OOXML bytes for a built-in template ID.
func ReadBuiltinTemplate(id string) (TemplateMeta, []byte, error) {
	meta, ok := LookupBuiltinTemplate(id)
	if !ok {
		return TemplateMeta{}, nil, fmt.Errorf("unknown builtin template: %s", id)
	}
	data, err := assets.TemplatesFS.ReadFile(meta.Filename)
	if err != nil {
		return TemplateMeta{}, nil, err
	}
	meta.SizeBytes = int64(len(data))
	return meta, data, nil
}
