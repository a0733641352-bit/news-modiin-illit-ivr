/**
 * מפרסם קבצי שמע לשלוחת "השמעת קבצים רגילה" בימות המשיח.
 *
 * מבנה (ללא שלוחת API ותפריט מיוחד - רק קבצים בתיקייה שהשלוחה מנגנת לפי סדר השמות):
 *   {YEMOT_NEWS_PATH}/000000000000.wav       פתיח: "מודיעין עילית אונליין, השעה: HH:MM" (מתחדש)
 *   {YEMOT_NEWS_PATH}/<10 ספרות>NN.wav        הידיעות האחרונות, החדשה ראשונה
 *   {YEMOT_ARCHIVE_PATH}/<מס' קטגוריה>/...    ארכיון מוכן מראש לפי קטגוריה, החדשה ראשונה
 * שם הקובץ = (9999999999 - זמן פרסום בשניות) ברוחב קבוע, כך שסדר השמות עולה = חדש לישן,
 * ושם הקובץ קבוע לכל ידיעה (אין שינוי שמות כשמגיעה ידיעה חדשה).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const momentTz = require('moment-timezone');
const db = require('../db');
const logger = require('../logger');
const { generateAudio, generateAISummary } = require('../audio/tts-engine');
const { yemotClient } = require('../yemot/yemot-client');
const { toTelephonyWav, wavDurationSeconds } = require('./wav');

const INTRO_NAME = '000000000000.wav';
const DEFAULT_FOLDERS = { 'חירום': 1, 'עירייה': 2, 'תחבורה': 3, 'קהילה': 4, 'שירותים': 5, 'נדל"ן': 6, 'כלכלה': 7, 'כללי': 8 };

function cfg() {
  let folders = DEFAULT_FOLDERS;
  try { if (process.env.YEMOT_ARCHIVE_CATEGORY_FOLDERS) folders = JSON.parse(process.env.YEMOT_ARCHIVE_CATEGORY_FOLDERS); } catch { /* ברירת מחדל */ }
  const audioDir = process.env.AUDIO_STORAGE_PATH || './audio_files';
  return {
    newsPath: (process.env.YEMOT_NEWS_PATH || 'ivr2:/1').replace(/\/+$/, ''),
    archivePath: (process.env.YEMOT_ARCHIVE_PATH || 'ivr2:/2').replace(/\/+$/, ''),
    archiveEnabled: process.env.YEMOT_ARCHIVE_ENABLED !== 'false',
    folders,
    newsKeep: Number(process.env.YEMOT_NEWS_KEEP || 15),
    archiveKeep: Number(process.env.YEMOT_ARCHIVE_KEEP || 60),      // 0 = לא למחוק קבצים מהשלוחה
    backfillDays: Number(process.env.AUDIO_BACKFILL_DAYS || 7),
    batch: Number(process.env.TTS_BATCH || 5),
    maxAttempts: Number(process.env.UPLOAD_MAX_ATTEMPTS || 6),
    introRefreshMin: Number(process.env.INTRO_REFRESH_MINUTES || 15),
    introMinGapMin: Number(process.env.INTRO_MIN_GAP_MINUTES || 5),
    maxChars: Number(process.env.TTS_MAX_CHARS || 900),
    useAiSummary: process.env.USE_AI_SUMMARY === 'true',
    publishDir: path.resolve(audioDir, 'yemot'),
    localRetentionDays: Number(process.env.AUDIO_LOCAL_RETENTION_DAYS || 14),
    enabled: process.env.YEMOT_UPLOAD_ENABLED ? process.env.YEMOT_UPLOAD_ENABLED !== 'false' : !!process.env.YEMOT_TOKEN,
  };
}

// ---------- שמות ----------
function remoteName(article) {
  const secs = Math.floor(new Date(article.published_at).getTime() / 1000);
  const inv = String(9999999999 - secs).padStart(10, '0');
  const dd = String(parseInt(crypto.createHash('sha1').update(String(article.id)).digest('hex').slice(0, 4), 16) % 100).padStart(2, '0');
  return `${inv}${dd}.wav`;
}
function folderFor(c, article) {
  const n = c.folders[article.category] ?? c.folders['כללי'] ?? 8;
  return { key: `archive:${article.category in c.folders ? article.category : 'כללי'}`, path: `${c.archivePath}/${n}` };
}

