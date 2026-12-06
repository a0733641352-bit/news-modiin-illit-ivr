/**
 * Worker סריקת חדשות - פועל ברקע
 * מנהל סריקות אוטומטיות מכל המקורות
 */

require('dotenv').config();
const cron = require('node-cron');
const db = require('../db');
const logger = require('../logger');
const { scanSource } = require('../scrapers/scraper-engine');
const { generateArticleAudio, generateAISummary, audioQueue } = require('../audio/tts-engine');
const { yemotClient, YemotPublisher } = require('../yemot/yemot-client');

const publisher = new YemotPublisher(yemotClient);

// === סריקת כל המקורות ===
async function scanAllSources() {
  const res = await db.query(
    `SELECT * FROM news_sources WHERE is_active = true ORDER BY scan_interval_minutes ASC`
  );
  
  const sources = res.rows;
  logger.db.info('scrape', `מתחיל סריקת ${sources.length} מקורות`);

  const results = [];
  for (const source of sources) {
    // בדיקה אם הגיע הזמן לסרוק
    if (source.last_scanned_at) {
      const minutesSinceScan = (Date.now() - new Date(source.last_scanned_at).getTime()) / 60000;
      if (minutesSinceScan < source.scan_interval_minutes) continue;
    }
    
    try {
      const result = await scanSource(source);
      results.push(result);
      
      // עיבוד ידיעות חדשות
      if (result.articlesCreated > 0) {
        await processNewArticles(result.articlesCreated);
      }
    } catch (err) {
      logger.db.error('scrape', `שגיאה בסריקת ${source.name}: ${err.message}`);
    }
    
    // עיכוב בין מקורות
    await new Promise(r => setTimeout(r, 2000));
  }

  return results;
}

// === עיבוד ידיעות חדשות ===
async function processNewArticles(limit = 10) {
  // ידיעות שעדיין אין להן שמע
  const res = await db.query(
    `SELECT * FROM articles 
     WHERE is_deleted = false AND audio_file_path IS NULL
     ORDER BY published_at DESC LIMIT $1`,
    [limit]
  );

  for (const article of res.rows) {
    audioQueue.add(article);
  }
}

// === עדכון קובץ ידיעות בימות המשיח ===
async function updateYemotNewsList() {
  try {
    const res = await db.query(
      `SELECT * FROM articles 
       WHERE is_deleted = false AND audio_file_path IS NOT NULL
       ORDER BY is_emergency DESC, published_at DESC LIMIT 20`
    );
    
    if (res.rows.length > 0) {
      await publisher.updateNewsList(res.rows);
      logger.db.info('yemot', `עודכנה רשימת ידיעות: ${res.rows.length} ידיעות`);
    }
  } catch (err) {
    logger.db.error('yemot', `שגיאת עדכון רשימה: ${err.message}`);
  }
}

// === ניקוי פתיחים ישנים ===
async function cleanOldIntros() {
  const introDir = require('path').join(process.env.AUDIO_STORAGE_PATH || './audio_files', 'intros');
  if (!require('fs').existsSync(introDir)) return;
  
  const files = require('fs').readdirSync(introDir);
  const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
  
  for (const file of files) {
    const filePath = require('path').join(introDir, file);
    const stat = require('fs').statSync(filePath);
    if (stat.mtimeMs < twoHoursAgo) {
      require('fs').unlinkSync(filePath);
    }
  }
}

// === Cron Jobs ===
function startWorker() {
  logger.info('Worker חדשות מתחיל');

  // סריקה כל 5 דקות
  cron.schedule('*/5 * * * *', async () => {
    try {
      await scanAllSources();
    } catch (err) {
      logger.error('שגיאת סריקה כללית', { error: err.message });
    }
  });

  // עדכון ימות המשיח כל 3 דקות
  cron.schedule('*/3 * * * *', async () => {
    try {
      await updateYemotNewsList();
    } catch (err) {
      logger.error('שגיאת עדכון ימות', { error: err.message });
    }
  });

  // ניקוי פתיחים כל שעה
  cron.schedule('0 * * * *', async () => {
    await cleanOldIntros();
  });

  // עיבוד ידיעות ללא שמע כל 10 דקות
  cron.schedule('*/10 * * * *', async () => {
    await processNewArticles(5);
  });

  // סריקה ראשונית מיידית
  setTimeout(async () => {
    await scanAllSources();
  }, 5000);

  logger.info('Worker פעיל - Cron Jobs הופעלו');
}

// === Export לשימוש ישיר ===
module.exports = {
  startWorker,
  scanAllSources,
  processNewArticles,
  updateYemotNewsList,
};

// הפעלה אוטומטית אם זה הקובץ הראשי
if (require.main === module) {
  startWorker();
}

// === מהדורה יומית אוטומטית (Cron) ===
cron.schedule('0 6,12,18 * * *', async () => {
  try {
    const { buildEdition } = require('../audio/edition-builder');
    await buildEdition('daily');
    logger.db.info('worker', 'מהדורה יומית נבנתה אוטומטית');
  } catch (err) {
    logger.db.error('worker', 'שגיאת מהדורה יומית: ' + err.message);
  }
});
