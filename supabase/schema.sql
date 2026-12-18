-- MyBot Supabase Database Schema
-- Run this in Supabase Dashboard -> SQL Editor (or let the server auto-apply it
-- on boot by providing DATABASE_URL in your .env file).

CREATE TABLE IF NOT EXISTS mybot_bots (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  section TEXT,
  data JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mybot_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  section TEXT,
  data JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mybot_messages (
  thread_id TEXT NOT NULL,
  id TEXT NOT NULL,
  at BIGINT NOT NULL,
  role TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT,
  data JSONB NOT NULL,
  PRIMARY KEY (thread_id, id)
);

CREATE INDEX IF NOT EXISTS mybot_messages_thread_at_idx
  ON mybot_messages (thread_id, at);

CREATE TABLE IF NOT EXISTS mybot_thread_state (
  thread_id TEXT PRIMARY KEY,
  active_leaf_id TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mybot_deals (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  company TEXT NOT NULL,
  stage TEXT,
  sector TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mybot_deal_documents (
  deal_id TEXT NOT NULL,
  id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime TEXT,
  bytes BIGINT NOT NULL DEFAULT 0,
  storage_path TEXT,
  extracted_text TEXT,
  data JSONB NOT NULL,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (deal_id, id)
);

CREATE TABLE IF NOT EXISTS mybot_audit_logs (
  id TEXT PRIMARY KEY,
  timestamp TIMESTAMPTZ NOT NULL,
  bot_id TEXT NOT NULL,
  bot_name TEXT NOT NULL,
  deal_id TEXT,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  user_approval TEXT NOT NULL,
  status TEXT NOT NULL,
  metadata JSONB
);

CREATE INDEX IF NOT EXISTS mybot_audit_logs_timestamp_idx
  ON mybot_audit_logs (timestamp DESC);

CREATE INDEX IF NOT EXISTS mybot_audit_logs_deal_idx
  ON mybot_audit_logs (deal_id);

-- Security: enable Row Level Security on every table so the public PostgREST
-- schema never leaks workspace, deal, or audit records via the anon key.
-- The MyBot server connects with SUPABASE_SERVICE_ROLE_KEY, which bypasses RLS.
ALTER TABLE mybot_bots ENABLE ROW LEVEL SECURITY;
ALTER TABLE mybot_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE mybot_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE mybot_thread_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE mybot_deals ENABLE ROW LEVEL SECURITY;
ALTER TABLE mybot_deal_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE mybot_audit_logs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE mybot_bots, mybot_groups, mybot_messages, mybot_thread_state, mybot_deals, mybot_deal_documents, mybot_audit_logs FROM anon, authenticated;
GRANT USAGE ON SCHEMA public TO service_role;
GRANT ALL PRIVILEGES ON TABLE mybot_bots, mybot_groups, mybot_messages, mybot_thread_state, mybot_deals, mybot_deal_documents, mybot_audit_logs TO service_role;
