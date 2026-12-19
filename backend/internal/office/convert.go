package office

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

type convertServiceResponse struct {
	EndConvert bool   `json:"endConvert"`
	FileURL    string `json:"fileUrl"`
	FileType   string `json:"fileType"`
	Percent    int    `json:"percent"`
	Error      int    `json:"error"`
}

// ConvertToEditable invokes ONLYOFFICE ConvertService.ashx to convert a legacy document
// (.doc/.xls/.ppt/.odt/.ods/.odp/.rtf/.csv) into an editable OOXML file (.docx/.xlsx/.pptx).
// Returns the converted file URL (already validated against Anti-SSRF host allowlist).
func (s *Service) ConvertToEditable(ctx context.Context, sourceURL, srcExt, dstExt, docKey string) (string, error) {
	if !s.Enabled() {
		return "", fmt.Errorf("office suite is disabled")
	}
	convURL := s.Cfg.OnlyOfficeInternalURL + "/ConvertService.ashx"
	if _, err := ValidateAllowedURL(convURL, s.AllowedHosts); err != nil {
		return "", err
	}

	payload := map[string]any{
		"async":      false,
		"filetype":   strings.ToLower(strings.TrimPrefix(srcExt, ".")),
		"outputtype": strings.ToLower(strings.TrimPrefix(dstExt, ".")),
		"key":        docKey,
		"url":        sourceURL,
		"region":     "es-ES",
	}
	tok, err := SignConfigPayload(s.Cfg.OfficeJWTSecret, payload)
	if err != nil {
		return "", err
	}
	payload["token"] = tok

	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}

	reqCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, convURL, bytes.NewReader(bodyBytes))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", "Bearer "+tok)

	res, err := s.HTTPClient.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()

	respBytes, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return "", err
	}
	var parsed convertServiceResponse
	if err := json.Unmarshal(respBytes, &parsed); err != nil {
		return "", fmt.Errorf("invalid ConvertService response (status %d)", res.StatusCode)
	}
	if parsed.Error != 0 {
		return "", fmt.Errorf("ONLYOFFICE ConvertService error code %d", parsed.Error)
	}
	if strings.TrimSpace(parsed.FileURL) == "" {
		return "", fmt.Errorf("ONLYOFFICE ConvertService returned empty fileUrl")
	}
	resolvedURL, err := ResolveOnlyOfficeDownloadURL(
		parsed.FileURL,
		s.Cfg.OnlyOfficeInternalURL,
		s.AllowedHosts,
		[]string{HostnameFromURL(s.Cfg.PublicURL)},
	)
	if err != nil {
		return "", err
	}
	return resolvedURL, nil
}
