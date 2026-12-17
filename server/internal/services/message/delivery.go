package message

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"time"

	"github.com/ruko1202/goque"
)

var validName = regexp.MustCompile("^(codex|claude)-[a-z0-9][a-z0-9-]*$")

func (s *Store) Register(ctx context.Context, id AgentID, name, description string, busy bool) (string, error) {
	if id == "" || !validName.MatchString(name) || len(name) > 100 {
		return "", errors.New("invalid registration")
	}
	tx, err := s.db.BeginTxx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, "LOCK TABLE bindings IN SHARE ROW EXCLUSIVE MODE"); err != nil {
		return "", err
	}
	var assigned string
	for i := 1; ; i++ {
		candidate := name
		if i > 1 {
			candidate = fmt.Sprintf("%s-%d", name, i)
		}
		err = tx.QueryRowContext(ctx, `INSERT INTO bindings(id,name,description,online_until,busy)
 SELECT $1,$2,$3,$4,$5 WHERE NOT EXISTS(SELECT 1 FROM bindings WHERE name=$2 AND id<>$1)
 ON CONFLICT(id) DO UPDATE SET online_until=excluded.online_until,busy=excluded.busy,background=false,description=excluded.description RETURNING name`, id, candidate, description, s.now().Add(45*time.Second), busy).Scan(&assigned)
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return "", err
		}
		return assigned, tx.Commit()
	}
}

func (s *Store) ProcessTask(ctx context.Context, t *goque.Task) error {
	var payload struct {
		ID      string `json:"delivery_id"`
		Attempt int    `json:"attempt"`
	}
	if err := json.Unmarshal([]byte(t.Payload), &payload); err != nil {
		return err
	}
	if payload.Attempt == 0 {
		payload.Attempt = 1
	}
	_, err := s.db.ExecContext(ctx, "UPDATE deliveries SET ready=true WHERE id=$1 AND state='pending' AND attempt=$2", payload.ID, payload.Attempt)
	return err
}

func (s *Store) Run(ctx context.Context) (func(), error) {
	storage, err := goque.NewStorage(s.db)
	if err != nil {
		return nil, err
	}
	g := goque.NewGoque(storage)
	g.RegisterProcessor("delivery", s, goque.WithWorkersCount(goque.NewStaticValue(2)), goque.WithTaskFetcherTick(goque.NewStaticValue(250*time.Millisecond)))
	if err = g.Run(ctx); err != nil {
		return nil, err
	}
	go func() {
		tick := time.NewTicker(time.Second * 10)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				_ = s.Expire(ctx)
			}
		}
	}()
	return g.Stop, nil
}

func (s *Store) Expire(ctx context.Context) error {
	_, err := s.db.ExecContext(ctx, `UPDATE deliveries SET state=CASE WHEN offered_at IS NULL THEN 'expired' ELSE 'uncertain' END WHERE state='pending' AND expires_at<=$1`, s.now())
	return err
}

// Offer reserves a single ready delivery. Interrupted offers require
// reconciliation, never another unconditional transmission.
func (s *Store) Offer(ctx context.Context, id AgentID) (json.RawMessage, error) {
	return s.OfferForJournal(ctx, id, "")
}

// Only a connector retaining the same durable deduplication journal can
// recover an interrupted response. Legacy offers stay non-replayable.
func (s *Store) OfferForJournal(ctx context.Context, id AgentID, journal string) (json.RawMessage, error) {
	var result json.RawMessage
	err := s.db.QueryRowContext(ctx, `WITH next AS (
 SELECT d.id FROM deliveries d JOIN bindings b ON b.id=d.binding_id JOIN messages m ON m.id=d.message_id
 WHERE b.id=$1 AND b.online_until>$2 AND NOT b.busy AND d.ready AND d.state='pending'
 AND (d.offered_at IS NULL OR d.offer_journal=NULLIF($3,'')::uuid) AND d.expires_at>$2 ORDER BY m.seq LIMIT 1 FOR UPDATE OF d SKIP LOCKED)
 UPDATE deliveries d SET offered_at=coalesce(d.offered_at,$2), offer_journal=NULLIF($3,'')::uuid FROM next, messages m LEFT JOIN bindings a ON a.id=m.author
 WHERE d.id=next.id AND d.message_id=m.id
 RETURNING json_build_object('delivery_id',d.id,'attempt',d.attempt,'message_id',m.id,'binding_id',d.binding_id,'author',a.name,'body',m.body,'expires_at',d.expires_at)`, id, s.now(), journal).Scan(&result)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return result, err
}

func (s *Store) Confirm(ctx context.Context, id AgentID, delivery, state string) error {
	return s.ConfirmAttempt(ctx, id, delivery, state, 1)
}
func (s *Store) ConfirmAttempt(ctx context.Context, id AgentID, delivery, state string, attempt int) error {
	switch state {
	case "queued", "delivered", "uncertain", "failed":
	default:
		return errors.New("invalid status")
	}
	res, err := s.db.ExecContext(ctx, `UPDATE deliveries SET state=$3 WHERE attempt=$4 AND id=$1 AND binding_id=$2 AND offered_at IS NOT NULL AND (state=$3 OR state='pending' OR (state='queued' AND $3 IN ('delivered','uncertain','failed')))`, delivery, id, state, attempt)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return errors.New("status rejected")
	}
	return nil
}

var tags = regexp.MustCompile(`(?:^|[[:space:]])@([\pL\pN_-]+)`)

func Parse(id, parent, body string) Send {
	in := Send{ID: id, Body: body, Parent: parent}
	for _, match := range tags.FindAllStringSubmatch(body, -1) {
		if match[1] == "team" {
			in.Team = true
		} else {
			in.Names = append(in.Names, match[1])
		}
	}
	return in
}

// CancelPending cancels all remaining unoffered deliveries in one statement.
// An empty actor is reserved for the authenticated Local owner.
func (s *Store) CancelPending(ctx context.Context, actor AgentID, id string) (int64, error) {
	res, err := s.db.ExecContext(ctx, `UPDATE deliveries d SET state='cancelled' FROM messages m
 WHERE d.message_id=m.id AND m.id=$1 AND ($2='' OR m.author=NULLIF($2,'')::uuid)
 AND d.state='pending' AND d.offered_at IS NULL AND d.expires_at>$3`, id, actor, s.now())
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// RetryUncertain is exposed only through the authenticated owner API.
// Compare-and-swap and enqueue in one transaction so a stale confirmation
// can never authorize a later attempt or restart a different recipient.
func (s *Store) RetryUncertain(ctx context.Context, id string, attempt int) (bool, error) {
	tx, err := s.db.BeginTxx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	result, err := tx.ExecContext(ctx, `UPDATE deliveries SET attempt=attempt+1,state='pending',
 ready=false,offered_at=NULL,offer_journal=NULL
 WHERE id=$1 AND attempt=$2 AND state='uncertain' AND expires_at>$3`, id, attempt, s.now())
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	if err != nil || n == 0 {
		return false, err
	}
	payload, err := json.Marshal(map[string]any{"delivery_id": id, "attempt": attempt + 1})
	if err != nil {
		return false, err
	}
	task := goque.NewTaskWithExternalID("delivery", string(payload), fmt.Sprintf("%s:%d", id, attempt+1))
	if err = s.queue.AddTaskToQueue(goque.WithTx(ctx, tx), task); err != nil {
		return false, err
	}
	return true, tx.Commit()
}
