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
	exec("INSERT INTO bindings(id,name,description,online_until,family) VALUES(gen_random_uuid(),'api','one',now()+interval '1 hour','codex'),(gen_random_uuid(),'db','two',NULL,'claude')")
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
	if _, err = s.Register(ctx, first, "claude-api", "wrong family", false); err == nil {
		t.Fatal("cross-client registration replaced a binding")
	}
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
	checkDescription := func(want string) {
		var value string
		must(db.QueryRow("SELECT coalesce(owner_description,description) FROM bindings WHERE id=$1", first).Scan(&value))
		if value != want {
			t.Fatalf("description %q, want %q", value, want)
		}
	}
	custom := "API orders"
	must(s.SetDescription(ctx, "@"+name, &custom))
	_, err = s.Register(ctx, first, "codex-different", "checkout", false)
	must(err)
	checkDescription(custom)
	hidden := ""
	must(s.SetDescription(ctx, name, &hidden))
	checkDescription("")
	must(s.SetDescription(ctx, name, nil))
	checkDescription("checkout")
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
	t.Run("agent identity is one-time, owner wins and aliases stay bound", func(t *testing.T) {
		id := AgentID(uuid.NewString())
		old, err := s.RegisterTitle(ctx, id, "codex-shop-session", "Codex", false, "Checkout UI", "shop", false)
		must(err)
		n, err := s.ClaimIdentity(ctx, id, "checkout-ui")
		must(err)
		if n != "codex-shop-checkout-ui" {
			t.Fatal(n)
		}
		fixed, err := s.ClaimIdentity(ctx, id, "other")
		must(err)
		if fixed != n {
			t.Fatal(fixed)
		}
		title := "My checkout"
		must(s.EditAgent(ctx, n, "checkout", &title))
		fixed, err = s.RegisterTitle(ctx, id, "codex-new", "Codex", false, "Renamed", "shop", false)
		must(err)
		if fixed != "checkout" {
			t.Fatal(fixed)
		}
		fixed, err = s.ClaimIdentity(ctx, id, "override")
		must(err)
		if fixed != "checkout" {
			t.Fatal(fixed)
		}
		if err = s.EditAgent(ctx, "checkout", "team", nil); err == nil {
			t.Fatal("reserved address")
		}
		if err = s.EditAgent(ctx, "checkout", "db", nil); !errors.Is(err, ErrAddress) {
			t.Fatal(err)
		}
		if _, err = s.Register(ctx, id, "claude-task", "", false); err == nil {
			t.Fatal("wrong client")
		}
		m := Parse(uuid.NewString(), "", "@"+old+" @"+n+" @checkout test")
		_, err = s.Save(ctx, "", m)
		must(err)
		var count int
		must(db.QueryRow("SELECT count(*) FROM deliveries WHERE message_id=$1 AND binding_id=$2", m.ID, id).Scan(&count))
		if count != 1 {
			t.Fatal(count)
		}
		var saved string
		must(db.QueryRow("SELECT owner_title FROM bindings WHERE id=$1", id).Scan(&saved))
		if saved != title {
			t.Fatal(saved)
		}
	})

}

