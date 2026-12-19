package office

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/nexdrive/backend/internal/events"
)

const (
	presenceKeyPrefix = "office:editing:"
	presenceTTL       = 30 * time.Minute
)

func presenceKey(nodeID uuid.UUID) string {
	return presenceKeyPrefix + strings.ToLower(nodeID.String())
}

// MarkEditing records or refreshes a user's active editing presence on nodeID in Redis.
func (s *Service) MarkEditing(ctx context.Context, nodeID uuid.UUID, editor events.OfficeEditorPresence) ([]events.OfficeEditorPresence, error) {
	if s == nil || s.RDB == nil {
		return nil, nil
	}
	if editor.UserID == "" {
		return s.ListEditors(ctx, nodeID)
	}
	if editor.Since == "" {
		editor.Since = time.Now().UTC().Format(time.RFC3339)
	}
	raw, err := json.Marshal(editor)
	if err != nil {
		return nil, err
	}
	k := presenceKey(nodeID)
	if err := s.RDB.HSet(ctx, k, editor.UserID, raw).Err(); err != nil {
		return nil, err
	}
	_ = s.RDB.Expire(ctx, k, presenceTTL).Err()
	return s.ListEditors(ctx, nodeID)
}

// RemoveEditor removes a specific user from the node's active editor presence hash.
func (s *Service) RemoveEditor(ctx context.Context, nodeID uuid.UUID, userID string) ([]events.OfficeEditorPresence, error) {
	if s == nil || s.RDB == nil {
		return nil, nil
	}
	k := presenceKey(nodeID)
	_ = s.RDB.HDel(ctx, k, userID).Err()
	return s.ListEditors(ctx, nodeID)
}

// ClearEditors deletes the active editor presence key for nodeID.
func (s *Service) ClearEditors(ctx context.Context, nodeID uuid.UUID) {
	if s == nil || s.RDB == nil {
		return
	}
	_ = s.RDB.Del(ctx, presenceKey(nodeID)).Err()
}

// ListEditors returns all active editors recorded for nodeID.
func (s *Service) ListEditors(ctx context.Context, nodeID uuid.UUID) ([]events.OfficeEditorPresence, error) {
	if s == nil || s.RDB == nil {
		return []events.OfficeEditorPresence{}, nil
	}
	vals, err := s.RDB.HGetAll(ctx, presenceKey(nodeID)).Result()
	if err != nil {
		return []events.OfficeEditorPresence{}, err
	}
	out := make([]events.OfficeEditorPresence, 0, len(vals))
	for _, raw := range vals {
		var ed events.OfficeEditorPresence
		if err := json.Unmarshal([]byte(raw), &ed); err == nil {
			out = append(out, ed)
		}
	}
	return out, nil
}

// HasActiveEditors reports whether Redis currently records any editors on nodeID.
func (s *Service) HasActiveEditors(ctx context.Context, nodeID uuid.UUID) bool {
	if s == nil || s.RDB == nil {
		return false
	}
	n, err := s.RDB.HLen(ctx, presenceKey(nodeID)).Result()
	return err == nil && n > 0
}

// ListNodeIDsForUser scans active office:editing:* keys and returns node IDs where userID is editing.
func (s *Service) ListNodeIDsForUser(ctx context.Context, userID uuid.UUID) []uuid.UUID {
	if s == nil || s.RDB == nil {
		return nil
	}
	uid := userID.String()
	var cursor uint64
	var out []uuid.UUID
	for {
		keys, next, err := s.RDB.Scan(ctx, cursor, presenceKeyPrefix+"*", 100).Result()
		if err != nil {
			break
		}
		for _, k := range keys {
			exists, err := s.RDB.HExists(ctx, k, uid).Result()
			if err == nil && exists {
				rawID := strings.TrimPrefix(k, presenceKeyPrefix)
				if nid, err := uuid.Parse(rawID); err == nil {
					out = append(out, nid)
				}
			}
		}
		cursor = next
		if cursor == 0 {
			break
		}
	}
	return out
}
