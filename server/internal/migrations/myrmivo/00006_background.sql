-- +goose Up
ALTER TABLE bindings ADD COLUMN background boolean NOT NULL DEFAULT false;
