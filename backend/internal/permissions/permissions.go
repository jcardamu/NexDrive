package permissions

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/nexdrive/backend/internal/auth"
)

var (
	ErrNotFound  = errors.New("resource not found")
	ErrForbidden = errors.New("insufficient permissions")
	ErrGone      = errors.New("resource expired")
)

// Capability describes what actions a principal may perform on a space or node.
type Capability struct {
	CanRead       bool
	CanWrite      bool
	CanDelete     bool
	CanPurge      bool
	CanShare      bool
	CanManage     bool
	EffectiveRole string
	ViaNodeShare  bool
	ShareRootID   *uuid.UUID
}

// NodeRecord is the internal DB representation of a node returned alongside permission checks.
type NodeRecord struct {
	ID               uuid.UUID
	SpaceID          uuid.UUID
	ParentID         *uuid.UUID
	Name             string
	IsFolder         bool
	MimeType         string
	SizeBytes        int64
	Sha256           *string
	CurrentVersionID *uuid.UUID
	ThumbnailStatus  string
	ScanStatus       string
	QuarantinedAt    *time.Time
	CreatedBy        *uuid.UUID
	TrashedAt        *time.Time
	TrashedBy        *uuid.UUID
	OriginalParentID *uuid.UUID
	OriginalPath     *string
	CreatedAt        time.Time
	UpdatedAt        time.Time
}

// SpaceRecord is the internal DB representation of a space.
type SpaceRecord struct {
	ID                uuid.UUID
	Name              string
	Slug              string
	Type              string
	OwnerID           uuid.UUID
	StorageQuotaBytes *int64
	StorageUsedBytes  int64
	CreatedAt         time.Time
	UpdatedAt         time.Time
}

// PublicLinkRecord is the internal DB representation of a public link.
type PublicLinkRecord struct {
	ID            uuid.UUID
	NodeID        uuid.UUID
	Token         string
	CreatedBy     uuid.UUID
	Permission    string
	PasswordHash  *string
	ExpiresAt     *time.Time
	DownloadCount int64
	CreatedAt     time.Time
}

// Evaluator enforces NexDrive RBAC and ACL rules against PostgreSQL.
type Evaluator struct {
	pool *pgxpool.Pool
}

func NewEvaluator(pool *pgxpool.Pool) *Evaluator {
	return &Evaluator{pool: pool}
}

// SpaceCapabilityFromRole converts a space type/ownership/membership role into Capability flags.
func SpaceCapabilityFromRole(spaceType string, isOwner bool, memberRole string) (Capability, bool) {
	if spaceType == "personal" {
		if isOwner {
			return Capability{
				CanRead:       true,
				CanWrite:      true,
				CanDelete:     true,
				CanPurge:      true,
				CanShare:      true,
				CanManage:     true,
				EffectiveRole: "manager",
			}, true
		}
		return Capability{}, false
	}

	switch memberRole {
	case "manager":
		return Capability{
			CanRead:       true,
			CanWrite:      true,
			CanDelete:     true,
			CanPurge:      true,
			CanShare:      true,
			CanManage:     true,
			EffectiveRole: "manager",
		}, true
	case "editor":
		return Capability{
			CanRead:       true,
			CanWrite:      true,
			CanDelete:     true,
			CanPurge:      false,
			CanShare:      true,
			CanManage:     false,
			EffectiveRole: "editor",
		}, true
	case "viewer":
		return Capability{
			CanRead:       true,
			EffectiveRole: "viewer",
		}, true
	default:
		return Capability{}, false
	}
}

// NodeShareCapability converts a node_shares permission and root-match flag into Capability flags.
func NodeShareCapability(permission string, isShareRoot bool, shareRootID uuid.UUID) (Capability, bool) {
	rootCopy := shareRootID
	switch permission {
	case "editor":
		return Capability{
			CanRead:       true,
			CanWrite:      true,
			CanDelete:     !isShareRoot, // Cannot delete, rename, or move the shared root itself
			CanPurge:      false,
			CanShare:      false,
			CanManage:     false,
			EffectiveRole: "editor",
			ViaNodeShare:  true,
			ShareRootID:   &rootCopy,
		}, true
	case "viewer":
		return Capability{
			CanRead:       true,
			EffectiveRole: "viewer",
			ViaNodeShare:  true,
			ShareRootID:   &rootCopy,
		}, true
	default:
		return Capability{}, false
	}
}

