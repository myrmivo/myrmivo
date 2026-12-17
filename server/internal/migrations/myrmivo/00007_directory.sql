-- +goose Up
-- NULL follows the connector. An empty string explicitly hides the description.
ALTER TABLE bindings ADD COLUMN owner_description text;
CREATE INDEX messages_recent ON messages(channel_id,created_at);
