/**
 * מנוע חילוץ חדשות - מודיעין עילית אונליין
 * תומך ב-RSS, Sitemap, Web scraping
 */

const axios = require('axios');
const cheerio = require('cheerio');
const RSSParser = require('rss-parser');
const { parseString } = require('xml2js');
const crypto = require('crypto');
const logger = require('../logger');
const db = require('../db');

const rssParser = new RSSParser({
  timeout: 15000,
  headers: { 'User-Agent': 'ModiinEliteOnline/2.0 News Aggregator' },
});

// --- עזרים ---
function normalizeUrl(url) {
  if (!url) return null;
  try {
    const u = new URL(url.trim());
    u.hash = '';
    // הסרת פרמטרים של מעקב
    ['utm_source','utm_medium','utm_campaign','fbclid','gclid'].forEach(p => u.searchParams.delete(p));
    return u.toString().replace(/\/$/, '');
  } catch { return url.trim(); }
}

function hashUrl(url) {
  return crypto.createHash('sha256').update(normalizeUrl(url) || url).digest('hex');
}

function hashContent(title, content) {
  const str = (title || '') + '|' + (content || '').substring(0, 500);
  return crypto.createHash('sha256').update(str).digest('hex');
}

function detectNeighborhood(text) {
  const map = {
    'קרית ספר': ['קרית ספר', 'ק"ס'],
    'ברכפלד': ['ברכפלד'],
    'גרין פארק': ['גרין פארק', 'green park'],
    'סנהדריה': ['סנהדריה'],
    'רמות': ['רמות'],
    'כלל העיר': [],
  };
  const lower = text.toLowerCase();
  for (const [neighborhood, keywords] of Object.entries(map)) {
    if (keywords.some(k => lower.includes(k.toLowerCase()))) return neighborhood;
  }
  return null;
}

function detectCategory(text) {
  const categories = {
    'חירום': ['חירום', 'אזעקה', 'פיגוע', 'שריפה', 'תאונה', 'נפגע'],
    'עירייה': ['עירייה', 'ראש העיר', 'עיריית', 'עיר'],
    'תחבורה': ['תחבורה', 'כביש', 'אוטובוס', 'תנועה', 'חסימה', 'כבישים'],
    'קהילה': ['קהילה', 'בית כנסת', 'גמ"ח', 'התנדבות', 'אירוע'],
    'שירותים': ['בריאות', 'רפואה', 'מרפאה', 'בית ספר', 'חינוך'],
    'נדל"ן': ['דירה', 'בנייה', 'פרויקט', 'דיור'],
    'כלכלה': ['עסק', 'חנות', 'מחירים'],
    'כללי': [],
  };
  const lower = text.toLowerCase();
  for (const [cat, keywords] of Object.entries(categories)) {
    if (keywords.some(k => lower.includes(k))) return cat;
  }
  return 'כללי';
}

// --- HTTP Client ---
const axiosClient = axios.create({
  timeout: 20000,
  headers: {
    'User-Agent': 'ModiinEliteOnline/2.0 (+https://modiin-elite.onrender.com)',
    'Accept': 'text/html,application/xhtml+xml,application/xml,application/rss+xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'he,en;q=0.5',
  },
  maxRedirects: 5,
});

// --- שמירת ידיעה ---
async function saveArticle(article, sourceId) {
  const urlHash = hashUrl(article.url);
  const contentHash = hashContent(article.title, article.content);

  // בדיקת כפילות
  const existing = await db.query(
    `SELECT id, content_quality, source_urls FROM articles WHERE url_hash = $1`,
    [urlHash]
  );

  if (existing.rows.length > 0) {
    const ex = existing.rows[0];
    // עדכון אם יש תוכן חדש
    if (article.content && ex.content_quality !== 'full') {
      await db.query(
        `UPDATE articles SET content = $1, summary = $2, content_quality = $3, updated_at = NOW()
         WHERE url_hash = $4`,
        [article.content, article.summary, article.content ? 'full' : 'partial', urlHash]
      );
      return { action: 'updated', id: ex.id };
    }
    return { action: 'duplicate', id: ex.id };
  }

  const neighborhood = detectNeighborhood((article.title || '') + ' ' + (article.content || ''));
  const category = detectCategory((article.title || '') + ' ' + (article.content || ''));

  const result = await db.query(
    `INSERT INTO articles 
      (source_id, title, content, source_name, original_url, url_hash, content_hash,
       category, neighborhood, published_at, published_date, image_url, content_quality, source_urls)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     RETURNING id`,
    [
      sourceId,
      article.title,
      article.content || null,
      article.sourceName,
      article.url,
      urlHash,
      contentHash,
      category,
      neighborhood,
      article.publishedAt || new Date(),
      article.publishedDate || new Date().toISOString().split('T')[0],
      article.imageUrl || null,
      article.content ? 'full' : 'title_only',
      [article.url],
    ]
  );

  return { action: 'created', id: result.rows[0].id };
}

