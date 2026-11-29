-- Quiz Arena: isolated drafts, sessions, and received answers.
-- Existing bot tables and records are not modified.
CREATE TABLE IF NOT EXISTS quiz_arena_drafts (
  admin_id INTEGER PRIMARY KEY,
  step TEXT NOT NULL,
  target_user_id INTEGER,
  question TEXT,
  duration_seconds INTEGER,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS quiz_arena_sessions (
  id TEXT PRIMARY KEY,
  admin_id INTEGER NOT NULL,
  target_user_id INTEGER NOT NULL,
  question TEXT NOT NULL,
  duration_seconds INTEGER NOT NULL,
  status TEXT NOT NULL,
  started_at_ms INTEGER NOT NULL,
  deadline_at_ms INTEGER NOT NULL,
  finished_at_ms INTEGER,
  question_message_id INTEGER,
  response_count INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_quiz_arena_sessions_target_status
  ON quiz_arena_sessions(target_user_id, status, started_at_ms);

CREATE INDEX IF NOT EXISTS idx_quiz_arena_sessions_admin_status
  ON quiz_arena_sessions(admin_id, status);

CREATE UNIQUE INDEX IF NOT EXISTS idx_quiz_arena_one_running_per_admin
  ON quiz_arena_sessions(admin_id) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS quiz_arena_responses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  body TEXT NOT NULL,
  received_at_ms INTEGER NOT NULL,
  is_on_time INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_quiz_arena_responses_session_time
  ON quiz_arena_responses(session_id, received_at_ms);
