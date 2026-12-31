package handlers

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/events"
	"github.com/nexdrive/backend/internal/jobs"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/permissions"
	"github.com/nexdrive/backend/internal/security"
	"github.com/nexdrive/backend/internal/storage"
)

const (
	maxTransferNodes       = 500
	maxTransferRecurseDepth = 64
	maxTransferAuditNames  = 25
)

// compoundTransferExtensions lists multi-dot extensions ordered longest-first.
var compoundTransferExtensions = []string{
	".nexdraw.json",
	".tar.bz2",
	".tar.gz",
	".tar.xz",
	".tar.zst",
	".d.ts",
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-testable without PostgreSQL)
// ---------------------------------------------------------------------------

func dedupeUUIDs(ids []uuid.UUID) []uuid.UUID {
	if len(ids) == 0 {
		return nil
	}
	seen := make(map[uuid.UUID]struct{}, len(ids))
	out := make([]uuid.UUID, 0, len(ids))
	for _, id := range ids {
		if id == uuid.Nil {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	return out
}

func sortedUniqueUUIDs(ids []uuid.UUID) []uuid.UUID {
	uniq := dedupeUUIDs(ids)
	sort.Slice(uniq, func(i, j int) bool {
		return uniq[i].String() < uniq[j].String()
	})
	return uniq
}

func normalizeTransferName(s string) string {
	return strings.ToLower(strings.TrimSpace(s))
}

func joinTransferRelPath(prefix, name string) string {
	if prefix == "" {
		return name
	}
	return prefix + "/" + name
}

func joinTransferConflictKey(prefix, name string) string {
	norm := normalizeTransferName(name)
	if prefix == "" {
		return norm
	}
	return prefix + "/" + norm
}

// splitTransferFilename splits a filename into (stem, ext) while safely handling
// folders, dotfiles without an extension (".env"), dotfiles with an extension
// (".eslintrc.json"), and compound extensions (".tar.gz", ".nexdraw.json", etc.).
func splitTransferFilename(name string, isFolder bool) (string, string) {
	if isFolder || name == "" {
		return name, ""
	}
	lower := strings.ToLower(name)
	for _, ce := range compoundTransferExtensions {
		if len(name) > len(ce) && strings.HasSuffix(lower, ce) {
			return name[:len(name)-len(ce)], name[len(name)-len(ce):]
		}
	}
	dot := strings.LastIndexByte(name, '.')
	if dot <= 0 || dot == len(name)-1 {
		return name, ""
	}
	return name[:dot], name[dot:]
}

// generateUniqueTransferName picks a collision-free name against the normalized set `used`
// and reserves the chosen normalized name inside `used`.
// When copyMode is true, generates "Nombre (copia).ext", "Nombre (copia 2).ext", ...
// When copyMode is false, keeps desired if free, otherwise "Nombre (1).ext", "Nombre (2).ext", ...
func generateUniqueTransferName(desired string, isFolder bool, used map[string]struct{}, copyMode bool) string {
	stem, ext := splitTransferFilename(desired, isFolder)
	if copyMode {
		for i := 1; i < 10000; i++ {
			var candidate string
			if i == 1 {
				candidate = fmt.Sprintf("%s (copia)%s", stem, ext)
			} else {
				candidate = fmt.Sprintf("%s (copia %d)%s", stem, i, ext)
			}
			norm := normalizeTransferName(candidate)
			if _, exists := used[norm]; !exists {
				used[norm] = struct{}{}
				return candidate
			}
		}
		return fmt.Sprintf("%s (copia %d)%s", stem, time.Now().UnixNano(), ext)
	}

	if norm := normalizeTransferName(desired); norm != "" {
		if _, exists := used[norm]; !exists {
			used[norm] = struct{}{}
			return desired
		}
	}
	for i := 1; i < 10000; i++ {
		candidate := fmt.Sprintf("%s (%d)%s", stem, i, ext)
		norm := normalizeTransferName(candidate)
		if _, exists := used[norm]; !exists {
			used[norm] = struct{}{}
			return candidate
		}
	}
	return fmt.Sprintf("%s (%d)%s", stem, time.Now().UnixNano(), ext)
}

func classifyTransferConflict(srcIsFolder, dstIsFolder bool) (string, []string) {
	switch {
	case !srcIsFolder && !dstIsFolder:
		return "file_vs_file", []string{"replace_version", "keep_both", "skip"}
	case srcIsFolder && dstIsFolder:
		return "folder_vs_folder", []string{"merge", "keep_both", "skip"}
	default:
		return "type_mismatch", []string{"keep_both", "skip"}
	}
}

func isIdenticalTransferContent(srcIsFolder, dstIsFolder bool, srcSha, dstSha *string) bool {
	if srcIsFolder || dstIsFolder || srcSha == nil || dstSha == nil {
		return false
	}
	s := strings.ToLower(strings.TrimSpace(*srcSha))
	d := strings.ToLower(strings.TrimSpace(*dstSha))
	return s != "" && s == d
}

func isValidTransferAction(action string) bool {
	switch action {
	case "replace_version", "merge", "keep_both", "skip":
		return true
	default:
		return false
	}
}

func isActionAllowedForConflict(action, conflictType string) bool {
	switch conflictType {
	case "file_vs_file":
		return action == "replace_version" || action == "keep_both" || action == "skip"
	case "folder_vs_folder":
		return action == "merge" || action == "keep_both" || action == "skip"
	case "type_mismatch":
		return action == "keep_both" || action == "skip"
	default:
		return false
	}
}

// resolveTransferConflictAction resolves a single conflict from explicit map (by conflict_id or conflict_key)
// or compatible default_resolution. If an explicit entry exists and is incompatible with conflict_type,
// invalidExplicit is returned true. Incompatible default_resolution values are ignored so callers return 409.
func resolveTransferConflictAction(c models.TransferConflict, explicit map[string]string, defaultRes string) (action string, invalidExplicit bool) {
	if explicit != nil {
		if raw, ok := explicit[c.ConflictID]; ok && strings.TrimSpace(raw) != "" {
			norm := strings.ToLower(strings.TrimSpace(raw))
			if !isActionAllowedForConflict(norm, c.ConflictType) {
				return "", true
			}
			return norm, false
		}
		if raw, ok := explicit[c.ConflictKey]; ok && strings.TrimSpace(raw) != "" {
			norm := strings.ToLower(strings.TrimSpace(raw))
			if !isActionAllowedForConflict(norm, c.ConflictType) {
				return "", true
			}
			return norm, false
		}
	}
	def := strings.ToLower(strings.TrimSpace(defaultRes))
	if def != "" && isActionAllowedForConflict(def, c.ConflictType) {
		return def, false
	}
	return "", false
}

func computeAvailableQuotaBytes(userQuota *int64, userUsed int64, spaceQuota *int64, spaceUsed int64) *int64 {
	var hasLimit bool
	var minRem int64

	consider := func(quota *int64, used int64) {
		if quota == nil || *quota <= 0 {
			return
		}
		rem := *quota - used
		if rem < 0 {
			rem = 0
		}
		if !hasLimit || rem < minRem {
			minRem = rem
			hasLimit = true
		}
	}
	consider(userQuota, userUsed)
	consider(spaceQuota, spaceUsed)

	if !hasLimit {
		return nil
	}
	return &minRem
}

func evaluateVaultGuard(involvedVault, hasVaultConfig, vaultUnlocked bool) (string, string) {
	if !involvedVault {
		return "", ""
	}
	if !hasVaultConfig {
		return "VAULT_NOT_CONFIGURED", "Debes configurar primero un PIN en la Caja Fuerte para transferir estos elementos."
	}
	if !vaultUnlocked {
		return "VAULT_LOCKED", "Desbloquea la Caja Fuerte para mover o copiar elementos protegidos."
	}
	return "", ""
}

func validateTransferRequestShape(operation string, nodeIDs []uuid.UUID) (normOp string, deduped []uuid.UUID, errMsg string) {
	normOp = strings.ToLower(strings.TrimSpace(operation))
	if normOp != "move" && normOp != "copy" {
		return "", nil, "operation debe ser 'move' o 'copy'."
	}
	deduped = dedupeUUIDs(nodeIDs)
	if len(deduped) == 0 {
		return "", nil, "node_ids debe contener al menos un elemento."
	}
	if len(deduped) > maxTransferNodes {
		return "", nil, fmt.Sprintf("node_ids no puede superar %d elementos.", maxTransferNodes)
	}
	return normOp, deduped, ""
}

func resolveTransferTargetParentOpt(parentOpt, folderAliasOpt models.Optional[uuid.UUID]) (hasTarget bool, targetParentID *uuid.UUID) {
	if parentOpt.Set {
		if parentOpt.Valid {
			v := parentOpt.Value
			return true, &v
		}
		return true, nil
	}
	if folderAliasOpt.Set {
		if folderAliasOpt.Valid {
			v := folderAliasOpt.Value
			return true, &v
		}
		return true, nil
	}
	return false, nil
}

func httpStatusForBlockedCode(code string) int {
	switch code {
	case "NOT_FOUND":
		return http.StatusNotFound
	case "FORBIDDEN", "SHARED_ROOT_FORBIDDEN", "VAULT_LOCKED":
		return http.StatusForbidden
	case "QUOTA_EXCEEDED":
		return http.StatusRequestEntityTooLarge
	default:
		return http.StatusBadRequest
	}
}

func validateTransferExecuteResolutions(defaultRes string, resolutions map[string]string) (normDefault string, normMap map[string]string, errMsg string) {
	normDefault = strings.ToLower(strings.TrimSpace(defaultRes))
	if normDefault != "" && !isValidTransferAction(normDefault) {
		return "", nil, fmt.Sprintf("default_resolution inválida: %q", defaultRes)
	}
	if len(resolutions) > 0 {
		normMap = make(map[string]string, len(resolutions))
		for k, v := range resolutions {
			nk := strings.TrimSpace(k)
			nv := strings.ToLower(strings.TrimSpace(v))
			if nv == "" {
				continue
			}
			if !isValidTransferAction(nv) {
				return "", nil, fmt.Sprintf("resolución inválida para %q: %q", nk, v)
			}
			normMap[nk] = nv
		}
	}
	return normDefault, normMap, ""
}

// ---------------------------------------------------------------------------
// Internal DB/Disk types
// ---------------------------------------------------------------------------

type transferNodeMeta struct {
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
	IsVault          bool
	TrashedAt        *time.Time
	UpdatedAt        time.Time
}

func (m transferNodeMeta) toConflictMeta() models.TransferConflictNodeMeta {
	return models.TransferConflictNodeMeta{
		ID:        m.ID,
		Name:      m.Name,
		SizeBytes: m.SizeBytes,
		UpdatedAt: m.UpdatedAt,
		MimeType:  m.MimeType,
		Sha256:    m.Sha256,
		IsFolder:  m.IsFolder,
	}
}

type transferPlanContext struct {
	Operation        string
	TargetSpaceID       uuid.UUID
	TargetParentID      *uuid.UUID
	TargetParentIsVault bool
	TargetFolderName    string
	TargetSpaceOwner    uuid.UUID
	Sources          []transferNodeMeta
	SourceSpaceOwner map[uuid.UUID]uuid.UUID
	InvolvedSpaces   []uuid.UUID
	Preflight        models.TransferPreflightResponse
}

type transferBlobMove struct {
	from string
	to   string
}

type transferThumbRef struct {
	nodeID    uuid.UUID
	versionID uuid.UUID
}

type transferSyncThumb struct {
	nodeID    uuid.UUID
	versionID uuid.UUID
	mimeType  string
	sizeBytes int64
	spaceID   uuid.UUID
	parentID  *uuid.UUID
	name      string
}

type transferQueuedEvent struct {
	eventName string
	spaceID   uuid.UUID
	nodeID    uuid.UUID
	parentID  *uuid.UUID
	isFolder  *bool
	name      string
}

type transferDiskTracker struct {
	store         *storage.LocalStorage
	moved         []transferBlobMove
	createdFiles  []string
	createdDirs   []string
	deleteAfter   []string
	thumbsDelete  []transferThumbRef
	emptyDirsPost []string
	thumbJobs     []transferThumbRef
	syncThumbs    []transferSyncThumb
	events        []transferQueuedEvent
	spaceDeltas   map[uuid.UUID]int64
	userDeltas    map[uuid.UUID]int64
}

func newTransferDiskTracker(store *storage.LocalStorage) *transferDiskTracker {
	return &transferDiskTracker{
		store:       store,
		spaceDeltas: make(map[uuid.UUID]int64),
		userDeltas:  make(map[uuid.UUID]int64),
	}
}

func (t *transferDiskTracker) rollback() {
	if t.store == nil {
		return
	}
	for i := len(t.createdFiles) - 1; i >= 0; i-- {
		_ = t.store.DeleteBlob(t.createdFiles[i])
	}
	for i := len(t.moved) - 1; i >= 0; i-- {
		_ = t.store.MoveBlob(t.moved[i].to, t.moved[i].from)
	}
	for i := len(t.createdDirs) - 1; i >= 0; i-- {
		_ = t.store.RemoveEmptyDir(t.createdDirs[i])
	}
}

func (t *transferDiskTracker) addSpaceDelta(spaceID uuid.UUID, delta int64) {
	if delta == 0 {
		return
	}
	t.spaceDeltas[spaceID] += delta
}

func (t *transferDiskTracker) addUserDelta(userID uuid.UUID, delta int64) {
	if delta == 0 {
		return
	}
	t.userDeltas[userID] += delta
}

func (t *transferDiskTracker) queueEvent(eventName string, spaceID, nodeID uuid.UUID, parentID *uuid.UUID, isFolder *bool, name string) {
	t.events = append(t.events, transferQueuedEvent{
		eventName: eventName,
		spaceID:   spaceID,
		nodeID:    nodeID,
		parentID:  parentID,
		isFolder:  isFolder,
		name:      name,
	})
}

type transferExecState struct {
	operation      string
	actorID        uuid.UUID
	dstSpaceID     uuid.UUID
	dstSpaceOwner  uuid.UUID
	dstRootIsVault bool
	srcSpaceOwners map[uuid.UUID]uuid.UUID
	resolutions    map[string]string
	defaultRes     string
	tracker        *transferDiskTracker
	summary        models.TransferExecuteSummary
	items          []models.TransferExecuteItem
	auditNames     []string
}

func (s *transferExecState) recordAuditName(name string) {
	if len(s.auditNames) < maxTransferAuditNames && strings.TrimSpace(name) != "" {
		s.auditNames = append(s.auditNames, name)
	}
}

const maxTransferAuditTargetRunes = 180

// formatTransferAuditTarget builds a descriptive, UUID-free Spanish audit target label
// for move/copy operations, e.g. `Mover a «06-Merge-Destino»: Proyectos`.
func formatTransferAuditTarget(op, targetFolder string, fileNames []string) string {
	return formatTransferAuditTargetWithMerge(op, targetFolder, fileNames, 0)
}

func formatTransferAuditTargetWithMerge(op, targetFolder string, fileNames []string, merged int) string {
	var verb string
	switch strings.ToLower(strings.TrimSpace(op)) {
	case "move":
		if merged > 0 {
			verb = "Mover (fusión) a"
		} else {
			verb = "Mover a"
		}
	case "copy":
		if merged > 0 {
			verb = "Copiar (fusión) a"
		} else {
			verb = "Copiar a"
		}
	default:
		if merged > 0 {
			verb = "Transferir (fusión) a"
		} else {
			verb = "Transferir a"
		}
	}

	folder := strings.TrimSpace(targetFolder)
	if folder == "" {
		folder = "Mi Unidad"
	}

	seen := make(map[string]struct{}, len(fileNames))
	clean := make([]string, 0, len(fileNames))
	for _, raw := range fileNames {
		n := strings.TrimSpace(raw)
		if n == "" {
			continue
		}
		key := strings.ToLower(n)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		clean = append(clean, n)
	}

	var out string
	switch {
	case len(clean) == 0:
		out = fmt.Sprintf("%s «%s»", verb, folder)
	case len(clean) <= 3:
		out = fmt.Sprintf("%s «%s»: %s", verb, folder, strings.Join(clean, ", "))
	default:
		out = fmt.Sprintf("%s «%s»: %s (+%d más)", verb, folder, strings.Join(clean[:3], ", "), len(clean)-3)
	}

	runes := []rune(out)
	if len(runes) > maxTransferAuditTargetRunes {
		return string(runes[:maxTransferAuditTargetRunes-3]) + "..."
	}
	return out
}

func (s *transferExecState) addItem(srcID uuid.UUID, resultID *uuid.UUID, name, action, errMsg string) {
	s.items = append(s.items, models.TransferExecuteItem{
		SourceNodeID: srcID,
		ResultNodeID: resultID,
		Name:         name,
		Action:       action,
		Error:        errMsg,
	})
	switch action {
	case "moved", "copied", "no_op", "auto_duplicated":
		s.summary.Succeeded++
	case "replaced_version":
		s.summary.Succeeded++
		s.summary.ReplacedAsVersion++
	case "merged":
		s.summary.Succeeded++
		s.summary.Merged++
	case "renamed":
		s.summary.Succeeded++
		s.summary.Renamed++
	case "skipped":
		s.summary.Skipped++
	case "failed":
		s.summary.Failed++
	}
}

// ---------------------------------------------------------------------------
// HTTP Handlers
// ---------------------------------------------------------------------------

// TransferPreflight handles POST /api/v1/nodes/transfer/preflight.
func (h *Handler) TransferPreflight(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.TransferPreflightRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	op, nodeIDs, errMsg := validateTransferRequestShape(req.Operation, req.NodeIDs)
	if errMsg != "" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", errMsg)
		return
	}
	_, targetParentID := resolveTransferTargetParentOpt(req.TargetParentID, req.TargetFolderID)

	plan, err := h.buildTransferPlan(r.Context(), r, h.Pool, u.ID, op, nodeIDs, req.TargetSpaceID, targetParentID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "No se pudo analizar la transferencia.")
		return
	}

	models.WriteJSON(w, http.StatusOK, plan.Preflight)
}

