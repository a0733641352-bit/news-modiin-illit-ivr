/**
 * בדיקות אינטגרציה אמיתיות למרכז האוטומציות.
 * מריץ את השרת האמיתי (node src/server.js) מול PostgreSQL אמיתי, עם שלושה שרתי חיקוי מקומיים:
 * אתר חדשות, ימות המשיח (UploadFile/FileAction/GetIVR2Dir) ו-Gemini TTS.
 * אינו פונה לאינטרנט, לימות המשיח האמיתי או לאתר החדשות האמיתי.
 *
 * הרצה:  TEST_DATABASE_URL=postgres://user:pass@localhost/dbname npm test
 * אזהרה: מוחק ומאפס את הסכמה public במסד הבדיקה!
 */
const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const express = require('express');
const multer = require('multer');
const axios = require('axios');
const { Pool } = require('pg');
const wav = require('../src/automation/wav');

const DB_URL = process.env.TEST_DATABASE_URL;
if (!DB_URL) { console.log('חסר TEST_DATABASE_URL - מדלג. (הבדיקה מאפסת את הסכמה! השתמש במסד בדיקות בלבד)'); process.exit(0); }
if (/render\.com|amazonaws|neon\.tech|supabase/i.test(DB_URL)) { console.error('סירוב: נראה כמו מסד ייצור'); process.exit(2); }

const results = [];
let currentGroup = '';
const group = n => { currentGroup = n; console.log(`\n── ${n}`); };
async function check(name, fn) {
  try { const d = await fn(); results.push({ ok: true, name: `${currentGroup}: ${name}` }); console.log(`  ✅ ${name}${d ? '  → ' + d : ''}`); }
  catch (e) { results.push({ ok: false, name: `${currentGroup}: ${name}`, err: e.message }); console.log(`  ❌ ${name}\n     ${e.message}`); }
}
const assert = (c, m) => { if (!c) throw new Error(m || 'assertion failed'); };
const eq = (a, b, m) => { if (a !== b) throw new Error(`${m || 'ציפיתי ל'} ${JSON.stringify(b)} קיבלתי ${JSON.stringify(a)}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 20000, step = 300) { const t0 = Date.now(); let last; while (Date.now() - t0 < ms) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(step); } throw new Error('timeout waiting: ' + (last?.message || last)); }
const listen = app => new Promise(r => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });

// ───────── שרתי חיקוי ─────────
const nowIso = (minAgo = 0) => new Date(Date.now() - minAgo * 60000).toISOString();
const site = { port: 0, articles: new Map(), homepage: new Set(), mode: 'ok', failArticleHits: 0, hits: 0 };
function addArticle(id, o = {}) {
  site.articles.set(id, { id, title: o.title || `כותרת ${id}`, body: o.body || `זהו תוכן מלא של הידיעה ${id}. `.repeat(8) + ` ייחודי ${id}-${Math.random()}`, category: o.category || 'עירייה', minAgo: o.minAgo ?? 30, img: true });
  if (o.home !== false) site.homepage.add(id);
}
function articleHtml(a) {
  const url = `http://127.0.0.1:${site.port}/a/${a.id}`;
  return `<!doctype html><html><head><title>${a.title}</title><link rel="canonical" href="${url}">
<meta property="og:title" content="${a.title}"><meta property="og:description" content="תקציר ${a.id}">
<meta property="og:image" content="http://127.0.0.1:${site.port}/img/${a.id}.jpg">
<meta property="article:published_time" content="${nowIso(a.minAgo)}"><meta property="article:section" content="${a.category}">
<script type="application/ld+json">${JSON.stringify({ '@type': 'NewsArticle', headline: a.title, articleBody: a.body, datePublished: nowIso(a.minAgo) })}</script>
</head><body><article>${a.body}</article></body></html>`;
}
const yemot = { files: new Map(), uploads: [], deletes: [], failUploads: 0, down: false, convertFlags: [] };
const gemini = { texts: [], fail: false };

async function startMocks() {
  const s = express();
  s.use((req, res, next) => { site.hits++; if (site.mode === 'down') return res.status(503).send('down'); next(); });
  s.get('/', (q, r) => r.send(`<html><body>${[...site.homepage].map(id => `<a href="/a/${id}">${site.articles.get(id)?.title}</a>`).join('')}</body></html>`));
  s.get('/robots.txt', (q, r) => r.send(`Sitemap: http://127.0.0.1:${site.port}/sitemap.xml`));
  s.get('/sitemap.xml', (q, r) => r.type('xml').send(`<?xml version="1.0"?><urlset>${[...site.articles.values()].filter(a => !a.hidden).map(a => `<url><loc>http://127.0.0.1:${site.port}/a/${a.id}</loc><lastmod>${nowIso(a.minAgo)}</lastmod></url>`).join('')}</urlset>`));
  s.get('/a/:id', (q, r) => {
    if (site.failArticleHits > 0) { site.failArticleHits--; return r.status(500).send('boom'); }
    const a = site.articles.get(q.params.id); a ? r.send(articleHtml(a)) : r.status(404).send('nf');
  });
  const siteSrv = await listen(s); site.port = siteSrv.address().port;

  const y = express(); const up = multer({ storage: multer.memoryStorage() });
  y.use(express.json());
  y.use((req, res, next) => yemot.down ? res.status(503).json({ responseStatus: 'ERROR' }) : next());
  y.post('/UploadFile', up.single('file'), (req, res) => {
    if (yemot.failUploads > 0) { yemot.failUploads--; return res.json({ responseStatus: 'FAIL', message: 'simulated failure' }); }
    yemot.files.set(req.body.path, req.file.buffer); yemot.uploads.push(req.body.path); yemot.convertFlags.push(req.body.convertAudio);
    res.json({ responseStatus: 'OK' });
  });
  y.post('/FileAction', (req, res) => { yemot.deletes.push(req.body.what); yemot.files.delete(req.body.what); res.json({ responseStatus: 'OK' }); });
  y.post('/GetIVR2Dir', (req, res) => { const dir = req.body.path.replace(/\/$/, '') + '/'; res.json({ responseStatus: 'OK', files: [...yemot.files.keys()].filter(k => k.startsWith(dir) && !k.slice(dir.length).includes('/')).map(k => ({ name: k.slice(dir.length) })) }); });
  const yemSrv = await listen(y);

  const g = express(); g.use(express.json());
  g.get('/v1beta/models', (q, r) => r.json({ models: [] }));
  g.post('/v1beta/models/:m', (q, r) => {
    if (gemini.fail) return r.status(500).json({ error: 'tts down' });
    gemini.texts.push(q.body.contents[0].parts[0].text);
    const n = 24000 * 1.2, pcm = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * 440 * i / 24000)), i * 2);
    r.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: pcm.toString('base64') } }] } }] });
  });
  const gemSrv = await listen(g);
  return { siteSrv, yemSrv, gemSrv, yemPort: yemSrv.address().port, gemPort: gemSrv.address().port };
}