// ===================================================================
// SCRAPERS ייעודיים לכל מקור
// ===================================================================

class BaseScraper {
  constructor(source) {
    this.source = source;
    this.name = source.name;
  }

  async fetch(url) {
    const res = await axiosClient.get(url);
    return res.data;
  }

  async tryRSS(rssUrl) {
    try {
      const feed = await rssParser.parseURL(rssUrl);
      return feed.items.map(item => ({
        title: item.title,
        url: item.link,
        content: item.content || item.contentSnippet || null,
        publishedAt: item.pubDate ? new Date(item.pubDate) : null,
        publishedDate: item.pubDate ? new Date(item.pubDate).toISOString().split('T')[0] : null,
        imageUrl: item.enclosure?.url || null,
        sourceName: this.name,
      }));
    } catch { return null; }
  }
}

// --- הכל בעיר ---
class HakolBairScraper extends BaseScraper {
  async getArticles() {
    const articles = [];
    
    // ניסיון RSS
    const rss = await this.tryRSS('https://www.hakolbair.com/feed/');
    if (rss) return rss;

    try {
      const html = await this.fetch('https://www.hakolbair.com/');
      const $ = cheerio.load(html);
      
      $('article, .post, .news-item, h2 a, h3 a').each((i, el) => {
        const link = $(el).is('a') ? $(el) : $(el).find('a').first();
        const href = link.attr('href');
        const title = link.text().trim() || $(el).find('h2, h3, .title').first().text().trim();
        if (href && title && title.length > 5) {
          articles.push({
            title,
            url: href.startsWith('http') ? href : `https://www.hakolbair.com${href}`,
            sourceName: this.name,
            publishedAt: new Date(),
          });
        }
      });
    } catch (err) {
      logger.warn('חילוץ', `שגיאה ב-HakolBair: ${err.message}`);
    }
    return articles;
  }

  async getFullArticle(url) {
    try {
      const html = await this.fetch(url);
      const $ = cheerio.load(html);
      const content = $('.entry-content, .post-content, article .content, .article-body')
        .first().text().trim();
      return content || null;
    } catch { return null; }
  }
}

// --- עיריית מודיעין עילית ---
class ModilScraper extends BaseScraper {
  async getArticles() {
    const articles = [];
    const urls = [this.source.url, 'https://www.modil.org.il/news/archive/'];
    
    for (const pageUrl of urls) {
      try {
        const html = await this.fetch(pageUrl);
        const $ = cheerio.load(html);
        
        $('a[href*="/news/"], .news-item a, .post a').each((i, el) => {
          const href = $(el).attr('href');
          const title = $(el).text().trim() || $(el).attr('title');
          if (href && title && title.length > 5 && href.includes('/news/')) {
            const fullUrl = href.startsWith('http') ? href : `https://www.modil.org.il${href}`;
            articles.push({
              title,
              url: fullUrl,
              sourceName: this.name,
              publishedAt: new Date(),
            });
          }
        });
      } catch (err) {
        logger.warn('חילוץ', `שגיאה ב-Modil: ${err.message}`);
      }
    }
    return articles;
  }

  async getFullArticle(url) {
    try {
      const html = await this.fetch(url);
      const $ = cheerio.load(html);
      
      const dateEl = $('.date, time, .published').first();
      const publishedAt = dateEl.attr('datetime') ? new Date(dateEl.attr('datetime')) : null;
      
      const content = $('.entry-content, .news-content, .article-text, .content-area')
        .first().text().trim();
      return { content: content || null, publishedAt };
    } catch { return {}; }
  }
}

// --- אמס ---
class EmessScraper extends BaseScraper {
  async getArticles() {
    const rss = await this.tryRSS('https://www.emess.co.il/rss/');
    if (rss) return rss.filter(a => a.url?.includes('1933') || a.title?.includes('מודיעין'));

    try {
      const html = await this.fetch(this.source.url);
      const $ = cheerio.load(html);
      const articles = [];
      
      $('article a, .item a, h2 a, .title a').each((i, el) => {
        const href = $(el).attr('href');
        const title = $(el).text().trim();
        if (href && title && title.length > 5) {
          articles.push({
            title,
            url: href.startsWith('http') ? href : `https://www.emess.co.il${href}`,
            sourceName: this.name,
            publishedAt: new Date(),
          });
        }
      });
      return articles;
    } catch (err) {
      logger.warn('חילוץ', `שגיאה ב-Emess: ${err.message}`);
      return [];
    }
  }
}

