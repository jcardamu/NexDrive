package office

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"time"
)

// ConvertToEditable invokes Collabora Online's /office/cool/convert-to/{dstExt} endpoint
// using multipart/form-data (field "data" with filename) to convert a legacy document
// (.doc/.xls/.ppt/.odt/.ods/.odp/.rtf/.csv) into an editable OOXML file (.docx/.xlsx/.pptx).
// Returns the converted document bytes, bounded by MaxDownloadBytes.
func (s *Service) ConvertToEditable(ctx context.Context, filename string, data []byte, dstExt string) ([]byte, error) {
	if !s.Enabled() {
		return nil, fmt.Errorf("office suite is disabled")
	}
	normDst := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(dstExt), "."))
	if normDst == "" || strings.ContainsAny(normDst, "/\\.?#&") {
		return nil, fmt.Errorf("invalid target conversion extension %q", dstExt)
	}
	baseURL := strings.TrimRight(strings.TrimSpace(s.Cfg.CollaboraInternalURL), "/")
	if baseURL == "" {
		baseURL = "http://collabora:9980"
	}
	convURL := baseURL + "/office/cool/convert-to/" + url.PathEscape(normDst)
	if _, err := ValidateAllowedURL(convURL, s.AllowedHosts); err != nil {
		return nil, err
	}

	safeName := filepath.Base(strings.TrimSpace(filename))
	if safeName == "" || safeName == "." || safeName == string(filepath.Separator) {
		safeName = "document"
	}

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, err := mw.CreateFormFile("data", safeName)
	if err != nil {
		return nil, fmt.Errorf("failed to build multipart conversion request: %w", err)
	}
	if _, err := part.Write(data); err != nil {
		return nil, fmt.Errorf("failed to write source bytes to conversion request: %w", err)
	}
	if err := mw.Close(); err != nil {
		return nil, fmt.Errorf("failed to finalize multipart conversion request: %w", err)
	}

	reqCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, convURL, &body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())

	res, err := s.HTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()

	if res.StatusCode != http.StatusOK {
		errSnippet, _ := io.ReadAll(io.LimitReader(res.Body, 4<<10))
		msg := strings.TrimSpace(string(errSnippet))
		if msg != "" {
			return nil, fmt.Errorf("Collabora Online conversion failed (HTTP %d): %s", res.StatusCode, msg)
		}
		return nil, fmt.Errorf("Collabora Online conversion failed (HTTP %d)", res.StatusCode)
	}

	converted, err := io.ReadAll(io.LimitReader(res.Body, MaxDownloadBytes+1))
	if err != nil {
		return nil, fmt.Errorf("failed to read converted document from Collabora Online: %w", err)
	}
	if int64(len(converted)) > MaxDownloadBytes {
		return nil, fmt.Errorf("converted document exceeds max limit of %d bytes", MaxDownloadBytes)
	}
	if len(converted) == 0 {
		return nil, fmt.Errorf("Collabora Online returned an empty converted document")
	}
	return converted, nil
}
