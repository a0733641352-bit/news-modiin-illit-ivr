/** מרכז האוטומציות - API (כל הנתיבים מוגנים ב-authMiddleware של הניהול). */
const express = require('express');
const rateLimit = require('express-rate-limit');
const db = require('../db');
const logger = require('../logger');
const scheduler = require('../automation/scheduler');
const monitor = require('../automation/monitor');
const publisher = require('../automation/publisher');
const hadashot = require('../automation/hadashot');

const router = express.Router();
router.use(rateLimit({ windowMs: 60000, max: 300, standardHeaders: true, legacyHeaders: false }));

const audit = (req, msg, extra = {}) => logger.db.info('admin', `[מרכז אוטומציות] ${msg}`, { admin: req.admin?.username, ...extra });
const num = (v, d, max = 500) => Math.min(Math.max(parseInt(v) || d, 1), max);

router.get('/overview', async (req, res) => res.json(await monitor.overview()));
router.get('/tasks', async (req, res) => res.json(await scheduler.listTasks()));

router.post('/tasks/:name/run', async (req, res) => {
  const name = req.params.name;
  const tasks = await scheduler.listTasks();
  if (!tasks.find(t => t.name === name && t.registered)) return res.status(404).json({ error: 'משימה לא קיימת' });
  audit(req, `הפעלה ידנית: ${name}`);
  if (req.query.wait === 'true') return res.json(await scheduler.execute(name, 'manual'));
  scheduler.execute(name, 'manual').catch(() => {});
  res.status(202).json({ accepted: true, message: `המשימה ${name} התחילה ברקע` });
});

router.post('/tasks/:name/enable', async (req, res) => { await scheduler.setEnabled(req.params.name, true); audit(req, `הופעלה משימה ${req.params.name}`); res.json({ ok: true }); });
router.post('/tasks/:name/disable', async (req, res) => { await scheduler.setEnabled(req.params.name, false); audit(req, `הושהתה משימה ${req.params.name}`); res.json({ ok: true }); });
router.put('/tasks/:name/interval', async (req, res) => {
  try { await scheduler.setInterval(req.params.name, req.body?.seconds); audit(req, `שונה מרווח ${req.params.name} ל-${req.body?.seconds} שניות`); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

router.get('/runs', async (req, res) => {
  const { task, status } = req.query;
  const params = []; let where = 'WHERE 1=1';
  if (task) { params.push(task); where += ` AND task_name=$${params.length}`; }
  if (status) { params.push(status); where += ` AND status=$${params.length}`; }
  params.push(num(req.query.limit, 100));
  res.json((await db.query(`SELECT id, task_name, trigger, attempt, status, started_at, finished_at, duration_ms, result, error FROM automation_runs ${where} ORDER BY id DESC LIMIT $${params.length}`, params)).rows);
});
router.get('/faults', async (req, res) => res.json((await db.query(
  `SELECT id, task_name, trigger, attempt, status, started_at, duration_ms, error FROM automation_runs WHERE status IN ('error','timeout') ORDER BY id DESC LIMIT $1`, [num(req.query.limit, 100)])).rows));
router.get('/logs', async (req, res) => {
  const params = [num(req.query.limit, 100, 1000)]; let where = '';
  if (req.query.level) { params.push(req.query.level); where = `WHERE level=$2`; }
  res.json((await db.query(`SELECT id, level, category, message, details, created_at FROM system_logs ${where} ORDER BY id DESC LIMIT $1`, params)).rows);
});

// קבצי שמע: מה הועלה ומה ממתין
router.get('/audio', async (req, res) => res.json(await publisher.status({ listLimit: num(req.query.limit, 50, 300) })));
router.post('/audio/retry-failed', async (req, res) => { audit(req, 'ניסיון חוזר לקבצים שנכשלו'); res.json(await publisher.retryFailed()); });
router.post('/audio/refresh-intro', async (req, res) => {
  try { audit(req, 'רענון פתיח שעה'); res.json(await publisher.refreshIntro({ force: true })); } catch (e) { res.status(502).json({ error: e.message }); }
});

// ניסיון תיקון: בדיקת מערכת + ניסיון חוזר להעלאות + סריקה
router.post('/repair', async (req, res) => {
  audit(req, 'ניסיון תיקון תקלה');
  const out = {};
  out.retryFailedUploads = await publisher.retryFailed().catch(e => ({ error: e.message }));
  for (const t of ['db_check', 'archive_integrity', 'publish_audio', 'scan_news']) out[t] = await scheduler.execute(t, 'recovery');
  res.json(out);
});
router.post('/health-check', async (req, res) => {
  audit(req, 'בדיקת מערכת ידנית');
  const out = {};
  for (const t of ['db_check', 'server_health', 'api_check', 'error_watch']) out[t] = await scheduler.execute(t, 'manual');
  res.json(out);
});
router.post('/archive/sync', async (req, res) => {
  audit(req, 'סנכרון ארכיון ידני');
  scheduler.execute('archive_sync', 'manual').catch(() => {});
  res.status(202).json({ accepted: true });
});
router.get('/probe-source', async (req, res) => {
  const src = await hadashot.getHadashotSource();
  if (!src) return res.status(404).json({ error: 'אין מקור hadashot פעיל' });
  res.json(await hadashot.probe(src));
});

module.exports = router;
