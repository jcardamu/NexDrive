package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"time"

	"github.com/google/uuid"
	"github.com/hibiken/asynq"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	"github.com/nexdrive/backend/internal/config"
	"github.com/nexdrive/backend/internal/events"
	"github.com/nexdrive/backend/internal/storage"
)

const (
	TaskThumbnailGenerate = "thumbnail:generate"
	TaskProcessorJob      = "nexdrive:job"
	TaskTrashPurge        = "trash:purge"
	TaskUploadsCleanup    = "uploads:cleanup"
	TaskTempJobsCleanup   = "jobs:temp_cleanup"

	cancelRedisPrefix = "nexdrive:job:cancel:"
)

// ErrSkipRetry marks a processor error as deterministic so Asynq will not retry it.
var ErrSkipRetry = errors.New("non-retryable job error")

type ThumbnailPayload struct {
	NodeID    uuid.UUID `json:"node_id"`
	VersionID uuid.UUID `json:"version_id"`
}

type ProcessorJobPayload struct {
	JobID uuid.UUID `json:"job_id"`
}

// Client enqueues durable background tasks and signals cancellations via Asynq + Redis.
type Client struct {
	asynq      *asynq.Client
	rdb        *redis.Client
	jobTimeout time.Duration
}

func NewClient(cfg *config.Config, rdb *redis.Client) *Client {
	opt := asynq.RedisClientOpt{
		Addr:     cfg.RedisAddr(),
		Password: cfg.RedisPassword,
		DB:       cfg.RedisDB,
	}
	timeout := 300 * time.Second
	if cfg != nil && cfg.JobTimeoutSeconds > 0 {
		timeout = time.Duration(cfg.JobTimeoutSeconds) * time.Second
	}
	return &Client{
		asynq:      asynq.NewClient(opt),
		rdb:        rdb,
		jobTimeout: timeout,
	}
}

func (c *Client) Close() error {
	if c == nil || c.asynq == nil {
		return nil
	}
	return c.asynq.Close()
}

func (c *Client) EnqueueThumbnail(ctx context.Context, nodeID, versionID uuid.UUID) error {
	if c == nil || c.asynq == nil {
		return nil
	}
	raw, err := json.Marshal(ThumbnailPayload{NodeID: nodeID, VersionID: versionID})
	if err != nil {
		return err
	}
	task := asynq.NewTask(TaskThumbnailGenerate, raw, asynq.MaxRetry(2), asynq.Timeout(3*time.Minute))
	_, err = c.asynq.EnqueueContext(ctx, task)
	return err
}

func (c *Client) EnqueueProcessorJob(ctx context.Context, jobID uuid.UUID) error {
	if c == nil || c.asynq == nil {
		return fmt.Errorf("asynq client not initialized")
	}
	raw, err := json.Marshal(ProcessorJobPayload{JobID: jobID})
	if err != nil {
		return err
	}
	asynqTimeout := c.jobTimeout + 30*time.Second
	if asynqTimeout < 60*time.Second {
		asynqTimeout = 60 * time.Second
	}
	task := asynq.NewTask(TaskProcessorJob, raw, asynq.MaxRetry(2), asynq.Timeout(asynqTimeout))
	_, err = c.asynq.EnqueueContext(ctx, task)
	return err
}

func (c *Client) SignalCancel(ctx context.Context, jobID uuid.UUID) {
	if c == nil || c.rdb == nil {
		return
	}
	_ = c.rdb.Set(ctx, cancelRedisPrefix+jobID.String(), "1", time.Hour).Err()
}

// Worker runs the Asynq server and periodic scheduler.
type Worker struct {
	server      *asynq.Server
	scheduler   *asynq.Scheduler
	mux         *asynq.ServeMux
	pool        *pgxpool.Pool
	rdb         *redis.Client
	store       *storage.LocalStorage
	events      *events.Publisher
	registry    *ProcessorRegistry
	thumbs          *ThumbnailGenerator
	jobTimeout      time.Duration
	tempJobsDir     string
	enableAntivirus bool
	clamAVAddr      string
}

