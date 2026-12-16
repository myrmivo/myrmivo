package message

import (
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	_ "github.com/jackc/pgx/v5/stdlib"
	"github.com/myrmivo/myrmivo/server/internal/migrations"
)

func TestPostgres(t *testing.T) {
	if os.Getenv("MYRMIVO_TEST_DB") != "isolated" {
		t.Skip("requires disposable postgres")
	}
	ctx := t.Context()
	db, err := sql.Open("pgx", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(migrations.Apply(ctx, db))
	must(migrations.Apply(ctx, db))
	s, err := New(db)
	must(err)
	exec := func(q string) { t.Helper(); _, err := db.ExecContext(ctx, q); must(err) }
	exec("INSERT INTO bindings VALUES(gen_random_uuid(),'api','one',now()+interval '1 hour'),(gen_random_uuid(),'db','two',NULL)")
	in := Send{ID: uuid.NewString(), Body: "hello", Names: []string{"db", "missing"}, Team: true}
	var wg sync.WaitGroup
	for range 5 {
		wg.Go(func() {
			r, err := s.Save(ctx, "", in)
			if err != nil || len(r.Unknown) != 1 || r.Unknown[0] != "missing" {
				t.Errorf("%+v %v", r, err)
			}
		})
	}
	wg.Wait()
	if t.Failed() {
		return
	}
	in.Body = "conflict"
	if _, err = s.Save(ctx, "", in); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	_, err = s.Save(ctx, "", Send{ID: uuid.NewString(), Parent: in.ID, Body: "ping"})
	must(err)
	exec("ALTER TABLE goque_task ADD CONSTRAINT force_failure CHECK(false) NOT VALID")
	in.ID = uuid.NewString()
	if _, err = s.Save(ctx, "", in); err == nil {
		t.Fatal("expected queue failure")
	}
	for table, want := range map[string]int{"owners": 1, "channels": 1, "workspaces": 1, "messages": 2, "deliveries": 3, "goque_task": 3} {
		var got int
		must(db.QueryRow("SELECT count(*) FROM " + table).Scan(&got))
		if got != want {
			t.Errorf("%s=%d want %d", table, got, want)
		}
	}
	exec("ALTER TABLE goque_task DROP CONSTRAINT force_failure")
	first, other := AgentID(uuid.NewString()), AgentID(uuid.NewString())
	name, err := s.Register(ctx, first, "codex-api", "orders", true)
	must(err)
	name2, err := s.Register(ctx, other, "codex-api", "unrelated", false)
	must(err)
	if name2 != name+"-2" {
		t.Fatal(name2)
	}
	stop, err := s.Run(ctx)
	must(err)
	defer stop()
	original := Send{ID: uuid.NewString(), Body: "hello", Names: []string{name}}
	_, err = s.Save(ctx, "", original)
	must(err)
	deadline := time.Now().Add(20 * time.Second)
	for {
		var ready bool
		must(db.QueryRow("SELECT ready FROM deliveries WHERE message_id=$1", original.ID).Scan(&ready))
		if ready {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("worker timeout")
		}
		time.Sleep(100 * time.Millisecond)
	}
	for _, id := range []AgentID{first, other} {
		offer, err := s.Offer(ctx, id)
		must(err)
		if offer != nil {
			t.Fatal("busy or wrong recipient")
		}
	}
	restored, err := s.Register(ctx, first, "codex-other", "orders", false)
	must(err)
	if restored != name {
		t.Fatal(restored)
	}
	journal := uuid.NewString()
	data, err := s.OfferForJournal(ctx, first, journal)
	must(err)
	if data == nil {
		t.Fatal("missing initial offer")
	}
	replacement, err := s.OfferForJournal(ctx, first, uuid.NewString())
	must(err)
	if replacement != nil {
		t.Fatal("new journal received an unresolved delivery")
	}
	replay, err := s.OfferForJournal(ctx, first, journal)
	must(err)
	if string(replay) != string(data) {
		t.Fatal("lost response was not recovered")
	}
	must(err)
	var offer struct {
		ID string `json:"delivery_id"`
	}
	must(json.Unmarshal(data, &offer))
	if err = s.Confirm(ctx, other, offer.ID, "delivered"); err == nil {
		t.Fatal("wrong binding")
	}
	must(s.Confirm(ctx, first, offer.ID, "uncertain"))
	results := make(chan bool, 2)
	for range 2 {
		wg.Go(func() {
			ok, err := s.RetryUncertain(ctx, offer.ID, 1)
			if err != nil {
				t.Error(err)
			}
			results <- ok
		})
	}
	wg.Wait()
	if (<-results) == (<-results) {
		t.Fatal("expected exactly one retry")
	}
	deadline = time.Now().Add(10 * time.Second)
	var retried json.RawMessage
	for retried == nil && time.Now().Before(deadline) {
		retried, err = s.OfferForJournal(ctx, first, journal)
		must(err)
		if retried == nil {
			time.Sleep(50 * time.Millisecond)
		}
	}
	var next struct {
		ID      string `json:"delivery_id"`
		Attempt int    `json:"attempt"`
	}
	must(json.Unmarshal(retried, &next))
	if next.ID != offer.ID || next.Attempt != 2 {
		t.Fatal(next)
	}
	if s.Confirm(ctx, first, offer.ID, "delivered") == nil {
		t.Fatal("stale confirmation accepted")
	}
	must(s.ConfirmAttempt(ctx, first, offer.ID, "queued", 2))
	must(s.ConfirmAttempt(ctx, first, offer.ID, "delivered", 2))
	must(s.ConfirmAttempt(ctx, first, offer.ID, "delivered", 2))
	_, err = s.Save(ctx, first, Send{ID: uuid.NewString(), Parent: original.ID, Body: "answer"})
	must(err)
	future := *s
	future.now = func() time.Time { return time.Now().Add(24 * time.Hour) }
	must(future.Expire(ctx))
	var count int
	must(db.QueryRow("SELECT count(*) FROM deliveries WHERE state='expired'").Scan(&count))
	if count != 3 {
		t.Fatal(count)
	}

	cancelID := uuid.NewString()
	_, err = s.Save(ctx, first, Parse(cancelID, "", "@"+name2+" @db test"))
	must(err)
	n, err := s.CancelPending(ctx, other, cancelID)
	must(err)
	if n != 0 {
		t.Fatal("cancelled another author's message")
	}
	n, err = s.CancelPending(ctx, "", cancelID)
	must(err)
	if n != 2 {
		t.Fatal(n)
	}
	n, err = s.CancelPending(ctx, "", cancelID)
	must(err)
	if n != 0 {
		t.Fatal(n)
	}
	exec("UPDATE bindings SET online_until=NULL")
	team := Parse(uuid.NewString(), "", "@team hello")
	for range 2 {
		result, err := s.Save(ctx, "", team)
		must(err)
		if !result.NoRecipients {
			t.Fatal("missing empty team result")
		}
	}
	send := func(author AgentID, parent, body string) string {
		id := uuid.NewString()
		_, err := s.Save(ctx, author, Parse(id, parent, body))
		must(err)
		return id
	}
	state := func(id string) string {
		var result string
		must(db.QueryRow("SELECT state FROM deliveries WHERE message_id=$1", id).Scan(&result))
		return result
	}
	root := send(first, "", "@db question")
	reply := send(other, root, "@api follow-up")
	nested := send("", reply, "@db nested")
	neighbor := send("", "", "@db unrelated")
	protected := map[string]string{}
	for _, status := range []string{"queued", "uncertain", "delivered", "pending"} {
		id := send(other, root, "@db protected")
		_, err = db.Exec("UPDATE deliveries SET state=$1,offered_at=now() WHERE message_id=$2", status, id)
		must(err)
		protected[id] = status
	}
	request := uuid.NewString()
	resolve := func(id, req string, want int64) {
		n, err := s.ResolveThread(ctx, id, req)
		must(err)
		if n != want {
			t.Fatalf("cancelled %d want %d", n, want)
		}
	}
	resolve(root, request, 3)
	late := send(first, nested, "@db later")
	resolve(root, request, 3)
	if _, err = s.ResolveThread(ctx, neighbor, request); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	if state(late) != "pending" || state(neighbor) != "pending" {
		t.Fatal("cancellation leaked")
	}
	for _, id := range []string{root, reply, nested} {
		if state(id) != "cancelled" {
			t.Fatal(id)
		}
	}
	for id, want := range protected {
		if state(id) != want {
			t.Fatal(id)
		}
	}
	resolve(neighbor, uuid.NewString(), 1)
	for range 10 {
		binding := AgentID(uuid.NewString())
		name, err := s.Register(ctx, binding, "claude-race", "", false)
		must(err)
		id := send("", "", "@"+name+" race")
		_, err = db.Exec("UPDATE deliveries SET ready=true WHERE message_id=$1", id)
		must(err)
		start := make(chan struct{})
		var offered json.RawMessage
		var count int64
		var offerErr, resolveErr error
		wg.Go(func() { <-start; offered, offerErr = s.Offer(ctx, binding) })
		wg.Go(func() { <-start; count, resolveErr = s.ResolveThread(ctx, id, uuid.NewString()) })
		close(start)
		wg.Wait()
		must(offerErr)
		must(resolveErr)
		if offered == nil {
			if count != 1 || state(id) != "cancelled" {
				t.Fatal("missing cancellation")
			}
			_, err = s.Register(ctx, binding, name, "", false)
			must(err)
			again, err := s.Offer(ctx, binding)
			must(err)
			if again != nil {
				t.Fatal("cancelled delivery reappeared")
			}
		} else if count != 0 || state(id) != "pending" {
			t.Fatal("offered delivery cancelled")
		}
	}
}