// ---------- טקסט להקראה ----------
function speechText(a, maxChars = 900) {
  const clean = s => String(s || '').replace(/<[^>]+>/g, ' ').replace(/https?:\/\/\S+/g, ' ').replace(/\s+/g, ' ').trim();
  const title = clean(a.title);
  let body = clean(a.summary_for_tts || a.content || a.summary);
  if (title && body.startsWith(title)) body = body.slice(title.length).trim();
  if (body.length > maxChars) {
    const cut = body.slice(0, maxChars);
    const idx = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
    body = idx > maxChars * 0.4 ? cut.slice(0, idx + 1) : cut.replace(/\s+\S*$/, '') + '.';
  }
  const head = /[.!?:]$/.test(title) ? title : title + '.';
  return body ? `${head} ${body}` : head;
}

// ---------- שלב 1: יצירת שמע ----------
async function enqueue(c, article, name, localPath) {
  const rows = [];
  const newer = (await db.query(`SELECT COUNT(*)::int AS n FROM articles WHERE is_deleted=false AND published_at > $1`, [article.published_at])).rows[0].n;
  if (newer < c.newsKeep) rows.push({ folder: 'news', remote: `${c.newsPath}/${name}` });
  if (c.archiveEnabled) { const f = folderFor(c, article); rows.push({ folder: f.key, remote: `${f.path}/${name}` }); }
  for (const r of rows) {
    await db.query(
      `INSERT INTO audio_publish_queue (article_id, folder_key, remote_path, local_path, status, attempts, next_attempt_at)
       VALUES ($1,$2,$3,$4,'pending',0,NOW())
       ON CONFLICT (remote_path) DO UPDATE SET status='pending', attempts=0, last_error=NULL, local_path=EXCLUDED.local_path,
         article_id=EXCLUDED.article_id, next_attempt_at=NOW(), updated_at=NOW()`,
      [article.id, r.folder, r.remote, localPath]);
  }
  return rows.length;
}

async function generatePending({ signal } = {}) {
  const c = cfg();
  fs.mkdirSync(c.publishDir, { recursive: true });
  const rows = (await db.query(
    `SELECT * FROM articles
      WHERE is_deleted=false AND title IS NOT NULL
        AND (audio_file_path IS NULL OR audio_file_path NOT LIKE $1)
        AND published_at > NOW() - ($2 || ' days')::interval
      ORDER BY published_at DESC LIMIT $3`,
    [c.publishDir + '%', String(c.backfillDays), c.batch])).rows;

  const out = { generated: 0, failed: 0, queued: 0 };
  for (const a of rows) {
    if (signal?.aborted) break;
    try {
      if (c.useAiSummary && !a.summary_for_tts) { const s = await generateAISummary(a); if (s) a.summary_for_tts = s; }
      const name = remoteName(a);
      const raw = path.join(c.publishDir, `${name}.raw`);
      await generateAudio(speechText(a, c.maxChars), raw);
      const wav = toTelephonyWav(fs.readFileSync(raw));
      fs.unlinkSync(raw);
      const dur = wavDurationSeconds(wav);
      if (dur < 0.5) throw new Error(`שמע קצר מדי (${dur.toFixed(2)} שניות)`);
      const final = path.join(c.publishDir, name);
      fs.writeFileSync(final, wav);
      await db.query(`UPDATE articles SET audio_file_path=$1, audio_created_at=NOW(), audio_duration_seconds=$2 WHERE id=$3`, [final, Math.round(dur), a.id]);
      out.queued += await enqueue(c, a, name, final);
      out.generated++;
    } catch (err) {
      out.failed++;
      logger.db.error('audio', `יצירת שמע נכשלה: ${String(a.title).slice(0, 40)} - ${err.message}`, { articleId: a.id });
    }
  }
  return out;
}

// ---------- שלב 2: העלאה ----------
const backoffSec = attempts => Math.min(60 * 2 ** attempts, 3600);

