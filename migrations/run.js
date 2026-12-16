/**
 * מריץ מיגרציות בטוח:
 *  - מתעד בטבלת schema_migrations מה כבר הורץ (לא מריץ שוב).
 *  - מריץ כל קובץ בטרנזקציה אחת, תחת נעילה (advisory lock) – בטוח גם אם שני תהליכים עולים יחד.
 *  - לעולם לא מוחק טבלאות או נתונים.
 *  - מסד קיים שנוצר לפני המנגנון הזה (טבלת articles קיימת): 001 מסומן כבוצע בלי להריץ אותו שוב,
 *    כי הוא מכניס מחדש את מקורות ברירת המחדל בכל הרצה.
 */
require('dotenv').config();
const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');

function buildPool() {
  return new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false,
    max: 1,
    connectionTimeoutMillis: 10000,
  });
}

async function runMigrations({ log = console.log } = {}) {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL לא מוגדר');
  const pool = buildPool();
  const client = await pool.connect();
  const applied = [];
  try {
    await client.query('SELECT pg_advisory_lock(727001)');
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT NOW(), note TEXT)`);

    const files = fs.readdirSync(__dirname).filter(f => /^\d+_.*\.sql$/.test(f)).sort();
    const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map(r => r.name));

    if (done.size === 0) {
      const legacy = await client.query(`SELECT to_regclass('public.articles') AS t`);
      if (legacy.rows[0].t) {
        await client.query(`INSERT INTO schema_migrations(name, note) VALUES ('001_initial_schema.sql','baseline: schema already existed') ON CONFLICT DO NOTHING`);
        done.add('001_initial_schema.sql');
        log('ℹ️  מסד קיים זוהה - 001 סומן כבוצע (ללא הרצה חוזרת)');
      }
    }

    for (const file of files) {
      if (done.has(file)) continue;
      const sql = fs.readFileSync(path.join(__dirname, file), 'utf8');
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations(name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
        log(`✅ מיגרציה הורצה: ${file}`);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw new Error(`מיגרציה ${file} נכשלה: ${err.message}`);
      }
    }
    if (!applied.length) log('✅ מסד הנתונים מעודכן - אין מיגרציות חדשות');
    return applied;
  } finally {
    await client.query('SELECT pg_advisory_unlock(727001)').catch(() => {});
    client.release();
    await pool.end();
  }
}

module.exports = { runMigrations };

if (require.main === module) {
  runMigrations().then(() => process.exit(0)).catch(err => {
    console.error('❌ שגיאה במיגרציה:', err.message);
    process.exit(1);
  });
}