// TransferExecute handles POST /api/v1/nodes/transfer/execute.
func (h *Handler) TransferExecute(w http.ResponseWriter, r *http.Request) {
	u, _ := auth.UserFromContext(r.Context())
	var req models.TransferExecuteRequest
	if err := models.DecodeJSON(w, r, &req); err != nil {
		models.WriteError(w, http.StatusBadRequest, "INVALID_JSON", err.Error())
		return
	}

	op, nodeIDs, errMsg := validateTransferRequestShape(req.Operation, req.NodeIDs)
	if errMsg != "" {
		models.WriteError(w, http.StatusBadRequest, "VALIDATION_ERROR", errMsg)
		return
	}
	defaultRes, resolutions, resErr := validateTransferExecuteResolutions(req.DefaultResolution, req.Resolutions)
	if resErr != "" {
		models.WriteError(w, http.StatusBadRequest, "INVALID_RESOLUTION", resErr)
		return
	}
	_, targetParentID := resolveTransferTargetParentOpt(req.TargetParentID, req.TargetFolderID)

	// Pre-check outside transaction to discover all involved spaces for deterministic advisory lock ordering.
	prePlan, err := h.buildTransferPlan(r.Context(), r, h.Pool, u.ID, op, nodeIDs, req.TargetSpaceID, targetParentID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "No se pudo preparar la transferencia.")
		return
	}
	if len(prePlan.Preflight.BlockedErrors) > 0 {
		first := prePlan.Preflight.BlockedErrors[0]
		models.WriteError(w, httpStatusForBlockedCode(first.Code), first.Code, first.Message, prePlan.Preflight.BlockedErrors)
		return
	}

	tx, err := h.Pool.Begin(r.Context())
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "No se pudo iniciar la transacción de transferencia.")
		return
	}
	defer tx.Rollback(r.Context())

	// Acquire space-scoped advisory locks in sorted order to prevent deadlocks and TOCTOU races.
	for _, sid := range sortedUniqueUUIDs(prePlan.InvolvedSpaces) {
		if _, err := tx.Exec(r.Context(), `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, "nexdrive:transfer:"+sid.String()); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "No se pudo bloquear el espacio destino.")
			return
		}
	}

	// Lock user and space rows in deterministic order (users -> spaces, sorted UUIDs)
	// matching uploads.go and nodes.go to avoid AB/BA deadlocks.
	lockUserIDs := []uuid.UUID{u.ID}
	if prePlan.TargetSpaceOwner != uuid.Nil {
		lockUserIDs = append(lockUserIDs, prePlan.TargetSpaceOwner)
	}
	for _, ownerID := range prePlan.SourceSpaceOwner {
		if ownerID != uuid.Nil {
			lockUserIDs = append(lockUserIDs, ownerID)
		}
	}
	for _, uid := range sortedUniqueUUIDs(lockUserIDs) {
		if _, err := tx.Exec(r.Context(), `SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, uid); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "No se pudo bloquear la cuota de usuario.")
			return
		}
	}
	for _, sid := range sortedUniqueUUIDs(prePlan.InvolvedSpaces) {
		if _, err := tx.Exec(r.Context(), `SELECT 1 FROM spaces WHERE id = $1 FOR UPDATE`, sid); err != nil {
			models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "No se pudo bloquear el espacio.")
			return
		}
	}

	// Re-run full preflight analysis inside the locked transaction to eliminate TOCTOU races.
	plan, err := h.buildTransferPlan(r.Context(), r, tx, u.ID, op, nodeIDs, &prePlan.TargetSpaceID, targetParentID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "No se pudo revalidar la transferencia.")
		return
	}
	if len(plan.Preflight.BlockedErrors) > 0 {
		first := plan.Preflight.BlockedErrors[0]
		models.WriteError(w, httpStatusForBlockedCode(first.Code), first.Code, first.Message, plan.Preflight.BlockedErrors)
		return
	}

	// Validate that every reachable conflict has a valid allowed resolution.
	// When a parent folder_vs_folder resolves to keep_both or skip, its nested conflicts are not required.
	if hasInvalid, hasUnresolved := checkReachableConflictResolutions(plan.Preflight.Conflicts, resolutions, defaultRes); hasInvalid {
		models.WriteError(w, http.StatusBadRequest, "INVALID_RESOLUTION", "Una o más resoluciones no son compatibles con el tipo de conflicto.")
		return
	} else if hasUnresolved {
		models.WriteJSON(w, http.StatusConflict, models.TransferConflictErrorResponse{
			Error: models.ErrorBody{
				Code:    "TRANSFER_CONFLICT",
				Message: "Se detectaron nuevos conflictos en la carpeta destino.",
			},
			Preflight: plan.Preflight,
		})
		return
	}

	tracker := newTransferDiskTracker(h.Storage)
	state := &transferExecState{
		operation:      op,
		actorID:        u.ID,
		dstSpaceID:     plan.TargetSpaceID,
		dstSpaceOwner:  plan.TargetSpaceOwner,
		dstRootIsVault: plan.TargetParentIsVault,
		srcSpaceOwners: plan.SourceSpaceOwner,
		resolutions:    resolutions,
		defaultRes:     defaultRes,
		tracker:        tracker,
		items:          make([]models.TransferExecuteItem, 0, len(plan.Sources)),
	}

	dstChildren, err := listActiveChildrenMeta(r.Context(), tx, plan.TargetSpaceID, plan.TargetParentID)
	if err != nil {
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "No se pudo leer la carpeta destino.")
		return
	}
	dstByNorm := make(map[string]transferNodeMeta, len(dstChildren))
	dstUsedNames := make(map[string]struct{}, len(dstChildren))
	for _, ch := range dstChildren {
		norm := normalizeTransferName(ch.Name)
		dstByNorm[norm] = ch
		dstUsedNames[norm] = struct{}{}
	}

	for _, src := range plan.Sources {
		state.recordAuditName(src.Name)
		if err := h.executeTransferNode(r.Context(), tx, state, src, plan.TargetParentID, dstByNorm, dstUsedNames, "", "", 0); err != nil {
			tracker.rollback()
			models.WriteError(w, http.StatusInternalServerError, "TRANSFER_ERROR", "No se pudo completar la transferencia: "+err.Error())
			return
		}
	}

	// Re-apply exact space & user storage deltas accumulated during execution.
	if err := applyStorageDeltasTx(r.Context(), tx, tracker.spaceDeltas, tracker.userDeltas); err != nil {
		tracker.rollback()
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "No se pudo actualizar el uso de almacenamiento.")
		return
	}

	if err := tx.Commit(r.Context()); err != nil {
		tracker.rollback()
		models.WriteError(w, http.StatusInternalServerError, "DB_ERROR", "No se pudo confirmar la transferencia.")
		return
	}

	// Post-commit disk cleanup, thumbnails, and SSE events.
	h.finalizeTransferPostCommit(r.Context(), tracker)

	// Human-readable security audit log (no raw UUIDs in target or summary fields).
	auditTarget := formatTransferAuditTargetWithMerge(op, plan.Preflight.TargetFolderName, state.auditNames, state.summary.Merged)
	h.emitAudit(r.Context(), r, security.SeverityInfo, security.EventNodesTransferred, &u.ID, auditTarget, map[string]any{
		"operation":           op,
		"target_folder":       plan.Preflight.TargetFolderName,
		"file_names":          state.auditNames,
		"total_items":         len(plan.Sources),
		"succeeded":           state.summary.Succeeded,
		"replaced_as_version": state.summary.ReplacedAsVersion,
		"merged":              state.summary.Merged,
		"renamed":             state.summary.Renamed,
		"skipped":             state.summary.Skipped,
		"failed":              state.summary.Failed,
	})

	models.WriteJSON(w, http.StatusOK, models.TransferExecuteResponse{
		Operation:      op,
		TargetSpaceID:  plan.TargetSpaceID,
		TargetParentID: plan.TargetParentID,
		Summary:        state.summary,
		Items:          state.items,
	})
}

