package storage

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// DBQuerier is satisfied by both *pgxpool.Pool and pgx.Tx.
type DBQuerier interface {
	Exec(ctx context.Context, sql string, arguments ...any) (pgconn.CommandTag, error)
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// ResolveSpaceRoot returns "users/<email>" for personal spaces or "spaces/<slug>" for shared spaces.
func ResolveSpaceRoot(ctx context.Context, q DBQuerier, spaceID uuid.UUID) (string, error) {
	var spaceType, slug, ownerEmail string
	err := q.QueryRow(ctx, `
		SELECT s.type, s.slug, u.email
		FROM spaces s
		JOIN users u ON u.id = s.owner_id
		WHERE s.id = $1
	`, spaceID).Scan(&spaceType, &slug, &ownerEmail)
	if err != nil {
		return "", fmt.Errorf("resolve space root %s: %w", spaceID, err)
	}
	return SpaceRootKey(spaceType, ownerEmail, slug), nil
}

// ResolveParentSegments returns the ordered folder names from space root down to parentID.
func ResolveParentSegments(ctx context.Context, q DBQuerier, parentID *uuid.UUID) ([]string, error) {
	if parentID == nil {
		return nil, nil
	}
	rows, err := q.Query(ctx, `
		WITH RECURSIVE anc AS (
			SELECT id, parent_id, name, 0 AS depth
			FROM nodes
			WHERE id = $1
			UNION ALL
			SELECT p.id, p.parent_id, p.name, a.depth + 1
			FROM nodes p
			JOIN anc a ON p.id = a.parent_id
		)
		SELECT name FROM anc ORDER BY depth DESC
	`, *parentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var segs []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		segs = append(segs, name)
	}
	return segs, rows.Err()
}

// ResolveNodeActiveKey computes the full readable storage key for a node with (spaceID, parentID, name).
func ResolveNodeActiveKey(ctx context.Context, q DBQuerier, spaceID uuid.UUID, parentID *uuid.UUID, name string) (string, error) {
	spaceRoot, err := ResolveSpaceRoot(ctx, q, spaceID)
	if err != nil {
		return "", err
	}
	segs, err := ResolveParentSegments(ctx, q, parentID)
	if err != nil {
		return "", err
	}
	segs = append(segs, name)
	return ActiveNodeStorageKey(spaceRoot, segs)
}

// CollectActiveFolderKeys returns all active folder keys in rootNodeID's subtree ordered deepest-first.
func CollectActiveFolderKeys(ctx context.Context, q DBQuerier, rootNodeID uuid.UUID) ([]string, error) {
	var spaceID uuid.UUID
	var parentID *uuid.UUID
	var isFolder bool
	var trashedAt *string
	err := q.QueryRow(ctx, `
		SELECT space_id, parent_id, is_folder, trashed_at::text
		FROM nodes WHERE id = $1
	`, rootNodeID).Scan(&spaceID, &parentID, &isFolder, &trashedAt)
	if err != nil {
		return nil, err
	}
	if !isFolder || trashedAt != nil {
		return nil, nil
	}

	spaceRoot, err := ResolveSpaceRoot(ctx, q, spaceID)
	if err != nil {
		return nil, err
	}
	parentSegs, err := ResolveParentSegments(ctx, q, parentID)
	if err != nil {
		return nil, err
	}

	rows, err := q.Query(ctx, `
		WITH RECURSIVE sub AS (
			SELECT id, parent_id, name, is_folder, 0 AS depth
			FROM nodes WHERE id = $1 AND trashed_at IS NULL
			UNION ALL
			SELECT c.id, c.parent_id, c.name, c.is_folder, s.depth + 1
			FROM nodes c JOIN sub s ON c.parent_id = s.id
			WHERE c.trashed_at IS NULL
		)
		SELECT id, parent_id, name, depth
		FROM sub
		WHERE is_folder = TRUE
		ORDER BY depth ASC
	`, rootNodeID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	segMap := make(map[uuid.UUID][]string)
	var keys []string
	for rows.Next() {
		var id uuid.UUID
		var pid *uuid.UUID
		var name string
		var depth int
		if err := rows.Scan(&id, &pid, &name, &depth); err != nil {
			return nil, err
		}
		var segs []string
		if depth == 0 {
			segs = append(append([]string(nil), parentSegs...), name)
		} else if pid != nil {
			segs = append(append([]string(nil), segMap[*pid]...), name)
		} else {
			segs = []string{name}
		}
		segMap[id] = segs
		if k, kErr := ActiveNodeStorageKey(spaceRoot, segs); kErr == nil {
			keys = append(keys, k)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	// Reverse to return deepest folders first so bottom-up os.Remove works cleanly.
	for i, j := 0, len(keys)-1; i < j; i, j = i+1, j-1 {
		keys[i], keys[j] = keys[j], keys[i]
	}
	return keys, nil
}

// SyncActiveSubtree ensures disk folders and current active file locations match the DB subtree of rootNodeID.
func SyncActiveSubtree(ctx context.Context, q DBQuerier, store *LocalStorage, rootNodeID uuid.UUID) error {
	var spaceID uuid.UUID
	var parentID *uuid.UUID
	var trashedAt *string
	if err := q.QueryRow(ctx, `
		SELECT space_id, parent_id, trashed_at::text
		FROM nodes WHERE id = $1
	`, rootNodeID).Scan(&spaceID, &parentID, &trashedAt); err != nil {
		return err
	}
	if trashedAt != nil {
		return nil
	}

	spaceRoot, err := ResolveSpaceRoot(ctx, q, spaceID)
	if err != nil {
		return err
	}
	parentSegs, err := ResolveParentSegments(ctx, q, parentID)
	if err != nil {
		return err
	}

	type subRow struct {
		id         uuid.UUID
		parentID   *uuid.UUID
		name       string
		isFolder   bool
		depth      int
		versionID  *uuid.UUID
		storageKey *string
	}
	rows, err := q.Query(ctx, `
		WITH RECURSIVE sub AS (
			SELECT id, parent_id, name, is_folder, current_version_id, 0 AS depth
			FROM nodes WHERE id = $1 AND trashed_at IS NULL
			UNION ALL
			SELECT c.id, c.parent_id, c.name, c.is_folder, c.current_version_id, s.depth + 1
			FROM nodes c JOIN sub s ON c.parent_id = s.id
			WHERE c.trashed_at IS NULL
		)
		SELECT sub.id, sub.parent_id, sub.name, sub.is_folder, sub.depth, sub.current_version_id, nv.storage_key
		FROM sub
		LEFT JOIN node_versions nv ON nv.id = sub.current_version_id
		ORDER BY sub.depth ASC
	`, rootNodeID)
	if err != nil {
		return err
	}
	var items []subRow
	for rows.Next() {
		var r subRow
		if err := rows.Scan(&r.id, &r.parentID, &r.name, &r.isFolder, &r.depth, &r.versionID, &r.storageKey); err != nil {
			rows.Close()
			return err
		}
		items = append(items, r)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}

	segMap := make(map[uuid.UUID][]string, len(items))
	type movedBlob struct{ from, to string }
	var moved []movedBlob
	rollbackMoves := func() {
		for i := len(moved) - 1; i >= 0; i-- {
			_ = store.MoveBlob(moved[i].to, moved[i].from)
		}
	}

	for _, it := range items {
		var segs []string
		if it.depth == 0 {
			segs = append(append([]string(nil), parentSegs...), it.name)
		} else if it.parentID != nil {
			segs = append(append([]string(nil), segMap[*it.parentID]...), it.name)
		} else {
			segs = []string{it.name}
		}
		segMap[it.id] = segs

		desiredKey, err := ActiveNodeStorageKey(spaceRoot, segs)
		if err != nil {
			rollbackMoves()
			return err
		}

		if it.isFolder {
			if err := store.EnsureDir(desiredKey); err != nil {
				rollbackMoves()
				return err
			}
			continue
		}

		if it.versionID != nil && it.storageKey != nil && *it.storageKey != desiredKey {
			if err := store.MoveBlob(*it.storageKey, desiredKey); err != nil {
				rollbackMoves()
				return err
			}
			moved = append(moved, movedBlob{from: *it.storageKey, to: desiredKey})
			if _, err := q.Exec(ctx, `UPDATE node_versions SET storage_key = $2 WHERE id = $1`, *it.versionID, desiredKey); err != nil {
				rollbackMoves()
				return err
			}
		}
	}
	return nil
}

// MoveSubtreeToTrash moves current file blobs in rootNodeID's subtree into .trash/ and updates storage_key.
func MoveSubtreeToTrash(ctx context.Context, q DBQuerier, store *LocalStorage, rootNodeID uuid.UUID) error {
	type fileRow struct {
		spaceID    uuid.UUID
		nodeID     uuid.UUID
		versionID  uuid.UUID
		name       string
		storageKey string
	}
	rows, err := q.Query(ctx, `
		WITH RECURSIVE sub AS (
			SELECT id, space_id, name, is_folder, current_version_id
			FROM nodes WHERE id = $1
			UNION ALL
			SELECT c.id, c.space_id, c.name, c.is_folder, c.current_version_id
			FROM nodes c JOIN sub s ON c.parent_id = s.id
		)
		SELECT sub.space_id, sub.id, nv.id, sub.name, nv.storage_key
		FROM sub
		JOIN node_versions nv ON nv.id = sub.current_version_id
		WHERE sub.is_folder = FALSE
	`, rootNodeID)
	if err != nil {
		return err
	}
	var files []fileRow
	for rows.Next() {
		var f fileRow
		if err := rows.Scan(&f.spaceID, &f.nodeID, &f.versionID, &f.name, &f.storageKey); err != nil {
			rows.Close()
			return err
		}
		files = append(files, f)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}

	type movedBlob struct{ from, to string }
	var moved []movedBlob
	rollbackMoves := func() {
		for i := len(moved) - 1; i >= 0; i-- {
			_ = store.MoveBlob(moved[i].to, moved[i].from)
		}
	}

	for _, f := range files {
		if strings.HasPrefix(f.storageKey, ".trash/") {
			continue
		}
		trashKey := TrashedBlobStorageKey(f.spaceID, f.nodeID, f.versionID, f.name)
		if err := store.MoveBlob(f.storageKey, trashKey); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			rollbackMoves()
			return err
		}
		moved = append(moved, movedBlob{from: f.storageKey, to: trashKey})
		if _, err := q.Exec(ctx, `UPDATE node_versions SET storage_key = $2 WHERE id = $1`, f.versionID, trashKey); err != nil {
			rollbackMoves()
			return err
		}
	}
	return nil
}

// MigrateLegacyBlobs automatically converts legacy UUID-keyed blobs ("{space_id}/{node_id}/{version_id}")
// to the human-readable POSIX layout ("users/...", "spaces/...", ".versions/...", ".trash/...") on startup.
func MigrateLegacyBlobs(ctx context.Context, pool *pgxpool.Pool, store *LocalStorage) error {
	// 1. Ensure every active folder exists on disk so empty folders are visible via WinSCP/Proxmox.
	fRows, err := pool.Query(ctx, `
		SELECT id, space_id, parent_id, name
		FROM nodes
		WHERE is_folder = TRUE AND trashed_at IS NULL
	`)
	if err != nil {
		return fmt.Errorf("query active folders for migration: %w", err)
	}
	type folderRef struct {
		id, spaceID uuid.UUID
		parentID    *uuid.UUID
		name        string
	}
	var folders []folderRef
	for fRows.Next() {
		var f folderRef
		if err := fRows.Scan(&f.id, &f.spaceID, &f.parentID, &f.name); err == nil {
			folders = append(folders, f)
		}
	}
	fRows.Close()

	for _, f := range folders {
		if key, kErr := ResolveNodeActiveKey(ctx, pool, f.spaceID, f.parentID, f.name); kErr == nil {
			if err := store.EnsureDir(key); err != nil {
				slog.Warn("failed to ensure active folder on disk", "key", key, "err", err)
			}
		}
	}

	// 2. Migrate any node_versions still using legacy 3-UUID storage_key format.
	rows, err := pool.Query(ctx, `
		SELECT nv.id, nv.node_id, nv.version_number, nv.storage_key,
		       n.space_id, n.parent_id, n.name, n.current_version_id, n.trashed_at IS NOT NULL AS is_trashed
		FROM node_versions nv
		JOIN nodes n ON n.id = nv.node_id
		WHERE nv.storage_key ~ '^[0-9a-fA-F-]{36}/[0-9a-fA-F-]{36}/[0-9a-fA-F-]{36}$'
		ORDER BY n.space_id, nv.node_id, nv.version_number ASC
	`)
	if err != nil {
		return fmt.Errorf("query legacy storage keys: %w", err)
	}
	type legacyRow struct {
		versionID        uuid.UUID
		nodeID           uuid.UUID
		versionNumber    int
		storageKey       string
		spaceID          uuid.UUID
		parentID         *uuid.UUID
		name             string
		currentVersionID *uuid.UUID
		isTrashed        bool
	}
	var legacy []legacyRow
	for rows.Next() {
		var lr legacyRow
		if err := rows.Scan(&lr.versionID, &lr.nodeID, &lr.versionNumber, &lr.storageKey,
			&lr.spaceID, &lr.parentID, &lr.name, &lr.currentVersionID, &lr.isTrashed); err == nil {
			legacy = append(legacy, lr)
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	if len(legacy) == 0 {
		return nil
	}

	migratedCount := 0
	legacySpaceDirs := make(map[string]struct{})
	for _, lr := range legacy {
		if !IsLegacyUUIDKey(lr.storageKey) {
			continue
		}
		parts := strings.Split(lr.storageKey, "/")
		legacySpaceDirs[parts[0]] = struct{}{}

		var dstKey string
		isCurrent := lr.currentVersionID != nil && *lr.currentVersionID == lr.versionID
		switch {
		case isCurrent && !lr.isTrashed:
			dstKey, err = ResolveNodeActiveKey(ctx, pool, lr.spaceID, lr.parentID, lr.name)
			if err != nil {
				slog.Warn("skipping legacy blob active key resolution", "version_id", lr.versionID, "err", err)
				continue
			}
		case isCurrent && lr.isTrashed:
			dstKey = TrashedBlobStorageKey(lr.spaceID, lr.nodeID, lr.versionID, lr.name)
		default:
			dstKey = ArchivedVersionStorageKey(lr.spaceID, lr.nodeID, lr.versionID, lr.versionNumber, lr.name)
		}

		srcPath, sErr := store.ResolveStorageKey(lr.storageKey)
		if sErr != nil {
			continue
		}
		if _, statErr := os.Stat(srcPath); errors.Is(statErr, os.ErrNotExist) {
			slog.Warn("legacy blob missing on disk during migration", "storage_key", lr.storageKey)
			continue
		}

		if err := store.MoveBlob(lr.storageKey, dstKey); err != nil {
			slog.Warn("failed to move legacy blob", "from", lr.storageKey, "to", dstKey, "err", err)
			continue
		}
		if _, err := pool.Exec(ctx, `UPDATE node_versions SET storage_key = $2 WHERE id = $1`, lr.versionID, dstKey); err != nil {
			slog.Warn("failed to update migrated storage_key, reverting move", "version_id", lr.versionID, "err", err)
			_ = store.MoveBlob(dstKey, lr.storageKey)
			continue
		}
		migratedCount++
	}

	// Best-effort cleanup of now-empty legacy <space_uuid> directories.
	for spaceDir := range legacySpaceDirs {
		if _, parseErr := uuid.Parse(spaceDir); parseErr == nil {
			_ = os.Remove(filepath.Join(store.StorageDir(), spaceDir))
		}
	}

	if migratedCount > 0 {
		slog.Info("migrated legacy UUID blobs to human-readable POSIX storage", "count", migratedCount)
	}
	return nil
}
