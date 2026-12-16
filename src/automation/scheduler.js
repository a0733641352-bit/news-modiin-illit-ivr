/**
 * מנהל משימות אוטומטי.
 *  - תזמון לפי טבלת automation_tasks (ניתן לשינוי בזמן ריצה: interval / הפעלה / השהיה) - לא תלוי בגולש.
 *  - אין הרצה מקבילה של אותה משימה: דגל בתהליך + נעילת PostgreSQL (advisory lock) למקרה של כמה מופעים.
 *  - Timeout לכל משימה, ניסיונות חוזרים מוגבלים (בלי לולאות אינסופיות), תיעוד כל ניסיון ב-automation_runs.
 *  - שום כשל במסד הנתונים לא מפיל את התהליך.
 */
const db = require('../db');
const logger = require('../logger');

const TICK_MS = Number(process.env.SCHEDULER_TICK_MS || 5000);

function withTimeout(promise, ms, onTimeout) {
  let t;
  const timeout = new Promise((_, rej) => { t = setTimeout(() => { onTimeout?.(); const e = new Error(`חריגה מזמן מקסימלי (${Math.round(ms / 1000)} שניות)`); e.code = 'TASK_TIMEOUT'; rej(e); }, ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}
const delay = ms => new Promise(r => setTimeout(r, ms));
const trunc = (s, n = 2000) => String(s ?? '').slice(0, n);

class Scheduler {
  constructor() {
    this.defs = new Map();
    this.running = new Map();      // name -> {startedAt}
    this.timer = null;
    this.ready = false;
    this.recentErrors = [];        // זיכרון - לשעה שה-DB לא זמין
    this.dbDown = false;
  }

  register(def) {
    this.defs.set(def.name, { timeoutMs: 120000, retries: 1, retryDelaysMs: [5000, 20000], ...def });
  }

  _remember(msg) {
    this.recentErrors.unshift({ at: new Date().toISOString(), message: trunc(msg, 300) });
    this.recentErrors.length = Math.min(this.recentErrors.length, 50);
  }

  async init() {
    for (const d of this.defs.values()) {
      await db.query(
        `INSERT INTO automation_tasks (name, description, interval_seconds, next_run_at)
         VALUES ($1,$2,$3, NOW() + ($4 || ' seconds')::interval)
         ON CONFLICT (name) DO UPDATE SET description = EXCLUDED.description`,
        [d.name, d.description || '', d.intervalSeconds, String(d.startDelaySeconds ?? 10)]);
    }
    // משימה שנתקעה במצב "רץ" כי התהליך נפל - מנקים סימון ישן
    await db.query(`UPDATE automation_tasks SET last_status='interrupted' WHERE last_status='running'`);
    this.ready = true;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick().catch(() => {}), TICK_MS);
    this.timer.unref?.();
    logger.info(`מנהל המשימות פעיל (${this.defs.size} משימות, בדיקה כל ${TICK_MS / 1000} שניות)`);
  }

  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  async tick() {
    let rows;
    try {
      rows = (await db.query(`SELECT name FROM automation_tasks WHERE enabled AND (next_run_at IS NULL OR next_run_at <= NOW())`)).rows;
      if (this.dbDown) { this.dbDown = false; logger.info('החיבור למסד הנתונים חזר'); }
    } catch (err) {
      if (!this.dbDown) { this.dbDown = true; this._remember(`DB לא זמין: ${err.message}`); logger.error(`מנהל המשימות: מסד הנתונים לא זמין - ${err.message}`); }
      return;
    }
    for (const { name } of rows) {
      if (this.defs.has(name) && !this.running.has(name)) this.execute(name, 'schedule').catch(() => {});
    }
  }

  async _record(sql, params) { try { return await db.query(sql, params); } catch (e) { this._remember(`רישום נכשל: ${e.message}`); return null; } }

  /** מריץ משימה. מחזיר {status, result|error}. לא זורק. */
  async execute(name, trigger = 'manual') {
    const def = this.defs.get(name);
    if (!def) return { status: 'error', error: 'משימה לא קיימת' };
    if (this.running.has(name)) return { status: 'skipped', reason: 'המשימה כבר רצה' };
    this.running.set(name, { startedAt: Date.now() });

    // נעילה בין מופעים (Render עלול להרים שני מופעים בזמן פריסה)
    let lockClient = null;
    try {
      lockClient = await db.getClient();
      const lk = await lockClient.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', ['task:' + name]);
      if (!lk.rows[0].ok) { lockClient.release(); lockClient = null; this.running.delete(name); return { status: 'skipped', reason: 'רצה במופע אחר' }; }
    } catch (err) {
      if (lockClient) lockClient.release(true);
      this.running.delete(name);
      this._remember(`${name}: נעילה נכשלה - ${err.message}`);
      return { status: 'error', error: 'מסד הנתונים לא זמין: ' + err.message };
    }

    const started = Date.now();
    await this._record(`UPDATE automation_tasks SET last_started_at=NOW(), last_status='running' WHERE name=$1`, [name]);

    let final = { status: 'error', error: 'unknown' };
    const maxAttempts = 1 + Math.max(0, def.retries);
    const ac = new AbortController();
    let handlerPromise;
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const t0 = Date.now();
        const run = await this._record(
          `INSERT INTO automation_runs (task_name, trigger, attempt, status) VALUES ($1,$2,$3,'running') RETURNING id`, [name, trigger, attempt]);
        const runId = run?.rows[0]?.id;
        try {
          handlerPromise = Promise.resolve().then(() => def.handler({ signal: ac.signal, trigger, attempt }));
          const result = await withTimeout(handlerPromise, def.timeoutMs, () => ac.abort());
          const dur = Date.now() - t0;
          if (runId) await this._record(`UPDATE automation_runs SET status='ok', finished_at=NOW(), duration_ms=$1, result=$2 WHERE id=$3`, [dur, JSON.stringify(result ?? {}), runId]);
          final = { status: 'ok', result: result ?? {}, durationMs: dur };
          break;
        } catch (err) {
          const dur = Date.now() - t0;
          const status = err.code === 'TASK_TIMEOUT' ? 'timeout' : 'error';
          if (runId) await this._record(`UPDATE automation_runs SET status=$1, finished_at=NOW(), duration_ms=$2, error=$3 WHERE id=$4`, [status, dur, trunc(err.message), runId]);
          this._remember(`${name}: ${err.message}`);
          logger.warn(`משימה ${name} נכשלה (ניסיון ${attempt}/${maxAttempts}): ${err.message}`);
          final = { status, error: err.message, durationMs: dur };
          if (status === 'timeout' || attempt === maxAttempts) break;
          await delay(def.retryDelaysMs[Math.min(attempt - 1, def.retryDelaysMs.length - 1)] ?? 5000);
          if (ac.signal.aborted) break;
        }
      }
    } finally {
      const failed = final.status !== 'ok';
      const hint = final.status === 'ok' && Number(final.result?.nextInSeconds) > 0 ? Number(final.result.nextInSeconds) : null;
      await this._record(
        `UPDATE automation_tasks SET last_finished_at=NOW(), last_status=$2, last_error=$3, last_duration_ms=$4,
           run_count=run_count+1, fail_count=fail_count+$5,
           next_run_at = NOW() + (COALESCE($6::int, interval_seconds) || ' seconds')::interval, updated_at=NOW()
         WHERE name=$1`,
        [name, final.status, failed ? trunc(final.error, 1000) : null, Date.now() - started, failed ? 1 : 0, hint]);
      const release = async () => {
        try { await lockClient.query('SELECT pg_advisory_unlock(hashtext($1))', ['task:' + name]); lockClient.release(); }
        catch { lockClient.release(true); }
        this.running.delete(name);
      };
      // אם המשימה פגה בזמן אך הקוד עדיין רץ ברקע - מחזיקים את הנעילה עד שהוא מסתיים (עד שתי דקות) כדי לא ליצור חפיפה
      if (final.status === 'timeout' && handlerPromise) {
        Promise.race([handlerPromise.catch(() => {}), delay(120000)]).finally(release);
      } else { await release(); }
    }
    return final;
  }

  async setEnabled(name, enabled) {
    const r = await db.query(`UPDATE automation_tasks SET enabled=$2, updated_at=NOW() ${enabled ? ', next_run_at=NOW()' : ''} WHERE name=$1`, [name, !!enabled]);
    if (!r.rowCount) throw new Error('משימה לא קיימת');
  }

  async setInterval(name, seconds) {
    const s = Math.floor(Number(seconds));
    if (!Number.isFinite(s) || s < 30 || s > 7 * 86400) throw new Error('המרווח חייב להיות בין 30 שניות לשבוע');
    const r = await db.query(`UPDATE automation_tasks SET interval_seconds=$2::int, next_run_at=LEAST(COALESCE(next_run_at, NOW() + $2::int * INTERVAL '1 second'), NOW() + $2::int * INTERVAL '1 second'), updated_at=NOW() WHERE name=$1`, [name, s]);
    if (!r.rowCount) throw new Error('משימה לא קיימת');
  }

  async listTasks() {
    const rows = (await db.query(`SELECT * FROM automation_tasks ORDER BY name`)).rows;
    return rows.map(r => ({ ...r, running: this.running.has(r.name), registered: this.defs.has(r.name) }));
  }
}

module.exports = new Scheduler();