// ---------------------------------------------------------------------------
// Preflight builder (shared between Preflight endpoint & Execute revalidation)
// ---------------------------------------------------------------------------

func (h *Handler) buildTransferPlan(
	ctx context.Context,
	r *http.Request,
	q storage.DBQuerier,
	userID uuid.UUID,
	operation string,
	nodeIDs []uuid.UUID,
	reqTargetSpaceID *uuid.UUID,
	reqTargetParentID *uuid.UUID,
) (transferPlanContext, error) {
	plan := transferPlanContext{
		Operation:        operation,
		TargetParentID:   reqTargetParentID,
		SourceSpaceOwner: make(map[uuid.UUID]uuid.UUID),
		Preflight: models.TransferPreflightResponse{
			Operation:                operation,
			TargetParentID:           reqTargetParentID,
			BlockedErrors:            make([]models.TransferBlockedError, 0),
			SameFolderNoOps:          make([]models.TransferNoOpItem, 0),
			SameFolderAutoDuplicates: make([]models.TransferAutoDuplicateItem, 0),
			Conflicts:                make([]models.TransferConflict, 0),
		},
	}

	spaceSet := make(map[uuid.UUID]struct{})
	addBlocked := func(code string, nodeID *uuid.UUID, nodeName, msg string) {
		plan.Preflight.BlockedErrors = append(plan.Preflight.BlockedErrors, models.TransferBlockedError{
			Code:     code,
			NodeID:   nodeID,
			NodeName: nodeName,
			Message:  msg,
		})
	}

	// 1. Load source nodes & evaluate per-source permissions and status.
	type loadedSource struct {
		meta  transferNodeMeta
		capab permissions.Capability
	}
	loaded := make([]loadedSource, 0, len(nodeIDs))
	loadedIDs := make(map[uuid.UUID]struct{}, len(nodeIDs))
	involvedVault := false

	for _, id := range nodeIDs {
		capab, nr, err := h.Perm.CheckNode(ctx, userID, id)
		if err != nil {
			nid := id
			if errors.Is(err, permissions.ErrNotFound) {
				addBlocked("NOT_FOUND", &nid, "", "Uno de los elementos seleccionados ya no existe.")
			} else if errors.Is(err, permissions.ErrForbidden) {
				addBlocked("FORBIDDEN", &nid, "", "No tienes permisos para acceder a uno de los elementos seleccionados.")
			} else {
				return plan, err
			}
			continue
		}

		// Read live transfer metadata inside q (transaction-consistent during Execute).
		meta, ok, qErr := loadTransferNodeMeta(ctx, q, id)
		if qErr != nil {
			return plan, qErr
		}
		if !ok {
			nid := id
			addBlocked("NOT_FOUND", &nid, nr.Name, fmt.Sprintf("El elemento %q ya no existe.", nr.Name))
			continue
		}

		spaceSet[meta.SpaceID] = struct{}{}
		loadedIDs[meta.ID] = struct{}{}
		loaded = append(loaded, loadedSource{meta: meta, capab: capab})

		if meta.IsVault {
			involvedVault = true
		}

		if meta.TrashedAt != nil {
			nid := meta.ID
			addBlocked("NODE_TRASHED", &nid, meta.Name, fmt.Sprintf("No se puede transferir %q porque está en la papelera.", meta.Name))
		}
		if meta.ScanStatus == "infected" {
			nid := meta.ID
			addBlocked("INFECTED_FILE", &nid, meta.Name, fmt.Sprintf("El archivo %q está en cuarentena por malware y no puede transferirse.", meta.Name))
		}
		if !capab.CanRead {
			nid := meta.ID
			addBlocked("FORBIDDEN", &nid, meta.Name, fmt.Sprintf("No tienes permiso de lectura sobre %q.", meta.Name))
		}
		if operation == "move" {
			if capab.ViaNodeShare && capab.ShareRootID != nil && *capab.ShareRootID == meta.ID {
				nid := meta.ID
				addBlocked("SHARED_ROOT_FORBIDDEN", &nid, meta.Name, fmt.Sprintf("No puedes mover la raíz compartida %q.", meta.Name))
			} else if !capab.CanWrite {
				nid := meta.ID
				addBlocked("FORBIDDEN", &nid, meta.Name, fmt.Sprintf("No tienes permiso de edición para mover %q.", meta.Name))
			}
		}
	}

	// Filter out any selected nodes whose ancestor is also selected in the same batch.
	filtered := make([]loadedSource, 0, len(loaded))
	for _, ls := range loaded {
		hasSelectedAnc, err := hasAncestorInSet(ctx, q, ls.meta.ID, loadedIDs)
		if err != nil {
			return plan, err
		}
		if !hasSelectedAnc {
			filtered = append(filtered, ls)
		}
	}
	for _, ls := range filtered {
		plan.Sources = append(plan.Sources, ls.meta)
	}

	// 2. Resolve destination space & parent folder.
	var targetSpaceID uuid.UUID
	var targetParentMeta *transferNodeMeta
	if reqTargetParentID != nil {
		tCapab, tNode, err := h.Perm.CheckNode(ctx, userID, *reqTargetParentID)
		if err != nil {
			tid := *reqTargetParentID
			if errors.Is(err, permissions.ErrNotFound) {
				addBlocked("NOT_FOUND", &tid, "", "La carpeta destino no existe.")
			} else if errors.Is(err, permissions.ErrForbidden) {
				addBlocked("FORBIDDEN", &tid, "", "No tienes permisos para acceder a la carpeta destino.")
			} else {
				return plan, err
			}
		} else {
			tm, ok, qErr := loadTransferNodeMeta(ctx, q, tNode.ID)
			if qErr != nil {
				return plan, qErr
			}
			if !ok || tm.TrashedAt != nil {
				tid := tNode.ID
				addBlocked("NOT_FOUND", &tid, tNode.Name, "La carpeta destino ya no está disponible.")
			} else if !tm.IsFolder {
				tid := tm.ID
				addBlocked("FORBIDDEN", &tid, tm.Name, "El destino seleccionado no es una carpeta.")
			} else {
				targetParentMeta = &tm
				targetSpaceID = tm.SpaceID
				if reqTargetSpaceID != nil && *reqTargetSpaceID != tm.SpaceID {
					tid := tm.ID
					addBlocked("FORBIDDEN", &tid, tm.Name, "La carpeta destino no pertenece al espacio indicado.")
				}
				if !tCapab.CanWrite {
					tid := tm.ID
					addBlocked("FORBIDDEN", &tid, tm.Name, fmt.Sprintf("No tienes permiso de escritura en la carpeta %q.", tm.Name))
				}
				plan.TargetFolderName = tm.Name
			}
		}
	} else {
		if reqTargetSpaceID != nil {
			targetSpaceID = *reqTargetSpaceID
		} else if len(plan.Sources) > 0 {
			targetSpaceID = plan.Sources[0].SpaceID
		}
	}

	if targetSpaceID != uuid.Nil {
		spaceSet[targetSpaceID] = struct{}{}
		plan.TargetSpaceID = targetSpaceID
		plan.Preflight.TargetSpaceID = targetSpaceID

		if reqTargetParentID == nil {
			tCapab, tSpace, err := h.Perm.CheckSpace(ctx, userID, targetSpaceID)
			if err != nil {
				sid := targetSpaceID
				if errors.Is(err, permissions.ErrNotFound) {
					addBlocked("NOT_FOUND", &sid, "", "El espacio destino no existe.")
				} else if errors.Is(err, permissions.ErrForbidden) {
					addBlocked("FORBIDDEN", &sid, "", "No tienes acceso al espacio destino.")
				} else {
					return plan, err
				}
			} else {
				if !tCapab.CanWrite {
					sid := targetSpaceID
					addBlocked("FORBIDDEN", &sid, tSpace.Name, fmt.Sprintf("No tienes permiso de escritura en %q.", normalizeSpaceDisplayName(tSpace.Name)))
				}
				plan.TargetFolderName = normalizeSpaceDisplayName(tSpace.Name)
				plan.TargetSpaceOwner = tSpace.OwnerID
			}
		}
		plan.Preflight.TargetFolderName = plan.TargetFolderName
	}

	// Load space owners for all involved spaces.
	for sid := range spaceSet {
		plan.InvolvedSpaces = append(plan.InvolvedSpaces, sid)
		var ownerID uuid.UUID
		if err := q.QueryRow(ctx, `SELECT owner_id FROM spaces WHERE id = $1`, sid).Scan(&ownerID); err == nil {
			plan.SourceSpaceOwner[sid] = ownerID
			if sid == targetSpaceID {
				plan.TargetSpaceOwner = ownerID
			}
		}
	}

	// 3. Cross-space move delete permission + cycle detection.
	for _, ls := range filtered {
		if operation == "move" && targetSpaceID != uuid.Nil && ls.meta.SpaceID != targetSpaceID && !ls.capab.CanDelete {
			nid := ls.meta.ID
			addBlocked("FORBIDDEN", &nid, ls.meta.Name, fmt.Sprintf("No tienes permiso para mover %q fuera de su espacio actual.", ls.meta.Name))
		}
		if ls.meta.IsFolder && reqTargetParentID != nil {
			isDesc, err := isDescendantOrSelfQ(ctx, q, ls.meta.ID, *reqTargetParentID)
			if err != nil {
				return plan, err
			}
			if isDesc {
				nid := ls.meta.ID
				addBlocked("CYCLE_DETECTED", &nid, ls.meta.Name, fmt.Sprintf("No puedes mover o copiar la carpeta %q dentro de sí misma o una subcarpeta.", ls.meta.Name))
			}
		}
	}

	// 4. Vault isolation check across all source subtrees AND target parent/ancestors.
	if reqTargetParentID != nil {
		if tv, err := nodeOrAncestorIsVault(ctx, q, *reqTargetParentID); err == nil && tv {
			plan.TargetParentIsVault = true
			involvedVault = true
		}
	}
	if !involvedVault && len(plan.Sources) > 0 {
		srcIDs := make([]uuid.UUID, 0, len(plan.Sources))
		for _, s := range plan.Sources {
			srcIDs = append(srcIDs, s.ID)
		}
		if sv, err := anySubtreeIsVault(ctx, q, srcIDs); err == nil && sv {
			involvedVault = true
		}
	}
	if involvedVault {
		var dummy int
		hasVaultCfg := q.QueryRow(ctx, `SELECT auto_lock_minutes FROM vault_configs WHERE user_id = $1`, userID).Scan(&dummy) == nil
		_, _, vaultUnlocked := h.validateVaultRequest(ctx, r, userID)
		if vCode, vMsg := evaluateVaultGuard(true, hasVaultCfg, vaultUnlocked); vCode != "" {
			addBlocked(vCode, nil, "Caja Fuerte", vMsg)
		}
	}

	// 5. Quota calculation & validation.
	if targetSpaceID != uuid.Nil {
		var userQuota *int64
		var userUsed int64
		_ = q.QueryRow(ctx, `SELECT storage_quota_bytes, storage_used_bytes FROM users WHERE id = $1`, userID).Scan(&userQuota, &userUsed)

		var spaceQuota *int64
		var spaceUsed int64
		_ = q.QueryRow(ctx, `SELECT storage_quota_bytes, storage_used_bytes FROM spaces WHERE id = $1`, targetSpaceID).Scan(&spaceQuota, &spaceUsed)

		plan.Preflight.AvailableQuotaBytes = computeAvailableQuotaBytes(userQuota, userUsed, spaceQuota, spaceUsed)

		if len(plan.Sources) > 0 {
			switch operation {
			case "copy":
				srcIDs := make([]uuid.UUID, 0, len(plan.Sources))
				for _, s := range plan.Sources {
					srcIDs = append(srcIDs, s.ID)
				}
				totalBytes, err := computeSubtreeActiveBytes(ctx, q, srcIDs)
				if err != nil {
					return plan, err
				}
				plan.Preflight.TotalBytesRequired = totalBytes
				if (userQuota != nil && *userQuota > 0 && userUsed+totalBytes > *userQuota) ||
					(spaceQuota != nil && *spaceQuota > 0 && spaceUsed+totalBytes > *spaceQuota) {
					addBlocked("QUOTA_EXCEEDED", nil, "", "No hay espacio suficiente en la cuota de almacenamiento para completar esta copia.")
				}
			case "move":
				var crossIDs []uuid.UUID
				for _, s := range plan.Sources {
					if s.SpaceID != targetSpaceID {
						crossIDs = append(crossIDs, s.ID)
					}
				}
				if len(crossIDs) > 0 {
					totalBytes, err := computeSubtreeVersionBytes(ctx, q, crossIDs)
					if err != nil {
						return plan, err
					}
					plan.Preflight.TotalBytesRequired = totalBytes
					if spaceQuota != nil && *spaceQuota > 0 && spaceUsed+totalBytes > *spaceQuota {
						addBlocked("QUOTA_EXCEEDED", nil, "", "No hay espacio suficiente en la cuota del espacio destino para mover estos elementos.")
					}
				}
			}
		}
	}

	// 6. Same-folder classification & recursive collision detection.
	if targetSpaceID != uuid.Nil && (reqTargetParentID == nil || targetParentMeta != nil) {
		dstChildren, err := listActiveChildrenMeta(ctx, q, targetSpaceID, reqTargetParentID)
		if err != nil {
			return plan, err
		}
		dstByNorm := make(map[string]transferNodeMeta, len(dstChildren))
		dstUsedNames := make(map[string]struct{}, len(dstChildren))
		for _, ch := range dstChildren {
			norm := normalizeTransferName(ch.Name)
			dstByNorm[norm] = ch
			dstUsedNames[norm] = struct{}{}
		}

		for _, src := range plan.Sources {
			sameFolder := src.SpaceID == targetSpaceID && equalUUIDPtr(src.ParentID, reqTargetParentID)
			if sameFolder {
				if operation == "move" {
					plan.Preflight.SameFolderNoOps = append(plan.Preflight.SameFolderNoOps, models.TransferNoOpItem{
						NodeID:   src.ID,
						Name:     src.Name,
						IsFolder: src.IsFolder,
					})
					continue
				}
				// copy in same folder -> auto-duplicate with "(copia)" naming
				plannedName := generateUniqueTransferName(src.Name, src.IsFolder, dstUsedNames, true)
				plan.Preflight.SameFolderAutoDuplicates = append(plan.Preflight.SameFolderAutoDuplicates, models.TransferAutoDuplicateItem{
					NodeID:       src.ID,
					OriginalName: src.Name,
					PlannedName:  plannedName,
					IsFolder:     src.IsFolder,
				})
				continue
			}

			norm := normalizeTransferName(src.Name)
			dstMatch, exists := dstByNorm[norm]
			if !exists {
				continue
			}
			if err := collectTransferConflictsRecursive(ctx, q, src, dstMatch, nil, "", "", 0, &plan.Preflight.Conflicts); err != nil {
				return plan, err
			}
		}
	}

	plan.Preflight.CanProceed = len(plan.Preflight.BlockedErrors) == 0
	return plan, nil
}

