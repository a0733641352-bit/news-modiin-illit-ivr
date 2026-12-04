const cheerio = require("cheerio");
const crypto = require("node:crypto");
const store = require("./store");

const clean = value => String(value || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
const absolute = (href, base) => { try { return new URL(href, base).href; } catch { return ""; } };
const headers = { "user-agent": "ModiinIllitNewsArchive/2.0 (+automated news archive)" };

function articleKey(value) {
  try {
    const url = new URL(value);
    const path = (url.pathname + url.hash).replace(/\/+$/, "");
    const match = path.match(/(?:^|\/)a\/([^/?#]+)/i);
    return match ? match[1].toLowerCase() : url.href.replace(/\/+$/, "").toLowerCase();
  } catch { return String(value || "").replace(/\/+$/, "").toLowerCase(); }
}

async function get(url, timeout = 18000) {
  const response = await fetch(url, {
    headers, signal: AbortSignal.timeout(timeout), redirect: "follow"
  });
  if (!response.ok) throw new Error("HTTP " + response.status);
  return { response, text: await response.text() };
}

async function sitemapArticleUrls(base) {
  const candidates = [new URL("/sitemap.xml", base).href, new URL("/sitemap-news.xml", base).href];
  const urls = new Set();
  const checked = [];
  for (const sitemapUrl of candidates) {
    try {
      const result = await get(sitemapUrl);
      const xml = cheerio.load(result.text, { xmlMode: true });
      xml("loc").each((_, el) => {
        const value = clean(xml(el).text());
        if (!value) return;
        try {
          const parsed = new URL(value);
          if (parsed.hostname === new URL(base).hostname && /^\/a\/[^/]+\/?$/i.test(parsed.pathname)) {
            urls.add(parsed.href);
          }
        } catch {}
      });
      checked.push(sitemapUrl);
    } catch (error) {
      console.warn("Sitemap import warning:", sitemapUrl, error.message);
    }
  }
  return { urls: [...urls], checked };
}

function jsonLdObjects($) {
  const found = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const value = JSON.parse($(el).contents().text());
      const add = item => {
        if (!item || typeof item !== "object") return;
        if (Array.isArray(item)) item.forEach(add);
        else {
          found.push(item);
          if (Array.isArray(item["@graph"])) item["@graph"].forEach(add);
        }
      };
      add(value);
    } catch {}
  });
  return found;
}

function firstValue($, selectors, attr = "content") {
  for (const selector of selectors) {
    const node = $(selector).first();
    const value = attr === "text" ? node.text() : node.attr(attr);
    if (clean(value)) return clean(value);
  }
  return "";
}

function extractArticle(html, requestedUrl, source) {
  const $ = cheerio.load(html);
  const json = jsonLdObjects($);
  const articleJson = json.find(item =>
    /Article|NewsArticle|ReportageNewsArticle/i.test(String(item["@type"] || "")) ||
    typeof item.articleBody === "string"
  ) || {};

  const canonical = firstValue($, ['link[rel="canonical"]'], "href");
  const url = absolute(canonical, requestedUrl) || requestedUrl;
  const title = firstValue($, [
    'meta[property="og:title"]', 'meta[name="twitter:title"]',
    'h1', 'meta[name="title"]', "title"
  ], "content") || firstValue($, ["h1", "title"], "text") ||
    clean(articleJson.headline || articleJson.name || "");

  const description = firstValue($, [
    'meta[property="og:description"]', 'meta[name="description"]',
    'meta[name="twitter:description"]'
  ]) || clean(articleJson.description || "");

  let body = clean(articleJson.articleBody || "");
  if (!body) {
    const selectors = [
      '[itemprop="articleBody"]', "article .article-content", "article .post-content",
      "article .entry-content", ".article-content", ".post-content",
      ".entry-content", ".news-content", "article", "main"
    ];
    for (const selector of selectors) {
      const node = $(selector).first().clone();
      node.find("script,style,noscript,nav,header,footer,aside,button,form,.share,.related,.comments").remove();
      const candidate = clean(node.text());
      if (candidate.length > body.length) body = candidate;
      if (body.length > 120) break;
    }
  }

  const date = firstValue($, [
    'meta[property="article:published_time"]', 'meta[name="date"]',
    'meta[itemprop="datePublished"]', "time[datetime]"
  ]) || clean(articleJson.datePublished || articleJson.dateCreated || "");

  let category = firstValue($, [
    'meta[property="article:section"]', 'meta[name="news_keywords"]',
    '[itemprop="articleSection"]', ".article-category", ".post-category",
    ".category a", ".cat-links a", ".breadcrumb a:last-child"
  ]) || clean(articleJson.articleSection || "");
  if (category.includes(",")) category = category.split(",")[0].trim();
  if (!category) category = "חדשות";

  const image = firstValue($, [
    'meta[property="og:image"]', 'meta[name="twitter:image"]'
  ]) || (typeof articleJson.image === "string" ? articleJson.image :
    Array.isArray(articleJson.image) ? articleJson.image[0] :
    articleJson.image?.url || "");

  return {
    title, url, summary: description,
    fullText: body.length > 60 ? body.slice(0, 20000) : "",
    category, publishedAt: date || null,
    imageUrl: absolute(image, source) || ""
  };
}

async function importArchive() {
  const db = store.read();
  const source = db.settings.sourceUrl || process.env.NEWS_SOURCE_URL || "https://hadashot-modiinillit.co.il/";
  const base = new URL(source);
  const { urls, checked } = await sitemapArticleUrls(base.href);
  const known = new Map((db.articles || []).map(article => [articleKey(article.url), article]));
  const queue = urls.filter(url => !known.has(articleKey(url)));
  const now = new Date().toISOString();
  const imported = [];
  const failures = [];
  let skipped = 0;
  let cursor = 0;

  async function worker() {
    while (cursor < queue.length) {
      const index = cursor++;
      const url = queue[index];
      try {
        const page = await get(url, 18000);
        const article = extractArticle(page.text, page.response.url || url, base.href);
        if (!article.title || article.fullText.length < 60) {
          skipped++;
          failures.push({ url, reason: "עמוד ללא כותרת או ללא תוכן כתבה מלא שניתן לחלץ" });
          continue;
        }
        imported.push({
          id: crypto.randomUUID(), ...article, source: base.href,
          createdAt: now, status: "published", audioUrl: ""
        });
      } catch (error) {
        failures.push({ url, reason: error.message });
      }
    }
  }

  await Promise.all(Array.from({ length: 4 }, () => worker()));

  let updated = 0;
  store.update(data => {
    const byKey = new Map((data.articles || []).map(article => [articleKey(article.url), article]));
    for (const article of imported) {
      const old = byKey.get(articleKey(article.url));
      if (old) {
        // Enrich an existing short record without replacing its identity or deleting it.
        const oldLength = clean(old.fullText || old.content || old.summary).length;
        if (article.fullText.length > oldLength) {
          Object.assign(old, {
            title: article.title || old.title,
            fullText: article.fullText,
            summary: article.summary || old.summary,
            category: article.category || old.category,
            publishedAt: article.publishedAt || old.publishedAt,
            imageUrl: article.imageUrl || old.imageUrl,
            sourceUrl: article.url
          });
          updated++;
        }
      } else {
        data.articles.unshift(article);
        byKey.set(articleKey(article.url), article);
      }
    }
    data.lastSync = now;
    data.archiveImport = {
      completedAt: now, source: base.href, sitemaps: checked,
      sitemapArticleUrls: urls.length, imported: imported.length,
      updated, skipped, failed: failures.length
    };
  });

  return {
    source: base.href, sitemaps: checked, discoveredArticleUrls: urls.length,
    imported: imported.length, updated, skipped, failures: failures.slice(0, 30),
    totalArchived: store.read().articles.length, lastSync: now
  };
}

// Keep the existing sync endpoint and scheduled sync behavior, but make it
// import all previously unseen article URLs from the source sitemaps.
async function scrape() {
  return importArchive();
}

module.exports = { scrape, importArchive };