func NewWorker(cfg *config.Config, pool *pgxpool.Pool, rdb *redis.Client, store *storage.LocalStorage, pub *events.Publisher, registry *ProcessorRegistry, thumbs *ThumbnailGenerator) (*Worker, error) {
	opt := asynq.RedisClientOpt{
		Addr:     cfg.RedisAddr(),
		Password: cfg.RedisPassword,
		DB:       cfg.RedisDB,
	}

	concurrency := cfg.WorkerConcurrency
	if concurrency < 1 {
		concurrency = 2
	}
	jobTimeout := time.Duration(cfg.JobTimeoutSeconds) * time.Second
	if jobTimeout <= 0 {
		jobTimeout = 300 * time.Second
	}
	tempDir := cfg.TempJobsDir
	if tempDir == "" {
		tempDir = "/tmp/nexdrive-jobs"
	}

	pollInterval := 5 * time.Second
	if cfg != nil && cfg.AsynqPollIntervalSeconds > 0 {
		pollInterval = time.Duration(cfg.AsynqPollIntervalSeconds) * time.Second
	}

	srv := asynq.NewServer(opt, asynq.Config{
		Concurrency: concurrency,
		Queues: map[string]int{
			"default": 6,
		},
		TaskCheckInterval:        pollInterval,
		DelayedTaskCheckInterval: 30 * time.Second,
		HealthCheckInterval:      30 * time.Second,
	})

	loc := time.UTC
	if cfg.TZ != "" {
		if l, err := time.LoadLocation(cfg.TZ); err == nil {
			loc = l
		}
	}
	sched := asynq.NewScheduler(opt, &asynq.SchedulerOpts{
		Location: loc,
	})

	w := &Worker{
		server:          srv,
		scheduler:       sched,
		mux:             asynq.NewServeMux(),
		pool:            pool,
		rdb:             rdb,
		store:           store,
		events:          pub,
		registry:        registry,
		thumbs:          thumbs,
		jobTimeout:      jobTimeout,
		tempJobsDir:     tempDir,
		enableAntivirus: cfg.EnableAntivirus,
		clamAVAddr:      cfg.ClamAVAddr,
	}

	w.mux.HandleFunc(TaskThumbnailGenerate, w.handleThumbnail)
	w.mux.HandleFunc(TaskClamAVScan, w.handleClamAVScan)
	w.mux.HandleFunc(TaskProcessorJob, w.handleProcessorJob)
	w.mux.HandleFunc(TaskTrashPurge, w.handleTrashPurge)
	w.mux.HandleFunc(TaskUploadsCleanup, w.handleUploadsCleanup)
	w.mux.HandleFunc(TaskTempJobsCleanup, w.handleTempJobsCleanup)

	if _, err := sched.Register("@hourly", asynq.NewTask(TaskTrashPurge, nil)); err != nil {
		return nil, fmt.Errorf("register trash purge schedule: %w", err)
	}
	if _, err := sched.Register("@hourly", asynq.NewTask(TaskUploadsCleanup, nil)); err != nil {
		return nil, fmt.Errorf("register uploads cleanup schedule: %w", err)
	}
	if _, err := sched.Register("@hourly", asynq.NewTask(TaskTempJobsCleanup, nil)); err != nil {
		return nil, fmt.Errorf("register temp jobs cleanup schedule: %w", err)
	}

	return w, nil
}