func collectTransferConflictsRecursive(
	ctx context.Context,
	q storage.DBQuerier,
	src, dst transferNodeMeta,
	parentConflictID *string,
	relPrefix string,
	keyPrefix string,
	depth int,
	out *[]models.TransferConflict,
) error {
	if depth > maxTransferRecurseDepth {
		return nil
	}
	conflictID := src.ID.String() + "::" + dst.ID.String()
	relPath := joinTransferRelPath(relPrefix, src.Name)
	conflictKey := joinTransferConflictKey(keyPrefix, src.Name)
	conflictType, allowed := classifyTransferConflict(src.IsFolder, dst.IsFolder)

	*out = append(*out, models.TransferConflict{
		ConflictID:         conflictID,
		ConflictKey:        conflictKey,
		ParentConflictID:   parentConflictID,
		SourceNodeID:       src.ID,
		TargetNodeID:       dst.ID,
		ConflictType:       conflictType,
		RelativePath:       relPath,
		SourceMeta:         src.toConflictMeta(),
		TargetMeta:         dst.toConflictMeta(),
		IsIdenticalContent: isIdenticalTransferContent(src.IsFolder, dst.IsFolder, src.Sha256, dst.Sha256),
		AllowedActions:     allowed,
	})

	if conflictType != "folder_vs_folder" {
		return nil
	}

	srcChildren, err := listActiveChildrenMeta(ctx, q, src.SpaceID, &src.ID)
	if err != nil {
		return err
	}
	if len(srcChildren) == 0 {
		return nil
	}
	dstChildren, err := listActiveChildrenMeta(ctx, q, dst.SpaceID, &dst.ID)
	if err != nil {
		return err
	}
	if len(dstChildren) == 0 {
		return nil
	}

	dstByNorm := make(map[string]transferNodeMeta, len(dstChildren))
	for _, ch := range dstChildren {
		dstByNorm[normalizeTransferName(ch.Name)] = ch
	}

	pidCopy := conflictID
	for _, sCh := range srcChildren {
		dCh, ok := dstByNorm[normalizeTransferName(sCh.Name)]
		if !ok {
			continue
		}
		if err := collectTransferConflictsRecursive(ctx, q, sCh, dCh, &pidCopy, relPath, conflictKey, depth+1, out); err != nil {
			return err
		}
	}
	return nil
}

