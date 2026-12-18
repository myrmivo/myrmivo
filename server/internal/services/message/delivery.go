package message

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/ruko1202/goque"
)

var placeholder = regexp.MustCompile("-session(-[0-9]+)?$")
var validName = regexp.MustCompile("^(codex|claude)-[a-z0-9][a-z0-9-]*$")

func (s *Store) Register(ctx context.Context, id AgentID, name, description string, busy bool) (string, error) {
	return s.RegisterTitle(ctx, id, name, description, busy, "", "", false)
}
func (s *Store) RegisterTitle(ctx context.Context, id AgentID, name, description string, busy bool, title, project string, desktop bool) (string, error) {
	family := strings.SplitN(name, "-", 2)[0]
	if (project != "" && (!addressPattern.MatchString(project) || len(project) > 41)) || id == "" || !validName.MatchString(name) || len(name) > 100 {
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
	// Resolve the durable binding before looking for a new name. The same
	// native UUID from a different client family must never inherit it.
	var assigned, original string
	var custom, archived bool
	err = tx.QueryRowContext(ctx, "SELECT name,family,custom_name,archived FROM bindings WHERE id=$1", id).Scan(&assigned, &original, &custom, &archived)
	if err == nil {
		if archived {
			return "", errors.New("archived session")
		}
		if original != family {
			return "", errors.New("client family mismatch")
		}
		if !custom && title != "" && placeholder.MatchString(assigned) && !placeholder.MatchString(name) {
			if err = rename(ctx, tx, id, assigned, name); err == nil {
				assigned = name
			} else if !errors.Is(err, ErrAddress) {
				return "", err
			}
		}
		if _, err = tx.ExecContext(ctx, "UPDATE bindings SET desktop=$7,title=$5,project_slug=$6,online_until=$2,busy=$3,background=false,description=$4 WHERE id=$1", id, s.now().Add(45*time.Second), busy, description, title, project, desktop); err != nil {
			return "", err
		}
		return assigned, tx.Commit()
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	for i := 1; ; i++ {
		candidate := name
		if i > 1 {
			suffix := fmt.Sprintf("-%d", i)
			candidate = strings.TrimRight(name[:min(len(name), 100-len(suffix))], "-") + suffix
		}
		err = tx.QueryRowContext(ctx, `INSERT INTO bindings(id,name,description,online_until,busy,family,title,project_slug,desktop)
 SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9 WHERE NOT EXISTS(SELECT 1 FROM address_history WHERE name=$2) ON CONFLICT(name) DO NOTHING RETURNING name`, id, candidate, description, s.now().Add(45*time.Second), busy, family, title, project, desktop).Scan(&assigned)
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
	now := s.now()
	if _, err := s.db.ExecContext(ctx, `UPDATE deliveries SET state=CASE WHEN offered_at IS NULL THEN 'expired' ELSE 'uncertain' END WHERE state='pending' AND expires_at<=$1`, now); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `UPDATE bindings SET online_until=NULL,busy=false,background=false WHERE online_until<=$1`, now)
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
 AND (d.offered_at IS NULL OR d.offer_journal=NULLIF($3,'')::uuid) AND d.expires_at>$2 ORDER BY m.seq LIMIT 1 FOR UPDATE OF b,d SKIP LOCKED)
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
 WHERE id=$1 AND attempt=$2 AND state='uncertain' AND expires_at>$3 AND EXISTS(SELECT 1 FROM bindings b WHERE b.id=deliveries.binding_id AND NOT b.archived FOR SHARE)`, id, attempt, s.now())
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