// Start sweeps orphaned temp job directories and launches the Asynq server and scheduler asynchronously.
func (w *Worker) Start() error {
	if err := os.MkdirAll(w.tempJobsDir, 0o755); err != nil {
		return fmt.Errorf("ensure temp jobs dir %s: %w", w.tempJobsDir, err)
	}
	if removed, err := CleanupTempJobsDir(w.tempJobsDir, time.Hour); err != nil {
		slog.Warn("startup temp jobs dir sweep failed", "dir", w.tempJobsDir, "err", err)
	} else if removed > 0 {
		slog.Info("swept orphaned temp job directories on startup", "count", removed)
	}

	if err := w.server.Start(w.mux); err != nil {
		return fmt.Errorf("start asynq server: %w", err)
	}
	if err := w.scheduler.Start(); err != nil {
		w.server.Shutdown()
		return fmt.Errorf("start asynq scheduler: %w", err)
	}
	slog.Info("asynq worker and scheduler started", "concurrency", w.jobTimeout.Seconds())
	return nil
}

// Shutdown gracefully stops the scheduler and Asynq worker server.
func (w *Worker) Shutdown() {
	if w == nil {
		return
	}
	w.scheduler.Shutdown()
	w.server.Shutdown()
	slog.Info("asynq worker and scheduler stopped")
}

func (w *Worker) handleThumbnail(ctx context.Context, task *asynq.Task) error {
	var p ThumbnailPayload
	if err := json.Unmarshal(task.Payload(), &p); err != nil {
		return fmt.Errorf("unmarshal thumbnail payload: %w: %w", err, asynq.SkipRetry)
	}
	if err := w.thumbs.ProcessNode(ctx, p.NodeID, p.VersionID); err != nil {
		return err
	}
	if w.events != nil && w.pool != nil {
		var spaceID uuid.UUID
		var parentID *uuid.UUID
		var name string
		var isFolder bool
		var thumbStatus string
		if qErr := w.pool.QueryRow(ctx, `
			SELECT space_id, parent_id, name, is_folder, thumbnail_status
			FROM nodes
			WHERE id = $1 AND current_version_id = $2
		`, p.NodeID, p.VersionID).Scan(&spaceID, &parentID, &name, &isFolder, &thumbStatus); qErr == nil && thumbStatus == "ready" {
			var parentStr *string
			if parentID != nil {
				s := parentID.String()
				parentStr = &s
			}
			w.events.PublishToSpace(ctx, spaceID, events.Envelope{
				Event:     "node.updated",
				SpaceID:   spaceID.String(),
				NodeID:    p.NodeID.String(),
				ParentID:  parentStr,
				VersionID: p.VersionID.String(),
				IsFolder:  &isFolder,
				Name:      name,
				ThumbStat: "ready",
			})
		}
	}
	return nil
}

func (w *Worker) handleTrashPurge(ctx context.Context, _ *asynq.Task) error {
	return PurgeExpiredTrash(ctx, w.pool, w.store, w.events)
}

func (w *Worker) handleUploadsCleanup(ctx context.Context, _ *asynq.Task) error {
	return CleanupExpiredUploads(ctx, w.pool, w.store)
}

func (w *Worker) handleTempJobsCleanup(_ context.Context, _ *asynq.Task) error {
	removed, err := CleanupTempJobsDir(w.tempJobsDir, time.Hour)
	if removed > 0 {
		slog.Info("cleaned up orphaned temp job directories", "count", removed)
	}
	return err
}

// CleanupTempJobsDir removes directories inside root whose modification time is older than maxAge.
func CleanupTempJobsDir(root string, maxAge time.Duration) (int, error) {
	entries, err := os.ReadDir(root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, nil
		}
		return 0, err
	}
	cutoff := time.Now().Add(-maxAge)
	removed := 0
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		full := filepath.Join(root, entry.Name())
		info, err := entry.Info()
		if err != nil {
			continue
		}
		if info.ModTime().Before(cutoff) {
			if rmErr := os.RemoveAll(full); rmErr == nil {
				removed++
			}
		}
	}
	return removed, nil
}

