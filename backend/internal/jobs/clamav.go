package jobs

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/hibiken/asynq"
	"github.com/jackc/pgx/v5"

	"github.com/nexdrive/backend/internal/events"
)

const (
	TaskClamAVScan     = "clamav.scan"
	clamAVChunkSize    = 32 * 1024
	defaultClamAVAddr  = "clamav:3310"
	clamAVDialTimeout  = 10 * time.Second
	clamAVScanDeadline = 3 * time.Minute
)

// ClamAVScanPayload identifies the uploaded file version to scan asynchronously.
type ClamAVScanPayload struct {
	NodeID    uuid.UUID `json:"node_id"`
	VersionID uuid.UUID `json:"version_id"`
}

// EnqueueClamAVScan enqueues an asynchronous ClamAV INSTREAM malware scan for nodeID/versionID.
func (c *Client) EnqueueClamAVScan(ctx context.Context, nodeID, versionID uuid.UUID) error {
	if c == nil || c.asynq == nil {
		return nil
	}
	raw, err := json.Marshal(ClamAVScanPayload{NodeID: nodeID, VersionID: versionID})
	if err != nil {
		return err
	}
	task := asynq.NewTask(TaskClamAVScan, raw, asynq.MaxRetry(2), asynq.Timeout(5*time.Minute))
	_, err = c.asynq.EnqueueContext(ctx, task)
	return err
}

// ScanFileWithClamAV streams filePath over TCP to clamd using the INSTREAM protocol.
// Returns (infected, signatureName, err).
func ScanFileWithClamAV(ctx context.Context, addr, filePath string) (bool, string, error) {
	if strings.TrimSpace(addr) == "" {
		addr = defaultClamAVAddr
	}
	f, err := os.Open(filePath)
	if err != nil {
		return false, "", fmt.Errorf("open file for clamav scan: %w", err)
	}
	defer f.Close()

	dialer := net.Dialer{Timeout: clamAVDialTimeout}
	conn, err := dialer.DialContext(ctx, "tcp", addr)
	if err != nil {
		return false, "", fmt.Errorf("connect to clamd %s: %w", addr, err)
	}
	defer conn.Close()

	deadline := time.Now().Add(clamAVScanDeadline)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	_ = conn.SetDeadline(deadline)

	if _, err := conn.Write([]byte("zINSTREAM\x00")); err != nil {
		return false, "", fmt.Errorf("write clamd INSTREAM header: %w", err)
	}

	buf := make([]byte, clamAVChunkSize)
	var lenBuf [4]byte
	for {
		n, readErr := f.Read(buf)
		if n > 0 {
			binary.BigEndian.PutUint32(lenBuf[:], uint32(n))
			if _, wErr := conn.Write(lenBuf[:]); wErr != nil {
				return false, "", fmt.Errorf("write clamd chunk size: %w", wErr)
			}
			if _, wErr := conn.Write(buf[:n]); wErr != nil {
				return false, "", fmt.Errorf("write clamd chunk payload: %w", wErr)
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return false, "", fmt.Errorf("read file for clamav scan: %w", readErr)
		}
	}

	// Terminate INSTREAM with zero-length chunk.
	if _, err := conn.Write([]byte{0, 0, 0, 0}); err != nil {
		return false, "", fmt.Errorf("write clamd stream terminator: %w", err)
	}

	respBuf := make([]byte, 4096)
	var respTotal bytes.Buffer
	for respTotal.Len() < 4096 {
		n, rErr := conn.Read(respBuf)
		if n > 0 {
			respTotal.Write(respBuf[:n])
			if bytes.IndexByte(respBuf[:n], 0) >= 0 {
				break
			}
		}
		if rErr == io.EOF {
			break
		}
		if rErr != nil {
			return false, "", fmt.Errorf("read clamd response: %w", rErr)
		}
	}

	resp := strings.TrimSpace(strings.TrimRight(respTotal.String(), "\x00\r\n"))
	if resp == "" {
		return false, "", fmt.Errorf("empty response from clamd")
	}
	if strings.HasSuffix(resp, "OK") {
		return false, "", nil
	}
	if strings.HasSuffix(resp, "FOUND") {
		sig := strings.TrimSuffix(resp, "FOUND")
		if idx := strings.Index(sig, ":"); idx >= 0 {
			sig = sig[idx+1:]
		}
		return true, strings.TrimSpace(sig), nil
	}
	return false, "", fmt.Errorf("clamd scan error: %s", resp)
}

func (w *Worker) handleClamAVScan(ctx context.Context, task *asynq.Task) error {
	var p ClamAVScanPayload
	if err := json.Unmarshal(task.Payload(), &p); err != nil {
		return fmt.Errorf("unmarshal clamav payload: %w: %w", err, asynq.SkipRetry)
	}

	if !w.enableAntivirus {
		_, _ = w.pool.Exec(ctx, `
			UPDATE nodes SET scan_status = 'skipped', updated_at = NOW()
			WHERE id = $1 AND current_version_id = $2 AND scan_status = 'pending'
		`, p.NodeID, p.VersionID)
		return nil
	}

	var spaceID uuid.UUID
	var parentID *uuid.UUID
	var name, storageKey string
	err := w.pool.QueryRow(ctx, `
		SELECT n.space_id, n.parent_id, n.name, nv.storage_key
		FROM nodes n
		JOIN node_versions nv ON nv.id = $2 AND nv.node_id = n.id
		WHERE n.id = $1
	`, p.NodeID, p.VersionID).Scan(&spaceID, &parentID, &name, &storageKey)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		return fmt.Errorf("load node for clamav scan: %w", err)
	}

	diskPath, err := w.store.ResolveStorageKey(storageKey)
	if err != nil {
		_, _ = w.pool.Exec(ctx, `
			UPDATE nodes SET scan_status = 'error', updated_at = NOW()
			WHERE id = $1 AND current_version_id = $2
		`, p.NodeID, p.VersionID)
		return fmt.Errorf("resolve storage key for clamav scan: %w: %w", err, asynq.SkipRetry)
	}

	infected, sig, err := ScanFileWithClamAV(ctx, w.clamAVAddr, diskPath)
	if err != nil {
		_, _ = w.pool.Exec(ctx, `
			UPDATE nodes SET scan_status = 'error', updated_at = NOW()
			WHERE id = $1 AND current_version_id = $2
		`, p.NodeID, p.VersionID)
		return err
	}

	if infected {
		slog.Warn("clamav detected malware, quarantining node", "node_id", p.NodeID.String(), "version_id", p.VersionID.String(), "signature", sig)
		_, _ = w.pool.Exec(ctx, `
			UPDATE nodes SET scan_status = 'infected', quarantined_at = NOW(), updated_at = NOW()
			WHERE id = $1 AND current_version_id = $2
		`, p.NodeID, p.VersionID)
	} else {
		_, _ = w.pool.Exec(ctx, `
			UPDATE nodes SET scan_status = 'clean', quarantined_at = NULL, updated_at = NOW()
			WHERE id = $1 AND current_version_id = $2
		`, p.NodeID, p.VersionID)
	}

	if w.events != nil {
		var pStr *string
		if parentID != nil {
			s := parentID.String()
			pStr = &s
		}
		isFolder := false
		w.events.PublishToSpace(ctx, spaceID, events.Envelope{
			Event:     "node.updated",
			SpaceID:   spaceID.String(),
			NodeID:    p.NodeID.String(),
			ParentID:  pStr,
			VersionID: p.VersionID.String(),
			IsFolder:  &isFolder,
			Name:      name,
		})
	}
	return nil
}
