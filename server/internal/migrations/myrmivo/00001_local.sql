-- +goose Up
CREATE TABLE owners(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), local_owner boolean UNIQUE NOT NULL CHECK(local_owner));
CREATE TABLE workspaces(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid UNIQUE NOT NULL REFERENCES owners);
CREATE TABLE channels(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL REFERENCES workspaces, name text NOT NULL, UNIQUE(workspace_id,name));
CREATE TABLE bindings(id uuid PRIMARY KEY, name text UNIQUE NOT NULL, description text NOT NULL, online_until timestamptz, busy boolean NOT NULL DEFAULT false);
CREATE TABLE messages(
 id uuid PRIMARY KEY, seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
 channel_id uuid NOT NULL REFERENCES channels, author uuid REFERENCES bindings,
 body text NOT NULL CHECK(length(body)>0), request jsonb NOT NULL,
 reply_to_message_id uuid REFERENCES messages, thread_id uuid REFERENCES messages,
 personal uuid[] NOT NULL, unknown_names text[] NOT NULL, created_at timestamptz NOT NULL,
 CHECK ((reply_to_message_id IS NULL)=(thread_id IS NULL))
);
CREATE INDEX messages_thread ON messages(thread_id,seq);
CREATE TABLE deliveries(
 id uuid PRIMARY KEY, message_id uuid NOT NULL REFERENCES messages,
 binding_id uuid NOT NULL REFERENCES bindings, state text NOT NULL,
 expires_at timestamptz NOT NULL, UNIQUE(message_id,binding_id)
);
