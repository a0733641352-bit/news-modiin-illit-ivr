/** ניטור: שרת, ממשק ניהול, מסד נתונים, סריקה, ידיעות חדשות, שגיאות, ימות המשיח, API חיצוניים. */
const axios = require('axios');
const db = require('../db');
const { yemotClient } = require('../yemot/yemot-client');
const scheduler = require('./scheduler');
const { getState } = require('./maintenance');
const publisher = require('./publisher');

const port = () => process.env.PORT || 3000;

async function serverHealth() {
  const t0 = Date.now();
  const base = `http://127.0.0.1:${port()}`;
  const health = await axios.get(`${base}/health`, { timeout: 5000 });
  const admin = await axios.get(`${base}/automation.html`, { timeout: 5000, validateStatus: () => true });
  const out = {
    healthEndpoint: health.status, adminUi: admin.status, responseMs: Date.now() - t0,
    uptimeSeconds: Math.round(process.uptime()), rssMb: Math.round(process.memoryUsage().rss / 1048576),
  };
  if (admin.status !== 200) throw new Error(`ממשק הניהול לא נגיש (HTTP ${admin.status})`);
  if (health.data?.db?.status !== 'ok') throw new Error(`מסד הנתונים מדווח על שגיאה: ${health.data?.db?.error}`);
  return out;
}

async function apiCheck() {
  const out = {};
  const probe = async (name, fn) => { const t = Date.now(); try { const r = await fn(); out[name] = { status: 'ok', ms: Date.now() - t, ...r }; } catch (e) { out[name] = { status: 'error', error: e.message, ms: Date.now() - t }; } };

  if (process.env.YEMOT_TOKEN) await probe('yemot', async () => { const h = await yemotClient.healthCheck(); if (!h.connected) throw new Error(h.error || 'לא מחובר'); return {}; });
  else out.yemot = { status: 'not_configured' };

  if (process.env.GEMINI_API_KEY) {
    const base = process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com';
    await probe('gemini', async () => { await axios.get(`${base}/v1beta/models`, { timeout: 10000, headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY }, params: { pageSize: 1 } }); return {}; });
  } else out.gemini = { status: 'not_configured' };

  const src = (await db.query(`SELECT url FROM news_sources WHERE source_type='hadashot' AND is_active LIMIT 1`)).rows[0];
  if (src) await probe('newsSource', async () => { const r = await axios.get(src.url, { timeout: 15000 }); return { http: r.status }; });

  const bad = Object.entries(out).filter(([, v]) => v.status === 'error').map(([k, v]) => `${k}: ${v.error}`);
  if (bad.length) { const e = new Error(`תקלות API: ${bad.join(' | ')}`); e.details = out; throw e; }
  return out;
}

/** בדיקת סריקה, ידיעות חדשות ושגיאות - ממצאים נרשמים כהתראות. */
async function errorWatch() {
  const alerts = [];
  const scan = (await db.query(`SELECT * FROM automation_tasks WHERE name='scan_news'`)).rows[0];
  if (scan?.enabled) {
    const lastOk = (await db.query(`SELECT MAX(finished_at) t FROM automation_runs WHERE task_name='scan_news' AND status='ok'`)).rows[0].t;
    const limitMs = scan.interval_seconds * 1000 * 3 + 60000;
    if (!lastOk) { if (Date.now() - Date.parse(scan.updated_at) > limitMs) alerts.push('לא הייתה אף סריקה מוצלחת'); }
    else if (Date.now() - new Date(lastOk) > limitMs) alerts.push(`הסריקה האחרונה שהצליחה הייתה לפני ${Math.round((Date.now() - new Date(lastOk)) / 60000)} דקות`);
  }
  const hrs = Number(process.env.NO_NEWS_ALERT_HOURS || 12);
  const latest = (await db.query(`SELECT MAX(ingested_at) t FROM articles`)).rows[0].t;
  if (latest && Date.now() - new Date(latest) > hrs * 3600e3) alerts.push(`לא נקלטה ידיעה חדשה ב-${hrs} השעות האחרונות (ייתכן תקין בשבת/חג)`);
  const failing = (await db.query(`SELECT name, last_error FROM automation_tasks WHERE enabled AND last_status IN ('error','timeout')`)).rows;
  for (const f of failing) alerts.push(`משימה ${f.name} נכשלה: ${String(f.last_error).slice(0, 120)}`);
  const failedUploads = (await db.query(`SELECT COUNT(*)::int n FROM audio_publish_queue WHERE status='failed'`)).rows[0].n;
  if (failedUploads) alerts.push(`${failedUploads} קבצי שמע נכשלו סופית בהעלאה`);
  const reg = await getState('article_count_regression');
  if (reg) alerts.push(`אזהרת איבוד נתונים: ${reg}`);
  const errs = (await db.query(`SELECT COUNT(*)::int n FROM system_logs WHERE level='error' AND created_at > NOW() - INTERVAL '1 hour'`)).rows[0].n;
  const res = { alerts, errorsLastHour: errs };
  if (alerts.length) { const e = new Error(alerts.join(' | ')); e.details = res; throw e; }
  return res;
}