// --- JDN ---
class JdnScraper extends BaseScraper {
  async getArticles() {
    const rss = await this.tryRSS('https://www.jdn.co.il/feed/');
    if (rss) return rss.filter(a => a.url?.includes('מודיעין') || a.title?.includes('מודיעין'));

    try {
      const articles = [];
      for (const url of [this.source.url, 'https://www.jdn.co.il/tag/מודיעין-עילית/']) {
        const html = await this.fetch(url);
        const $ = cheerio.load(html);
        
        $('h2.post-title a, .article-title a, article h2 a').each((i, el) => {
          const href = $(el).attr('href');
          const title = $(el).text().trim();
          if (href && title) {
            articles.push({
              title,
              url: href.startsWith('http') ? href : `https://www.jdn.co.il${href}`,
              sourceName: this.name,
              publishedAt: new Date(),
            });
          }
        });
      }
      return articles;
    } catch (err) {
      logger.warn('חילוץ', `שגיאה ב-JDN: ${err.message}`);
      return [];
    }
  }

  async getFullArticle(url) {
    try {
      const html = await this.fetch(url);
      const $ = cheerio.load(html);
      const content = $('.entry-content, .post-content').text().trim();
      return { content: content || null };
    } catch { return {}; }
  }
}

// --- המחדש ---
class HaMechadeshScraper extends BaseScraper {
  async getArticles() {
    const rss = await this.tryRSS('https://hm-news.co.il/feed/');
    if (rss) return rss.filter(a => a.title?.includes('מודיעין') || a.url?.includes('מודיעין'));

    try {
      const html = await this.fetch(this.source.url);
      const $ = cheerio.load(html);
      const articles = [];
      
      $('article a, .post-title a, h2 a').each((i, el) => {
        const href = $(el).attr('href');
        const title = $(el).text().trim();
        if (href && title && title.length > 5) {
          articles.push({
            title,
            url: href.startsWith('http') ? href : `https://hm-news.co.il${href}`,
            sourceName: this.name,
            publishedAt: new Date(),
          });
        }
      });
      return articles;
    } catch (err) {
      logger.warn('חילוץ', `שגיאה ב-HaMechadesh: ${err.message}`);
      return [];
    }
  }
}

// --- כל רגע ---
class KoreScraper extends BaseScraper {
  async getArticles() {
    try {
      const html = await this.fetch(this.source.url);
      const $ = cheerio.load(html);
      const articles = [];
      
      $('a[href*="/article/"], .news-item a, article a').each((i, el) => {
        const href = $(el).attr('href');
        const title = $(el).text().trim() || $(el).closest('article').find('h2,h3').first().text().trim();
        if (href && title && title.length > 5) {
          articles.push({
            title,
            url: href.startsWith('http') ? href : `https://www.kore.co.il${href}`,
            sourceName: this.name,
            publishedAt: new Date(),
          });
        }
      });
      return articles;
    } catch (err) {
      logger.warn('חילוץ', `שגיאה ב-Kore: ${err.message}`);
      return [];
    }
  }
}

// --- מפה לסקרייפר לפי מקור ---
function getScraperForSource(source) {
  const urlMap = {
    'hakolbair.com': HakolBairScraper,
    'modil.org.il': ModilScraper,
    'emess.co.il': EmessScraper,
    'jdn.co.il': JdnScraper,
    'hm-news.co.il': HaMechadeshScraper,
    'kore.co.il': KoreScraper,
  };

  for (const [domain, ScraperClass] of Object.entries(urlMap)) {
    if (source.url.includes(domain)) return new ScraperClass(source);
  }
  return new BaseScraper(source); // fallback גנרי
}

// --- סריקת מקור בודד ---
async function scanSource(source) {
  if (source.source_type === 'hadashot') {
    const { scanHadashot } = require('../automation/hadashot');
    const stats = await scanHadashot(source);
    return { sourceId: source.id, sourceName: source.name, articlesFound: stats.discovered, articlesCreated: stats.created,
      articlesUpdated: stats.updated, duplicates: stats.unchanged + stats.duplicate_content, errors: stats.failed, duration: stats.durationMs };
  }
  const startTime = Date.now();
  logger.db.info('scrape', `מתחיל סריקה: ${source.name}`);
  
  const result = {
    sourceId: source.id,
    sourceName: source.name,
    articlesFound: 0,
    articlesCreated: 0,
    articlesUpdated: 0,
    duplicates: 0,
    errors: 0,
    duration: 0,
  };

  try {
    const scraper = getScraperForSource(source);
    const articles = await scraper.getArticles();
    result.articlesFound = articles.length;

    for (const article of articles.slice(0, 50)) {
      try {
        const saveResult = await saveArticle(article, source.id);
        if (saveResult.action === 'created') result.articlesCreated++;
        else if (saveResult.action === 'updated') result.articlesUpdated++;
        else result.duplicates++;
      } catch (err) {
        result.errors++;
        logger.warn('scrape', `שגיאה בשמירת ידיעה: ${err.message}`);
      }
    }

    // עדכון סטטוס מקור
    await db.query(
      `UPDATE news_sources SET last_scanned_at = NOW(), last_success_at = NOW(),
       total_articles = total_articles + $1, error_count = 0
       WHERE id = $2`,
      [result.articlesCreated, source.id]
    );

    result.duration = Date.now() - startTime;
    logger.db.info('scrape', `סריקה הושלמה: ${source.name}`, result);
    return result;

  } catch (err) {
    await db.query(
      `UPDATE news_sources SET last_scanned_at = NOW(), error_count = error_count + 1,
       last_error = $1 WHERE id = $2`,
      [err.message, source.id]
    );
    logger.db.error('scrape', `שגיאה בסריקת ${source.name}: ${err.message}`);
    result.errors = 1;
    return result;
  }
}

