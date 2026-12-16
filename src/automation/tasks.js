const scheduler = require('./scheduler');
const db = require('../db');
const hadashot = require('./hadashot');
const publisher = require('./publisher');
const maintenance = require('./maintenance');
const monitor = require('./monitor');

/** סריקת כל המקורות הפעילים שהגיע זמנם. המקור הראשי (hadashot) נסרק בכל הרצה (כל 5 דקות). */
async function scanNews({ signal }) {
  const sources = (await db.query(`SELECT * FROM news_sources WHERE is_active ORDER BY (source_type='hadashot') DESC, id`)).rows;
  const { scanSource } = require('../scrapers/scraper-engine');
  const summary = { sources: 0, created: 0, updated: 0, failed: 0, details: [] };
  const errors = [];
  for (const s of sources) {
    if (signal?.aborted) break;
    const primary = s.source_type === 'hadashot';
    if (!primary && s.last_scanned_at && (Date.now() - new Date(s.last_scanned_at)) / 60000 < s.scan_interval_minutes) continue;
    try {
      const r = primary ? await hadashot.scanHadashot(s, { signal }) : await scanSource(s);
      summary.sources++;
      summary.created += r.created ?? r.articlesCreated ?? 0;
      summary.updated += r.updated ?? r.articlesUpdated ?? 0;
      summary.failed += r.failed ?? r.errors ?? 0;
      if (primary) summary.details.push({ source: s.name, ...r });
    } catch (e) { errors.push(`${s.name}: ${e.message}`); if (primary) summary.details.push({ source: s.name, error: e.message }); }
    if (!primary) await new Promise(r => setTimeout(r, 1500));
  }
  if (errors.length && (summary.sources === 0 || errors.some(e => e.startsWith('חדשות מודיעין עילית')))) throw new Error(errors.join(' | '));
  if (errors.length) summary.nonCriticalErrors = errors;
  return summary;
}

async function archiveSync({ signal }) {
  const src = await hadashot.getHadashotSource();
  if (!src) throw new Error('לא הוגדר מקור hadashot פעיל');
  const r = await hadashot.importArchive(src, { signal });
  return { ...r, nextInSeconds: r.remaining > 0 ? Number(process.env.ARCHIVE_CONTINUE_SECONDS || 120) : undefined };
}

function registerAll() {
  const T = (name, description, intervalSeconds, handler, extra = {}) => scheduler.register({ name, description, intervalSeconds, handler, ...extra });
  T('scan_news', 'סריקת אתר החדשות וזיהוי ידיעות חדשות ועדכונים', 300, scanNews, { timeoutMs: 4 * 60e3, retries: 1, startDelaySeconds: 15 });
  T('publish_audio', 'הפקת קובצי שמע והעלאתם לשלוחת השמעת הקבצים בימות המשיח', 60, () => publisher.publishCycle(), { timeoutMs: 6 * 60e3, retries: 0, startDelaySeconds: 30 });
  T('archive_sync', 'סנכרון/השלמת הארכיון המלא מהאתר (בקבוצות, ממשיך אוטומטית)', 3600, archiveSync, { timeoutMs: 10 * 60e3, retries: 0, startDelaySeconds: 60 });
  T('db_check', 'בדיקת חיבור, טבלאות, שדות ושמירת נתונים במסד הנתונים', 900, () => maintenance.dbCheck(), { timeoutMs: 60e3, retries: 1, startDelaySeconds: 20 });
  T('server_health', 'בדיקת זמינות השרת וממשק הניהול', 300, () => monitor.serverHealth(), { timeoutMs: 30e3, retries: 1, startDelaySeconds: 45 });
  T('api_check', 'בדיקת שירותי API: ימות המשיח, Gemini, אתר המקור', 900, () => monitor.apiCheck(), { timeoutMs: 60e3, retries: 0, startDelaySeconds: 90 });
  T('duplicates_check', 'דוח כפילויות (דיווח בלבד, ללא מחיקה)', 86400, () => maintenance.duplicatesCheck(), { timeoutMs: 120e3, retries: 0, startDelaySeconds: 120 });
  T('archive_integrity', 'שלמות הארכיון, תיקונים בטוחים והשוואה לשלוחה', 86400, () => maintenance.archiveIntegrity(), { timeoutMs: 180e3, retries: 0, startDelaySeconds: 150 });
  T('cleanup_logs', 'ניקוי לוגים והיסטוריית הרצות ישנים לפי מדיניות שמירה', 86400, () => maintenance.cleanupLogs(), { timeoutMs: 120e3, retries: 0, startDelaySeconds: 180 });
  T('error_watch', 'בדיקת שגיאות מערכת, סריקה תקועה והתראות', 300, () => monitor.errorWatch(), { timeoutMs: 30e3, retries: 0, startDelaySeconds: 60 });
}

module.exports = { registerAll, scanNews, archiveSync };
