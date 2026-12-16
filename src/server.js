/**
 * שרת ראשי - מודיעין עילית אונליין
 */

require('dotenv').config();
require('express-async-errors');   // שגיאה אסינכרונית בנתיב = תשובת 500, לא קריסת תהליך
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
const logger = require('./logger');
const db = require('./db');

// רשת ביטחון: כשל לא מטופל לא מפיל את השרת (נרשם ללוג)
process.on('unhandledRejection', err => logger.error(`unhandledRejection: ${err && err.stack || err}`));
process.on('uncaughtException', err => logger.error(`uncaughtException: ${err && err.stack || err}`));

const app = express();
const PORT = process.env.PORT || 3000;

// === Middleware ===
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: process.env.ALLOWED_ORIGINS || '*' }));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, '../public')));

// Rate limiting
const limiter = rateLimit({ windowMs: 60000, max: 200, message: 'יותר מדי בקשות' });
app.use('/api/', limiter);

// === Routes ===
const adminRoutes = require('./api/admin');
const articlesRoutes = require('./api/articles');
const sourcesRoutes = require('./api/sources');
const ivrRoutes = require('./yemot/ivr-handler');

app.use('/api/admin', adminRoutes);
app.use('/api/articles', articlesRoutes);
app.use('/api/sources', sourcesRoutes);
app.use('/ivr', ivrRoutes); // ימות המשיח
app.use('/ivr/ext', require('./yemot/ivr-extended'));

// === Health Check ===
app.get('/health', async (req, res) => {
  const dbHealth = await db.healthCheck();
  res.json({
    status: 'ok',
    service: 'מודיעין עילית אונליין',
    version: '2.0.0',
    timestamp: new Date().toISOString(),
    db: dbHealth,
  });
});

// === Dashboard ===
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/index.html'));
});

// === טיפול בשגיאות (אחרון) ===
app.use((err, req, res, next) => {
  logger.error(`שגיאת בקשה ${req.method} ${req.path}: ${err.message}`);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'שגיאת שרת' });
});

// === הפעלת Worker ===
if (process.env.RUN_WORKER !== 'false') {
  const { startWorker } = require('./workers/newsWorker');
  startWorker().catch(err => logger.error(`הפעלת ה-worker נכשלה: ${err.message}`));
}

// === הפעלת שרת ===
app.listen(PORT, () => {
  logger.info(`מודיעין עילית אונליין פועל על פורט ${PORT}`);
});

module.exports = app;