// checkReachableConflictResolutions validates resolutions top-down.
// Nested conflicts under a folder_vs_folder are only required if the parent folder resolved to "merge".
func checkReachableConflictResolutions(conflicts []models.TransferConflict, explicit map[string]string, defaultRes string) (hasInvalid bool, hasUnresolved bool) {
	if len(conflicts) == 0 {
		return false, false
	}
	childrenByParent := make(map[string][]models.TransferConflict)
	var roots []models.TransferConflict
	for _, c := range conflicts {
		if c.ParentConflictID == nil || *c.ParentConflictID == "" {
			roots = append(roots, c)
		} else {
			childrenByParent[*c.ParentConflictID] = append(childrenByParent[*c.ParentConflictID], c)
		}
	}

	var walk func(list []models.TransferConflict)
	walk = func(list []models.TransferConflict) {
		for _, c := range list {
			act, invalid := resolveTransferConflictAction(c, explicit, defaultRes)
			if invalid {
				hasInvalid = true
				return
			}
			if act == "" {
				hasUnresolved = true
				continue
			}
			if c.ConflictType == "folder_vs_folder" && act == "merge" {
				if kids := childrenByParent[c.ConflictID]; len(kids) > 0 {
					walk(kids)
					if hasInvalid {
						return
					}
				}
			}
		}
	}
	walk(roots)
	return hasInvalid, hasUnresolved
}

// ---------------------------------------------------------------------------
// Recursive execution engine
// ---------------------------------------------------------------------------

func (h *Handler) executeTransferNode(
	ctx context.Context,
	tx pgx.Tx,
	state *transferExecState,
	src transferNodeMeta,
	dstParentID *uuid.UUID,
	dstByNorm map[string]transferNodeMeta,
	dstUsedNames map[string]struct{},
	relPrefix string,
	keyPrefix string,
	depth int,
) error {
	if depth > maxTransferRecurseDepth {
		return errors.New("profundidad máxima de carpetas excedida")
	}

	// Same-folder check (top-level or direct)
	if src.SpaceID == state.dstSpaceID && equalUUIDPtr(src.ParentID, dstParentID) {
		if state.operation == "move" {
			rid := src.ID
			state.addItem(src.ID, &rid, src.Name, "no_op", "")
			return nil
		}
		plannedName := generateUniqueTransferName(src.Name, src.IsFolder, dstUsedNames, true)
		newID, err := h.executeCopySubtreeTx(ctx, tx, state, src, dstParentID, plannedName)
		if err != nil {
			return err
		}
		state.addItem(src.ID, &newID, plannedName, "auto_duplicated", "")
		return nil
	}

	norm := normalizeTransferName(src.Name)
	dstMatch, hasConflict := dstByNorm[norm]

	if !hasConflict {
		// Inside recursive folder merges, skip quarantined infected files cleanly on copy
		// instead of aborting the entire transfer inside executeCopySubtreeTx.
		if state.operation == "copy" && !src.IsFolder && src.ScanStatus == "infected" {
			state.addItem(src.ID, nil, src.Name, "skipped", "Archivo en cuarentena por malware")
			return nil
		}

		// Check intra-batch collision (another source item in the same batch already claimed this normalized name).
		_, taken := dstUsedNames[norm]
		targetName := src.Name
		action := "moved"
		if state.operation == "copy" {
			action = "copied"
		}
		if taken {
			targetName = generateUniqueTransferName(src.Name, src.IsFolder, dstUsedNames, false)
			action = "renamed"
		} else {
			dstUsedNames[norm] = struct{}{}
		}

		if state.operation == "copy" {
			newID, err := h.executeCopySubtreeTx(ctx, tx, state, src, dstParentID, targetName)
			if err != nil {
				return err
			}
			state.addItem(src.ID, &newID, targetName, action, "")
			return nil
		}

		if err := h.executeMoveSubtreeTx(ctx, tx, state, src, dstParentID, targetName); err != nil {
			return err
		}
		rid := src.ID
		state.addItem(src.ID, &rid, targetName, action, "")
		return nil
	}

	// Conflict exists with dstMatch.
	conflictType, allowed := classifyTransferConflict(src.IsFolder, dstMatch.IsFolder)
	conflict := models.TransferConflict{
		ConflictID:     src.ID.String() + "::" + dstMatch.ID.String(),
		ConflictKey:    joinTransferConflictKey(keyPrefix, src.Name),
		ConflictType:   conflictType,
		AllowedActions: allowed,
	}
	resAction, invalid := resolveTransferConflictAction(conflict, state.resolutions, state.defaultRes)
	if invalid || resAction == "" {
		return fmt.Errorf("conflicto sin resolución válida para %q", src.Name)
	}

	switch resAction {
	case "skip":
		state.addItem(src.ID, nil, src.Name, "skipped", "")
		return nil

	case "keep_both":
		newName := generateUniqueTransferName(src.Name, src.IsFolder, dstUsedNames, false)
		if state.operation == "copy" {
			newID, err := h.executeCopySubtreeTx(ctx, tx, state, src, dstParentID, newName)
			if err != nil {
				return err
			}
			state.addItem(src.ID, &newID, newName, "renamed", "")
			return nil
		}
		if err := h.executeMoveSubtreeTx(ctx, tx, state, src, dstParentID, newName); err != nil {
			return err
		}
		rid := src.ID
		state.addItem(src.ID, &rid, newName, "renamed", "")
		return nil

	case "replace_version":
		if src.IsFolder || dstMatch.IsFolder {
			return fmt.Errorf("replace_version no es compatible con carpetas (%q)", src.Name)
		}
		if state.operation == "copy" && src.ScanStatus == "infected" {
			state.addItem(src.ID, nil, src.Name, "skipped", "Archivo en cuarentena por malware")
			return nil
		}
		if err := h.executeReplaceVersionTx(ctx, tx, state, src, dstMatch); err != nil {
			return err
		}
		rid := dstMatch.ID
		state.addItem(src.ID, &rid, dstMatch.Name, "replaced_version", "")
		return nil

	case "merge":
		if !src.IsFolder || !dstMatch.IsFolder {
			return fmt.Errorf("merge solo es compatible entre carpetas (%q)", src.Name)
		}
		if err := h.executeMergeFoldersTx(ctx, tx, state, src, dstMatch, joinTransferRelPath(relPrefix, src.Name), conflict.ConflictKey, depth+1); err != nil {
			return err
		}
		rid := dstMatch.ID
		state.addItem(src.ID, &rid, dstMatch.Name, "merged", "")
		return nil

	default:
		return fmt.Errorf("acción de resolución desconocida: %q", resAction)
	}
}

