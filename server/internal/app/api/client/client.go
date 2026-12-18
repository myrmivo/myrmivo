package client

import (
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/google/uuid"
	"github.com/labstack/echo/v5"
	"github.com/myrmivo/myrmivo/server/internal/services/message"
)

type payload struct {
	Desktop     bool            `json:"desktop"`
	Family      string          `json:"family"`
	Archived    *bool           `json:"archived"`
	Project     string          `json:"project"`
	Slug        string          `json:"slug"`
	Attempt     int             `json:"attempt"`
	Journal     string          `json:"journal_id"`
	Binding     message.AgentID `json:"binding_id"`
	Name        string          `json:"name"`
	Title       string          `json:"title"`
	Description string          `json:"description"`
	Background  bool            `json:"background"`
	Busy        bool            `json:"busy"`
	Delivery    string          `json:"delivery_id"`
	State       string          `json:"state"`
	ID          string          `json:"message_id"`
	Body        string          `json:"body"`
	Parent      string          `json:"reply_to_message_id"`
}

// Only the connector holds this capability. Do not expose it to browsers or
// forward agent-supplied identity fields from tool arguments.
func Register(e *echo.Echo, db *sql.DB, store *message.Store, token string, notify func()) {
	e.POST("/client/v1", func(c *echo.Context) error {
		r := c.Request()
		ctx := r.Context()
		if len(token) < 32 || r.Host != "127.0.0.1:17891" || r.Header.Get("Origin") != "" ||
			subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+token)) != 1 {
			return c.NoContent(403)
		}
		var req struct {
			Version int     `json:"v"`
			Type    string  `json:"type"`
			ID      string  `json:"request_id"`
			Payload payload `json:"payload"`
		}
		dec := json.NewDecoder(http.MaxBytesReader(c.Response(), r.Body, 1<<20))
		dec.DisallowUnknownFields()
		if dec.Decode(&req) != nil || req.Version != 1 || req.ID == "" {
			return c.NoContent(400)
		}
		reply := func(kind string, data any) error {
			return c.JSON(200, map[string]any{"v": 1, "type": kind, "request_id": req.ID, "payload": data})
		}
		p := req.Payload
		// Only the local connector can inspect existing bindings. No new
		// binding is created from a desktop metadata record.
		if req.Type == "session.tracked" {
			if p.Family != "codex" && p.Family != "claude" {
				return c.NoContent(400)
			}
			var data json.RawMessage
			if err := db.QueryRowContext(ctx, `SELECT coalesce(json_object_agg(id,archived),'{}') FROM bindings WHERE family=$1 AND desktop`, p.Family).Scan(&data); err != nil {
				return c.NoContent(503)
			}
			return reply(req.Type, data)
		}
		if _, err := uuid.Parse(string(p.Binding)); err != nil {
			return c.NoContent(400)
		}
		switch req.Type {
		case "session.archive":
			if p.Archived == nil {
				return c.NoContent(400)
			}
			result, err := db.ExecContext(ctx, `UPDATE bindings SET archived=$2,online_until=NULL,busy=false,background=false WHERE id=$1 AND family=$3 AND desktop AND archived<>$2`, p.Binding, *p.Archived, p.Family)
			if err != nil {
				return c.NoContent(503)
			}
			if n, _ := result.RowsAffected(); n > 0 {
				notify()
			}
			return reply(req.Type, nil)
		case "session.register":
			name, err := store.RegisterTitle(ctx, p.Binding, p.Name, p.Description, p.Busy, p.Title, p.Project, p.Desktop)
			if err != nil {
				return c.NoContent(409)
			}
			notify()
			return reply(req.Type, map[string]any{"name": name, "background_supported": true})
		case "session.unregister", "session.presence":
			res, err := db.ExecContext(ctx, `UPDATE bindings SET online_until=CASE WHEN $2 THEN NULL ELSE now()+interval '45 seconds' END,busy=$3,background=$4 WHERE id=$1 AND NOT archived`, p.Binding, req.Type == "session.unregister", p.Busy, p.Background)
			if err != nil {
				return c.NoContent(503)
			}
			if n, _ := res.RowsAffected(); n != 1 {
				return c.NoContent(404)
			}
			notify()
			return reply(req.Type, nil)
		case "delivery.status":
			if p.Attempt == 0 {
				p.Attempt = 1
			}
			if store.ConfirmAttempt(ctx, p.Binding, p.Delivery, p.State, p.Attempt) != nil {
				return c.NoContent(409)
			}
			notify()
			return reply(req.Type, nil)
		}
		var active bool
		if err := db.QueryRowContext(ctx, "SELECT coalesce(online_until>now(),false) FROM bindings WHERE id=$1", p.Binding).Scan(&active); err != nil || !active {
			return c.NoContent(403)
		}
		switch req.Type {
		case "sync":
			data, err := store.OfferForJournal(ctx, p.Binding, p.Journal)
			if err != nil {
				return c.NoContent(503)
			}
			if data == nil {
				return reply("sync", nil)
			}
			return reply("delivery.push", data)
		case "list":
			var data json.RawMessage
			if err := db.QueryRowContext(ctx, `SELECT json_agg(json_build_object('name',name,'client',family,'description',coalesce(owner_description,description),
 'online',coalesce(online_until>now(),false),'self',id=$1,'needs_identity',id=$1 AND NOT custom_name,
 'status',CASE WHEN archived THEN 'archived' WHEN NOT coalesce(online_until>now(),false) THEN 'offline'
 WHEN busy THEN 'busy' WHEN background THEN 'background' ELSE 'online' END) ORDER BY name) FROM bindings`, p.Binding).Scan(&data); err != nil {
				return c.NoContent(503)
			}
			return reply("list", data)
		case "session.identity":
			name, err := store.ClaimIdentity(ctx, p.Binding, p.Slug)
			if err != nil {
				return c.NoContent(400)
			}
			notify()
			return reply(req.Type, map[string]string{"name": name})
		case "message.cancel":
			n, err := store.CancelPending(ctx, p.Binding, req.Payload.ID)
			if err != nil {
				return c.NoContent(400)
			}
			notify()
			return reply(req.Type, map[string]int64{"cancelled": n})
		case "message.send":
			if _, err := uuid.Parse(p.ID); err != nil || strings.TrimSpace(p.Body) == "" {
				return c.NoContent(400)
			}
			receipt, err := store.Save(ctx, p.Binding, message.Parse(p.ID, p.Parent, p.Body))
			if err != nil {
				return c.NoContent(409)
			}
			notify()
			return reply("message.accepted", receipt)
		case "status":
			var data json.RawMessage
			if err := db.QueryRowContext(ctx, `SELECT coalesce(json_agg(json_build_object('name',x.name,'state',x.state)) FILTER(WHERE x.name IS NOT NULL),'[]')
 FROM messages m LEFT JOIN LATERAL (
 SELECT b.name,d.state FROM deliveries d JOIN bindings b ON b.id=d.binding_id WHERE d.message_id=m.id
 UNION ALL SELECT unnest(m.archived_names),'archived') x ON true
 WHERE m.author=$1 AND m.id=$2 GROUP BY m.id`, p.Binding, p.ID).Scan(&data); err != nil {
				return c.NoContent(404)
			}
			return reply("status", data)
		}
		return c.NoContent(400)
	})
}