func TestPairLimitPostgres(t *testing.T) {
	if os.Getenv("MYRMIVO_TEST_DB") != "isolated" {
		t.Skip("requires disposable postgres")
	}
	ctx := t.Context()
	db, err := sql.Open("pgx", "")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(err)
	defer db.Close()
	must(migrations.Apply(ctx, db))
	s, err := New(db)
	must(err)
	base := time.Now().UTC().Truncate(time.Second)
	s.now = func() time.Time { return base }
	a, b, c := AgentID(uuid.NewString()), AgentID(uuid.NewString()), AgentID(uuid.NewString())
	an, err := s.Register(ctx, a, "codex-limit", "", false)
	must(err)
	bn, err := s.Register(ctx, b, "claude-limit", "", false)
	must(err)
	cn, err := s.Register(ctx, c, "claude-free", "", false)
	must(err)
	save := func(id AgentID, in Send) Receipt { t.Helper(); r, err := s.Save(ctx, id, in); must(err); return r }
	first := Parse(uuid.NewString(), "", "@"+bn+" start")
	save(a, first)
	save(a, first)
	for i := 1; i < 19; i++ {
		if i%2 == 1 {
			save(b, Parse(uuid.NewString(), first.ID, "@"+an+" answer"))
		} else {
			save(a, Parse(uuid.NewString(), "", "@"+bn+" question"))
		}
	}
	results := make(chan Receipt, 2)
	var wg sync.WaitGroup
	for range 2 {
		wg.Go(func() {
			r, err := s.Save(ctx, a, Parse(uuid.NewString(), "", "@"+bn+" last"))
			if err != nil {
				t.Error(err)
			}
			results <- r
		})
	}
	wg.Wait()
	if len((<-results).Blocked)+len((<-results).Blocked) != 1 {
		t.Fatal("concurrent limit")
	}
	save("", Parse(uuid.NewString(), "", "@"+cn+" unrelated"))
	mixed := Parse(uuid.NewString(), "", "@team @"+bn+" @"+cn+" @missing group")
	r := save(a, mixed)
	if len(r.Blocked) != 1 || r.Blocked[0] != bn || len(r.Unknown) != 1 {
		t.Fatal(r)
	}
	var blocked, pending int
	must(db.QueryRow("SELECT count(*) FILTER(WHERE binding_id=$2 AND state='loop_blocked' AND NOT ready),count(*) FILTER(WHERE binding_id=$3 AND state='pending') FROM deliveries WHERE message_id=$1", mixed.ID, b, c).Scan(&blocked, &pending))
	if blocked != 1 || pending != 1 {
		t.Fatal(blocked, pending)
	}
	restored, err := New(db)
	must(err)
	restored.now = s.now
	s = restored
	if len(save(b, Parse(uuid.NewString(), "", "@"+an+" reverse")).Blocked) != 1 {
		t.Fatal("restart or reverse bypass")
	}
	base = base.Add(10 * time.Minute)
	if len(save(b, Parse(uuid.NewString(), "", "@"+an+" after expiry")).Blocked) != 0 {
		t.Fatal("expired limit")
	}
	for range 19 {
		save(b, Parse(uuid.NewString(), "", "@"+an+" more"))
	}
	if len(save(a, Parse(uuid.NewString(), "", "@"+bn+" capped")).Blocked) != 1 {
		t.Fatal("second limit")
	}
	save("", Parse(uuid.NewString(), "", "@"+bn+" continue"))
	if len(save(a, Parse(uuid.NewString(), "", "@"+bn+" reset")).Blocked) != 0 {
		t.Fatal("owner reset")
	}
	if len(save(a, mixed).Blocked) != 1 {
		t.Fatal("replayed blocked message changed")
	}
}

func TestArchiveAndDisconnect(t *testing.T) {
	if os.Getenv("MYRMIVO_TEST_DB") != "isolated" {
		t.Skip("requires disposable postgres")
	}
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	db, err := sql.Open("pgx", "")
	must(err)
	defer db.Close()
	must(migrations.Apply(ctx, db))
	s, err := New(db)
	must(err)
	id := AgentID(uuid.NewString())
	register := func() { _, err := s.Register(ctx, id, "claude-sleep", "Claude Desktop", true); must(err) }
	register()
	send := func(body string) Send {
		m := Parse(uuid.NewString(), "", body)
		_, err := s.Save(ctx, "", m)
		must(err)
		return m
	}
	check := func(m Send, want string) {
		t.Helper()
		var state string
		must(db.QueryRow("SELECT coalesce(max(state),'none') FROM deliveries WHERE message_id=$1 AND binding_id=$2", m.ID, id).Scan(&state))
		if state != want {
			t.Fatalf("%s: %s want %s", m.Body, state, want)
		}
	}
	update := func(set string) { _, err := db.Exec("UPDATE bindings SET "+set+" WHERE id=$1", id); must(err) }
	group := send("@team group")
	personal := send("@team @claude-sleep explicit")
	offered := send("@team offered")
	_, err = db.Exec("UPDATE deliveries SET offered_at=now() WHERE message_id=$1 AND binding_id=$2", offered.ID, id)
	must(err)
	update("online_until=NULL")
	check(group, "cancelled")
	check(personal, "pending")
	check(offered, "pending")
	check(send("@team while offline"), "none")
	direct := send("@claude-sleep waiting")
	check(direct, "pending")
	register()
	lost := send("@team lease")
	update("online_until=now()-interval '1 minute'")
	register()
	check(lost, "cancelled")
	update("archived=true,online_until=NULL")
	check(direct, "cancelled")
	check(personal, "cancelled")
	check(offered, "pending")
	if _, err = s.Register(ctx, id, "claude-sleep", "Claude Desktop", false); err == nil {
		t.Fatal("archived session registered")
	}
	blocked := Parse(uuid.NewString(), "", "@claude-sleep archived")
	for i := 0; i < 2; i++ {
		r, err := s.Save(ctx, "", blocked)
		must(err)
		if len(r.Archived) != 1 || r.Archived[0] != "claude-sleep" || !r.NoRecipients {
			t.Fatal(r)
		}
		check(blocked, "none")
		if i == 0 {
			update("archived=false")
			register()
		}
	}
	check(direct, "cancelled")
	check(send("@claude-sleep new"), "pending")
}