// CheckSpace loads a space and evaluates the user's space-level capability.
func (e *Evaluator) CheckSpace(ctx context.Context, userID, spaceID uuid.UUID) (Capability, SpaceRecord, error) {
	var sp SpaceRecord
	var memberRole *string
	err := e.pool.QueryRow(ctx, `
		SELECT s.id, s.name, s.slug, s.type, s.owner_id, s.storage_quota_bytes, s.storage_used_bytes, s.created_at, s.updated_at,
		       sm.role
		FROM spaces s
		LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $2
		WHERE s.id = $1
	`, spaceID, userID).Scan(
		&sp.ID, &sp.Name, &sp.Slug, &sp.Type, &sp.OwnerID,
		&sp.StorageQuotaBytes, &sp.StorageUsedBytes, &sp.CreatedAt, &sp.UpdatedAt, &memberRole,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Capability{}, sp, ErrNotFound
		}
		return Capability{}, sp, err
	}

	roleStr := ""
	if memberRole != nil {
		roleStr = *memberRole
	}
	capab, ok := SpaceCapabilityFromRole(sp.Type, sp.OwnerID == userID, roleStr)
	if !ok {
		return Capability{}, sp, ErrForbidden
	}
	return capab, sp, nil
}

// CheckNode evaluates a user's access to a node via space membership or ancestor-aware node_shares.
func (e *Evaluator) CheckNode(ctx context.Context, userID, nodeID uuid.UUID) (Capability, NodeRecord, error) {
	var n NodeRecord
	var spaceType string
	var spaceOwnerID uuid.UUID
	var memberRole *string

	err := e.pool.QueryRow(ctx, `
		SELECT n.id, n.space_id, n.parent_id, n.name, n.is_folder, n.mime_type, n.size_bytes,
		       n.sha256, n.current_version_id, n.thumbnail_status, n.scan_status, n.quarantined_at, n.created_by,
		       n.trashed_at, n.trashed_by, n.original_parent_id, n.original_path,
		       n.created_at, n.updated_at,
		       s.type, s.owner_id, sm.role
		FROM nodes n
		JOIN spaces s ON s.id = n.space_id
		LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = $2
		WHERE n.id = $1
	`, nodeID, userID).Scan(
		&n.ID, &n.SpaceID, &n.ParentID, &n.Name, &n.IsFolder, &n.MimeType, &n.SizeBytes,
		&n.Sha256, &n.CurrentVersionID, &n.ThumbnailStatus, &n.ScanStatus, &n.QuarantinedAt, &n.CreatedBy,
		&n.TrashedAt, &n.TrashedBy, &n.OriginalParentID, &n.OriginalPath,
		&n.CreatedAt, &n.UpdatedAt,
		&spaceType, &spaceOwnerID, &memberRole,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Capability{}, n, ErrNotFound
		}
		return Capability{}, n, err
	}

	roleStr := ""
	if memberRole != nil {
		roleStr = *memberRole
	}
	if capab, ok := SpaceCapabilityFromRole(spaceType, spaceOwnerID == userID, roleStr); ok {
		return capab, n, nil
	}

	// Non-members cannot access trashed nodes via shares.
	if n.TrashedAt != nil {
		return Capability{}, n, ErrForbidden
	}

	// Walk up non-trashed ancestors looking for node_shares targeting userID.
	var shareRootID uuid.UUID
	var perm string
	err = e.pool.QueryRow(ctx, `
		WITH RECURSIVE anc AS (
			SELECT id, parent_id, 0 AS depth
			FROM nodes
			WHERE id = $1 AND trashed_at IS NULL
			UNION ALL
			SELECT p.id, p.parent_id, a.depth + 1
			FROM nodes p
			JOIN anc a ON p.id = a.parent_id
			WHERE p.trashed_at IS NULL
		)
		SELECT ns.node_id, ns.permission
		FROM anc
		JOIN node_shares ns ON ns.node_id = anc.id
		WHERE ns.shared_with_user_id = $2
		ORDER BY CASE WHEN ns.permission = 'editor' THEN 0 ELSE 1 END, anc.depth ASC
		LIMIT 1
	`, nodeID, userID).Scan(&shareRootID, &perm)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Capability{}, n, ErrForbidden
		}
		return Capability{}, n, err
	}

	capab, ok := NodeShareCapability(perm, shareRootID == n.ID, shareRootID)
	if !ok {
		return Capability{}, n, ErrForbidden
	}
	return capab, n, nil
}