func (h *Handler) executeReplaceVersionTx(
	ctx context.Context,
	tx pgx.Tx,
	state *transferExecState,
	src transferNodeMeta,
	dst transferNodeMeta,
) error {
	if src.ID == dst.ID {
		return errors.New("no se puede reemplazar un archivo consigo mismo")
	}

	// 1. Load source active version + all versions (for exact move accounting & cleanup).
	type verRow struct {
		id         uuid.UUID
		verNum     int
		sizeBytes  int64
		sha256     string
		storageKey string
		createdBy  *uuid.UUID
	}
	sRows, err := tx.Query(ctx, `
		SELECT id, version_number, size_bytes, sha256, storage_key, created_by
		FROM node_versions
		WHERE node_id = $1
		ORDER BY version_number ASC
	`, src.ID)
	if err != nil {
		return err
	}
	var srcVersions []verRow
	var srcActive *verRow
	for sRows.Next() {
		var vr verRow
		if err := sRows.Scan(&vr.id, &vr.verNum, &vr.sizeBytes, &vr.sha256, &vr.storageKey, &vr.createdBy); err != nil {
			sRows.Close()
			return err
		}
		srcVersions = append(srcVersions, vr)
		if src.CurrentVersionID != nil && vr.id == *src.CurrentVersionID {
			cp := vr
			srcActive = &cp
		}
	}
	sRows.Close()
	if err := sRows.Err(); err != nil {
		return err
	}
	if srcActive == nil || srcActive.storageKey == "" {
		return fmt.Errorf("no se encontró el archivo activo de origen %q", src.Name)
	}

	// 2. Load destination current version info (preserving target ID, name, shares, public links, tags, comments, stars).
	var dstActualName string
	var dstCurVerID *uuid.UUID
	var dstCurVerNum int
	var dstCurKey string
	err = tx.QueryRow(ctx, `
		SELECT n.name, n.current_version_id, COALESCE(nv.version_number, 0), COALESCE(nv.storage_key, '')
		FROM nodes n
		LEFT JOIN node_versions nv ON nv.id = n.current_version_id
		WHERE n.id = $1
	`, dst.ID).Scan(&dstActualName, &dstCurVerID, &dstCurVerNum, &dstCurKey)
	if err != nil {
		return err
	}

	// Archive destination's current version blob to .versions/{dst_space_id}/{dst_id}/v{prevNum}_{prevVerID}_{dstActualName}.
	if dstCurVerID != nil && dstCurKey != "" && h.Storage != nil {
		archKey := storage.ArchivedVersionStorageKey(dst.SpaceID, dst.ID, *dstCurVerID, dstCurVerNum, dstActualName)
		if mvErr := h.Storage.MoveBlob(dstCurKey, archKey); mvErr != nil {
			if !errors.Is(mvErr, os.ErrNotExist) {
				return fmt.Errorf("no se pudo archivar la versión anterior de %q: %w", dstActualName, mvErr)
			}
		} else {
			state.tracker.moved = append(state.tracker.moved, transferBlobMove{from: dstCurKey, to: archKey})
			if _, err := tx.Exec(ctx, `UPDATE node_versions SET storage_key = $2 WHERE id = $1`, *dstCurVerID, archKey); err != nil {
				return err
			}
		}
	}

	// 3. Compute destination active storage key and next version number.
	dstActiveKey, err := storage.ResolveNodeActiveKey(ctx, tx, dst.SpaceID, dst.ParentID, dstActualName)
	if err != nil {
		return err
	}
	var maxVer int
	if err := tx.QueryRow(ctx, `SELECT COALESCE(MAX(version_number), 0) FROM node_versions WHERE node_id = $1`, dst.ID).Scan(&maxVer); err != nil {
		return err
	}
	nextVer := maxVer + 1
	newVerID := uuid.New()

	// 4. Copy (independent physical blob) or Move source active blob to dstActiveKey.
	if h.Storage != nil {
		if state.operation == "copy" {
			if err := h.Storage.CopyBlobToKey(srcActive.storageKey, dstActiveKey); err != nil {
				return err
			}
			state.tracker.createdFiles = append(state.tracker.createdFiles, dstActiveKey)
		} else {
			if err := h.Storage.MoveBlob(srcActive.storageKey, dstActiveKey); err != nil {
				return err
			}
			state.tracker.moved = append(state.tracker.moved, transferBlobMove{from: srcActive.storageKey, to: dstActiveKey})
		}
	}

	// 5. Insert new version row on destination node.
	if _, err := tx.Exec(ctx, `
		INSERT INTO node_versions (id, node_id, version_number, size_bytes, sha256, storage_key, created_by)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
	`, newVerID, dst.ID, nextVer, srcActive.sizeBytes, srcActive.sha256, dstActiveKey, state.actorID); err != nil {
		return err
	}

	thumbStatus := "none"
	if jobs.IsPreviewableMime(src.MimeType) {
		thumbStatus = "pending"
	}

	// 6. Update destination metadata while keeping id, space_id, parent_id, name, shares, links, tags, comments, stars intact.
	var shaPtr *string
	if srcActive.sha256 != "" {
		s := srcActive.sha256
		shaPtr = &s
	}
	if _, err := tx.Exec(ctx, `
		UPDATE nodes
		SET mime_type = $2,
		    size_bytes = $3,
		    sha256 = $4,
		    current_version_id = $5,
		    thumbnail_status = $6,
		    updated_at = NOW()
		WHERE id = $1
	`, dst.ID, src.MimeType, srcActive.sizeBytes, shaPtr, newVerID, thumbStatus); err != nil {
		return err
	}

	// 7. Track exact storage deltas:
	//    - Destination space & actor user gain +newSize (old target version stays archived).
	//    - On move: source space & each source version's payer lose that version's size.
	state.tracker.addSpaceDelta(dst.SpaceID, srcActive.sizeBytes)
	state.tracker.addUserDelta(state.actorID, srcActive.sizeBytes)

	if state.operation == "move" {
		srcOwnerID := state.srcSpaceOwners[src.SpaceID]
		for _, vr := range srcVersions {
			state.tracker.addSpaceDelta(src.SpaceID, -vr.sizeBytes)
			payer := srcOwnerID
			if vr.createdBy != nil {
				payer = *vr.createdBy
			}
			if payer != uuid.Nil {
				state.tracker.addUserDelta(payer, -vr.sizeBytes)
			}
			state.tracker.thumbsDelete = append(state.tracker.thumbsDelete, transferThumbRef{nodeID: src.ID, versionID: vr.id})
			if vr.id != srcActive.id && vr.storageKey != "" && vr.storageKey != dstActiveKey {
				state.tracker.deleteAfter = append(state.tracker.deleteAfter, vr.storageKey)
			}
		}

		if _, err := tx.Exec(ctx, `UPDATE nodes SET current_version_id = NULL WHERE id = $1`, src.ID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM nodes WHERE id = $1`, src.ID); err != nil {
			return err
		}
		state.tracker.queueEvent("node.deleted", src.SpaceID, src.ID, src.ParentID, &src.IsFolder, src.Name)
	}

	// 8. Activity log + post-commit thumbnail & SSE event.
	h.logActivity(ctx, tx, &dst.SpaceID, &dst.ID, &state.actorID, "file.version_replaced", map[string]any{
		"name":           dstActualName,
		"version_number": nextVer,
		"operation":      state.operation,
		"size_bytes":     srcActive.sizeBytes,
	})

	if thumbStatus == "pending" {
		if strings.HasPrefix(strings.ToLower(src.MimeType), "image/") && srcActive.sizeBytes <= maxSyncThumbnailBytes {
			state.tracker.syncThumbs = append(state.tracker.syncThumbs, transferSyncThumb{
				nodeID:    dst.ID,
				versionID: newVerID,
				mimeType:  src.MimeType,
				sizeBytes: srcActive.sizeBytes,
				spaceID:   dst.SpaceID,
				parentID:  dst.ParentID,
				name:      dstActualName,
			})
		} else {
			state.tracker.thumbJobs = append(state.tracker.thumbJobs, transferThumbRef{nodeID: dst.ID, versionID: newVerID})
		}
	}
	isFolder := false
	state.tracker.queueEvent("node.updated", dst.SpaceID, dst.ID, dst.ParentID, &isFolder, dstActualName)
	return nil
}

func (h *Handler) executeMergeFoldersTx(
	ctx context.Context,
	tx pgx.Tx,
	state *transferExecState,
	srcFolder transferNodeMeta,
	dstFolder transferNodeMeta,
	relPath string,
	conflictKey string,
	depth int,
) error {
	srcChildren, err := listActiveChildrenMeta(ctx, tx, srcFolder.SpaceID, &srcFolder.ID)
	if err != nil {
		return err
	}
	dstChildren, err := listActiveChildrenMeta(ctx, tx, dstFolder.SpaceID, &dstFolder.ID)
	if err != nil {
		return err
	}

	dstByNorm := make(map[string]transferNodeMeta, len(dstChildren))
	dstUsedNames := make(map[string]struct{}, len(dstChildren))
	for _, ch := range dstChildren {
		norm := normalizeTransferName(ch.Name)
		dstByNorm[norm] = ch
		dstUsedNames[norm] = struct{}{}
	}

	var srcFolderKey string
	if state.operation == "move" && h.Storage != nil {
		srcFolderKey, _ = storage.ResolveNodeActiveKey(ctx, tx, srcFolder.SpaceID, srcFolder.ParentID, srcFolder.Name)
	}

	for _, child := range srcChildren {
		if err := h.executeTransferNode(ctx, tx, state, child, &dstFolder.ID, dstByNorm, dstUsedNames, relPath, conflictKey, depth); err != nil {
			return err
		}
	}

	// On move, only remove the source folder if it is completely empty (no remaining active or trashed children).
	if state.operation == "move" {
		var remaining int
		if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM nodes WHERE parent_id = $1`, srcFolder.ID).Scan(&remaining); err != nil {
			return err
		}
		if remaining == 0 {
			if _, err := tx.Exec(ctx, `DELETE FROM nodes WHERE id = $1`, srcFolder.ID); err != nil {
				return err
			}
			if srcFolderKey != "" {
				state.tracker.emptyDirsPost = append(state.tracker.emptyDirsPost, srcFolderKey)
			}
			isFolder := true
			state.tracker.queueEvent("node.deleted", srcFolder.SpaceID, srcFolder.ID, srcFolder.ParentID, &isFolder, srcFolder.Name)
		}
	}

	h.logActivity(ctx, tx, &dstFolder.SpaceID, &dstFolder.ID, &state.actorID, "folder.merged", map[string]any{
		"name":      dstFolder.Name,
		"operation": state.operation,
	})
	return nil
}

func (h *Handler) executeMoveSubtreeTx(
	ctx context.Context,
	tx pgx.Tx,
	state *transferExecState,
	src transferNodeMeta,
	dstParentID *uuid.UUID,
	newName string,
) error {
	var oldFolderKeys []string
	if src.IsFolder && h.Storage != nil {
		oldFolderKeys, _ = storage.CollectActiveFolderKeys(ctx, tx, src.ID)
	}

	// Handle cross-space move storage accounting & recursive space_id update.
	if src.SpaceID != state.dstSpaceID {
		subtreeBytes, err := computeSubtreeVersionBytes(ctx, tx, []uuid.UUID{src.ID})
		if err != nil {
			return err
		}
		nullOwnerBytes, err := computeSubtreeNullCreatorVersionBytes(ctx, tx, src.ID)
		if err != nil {
			return err
		}

		if _, err := tx.Exec(ctx, `
			WITH RECURSIVE sub AS (
				SELECT id FROM nodes WHERE id = $1
				UNION ALL
				SELECT c.id FROM nodes c JOIN sub s ON c.parent_id = s.id
			)
			UPDATE nodes SET space_id = $2, updated_at = NOW()
			WHERE id IN (SELECT id FROM sub)
		`, src.ID, state.dstSpaceID); err != nil {
			return err
		}

		if subtreeBytes > 0 {
			state.tracker.addSpaceDelta(src.SpaceID, -subtreeBytes)
			state.tracker.addSpaceDelta(state.dstSpaceID, subtreeBytes)
		}
		if nullOwnerBytes > 0 {
			srcOwner := state.srcSpaceOwners[src.SpaceID]
			if srcOwner != uuid.Nil && state.dstSpaceOwner != uuid.Nil && srcOwner != state.dstSpaceOwner {
				state.tracker.addUserDelta(srcOwner, -nullOwnerBytes)
				state.tracker.addUserDelta(state.dstSpaceOwner, nullOwnerBytes)
			}
		}
	}

	if _, err := tx.Exec(ctx, `
		UPDATE nodes
		SET parent_id = $2, name = $3, updated_at = NOW()
		WHERE id = $1
	`, src.ID, dstParentID, newName); err != nil {
		return err
	}

	if state.dstRootIsVault {
		if _, err := tx.Exec(ctx, `
			WITH RECURSIVE sub AS (
				SELECT id FROM nodes WHERE id = $1
				UNION ALL
				SELECT c.id FROM nodes c JOIN sub s ON c.parent_id = s.id
			)
			UPDATE nodes SET is_vault = TRUE, updated_at = NOW()
			WHERE id IN (SELECT id FROM sub) AND is_vault = FALSE
		`, src.ID); err != nil {
			return err
		}
	}

	if h.Storage != nil {
		if err := h.syncActiveSubtreeTracked(ctx, tx, state.tracker, src.ID); err != nil {
			return err
		}
		state.tracker.emptyDirsPost = append(state.tracker.emptyDirsPost, oldFolderKeys...)
	}

	h.logActivity(ctx, tx, &state.dstSpaceID, &src.ID, &state.actorID, "node.moved", map[string]any{
		"name": newName,
	})
	if src.SpaceID != state.dstSpaceID {
		state.tracker.queueEvent("node.deleted", src.SpaceID, src.ID, src.ParentID, &src.IsFolder, src.Name)
	}
	state.tracker.queueEvent("node.updated", state.dstSpaceID, src.ID, dstParentID, &src.IsFolder, newName)
	return nil
}

