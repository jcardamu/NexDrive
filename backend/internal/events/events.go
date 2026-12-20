package events

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"

	"github.com/nexdrive/backend/internal/auth"
	"github.com/nexdrive/backend/internal/models"
	"github.com/nexdrive/backend/internal/permissions"
)

const (
	channelPrefix      = "nexdrive:events:"
	userChannelPrefix  = "nexdrive:events:user:"
	spaceChannelPrefix = "nexdrive:events:space:"
	heartbeatInterval  = 45 * time.Second
)

// OfficeEditorPresence describes a user actively editing an Office document.
type OfficeEditorPresence struct {
	UserID string `json:"user_id"`
	Name   string `json:"name"`
	Email  string `json:"email,omitempty"`
	Since  string `json:"since,omitempty"`
}

// Envelope is the JSON structure sent over Redis Pub/Sub and SSE data frames.
type Envelope struct {
	Event         string                 `json:"event"`
	SpaceID       string                 `json:"space_id,omitempty"`
	NodeID        string                 `json:"node_id,omitempty"`
	ParentID      *string                `json:"parent_id,omitempty"`
	VersionID     string                 `json:"version_id,omitempty"`
	VersionNumber int                    `json:"version_number,omitempty"`
	IsFolder      *bool                  `json:"is_folder,omitempty"`
	Name          string                 `json:"name,omitempty"`
	TrashedAt     *string                `json:"trashed_at,omitempty"`
	ThumbStat     string                 `json:"thumbnail_status,omitempty"`
	JobID         string                 `json:"job_id,omitempty"`
	JobType       string                 `json:"type,omitempty"`
	Status        string                 `json:"status,omitempty"`
	Progress      *int                   `json:"progress,omitempty"`
	InputID       *string                `json:"input_node_id,omitempty"`
	OutputID      *string                `json:"output_node_id,omitempty"`
	ResultJSON    map[string]any         `json:"result_json,omitempty"`
	ActiveEditors []OfficeEditorPresence `json:"active_editors,omitempty"`
	Reason        string                 `json:"reason,omitempty"`
	Error         *string                `json:"error,omitempty"`
	Timestamp     time.Time              `json:"timestamp"`
}

// Publisher publishes real-time events to Redis Pub/Sub channels.
type Publisher struct {
	rdb *redis.Client
}

func NewPublisher(rdb *redis.Client) *Publisher {
	return &Publisher{rdb: rdb}
}

func (p *Publisher) PublishToUser(ctx context.Context, userID uuid.UUID, env Envelope) {
	if p == nil || p.rdb == nil {
		return
	}
	if env.Timestamp.IsZero() {
		env.Timestamp = time.Now().UTC()
	}
	raw, err := json.Marshal(env)
	if err != nil {
		return
	}
	if err := p.rdb.Publish(ctx, userChannelPrefix+userID.String(), raw).Err(); err != nil {
		slog.Warn("publish user event failed", "user_id", userID, "event", env.Event, "err", err)
	}
}

func (p *Publisher) PublishToSpace(ctx context.Context, spaceID uuid.UUID, env Envelope) {
	if p == nil || p.rdb == nil {
		return
	}
	if env.Timestamp.IsZero() {
		env.Timestamp = time.Now().UTC()
	}
	if env.SpaceID == "" {
		env.SpaceID = spaceID.String()
	}
	raw, err := json.Marshal(env)
	if err != nil {
		return
	}
	if err := p.rdb.Publish(ctx, spaceChannelPrefix+spaceID.String(), raw).Err(); err != nil {
		slog.Warn("publish space event failed", "space_id", spaceID, "event", env.Event, "err", err)
	}
}

type sseMessage struct {
	ID    string
	Event string
	Data  []byte
}

type sseClient struct {
	id     uint64
	userID uuid.UUID
	ch     chan sseMessage
}

// Hub fans out Redis Pub/Sub events to authenticated SSE clients.
type Hub struct {
	rdb       *redis.Client
	perm      *permissions.Evaluator
	mu        sync.RWMutex
	clients   map[uint64]*sseClient
	nextSeq   atomic.Uint64
	nextCliID atomic.Uint64
}

func NewHub(rdb *redis.Client, perm *permissions.Evaluator) *Hub {
	return &Hub{
		rdb:     rdb,
		perm:    perm,
		clients: make(map[uint64]*sseClient),
	}
}

