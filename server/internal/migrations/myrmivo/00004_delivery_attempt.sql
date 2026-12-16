-- +goose Up
ALTER TABLE deliveries ADD COLUMN attempt integer NOT NULL DEFAULT 1 CHECK(attempt>0);