func (h *Handler) executeCopySubtreeTx(
	ctx context.Context,
	tx pgx.Tx,
	state *transferExecState,
	src transferNodeMeta,
	dstParentID *uuid.UUID,
	rootName string,
) (uuid.UUID, error) {
	type srcItem struct {
		ID         uuid.UUID
		ParentID   *uuid.UUID
		Name       string
		IsFolder   bool
		MimeType   string
		SizeBytes  int64
		Sha256     *string
		IsVault    bool
		StorageKey *string
	}
	rows, err := tx.Query(ctx, `
		WITH RECURSIVE sub AS (
			SELECT id, parent_id, name, is_folder, mime_type, size_bytes, sha256, is_vault, current_version_id, 0 AS depth
			FROM nodes WHERE id = $1 AND trashed_at IS NULL AND scan_status != 'infected'
			UNION ALL
			SELECT c.id, c.parent_id, c.name, c.is_folder, c.mime_type, c.size_bytes, c.sha256, c.is_vault, c.current_version_id, s.depth + 1
			FROM nodes c JOIN sub s ON c.parent_id = s.id
			WHERE c.trashed_at IS NULL AND c.scan_status != 'infected'
		)
		SELECT sub.id, sub.parent_id, sub.name, sub.is_folder, sub.mime_type, sub.size_bytes, sub.sha256, sub.is_vault, nv.storage_key
		FROM sub
		LEFT JOIN node_versions nv ON nv.id = sub.current_version_id
		ORDER BY sub.depth ASC
	`, src.ID)
	if err != nil {
		return uuid.Nil, err
	}
	var items []srcItem
	for rows.Next() {
		var it srcItem
		if err := rows.Scan(&it.ID, &it.ParentID, &it.Name, &it.IsFolder, &it.MimeType, &it.SizeBytes, &it.Sha256, &it.IsVault, &it.StorageKey); err != nil {
			rows.Close()
			return uuid.Nil, err
		}
		items = append(items, it)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return uuid.Nil, err
	}
	if len(items) == 0 {
		return uuid.Nil, fmt.Errorf("elemento de origen no disponible: %q", src.Name)
	}

	dstSpaceRoot, err := storage.ResolveSpaceRoot(ctx, tx, state.dstSpaceID)
	if err != nil {
		return uuid.Nil, err
	}
	dstParentSegs, err := storage.ResolveParentSegments(ctx, tx, dstParentID)
	if err != nil {
		return uuid.Nil, err
	}

	idMap := make(map[uuid.UUID]uuid.UUID, len(items))
	segMap := make(map[uuid.UUID][]string, len(items))
	var rootNewID uuid.UUID
	var totalBytes int64

	for idx, it := range items {
		newID := uuid.New()
		idMap[it.ID] = newID

		var newParent *uuid.UUID
		var segs []string
		nodeName := it.Name
		if idx == 0 {
			newParent = dstParentID
			nodeName = rootName
			rootNewID = newID
			segs = append(append([]string(nil), dstParentSegs...), nodeName)
		} else if it.ParentID != nil {
			if mapped, ok := idMap[*it.ParentID]; ok {
				newParent = &mapped
			}
			segs = append(append([]string(nil), segMap[*it.ParentID]...), nodeName)
		} else {
			segs = []string{nodeName}
		}
		segMap[it.ID] = segs

		itemKey, err := storage.ActiveNodeStorageKey(dstSpaceRoot, segs)
		if err != nil {
			return uuid.Nil, err
		}

		if it.IsFolder && h.Storage != nil {
			if err := h.Storage.EnsureDir(itemKey); err != nil {
				return uuid.Nil, err
			}
			state.tracker.createdDirs = append(state.tracker.createdDirs, itemKey)
		}

		thumbStatus := "none"
		var newVerID *uuid.UUID
		if !it.IsFolder && it.StorageKey != nil {
			vid := uuid.New()
			newVerID = &vid
			if h.Storage != nil {
				if err := h.Storage.CopyBlobToKey(*it.StorageKey, itemKey); err != nil {
					return uuid.Nil, err
				}
				state.tracker.createdFiles = append(state.tracker.createdFiles, itemKey)
			}
			totalBytes += it.SizeBytes
			if jobs.IsPreviewableMime(it.MimeType) {
				thumbStatus = "pending"
				state.tracker.thumbJobs = append(state.tracker.thumbJobs, transferThumbRef{nodeID: newID, versionID: vid})
			}
		}

		itemIsVault := it.IsVault || state.dstRootIsVault
		if _, err := tx.Exec(ctx, `
			INSERT INTO nodes (id, space_id, parent_id, name, is_folder, mime_type, size_bytes, sha256, thumbnail_status, is_vault, created_by)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
		`, newID, state.dstSpaceID, newParent, nodeName, it.IsFolder, it.MimeType, it.SizeBytes, it.Sha256, thumbStatus, itemIsVault, state.actorID); err != nil {
			return uuid.Nil, err
		}

		if newVerID != nil {
			shaVal := ""
			if it.Sha256 != nil {
				shaVal = *it.Sha256
			}
			if _, err := tx.Exec(ctx, `
				INSERT INTO node_versions (id, node_id, version_number, size_bytes, sha256, storage_key, created_by)
				VALUES ($1, $2, 1, $3, $4, $5, $6)
			`, *newVerID, newID, it.SizeBytes, shaVal, itemKey, state.actorID); err != nil {
				return uuid.Nil, err
			}
			if _, err := tx.Exec(ctx, `UPDATE nodes SET current_version_id = $2 WHERE id = $1`, newID, *newVerID); err != nil {
				return uuid.Nil, err
			}
		}
	}

	if totalBytes > 0 {
		state.tracker.addSpaceDelta(state.dstSpaceID, totalBytes)
		state.tracker.addUserDelta(state.actorID, totalBytes)
	}

	h.logActivity(ctx, tx, &state.dstSpaceID, &rootNewID, &state.actorID, "node.copied", map[string]any{
		"name": rootName,
	})
	state.tracker.queueEvent("node.created", state.dstSpaceID, rootNewID, dstParentID, &src.IsFolder, rootName)
	return rootNewID, nil
}