// Run subscribes to Redis Pub/Sub and dispatches events until ctx is cancelled.
func (h *Hub) Run(ctx context.Context) {
	backoff := time.Second
	for {
		if ctx.Err() != nil {
			return
		}
		err := h.subscribeLoop(ctx)
		if ctx.Err() != nil {
			return
		}
		slog.Warn("SSE Redis Pub/Sub disconnected, reconnecting", "err", err, "backoff", backoff)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		if backoff < 15*time.Second {
			backoff *= 2
		}
	}
}

func (h *Hub) subscribeLoop(ctx context.Context) error {
	ps := h.rdb.PSubscribe(ctx, channelPrefix+"*")
	defer ps.Close()

	if _, err := ps.Receive(ctx); err != nil {
		return err
	}

	ch := ps.Channel()
	for {
		select {
		case <-ctx.Done():
			return nil
		case msg, ok := <-ch:
			if !ok {
				return fmt.Errorf("pubsub channel closed")
			}
			h.dispatch(ctx, msg.Channel, []byte(msg.Payload))
		}
	}
}

func (h *Hub) dispatch(ctx context.Context, channel string, payload []byte) {
	var env Envelope
	if err := json.Unmarshal(payload, &env); err != nil {
		return
	}

	seq := h.nextSeq.Add(1)
	msg := sseMessage{
		ID:    fmt.Sprintf("%d-%d", time.Now().UnixMilli(), seq),
		Event: env.Event,
		Data:  payload,
	}

	if strings.HasPrefix(channel, userChannelPrefix) {
		targetUID, err := uuid.Parse(strings.TrimPrefix(channel, userChannelPrefix))
		if err != nil {
			return
		}
		h.mu.RLock()
		for _, cli := range h.clients {
			if cli.userID == targetUID {
				select {
				case cli.ch <- msg:
				default:
				}
			}
		}
		h.mu.RUnlock()
		return
	}

	if strings.HasPrefix(channel, spaceChannelPrefix) {
		spaceID, err := uuid.Parse(strings.TrimPrefix(channel, spaceChannelPrefix))
		if err != nil {
			return
		}
		h.mu.RLock()
		snapshot := make([]*sseClient, 0, len(h.clients))
		for _, cli := range h.clients {
			snapshot = append(snapshot, cli)
		}
		h.mu.RUnlock()

		// Cache space membership checks per user_id for this broadcast wave.
		checked := make(map[uuid.UUID]bool)
		for _, cli := range snapshot {
			allowed, seen := checked[cli.userID]
			if !seen {
				_, _, err := h.perm.CheckSpace(ctx, cli.userID, spaceID)
				allowed = (err == nil)
				checked[cli.userID] = allowed
			}
			if !allowed {
				continue
			}
			select {
			case cli.ch <- msg:
			default:
			}
		}
	}
}

func (h *Hub) addClient(userID uuid.UUID) *sseClient {
	cli := &sseClient{
		id:     h.nextCliID.Add(1),
		userID: userID,
		ch:     make(chan sseMessage, 64),
	}
	h.mu.Lock()
	h.clients[cli.id] = cli
	h.mu.Unlock()
	return cli
}

func (h *Hub) removeClient(cli *sseClient) {
	h.mu.Lock()
	delete(h.clients, cli.id)
	h.mu.Unlock()
}

// ServeSSE handles GET /api/v1/events.
func (h *Hub) ServeSSE(w http.ResponseWriter, r *http.Request) {
	u, ok := auth.UserFromContext(r.Context())
	if !ok {
		models.WriteError(w, http.StatusUnauthorized, "UNAUTHORIZED", "Authentication required")
		return
	}

	flusher, ok := w.(http.Flusher)
	if !ok {
		models.WriteError(w, http.StatusInternalServerError, "SSE_UNSUPPORTED", "Streaming unsupported")
		return
	}

	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	cli := h.addClient(u.ID)
	defer h.removeClient(cli)

	// Initial heartbeat opens the stream immediately through reverse proxies.
	writeHeartbeat(w)
	flusher.Flush()

	ticker := time.NewTicker(heartbeatInterval)
	defer ticker.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case msg := <-cli.ch:
			if msg.ID != "" {
				fmt.Fprintf(w, "id: %s\n", msg.ID)
			}
			fmt.Fprintf(w, "event: %s\n", msg.Event)
			fmt.Fprintf(w, "data: %s\n\n", msg.Data)
			flusher.Flush()
		case <-ticker.C:
			writeHeartbeat(w)
			flusher.Flush()
		}
	}
}

func writeHeartbeat(w http.ResponseWriter) {
	b, _ := json.Marshal(map[string]any{
		"timestamp": time.Now().UTC().Format(time.RFC3339),
	})
	fmt.Fprintf(w, "event: heartbeat\ndata: %s\n\n", b)
}