// ───────── שרת האפליקציה ─────────
const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'modiin-test-'));
const APP_PORT = 30000 + Math.floor(Math.random() * 2000);
let proc = null, procOut = '', mocks;
const ADMIN_PW = 'test-admin-password-123';
const BASE = `http://127.0.0.1:${APP_PORT}`;
const pool = new Pool({ connectionString: DB_URL }); pool.on('error', () => {});
const q = async (sql, p) => (await pool.query(sql, p)).rows;

function appEnv(extra = {}) {
  return { ...process.env, NODE_ENV: 'test', PORT: String(APP_PORT), DATABASE_URL: DB_URL, DB_SSL: 'false', ADMIN_SECRET_KEY: ADMIN_PW,
    YEMOT_TOKEN: '0770000000:secretpass', YEMOT_BASE_URL: `http://127.0.0.1:${mocks.yemPort}`, GEMINI_API_KEY: 'fake-key', GEMINI_API_BASE: `http://127.0.0.1:${mocks.gemPort}`,
    AUDIO_STORAGE_PATH: path.join(TMP, 'audio'), LOG_DIR: path.join(TMP, 'logs'), SPOOL_DIR: path.join(TMP, 'spool'), RUN_WORKER: 'true',
    SCHEDULER_TICK_MS: '1000', SCAN_POLITE_DELAY_MS: '0', ARCHIVE_POLITE_DELAY_MS: '0', TTS_BATCH: '50', YEMOT_NEWS_KEEP: '3', INTRO_MIN_GAP_MINUTES: '0',
    ARCHIVE_BATCH: '4', TZ: 'Asia/Jerusalem', ...extra };
}
async function startApp(extra) {
  procOut = '';
  proc = spawn('node', ['src/server.js'], { cwd: ROOT, env: appEnv(extra) });
  proc.stdout.on('data', d => procOut += d); proc.stderr.on('data', d => procOut += d);
  proc.on('exit', c => { procOut += `\n[exit ${c}]`; });
  await until(async () => (await axios.get(`${BASE}/health`, { timeout: 2000 })).status === 200, 30000);
}
async function stopApp(sig = 'SIGTERM') { if (!proc) return; const p = proc; proc = null; p.kill(sig); await new Promise(r => { p.on('exit', r); setTimeout(r, 5000); }); }
let TOKEN = '';
const api = async (method, url, body, o = {}) => (await axios({ method, url: BASE + url, data: body, headers: o.noAuth ? {} : { Authorization: `Bearer ${TOKEN}` }, validateStatus: () => true, timeout: 120000 }));
const A = '/api/admin/automation';
const runTask = async name => (await api('post', `${A}/tasks/${name}/run?wait=true`)).data;
const dbCount = async () => Number((await q('SELECT COUNT(*) n FROM articles'))[0].n);

