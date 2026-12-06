/**
 * נתיבי IVR מורחבים
 * קטגוריות, שכונות, חיפוש, מועדפים
 */

const express = require('express');
const router = express.Router();
const db = require('../db');
const logger = require('../logger');
const { getOrCreateIntroAudio } = require('./ivr-handler');
const { getOrCreateListener } = require('./ivr-handler');
const path = require('path');
const fs = require('fs');

// --- חדשות לפי קטגוריה ---
router.get('/category', async (req, res) => {
  const { cat, page = '0', ApiPhone: phone } = req.query;
  const pageNum = parseInt(page) || 0;
  
  const categories = {
    '1': 'חירום',
    '2': 'עירייה',
    '3': 'תחבורה',
    '4': 'קהילה',
    '5': 'שירותים',
    '6': 'כללי',
  };
  
  // אם לא נבחרה קטגוריה, הצג תפריט
  if (!cat) {
    return res.type('text').send(
      `read=ivr2:/1/5/M1000.wav,1,2,yes,no\n` +
      categories.map((c, i) => `tap=${i+1},ivr2:/1/api/ext/category?cat=${i+1}`).join('\n')
    );
  }
  
  const catName = categories[cat];
  if (!catName) return res.type('text').send('go_to_folder=ivr2:/1');
  
  const result = await db.query(
    `SELECT id, audio_file_path FROM articles
     WHERE category = $1 AND is_deleted = false AND audio_file_path IS NOT NULL
     ORDER BY published_at DESC LIMIT 1 OFFSET $2`,
    [catName, pageNum]
  );
  
  if (result.rows.length === 0) {
    return res.type('text').send('read=ivr2:/1/no_news.wav,1,2,yes,no\ngo_to_folder=ivr2:/1');
  }
  
  const introPath = await getOrCreateIntroAudio();
  let response = '';
  if (fs.existsSync(introPath)) {
    response += `read=${introPath},1,2,yes,no\n`;
  }
  response += `read=${result.rows[0].audio_file_path},1,2,yes,no\n`;
  response += `tap=1,ivr2:/1/api/ext/category?cat=${cat}&page=${pageNum + 1}\n`;
  response += `tap=0,ivr2:/1\n`;
  
  res.type('text').send(response);
});

// --- חדשות לפי שכונה ---
router.get('/neighborhood', async (req, res) => {
  const { n, page = '0' } = req.query;
  const pageNum = parseInt(page) || 0;
  
  const neighborhoods = {
    '1': 'קרית ספר',
    '2': 'ברכפלד',
    '3': 'גרין פארק',
    '4': 'סנהדריה',
    '5': 'רמות',
  };
  
  if (!n) {
    return res.type('text').send('read=ivr2:/1/6/M1000.wav,1,2,yes,no');
  }
  
  const neighborhood = neighborhoods[n];
  if (!neighborhood) return res.type('text').send('go_to_folder=ivr2:/1');
  
  const result = await db.query(
    `SELECT audio_file_path FROM articles
     WHERE neighborhood = $1 AND is_deleted = false AND audio_file_path IS NOT NULL
     ORDER BY published_at DESC LIMIT 1 OFFSET $2`,
    [neighborhood, pageNum]
  );
  
  if (result.rows.length === 0) {
    return res.type('text').send('read=ivr2:/1/no_news.wav,1,2,yes,no\ngo_to_folder=ivr2:/1');
  }
  
  const introPath = await getOrCreateIntroAudio();
  let response = '';
  if (fs.existsSync(introPath)) response += `read=${introPath},1,2,yes,no\n`;
  response += `read=${result.rows[0].audio_file_path},1,2,yes,no\n`;
  response += `tap=1,ivr2:/1/api/ext/neighborhood?n=${n}&page=${pageNum + 1}\n`;
  response += `tap=0,ivr2:/1\n`;
  
  res.type('text').send(response);
});

// --- מועדפים ---
router.get('/favorites', async (req, res) => {
  const { ApiPhone: phone, page = '0' } = req.query;
  if (!phone) return res.type('text').send('go_to_folder=ivr2:/1');
  
  const pageNum = parseInt(page) || 0;
  
  const result = await db.query(
    `SELECT a.audio_file_path FROM favorites f
     JOIN listeners l ON l.id = f.listener_id
     JOIN articles a ON a.id = f.article_id
     WHERE l.phone_number = $1 AND a.is_deleted = false AND a.audio_file_path IS NOT NULL
     ORDER BY f.created_at DESC LIMIT 1 OFFSET $2`,
    [phone, pageNum]
  );
  
  if (result.rows.length === 0) {
    return res.type('text').send('read=ivr2:/1/no_favorites.wav,1,2,yes,no\ngo_to_folder=ivr2:/1');
  }
  
  const introPath = await getOrCreateIntroAudio();
  let response = '';
  if (fs.existsSync(introPath)) response += `read=${introPath},1,2,yes,no\n`;
  response += `read=${result.rows[0].audio_file_path},1,2,yes,no\n`;
  response += `tap=1,ivr2:/1/api/ext/favorites?page=${pageNum + 1}\n`;
  response += `tap=9,ivr2:/1/api/ext/save-favorite\n`; // שמירה
  response += `tap=0,ivr2:/1\n`;
  
  res.type('text').send(response);
});

// --- שמירת ידיעה למועדפים ---
router.get('/save-favorite', async (req, res) => {
  const { ApiPhone: phone } = req.query;
  if (!phone) return res.type('text').send('go_to_folder=ivr2:/1');
  
  try {
    const listenerRes = await db.query('SELECT * FROM listeners WHERE phone_number = $1', [phone]);
    if (listenerRes.rows.length === 0) return res.type('text').send('go_to_folder=ivr2:/1');
    
    const listener = listenerRes.rows[0];
    if (listener.last_article_id) {
      await db.query(
        `INSERT INTO favorites (listener_id, article_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [listener.id, listener.last_article_id]
      );
      await db.query('UPDATE articles SET favorite_count = favorite_count + 1 WHERE id = $1', [listener.last_article_id]);
    }
  } catch { /* continue */ }
  
  res.type('text').send('read=ivr2:/1/saved_favorite.wav,1,2,yes,no\ngo_to_folder=ivr2:/1');
});

// --- הקלטת הודעה למנהל ---
router.get('/record-message', async (req, res) => {
  const { ApiPhone: phone, ApiCallId: callId } = req.query;
  
  // הפניה לשלוחת הקלטה
  res.type('text').send(
    `read=ivr2:/1/record_intro.wav,1,2,yes,no\ngo_to_folder=ivr2:/1/rec`
  );
});

// --- סיכום יומי ---
router.get('/daily-summary', async (req, res) => {
  const momentTz = require('moment-timezone');
  const today = momentTz().tz('Asia/Jerusalem').format('YYYYMMDD');
  const summaryPath = path.join(
    process.env.AUDIO_STORAGE_PATH || './audio_files',
    'editions',
    `daily_summary_${today}.wav`
  );
  
  if (fs.existsSync(summaryPath)) {
    return res.type('text').send(`read=${summaryPath},1,2,yes,no\ngo_to_folder=ivr2:/1`);
  }
  
  // יצירה דינמית אם לא קיים
  const { buildDailySummary } = require('../audio/edition-builder');
  buildDailySummary().then(p => {
    logger.info('סיכום יומי נוצר: ' + p);
  });
  
  res.type('text').send('read=ivr2:/1/no_summary.wav,1,2,yes,no\ngo_to_folder=ivr2:/1');
});

module.exports = router;
