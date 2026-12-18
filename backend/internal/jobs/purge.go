package jobs

import (
	"context"
	"fmt"
	"log/slog"
	"path/filepath"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/nexdrive/backend/internal/events"
	"github.com/nexdrive/backend/internal/storage"
)

// ResolveUniqueNameTx picks a non-colliding active filename ("stem (1).ext", ...) inside a folder.
func ResolveUniqueNameTx(ctx context.Context, tx pgx.Tx, spaceID uuid.UUID, parentID *uuid.UUID, desired string) (string, error) {
	candidate := desired
	ext := filepath.Ext(desired)
	stem := strings.TrimSuffix(desired, ext)

	for i := 0; i < 1000; i++ {
		var exists bool
		err := tx.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM nodes
				WHERE space_id = $1
				  AND COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE($2, '00000000-0000-0000-0000-000000000000'::uuid)
				  AND LOWER(name) = LOWER($3)
				  AND trashed_at IS NULL
			)
		`, spaceID, parentID, candidate).Scan(&exists)
		if err != nil {
			return "", err
		}
		if !exists {
			return candidate, nil
		}
		candidate = fmt.Sprintf("%s (%d)%s", stem, i+1, ext)
	}
	return "", fmt.Errorf("could not allocate unique filename for %q", desired)
}

// PurgeExpiredTrash permanently deletes trashed nodes older than system_settings.trash_retention_days.
func PurgeExpiredTrash(ctx context.Context, pool *pgxpool.Pool, store *storage.LocalStorage, pub *events.Publisher) error {
	var retentionDays int
	if err := pool.QueryRow(ctx, `SELECT trash_retention_days FROM system_settings WHERE id = 1`).Scan(&retentionDays); err != nil {
		return fmt.Errorf("load trash retention days: %w", err)
	}

	type versionBlob struct {
		nodeID     uuid.UUID
		versionID  uuid.UUID
		spaceID    uuid.UUID
		ownerID    uuid.UUID
		createdBy  *uuid.UUID
		sizeBytes  int64
		storageKey string
	}

	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)

	// Find all expired trashed nodes (including any descendants under expired trashed parents).
	rows, err := tx.Query(ctx, `
		WITH RECURSIVE expired AS (
			SELECT id, space_id, parent_id
			FROM nodes
			WHERE trashed_at IS NOT NULL
			  AND trashed_at < NOW() - make_interval(days => $1)
			UNION
			SELECT c.id, c.space_id, c.parent_id
			FROM nodes c
			JOIN expired e ON c.parent_id = e.id
		)
		SELECT DISTINCT e.id, e.space_id, e.parent_id
		FROM expired e
	`, retentionDays)
	if err != nil {
		return err
	}

	type expiredNode struct {
		id       uuid.UUID
		spaceID  uuid.UUID
		parentID *uuid.UUID
	}
	var nodeIDs []uuid.UUID
	var nodesList []expiredNode
	for rows.Next() {
		var en expiredNode
		if err := rows.Scan(&en.id, &en.spaceID, &en.parentID); err != nil {
			rows.Close()
			return err
		}
		nodeIDs = append(nodeIDs, en.id)
		nodesList = append(nodesList, en)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	if len(nodeIDs) == 0 {
		return tx.Commit(ctx)
	}

	vRows, err := tx.Query(ctx, `
		SELECT nv.node_id, nv.id, n.space_id, s.owner_id, nv.created_by, nv.size_bytes, nv.storage_key
		FROM node_versions nv
		JOIN nodes n ON n.id = nv.node_id
		JOIN spaces s ON s.id = n.space_id
		WHERE nv.node_id = ANY($1)
	`, nodeIDs)
	if err != nil {
		return err
	}

	var blobs []versionBlob
	spaceDeltas := make(map[uuid.UUID]int64)
	userDeltas := make(map[uuid.UUID]int64)
	for vRows.Next() {
		var b versionBlob
		if err := vRows.Scan(&b.nodeID, &b.versionID, &b.spaceID, &b.ownerID, &b.createdBy, &b.sizeBytes, &b.storageKey); err != nil {
			vRows.Close()
			return err
		}
		blobs = append(blobs, b)
		spaceDeltas[b.spaceID] += b.sizeBytes
		payer := b.ownerID
		if b.createdBy != nil {
			payer = *b.createdBy
		}
		userDeltas[payer] += b.sizeBytes
	}
	vRows.Close()
	if err := vRows.Err(); err != nil {
		return err
	}

	// Break deferred FK references before deleting nodes.
	if _, err := tx.Exec(ctx, `UPDATE nodes SET current_version_id = NULL WHERE id = ANY($1)`, nodeIDs); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM nodes WHERE id = ANY($1)`, nodeIDs); err != nil {
		return err
	}

	for sid, delta := range spaceDeltas {
		if delta > 0 {
			if _, err := tx.Exec(ctx, `
				UPDATE spaces SET storage_used_bytes = GREATEST(0, storage_used_bytes - $2), updated_at = NOW()
				WHERE id = $1
			`, sid, delta); err != nil {
				return err
			}
		}
	}
	for uid, delta := range userDeltas {
		if delta > 0 {
			if _, err := tx.Exec(ctx, `
				UPDATE users SET storage_used_bytes = GREATEST(0, storage_used_bytes - $2), updated_at = NOW()
				WHERE id = $1
			`, uid, delta); err != nil {
				return err
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return err
	}

	for _, b := range blobs {
		if err := store.DeleteBlob(b.storageKey); err != nil {
			slog.Warn("purge failed to delete blob", "storage_key", b.storageKey, "err", err)
		}
		_ = store.DeleteThumbnail(b.nodeID, b.versionID)
	}

	if pub != nil {
		for _, en := range nodesList {
			var pStr *string
			if en.parentID != nil {
				s := en.parentID.String()
				pStr = &s
			}
			pub.PublishToSpace(ctx, en.spaceID, events.Envelope{
				Event:    "node.deleted",
				SpaceID:  en.spaceID.String(),
				NodeID:   en.id.String(),
				ParentID: pStr,
			})
		}
	}

	slog.Info("purged expired trash nodes", "count", len(nodeIDs))
	return nil
}

// CleanupExpiredUploads marks expired active upload sessions as expired and removes temp chunk files.
func CleanupExpiredUploads(ctx context.Context, pool *pgxpool.Pool, store *storage.LocalStorage) error {
	rows, err := pool.Query(ctx, `
		UPDATE upload_sessions
		SET status = 'expired', updated_at = NOW()
		WHERE status = 'active' AND expires_at < NOW()
		RETURNING id
	`)
	if err != nil {
		return err
	}
	defer rows.Close()

	var count int
	for rows.Next() {
		var uploadID uuid.UUID
		if err := rows.Scan(&uploadID); err != nil {
			return err
		}
		if err := store.DeleteUploadFile(uploadID); err != nil {
			slog.Warn("cleanup upload file failed", "upload_id", uploadID, "err", err)
		}
		count++
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if count > 0 {
		slog.Info("cleaned up expired upload sessions", "count", count)
	}
	return nil
}
