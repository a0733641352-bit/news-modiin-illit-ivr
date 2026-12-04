const express = require('express');
const router = express.Router();
const db = require('../db');

router.get('/', async (req, res) => {
  const result = await db.query(
    `SELECT id, name, url, source_type, is_active, scan_interval_minutes,
     last_scanned_at, last_success_at, total_articles, error_count, success_rate
     FROM news_sources ORDER BY id`
  );
  res.json(result.rows);
});

module.exports = router;
