/**
 * תחזוקת מסד נתונים וארכיון - אף פעולה כאן לא מוחקת ידיעות או טבלאות.
 * (הניקוי היחיד: רשומות לוג ישנות לפי מדיניות שמירה, וקבצי שמע מקומיים שכבר הועלו.)
 */
const fs = require('fs');
const db = require('../db');
const logger = require('../logger');
const { cfg } = require('./publisher');
const { yemotClient } = require('../yemot/yemot-client');

const REQUIRED = {
  articles: ['id', 'title', 'content', 'original_url', 'url_hash', 'content_hash', 'category', 'published_at', 'published_date', 'content_quality', 'audio_file_path', 'last_checked_at'],
  news_sources: ['id', 'name', 'url', 'source_type', 'is_active', 'scan_interval_minutes', 'last_scanned_at'],
  system_logs: ['id', 'level', 'message', 'created_at'],
  system_settings: ['key', 'value'],
  automation_tasks: ['name', 'enabled', 'interval_seconds', 'next_run_at'],
  automation_runs: ['id', 'task_name', 'status', 'started_at'],
  audio_publish_queue: ['id', 'remote_path', 'status', 'attempts'],
  automation_state: ['key', 'value'],
  schema_migrations: ['name'],
};

async function setState(key, value) {
  await db.query(`INSERT INTO automation_state(key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW()`, [key, String(value)]);
}
async function getState(key) { return (await db.query('SELECT value FROM automation_state WHERE key=$1', [key])).rows[0]?.value ?? null; }

