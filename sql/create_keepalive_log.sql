-- ============================================================================
-- KEEPALIVE LOG TABLE
-- Run this in whichever Supabase project you designate as your status tracker.
-- Set that project's URL and anon key as STATUS_SUPABASE_URL and
-- STATUS_SUPABASE_ANON_KEY in your GitHub Secrets.
-- ============================================================================

CREATE TABLE IF NOT EXISTS keepalive_log (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id      TEXT NOT NULL,
  project_name TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('ok', 'ok-fallback', 'failed')),
  duration_ms INTEGER,
  attempts    INTEGER DEFAULT 1,
  error_message TEXT,
  pinged_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Index for quick lookups by project and time
CREATE INDEX idx_keepalive_project_time
  ON keepalive_log (project_name, pinged_at DESC);

-- Index for finding failures fast
CREATE INDEX idx_keepalive_failures
  ON keepalive_log (status) WHERE status = 'failed';

-- RLS: allow inserts from anon key (the keepalive script)
ALTER TABLE keepalive_log ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Allow anon inserts"
  ON keepalive_log
  FOR INSERT
  TO anon
  WITH CHECK (true);

CREATE POLICY "Allow anon reads"
  ON keepalive_log
  FOR SELECT
  TO anon
  USING (true);

-- View for quick status dashboard
CREATE OR REPLACE VIEW keepalive_latest AS
SELECT DISTINCT ON (project_name)
  project_name,
  status,
  duration_ms,
  attempts,
  error_message,
  pinged_at,
  run_id
FROM keepalive_log
ORDER BY project_name, pinged_at DESC;

-- View for failure history (last 30 days)
CREATE OR REPLACE VIEW keepalive_failures AS
SELECT *
FROM keepalive_log
WHERE status = 'failed'
  AND pinged_at > NOW() - INTERVAL '30 days'
ORDER BY pinged_at DESC;
