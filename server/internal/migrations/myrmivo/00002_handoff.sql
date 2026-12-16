-- +goose Up
ALTER TABLE deliveries ADD COLUMN ready boolean NOT NULL DEFAULT false;
ALTER TABLE deliveries ADD COLUMN offered_at timestamptz;
CREATE INDEX pending_by_binding ON deliveries(binding_id,expires_at) WHERE state='pending';
