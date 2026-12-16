const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db');
const logger = require('../logger');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const { audioQueue } = require('../audio/tts-engine');
const { yemotClient } = require('../yemot/yemot-client');

// אין ברירת מחדל סודית בקוד: בלי ADMIN_SECRET_KEY לא ניתן להיכנס לממשק הניהול.
const adminKey = () => process.env.ADMIN_SECRET_KEY || '';
const jwtSecret = () => process.env.JWT_SECRET || adminKey();
const safeEqual = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false, message: { error: 'יותר מדי ניסיונות כניסה, נסה שוב מאוחר יותר' } });

// === אימות ===
function authMiddleware(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'נדרש אימות' });
  
  try {
    if (!jwtSecret()) return res.status(503).json({ error: 'ADMIN_SECRET_KEY לא הוגדר בשרת' });
    req.admin = jwt.verify(token, jwtSecret());
    next();
  } catch {
    res.status(401).json({ error: 'טוקן לא תקין' });
  }
}

// === כניסה ===
router.post('/login', loginLimiter, async (req, res) => {
  const { username, password } = req.body || {};
  if (adminKey().length < 8) return res.status(503).json({ error: 'ADMIN_SECRET_KEY לא הוגדר (או קצר מ-8 תווים) בשרת' });

  // אימות פשוט - שם משתמש ומפתח סביבה (השוואה בטוחה מפני תזמון)
  if (username !== 'admin' || !safeEqual(password ?? '', adminKey())) {
    logger.warn('ניסיון כניסה כושל לממשק הניהול', { ip: req.ip });
    return res.status(401).json({ error: 'פרטי כניסה שגויים' });
  }
  
  const token = jwt.sign({ username }, jwtSecret(), { expiresIn: '8h' });
  res.json({ success: true, token });
});

