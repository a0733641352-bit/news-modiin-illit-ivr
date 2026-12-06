/**
 * בונה מהדורת חדשות אוטומטית
 * מייצר מהדורה מסודרת לפי קטגוריות
 */

const db = require('../db');
const logger = require('../logger');
const { generateAudio } = require('./tts-engine');
const momentTz = require('moment-timezone');
const path = require('path');
const fs = require('fs');

const AUDIO_DIR = process.env.AUDIO_STORAGE_PATH || './audio_files';
const EDITION_DIR = path.join(AUDIO_DIR, 'editions');
if (!fs.existsSync(EDITION_DIR)) fs.mkdirSync(EDITION_DIR, { recursive: true });

// --- יצירת מהדורת חדשות ---
async function buildEdition(type = 'daily') {
  const time = momentTz().tz('Asia/Jerusalem');
  const editionId = `${type}_${time.format('YYYYMMDD_HHmm')}`;
  
  logger.db.info('audio', `מתחיל בניית מהדורה: ${editionId}`);

  // קבלת ידיעות לפי קטגוריה
  const categories = ['חירום', 'עירייה', 'תחבורה', 'קהילה', 'שירותים', 'כללי'];
  const allArticles = new Set();
  const editionFiles = [];
  
  // פתיח מהדורה
  const intro = buildEditionIntro(time, type);
  const introPath = path.join(EDITION_DIR, `${editionId}_intro.wav`);
  try {
    await generateAudio(intro, introPath);
    editionFiles.push(introPath);
  } catch (err) {
    logger.warn('audio', `שגיאה ביצירת פתיח מהדורה: ${err.message}`);
  }
  
  // ידיעות חירום תחילה
  const emergency = await db.query(
    `SELECT * FROM articles WHERE is_emergency = true AND is_deleted = false
     AND audio_file_path IS NOT NULL AND published_at > NOW() - INTERVAL '24h'
     ORDER BY published_at DESC LIMIT 3`
  );
  
  for (const art of emergency.rows) {
    if (!allArticles.has(art.id)) {
      allArticles.add(art.id);
      editionFiles.push(art.audio_file_path);
    }
  }
  
  // ידיעות לפי קטגוריות
  for (const cat of categories) {
    const catArts = await db.query(
      `SELECT * FROM articles WHERE category = $1 AND is_deleted = false
       AND audio_file_path IS NOT NULL AND published_at > NOW() - INTERVAL '24h'
       ORDER BY published_at DESC LIMIT 3`,
      [cat]
    );
    
    if (catArts.rows.length === 0) continue;
    
    // מעבר קטגוריה
    const catIntroText = `חדשות ${cat}:`;
    const catIntroPath = path.join(EDITION_DIR, `${editionId}_cat_${cat}.wav`);
    try {
      await generateAudio(catIntroText, catIntroPath);
      editionFiles.push(catIntroPath);
    } catch { /* continue */ }
    
    for (const art of catArts.rows) {
      if (!allArticles.has(art.id)) {
        allArticles.add(art.id);
        editionFiles.push(art.audio_file_path);
      }
    }
  }
  
  // סיום מהדורה
  const outroText = 'זהו סיום מהדורת החדשות. תודה שהאזנתם למודיעין עילית אונליין.';
  const outroPath = path.join(EDITION_DIR, `${editionId}_outro.wav`);
  try {
    await generateAudio(outroText, outroPath);
    editionFiles.push(outroPath);
  } catch { /* continue */ }
  
  // שמירת רשימת קבצי המהדורה
  const editionListPath = path.join(EDITION_DIR, `${editionId}.txt`);
  fs.writeFileSync(editionListPath, editionFiles.join('\n'), 'utf8');
  
  // עדכון הגדרה
  await db.query(
    `UPDATE system_settings SET value = $1, updated_at = NOW() WHERE key = 'last_edition_created'`,
    [new Date().toISOString()]
  );
  
  logger.db.info('audio', `מהדורה נבנתה: ${editionId}`, { 
    articles: allArticles.size, 
    files: editionFiles.length 
  });
  
  return { editionId, editionListPath, articleCount: allArticles.size, fileCount: editionFiles.length };
}

function buildEditionIntro(time, type) {
  const dateStr = time.format('DD/MM/YYYY');
  const hourStr = time.format('HH:mm');
  const typeText = type === 'daily' ? 'מהדורת חדשות יומית' : 'מהדורת חדשות';
  return `${typeText} - מודיעין עילית אונליין. תאריך: ${dateStr}, שעה: ${hourStr}.`;
}

// --- סיכום יומי ---
async function buildDailySummary() {
  const articles = await db.query(
    `SELECT title, summary_for_tts, category FROM articles
     WHERE is_deleted = false AND published_at::date = CURRENT_DATE
     ORDER BY is_emergency DESC, published_at DESC LIMIT 10`
  );
  
  if (articles.rows.length === 0) return null;
  
  const time = momentTz().tz('Asia/Jerusalem');
  let summaryText = `סיכום חדשות יומי - ${time.format('DD/MM/YYYY')}. `;
  summaryText += `היום פורסמו ${articles.rows.length} ידיעות. `;
  
  const topHeadlines = articles.rows.slice(0, 5).map(a => a.title).join('. ');
  summaryText += `הכותרות הראשיות: ${topHeadlines}.`;
  
  const summaryPath = path.join(EDITION_DIR, `daily_summary_${time.format('YYYYMMDD')}.wav`);
  try {
    await generateAudio(summaryText, summaryPath);
    return summaryPath;
  } catch (err) {
    logger.warn('audio', `שגיאת סיכום יומי: ${err.message}`);
    return null;
  }
}

module.exports = { buildEdition, buildDailySummary };