func (w *Worker) handleProcessorJob(ctx context.Context, task *asynq.Task) error {
	var p ProcessorJobPayload
	if err := json.Unmarshal(task.Payload(), &p); err != nil {
		return fmt.Errorf("unmarshal job payload: %w: %w", err, asynq.SkipRetry)
	}

	var userID *uuid.UUID
	var jobType, status string
	var inputNodeID *uuid.UUID
	var rawPayload []byte

	err := w.pool.QueryRow(ctx, `
		SELECT user_id, type, status, input_node_id, payload_json
		FROM background_jobs
		WHERE id = $1
	`, p.JobID).Scan(&userID, &jobType, &status, &inputNodeID, &rawPayload)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("job %s not found: %w", p.JobID, asynq.SkipRetry)
		}
		return err
	}

	if status == "cancelled" || w.isCancelled(ctx, p.JobID) {
		return nil
	}

	proc, ok := w.registry.Get(jobType)
	if !ok {
		errMsg := fmt.Sprintf("unknown processor type %q", jobType)
		w.markJobFailed(ctx, p.JobID, userID, jobType, inputNodeID, errMsg)
		return fmt.Errorf("%s: %w", errMsg, asynq.SkipRetry)
	}

	if _, err := w.pool.Exec(ctx, `
		UPDATE background_jobs SET status = 'running', updated_at = NOW()
		WHERE id = $1 AND status != 'cancelled'
	`, p.JobID); err != nil {
		return err
	}
	w.publishJobUpdate(ctx, p.JobID, userID, jobType, "running", 0, inputNodeID, nil, nil, nil)

	jobCtx, cancel := context.WithTimeout(ctx, w.jobTimeout)
	defer cancel()

	// Watch for cancellation in background: Redis EXISTS every 1s, DB fallback every 5s (or if Redis fails).
	doneWatch := make(chan struct{})
	go func() {
		defer close(doneWatch)
		ticker := time.NewTicker(1 * time.Second)
		defer ticker.Stop()
		ticks := 0
		for {
			select {
			case <-jobCtx.Done():
				return
			case <-ticker.C:
				ticks++
				cancelled, redisOK := w.isCancelledRedis(ctx, p.JobID)
				if cancelled {
					cancel()
					return
				}
				if !redisOK || ticks%5 == 0 {
					if w.isCancelledDB(ctx, p.JobID) {
						cancel()
						return
					}
				}
			}
		}
	}()

	var ownerUID uuid.UUID
	if userID != nil {
		ownerUID = *userID
	}

	res, procErr := proc.Process(jobCtx, ProcessRequest{
		JobID:       p.JobID,
		UserID:      ownerUID,
		InputNodeID: inputNodeID,
		Payload:     rawPayload,
		Report: func(rCtx context.Context, progress int) error {
			if progress < 0 {
				progress = 0
			}
			if progress > 100 {
				progress = 100
			}
			if cancelled, redisOK := w.isCancelledRedis(ctx, p.JobID); cancelled || (!redisOK && w.isCancelledDB(ctx, p.JobID)) {
				cancel()
				return context.Canceled
			}
			if _, err := w.pool.Exec(ctx, `
				UPDATE background_jobs SET progress = $2, updated_at = NOW()
				WHERE id = $1 AND status != 'cancelled'
			`, p.JobID, progress); err != nil {
				return err
			}
			w.publishJobUpdate(ctx, p.JobID, userID, jobType, "running", progress, inputNodeID, nil, nil, nil)
			return nil
		},
	})
	cancel()
	<-doneWatch

	if w.isCancelled(ctx, p.JobID) {
		w.publishJobUpdate(ctx, p.JobID, userID, jobType, "cancelled", 0, inputNodeID, nil, nil, nil)
		return nil
	}

	if procErr != nil {
		errMsg := procErr.Error()
		if errors.Is(jobCtx.Err(), context.DeadlineExceeded) {
			errMsg = fmt.Sprintf("job timed out after %s: %v", w.jobTimeout, procErr)
		}
		w.markJobFailed(ctx, p.JobID, userID, jobType, inputNodeID, errMsg)
		if errors.Is(procErr, ErrSkipRetry) || errors.Is(jobCtx.Err(), context.DeadlineExceeded) {
			return fmt.Errorf("%w: %w", procErr, asynq.SkipRetry)
		}
		return procErr
	}

	resultMap := res.ResultJSON
	if resultMap == nil {
		resultMap = map[string]any{}
	}
	if res.OutputNodeID != nil {
		if _, hasOut := resultMap["output_node_id"]; !hasOut {
			resultMap["output_node_id"] = res.OutputNodeID.String()
		}
	}
	resultRaw, err := json.Marshal(resultMap)
	if err != nil {
		resultRaw = []byte("{}")
	}

	_, err = w.pool.Exec(ctx, `
		UPDATE background_jobs
		SET status = 'completed', progress = 100, output_node_id = $2, result_json = $3, updated_at = NOW()
		WHERE id = $1 AND status != 'cancelled'
	`, p.JobID, res.OutputNodeID, resultRaw)
	if err != nil {
		return err
	}
	w.publishJobUpdate(ctx, p.JobID, userID, jobType, "completed", 100, inputNodeID, res.OutputNodeID, resultMap, nil)
	return nil
}

