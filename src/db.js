const { Pool } = require('pg');
const logger = require('./logger');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

pool.on('error', (err) => {
  logger.error('שגיאת מאגר חיבורים', { error: err.message });
});

async function query(text, params) {
  const start = Date.now();
  try {
    const res = await pool.query(text, params);
    const duration = Date.now() - start;
    if (duration > 1000) {
      logger.warn('שאילתה איטית', { duration, query: text.substring(0, 100) });
    }
    return res;
  } catch (err) {
    logger.error('שגיאת שאילתה', { error: err.message, query: text.substring(0, 100) });
    throw err;
  }
}

async function getClient() {
  return pool.connect();
}

async function healthCheck() {
  try {
    await pool.query('SELECT 1');
    return { status: 'ok', connections: pool.totalCount };
  } catch (err) {
    return { status: 'error', error: err.message };
  }
}

module.exports = { query, getClient, pool, healthCheck };
