-- +goose Up
ALTER TABLE deliveries ADD COLUMN offer_journal uuid;
