-- +goose Up
ALTER TABLE bindings ADD COLUMN family text, ADD COLUMN title text NOT NULL DEFAULT '',
 ADD COLUMN owner_title text, ADD COLUMN custom_name boolean NOT NULL DEFAULT false;
UPDATE bindings SET family=split_part(name,'-',1);
ALTER TABLE bindings ALTER COLUMN family SET NOT NULL;
CREATE TABLE address_history(name text PRIMARY KEY, binding_id uuid NOT NULL REFERENCES bindings(id) ON DELETE CASCADE);
ALTER TABLE bindings ADD COLUMN project_slug text NOT NULL DEFAULT '';
