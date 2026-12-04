-- ==============================================
-- מודיעין עילית אונליין - סכמת מסד נתונים
-- ==============================================

-- הפעלת תוספי PostgreSQL
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- =========== מקורות חדשות ===========
CREATE TABLE IF NOT EXISTS news_sources (
  id SERIAL PRIMARY KEY,
  name VARCHAR(200) NOT NULL,
  url TEXT NOT NULL,
  rss_url TEXT,
  sitemap_url TEXT,
  source_type VARCHAR(50) DEFAULT 'web', -- web, rss, api
  is_active BOOLEAN DEFAULT true,
  scan_interval_minutes INTEGER DEFAULT 10,
  last_scanned_at TIMESTAMPTZ,
  last_success_at TIMESTAMPTZ,
  total_articles INTEGER DEFAULT 0,
  success_rate DECIMAL(5,2) DEFAULT 0,
  error_count INTEGER DEFAULT 0,
  last_error TEXT,
  config JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- =========== ידיעות ===========
CREATE TABLE IF NOT EXISTS articles (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  source_id INTEGER REFERENCES news_sources(id),
  
  -- תוכן
  title TEXT NOT NULL,
  content TEXT,
  summary TEXT,
  summary_for_tts TEXT, -- תקציר מותאם להקראה
  
  -- מטא-דאטה
  original_url TEXT,
  url_hash VARCHAR(64), -- SHA256 של ה-URL המנורמל
  content_hash VARCHAR(64), -- לזיהוי כפילויות לפי תוכן
  source_name VARCHAR(200),
  author VARCHAR(200),
  
  -- קטגוריזציה
  category VARCHAR(100),
  neighborhood VARCHAR(100), -- שכונה
  tags TEXT[],
  
  -- זמנים
  published_at TIMESTAMPTZ,
  published_date DATE,
  ingested_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  
  -- תמונה
  image_url TEXT,
  
  -- סטטוס
  content_quality VARCHAR(20) DEFAULT 'partial', -- full, partial, title_only
  is_emergency BOOLEAN DEFAULT false,
  is_deleted BOOLEAN DEFAULT false,
  
  -- שמע
  audio_file_path TEXT,
  audio_intro_path TEXT, -- נתיב פתיח השעה (דינמי)
  audio_created_at TIMESTAMPTZ,
  audio_duration_seconds INTEGER,
  
  -- סטטיסטיקות
  listen_count INTEGER DEFAULT 0,
  favorite_count INTEGER DEFAULT 0,
  
  -- כפילויות
  duplicate_of UUID REFERENCES articles(id),
  source_urls TEXT[] DEFAULT '{}', -- כתובות ממקורות שונים
  
  UNIQUE(url_hash)
);

-- אינדקסים לביצועים
CREATE INDEX IF NOT EXISTS idx_articles_published_at ON articles(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_articles_source ON articles(source_id);
CREATE INDEX IF NOT EXISTS idx_articles_category ON articles(category);
CREATE INDEX IF NOT EXISTS idx_articles_neighborhood ON articles(neighborhood);
CREATE INDEX IF NOT EXISTS idx_articles_emergency ON articles(is_emergency) WHERE is_emergency = true;
CREATE INDEX IF NOT EXISTS idx_articles_date ON articles(published_date DESC);
CREATE INDEX IF NOT EXISTS idx_articles_deleted ON articles(is_deleted) WHERE is_deleted = false;
CREATE INDEX IF NOT EXISTS idx_articles_title_trgm ON articles USING gin(title gin_trgm_ops);

-- =========== ארכיון ייבוא ===========
CREATE TABLE IF NOT EXISTS import_sessions (
  id SERIAL PRIMARY KEY,
  source_id INTEGER REFERENCES news_sources(id),
  started_at TIMESTAMPTZ DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  status VARCHAR(20) DEFAULT 'running', -- running, completed, failed, paused
  
  -- סטטיסטיקות
  urls_found INTEGER DEFAULT 0,
  articles_imported INTEGER DEFAULT 0,
  articles_full INTEGER DEFAULT 0,
  articles_partial INTEGER DEFAULT 0,
  articles_failed INTEGER DEFAULT 0,
  duplicates_found INTEGER DEFAULT 0,
  
  -- נקודת המשך
  last_url_processed TEXT,
  last_page INTEGER DEFAULT 0,
  checkpoint JSONB DEFAULT '{}',
  
  error_log TEXT,
  notes TEXT
);

-- =========== המאזינים ===========
CREATE TABLE IF NOT EXISTS listeners (
  id SERIAL PRIMARY KEY,
  phone_number VARCHAR(20) UNIQUE NOT NULL,
  last_listened_at TIMESTAMPTZ,
  last_article_id UUID REFERENCES articles(id),
  listen_count INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- =========== היסטוריית האזנה ===========
CREATE TABLE IF NOT EXISTS listen_history (
  id SERIAL PRIMARY KEY,
  listener_id INTEGER REFERENCES listeners(id),
  article_id UUID REFERENCES articles(id),
  listened_at TIMESTAMPTZ DEFAULT NOW(),
  completed BOOLEAN DEFAULT false,
  duration_seconds INTEGER
);

-- =========== מועדפים ===========
CREATE TABLE IF NOT EXISTS favorites (
  id SERIAL PRIMARY KEY,
  listener_id INTEGER REFERENCES listeners(id),
  article_id UUID REFERENCES articles(id),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(listener_id, article_id)
);

-- =========== הודעות חירום ===========
CREATE TABLE IF NOT EXISTS emergency_messages (
  id SERIAL PRIMARY KEY,
  title VARCHAR(500) NOT NULL,
  content TEXT,
  audio_path TEXT,
  priority INTEGER DEFAULT 1,
  is_active BOOLEAN DEFAULT true,
  starts_at TIMESTAMPTZ DEFAULT NOW(),
  ends_at TIMESTAMPTZ,
  created_by VARCHAR(100),
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- =========== הודעות מתוזמנות ===========
CREATE TABLE IF NOT EXISTS scheduled_messages (
  id SERIAL PRIMARY KEY,
  title VARCHAR(500) NOT NULL,
  content TEXT,
  audio_path TEXT,
  schedule_type VARCHAR(20) DEFAULT 'once', -- once, daily, weekly
  scheduled_at TIMESTAMPTZ,
  cron_expression VARCHAR(100),
  is_active BOOLEAN DEFAULT true,
  plays_count INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- =========== לוג מערכת ===========
CREATE TABLE IF NOT EXISTS system_logs (
  id SERIAL PRIMARY KEY,
  level VARCHAR(20) NOT NULL, -- info, warn, error
  category VARCHAR(50), -- scrape, audio, yemot, admin, listen
  message TEXT NOT NULL,
  details JSONB,
  source_id INTEGER,
  article_id UUID,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_logs_created ON system_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_logs_level ON system_logs(level);

-- =========== סטטיסטיקות ===========
CREATE TABLE IF NOT EXISTS daily_stats (
  id SERIAL PRIMARY KEY,
  stat_date DATE UNIQUE NOT NULL,
  total_listens INTEGER DEFAULT 0,
  unique_listeners INTEGER DEFAULT 0,
  new_articles INTEGER DEFAULT 0,
  popular_article_id UUID,
  peak_hour INTEGER,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- =========== הקלטות למנהל ===========
CREATE TABLE IF NOT EXISTS admin_recordings (
  id SERIAL PRIMARY KEY,
  phone_number VARCHAR(20),
  audio_path TEXT NOT NULL,
  duration_seconds INTEGER,
  listened BOOLEAN DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- =========== הגדרות מערכת ===========
CREATE TABLE IF NOT EXISTS system_settings (
  key VARCHAR(100) PRIMARY KEY,
  value TEXT,
  description TEXT,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ערכי ברירת מחדל
INSERT INTO system_settings (key, value, description) VALUES
  ('intro_text', 'מודיעין עילית אונליין', 'טקסט פתיח'),
  ('news_per_edition', '10', 'ידיעות למהדורה'),
  ('audio_speed', '1.0', 'מהירות הקראה'),
  ('archive_days', '365', 'ימי שמירה בארכיון'),
  ('emergency_prefix', 'true', 'הקדמת הודעות חירום'),
  ('last_edition_created', '', 'זמן המהדורה האחרונה')
ON CONFLICT (key) DO NOTHING;

-- =========== מקורות ברירת מחדל ===========
INSERT INTO news_sources (name, url, rss_url, source_type, scan_interval_minutes) VALUES
  ('הכל בעיר מודיעין עילית', 'https://www.hakolbair.com/', NULL, 'web', 5),
  ('עיריית מודיעין עילית', 'https://www.modil.org.il/news/', NULL, 'web', 15),
  ('אמס - מודיעין עילית', 'https://www.emess.co.il/tags/1933', NULL, 'web', 10),
  ('JDN מדור מודיעין עילית', 'https://www.jdn.co.il/category/municipal/מודיעין-עילית/', NULL, 'web', 10),
  ('המחדש - מודיעין עילית', 'https://hm-news.co.il/tag/מודיעין-עילית/', NULL, 'web', 10),
  ('כל רגע - מודיעין עילית', 'https://www.kore.co.il/tags/127146', NULL, 'web', 10),
  ('ארכיון עיריית מודיעין עילית', 'https://www.modil.org.il/news/archive/', NULL, 'web', 60),
  ('JDN תגית מודיעין עילית', 'https://www.jdn.co.il/tag/מודיעין-עילית/', NULL, 'web', 10)
ON CONFLICT DO NOTHING;
