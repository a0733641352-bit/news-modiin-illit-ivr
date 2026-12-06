const winston = require('winston');
const path = require('path');
const fs = require('fs');

const logDir = process.env.LOG_DIR || './logs';
if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });

const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    winston.format.errors({ stack: true }),
    winston.format.json()
  ),
  transports: [
    new winston.transports.File({
      filename: path.join(logDir, 'error.log'),
      level: 'error',
      maxsize: 10 * 1024 * 1024,
      maxFiles: 5,
    }),
    new winston.transports.File({
      filename: path.join(logDir, 'combined.log'),
      maxsize: 20 * 1024 * 1024,
      maxFiles: 10,
    }),
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.printf(({ timestamp, level, message, ...meta }) => {
          const metaStr = Object.keys(meta).length ? ' ' + JSON.stringify(meta) : '';
          return `${timestamp} [${level}] ${message}${metaStr}`;
        })
      ),
    }),
  ],
});

// שמירה ב-DB (אסינכרונית, לא חוסמת)
async function logToDb(level, category, message, details = {}) {
  try {
    const db = require('./db');
    await db.query(
      `INSERT INTO system_logs (level, category, message, details) VALUES ($1, $2, $3, $4)`,
      [level, category, message, JSON.stringify(details)]
    );
  } catch { /* לא נכשל בגלל לוג */ }
}

const dbLogger = {
  info: (category, message, details) => { logger.info(message, { category, ...details }); logToDb('info', category, message, details); },
  warn: (category, message, details) => { logger.warn(message, { category, ...details }); logToDb('warn', category, message, details); },
  error: (category, message, details) => { logger.error(message, { category, ...details }); logToDb('error', category, message, details); },
};

module.exports = { ...logger, db: dbLogger };