// syncActiveSubtreeTracked synchronizes disk folders and active file blob paths into tracker
// so any failure in a multi-item transaction rolls back cleanly.
func (h *Handler) syncActiveSubtreeTracked(ctx context.Context, tx pgx.Tx, tracker *transferDiskTracker, rootNodeID uuid.UUID) error {
	var spaceID uuid.UUID
	var parentID *uuid.UUID
	var trashedAt *string
	if err := tx.QueryRow(ctx, `
		SELECT space_id, parent_id, trashed_at::text
		FROM nodes WHERE id = $1
	`, rootNodeID).Scan(&spaceID, &parentID, &trashedAt); err != nil {
		return err
	}
	if trashedAt != nil {
		return nil
	}

	spaceRoot, err := storage.ResolveSpaceRoot(ctx, tx, spaceID)
	if err != nil {
		return err
	}
	parentSegs, err := storage.ResolveParentSegments(ctx, tx, parentID)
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
	rows, err := tx.Query(ctx, `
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

		desiredKey, err := storage.ActiveNodeStorageKey(spaceRoot, segs)
		if err != nil {
			return err
		}
		if it.isFolder {
			if err := h.Storage.EnsureDir(desiredKey); err != nil {
				return err
			}
			tracker.createdDirs = append(tracker.createdDirs, desiredKey)
			continue
		}
		if it.versionID != nil && it.storageKey != nil && *it.storageKey != desiredKey {
			if err := h.Storage.MoveBlob(*it.storageKey, desiredKey); err != nil {
				return err
			}
			tracker.moved = append(tracker.moved, transferBlobMove{from: *it.storageKey, to: desiredKey})
			if _, err := tx.Exec(ctx, `UPDATE node_versions SET storage_key = $2 WHERE id = $1`, *it.versionID, desiredKey); err != nil {
				return err
			}
		}
	}
	return nil
}

func (h *Handler) finalizeTransferPostCommit(ctx context.Context, tracker *transferDiskTracker) {
	if h.Storage != nil {
		for _, k := range tracker.deleteAfter {
			_ = h.Storage.DeleteBlob(k)
		}
		for _, tr := range tracker.thumbsDelete {
			_ = h.Storage.DeleteThumbnail(tr.nodeID, tr.versionID)
		}
		for _, dir := range tracker.emptyDirsPost {
			_ = h.Storage.RemoveEmptyDir(dir)
		}
	}

	// Process sync thumbnails for replaced images <= 15 MiB.
	// Track nodes that already emitted a richer node.updated event (with version_id and thumbnail_status=ready)
	// so we don't emit a duplicate plain node.updated event for the same node right after.
	thumbUpdatedNodes := make(map[uuid.UUID]struct{}, len(tracker.syncThumbs))
	for _, st := range tracker.syncThumbs {
		thumbReady := false
		if h.Thumbs != nil {
			tCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
			tErr := h.Thumbs.ProcessNode(tCtx, st.nodeID, st.versionID)
			cancel()
			if tErr == nil {
				var curStatus string
				if qErr := h.Pool.QueryRow(ctx, `SELECT thumbnail_status FROM nodes WHERE id = $1 AND current_version_id = $2`, st.nodeID, st.versionID).Scan(&curStatus); qErr == nil && curStatus == "ready" {
					thumbReady = true
				}
			}
		}
		if !thumbReady && h.Jobs != nil {
			_ = h.Jobs.EnqueueThumbnail(ctx, st.nodeID, st.versionID)
		}
		if thumbReady && h.Events != nil {
			thumbUpdatedNodes[st.nodeID] = struct{}{}
			isFolder := false
			var pStr *string
			if st.parentID != nil {
				s := st.parentID.String()
				pStr = &s
			}
			h.Events.PublishToSpace(ctx, st.spaceID, events.Envelope{
				Event:     "node.updated",
				SpaceID:   st.spaceID.String(),
				NodeID:    st.nodeID.String(),
				ParentID:  pStr,
				VersionID: st.versionID.String(),
				IsFolder:  &isFolder,
				Name:      st.name,
				ThumbStat: "ready",
			})
		}
	}

	if h.Jobs != nil {
		for _, tj := range tracker.thumbJobs {
			_ = h.Jobs.EnqueueThumbnail(ctx, tj.nodeID, tj.versionID)
		}
	}

	for _, ev := range tracker.events {
		if ev.eventName == "node.updated" {
			if _, already := thumbUpdatedNodes[ev.nodeID]; already {
				continue
			}
		}
		h.publishNodeEvent(ctx, ev.eventName, ev.spaceID, ev.nodeID, ev.parentID, ev.isFolder, ev.name, nil)
	}
}

// ---------------------------------------------------------------------------
// DB query helpers
// ---------------------------------------------------------------------------

func loadTransferNodeMeta(ctx context.Context, q storage.DBQuerier, nodeID uuid.UUID) (transferNodeMeta, bool, error) {
	var m transferNodeMeta
	err := q.QueryRow(ctx, `
		SELECT id, space_id, parent_id, name, is_folder, mime_type, size_bytes,
		       sha256, current_version_id, thumbnail_status, scan_status, is_vault, trashed_at, updated_at
		FROM nodes
		WHERE id = $1
	`, nodeID).Scan(
		&m.ID, &m.SpaceID, &m.ParentID, &m.Name, &m.IsFolder, &m.MimeType, &m.SizeBytes,
		&m.Sha256, &m.CurrentVersionID, &m.ThumbnailStatus, &m.ScanStatus, &m.IsVault, &m.TrashedAt, &m.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return transferNodeMeta{}, false, nil
		}
		return transferNodeMeta{}, false, err
	}
	return m, true, nil
}

func listActiveChildrenMeta(ctx context.Context, q storage.DBQuerier, spaceID uuid.UUID, parentID *uuid.UUID) ([]transferNodeMeta, error) {
	rows, err := q.Query(ctx, `
		SELECT id, space_id, parent_id, name, is_folder, mime_type, size_bytes,
		       sha256, current_version_id, thumbnail_status, scan_status, is_vault, trashed_at, updated_at
		FROM nodes
		WHERE space_id = $1
		  AND COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid) = COALESCE($2::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
		  AND trashed_at IS NULL
		ORDER BY is_folder DESC, LOWER(name) ASC
	`, spaceID, parentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []transferNodeMeta
	for rows.Next() {
		var m transferNodeMeta
		if err := rows.Scan(
			&m.ID, &m.SpaceID, &m.ParentID, &m.Name, &m.IsFolder, &m.MimeType, &m.SizeBytes,
			&m.Sha256, &m.CurrentVersionID, &m.ThumbnailStatus, &m.ScanStatus, &m.IsVault, &m.TrashedAt, &m.UpdatedAt,
		); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func isDescendantOrSelfQ(ctx context.Context, q storage.DBQuerier, ancestorID, targetID uuid.UUID) (bool, error) {
	if ancestorID == targetID {
		return true, nil
	}
	var found bool
	err := q.QueryRow(ctx, `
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

func hasAncestorInSet(ctx context.Context, q storage.DBQuerier, nodeID uuid.UUID, selected map[uuid.UUID]struct{}) (bool, error) {
	if len(selected) <= 1 {
		return false, nil
	}
	rows, err := q.Query(ctx, `
		WITH RECURSIVE anc AS (
			SELECT parent_id
			FROM nodes
			WHERE id = $1
			UNION ALL
			SELECT p.parent_id
			FROM nodes p
			JOIN anc a ON p.id = a.parent_id
			WHERE a.parent_id IS NOT NULL
		)
		SELECT DISTINCT parent_id FROM anc WHERE parent_id IS NOT NULL
	`, nodeID)
	if err != nil {
		return false, err
	}
	defer rows.Close()

	for rows.Next() {
		var pid uuid.UUID
		if err := rows.Scan(&pid); err != nil {
			return false, err
		}
		if _, ok := selected[pid]; ok {
			return true, nil
		}
	}
	return false, rows.Err()
}

func nodeOrAncestorIsVault(ctx context.Context, q storage.DBQuerier, nodeID uuid.UUID) (bool, error) {
	var found bool
	err := q.QueryRow(ctx, `
		WITH RECURSIVE anc AS (
			SELECT id, parent_id, is_vault
			FROM nodes
			WHERE id = $1
			UNION ALL
			SELECT p.id, p.parent_id, p.is_vault
			FROM nodes p
			JOIN anc a ON p.id = a.parent_id
		)
		SELECT EXISTS(SELECT 1 FROM anc WHERE is_vault = TRUE)
	`, nodeID).Scan(&found)
	return found, err
}

func anySubtreeIsVault(ctx context.Context, q storage.DBQuerier, rootIDs []uuid.UUID) (bool, error) {
	if len(rootIDs) == 0 {
		return false, nil
	}
	var found bool
	err := q.QueryRow(ctx, `
		WITH RECURSIVE sub AS (
			SELECT id, is_vault
			FROM nodes
			WHERE id = ANY($1)
			UNION ALL
			SELECT c.id, c.is_vault
			FROM nodes c
			JOIN sub s ON c.parent_id = s.id
		)
		SELECT EXISTS(SELECT 1 FROM sub WHERE is_vault = TRUE)
	`, rootIDs).Scan(&found)
	return found, err
}

func computeSubtreeActiveBytes(ctx context.Context, q storage.DBQuerier, rootIDs []uuid.UUID) (int64, error) {
	if len(rootIDs) == 0 {
		return 0, nil
	}
	var total int64
	err := q.QueryRow(ctx, `
		WITH RECURSIVE sub AS (
			SELECT id, is_folder, size_bytes
			FROM nodes
			WHERE id = ANY($1) AND trashed_at IS NULL AND scan_status != 'infected'
			UNION ALL
			SELECT c.id, c.is_folder, c.size_bytes
			FROM nodes c
			JOIN sub s ON c.parent_id = s.id
			WHERE c.trashed_at IS NULL AND c.scan_status != 'infected'
		),
		dedup AS (
			SELECT DISTINCT id, is_folder, size_bytes FROM sub
		)
		SELECT COALESCE(SUM(size_bytes), 0)
		FROM dedup
		WHERE is_folder = FALSE
	`, rootIDs).Scan(&total)
	return total, err
}

func computeSubtreeVersionBytes(ctx context.Context, q storage.DBQuerier, rootIDs []uuid.UUID) (int64, error) {
	if len(rootIDs) == 0 {
		return 0, nil
	}
	var total int64
	err := q.QueryRow(ctx, `
		WITH RECURSIVE sub AS (
			SELECT id FROM nodes WHERE id = ANY($1)
			UNION ALL
			SELECT c.id FROM nodes c JOIN sub s ON c.parent_id = s.id
		),
		dedup AS (
			SELECT DISTINCT id FROM sub
		)
		SELECT COALESCE(SUM(nv.size_bytes), 0)
		FROM node_versions nv
		JOIN dedup ON dedup.id = nv.node_id
	`, rootIDs).Scan(&total)
	return total, err
}

func computeSubtreeNullCreatorVersionBytes(ctx context.Context, q storage.DBQuerier, rootID uuid.UUID) (int64, error) {
	var total int64
	err := q.QueryRow(ctx, `
		WITH RECURSIVE sub AS (
			SELECT id FROM nodes WHERE id = $1
			UNION ALL
			SELECT c.id FROM nodes c JOIN sub s ON c.parent_id = s.id
		)
		SELECT COALESCE(SUM(nv.size_bytes), 0)
		FROM node_versions nv
		JOIN sub ON sub.id = nv.node_id
		WHERE nv.created_by IS NULL
	`, rootID).Scan(&total)
	return total, err
}

func applyStorageDeltasTx(ctx context.Context, tx pgx.Tx, spaceDeltas, userDeltas map[uuid.UUID]int64) error {
	// Update users first, then spaces, each in sorted UUID order.
	userIDs := make([]uuid.UUID, 0, len(userDeltas))
	for uid, d := range userDeltas {
		if d != 0 {
			userIDs = append(userIDs, uid)
		}
	}
	sort.Slice(userIDs, func(i, j int) bool { return userIDs[i].String() < userIDs[j].String() })
	for _, uid := range userIDs {
		delta := userDeltas[uid]
		if delta > 0 {
			if _, err := tx.Exec(ctx, `UPDATE users SET storage_used_bytes = storage_used_bytes + $2, updated_at = NOW() WHERE id = $1`, uid, delta); err != nil {
				return err
			}
		} else {
			if _, err := tx.Exec(ctx, `UPDATE users SET storage_used_bytes = GREATEST(0, storage_used_bytes - $2), updated_at = NOW() WHERE id = $1`, uid, -delta); err != nil {
				return err
			}
		}
	}

	spaceIDs := make([]uuid.UUID, 0, len(spaceDeltas))
	for sid, d := range spaceDeltas {
		if d != 0 {
			spaceIDs = append(spaceIDs, sid)
		}
	}
	sort.Slice(spaceIDs, func(i, j int) bool { return spaceIDs[i].String() < spaceIDs[j].String() })
	for _, sid := range spaceIDs {
		delta := spaceDeltas[sid]
		if delta > 0 {
			if _, err := tx.Exec(ctx, `UPDATE spaces SET storage_used_bytes = storage_used_bytes + $2, updated_at = NOW() WHERE id = $1`, sid, delta); err != nil {
				return err
			}
		} else {
			if _, err := tx.Exec(ctx, `UPDATE spaces SET storage_used_bytes = GREATEST(0, storage_used_bytes - $2), updated_at = NOW() WHERE id = $1`, sid, -delta); err != nil {
				return err
			}
		}
	}
	return nil
}