// --- ייבוא היסטורי ---
async function runHistoricalImport(sourceId, options = {}) {
  const { resumeFrom = null } = options;
  
  const sourceRes = await db.query('SELECT * FROM news_sources WHERE id = $1', [sourceId]);
  if (!sourceRes.rows.length) throw new Error('מקור לא נמצא');
  
  const source = sourceRes.rows[0];
  
  // יצירת סשן ייבוא
  const sessionRes = await db.query(
    `INSERT INTO import_sessions (source_id, status) VALUES ($1, 'running') RETURNING id`,
    [sourceId]
  );
  const sessionId = sessionRes.rows[0].id;

  logger.db.info('import', `מתחיל ייבוא היסטורי: ${source.name}`, { sessionId });

  let urlsFound = 0, imported = 0, failed = 0, duplicates = 0;
  const scraper = getScraperForSource(source);

  try {
    // ניסיון לקבל sitemap
    const sitemapUrls = await getSitemapUrls(source.url);
    urlsFound = sitemapUrls.length;

    await db.query(
      `UPDATE import_sessions SET urls_found = $1 WHERE id = $2`,
      [urlsFound, sessionId]
    );

    for (let i = 0; i < sitemapUrls.length; i++) {
      const url = sitemapUrls[i];
      
      // שמירת נקודת המשך
      if (i % 10 === 0) {
        await db.query(
          `UPDATE import_sessions SET last_url_processed = $1, last_page = $2,
           articles_imported = $3, articles_failed = $4, duplicates_found = $5
           WHERE id = $6`,
          [url, i, imported, failed, duplicates, sessionId]
        );
      }

      try {
        const article = { title: url, url, sourceName: source.name, publishedAt: null };
        const result = await saveArticle(article, sourceId);
        if (result.action === 'created') imported++;
        else duplicates++;
      } catch {
        failed++;
      }

      // עיכוב כדי לא להעמיס
      if (i % 5 === 4) await new Promise(r => setTimeout(r, 1000));
    }

    await db.query(
      `UPDATE import_sessions SET status = 'completed', completed_at = NOW(),
       articles_imported = $1, articles_failed = $2, duplicates_found = $3,
       articles_full = $1 WHERE id = $4`,
      [imported, failed, duplicates, sessionId]
    );

    logger.db.info('import', `ייבוא הושלם: ${source.name}`, { imported, failed, duplicates });
    return { sessionId, imported, failed, duplicates, urlsFound };

  } catch (err) {
    await db.query(
      `UPDATE import_sessions SET status = 'failed', error_log = $1 WHERE id = $2`,
      [err.message, sessionId]
    );
    throw err;
  }
}

async function getSitemapUrls(baseUrl) {
  const urls = [];
  const sitemapPaths = ['/sitemap.xml', '/news-sitemap.xml', '/sitemap_news.xml', '/sitemap_index.xml'];
  
  for (const sitemapPath of sitemapPaths) {
    try {
      const domain = new URL(baseUrl).origin;
      const res = await axiosClient.get(domain + sitemapPath, { timeout: 10000 });
      
      await new Promise((resolve, reject) => {
        parseString(res.data, (err, result) => {
          if (err) return resolve();
          
          // sitemap index
          const sitemaps = result?.sitemapindex?.sitemap || [];
          // urlset
          const urlset = result?.urlset?.url || [];
          
          urlset.forEach(u => {
            const loc = u.loc?.[0];
            if (loc) urls.push(loc);
          });
          resolve();
        });
      });
      
      if (urls.length > 0) break;
    } catch { continue; }
  }
  
  return urls;
}

module.exports = {
  detectCategory,
  detectNeighborhood,
  scanSource,
  saveArticle,
  runHistoricalImport,
  getScraperForSource,
  hashUrl,
  normalizeUrl,
};
