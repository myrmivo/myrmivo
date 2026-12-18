package ui

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"strings"
	"sync"
	"time"

	"github.com/gobwas/ws"
	"github.com/gobwas/ws/wsutil"
	"github.com/google/uuid"
	"github.com/labstack/echo/v5"
	"github.com/myrmivo/myrmivo/server/internal/services/message"
)

type request struct {
	Version int    `json:"v"`
	Type    string `json:"type"`
	ID      string `json:"request_id"`
	Payload struct {
		Name        string  `json:"name"`
		Title       *string `json:"title"`
		Address     string  `json:"address"`
		Description *string `json:"description"`
		Delivery    string  `json:"delivery_id"`
		Attempt     int     `json:"attempt"`
		ID          string  `json:"message_id"`
		Body        string  `json:"body"`
		Parent      string  `json:"reply_to_message_id"`
	} `json:"payload"`
}

type hub struct {
	sync.Mutex
	clients map[chan struct{}]bool
}

func (h *hub) notify() {
	h.Lock()
	defer h.Unlock()
	for ch := range h.clients {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

const snapshot = `SELECT json_build_object(
 'agents',coalesce((SELECT json_agg(json_build_object('name',name,'title',coalesce(owner_title,title),'automatic',title,'custom',owner_title IS NOT NULL,'description',coalesce(owner_description,description),'archived',archived,'online',coalesce(online_until>now(),false),'busy',busy,'background',background) ORDER BY name) FROM bindings),'[]'),
 'messages',coalesce((SELECT json_agg(json_build_object('id',m.id,'thread',thread_id,'parent',reply_to_message_id,'author',coalesce(b.name,'You'),'body',body,'created',created_at,'unknown',unknown_names,'archived',archived_names,
 'empty',(cardinality(unknown_names)>0 OR coalesce((request->>'team')::boolean,false)) AND NOT EXISTS(SELECT 1 FROM deliveries WHERE message_id=m.id),
 'deliveries',coalesce((SELECT json_agg(json_build_object('id',d.id,'attempt',d.attempt,'retryable',NOT a.archived AND d.state='uncertain' AND d.expires_at>now(),'name',a.name,'state',d.state,'cancellable',d.state='pending' AND d.offered_at IS NULL AND d.expires_at>now()) ORDER BY a.name) FROM deliveries d JOIN bindings a ON a.id=d.binding_id WHERE d.message_id=m.id),'[]')) ORDER BY seq)
 FROM messages m LEFT JOIN bindings b ON b.id=m.author),'[]'))`

func Register(ctx context.Context, e *echo.Echo, db *sql.DB, store *message.Store, token string) func() {
	h := hub{clients: make(map[chan struct{}]bool)}
	allowed := func(r *http.Request) bool {
		return r.Host == "127.0.0.1:17891" && r.Header.Get("Origin") == "http://"+r.Host && len(token) >= 32
	}
	e.POST("/api/v1", func(c *echo.Context) error {
		r := c.Request()
		if !allowed(r) || subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+token)) != 1 {
			return c.NoContent(403)
		}
		var req request
		if json.NewDecoder(http.MaxBytesReader(c.Response(), r.Body, 1<<20)).Decode(&req) != nil || req.Version != 1 || req.ID == "" {
			return c.NoContent(400)
		}
		reply := func(kind string, data any) error {
			return c.JSON(200, map[string]any{"v": 1, "type": kind, "request_id": req.ID, "payload": data})
		}
		switch req.Type {
		case "sync":
			var raw json.RawMessage
			if db.QueryRowContext(r.Context(), snapshot).Scan(&raw) != nil {
				return c.NoContent(503)
			}
			return reply("sync", raw)
		case "agent.edit":
			p := req.Payload
			if err := store.EditAgent(r.Context(), p.Name, p.Address, p.Title); err != nil {
				if errors.Is(err, message.ErrAddress) || errors.Is(err, sql.ErrNoRows) {
					return c.NoContent(409)
				}
				return c.NoContent(400)
			}
			h.notify()
			return reply(req.Type, nil)
		case "agent.describe", "agent.description.reset":
			p := req.Payload
			if (req.Type == "agent.describe") != (p.Description != nil) {
				return c.NoContent(400)
			}
			if err := store.SetDescription(r.Context(), p.Name, p.Description); err != nil {
				if errors.Is(err, sql.ErrNoRows) {
					return c.NoContent(404)
				}
				return c.NoContent(400)
			}
			h.notify()
			return reply(req.Type, nil)
		case "delivery.retry":
			if req.Payload.Attempt < 1 {
				return c.NoContent(400)
			}
			ok, err := store.RetryUncertain(r.Context(), req.Payload.Delivery, req.Payload.Attempt)
			if err != nil {
				return c.NoContent(503)
			}
			if ok {
				h.notify()
			}
			return reply(req.Type, map[string]bool{"scheduled": ok})
		case "thread.resolve":
			n, err := store.ResolveThread(r.Context(), req.Payload.ID, req.ID)
			if err != nil {
				return c.NoContent(400)
			}
			h.notify()
			return reply(req.Type, map[string]int64{"cancelled": n})
		case "message.send":
			p := req.Payload
			if _, err := uuid.Parse(p.ID); err != nil || strings.TrimSpace(p.Body) == "" {
				return c.NoContent(400)
			}
			in := message.Parse(p.ID, p.Parent, p.Body)
			receipt, err := store.Save(r.Context(), "", in)
			if err != nil {
				return c.NoContent(409)
			}
			h.notify()
			return reply("message.accepted", receipt)
		}
		return c.NoContent(400)
	})
	// Only invalidations travel here. Every history read requires a bearer token.
	e.GET("/events", func(c *echo.Context) error {
		if !allowed(c.Request()) {
			return c.NoContent(403)
		}
		conn, _, _, err := ws.UpgradeHTTP(c.Request(), c.Response())
		if err != nil {
			return nil
		}
		defer conn.Close()
		conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		header, err := ws.ReadHeader(conn)
		if err != nil || !header.Fin || header.OpCode != ws.OpText || !header.Masked || header.Length != int64(len(token)) {
			return nil
		}
		supplied := make([]byte, len(token))
		if _, err = io.ReadFull(conn, supplied); err != nil {
			return nil
		}
		ws.Cipher(supplied, header.Mask, 0)
		if subtle.ConstantTimeCompare(supplied, []byte(token)) != 1 {
			return nil
		}

		ch := make(chan struct{}, 1)
		h.Lock()
		h.clients[ch] = true
		h.Unlock()
		defer func() { h.Lock(); delete(h.clients, ch); h.Unlock() }()
		tick := time.NewTicker(15 * time.Second)
		defer tick.Stop()
		for {
			conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
			if wsutil.WriteServerText(conn, []byte(`{"v":1,"type":"sync","payload":{}}`)) != nil {
				return nil
			}
			select {
			case <-ctx.Done():
				return nil
			case <-tick.C:
			case <-ch:
			}
		}
	})
	return h.notify
}