async function uploadPending({ signal } = {}) {
  const c = cfg();
  const out = { uploaded: 0, failed: 0, deferred: 0, skipped: null };
  if (!c.enabled) { out.skipped = 'ימות המשיח לא מוגדר (YEMOT_TOKEN)'; return out; }
  const rows = (await db.query(
    `SELECT * FROM audio_publish_queue WHERE status='pending' AND next_attempt_at <= NOW()
      ORDER BY (folder_key='news') DESC, remote_path ASC LIMIT 25`)).rows;
  let consecutive = 0;
  for (const r of rows) {
    if (signal?.aborted) break;
    if (!fs.existsSync(r.local_path)) {
      await db.query(`UPDATE audio_publish_queue SET status='failed', last_error='קובץ מקומי חסר - ייווצר מחדש', updated_at=NOW() WHERE id=$1`, [r.id]);
      await db.query(`UPDATE articles SET audio_file_path=NULL WHERE id=$1`, [r.article_id]);
      out.failed++; continue;
    }
    const ok = await yemotClient.uploadAudioFile(r.local_path, r.remote_path, { convertAudio: true });
    if (ok) {
      consecutive = 0; out.uploaded++;
      await db.query(`UPDATE audio_publish_queue SET status='uploaded', uploaded_at=NOW(), attempts=attempts+1, last_error=NULL, updated_at=NOW() WHERE id=$1`, [r.id]);
      if (r.folder_key === 'news') await setState('news_changed_at', new Date().toISOString());
    } else {
      consecutive++; out.failed++;
      const attempts = r.attempts + 1;
      const exhausted = attempts >= c.maxAttempts;
      await db.query(
        `UPDATE audio_publish_queue SET attempts=$2, last_error=$3, status=$4, next_attempt_at=NOW() + ($5 || ' seconds')::interval, updated_at=NOW() WHERE id=$1`,
        [r.id, attempts, String(yemotClient.lastError || 'upload failed').slice(0, 500), exhausted ? 'failed' : 'pending', String(backoffSec(attempts))]);
      if (exhausted) logger.db.error('yemot', `העלאה נכשלה סופית אחרי ${attempts} ניסיונות: ${r.remote_path}`);
      if (consecutive >= 3) { out.deferred = rows.length - rows.indexOf(r) - 1; break; }   // ימות כנראה למטה - לא מפציצים
    }
  }
  return out;
}

// ---------- שלב 3: פתיח שעה ----------
async function getState(key) { return (await db.query('SELECT value FROM automation_state WHERE key=$1', [key])).rows[0]?.value || null; }
async function setState(key, value) {
  await db.query(`INSERT INTO automation_state(key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW()`, [key, value]);
}

async function refreshIntro({ force = false } = {}) {
  const c = cfg();
  if (!c.enabled) return { refreshed: false, reason: 'ימות לא מוגדר' };
  const hasNews = (await db.query(`SELECT 1 FROM audio_publish_queue WHERE folder_key='news' AND status='uploaded' LIMIT 1`)).rowCount > 0;
  if (!hasNews) return { refreshed: false, reason: 'אין עדיין ידיעות בשלוחה' };

  const introAt = await getState('intro_uploaded_at');
  const changedAt = await getState('news_changed_at');
  const ageMin = introAt ? (Date.now() - Date.parse(introAt)) / 60000 : Infinity;
  const dirty = changedAt && (!introAt || Date.parse(changedAt) > Date.parse(introAt));
  if (!force && !((dirty && ageMin >= c.introMinGapMin) || ageMin >= c.introRefreshMin)) return { refreshed: false, reason: 'עדכני', ageMin: Math.round(ageMin) };

  const time = momentTz().tz('Asia/Jerusalem').format('HH:mm');
  const text = `${process.env.INTRO_TEXT || 'מודיעין עילית אונליין'}, השעה: ${time}.`;
  fs.mkdirSync(c.publishDir, { recursive: true });
  const raw = path.join(c.publishDir, 'intro.raw');
  const final = path.join(c.publishDir, INTRO_NAME);
  try {
    await generateAudio(text, raw);
    fs.writeFileSync(final, toTelephonyWav(fs.readFileSync(raw)));
    fs.unlinkSync(raw);
  } catch (err) { throw new Error(`יצירת פתיח נכשלה: ${err.message}`); }
  const ok = await yemotClient.uploadAudioFile(final, `${c.newsPath}/${INTRO_NAME}`, { convertAudio: true });
  if (!ok) throw new Error(`העלאת פתיח נכשלה: ${yemotClient.lastError}`);
  await setState('intro_uploaded_at', new Date().toISOString());
  await setState('intro_text', text);
  return { refreshed: true, text };
}

