package handlers

import (
	"net/http"

	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/office"
)

// CapabilitiesResponse matches OpenAPI CapabilitiesResponse.
type CapabilitiesResponse struct {
	OfficeEnabled         bool     `json:"office_enabled"`
	OfficeReady           bool     `json:"office_ready"`
	OfficeStarting        bool     `json:"office_starting"`
	OfficeSleeping        bool     `json:"office_sleeping"`
	OfficeAutoSleep       bool     `json:"office_autosleep"`
	MarkdownEditorEnabled bool     `json:"markdown_editor_enabled"`
	PDFStudioEnabled      bool     `json:"pdf_studio_enabled"`
	ImageStudioEnabled    bool     `json:"image_studio_enabled"`
	ConverterEnabled      bool     `json:"converter_enabled"`
	AntivirusEnabled      bool     `json:"antivirus_enabled"`
	OfficeExtensions      []string `json:"office_extensions"`
}

// GetCapabilities serves GET /api/v1/capabilities (public, unauthenticated, always 200 OK).
func (h *Handler) GetCapabilities(w http.ResponseWriter, r *http.Request) {
	officeEnabled := h.Office != nil && h.Office.Enabled()
	officeReady := false
	officeStarting := false
	officeSleeping := false
	officeAutoSleep := false
	exts := []string{}

	if officeEnabled {
		st := h.Office.HealthCache.Status(r.Context())
		officeReady = st.Ready
		officeSleeping = st.Sleeping
		officeAutoSleep = st.AutoSleepEnabled
		// CRITICAL: Never report office_starting=true while sleeping so clients do not poll at rest.
		officeStarting = st.Starting && !st.Sleeping
		exts = append([]string(nil), office.SupportedExtensions...)
	}

	converterEnabled := h.Cfg != nil && h.Cfg.GotenbergURL != ""
	antivirusEnabled := h.Cfg != nil && h.Cfg.EnableAntivirus

	models.WriteJSON(w, http.StatusOK, CapabilitiesResponse{
		OfficeEnabled:         officeEnabled,
		OfficeReady:           officeReady,
		OfficeStarting:        officeStarting,
		OfficeSleeping:        officeSleeping,
		OfficeAutoSleep:       officeAutoSleep,
		MarkdownEditorEnabled: true,
		PDFStudioEnabled:      true,
		ImageStudioEnabled:    true,
		ConverterEnabled:      converterEnabled,
		AntivirusEnabled:      antivirusEnabled,
		OfficeExtensions:      exts,
	})
}
