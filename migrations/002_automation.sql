-- ==============================================
-- מרכז האוטומציות - תוספות בלבד (ללא מחיקת נתונים)
-- ==============================================

-- מקורות כפולים (נוצרו מהרצות חוזרות של 001): משביתים עותקים, לא מוחקים (יש מפתחות זרים)
UPDATE news_sources s SET is_active = false, updated_at = NOW()
 WHERE s.is_active
   AND s.id <> (SELECT MIN(id) FROM news_sources s2 WHERE s2.url = s.url AND s2.is_active);
CREATE UNIQUE INDEX IF NOT EXISTS ux_news_sources_url_active ON news_sources(url) WHERE is_active;

-- המקור הראשי
INSERT INTO news_sources (name, url, source_type, scan_interval_minutes, config)
SELECT 'חדשות מודיעין עילית', 'https://hadashot-modiinillit.co.il/', 'hadashot', 5,
       '{"articlePathRegex":"^/a/[^/]+/?$"}'::jsonb
 WHERE NOT EXISTS (SELECT 1 FROM news_sources WHERE url = 'https://hadashot-modiinillit.co.il/');

-- מעקב אחרי עדכוני ידיעות
ALTER TABLE articles ADD COLUMN IF NOT EXISTS last_checked_at TIMESTAMPTZ;
ALTER TABLE articles ADD COLUMN IF NOT EXISTS content_updated_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_articles_content_hash ON articles(content_hash);
CREATE INDEX IF NOT EXISTS idx_articles_quality ON articles(content_quality);

-- משימות אוטומציה
CREATE TABLE IF NOT EXISTS automation_tasks (
  name TEXT PRIMARY KEY,
  description TEXT,
  enabled BOOLEAN NOT NULL DEFAULT true,
  interval_seconds INTEGER NOT NULL CHECK (interval_seconds >= 30),
  next_run_at TIMESTAMPTZ,
  last_started_at TIMESTAMPTZ,
  last_finished_at TIMESTAMPTZ,
  last_status TEXT,
  last_error TEXT,
  last_duration_ms INTEGER,
  run_count INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- היסטוריית הרצות
CREATE TABLE IF NOT EXISTS automation_runs (
  id BIGSERIAL PRIMARY KEY,
  task_name TEXT NOT NULL,
  trigger TEXT NOT NULL DEFAULT 'schedule',   -- schedule | manual | recovery
  attempt INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,                        -- ok | error | timeout | skipped
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  duration_ms INTEGER,
  result JSONB,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_automation_runs_task ON automation_runs(task_name, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_automation_runs_started ON automation_runs(started_at DESC);

-- תור קבצי שמע לימות המשיח
CREATE TABLE IF NOT EXISTS audio_publish_queue (
  id BIGSERIAL PRIMARY KEY,
  article_id UUID REFERENCES articles(id),
  folder_key TEXT NOT NULL,                    -- news | archive:<קטגוריה>
  remote_path TEXT NOT NULL,                   -- ivr2:/1/819...wav
  local_path TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',      -- pending | uploaded | failed | pruned
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ DEFAULT NOW(),
  last_error TEXT,
  uploaded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (remote_path)
);
CREATE INDEX IF NOT EXISTS idx_apq_status ON audio_publish_queue(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_apq_folder ON audio_publish_queue(folder_key, status);

-- מצב מערכת (פתיח שעה, מונה הפעלות וכו')
CREATE TABLE IF NOT EXISTS automation_state (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