// IsDescendantOrSelf checks whether targetID equals ancestorID or is a non-trashed descendant of ancestorID.
func (e *Evaluator) IsDescendantOrSelf(ctx context.Context, ancestorID, targetID uuid.UUID) (bool, error) {
	if ancestorID == targetID {
		return true, nil
	}
	var found bool
	err := e.pool.QueryRow(ctx, `
		WITH RECURSIVE anc AS (
			SELECT id, parent_id
			FROM nodes
			WHERE id = $1 AND trashed_at IS NULL
			UNION ALL
			SELECT p.id, p.parent_id
			FROM nodes p
			JOIN anc a ON p.id = a.parent_id
			WHERE p.trashed_at IS NULL
		)
		SELECT EXISTS(SELECT 1 FROM anc WHERE id = $2)
	`, targetID, ancestorID).Scan(&found)
	return found, err
}

// CheckPublicLink resolves a public link by token, checks expiration & active node, and verifies optional unlock token.
func (e *Evaluator) CheckPublicLink(ctx context.Context, token string, jwtMgr *auth.JWTManager, presentedPublicToken string) (PublicLinkRecord, NodeRecord, bool, error) {
	var link PublicLinkRecord
	var n NodeRecord
	err := e.pool.QueryRow(ctx, `
		SELECT l.id, l.node_id, l.token, l.created_by, l.permission, l.password_hash, l.expires_at, l.download_count, l.created_at,
		       n.id, n.space_id, n.parent_id, n.name, n.is_folder, n.mime_type, n.size_bytes,
		       n.sha256, n.current_version_id, n.thumbnail_status, n.scan_status, n.quarantined_at, n.created_by,
		       n.trashed_at, n.trashed_by, n.original_parent_id, n.original_path,
		       n.created_at, n.updated_at
		FROM public_links l
		JOIN nodes n ON n.id = l.node_id
		WHERE l.token = $1
	`, token).Scan(
		&link.ID, &link.NodeID, &link.Token, &link.CreatedBy, &link.Permission, &link.PasswordHash, &link.ExpiresAt, &link.DownloadCount, &link.CreatedAt,
		&n.ID, &n.SpaceID, &n.ParentID, &n.Name, &n.IsFolder, &n.MimeType, &n.SizeBytes,
		&n.Sha256, &n.CurrentVersionID, &n.ThumbnailStatus, &n.ScanStatus, &n.QuarantinedAt, &n.CreatedBy,
		&n.TrashedAt, &n.TrashedBy, &n.OriginalParentID, &n.OriginalPath,
		&n.CreatedAt, &n.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return link, n, false, ErrNotFound
		}
		return link, n, false, err
	}
	if n.TrashedAt != nil {
		return link, n, false, ErrNotFound
	}
	if link.ExpiresAt != nil && link.ExpiresAt.Before(time.Now().UTC()) {
		return link, n, false, ErrGone
	}

	if link.PasswordHash == nil {
		return link, n, true, nil
	}
	if presentedPublicToken == "" || jwtMgr == nil {
		return link, n, false, nil
	}
	claims, err := jwtMgr.ParsePublicToken(presentedPublicToken)
	if err != nil || claims.LinkID != link.ID.String() {
		return link, n, false, nil
	}
	return link, n, true, nil
}
