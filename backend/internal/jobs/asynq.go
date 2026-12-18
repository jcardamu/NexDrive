package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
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

	cancelRedisPrefix = "nexdrive:job:cancel:"
)

type ThumbnailPayload struct {
	NodeID    uuid.UUID `json:"node_id"`
	VersionID uuid.UUID `json:"version_id"`
}

type ProcessorJobPayload struct {
	JobID uuid.UUID `json:"job_id"`
}

// Client enqueues durable background tasks and signals cancellations via Asynq + Redis.
type Client struct {
	asynq *asynq.Client
	rdb   *redis.Client
}

func NewClient(cfg *config.Config, rdb *redis.Client) *Client {
	opt := asynq.RedisClientOpt{
		Addr:     cfg.RedisAddr(),
		Password: cfg.RedisPassword,
		DB:       cfg.RedisDB,
	}
	return &Client{
		asynq: asynq.NewClient(opt),
		rdb:   rdb,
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
	task := asynq.NewTask(TaskProcessorJob, raw, asynq.MaxRetry(2), asynq.Timeout(15*time.Minute))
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
	server    *asynq.Server
	scheduler *asynq.Scheduler
	mux       *asynq.ServeMux
	pool      *pgxpool.Pool
	rdb       *redis.Client
	store     *storage.LocalStorage
	events    *events.Publisher
	registry  *ProcessorRegistry
	thumbs    *ThumbnailGenerator
}

func NewWorker(cfg *config.Config, pool *pgxpool.Pool, rdb *redis.Client, store *storage.LocalStorage, pub *events.Publisher, registry *ProcessorRegistry, thumbs *ThumbnailGenerator) (*Worker, error) {
	opt := asynq.RedisClientOpt{
		Addr:     cfg.RedisAddr(),
		Password: cfg.RedisPassword,
		DB:       cfg.RedisDB,
	}

	srv := asynq.NewServer(opt, asynq.Config{
		Concurrency: 8,
		Queues: map[string]int{
			"default": 6,
		},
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
		server:    srv,
		scheduler: sched,
		mux:       asynq.NewServeMux(),
		pool:      pool,
		rdb:       rdb,
		store:     store,
		events:    pub,
		registry:  registry,
		thumbs:    thumbs,
	}

	w.mux.HandleFunc(TaskThumbnailGenerate, w.handleThumbnail)
	w.mux.HandleFunc(TaskProcessorJob, w.handleProcessorJob)
	w.mux.HandleFunc(TaskTrashPurge, w.handleTrashPurge)
	w.mux.HandleFunc(TaskUploadsCleanup, w.handleUploadsCleanup)

	if _, err := sched.Register("@hourly", asynq.NewTask(TaskTrashPurge, nil)); err != nil {
		return nil, fmt.Errorf("register trash purge schedule: %w", err)
	}
	if _, err := sched.Register("@hourly", asynq.NewTask(TaskUploadsCleanup, nil)); err != nil {
		return nil, fmt.Errorf("register uploads cleanup schedule: %w", err)
	}

	return w, nil
}

// Start launches the Asynq server and scheduler asynchronously.
func (w *Worker) Start() error {
	if err := w.server.Start(w.mux); err != nil {
		return fmt.Errorf("start asynq server: %w", err)
	}
	if err := w.scheduler.Start(); err != nil {
		w.server.Shutdown()
		return fmt.Errorf("start asynq scheduler: %w", err)
	}
	slog.Info("asynq worker and scheduler started")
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
	return w.thumbs.ProcessNode(ctx, p.NodeID, p.VersionID)
}

func (w *Worker) handleTrashPurge(ctx context.Context, _ *asynq.Task) error {
	return PurgeExpiredTrash(ctx, w.pool, w.store, w.events)
}

func (w *Worker) handleUploadsCleanup(ctx context.Context, _ *asynq.Task) error {
	return CleanupExpiredUploads(ctx, w.pool, w.store)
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
	w.publishJobUpdate(ctx, p.JobID, userID, jobType, "running", 0, inputNodeID, nil, nil)

	jobCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	// Watch for cancellation in background while job executes.
	doneWatch := make(chan struct{})
	go func() {
		defer close(doneWatch)
		ticker := time.NewTicker(1 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-jobCtx.Done():
				return
			case <-ticker.C:
				if w.isCancelled(ctx, p.JobID) {
					cancel()
					return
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
			if w.isCancelled(rCtx, p.JobID) {
				cancel()
				return context.Canceled
			}
			if _, err := w.pool.Exec(rCtx, `
				UPDATE background_jobs SET progress = $2, updated_at = NOW()
				WHERE id = $1 AND status != 'cancelled'
			`, p.JobID, progress); err != nil {
				return err
			}
			w.publishJobUpdate(rCtx, p.JobID, userID, jobType, "running", progress, inputNodeID, nil, nil)
			return nil
		},
	})
	cancel()
	<-doneWatch

	if w.isCancelled(ctx, p.JobID) {
		w.publishJobUpdate(ctx, p.JobID, userID, jobType, "cancelled", 0, inputNodeID, nil, nil)
		return nil
	}

	if procErr != nil {
		errMsg := procErr.Error()
		w.markJobFailed(ctx, p.JobID, userID, jobType, inputNodeID, errMsg)
		return procErr
	}

	_, err = w.pool.Exec(ctx, `
		UPDATE background_jobs
		SET status = 'completed', progress = 100, output_node_id = $2, updated_at = NOW()
		WHERE id = $1 AND status != 'cancelled'
	`, p.JobID, res.OutputNodeID)
	if err != nil {
		return err
	}
	w.publishJobUpdate(ctx, p.JobID, userID, jobType, "completed", 100, inputNodeID, res.OutputNodeID, nil)
	return nil
}

func (w *Worker) isCancelled(ctx context.Context, jobID uuid.UUID) bool {
	if w.rdb != nil {
		if val, err := w.rdb.Exists(ctx, cancelRedisPrefix+jobID.String()).Result(); err == nil && val > 0 {
			return true
		}
	}
	var st string
	if err := w.pool.QueryRow(ctx, `SELECT status FROM background_jobs WHERE id = $1`, jobID).Scan(&st); err == nil && st == "cancelled" {
		return true
	}
	return false
}

func (w *Worker) markJobFailed(ctx context.Context, jobID uuid.UUID, userID *uuid.UUID, jobType string, inputNodeID *uuid.UUID, errMsg string) {
	if len(errMsg) > 1024 {
		errMsg = errMsg[:1024]
	}
	_, _ = w.pool.Exec(ctx, `
		UPDATE background_jobs SET status = 'failed', error = $2, updated_at = NOW()
		WHERE id = $1 AND status != 'cancelled'
	`, jobID, errMsg)
	w.publishJobUpdate(ctx, jobID, userID, jobType, "failed", 0, inputNodeID, nil, &errMsg)
}

func (w *Worker) publishJobUpdate(ctx context.Context, jobID uuid.UUID, userID *uuid.UUID, jobType, status string, progress int, inputNodeID, outputNodeID *uuid.UUID, errMsg *string) {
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
		Event:    "job.updated",
		JobID:    jobID.String(),
		JobType:  jobType,
		Status:   status,
		Progress: &p,
		InputID:  inStr,
		OutputID: outStr,
		Error:    errMsg,
	})
}