async function dbCheck() {
  const t0 = Date.now();
  const out = { connected: false, latencyMs: null, missingTables: [], missingColumns: [], articles: null, regression: false };
  // חיבור עם ניסיונות חוזרים (ניתוק זמני)
  let lastErr;
  for (const wait of [0, 1500, 4000]) {
    if (wait) await new Promise(r => setTimeout(r, wait));
    try { await db.query('SELECT 1'); out.connected = true; break; } catch (e) { lastErr = e; }
  }
  if (!out.connected) throw new Error(`אין חיבור למסד הנתונים: ${lastErr.message}`);
  out.latencyMs = Date.now() - t0;

  const cols = (await db.query(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema='public'`)).rows;
  const have = {};
  for (const r of cols) (have[r.table_name] ||= new Set()).add(r.column_name);
  for (const [t, list] of Object.entries(REQUIRED)) {
    if (!have[t]) { out.missingTables.push(t); continue; }
    for (const c of list) if (!have[t].has(c)) out.missingColumns.push(`${t}.${c}`);
  }
  if (out.missingTables.length || out.missingColumns.length) {
    throw new Error(`סכמה חסרה: טבלאות [${out.missingTables.join(', ')}] עמודות [${out.missingColumns.join(', ')}] - הרץ npm run migrate`);
  }

  // בדיקת שמירת נתונים: מספר הידיעות לא אמור לרדת בין בדיקות / אתחולים (אין מחיקה אוטומטית)
  const n = Number((await db.query('SELECT COUNT(*) AS n FROM articles')).rows[0].n);
  const prev = Number(await getState('last_known_article_count'));
  out.articles = n;
  if (Number.isFinite(prev) && prev > 0 && n < prev) {
    out.regression = true;
    await setState('article_count_regression', `${new Date().toISOString()}: ירידה מ-${prev} ל-${n}`);
    logger.db.error('maintenance', `זוהתה ירידה במספר הידיעות: ${prev} → ${n} (איבוד נתונים אפשרי!)`);
  } else {
    await setState('last_known_article_count', n);
  }
  out.migrations = (await db.query('SELECT COUNT(*)::int n FROM schema_migrations')).rows[0].n;
  if (out.regression) throw new Error(`מספר הידיעות ירד מ-${prev} ל-${n}`);
  return out;
}

async function duplicatesCheck() {
  const byContent = (await db.query(
    `SELECT COUNT(*)::int AS groups, COALESCE(SUM(c-1),0)::int AS extra FROM (
       SELECT COUNT(*) c FROM articles WHERE is_deleted=false AND content_hash IS NOT NULL AND length(COALESCE(content,'')) >= 100 GROUP BY content_hash HAVING COUNT(*)>1) t`)).rows[0];
  const byUrl = (await db.query(
    `SELECT COUNT(*)::int AS groups FROM (SELECT 1 FROM articles WHERE url_hash IS NOT NULL GROUP BY url_hash HAVING COUNT(*)>1) t`)).rows[0];
  const byTitle = (await db.query(
    `SELECT COUNT(*)::int AS groups FROM (SELECT 1 FROM articles WHERE is_deleted=false GROUP BY title, published_date HAVING COUNT(*)>1) t`)).rows[0];
  const dupSources = (await db.query(
    `SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM news_sources WHERE is_active GROUP BY url HAVING COUNT(*)>1) t`)).rows[0].n;
  const sample = (await db.query(
    `SELECT title, COUNT(*)::int n, MIN(published_date) AS day FROM articles WHERE is_deleted=false GROUP BY title, published_date HAVING COUNT(*)>1 ORDER BY n DESC LIMIT 5`)).rows;
  const res = { sameContentGroups: byContent.groups, sameContentExtraRows: byContent.extra, sameUrlGroups: byUrl.groups, sameTitleSameDayGroups: byTitle.groups, duplicateActiveSources: dupSources, sample };
  if (res.sameUrlGroups > 0) throw new Error(`נמצאו ${res.sameUrlGroups} קבוצות עם url_hash כפול (אמור להיות בלתי אפשרי - UNIQUE)`);
  return res;     // דיווח בלבד - לא מוחקים
}

async function archiveIntegrity() {
  const q = async sql => Number((await db.query(sql)).rows[0].n);
  const out = {
    total: await q('SELECT COUNT(*) n FROM articles'),
    full: await q(`SELECT COUNT(*) n FROM articles WHERE content_quality='full'`),
    partial: await q(`SELECT COUNT(*) n FROM articles WHERE content_quality='partial'`),
    titleOnly: await q(`SELECT COUNT(*) n FROM articles WHERE content_quality='title_only'`),
    missingPublishedAt: await q('SELECT COUNT(*) n FROM articles WHERE published_at IS NULL'),
    missingUrl: await q(`SELECT COUNT(*) n FROM articles WHERE original_url IS NULL OR original_url=''`),
    missingCategory: await q(`SELECT COUNT(*) n FROM articles WHERE category IS NULL`),
  };
  // תיקון בטוח: תאריך חסר נגזר מ-published_at (לא משנה שום דבר אחר)
  const fixed = await db.query(`UPDATE articles SET published_date = (published_at AT TIME ZONE 'Asia/Jerusalem')::date WHERE published_date IS NULL AND published_at IS NOT NULL`);
  out.fixedPublishedDate = fixed.rowCount;
  // שמע שהקובץ המקומי שלו אבד (דיסק זמני) - מסמנים לייצור מחדש (רק אם הקובץ עדיין ממתין להעלאה)
  const pend = (await db.query(`SELECT id, article_id, local_path FROM audio_publish_queue WHERE status='pending' LIMIT 500`)).rows;
  let lost = 0;
  for (const r of pend) if (!fs.existsSync(r.local_path)) { lost++; await db.query(`UPDATE articles SET audio_file_path=NULL WHERE id=$1`, [r.article_id]); await db.query(`DELETE FROM audio_publish_queue WHERE id=$1`, [r.id]); }
  out.pendingAudioFilesLost = lost;

  // השוואה לשלוחה בימות (אם מוגדר): קבצים שסומנו כהועלו אך חסרים בשלוחה → חוזרים לתור
  const c = cfg();
  if (c.enabled) {
    try {
      const files = await yemotClient.getDir(c.newsPath);
      const names = new Set((Array.isArray(files) ? files : []).map(f => typeof f === 'string' ? f : f.name || f.fileName).filter(Boolean));
      const recognised = [...names].some(n => /^\d{12}\.wav$/.test(n));
      if (recognised) {
        const up = (await db.query(`SELECT id, remote_path FROM audio_publish_queue WHERE folder_key='news' AND status='uploaded'`)).rows;
        const missing = up.filter(r => !names.has(r.remote_path.split('/').pop()));
        for (const m of missing) await db.query(`UPDATE audio_publish_queue SET status='pending', attempts=0, next_attempt_at=NOW(), last_error='חסר בשלוחה - מועלה מחדש' WHERE id=$1`, [m.id]);
        out.remoteMissingRequeued = missing.length;
      } else out.remoteCheck = 'לא ניתן לאמת (תשובת הרשימה לא זוהתה)';
    } catch (e) { out.remoteCheck = `נכשל: ${e.message}`; }
  }
  return out;
}

async function cleanupLogs() {
  const logDays = Number(process.env.LOG_RETENTION_DAYS || 30);
  const runDays = Number(process.env.RUN_RETENTION_DAYS || 60);
  const a = await db.query(`DELETE FROM system_logs WHERE created_at < NOW() - ($1 || ' days')::interval`, [String(logDays)]);
  const b = await db.query(`DELETE FROM automation_runs WHERE started_at < NOW() - ($1 || ' days')::interval AND status <> 'running'`, [String(runDays)]);
  // קבצי שמע מקומיים שכבר הועלו וישנים (הם ממילא בשלוחה; ניתן לייצר מחדש)
  const c = cfg();
  let files = 0;
  const old = (await db.query(
    `SELECT DISTINCT local_path FROM audio_publish_queue q WHERE status IN ('uploaded','pruned') AND uploaded_at < NOW() - ($1||' days')::interval
       AND NOT EXISTS (SELECT 1 FROM audio_publish_queue p WHERE p.local_path=q.local_path AND p.status IN ('pending','failed')) LIMIT 2000`, [String(c.localRetentionDays)])).rows;
  for (const r of old) { try { if (r.local_path.startsWith(c.publishDir) && fs.existsSync(r.local_path)) { fs.unlinkSync(r.local_path); files++; } } catch { /* ignore */ } }
  return { systemLogsDeleted: a.rowCount, runsDeleted: b.rowCount, localAudioFilesDeleted: files, retentionDays: { logs: logDays, runs: runDays, localAudio: c.localRetentionDays } };
}

module.exports = { dbCheck, duplicatesCheck, archiveIntegrity, cleanupLogs, REQUIRED, getState, setState };