// ---------- שלב 4: גיזום קבצים בשלוחות (הארכיון במסד הנתונים לא נמחק לעולם) ----------
async function pruneFolders() {
  const c = cfg();
  const out = { pruned: 0, errors: 0 };
  if (!c.enabled) return out;
  const folders = (await db.query(`SELECT DISTINCT folder_key FROM audio_publish_queue WHERE status='uploaded'`)).rows.map(r => r.folder_key);
  for (const f of folders) {
    const keep = f === 'news' ? c.newsKeep : c.archiveKeep;
    if (!keep || keep < 1) continue;
    const extra = (await db.query(
      `SELECT id, remote_path FROM audio_publish_queue WHERE folder_key=$1 AND status='uploaded' ORDER BY remote_path ASC OFFSET $2`, [f, keep])).rows;
    for (const r of extra) {
      try {
        await yemotClient.deleteFile(r.remote_path);
        await db.query(`UPDATE audio_publish_queue SET status='pruned', updated_at=NOW() WHERE id=$1`, [r.id]);
        out.pruned++;
      } catch (e) { out.errors++; logger.db.warn('yemot', `מחיקה משלוחה נכשלה ${r.remote_path}: ${e.message}`); break; }
    }
  }
  return out;
}

// ---------- מחזור מלא ----------
async function publishCycle({ signal } = {}) {
  const gen = await generatePending({ signal });
  const up = await uploadPending({ signal });
  let intro = {}, prune = {};
  try { intro = await refreshIntro(); } catch (e) { intro = { refreshed: false, error: e.message }; logger.db.warn('audio', e.message); }
  try { prune = await pruneFolders(); } catch (e) { prune = { error: e.message }; }
  const pending = (await db.query(`SELECT COUNT(*)::int n FROM audio_publish_queue WHERE status='pending'`)).rows[0].n;
  const res = { ...gen, uploaded: up.uploaded, uploadFailed: up.failed, uploadSkipped: up.skipped, pending, intro, ...prune };
  if (gen.failed > 0 && gen.generated === 0) throw new Error(`כל ${gen.failed} יצירות השמע נכשלו (בדוק GEMINI_API_KEY / ספק TTS)`);
  return res;
}

// ---------- ניהול ----------
async function retryFailed() {
  const r = await db.query(`UPDATE audio_publish_queue SET status='pending', attempts=0, next_attempt_at=NOW(), updated_at=NOW() WHERE status='failed'`);
  return { requeued: r.rowCount };
}

async function status({ listLimit = 50 } = {}) {
  const c = cfg();
  const counts = (await db.query(`SELECT folder_key, status, COUNT(*)::int AS n FROM audio_publish_queue GROUP BY 1,2 ORDER BY 1,2`)).rows;
  const byStatus = {};
  for (const r of counts) byStatus[r.status] = (byStatus[r.status] || 0) + r.n;
  const items = (await db.query(
    `SELECT q.id, q.folder_key, q.remote_path, q.status, q.attempts, q.last_error, q.uploaded_at, q.next_attempt_at, a.title
       FROM audio_publish_queue q LEFT JOIN articles a ON a.id=q.article_id
      WHERE q.status IN ('pending','failed') ORDER BY q.status DESC, q.id DESC LIMIT $1`, [listLimit])).rows;
  const recent = (await db.query(
    `SELECT q.remote_path, q.folder_key, q.uploaded_at, a.title FROM audio_publish_queue q LEFT JOIN articles a ON a.id=q.article_id
      WHERE q.status='uploaded' ORDER BY q.uploaded_at DESC LIMIT 15`)).rows;
  const introAt = await getState('intro_uploaded_at');
  const awaiting = (await db.query(
    `SELECT COUNT(*)::int n FROM articles WHERE is_deleted=false AND (audio_file_path IS NULL OR audio_file_path NOT LIKE $1) AND published_at > NOW() - ($2||' days')::interval`,
    [c.publishDir + '%', String(c.backfillDays)])).rows[0].n;
  return {
    configured: c.enabled, newsPath: c.newsPath, archivePath: c.archivePath, byStatus, byFolder: counts, awaitingAudio: awaiting,
    waitingUpload: items, recentlyUploaded: recent, intro: { uploadedAt: introAt, text: await getState('intro_text') },
    settings: { newsKeep: c.newsKeep, archiveKeep: c.archiveKeep, backfillDays: c.backfillDays, batch: c.batch },
  };
}

module.exports = { publishCycle, generatePending, uploadPending, refreshIntro, pruneFolders, retryFailed, status, remoteName, speechText, cfg, INTRO_NAME };
