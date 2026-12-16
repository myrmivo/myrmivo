-- +goose Up
CREATE TABLE thread_resolutions (
 request_id uuid PRIMARY KEY,
 root_id uuid NOT NULL REFERENCES messages,
 cancelled bigint NOT NULL CHECK (cancelled >= 0)
);