func (w *Worker) isCancelledRedis(ctx context.Context, jobID uuid.UUID) (cancelled bool, ok bool) {
	if w.rdb == nil {
		return false, false
	}
	checkCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	val, err := w.rdb.Exists(checkCtx, cancelRedisPrefix+jobID.String()).Result()
	if err != nil {
		return false, false
	}
	return val > 0, true
}

func (w *Worker) isCancelledDB(ctx context.Context, jobID uuid.UUID) bool {
	if w.pool == nil {
		return false
	}
	checkCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	var st string
	if err := w.pool.QueryRow(checkCtx, `SELECT status FROM background_jobs WHERE id = $1`, jobID).Scan(&st); err == nil && st == "cancelled" {
		return true
	}
	return false
}

func (w *Worker) isCancelled(ctx context.Context, jobID uuid.UUID) bool {
	if cancelled, ok := w.isCancelledRedis(ctx, jobID); ok && cancelled {
		return true
	}
	return w.isCancelledDB(ctx, jobID)
}

func (w *Worker) markJobFailed(ctx context.Context, jobID uuid.UUID, userID *uuid.UUID, jobType string, inputNodeID *uuid.UUID, errMsg string) {
	if len(errMsg) > 1024 {
		errMsg = errMsg[:1024]
	}
	_, _ = w.pool.Exec(ctx, `
		UPDATE background_jobs SET status = 'failed', error = $2, updated_at = NOW()
		WHERE id = $1 AND status != 'cancelled'
	`, jobID, errMsg)
	w.publishJobUpdate(ctx, jobID, userID, jobType, "failed", 0, inputNodeID, nil, nil, &errMsg)
}

func (w *Worker) publishJobUpdate(ctx context.Context, jobID uuid.UUID, userID *uuid.UUID, jobType, status string, progress int, inputNodeID, outputNodeID *uuid.UUID, resultJSON map[string]any, errMsg *string) {
	if w.events == nil || userID == nil {
		return
	}
	var inStr, outStr *string
	if inputNodeID != nil {
		s := inputNodeID.String()
		inStr = &s
	}
	if outputNodeID != nil {
		s := outputNodeID.String()
		outStr = &s
	}
	p := progress
	w.events.PublishToUser(ctx, *userID, events.Envelope{
		Event:      "job.updated",
		JobID:      jobID.String(),
		JobType:    jobType,
		Status:     status,
		Progress:   &p,
		InputID:    inStr,
		OutputID:   outStr,
		ResultJSON: resultJSON,
		Error:      errMsg,
	})
}
