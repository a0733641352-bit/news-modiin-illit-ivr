const express = require('express');
const router = express.Router();
const db = require('../db');

router.get('/', async (req, res) => {
  const { page = 0, limit = 20, category, neighborhood, emergency, date, from, to } = req.query;
  
  let where = 'WHERE a.is_deleted = false';
  const params = [];
  
  if (category) { params.push(category); where += ` AND a.category = $${params.length}`; }
  if (neighborhood) { params.push(neighborhood); where += ` AND a.neighborhood = $${params.length}`; }
  if (emergency === 'true') where += ' AND a.is_emergency = true';
  const isDay = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  if (isDay(date)) { params.push(date); where += ` AND a.published_date = $${params.length}`; }
  if (isDay(from)) { params.push(from); where += ` AND a.published_date >= $${params.length}`; }
  if (isDay(to)) { params.push(to); where += ` AND a.published_date <= $${params.length}`; }
  
  const lim = Math.min(Math.max(parseInt(limit) || 20, 1), 200);
  params.push(lim, (parseInt(page) || 0) * lim);
  
  const result = await db.query(
    `SELECT a.id, a.title, a.summary, a.source_name, a.category, a.neighborhood,
     a.published_at, a.listen_count, a.is_emergency,
     a.audio_file_path IS NOT NULL as has_audio
     FROM articles a ${where}
     ORDER BY a.is_emergency DESC, a.published_at DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  
  res.json(result.rows);
});

router.get('/latest', async (req, res) => {
  const result = await db.query(
    `SELECT id, title, summary, source_name, category, published_at, listen_count
     FROM articles WHERE is_deleted = false
     ORDER BY published_at DESC LIMIT 10`
  );
  res.json(result.rows);
});

router.get('/emergency', async (req, res) => {
  const result = await db.query(
    `SELECT * FROM emergency_messages 
     WHERE is_active = true AND starts_at <= NOW() AND (ends_at IS NULL OR ends_at > NOW())
     ORDER BY priority DESC`
  );
  res.json(result.rows);
});

router.get('/archive/:year/:month', async (req, res) => {
  const { year, month } = req.params;
  const result = await db.query(
    `SELECT id, title, source_name, published_at, category
     FROM articles WHERE is_deleted = false
     AND EXTRACT(YEAR FROM published_at) = $1
     AND EXTRACT(MONTH FROM published_at) = $2
     ORDER BY published_at DESC`,
    [year, month]
  );
  res.json(result.rows);
});

router.get('/search', async (req, res) => {
  const { q } = req.query;
  if (!q) return res.json([]);
  
  const result = await db.query(
    `SELECT id, title, summary, source_name, published_at
     FROM articles WHERE is_deleted = false
     AND (title ILIKE $1 OR content ILIKE $1 OR summary ILIKE $1)
     ORDER BY published_at DESC LIMIT 20`,
    [`%${q}%`]
  );
  res.json(result.rows);
});

router.get('/:id', async (req, res) => {
  const result = await db.query(
    'SELECT * FROM articles WHERE id = $1 AND is_deleted = false',
    [req.params.id]
  );
  if (!result.rows.length) return res.status(404).json({ error: 'ידיעה לא נמצאה' });
  res.json(result.rows[0]);
});

module.exports = router;
