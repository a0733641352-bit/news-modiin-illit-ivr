/**
 * סורק האתר hadashot-modiinillit.co.il → PostgreSQL.
 * לוגיקת החילוץ (JSON-LD / meta / סלקטורים) הועברה מהסורק הישן (src/scraper.js) שעבד מול קובץ JSON.
 * זהות ידיעה = המזהה שאחרי /a/ (גם בכתובת מסוג #/a/ID), כדי שלא תהיה התנגשות כתובות.
 */
const cheerio = require('cheerio');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const momentTz = require('moment-timezone');
const db = require('../db');
const logger = require('../logger');
const { getText, sleep } = require('./http');

const clean = v => String(v || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const absolute = (href, base) => { try { return new URL(href, base).href; } catch { return ''; } };

const KNOWN_CATEGORIES = ['חירום', 'עירייה', 'תחבורה', 'קהילה', 'שירותים', 'נדל"ן', 'כלכלה', 'כללי'];

// ---------- זהות ----------
function articleKey(value) {
  try {
    const url = new URL(value);
    const m = (url.pathname + url.hash).replace(/\/+$/, '').match(/(?:^|\/)a\/([^/?#]+)/i);
    if (m) return m[1].toLowerCase();
    return (url.origin + url.pathname.replace(/\/+$/, '')).toLowerCase();
  } catch { return String(value || '').replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase(); }
}
const hashKey = key => crypto.createHash('sha256').update('hadashot:' + key).digest('hex');
const hashContent = (title, content) =>
  crypto.createHash('sha256').update((title || '') + '|' + clean(content).slice(0, 2000)).digest('hex');

// ---------- גילוי כתובות ----------
function articleRegex(source) {
  try { return new RegExp(source.config?.articlePathRegex || '^/a/[^/]+/?$', 'i'); }
  catch { return /^\/a\/[^/]+\/?$/i; }
}

async function discoverUrls(source, { signal, maxSitemaps = 20 } = {}) {
  const base = new URL(source.url);
  const re = articleRegex(source);
  const found = new Map();   // key -> {url, lastmod, via}
  const info = { sitemaps: [], homepageLinks: 0, errors: [] };

  const add = (loc, lastmod, via) => {
    try {
      const u = new URL(loc, base);
      if (u.hostname !== base.hostname) return;
      const target = re.test(u.pathname) ? u : (re.test((u.hash || '').replace(/^#/, '')) ? u : null);
      if (!target) return;
      const key = articleKey(u.href);
      if (!found.has(key)) found.set(key, { key, url: u.origin + (re.test(u.pathname) ? u.pathname : u.hash.replace(/^#/, '')), lastmod: lastmod || null, via });
    } catch { /* כתובת לא תקינה */ }
  };

  // 1) עמוד הבית (הכי עדכני אם הוא מרונדר בשרת)
  try {
    const home = await getText(base.href, { signal });
    const $ = cheerio.load(home.text);
    $('a[href]').each((_, el) => { const before = found.size; add($(el).attr('href'), null, 'home'); if (found.size > before) info.homepageLinks++; });
  } catch (e) { info.errors.push(`homepage: ${e.message}`); }

  // 2) sitemaps
  const queue = [new URL('/sitemap.xml', base).href, new URL('/sitemap-news.xml', base).href];
  try {
    const robots = await getText(new URL('/robots.txt', base).href, { signal, retries: 0 });
    for (const line of robots.text.split(/\r?\n/)) { const m = line.match(/^\s*Sitemap:\s*(\S+)/i); if (m) queue.push(m[1]); }
  } catch { /* אין robots - בסדר */ }
  const seen = new Set();
  while (queue.length && seen.size < maxSitemaps) {
    const sm = queue.shift();
    if (seen.has(sm)) continue;
    seen.add(sm);
    try {
      const res = await getText(sm, { signal, retries: 1 });
      const $ = cheerio.load(res.text, { xmlMode: true });
      let count = 0;
      $('sitemap > loc').each((_, el) => queue.push(clean($(el).text())));
      $('url').each((_, el) => {
        const loc = clean($('loc', el).first().text());
        if (!loc) return;
        count++;
        add(loc, clean($('lastmod', el).first().text()) || null, 'sitemap');
      });
      info.sitemaps.push({ url: sm, urls: count });
    } catch (e) { if (e.status !== 404) info.errors.push(`sitemap ${sm}: ${e.message}`); }
  }

  const list = [...found.values()];
  // הכי חדש קודם: lastmod יורד; ללא lastmod - נשמר סדר הגילוי (עמוד הבית ראשון)
  list.sort((a, b) => (b.lastmod ? Date.parse(b.lastmod) || 0 : Infinity) - (a.lastmod ? Date.parse(a.lastmod) || 0 : Infinity));
  return { urls: list, info };
}

// ---------- חילוץ ----------
function jsonLdObjects($) {
  const out = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const add = item => {
        if (!item || typeof item !== 'object') return;
        if (Array.isArray(item)) return item.forEach(add);
        out.push(item);
        if (Array.isArray(item['@graph'])) item['@graph'].forEach(add);
      };
      add(JSON.parse($(el).contents().text()));
    } catch { /* JSON-LD שבור */ }
  });
  return out;
}
function firstValue($, selectors, attr = 'content') {
  for (const s of selectors) {
    const node = $(s).first();
    const v = attr === 'text' ? node.text() : node.attr(attr);
    if (clean(v)) return clean(v);
  }
  return '';
}

function extractArticle(html, requestedUrl) {
  const $ = cheerio.load(html);
  const ld = jsonLdObjects($).find(i =>
    /Article/i.test(Array.isArray(i['@type']) ? i['@type'].join(' ') : String(i['@type'] || '')) || typeof i.articleBody === 'string') || {};

  const canonical = absolute(firstValue($, ['link[rel="canonical"]'], 'href'), requestedUrl);
  const title = firstValue($, ['meta[property="og:title"]', 'meta[name="twitter:title"]']) ||
    clean(ld.headline || ld.name) || firstValue($, ['h1', 'title'], 'text');
  const summary = firstValue($, ['meta[property="og:description"]', 'meta[name="description"]']) || clean(ld.description);

  let body = clean(ld.articleBody);
  if (!body) {
    for (const sel of ['[itemprop="articleBody"]', 'article .article-content', 'article .post-content', 'article .entry-content',
      '.article-content', '.post-content', '.entry-content', '.news-content', 'article', 'main']) {
      const node = $(sel).first().clone();
      node.find('script,style,noscript,nav,header,footer,aside,button,form,iframe,svg,.share,.related,.comments,.social').remove();
      const cand = clean(node.text());
      if (cand.length > body.length) body = cand;
      if (body.length >= 120) break;
    }
  }
  const date = firstValue($, ['meta[property="article:published_time"]', 'meta[name="date"]', 'meta[itemprop="datePublished"]']) ||
    firstValue($, ['time[datetime]'], 'datetime') || clean(ld.datePublished || ld.dateCreated);
  let category = firstValue($, ['meta[property="article:section"]', '[itemprop="articleSection"]', '.article-category', '.post-category', '.cat-links a']) ||
    clean(ld.articleSection);
  const img = firstValue($, ['meta[property="og:image"]', 'meta[name="twitter:image"]']) ||
    (typeof ld.image === 'string' ? ld.image : Array.isArray(ld.image) ? ld.image[0] : ld.image?.url || '');

  return {
    title, summary, category,
    url: canonical || requestedUrl,
    content: body.length >= 60 ? body.slice(0, 20000) : '',
    publishedAt: date ? new Date(date) : null,
    imageUrl: absolute(img, requestedUrl),
  };
}

function detectCategoryFallback(text) {
  const { detectCategory } = require('../scrapers/scraper-engine');
  return detectCategory(text);
}
function resolveCategory(raw, text) {
  const c = clean(raw).split(',')[0].trim();
  if (KNOWN_CATEGORIES.includes(c)) return c;
  return detectCategoryFallback(text);
}

// ---------- שמירה ----------
async function upsertArticle(a, sourceId, sourceName) {
  const key = articleKey(a.url);
  const urlHash = hashKey(key);
  const contentHash = hashContent(a.title, a.content);
  const hasBody = a.content && a.content.length >= 60;
  const when = a.publishedAt && !isNaN(a.publishedAt) ? a.publishedAt : null;
  const published = when || new Date();
  const publishedDate = momentTz(published).tz('Asia/Jerusalem').format('YYYY-MM-DD');
  const category = resolveCategory(a.category, `${a.title} ${a.content}`);

  const ex = (await db.query('SELECT id, content_hash, content_quality FROM articles WHERE url_hash = $1', [urlHash])).rows[0];
  if (ex) {
    if (hasBody && ex.content_hash !== contentHash) {
      await db.query(
        `UPDATE articles SET title=$1, content=$2, summary=COALESCE(NULLIF($3,''), summary), content_hash=$4,
           content_quality='full', category=$5, image_url=COALESCE(NULLIF($6,''), image_url),
           audio_file_path=NULL, audio_created_at=NULL, summary_for_tts=NULL,
           content_updated_at=NOW(), updated_at=NOW(), last_checked_at=NOW()
         WHERE id=$7`,
        [a.title, a.content, a.summary, contentHash, category, a.imageUrl, ex.id]);
      return { action: 'updated', id: ex.id };
    }
    await db.query('UPDATE articles SET last_checked_at = NOW() WHERE id = $1', [ex.id]);
    return { action: 'unchanged', id: ex.id };
  }

  if (hasBody && a.content.length >= 100) {
    const dup = (await db.query('SELECT id FROM articles WHERE content_hash = $1 AND is_deleted = false LIMIT 1', [contentHash])).rows[0];
    if (dup) {
      await db.query('UPDATE articles SET source_urls = array_append(source_urls, $1), last_checked_at = NOW() WHERE id = $2 AND NOT ($1 = ANY(source_urls))', [a.url, dup.id]);
      return { action: 'duplicate_content', id: dup.id };
    }
  }

  const ins = await db.query(
    `INSERT INTO articles (source_id, title, content, summary, source_name, original_url, url_hash, content_hash,
        category, tags, published_at, published_date, image_url, content_quality, source_urls, last_checked_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,NOW())
     ON CONFLICT (url_hash) DO NOTHING RETURNING id`,
    [sourceId, a.title, hasBody ? a.content : null, a.summary || null, sourceName, a.url, urlHash, contentHash,
      category, a.category ? [clean(a.category)] : [], published, publishedDate, a.imageUrl || null,
      hasBody ? 'full' : 'title_only', [a.url]]);
  if (!ins.rows.length) return { action: 'unchanged', id: null };   // מרוץ - מישהו הכניס באותו רגע
  return { action: 'created', id: ins.rows[0].id, estimatedDate: !when };
}

// ---------- שמירה זמנית בכשל DB + שחזור ----------
const spoolDir = () => process.env.SPOOL_DIR || path.join(process.env.AUDIO_STORAGE_PATH || './data', 'spool');
function spoolArticle(a, sourceId, sourceName) {
  const dir = spoolDir();
  fs.mkdirSync(dir, { recursive: true });
  if (fs.readdirSync(dir).length >= 500) throw new Error('תיקיית ההמתנה מלאה (500)');
  const file = path.join(dir, `${Date.now()}_${hashKey(articleKey(a.url)).slice(0, 12)}.json`);
  fs.writeFileSync(file, JSON.stringify({ a, sourceId, sourceName }));
  return file;
}
async function replaySpool() {
  const dir = spoolDir();
  if (!fs.existsSync(dir)) return { replayed: 0, left: 0 };
  let replayed = 0;
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort();
  for (const f of files) {
    const fp = path.join(dir, f);
    try {
      const { a, sourceId, sourceName } = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (a.publishedAt) a.publishedAt = new Date(a.publishedAt);
      await upsertArticle(a, sourceId, sourceName);
      fs.unlinkSync(fp);
      replayed++;
    } catch (e) {
      if (e instanceof SyntaxError) { fs.renameSync(fp, fp + '.corrupt'); continue; }
      logger.db.warn('scrape', `שחזור מהתור הזמני נכשל (${f}): ${e.message}`);
      break;   // כנראה ה-DB עדיין למטה - לא ממשיכים
    }
  }
  const left = fs.readdirSync(dir).filter(f => f.endsWith('.json')).length;
  if (replayed) logger.db.info('scrape', `שוחזרו ${replayed} ידיעות מהתור הזמני`, { left });
  return { replayed, left };
}

// ---------- משיכת ידיעה ----------
async function fetchAndExtract(item, { signal }) {
  const page = await getText(item.url, { signal });
  const art = extractArticle(page.text, item.url);
  if (!art.title) throw new Error('לא נמצאה כותרת בעמוד');
  // identity נשמר לפי הכתובת שגילינו, לא לפי canonical שעלול להיות שונה
  art.url = item.url;
  return art;
}

async function saveOrSpool(art, source, stats) {
  try {
    const r = await upsertArticle(art, source.id, source.name);
    stats[r.action] = (stats[r.action] || 0) + 1;
    if (r.estimatedDate) stats.estimatedDates = (stats.estimatedDates || 0) + 1;
    return r;
  } catch (err) {
    try { spoolArticle(art, source.id, source.name); stats.spooled = (stats.spooled || 0) + 1; }
    catch (e2) { stats.failed++; logger.db.error('scrape', `שמירה וגם תור זמני נכשלו: ${e2.message}`); }
    logger.db.warn('scrape', `שמירת ידיעה נכשלה, נשמרה בתור זמני: ${err.message}`);
    return null;
  }
}

async function mapLimit(items, limit, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const item = items[i++]; await fn(item); }
  }));
}

// ---------- סריקה שוטפת ----------
async function scanHadashot(source, { signal, maxNew = Number(process.env.SCAN_MAX_NEW || 30) } = {}) {
  const t0 = Date.now();
  const stats = { discovered: 0, newUrls: 0, fetched: 0, created: 0, updated: 0, unchanged: 0, duplicate_content: 0, failed: 0, spooled: 0, replayed: 0, recheck: 0 };
  const sp = await replaySpool().catch(() => ({ replayed: 0 }));
  stats.replayed = sp.replayed;

  const { urls, info } = await discoverUrls(source, { signal });
  stats.discovered = urls.length;
  stats.sitemaps = info.sitemaps.length;
  stats.discoveryErrors = info.errors.length ? info.errors.slice(0, 3) : undefined;
  if (!urls.length) {
    const msg = `לא נמצאו כתובות ידיעות באתר (${info.errors.join('; ') || 'ללא שגיאה - ייתכן שהאתר נטען בצד לקוח או ש-articlePathRegex לא מתאים'})`;
    await db.query('UPDATE news_sources SET last_scanned_at=NOW(), error_count=error_count+1, last_error=$1 WHERE id=$2', [msg, source.id]);
    throw new Error(msg);
  }

  const hashes = urls.map(u => hashKey(u.key));
  const known = new Map((await db.query('SELECT url_hash, last_checked_at FROM articles WHERE url_hash = ANY($1)', [hashes])).rows.map(r => [r.url_hash, r]));
  const fresh = urls.filter((u, i) => !known.has(hashes[i]));
  stats.newUrls = fresh.length;

  // ידיעות חדשות: מהחדשה לישנה, עד maxNew בסריקה (השאר ייאספו בסריקה הבאה / בסנכרון הארכיון)
  const batch = fresh.slice(0, maxNew);
  // עדכונים: ידיעות עד 6 שעות שלא נבדקו 30 דקות - עד 10 בסריקה (חוסך פניות לאתר המקור)
  const recheckRows = (await db.query(
    `SELECT original_url FROM articles WHERE source_id=$1 AND is_deleted=false AND published_at > NOW() - INTERVAL '6 hours'
       AND (last_checked_at IS NULL OR last_checked_at < NOW() - INTERVAL '30 minutes') ORDER BY published_at DESC LIMIT 10`, [source.id])).rows;
  const recheck = recheckRows.map(r => ({ url: r.original_url, key: articleKey(r.original_url) }));
  stats.recheck = recheck.length;

  await mapLimit([...batch, ...recheck], 3, async item => {
    if (signal?.aborted) return;
    try {
      const art = await fetchAndExtract(item, { signal });
      stats.fetched++;
      await saveOrSpool(art, source, stats);
    } catch (e) {
      stats.failed++;
      logger.db.warn('scrape', `משיכת ידיעה נכשלה: ${e.message}`);
    }
    await sleep(Number(process.env.SCAN_POLITE_DELAY_MS || 250), signal).catch(() => {});
  });

  const ok = stats.fetched > 0 || batch.length === 0 && recheck.length === 0 || stats.failed < (batch.length + recheck.length);
  await db.query(
    `UPDATE news_sources SET last_scanned_at=NOW(), ${ok ? 'last_success_at=NOW(), error_count=0, last_error=NULL,' : 'error_count=error_count+1,'}
       total_articles = total_articles + $1 WHERE id=$2`, [stats.created, source.id]);
  stats.durationMs = Date.now() - t0;
  if (!ok) throw new Error(`כל ${batch.length + recheck.length} משיכות הידיעות נכשלו (נבדק: ${JSON.stringify({ failed: stats.failed })})`);
  if (stats.fetched === 0 && batch.length + recheck.length > 0) throw new Error('לא חולץ תוכן משום ידיעה');
  return stats;
}

// ---------- ארכיון ----------
async function importArchive(source, { signal, batchSize = Number(process.env.ARCHIVE_BATCH || 40) } = {}) {
  const stats = { total: 0, inDb: 0, missing: 0, incompleteRetried: 0, processed: 0, created: 0, updated: 0, unchanged: 0, duplicate_content: 0, failed: 0, spooled: 0, remaining: 0 };
  await replaySpool().catch(() => {});
  const { urls, info } = await discoverUrls(source, { signal, maxSitemaps: 60 });
  stats.total = urls.length;
  if (!urls.length) throw new Error(`לא נמצאו כתובות לארכיון (${info.errors.join('; ') || 'ריק'})`);

  const hashes = urls.map(u => hashKey(u.key));
  const rows = (await db.query(
    `SELECT url_hash, content_quality, last_checked_at FROM articles WHERE url_hash = ANY($1)`, [hashes])).rows;
  const byHash = new Map(rows.map(r => [r.url_hash, r]));
  stats.inDb = rows.length;

  const todo = [];
  urls.forEach((u, i) => {
    const r = byHash.get(hashes[i]);
    if (!r) { todo.push(u); stats.missing++; }
    else if (r.content_quality !== 'full' && (!r.last_checked_at || Date.now() - new Date(r.last_checked_at) > 24 * 3600e3)) {
      todo.push(u); stats.incompleteRetried++;
    }
  });
  const slice = todo.slice(0, batchSize);
  stats.remaining = todo.length - slice.length;

  await mapLimit(slice, 3, async item => {
    if (signal?.aborted) return;
    try {
      const art = await fetchAndExtract(item, { signal });
      stats.processed++;
      const r = await saveOrSpool(art, source, stats);
      if (!r) return;
    } catch (e) {
      stats.failed++;
      // סימון בדיקה כדי לא לנסות שוב ושוב באותה שעה
      await db.query('UPDATE articles SET last_checked_at=NOW() WHERE url_hash=$1', [hashKey(item.key)]).catch(() => {});
      logger.db.warn('archive', `ייבוא ארכיון: ${item.url} - ${e.message}`);
    }
    await sleep(Number(process.env.ARCHIVE_POLITE_DELAY_MS || 400), signal).catch(() => {});
  });
  return stats;
}

// ---------- אבחון ----------
async function probe(source) {
  const out = { source: source.url, checkedAt: new Date().toISOString() };
  try {
    const home = await getText(source.url, { retries: 0 });
    const $ = cheerio.load(home.text);
    const textLen = clean($('body').text()).length;
    out.homepage = { ok: true, bytes: home.text.length, visibleTextChars: textLen, scripts: $('script[src]').length };
    out.homepage.looksLikeClientRenderedApp = textLen < 300 && $('script[src]').length > 0;
  } catch (e) { out.homepage = { ok: false, error: e.message }; }
  const { urls, info } = await discoverUrls(source).catch(e => ({ urls: [], info: { errors: [e.message], sitemaps: [] } }));
  out.discovery = { articleUrls: urls.length, viaHome: info.homepageLinks, sitemaps: info.sitemaps, errors: info.errors, sample: urls.slice(0, 3).map(u => u.url) };
  if (urls[0]) {
    try { const a = await fetchAndExtract(urls[0], {}); out.sampleExtraction = { title: a.title, contentChars: a.content.length, category: a.category || null, publishedAt: a.publishedAt, hasImage: !!a.imageUrl }; }
    catch (e) { out.sampleExtraction = { error: e.message }; }
  }
  return out;
}

async function getHadashotSource() {
  return (await db.query(`SELECT * FROM news_sources WHERE source_type='hadashot' AND is_active=true ORDER BY id LIMIT 1`)).rows[0] || null;
}

module.exports = { scanHadashot, importArchive, probe, getHadashotSource, extractArticle, upsertArticle, replaySpool, spoolDir, articleKey, hashKey, discoverUrls };