// === לוח בקרה ===
router.get('/dashboard', authMiddleware, async (req, res) => {
  try {
    const [articles, sources, listens, logs, emergency] = await Promise.all([
      db.query(`SELECT 
        COUNT(*) as total,
        COUNT(*) FILTER (WHERE ingested_at > NOW() - INTERVAL '24h') as today,
        COUNT(*) FILTER (WHERE audio_file_path IS NOT NULL) as with_audio,
        COUNT(*) FILTER (WHERE content_quality = 'full') as full_content,
        COUNT(*) FILTER (WHERE content_quality = 'partial') as partial_content,
        COUNT(*) FILTER (WHERE is_deleted = false) as active
        FROM articles`),
      db.query(`SELECT COUNT(*) FILTER (WHERE is_active = true) as active,
        COUNT(*) as total FROM news_sources`),
      db.query(`SELECT COUNT(*) FROM listen_history WHERE listened_at > NOW() - INTERVAL '24h'`),
      db.query(`SELECT * FROM system_logs WHERE level = 'error' ORDER BY created_at DESC LIMIT 10`),
      db.query(`SELECT COUNT(*) FROM emergency_messages WHERE is_active = true`),
    ]);

    const dbHealth = await db.healthCheck();
    const yemotHealth = await yemotClient.healthCheck();

    res.json({
      articles: articles.rows[0],
      sources: sources.rows[0],
      listens_today: listens.rows[0].count,
      recent_errors: logs.rows,
      active_emergency: emergency.rows[0].count,
      system: {
        db: dbHealth,
        yemot: yemotHealth,
        audioQueue: audioQueue.getStatus(),
        uptime: process.uptime(),
        memory: process.memoryUsage(),
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// === ניהול מקורות ===
router.get('/sources', authMiddleware, async (req, res) => {
  const result = await db.query(`
    SELECT ns.*, 
      (SELECT COUNT(*) FROM articles WHERE source_id = ns.id) as article_count,
      (SELECT COUNT(*) FROM articles WHERE source_id = ns.id AND ingested_at > NOW() - INTERVAL '24h') as today_count
    FROM news_sources ns ORDER BY id
  `);
  res.json(result.rows);
});

router.patch('/sources/:id', authMiddleware, async (req, res) => {
  const { id } = req.params;
  const { is_active, scan_interval_minutes, name } = req.body;
  
  await db.query(
    `UPDATE news_sources SET is_active = COALESCE($1, is_active),
     scan_interval_minutes = COALESCE($2, scan_interval_minutes),
     name = COALESCE($3, name), updated_at = NOW() WHERE id = $4`,
    [is_active, scan_interval_minutes, name, id]
  );
  res.json({ success: true });
});

router.post('/sources/:id/scan', authMiddleware, async (req, res) => {
  const { id } = req.params;
  const src = await db.query('SELECT * FROM news_sources WHERE id = $1', [id]);
  if (!src.rows.length) return res.status(404).json({ error: 'מקור לא נמצא' });
  
  const { scanSource } = require('../scrapers/scraper-engine');
  scanSource(src.rows[0]).then(result => {
    logger.db.info('admin', `סריקה ידנית הושלמה: ${src.rows[0].name}`, result);
  });
  
  res.json({ success: true, message: 'סריקה התחילה ברקע' });
});

// === ייבוא היסטורי ===
router.post('/sources/:id/import', authMiddleware, async (req, res) => {
  const { id } = req.params;
  const { runHistoricalImport } = require('../scrapers/scraper-engine');
  
  runHistoricalImport(parseInt(id))
    .then(result => logger.db.info('admin', 'ייבוא היסטורי הושלם', result))
    .catch(err => logger.db.error('admin', 'ייבוא היסטורי נכשל', { error: err.message }));
  
  res.json({ success: true, message: 'ייבוא התחיל ברקע' });
});

// === ניהול ידיעות ===
router.get('/articles', authMiddleware, async (req, res) => {
  const { page = 0, limit = 50, category, neighborhood, q } = req.query;
  
  let where = 'WHERE is_deleted = false';
  const params = [];
  
  if (category) { params.push(category); where += ` AND category = $${params.length}`; }
  if (neighborhood) { params.push(neighborhood); where += ` AND neighborhood = $${params.length}`; }
  if (q) { params.push(`%${q}%`); where += ` AND title ILIKE $${params.length}`; }
  
  params.push(parseInt(limit), parseInt(page) * parseInt(limit));
  
  const result = await db.query(
    `SELECT id, title, source_name, category, neighborhood, published_at, 
     content_quality, audio_file_path IS NOT NULL as has_audio, listen_count, is_emergency
     FROM articles ${where} ORDER BY published_at DESC 
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  
  res.json(result.rows);
});

router.get('/articles/:id', authMiddleware, async (req, res) => {
  const result = await db.query('SELECT * FROM articles WHERE id = $1', [req.params.id]);
  if (!result.rows.length) return res.status(404).json({ error: 'ידיעה לא נמצאה' });
  res.json(result.rows[0]);
});

router.patch('/articles/:id', authMiddleware, async (req, res) => {
  const { title, content, category, neighborhood, is_emergency } = req.body;
  await db.query(
    `UPDATE articles SET title = COALESCE($1, title), content = COALESCE($2, content),
     category = COALESCE($3, category), neighborhood = COALESCE($4, neighborhood),
     is_emergency = COALESCE($5, is_emergency), updated_at = NOW() WHERE id = $6`,
    [title, content, category, neighborhood, is_emergency, req.params.id]
  );
  res.json({ success: true });
});

router.delete('/articles/:id', authMiddleware, async (req, res) => {
  await db.query('UPDATE articles SET is_deleted = true WHERE id = $1', [req.params.id]);
  res.json({ success: true });
});

// --- יצירת שמע לידיעה ---
router.post('/articles/:id/audio', authMiddleware, async (req, res) => {
  const result = await db.query('SELECT * FROM articles WHERE id = $1', [req.params.id]);
  if (!result.rows.length) return res.status(404).json({ error: 'ידיעה לא נמצאה' });
  
  const { generateArticleAudio } = require('../audio/tts-engine');
  generateArticleAudio(result.rows[0]).then(audioPath => {
    logger.db.info('admin', 'שמע נוצר', { articleId: req.params.id, audioPath });
  });
  
  res.json({ success: true, message: 'עיבוד שמע התחיל ברקע' });
});

// === הודעות חירום ===
router.get('/emergency', authMiddleware, async (req, res) => {
  const result = await db.query(
    'SELECT * FROM emergency_messages ORDER BY created_at DESC'
  );
  res.json(result.rows);
});

router.post('/emergency', authMiddleware, async (req, res) => {
  const { title, content, audio_path, ends_at } = req.body;
  const result = await db.query(
    `INSERT INTO emergency_messages (title, content, audio_path, ends_at, created_by)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [title, content, audio_path, ends_at, req.admin.username]
  );
  logger.db.info('admin', `הודעת חירום נוצרה: ${title}`, { id: result.rows[0].id });
  res.json(result.rows[0]);
});

router.patch('/emergency/:id', authMiddleware, async (req, res) => {
  const { is_active } = req.body;
  await db.query('UPDATE emergency_messages SET is_active = $1 WHERE id = $2', [is_active, req.params.id]);
  res.json({ success: true });
});

// === לוגים ===
router.get('/logs', authMiddleware, async (req, res) => {
  const { level, limit = 100 } = req.query;
  let where = '';
  const params = [parseInt(limit)];
  
  if (level) { params.push(level); where = `WHERE level = $${params.length}`; }
  
  const result = await db.query(
    `SELECT * FROM system_logs ${where} ORDER BY created_at DESC LIMIT $1`,
    params
  );
  res.json(result.rows);
});

// === סריקה כוללת ===
router.post('/scan-all', authMiddleware, async (req, res) => {
  require('../workers/newsWorker').scanAllSources().then(results => {
    logger.db.info('admin', 'סריקה כוללת הושלמה', { sources: results.length });
  });
  res.json({ success: true, message: 'סריקה כוללת התחילה ברקע' });
});

// === סטטיסטיקות ===
router.get('/stats', authMiddleware, async (req, res) => {
  const result = await db.query(`
    SELECT
      (SELECT COUNT(*) FROM articles WHERE is_deleted = false) as total_articles,
      (SELECT COUNT(*) FROM articles WHERE ingested_at > NOW() - INTERVAL '24h') as articles_today,
      (SELECT COUNT(*) FROM articles WHERE audio_file_path IS NOT NULL) as with_audio,
      (SELECT COUNT(*) FROM listeners) as total_listeners,
      (SELECT COUNT(*) FROM listen_history WHERE listened_at > NOW() - INTERVAL '24h') as listens_today,
      (SELECT COUNT(*) FROM listen_history) as total_listens,
      (SELECT title FROM articles ORDER BY listen_count DESC LIMIT 1) as top_article,
      (SELECT COUNT(*) FROM news_sources WHERE is_active = true) as active_sources
  `);
  res.json(result.rows[0]);
});

// === מרכז האוטומציות ===
router.use('/automation', authMiddleware, require('./automation'));

module.exports = router;
module.exports.authMiddleware = authMiddleware;
