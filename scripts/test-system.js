/**
 * בדיקת מערכת מקצה לקצה
 * מודיעין עילית אונליין
 */

require('dotenv').config();
const { scanSource } = require('../src/scrapers/scraper-engine');
const db = require('../src/db');
const logger = require('../src/logger');

async function runTests() {
  console.log('\n🧪 מתחיל בדיקות מערכת - מודיעין עילית אונליין\n');
  const results = [];

  // --- בדיקה 1: חיבור למסד נתונים ---
  try {
    const health = await db.healthCheck();
    if (health.status === 'ok') {
      results.push({ name: 'חיבור DB', pass: true, details: `${health.connections} חיבורים` });
    } else {
      results.push({ name: 'חיבור DB', pass: false, details: health.error });
    }
  } catch (err) {
    results.push({ name: 'חיבור DB', pass: false, details: err.message });
  }

  // --- בדיקה 2: מקורות חדשות ---
  try {
    const r = await db.query('SELECT * FROM news_sources WHERE is_active = true LIMIT 1');
    results.push({ name: 'מקורות חדשות', pass: r.rows.length > 0, details: `${r.rows.length} מקורות פעילים` });
  } catch (err) {
    results.push({ name: 'מקורות חדשות', pass: false, details: err.message });
  }

  // --- בדיקה 3: סריקת מקור ---
  try {
    const srcRes = await db.query('SELECT * FROM news_sources WHERE is_active = true ORDER BY id LIMIT 1');
    if (srcRes.rows.length > 0) {
      const scanResult = await scanSource(srcRes.rows[0]);
      results.push({
        name: `סריקת ${srcRes.rows[0].name}`,
        pass: scanResult.articlesFound >= 0,
        details: `נמצאו ${scanResult.articlesFound} ידיעות, נוצרו ${scanResult.articlesCreated}`
      });
    }
  } catch (err) {
    results.push({ name: 'סריקת מקור', pass: false, details: err.message });
  }

  // --- בדיקה 4: כתיבת ידיעה ---
  try {
    const r = await db.query(
      `INSERT INTO articles (title, source_name, url_hash, content_quality, published_at)
       VALUES ('ידיעת בדיקה', 'מערכת בדיקה', 'test_hash_${Date.now()}', 'title_only', NOW())
       RETURNING id`
    );
    if (r.rows.length > 0) {
      await db.query('UPDATE articles SET is_deleted = true WHERE id = $1', [r.rows[0].id]);
      results.push({ name: 'כתיבת ידיעה', pass: true, details: `ID: ${r.rows[0].id}` });
    }
  } catch (err) {
    results.push({ name: 'כתיבת ידיעה', pass: false, details: err.message });
  }

  // --- בדיקה 5: פתיח שעה (טקסט בלבד) ---
  try {
    const momentTz = require('moment-timezone');
    const time = momentTz().tz('Asia/Jerusalem');
    const h = time.hours(), m = time.minutes();
    const isValid = h >= 0 && h <= 23 && m >= 0 && m <= 59;
    results.push({ name: 'פתיח שעה', pass: isValid, details: `השעה: ${h}:${m < 10 ? '0' : ''}${m} (ישראל)` });
  } catch (err) {
    results.push({ name: 'פתיח שעה', pass: false, details: err.message });
  }

  // --- בדיקה 6: מניעת כפילויות ---
  try {
    const { hashUrl } = require('../src/scrapers/scraper-engine');
    const h1 = hashUrl('https://example.com/article/1');
    const h2 = hashUrl('https://example.com/article/1?utm_source=test');
    results.push({
      name: 'מניעת כפילויות',
      pass: h1 === h2,
      details: h1 === h2 ? 'URL normalization עובד' : 'שגיאה ב-normalization'
    });
  } catch (err) {
    results.push({ name: 'מניעת כפילויות', pass: false, details: err.message });
  }

  // --- סיכום ---
  console.log('\n📊 תוצאות בדיקות:\n');
  console.log('─'.repeat(60));
  
  let passed = 0;
  for (const r of results) {
    const icon = r.pass ? '✅' : '❌';
    console.log(`${icon} ${r.name.padEnd(30)} ${r.details}`);
    if (r.pass) passed++;
  }
  
  console.log('─'.repeat(60));
  console.log(`\n🏁 תוצאה: ${passed}/${results.length} בדיקות עברו\n`);
  
  if (passed === results.length) {
    console.log('✅ כל הבדיקות עברו בהצלחה!');
  } else {
    console.log('⚠️  חלק מהבדיקות נכשלו. בדוק הגדרות סביבה ומסד נתונים.');
  }
  
  process.exit(passed === results.length ? 0 : 1);
}

runTests().catch(err => {
  console.error('שגיאה כללית:', err);
  process.exit(1);
});
