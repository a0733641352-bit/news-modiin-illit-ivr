/**
 * מטפל בקשות IVR מימות המשיח
 * type=api - ימות שולחת בקשה לשרת בזמן שיחה
 */

const express = require('express');
const router = express.Router();
const db = require('../db');
const logger = require('../logger');
const { generateTimeAudio } = require('../audio/tts-engine');
const path = require('path');
const fs = require('fs');
const momentTz = require('moment-timezone');

// === עזרים ===
function getIsraelTime() {
  return momentTz().tz('Asia/Jerusalem');
}

function timeToHebrew(time) {
  const h = time.hours();
  const m = time.minutes();
  
  const hours = ['','אחת','שתיים','שלוש','ארבע','חמש','שש','שבע','שמונה','תשע','עשר','אחת עשרה','שתיים עשרה',
    'שלוש עשרה','ארבע עשרה','חמש עשרה','שש עשרה','שבע עשרה','שמונה עשרה','תשע עשרה','עשרים',
    'עשרים ואחת','עשרים ושתיים','עשרים ושלוש'];
  
  const hStr = hours[h] || `${h}`;
  if (m === 0) return `${hStr}`;
  if (m === 15) return `${hStr} ורבע`;
  if (m === 30) return `${hStr} וחצי`;
  if (m === 45) return `${hStr} ושלושת רבעים`;
  
  const mins = ['','ודקה','ושתי דקות','ושלוש דקות','וארבע דקות','וחמש דקות',
    'ושש דקות','ושבע דקות','ושמונה דקות','ותשע דקות','ועשר דקות',
    'ואחת עשרה דקות','ושתיים עשרה דקות','ושלוש עשרה דקות','וארבע עשרה דקות',
    'וחמש עשרה דקות','ושש עשרה דקות','ושבע עשרה דקות','ושמונה עשרה דקות',
    'ותשע עשרה דקות','ועשרים דקות','ועשרים ואחת דקות','ועשרים ושתיים דקות',
    'ועשרים ושלוש דקות','ועשרים וארבע דקות','ועשרים וחמש דקות',
    'ועשרים ושש דקות','ועשרים ושבע דקות','ועשרים ושמונה דקות','ועשרים ותשע דקות',
    'ושלושים דקות'];
  
  const mStr = mins[m] || `ו-${m} דקות`;
  return `${hStr} ${mStr}`;
}

// יצירת/קבלת פתיח קולי דינמי
async function getOrCreateIntroAudio() {
  const time = getIsraelTime();
  const timeKey = `${time.hours()}_${Math.floor(time.minutes() / 5) * 5}`; // רענון כל 5 דקות
  const introPath = path.join(process.env.AUDIO_STORAGE_PATH || './audio_files', 'intros', `intro_${timeKey}.wav`);
  
  if (!fs.existsSync(introPath)) {
    const timeText = timeToHebrew(time);
    const introText = `מודיעין עילית אונליין, השעה: ${timeText}.`;
    
    await generateTimeAudio(introText, introPath);
  }
  
  return introPath;
}

// קבלת/יצירת מאזין
async function getOrCreateListener(phone) {
  let res = await db.query('SELECT * FROM listeners WHERE phone_number = $1', [phone]);
  if (res.rows.length === 0) {
    res = await db.query(
      'INSERT INTO listeners (phone_number) VALUES ($1) RETURNING *',
      [phone]
    );
  }
  return res.rows[0];
}

// רישום האזנה
async function recordListen(listenerId, articleId) {
  await db.query(
    'INSERT INTO listen_history (listener_id, article_id) VALUES ($1, $2)',
    [listenerId, articleId]
  );
  await db.query('UPDATE articles SET listen_count = listen_count + 1 WHERE id = $1', [articleId]);
  await db.query('UPDATE listeners SET last_listened_at = NOW(), last_article_id = $1, listen_count = listen_count + 1 WHERE id = $2', [articleId, listenerId]);
}

// קבלת ידיעות אחרונות
async function getLatestArticles(limit = 10, offset = 0) {
  const res = await db.query(
    `SELECT id, title, summary_for_tts, audio_file_path, published_at, category, neighborhood, is_emergency
     FROM articles 
     WHERE is_deleted = false AND audio_file_path IS NOT NULL
     ORDER BY is_emergency DESC, published_at DESC
     LIMIT $1 OFFSET $2`,
    [limit, offset]
  );
  return res.rows;
}

// === ENDPOINT ROUTES ===

// --- תפריט ראשי ---
router.get('/main', async (req, res) => {
  const { ApiPhone: phone, ApiCallId: callId } = req.query;
  
  logger.db.info('listen', 'כניסה לתפריט ראשי', { phone, callId });
  
  // הודעת חירום?
  const emergency = await db.query(
    `SELECT * FROM emergency_messages WHERE is_active = true AND starts_at <= NOW() 
     AND (ends_at IS NULL OR ends_at > NOW()) ORDER BY priority DESC LIMIT 1`
  );
  
  if (emergency.rows.length > 0) {
    const em = emergency.rows[0];
    return res.type('text').send(
      `read=${em.audio_path || 'ivr2:/1/emergency/0001.wav'},1,2,yes,no\ngo_to_folder=ivr2:/1`
    );
  }
  
  res.type('text').send(
    `read=ivr2:/1/M1000.wav,1,2,yes,no`
  );
});

