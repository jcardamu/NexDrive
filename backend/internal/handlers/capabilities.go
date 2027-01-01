package handlers

import (
	"net/http"

	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/office"
)

// CapabilitiesResponse matches OpenAPI CapabilitiesResponse.
type CapabilitiesResponse struct {
	OfficeEnabled         bool     `json:"office_enabled"`
	OfficeEngine          string   `json:"office_engine,omitempty"`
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
	OAuthProviders        []string `json:"oauth_providers"`
	Require2FAAllUsers    bool     `json:"require_2fa_all_users"`
	MFATrustDays          int      `json:"mfa_trust_days"`
	QRLoginEnabled        bool     `json:"qr_login_enabled"`
	SMTPConfigured           bool     `json:"smtp_configured"`
	MobileAPIEnabled         bool     `json:"mobile_api_enabled"`
	BgRemoverEnabled         bool     `json:"bg_remover_enabled"`
	BgRemoverServiceEnabled  bool     `json:"bg_remover_service_enabled"`
	BgRemoverStatus          string   `json:"bg_remover_status"`
	BgRemoverDefaultProfile  string   `json:"bg_remover_default_profile"`
	BgRemoverAutoSleepMin    int      `json:"bg_remover_autosleep_minutes"`
	BgRemoverBrowserFallback bool     `json:"bg_remover_browser_fallback"`
}

// GetCapabilities serves GET /api/v1/capabilities (public, unauthenticated, always 200 OK).
func (h *Handler) GetCapabilities(w http.ResponseWriter, r *http.Request) {
	officeEnabled := h.Office != nil && h.Office.Enabled()
	officeReady := false
	officeStarting := false
	officeSleeping := false
	officeAutoSleep := false
	exts := []string{}

	officeEngine := ""
	if officeEnabled {
		officeEngine = "collabora"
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
	oauthProviders := h.enabledOAuthProviders(r.Context())
	require2FAAll := false
	mfaTrustDays := 7
	qrLoginEnabled := true
	smtpConfigured := false
	mobileAPIEnabled := true
	if h.Cfg != nil {
		require2FAAll = h.Cfg.Require2FAAllUsers
		mfaTrustDays = h.Cfg.MFATrustDays
		qrLoginEnabled = h.Cfg.QRLoginEnabled
		smtpConfigured = h.Cfg.SMTPConfigured()
		mobileAPIEnabled = h.Cfg.EnableMobileAPI
	}
	if !require2FAAll && h.Pool != nil {
		var dbReqAll bool
		if err := h.Pool.QueryRow(r.Context(), `SELECT require_2fa_for_all FROM system_settings WHERE id = 1`).Scan(&dbReqAll); err == nil && dbReqAll {
			require2FAAll = true
		}
	}

	bgStatus := h.buildBGRemoverStatus(r.Context())

	models.WriteJSON(w, http.StatusOK, CapabilitiesResponse{
		OfficeEnabled:            officeEnabled,
		OfficeEngine:             officeEngine,
		OfficeReady:              officeReady,
		OfficeStarting:           officeStarting,
		OfficeSleeping:           officeSleeping,
		OfficeAutoSleep:          officeAutoSleep,
		MarkdownEditorEnabled:    true,
		PDFStudioEnabled:         true,
		ImageStudioEnabled:       true,
		ConverterEnabled:         converterEnabled,
		AntivirusEnabled:         antivirusEnabled,
		OfficeExtensions:         exts,
		OAuthProviders:           oauthProviders,
		Require2FAAllUsers:       require2FAAll,
		MFATrustDays:             mfaTrustDays,
		QRLoginEnabled:           qrLoginEnabled,
		SMTPConfigured:           smtpConfigured,
		MobileAPIEnabled:         mobileAPIEnabled,
		BgRemoverEnabled:         bgStatus.Enabled,
		BgRemoverServiceEnabled:  bgStatus.ServiceEnabled,
		BgRemoverStatus:          bgStatus.Status,
		BgRemoverDefaultProfile:  bgStatus.DefaultProfile,
		BgRemoverAutoSleepMin:    bgStatus.AutoSleepMinutes,
		BgRemoverBrowserFallback: bgStatus.BrowserFallback,
	})
}
