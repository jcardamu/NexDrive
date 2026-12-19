package office

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"time"

	"github.com/google/uuid"
)

type commandServiceResponse struct {
	Error int `json:"error"`
}

// ForceSave calls ONLYOFFICE CommandService.ashx to flush pending edits for docKey.
func (s *Service) ForceSave(ctx context.Context, docKey string) (int, error) {
	if !s.Enabled() {
		return -1, fmt.Errorf("office suite is disabled")
	}
	cmdURL := s.Cfg.OnlyOfficeInternalURL + "/coauthoring/CommandService.ashx"
	if _, err := ValidateAllowedURL(cmdURL, s.AllowedHosts); err != nil {
		return -1, err
	}

	payload := map[string]any{
		"c":        "forcesave",
		"key":      docKey,
		"userdata": "nexdrive-forcesave",
	}
	tok, err := SignConfigPayload(s.Cfg.OfficeJWTSecret, payload)
	if err != nil {
		return -1, err
	}
	payload["token"] = tok

	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return -1, err
	}

	reqCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, cmdURL, bytes.NewReader(bodyBytes))
	if err != nil {
		return -1, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+tok)

	res, err := s.HTTPClient.Do(req)
	if err != nil {
		return -1, err
	}
	defer res.Body.Close()

	respBytes, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
	var parsed commandServiceResponse
	if err := json.Unmarshal(respBytes, &parsed); err != nil {
		return -1, fmt.Errorf("invalid command service response (status %d)", res.StatusCode)
	}
	return parsed.Error, nil
}

// ForceSaveNode looks up a node's current document key and sends a ForceSave command.
func (s *Service) ForceSaveNode(ctx context.Context, nodeID uuid.UUID) (bool, string, int, error) {
	if !s.Enabled() || s.Pool == nil {
		return false, "", 0, nil
	}
	var curVer *uuid.UUID
	var updatedAt time.Time
	err := s.Pool.QueryRow(ctx, `
		SELECT current_version_id, updated_at
		FROM nodes
		WHERE id = $1 AND is_folder = FALSE AND trashed_at IS NULL
	`, nodeID).Scan(&curVer, &updatedAt)
	if err != nil || curVer == nil {
		return false, "", 0, err
	}
	docKey := s.GetActiveDocKey(ctx, nodeID)
	if docKey == "" {
		docKey = DocumentKey(nodeID, *curVer, updatedAt)
	}
	code, err := s.ForceSave(ctx, docKey)
	if err != nil {
		return false, docKey, code, err
	}
	// ONLYOFFICE error code 0 = command accepted; 4 = no changes to save (also benign).
	return code == 0, docKey, code, nil
}

// ForceSaveNodeIfEditingAsync triggers a best-effort non-blocking ForceSave when a node has active editors.
func (s *Service) ForceSaveNodeIfEditingAsync(nodeID uuid.UUID) {
	if !s.Enabled() {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if !s.HasActiveEditors(ctx, nodeID) {
			return
		}
		if _, _, code, err := s.ForceSaveNode(ctx, nodeID); err != nil {
			slog.Warn("best-effort forcesave failed", "node_id", nodeID, "error_code", code, "err", err)
		}
	}()
}

// ForceSaveForUserAsync triggers best-effort ForceSave on all documents a user is actively editing.
func (s *Service) ForceSaveForUserAsync(userID uuid.UUID) {
	if !s.Enabled() {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		nodeIDs := s.ListNodeIDsForUser(ctx, userID)
		for _, nid := range nodeIDs {
			if _, _, code, err := s.ForceSaveNode(ctx, nid); err != nil {
				slog.Warn("logout best-effort forcesave failed", "user_id", userID, "node_id", nid, "error_code", code, "err", err)
			}
		}
	}()
}

// ForceSaveSpaceForUserAsync triggers best-effort ForceSave on any actively edited nodes in spaceID for userID.
func (s *Service) ForceSaveSpaceForUserAsync(spaceID, userID uuid.UUID) {
	if !s.Enabled() || s.Pool == nil {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		nodeIDs := s.ListNodeIDsForUser(ctx, userID)
		for _, nid := range nodeIDs {
			var nSpace uuid.UUID
			if err := s.Pool.QueryRow(ctx, `SELECT space_id FROM nodes WHERE id = $1`, nid).Scan(&nSpace); err == nil && nSpace == spaceID {
				_, _, _, _ = s.ForceSaveNode(ctx, nid)
			}
		}
	}()
}