// --- האזנה לידיעות ---
router.get('/news', async (req, res) => {
  const { ApiPhone: phone, ApiCallId: callId, page = '0' } = req.query;
  const pageNum = parseInt(page) || 0;
  
  try {
    const listener = await getOrCreateListener(phone || 'unknown');
    const articles = await getLatestArticles(1, pageNum);
    
    if (articles.length === 0) {
      return res.type('text').send(
        `read=ivr2:/1/no_news.wav,1,2,yes,no\ngo_to_folder=ivr2:/1`
      );
    }
    
    const article = articles[0];
    const introPath = await getOrCreateIntroAudio();
    
    // רישום האזנה
    await recordListen(listener.id, article.id);
    
    // בניית תגובה: פתיח + ידיעה
    let response = '';
    if (fs.existsSync(introPath)) {
      response += `read=${introPath.replace(process.cwd(), 'ivr2:')},1,2,yes,no\n`;
    }
    response += `read=${article.audio_file_path},1,2,yes,no\n`;
    
    // הקשות ניווט
    response += `tap=1,ivr2:/1/api/news?page=${pageNum + 1}\n`; // ידיעה הבאה
    response += `tap=0,ivr2:/1\n`; // תפריט ראשי
    
    res.type('text').send(response);
    
  } catch (err) {
    logger.error('listen', `שגיאה בהאזנה: ${err.message}`);
    res.type('text').send('go_to_folder=ivr2:/1');
  }
});

// --- ארכיון לפי תאריך ---
router.get('/archive', async (req, res) => {
  const { year, month, day, page = '0' } = req.query;
  const pageNum = parseInt(page) || 0;
  
  try {
    let whereClause = 'WHERE is_deleted = false AND audio_file_path IS NOT NULL';
    const params = [];
    
    if (year) { params.push(year); whereClause += ` AND EXTRACT(YEAR FROM published_at) = $${params.length}`; }
    if (month) { params.push(month); whereClause += ` AND EXTRACT(MONTH FROM published_at) = $${params.length}`; }
    if (day) { params.push(day); whereClause += ` AND EXTRACT(DAY FROM published_at) = $${params.length}`; }
    
    params.push(1, pageNum);
    const res2 = await db.query(
      `SELECT id, title, audio_file_path FROM articles ${whereClause}
       ORDER BY published_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    
    if (res2.rows.length === 0) {
      return res.type('text').send('read=ivr2:/1/no_archive.wav,1,2,yes,no\ngo_to_folder=ivr2:/1');
    }
    
    const article = res2.rows[0];
    const introPath = await getOrCreateIntroAudio();
    
    let response = '';
    if (fs.existsSync(introPath)) {
      response += `read=${introPath.replace(process.cwd(), 'ivr2:')},1,2,yes,no\n`;
    }
    response += `read=${article.audio_file_path},1,2,yes,no\n`;
    response += `tap=1,ivr2:/1/api/archive?year=${year || ''}&month=${month || ''}&day=${day || ''}&page=${pageNum + 1}\n`;
    response += `tap=0,ivr2:/1\n`;
    
    res.type('text').send(response);
    
  } catch (err) {
    logger.error('listen', `שגיאת ארכיון: ${err.message}`);
    res.type('text').send('go_to_folder=ivr2:/1');
  }
});

// --- עדכונים מאז האזנה אחרונה ---
router.get('/since-last', async (req, res) => {
  const { ApiPhone: phone } = req.query;
  
  try {
    const listener = await getOrCreateListener(phone || 'unknown');
    const lastListened = listener.last_listened_at;
    
    let articles;
    if (lastListened) {
      const r = await db.query(
        `SELECT id, audio_file_path FROM articles 
         WHERE is_deleted = false AND audio_file_path IS NOT NULL
         AND ingested_at > $1 ORDER BY published_at DESC LIMIT 20`,
        [lastListened]
      );
      articles = r.rows;
    } else {
      articles = await getLatestArticles(5);
    }
    
    if (articles.length === 0) {
      return res.type('text').send('read=ivr2:/1/no_new_news.wav,1,2,yes,no\ngo_to_folder=ivr2:/1');
    }
    
    // השמעה רציפה של כל הידיעות
    const introPath = await getOrCreateIntroAudio();
    let response = '';
    if (fs.existsSync(introPath)) {
      response += `read=${introPath.replace(process.cwd(), 'ivr2:')},1,2,yes,no\n`;
    }
    
    for (const article of articles.slice(0, 10)) {
      response += `read=${article.audio_file_path},1,2,yes,no\n`;
    }
    response += `go_to_folder=ivr2:/1\n`;
    
    res.type('text').send(response);
    
  } catch (err) {
    logger.error('listen', `שגיאת since-last: ${err.message}`);
    res.type('text').send('go_to_folder=ivr2:/1');
  }
});

// --- סטטיסטיקות האזנה ---
router.get('/stats', async (req, res) => {
  try {
    const stats = await db.query(`
      SELECT 
        (SELECT COUNT(*) FROM listeners) as total_listeners,
        (SELECT COUNT(*) FROM listen_history WHERE listened_at > NOW() - INTERVAL '24 hours') as listens_today,
        (SELECT COUNT(*) FROM articles WHERE is_deleted = false) as total_articles,
        (SELECT title FROM articles ORDER BY listen_count DESC LIMIT 1) as top_article
    `);
    
    res.json({ success: true, stats: stats.rows[0] });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// --- אימות בקשות מימות המשיח ---
function validateYemotRequest(req, res, next) {
  const secret = process.env.YEMOT_API_SECRET;
  if (!secret) return next(); // ללא אימות אם לא הוגדר
  
  const signature = req.headers['x-yemot-signature'] || req.query.sig;
  if (!signature || signature !== secret) {
    logger.warn('yemot', 'בקשה לא מאומתת', { ip: req.ip });
    return res.status(403).send('FORBIDDEN');
  }
  next();
}

module.exports = router;
module.exports.getOrCreateIntroAudio = getOrCreateIntroAudio;
module.exports.validateYemotRequest = validateYemotRequest;