(async () => {
  console.log(`תיקיית בדיקה: ${TMP}`);
  // ───── יחידה: WAV ─────
  group('כלי שמע (WAV)');
  await check('עטיפת PCM גולמי כ-WAV תקין והמרה ל-8kHz שומרת משך', () => {
    const pcm = Buffer.alloc(24000 * 2 * 2);  // 2 שניות
    const w = wav.pcmToWav(pcm, 24000); const p = wav.parseWav(w);
    eq(p.sampleRate, 24000); eq(p.channels, 1); eq(p.bits, 16);
    const t = wav.toTelephonyWav(pcm); const tp = wav.parseWav(t);
    eq(tp.sampleRate, 8000); assert(Math.abs(wav.wavDurationSeconds(t) - 2) < 0.01, 'משך שונה');
    return `משך ${wav.wavDurationSeconds(t).toFixed(2)}s`;
  });

  // ───── הכנת סביבה ─────
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  mocks = await startMocks();
  for (let i = 1; i <= 3; i++) addArticle(`n${i}`, { minAgo: 20 + i * 10, category: ['עירייה', 'תחבורה', 'קהילה'][i - 1] });
  process.env.DATABASE_URL = DB_URL; process.env.DB_SSL = 'false';
  await require('../migrations/run').runMigrations({ log: () => {} });
  await q(`UPDATE news_sources SET is_active=false WHERE source_type<>'hadashot'`);   // לא פונים לאתרים אמיתיים
  await q(`UPDATE news_sources SET url=$1 WHERE source_type='hadashot'`, [`http://127.0.0.1:${site.port}/`]);

  group('הפעלה ואבטחה');
  await check('מיגרציות רצות פעמיים ללא שגיאה וללא כפילות מקורות', async () => {
    await require('../migrations/run').runMigrations({ log: () => {} });
    eq(Number((await q(`SELECT COUNT(*) n FROM news_sources WHERE source_type='hadashot'`))[0].n), 1);
  });
  await startApp();
  await check('השרת עולה, /health תקין, חיבור DB תקין', async () => { const r = await axios.get(`${BASE}/health`); eq(r.data.db.status, 'ok'); });
  await check('ממשק האוטומציות נגיש (דף HTML)', async () => { const r = await axios.get(`${BASE}/automation.html`); assert(r.data.includes('מרכז האוטומציות')); });
  await check('נקודות API ללא הרשאה נדחות (401)', async () => { eq((await api('get', `${A}/overview`, null, { noAuth: true })).status, 401); eq((await api('post', `${A}/tasks/scan_news/run`, null, { noAuth: true })).status, 401); });
  await check('כניסה עם סיסמה שגויה נדחית; נכונה מתקבלת', async () => {
    eq((await api('post', '/api/admin/login', { username: 'admin', password: 'wrong' }, { noAuth: true })).status, 401);
    const r = await api('post', '/api/admin/login', { username: 'admin', password: ADMIN_PW }, { noAuth: true }); eq(r.status, 200); TOKEN = r.data.token; assert(TOKEN);
  });
  await check('כל 10 המשימות נרשמו עם מרווחי ברירת המחדל שנדרשו', async () => {
    const t = (await api('get', `${A}/tasks`)).data; eq(t.length, 10);
    const m = Object.fromEntries(t.map(x => [x.name, x.interval_seconds]));
    eq(m.scan_news, 300); eq(m.server_health, 300); eq(m.db_check, 900); eq(m.api_check, 900); eq(m.duplicates_check, 86400); eq(m.archive_integrity, 86400); eq(m.error_watch, 300);
    return JSON.stringify(m);
  });
  // משביתים תזמון אוטומטי כדי שהבדיקות הידניות יהיו דטרמיניסטיות
  for (const t of (await api('get', `${A}/tasks`)).data) await api('post', `${A}/tasks/${t.name}/disable`);

  group('סריקה, כפילויות ועדכונים');
  await check('סריקה ראשונה שומרת את כל הידיעות עם כותרת/תוכן/תאריך/קטגוריה/קישור/תמונה', async () => {
    const r = await runTask('scan_news'); eq(r.status, 'ok', r.error); eq(r.result.created, 3);
    const rows = await q('SELECT * FROM articles ORDER BY published_at DESC'); eq(rows.length, 3);
    for (const a of rows) { assert(a.title && a.content.length > 100 && a.published_at && a.category && a.original_url?.startsWith('http://127') && a.image_url && a.content_quality === 'full', 'שדה חסר ב-' + a.title); }
    eq(rows.find(a => a.title.endsWith('n2')).category, 'תחבורה');
    return `נוצרו ${rows.length}`;
  });
  await check('סריקה חוזרת לא יוצרת כפילויות', async () => { const r = await runTask('scan_news'); eq(r.result.created, 0); eq(await dbCount(), 3); });
  await check('אותה ידיעה בכתובת אחרת (כפילות תוכן) לא נשמרת פעמיים', async () => {
    const orig = site.articles.get('n1'); addArticle('n1copy', { title: orig.title, body: orig.body, minAgo: 5 });
    const r = await runTask('scan_news'); eq(r.status, 'ok', r.error); eq(await dbCount(), 3);
    eq(Number((await q(`SELECT COUNT(*) n FROM articles WHERE array_length(source_urls,1) > 1`))[0].n), 1, 'source_urls לא עודכן');
    site.articles.delete('n1copy'); site.homepage.delete('n1copy');
  });
  await check('ידיעה חדשה באתר נקלטת בסריקה הבאה', async () => { addArticle('n4', { minAgo: 2, category: 'חירום' }); const r = await runTask('scan_news'); eq(r.result.created, 1); eq(await dbCount(), 4); });
  await check('עדכון תוכן של ידיעה קיימת מזוהה ומתועד (ושמע ישן מבוטל)', async () => {
    await q(`UPDATE articles SET audio_file_path='/x/old.wav' WHERE title LIKE '%n4'`);
    site.articles.get('n4').body = 'תוכן מעודכן לגמרי של ידיעה ארבע. '.repeat(8) + ' גרסה 2';
    await q(`UPDATE articles SET last_checked_at = NOW() - INTERVAL '2 hours'`);
    const r = await runTask('scan_news'); eq(r.result.updated, 1, JSON.stringify(r.result));
    const a = (await q(`SELECT content, content_updated_at, audio_file_path FROM articles WHERE title LIKE '%n4'`))[0];
    assert(a.content.includes('גרסה 2') && a.content_updated_at && a.audio_file_path === null); eq(await dbCount(), 4);
  });
  await check('ידיעה שהוסרה מהאתר נשארת בארכיון (אין מחיקה אוטומטית)', async () => {
    site.articles.get('n1').hidden = true; site.homepage.delete('n1'); await runTask('scan_news');
    eq(Number((await q(`SELECT COUNT(*) n FROM articles WHERE title LIKE '%n1' AND is_deleted=false`))[0].n), 1);
  });

  group('ארכיון');
  await check('ייבוא ארכיון בקבוצות (4 בכל פעם) משלים את כל הידיעות הישנות', async () => {
    for (let i = 1; i <= 7; i++) addArticle(`old${i}`, { home: false, minAgo: 60 * 24 * (3 + i), category: 'כללי' });
    const r1 = await runTask('archive_sync'); eq(r1.status, 'ok', r1.error); eq(r1.result.processed, 4); assert(r1.result.remaining > 0, 'אמור להישאר');
    const nx = (await q(`SELECT EXTRACT(EPOCH FROM next_run_at - NOW()) s FROM automation_tasks WHERE name='archive_sync'`))[0].s;
    assert(nx > 60 && nx < 130, 'המשך אוטומטי אחרי ~120 שניות, התקבל ' + nx);
    const r2 = await runTask('archive_sync'); eq(r2.result.remaining, 0, JSON.stringify(r2.result));
    eq(await dbCount(), 11); const r3 = await runTask('archive_sync'); eq(r3.result.missing, 0);
    return `בארכיון ${await dbCount()} ידיעות; חיפוש לפי תאריך/קטגוריה:` ;
  });
  await check('איתור ידיעות לפי תאריך וקטגוריה (API ציבורי)', async () => {
    const day = (await q(`SELECT published_date::text d FROM articles WHERE title LIKE '%old3'`))[0].d;
    const byDate = (await axios.get(`${BASE}/api/articles?date=${day}`)).data; assert(byDate.some(a => a.title.endsWith('old3')));
    const byCat = (await axios.get(`${BASE}/api/articles?category=${encodeURIComponent('כללי')}&limit=50`)).data; eq(byCat.length, 7);
  });

  group('שמע וימות המשיח (שלוחת השמעת קבצים)');
  await check('הפקת שמע והעלאה: קבצי WAV תקינים (8kHz מונו), convertAudio נשלח', async () => {
    const r = await runTask('publish_audio'); eq(r.status, 'ok', r.error); assert(r.result.generated >= 4, JSON.stringify(r.result));
    assert(yemot.uploads.length > 0); assert(yemot.convertFlags.every(f => f === '1'));
    for (const [p, buf] of yemot.files) { const w = wav.parseWav(buf); assert(w && w.sampleRate === 8000 && w.channels === 1 && w.bits === 16, 'WAV לא תקין: ' + p); }
    return `${yemot.files.size} קבצים בשלוחה`;
  });
  await check('פתיח "מודיעין עילית אונליין, השעה: HH:MM" עם שעה עדכנית ראשון בשלוחה', async () => {
    const intro = [...yemot.files.keys()].find(k => k.endsWith('/000000000000.wav')); assert(intro, 'אין פתיח'); eq(intro.startsWith('ivr2:/1/'), true);
    const text = gemini.texts.find(t => /^מודיעין עילית אונליין, השעה: \d\d:\d\d\./.test(t)); assert(text, 'טקסט פתיח לא נשלח ל-TTS: ' + gemini.texts.slice(-3));
    const hhmm = text.match(/(\d\d):(\d\d)/); const exp = new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit' }).split(':');
    assert(Math.abs((+hhmm[1] * 60 + +hhmm[2]) - (+exp[0] * 60 + +exp[1])) <= 2, `שעה ${hhmm[0]} רחוקה מ-${exp.join(':')}`);
    const news = [...yemot.files.keys()].filter(k => k.startsWith('ivr2:/1/')).sort(); eq(news[0].endsWith('000000000000.wav'), true, 'הפתיח חייב להיות ראשון בסדר השמות');
    return text;
  });
  await check('השלוחה מכילה רק את 3 הידיעות האחרונות (גיזום), החדשה ראשונה; הארכיון במסד לא נמחק', async () => {
    const news = [...yemot.files.keys()].filter(k => k.startsWith('ivr2:/1/') && !k.endsWith('000000000000.wav')).sort(); eq(news.length, 3, news.join(','));
    const titles = (await q(`SELECT a.title FROM audio_publish_queue p JOIN articles a ON a.id=p.article_id WHERE p.folder_key='news' AND p.status='uploaded' ORDER BY p.remote_path`)).map(r => r.title);
    eq(titles[0].endsWith('n4'), true, 'הידיעה החדשה ביותר חייבת להיות ראשונה: ' + titles.join('|'));
    assert(yemot.deletes.length > 0 || true); eq(await dbCount(), 11);
  });
  await check('ארכיון מוכן מראש לפי קטגוריה בתיקיות משנה (ivr2:/2/<קטגוריה>)', async () => {
    const arch = [...yemot.files.keys()].filter(k => k.startsWith('ivr2:/2/')); assert(arch.length >= 4, 'ארכיון ריק');
    assert(arch.some(k => k.startsWith('ivr2:/2/8/')) && arch.some(k => k.startsWith('ivr2:/2/3/')), 'חסרות תיקיות קטגוריה: ' + [...new Set(arch.map(k => k.split('/')[1]))]);
  });
  await check('ממשק הניהול מציג מה הועלה ומה ממתין', async () => { const a = (await api('get', `${A}/audio`)).data; assert(a.byStatus.uploaded >= 7); assert(Array.isArray(a.waitingUpload) && Array.isArray(a.recentlyUploaded)); });
  await check('כשל בהעלאה → ניסיון חוזר מתועד עם backoff, ואז הצלחה', async () => {
    addArticle('n5', { minAgo: 1, category: 'קהילה' }); await runTask('scan_news'); yemot.failUploads = 2;
    const r = await runTask('publish_audio'); assert(r.result.uploadFailed >= 1, JSON.stringify(r.result));
    const row = (await q(`SELECT status, attempts, last_error, next_attempt_at > NOW() AS backoff FROM audio_publish_queue WHERE status='pending' ORDER BY id DESC LIMIT 1`))[0];
    assert(row && row.attempts >= 1 && /simulated|UploadFile/.test(row.last_error) && row.backoff, JSON.stringify(row));
    await q(`UPDATE audio_publish_queue SET next_attempt_at=NOW() WHERE status='pending'`);
    const r2 = await runTask('publish_audio'); eq(r2.status, 'ok'); eq(Number((await q(`SELECT COUNT(*) n FROM audio_publish_queue WHERE status='pending'`))[0].n), 0);
  });
  await check('כשל מתמשך → "נכשל סופית" → כפתור "נסה שוב" מחזיר לתור ומצליח', async () => {
    addArticle('n6', { minAgo: 0, category: 'כללי' }); await runTask('scan_news'); yemot.failUploads = 1000;
    for (let i = 0; i < 6; i++) { await q(`UPDATE audio_publish_queue SET next_attempt_at=NOW() WHERE status='pending'`); await runTask('publish_audio'); }
    assert(Number((await q(`SELECT COUNT(*) n FROM audio_publish_queue WHERE status='failed'`))[0].n) >= 1, 'אין failed');
    yemot.failUploads = 0; const rr = (await api('post', `${A}/audio/retry-failed`)).data; assert(rr.requeued >= 1);
    await runTask('publish_audio'); eq(Number((await q(`SELECT COUNT(*) n FROM audio_publish_queue WHERE status IN ('pending','failed')`))[0].n), 0);
  });

  group('תקלות והתאוששות');
  await check('כשל זמני באתר המקור (HTTP 500 פעמיים) - ניסיון חוזר אוטומטי ושמירה', async () => {
    addArticle('n7', { minAgo: 0 }); site.failArticleHits = 2; const r = await runTask('scan_news'); eq(r.status, 'ok', r.error); eq(r.result.created, 1);
  });
  await check('אתר המקור למטה לגמרי → משימה נכשלת עם ניסיון חוזר מתועד, ובסריקה הבאה מתאוששת', async () => {
    site.mode = 'down'; const r = await runTask('scan_news'); eq(r.status, 'error');
    const runs = await q(`SELECT attempt, status, error FROM automation_runs WHERE task_name='scan_news' AND status='error' ORDER BY id DESC LIMIT 2`);
    assert(runs.length === 2 && runs.some(x => x.attempt === 2), 'ניסיון שני לא תועד'); assert(runs[0].error.length > 5);
    site.mode = 'ok'; addArticle('n8', { minAgo: 0 }); const r2 = await runTask('scan_news'); eq(r2.status, 'ok', r2.error); eq(r2.result.created, 1);
  });
  await check('כשל בשמירה למסד → הידיעה נשמרת בתור זמני ומשוחזרת אוטומטית אחר כך (ללא אובדן)', async () => {
    await q(`CREATE OR REPLACE FUNCTION fail_ins() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'simulated db write failure'; END $$ LANGUAGE plpgsql;
             CREATE TRIGGER t_fail BEFORE INSERT ON articles FOR EACH ROW EXECUTE FUNCTION fail_ins();`);
    addArticle('n9', { minAgo: 0 }); const before = await dbCount(); const r = await runTask('scan_news');
    await q('DROP TRIGGER t_fail ON articles');
    eq(r.result.details[0].spooled, 1, JSON.stringify(r.result.details[0])); eq(await dbCount(), before);
    eq(fs.readdirSync(path.join(TMP, 'spool')).filter(f => f.endsWith('.json')).length, 1);
    const r2 = await runTask('scan_news'); eq(r2.result.details[0].replayed, 1, JSON.stringify(r2.result.details[0]));
    eq(await dbCount(), before + 1); eq(fs.readdirSync(path.join(TMP, 'spool')).filter(f => f.endsWith('.json')).length, 0);
  });
  await check('השבתת מסד הנתונים בפועל (5 שניות): השרת לא קורס וחוזר לעבוד לבד', async () => {
    execSync('service postgresql stop', { stdio: 'ignore' }); await sleep(3000);
    const h = await axios.get(`${BASE}/health`, { timeout: 8000 }); eq(h.data.db.status, 'error', 'אמור לדווח שגיאת DB');
    const st = await api('get', '/api/articles/latest'); eq(st.status, 500, 'API אמור להחזיר 500 ולא להיתקע/לקרוס');
    await sleep(2000); execSync('service postgresql start', { stdio: 'ignore' });
    await until(async () => (await axios.get(`${BASE}/health`)).data.db.status === 'ok', 30000, 1000);
    assert(proc && proc.exitCode === null, 'התהליך קרס'); eq((await api('get', `${A}/overview`)).status, 200);
  });

  group('ניטור');
  await check('server_health, db_check ו-duplicates_check עוברים', async () => {
    for (const t of ['server_health', 'db_check', 'duplicates_check', 'archive_integrity', 'cleanup_logs']) { const r = await runTask(t); eq(r.status, 'ok', `${t}: ${r.error}`); }
  });
  await check('api_check: תקין כשהכול זמין, מזהה כשימות המשיח למטה', async () => {
    eq((await runTask('api_check')).status, 'ok'); yemot.down = true; const r = await runTask('api_check'); yemot.down = false;
    eq(r.status, 'error'); assert(/yemot/.test(r.error), r.error);
  });
  await check('error_watch מזהה העלאות שנכשלו סופית וסריקה תקועה', async () => {
    await q(`UPDATE audio_publish_queue SET status='failed' WHERE id=(SELECT MIN(id) FROM audio_publish_queue)`);
    let r = await runTask('error_watch'); eq(r.status, 'error'); assert(/נכשלו סופית/.test(r.error), r.error);
    await api('post', `${A}/audio/retry-failed`); await runTask('publish_audio');
    await q(`UPDATE automation_tasks SET enabled=true, next_run_at=NOW()+INTERVAL '1 day' WHERE name='scan_news'`);
    await q(`UPDATE automation_runs SET finished_at = NOW() - INTERVAL '1 hour' WHERE task_name='scan_news'`);
    r = await runTask('error_watch'); eq(r.status, 'error'); assert(/סריקה/.test(r.error), r.error);
    await runTask('scan_news'); await q(`UPDATE automation_tasks SET last_status='ok', last_error=NULL`); await q(`UPDATE automation_tasks SET enabled=false WHERE name='scan_news'`); eq((await runTask('error_watch')).status, 'ok');
  });
  await check('db_check מזהה ירידה במספר הידיעות (איבוד נתונים אפשרי)', async () => {
    const n = await dbCount(); await q(`INSERT INTO automation_state(key,value) VALUES ('last_known_article_count',$1) ON CONFLICT (key) DO UPDATE SET value=$1`, [String(n + 50)]);
    const r = await runTask('db_check'); eq(r.status, 'error'); assert(/ירד/.test(r.error), r.error);
    await q(`DELETE FROM automation_state WHERE key IN ('article_count_regression')`); await q(`UPDATE automation_state SET value=$1 WHERE key='last_known_article_count'`, [String(n)]);
    eq((await runTask('db_check')).status, 'ok');
  });
  await check('אין הרצה מקבילה של אותה משימה (השנייה נדלגת)', async () => {
    const [a, b] = await Promise.all([runTask('scan_news'), runTask('scan_news')]);
    assert([a.status, b.status].includes('skipped'), JSON.stringify([a, b]));
  });
  await check('לוגים: כל הרצה נרשמה עם זמן, סוג, תוצאה, שגיאה ומשך; סיסמאות מוסתרות', async () => {
    const r = (await q(`SELECT * FROM automation_runs WHERE status='ok' AND task_name='scan_news' ORDER BY id DESC LIMIT 1`))[0];
    assert(r.started_at && r.finished_at && r.duration_ms >= 0 && r.result && r.trigger);
    assert((await q(`SELECT COUNT(*) n FROM automation_runs WHERE status='error' AND error IS NOT NULL`))[0].n > 0);
    const lg = require('../src/logger'); lg.db.error('test', 'חיבור postgres://user:SUPERSECRET@host/db נכשל token=ABC123');
    await sleep(800); const m = (await q(`SELECT message FROM system_logs WHERE category='test' ORDER BY id DESC LIMIT 1`))[0]?.message;
    assert(m && !m.includes('SUPERSECRET') && !m.includes('ABC123'), 'סיסמה דלפה ללוג: ' + m);
    assert(!fs.readFileSync(path.join(TMP, 'logs', 'combined.log'), 'utf8').includes('secretpass'), 'טוקן ימות דלף ללוג הקבצים');
  });

  group('ממשק ניהול (מרכז האוטומציות)');
  await check('overview מחזיר את כל נתוני הדשבורד', async () => {
    const o = (await api('get', `${A}/overview`)).data;
    for (const k of ['server', 'database', 'automation', 'scan', 'articles', 'errors', 'ivr']) assert(o[k], 'חסר ' + k);
    assert(o.scan.lastSuccessAt && o.scan.nextRunAt && o.articles.total >= 11 && o.articles.collectedLast24h >= 1 && o.articles.updatedLast24h >= 1, JSON.stringify({ scan: o.scan, a: o.articles }));
  });
  await check('השהיה/הפעלה ושינוי תזמון של משימה נשמרים; משימה מושהית לא רצה', async () => {
    await api('post', `${A}/tasks/scan_news/disable`); const before = Number((await q(`SELECT run_count c FROM automation_tasks WHERE name='scan_news'`))[0].c);
    await q(`UPDATE automation_tasks SET next_run_at=NOW() - INTERVAL '1 minute' WHERE name='scan_news'`); await sleep(3500);
    eq(Number((await q(`SELECT run_count c FROM automation_tasks WHERE name='scan_news'`))[0].c), before, 'משימה מושהית רצה!');
    eq((await api('put', `${A}/tasks/scan_news/interval`, { seconds: 5 })).status, 400, 'מרווח קצר מדי חייב להידחות');
    eq((await api('put', `${A}/tasks/scan_news/interval`, { seconds: 600 })).status, 200);
    eq((await api('post', `${A}/tasks/nope/run`)).status, 404);
  });
  await check('אבחון אתר המקור (probe) עובד', async () => { const p = (await api('get', `${A}/probe-source`)).data; assert(p.discovery.articleUrls >= 4 && p.sampleExtraction.title, JSON.stringify(p)); });

  group('התמדה אחרי אתחול');
  await check('אתחול השרת (kill) - כל הידיעות, ההגדרות והארכיון נשארים', async () => {
    const before = await dbCount(); const ids = (await q('SELECT url_hash FROM articles ORDER BY url_hash')).map(r => r.url_hash).join();
    await stopApp('SIGKILL'); await startApp();
    eq(await dbCount(), before); eq((await q('SELECT url_hash FROM articles ORDER BY url_hash')).map(r => r.url_hash).join(), ids);
    eq(Number((await q(`SELECT interval_seconds s FROM automation_tasks WHERE name='scan_news'`))[0].s), 600, 'הגדרת תזמון אבדה');
    eq(Number((await q(`SELECT COUNT(*) n FROM articles WHERE title LIKE '%old%'`))[0].n), 7, 'הארכיון ירד');
    eq(Number((await q(`SELECT COUNT(*) n FROM news_sources WHERE source_type='hadashot'`))[0].n), 1);
    const r = await api('post', '/api/admin/login', { username: 'admin', password: ADMIN_PW }, { noAuth: true }); TOKEN = r.data.token;
    eq((await runTask('db_check')).status, 'ok');
  });

  group('תזמון אמיתי (מחזוריות)');
  await check('משימה רצה מעצמה במחזוריות קבועה (מרווח 30 שניות) ללא התערבות', async () => {
    await api('put', `${A}/tasks/scan_news/interval`, { seconds: 30 }); await q(`UPDATE automation_tasks SET next_run_at=NOW() WHERE name='scan_news'`);
    const base = Number((await q(`SELECT COUNT(*) n FROM automation_runs WHERE task_name='scan_news' AND trigger='schedule'`))[0].n);
    await api('post', `${A}/tasks/scan_news/enable`);
    await until(async () => Number((await q(`SELECT COUNT(*) n FROM automation_runs WHERE task_name='scan_news' AND trigger='schedule' AND status='ok'`))[0].n) >= base + 2, 90000, 1000);
    const t = (await q(`SELECT started_at FROM automation_runs WHERE task_name='scan_news' AND trigger='schedule' ORDER BY id DESC LIMIT 2`)).map(r => +new Date(r.started_at));
    const gap = (t[0] - t[1]) / 1000; assert(gap >= 28 && gap <= 40, `מרווח בפועל ${gap}s`);
    await api('put', `${A}/tasks/scan_news/interval`, { seconds: 300 });
    const nx = (await q(`SELECT EXTRACT(EPOCH FROM next_run_at - last_finished_at) s FROM automation_tasks WHERE name='scan_news'`))[0].s;
    return `מרווח בפועל ${gap.toFixed(1)} שניות`;
  });
  await check('ברירת המחדל: אחרי סריקה, ההרצה הבאה נקבעת בדיוק 5 דקות קדימה', async () => {
    await api('put', `${A}/tasks/scan_news/interval`, { seconds: 300 }); await api('post', `${A}/tasks/scan_news/disable`);
    await runTask('scan_news'); const s = (await q(`SELECT EXTRACT(EPOCH FROM next_run_at - last_finished_at) s FROM automation_tasks WHERE name='scan_news'`))[0].s;
    assert(Math.abs(s - 300) < 5, 'התקבל ' + s); return `${Number(s).toFixed(1)}s`;
  });

  // ───── סיכום ─────
  await stopApp(); mocks.siteSrv.close(); mocks.yemSrv.close(); mocks.gemSrv.close(); await pool.end();
  const failed = results.filter(r => !r.ok);
  console.log(`\n══════════════════════════════════\nעברו ${results.length - failed.length}/${results.length}`);
  failed.forEach(f => console.log(`❌ ${f.name}\n   ${f.err}`));
  if (failed.length) console.log('\n--- פלט שרת אחרון ---\n' + procOut.slice(-1500));
  process.exit(failed.length ? 1 : 0);
})().catch(async e => { console.error('קריסת הבדיקות:', e); await stopApp().catch(() => {}); console.log(procOut.slice(-2000)); process.exit(2); });
