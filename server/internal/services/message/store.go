package message

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jmoiron/sqlx"
	"github.com/ruko1202/goque"
)

var ErrConflict = errors.New("message_id reused with different data")

type Send struct {
	ID     string   `json:"message_id"`
	Parent string   `json:"reply_to_message_id,omitempty"`
	Body   string   `json:"body"`
	Names  []string `json:"names,omitempty"`
	Team   bool     `json:"team,omitempty"`
}

type Receipt struct {
	Archived     []string `json:"archived_names,omitempty"`
	Blocked      []string `json:"blocked_names,omitempty"`
	ID           string   `json:"message_id"`
	Unknown      []string `json:"unknown_names"`
	NoRecipients bool     `json:"no_recipients"`
}

type Store struct {
	limit pairLimit
	db    *sqlx.DB
	queue goque.TaskQueueManager
	now   func() time.Time
}

func New(db *sql.DB) (*Store, error) {
	x := sqlx.NewDb(db, "pgx")
	storage, err := goque.NewStorage(x)
	if err != nil {
		return nil, err
	}
	return &Store{limit: pairLimit{messages: 20, window: 10 * time.Minute}, db: x, queue: goque.NewTaskQueueManager(storage), now: time.Now}, nil
}

// Save accepts the authenticated binding separately from the request.
// Serializing on the Local channel also orders concurrent replies and replays.
func (s *Store) Save(ctx context.Context, author AgentID, in Send) (Receipt, error) {
	tx, err := s.db.BeginTxx(ctx, nil)
	if err != nil {
		return Receipt{}, err
	}
	defer tx.Rollback()
	var channel string
	if err = tx.QueryRowContext(ctx, "SELECT id FROM channels WHERE name='general' FOR UPDATE").Scan(&channel); err != nil {
		return Receipt{}, err
	}
	req, err := json.Marshal(in)
	if err != nil {
		return Receipt{}, err
	}
	var same, empty bool
	var unknown, archivedNames []byte
	err = tx.QueryRowContext(ctx, `SELECT request=$2::jsonb AND author IS NOT DISTINCT FROM NULLIF($3,'')::uuid, to_json(unknown_names),to_json(archived_names), NOT EXISTS(SELECT 1 FROM deliveries WHERE message_id=$1) FROM messages WHERE id=$1`, in.ID, req, author).Scan(&same, &unknown, &archivedNames, &empty)
	if err == nil {
		if !same {
			return Receipt{}, ErrConflict
		}
		r := Receipt{ID: in.ID}
		if err = json.Unmarshal(unknown, &r.Unknown); err != nil {
			return Receipt{}, err
		}
		if err = json.Unmarshal(archivedNames, &r.Archived); err != nil {
			return Receipt{}, err
		}
		r.NoRecipients = empty && (in.Team || len(in.Names) > 0)
		err = tx.SelectContext(ctx, &r.Blocked, "SELECT b.name FROM deliveries d JOIN bindings b ON b.id=d.binding_id WHERE d.message_id=$1 AND d.state='loop_blocked' ORDER BY b.name", in.ID)
		return r, err
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return Receipt{}, err
	}
	now := s.now()
	m := Message{ID: in.ID, Author: author, Parent: in.Parent, Team: in.Team}
	if in.Parent != "" {
		if err = tx.QueryRowContext(ctx, "SELECT coalesce(thread_id,id) FROM messages WHERE id=$1 AND channel_id=$2", in.Parent, channel).Scan(&m.Thread); err != nil {
			return Receipt{}, err
		}
	}
	var directory []struct {
		ID       AgentID
		Name     string
		Online   bool
		Archived bool
	}
	if err = tx.SelectContext(ctx, &directory, "SELECT id,name,coalesce(online_until>$1,false) AS online,archived FROM bindings ORDER BY id FOR SHARE", now); err != nil {
		return Receipt{}, err
	}
	labels := map[AgentID]string{}
	names := map[string]AgentID{}
	archived := map[AgentID]bool{}
	var online []AgentID
	for _, b := range directory {
		labels[b.ID] = b.Name
		archived[b.ID] = b.Archived
		names[b.Name] = b.ID
		if b.Online {
			online = append(online, b.ID)
		}
	}
	if len(in.Names) > 0 {
		var aliases []struct {
			ID   AgentID
			Name string
		}
		if err = tx.SelectContext(ctx, &aliases, "SELECT binding_id AS id,name FROM address_history"); err != nil {
			return Receipt{}, err
		}
		for _, a := range aliases {
			names[a.Name] = a.ID
		}
	}
	var rejected []string
	var eligible []string
	for _, name := range in.Names {
		if archived[names[name]] {
			if !slices.Contains(rejected, name) {
				rejected = append(rejected, name)
			}
		} else {
			eligible = append(eligible, name)
		}
	}
	m.Personal, m.Unknown = Resolve(eligible, names)
	var history []Message
	if m.Thread != "" && !m.Team && len(in.Names) == 0 && author == "" {
		var participants []AgentID
		err = tx.SelectContext(ctx, &participants, `SELECT DISTINCT p FROM messages CROSS JOIN LATERAL unnest(array_append(personal,author)) p WHERE (id=$1 OR thread_id=$1) AND p IS NOT NULL`, m.Thread)
		if err != nil {
			return Receipt{}, err
		}
		history = []Message{{ID: m.Thread, Personal: participants}}
	}
	targets, err := Route(m, history, online)
	if err != nil {
		return Receipt{}, err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO messages(id,channel_id,author,body,request,reply_to_message_id,thread_id,personal,unknown_names,created_at,archived_names)
 VALUES($1,$2,NULLIF($3,'')::uuid,$4,$5,NULLIF($6,'')::uuid,NULLIF($7,'')::uuid,ARRAY(SELECT jsonb_array_elements_text($8)::uuid),ARRAY(SELECT jsonb_array_elements_text($9)),$10,ARRAY(SELECT jsonb_array_elements_text($11)))`, m.ID, channel, author, in.Body, req, m.Parent, m.Thread, arrayJSON(m.Personal), arrayJSON(m.Unknown), now, arrayJSON(rejected))
	if err != nil {
		return Receipt{}, err
	}
	targets = slices.DeleteFunc(targets, func(id AgentID) bool { return archived[id] })
	r := Receipt{ID: m.ID, Archived: rejected, Unknown: m.Unknown, NoRecipients: len(targets) == 0 && (in.Team || len(in.Names) > 0)}
	limited, err := s.limit.blocked(ctx, tx, channel, author, now)
	if err != nil {
		return Receipt{}, err
	}
	for _, binding := range targets {
		id := uuid.NewString()
		if limited[binding] {
			_, err = tx.ExecContext(ctx, "INSERT INTO deliveries(id,message_id,binding_id,state,expires_at) VALUES($1,$2,$3,'loop_blocked',$4)", id, m.ID, binding, now)
			if err != nil {
				return Receipt{}, err
			}
			r.Blocked = append(r.Blocked, labels[binding])
			continue
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO deliveries VALUES($1,$2,$3,'pending',$4)`, id, m.ID, binding, now.Add(24*time.Hour))
		if err != nil {
			return Receipt{}, err
		}
		payload, _ := json.Marshal(map[string]string{"delivery_id": id})
		task := goque.NewTaskWithExternalID("delivery", string(payload), id+":1")
		if err = s.queue.AddTaskToQueue(goque.WithTx(ctx, tx), task); err != nil {
			return Receipt{}, err
		}
	}
	if err = tx.Commit(); err != nil {
		return Receipt{}, err
	}
	slices.Sort(r.Blocked)
	return r, nil
}

func arrayJSON[T ~string](a []T) []byte {
	if a == nil {
		return []byte("[]")
	}
	data, _ := json.Marshal(a)
	return data
}