async function overview() {
  const q = async (sql, p) => (await db.query(sql, p)).rows[0];
  const tasks = await scheduler.listTasks();
  const scanTask = tasks.find(t => t.name === 'scan_news');
  const counts = await q(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE is_deleted=false)::int AS active,
      COUNT(*) FILTER (WHERE ingested_at > NOW() - INTERVAL '24 hours')::int AS new_24h,
      COUNT(*) FILTER (WHERE content_updated_at > NOW() - INTERVAL '24 hours')::int AS updated_24h,
      COUNT(*) FILTER (WHERE content_quality='full')::int AS full_content FROM articles`);
  const runs24 = await q(`SELECT COUNT(*)::int total, COUNT(*) FILTER (WHERE status IN ('error','timeout'))::int errors FROM automation_runs WHERE started_at > NOW() - INTERVAL '24 hours' AND status <> 'running'`);
  const lastScan = await q(`SELECT finished_at, result FROM automation_runs WHERE task_name='scan_news' AND status='ok' ORDER BY id DESC LIMIT 1`);
  const lastApi = await q(`SELECT status, result, error, finished_at FROM automation_runs WHERE task_name='api_check' ORDER BY id DESC LIMIT 1`);
  const lastDb = await q(`SELECT status, result, error, finished_at FROM automation_runs WHERE task_name='db_check' ORDER BY id DESC LIMIT 1`);
  const lastWatch = await q(`SELECT status, result, error FROM automation_runs WHERE task_name='error_watch' ORDER BY id DESC LIMIT 1`);
  let dbOk = true, dbMs = null; { const t = Date.now(); try { await db.query('SELECT 1'); dbMs = Date.now() - t; } catch { dbOk = false; } }
  const spoolDir = require('./hadashot').spoolDir();
  let spool = 0; try { spool = require('fs').readdirSync(spoolDir).filter(f => f.endsWith('.json')).length; } catch { /* אין תיקייה */ }
  return {
    now: new Date().toISOString(),
    server: { status: 'ok', uptimeSeconds: Math.round(process.uptime()), rssMb: Math.round(process.memoryUsage().rss / 1048576), node: process.version },
    database: { status: dbOk ? 'ok' : 'error', latencyMs: dbMs, lastCheck: lastDb || null },
    automation: { tasksTotal: tasks.length, enabled: tasks.filter(t => t.enabled).length, paused: tasks.filter(t => !t.enabled).length, running: tasks.filter(t => t.running).map(t => t.name), schedulerDbDown: scheduler.dbDown },
    scan: { lastSuccessAt: lastScan?.finished_at || null, lastResult: lastScan?.result || null, nextRunAt: scanTask?.next_run_at || null, intervalSeconds: scanTask?.interval_seconds || null, lastStatus: scanTask?.last_status || null, lastError: scanTask?.last_error || null },
    articles: { total: counts.total, archived: counts.active, collectedLast24h: counts.new_24h, updatedLast24h: counts.updated_24h, fullContent: counts.full_content },
    errors: { automationRuns24h: runs24.total, failedRuns24h: runs24.errors, recentInMemory: scheduler.recentErrors.slice(0, 5) },
    spoolPending: spool,
    externalApis: lastApi ? { checkedAt: lastApi.finished_at, status: lastApi.status, details: lastApi.result || lastApi.error } : null,
    watch: lastWatch || null,
    ivr: await publisher.status({ listLimit: 10 }),
  };
}

module.exports = { serverHealth, apiCheck, errorWatch, overview };
