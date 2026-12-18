-- +goose Up
ALTER TABLE bindings ADD COLUMN archived boolean NOT NULL DEFAULT false;
ALTER TABLE bindings ADD COLUMN desktop boolean NOT NULL DEFAULT false;
UPDATE bindings SET desktop=true WHERE description LIKE 'Codex Desktop%' OR description LIKE 'Claude Desktop%';
ALTER TABLE messages ADD COLUMN archived_names text[] NOT NULL DEFAULT '{}';
ALTER TABLE bindings ADD CONSTRAINT archive_offline CHECK (NOT archived OR online_until IS NULL);

-- Serialize the transition with registration, heartbeat and the delivery row
-- claimed by Offer. A team recipient explicitly named is a personal recipient.
-- +goose StatementBegin
CREATE FUNCTION cancel_on_disconnect() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.archived OR NEW.online_until IS NULL OR OLD.online_until <= now() THEN
   UPDATE deliveries d SET state='cancelled' FROM messages m
   WHERE d.binding_id=NEW.id AND d.message_id=m.id
     AND d.state='pending' AND d.offered_at IS NULL
     AND (NEW.archived OR (m.request->>'team'='true' AND NOT NEW.id=ANY(m.personal)));
 END IF;
 RETURN NEW;
END $$;
-- +goose StatementEnd
CREATE TRIGGER cancel_on_disconnect AFTER UPDATE OF online_until,archived ON bindings
 FOR EACH ROW EXECUTE FUNCTION cancel_on_disconnect();

-- Include previously disconnected bindings during an upgrade.
UPDATE bindings SET online_until=NULL WHERE online_until IS NULL OR online_until<=now();
