const cheerio = require("cheerio");
const crypto = require("node:crypto");
const store = require("./store");

const clean = value => String(value || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
const absolute = (href, base) => { try { return new URL(href, base).href; } catch { return ""; } };
const headers = { "user-agent": "ModiinIllitNewsArchive/2.1 (+automated news archive)" };

function articleKey(value) {
  try {
    const url = new URL(value);
    const pathAndHash = (url.pathname + url.hash).replace(/\/+$/, "");
    const match = pathAndHash.match(/(?:^|\/)a\/([^/?#]+)/i);
    if (match) return match[1].toLowerCase();
    url.search = "";
    url.hash = "";
    return url.origin.toLowerCase() + url.pathname.replace(/\/+$/, "").toLowerCase();
  } catch {
    return String(value || "").replace(/[?#].*$/, "").replace(/\/+$/, "").toLowerCase();
  }
}

async function get(url, timeout = 18000) {
  const response = await fetch(url, {
    headers, signal: AbortSignal.timeout(timeout), redirect: "follow"
  });
  if (!response.ok) throw new Error("HTTP " + response.status);
  return { response, text: await response.text() };
}

async function sitemapArticleUrls(base) {
  const pending = [
    new URL("/sitemap.xml", base).href,
    new URL("/sitemap-news.xml", base).href
  ];
  const seenSitemaps = new Set();
  const urls = new Map();
  const checked = [];
  const host = new URL(base).hostname;

  while (pending.length && seenSitemaps.size < 20) {
    const sitemapUrl = pending.shift();
    if (seenSitemaps.has(sitemapUrl)) continue;
    seenSitemaps.add(sitemapUrl);
    try {
      const result = await get(sitemapUrl);
      const xml = cheerio.load(result.text, { xmlMode: true });
      const locs = xml("loc").map((_, el) => clean(xml(el).text())).get().filter(Boolean);
      checked.push(sitemapUrl);
      for (const value of locs) {
        try {
          const parsed = new URL(value);
          if (parsed.hostname !== host) continue;
          if (/\.xml(?:$|\?)/i.test(parsed.pathname)) {
            if (!seenSitemaps.has(parsed.href)) pending.push(parsed.href);
          } else if (/^\/a\/[^/]+\/?$/i.test(parsed.pathname)) {
            urls.set(articleKey(parsed.href), parsed.href);
          }
        } catch {}
      }
    } catch (error) {
      console.warn("Sitemap import warning:", sitemapUrl, error.message);
    }
  }
  return { urls: [...urls.values()], checked };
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
          if (item.mainEntity && typeof item.mainEntity === "object") add(item.mainEntity);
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
    /Article|NewsArticle|ReportageNewsArticle/i.test(
      Array.isArray(item["@type"]) ? item["@type"].join(" ") : String(item["@type"] || "")
    ) || typeof item.articleBody === "string"
  ) || {};

  const canonical = firstValue($, ['link[rel="canonical"]'], "href");
  const url = absolute(canonical, requestedUrl) || requestedUrl;
  const title = firstValue($, [
    'meta[property="og:title"]', 'meta[name="twitter:title"]', 'meta[name="title"]'
  ]) || firstValue($, ["h1", "title"], "text") ||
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
      node.find("script,style,noscript,nav,header,footer,aside,button,form,iframe,svg,.share,.related,.comments,.social").remove();
      const candidate = clean(node.text());
      if (candidate.length > body.length) body = candidate;
      if (body.length >= 120) break;
    }
  }

  const date = firstValue($, [
    'meta[property="article:published_time"]', 'meta[name="date"]',
    'meta[itemprop="datePublished"]'
  ]) || firstValue($, ["time[datetime]"], "datetime") ||
    clean(articleJson.datePublished || articleJson.dateCreated || "");

  let category = firstValue($, [
    'meta[property="article:section"]', 'meta[name="news_keywords"]',
    '[itemprop="articleSection"]', ".article-category", ".post-category",
    ".category a", ".cat-links a", ".breadcrumb a:last-child"
  ]) || clean(articleJson.articleSection || "");
  if (category.includes(",")) category = category.split(",")[0].trim();
  if (!category) category = "חדשות";

  const imageValue = firstValue($, [
    'meta[property="og:image"]', 'meta[name="twitter:image"]'
  ]) || (typeof articleJson.image === "string" ? articleJson.image :
    Array.isArray(articleJson.image) ? articleJson.image[0] :
    articleJson.image?.url || "");

  return {
    title, url, summary: description,
    fullText: body.length >= 60 ? body.slice(0, 20000) : "",
    category, publishedAt: date || null,
    imageUrl: absolute(imageValue, source) || ""
  };
}

function needsRefresh(article) {
  const fullText = clean(article.fullText || article.content || "");
  return fullText.length < 60 || !clean(article.title) ||
    !article.publishedAt || !clean(article.category);
}

async function importArchive() {
  const db = store.read();
  const source = db.settings?.sourceUrl || process.env.NEWS_SOURCE_URL || "https://hadashot-modiinillit.co.il/";
  const base = new URL(source);
  const { urls, checked } = await sitemapArticleUrls(base.href);
  const known = new Map((db.articles || []).map(article => [articleKey(article.url || article.sourceUrl), article]));
  const queue = urls.filter(url => {
    const existing = known.get(articleKey(url));
    return !existing || needsRefresh(existing);
  });

  const now = new Date().toISOString();
  const parsedArticles = [];
  const failures = [];
  let skipped = 0;
  let cursor = 0;

  async function worker() {
    while (cursor < queue.length) {
      const url = queue[cursor++];
      try {
        const page = await get(url, 18000);
        const article = extractArticle(page.text, page.response.url || url, base.href);
        if (!article.title || article.fullText.length < 60) {
          skipped++;
          failures.push({ url, reason: "לא נמצא בעמוד תוכן כתבה מלא (לפחות 60 תווים) וכותרת תקינה" });
          continue;
        }
        parsedArticles.push(article);
      } catch (error) {
        failures.push({ url, reason: error.message });
      }
    }
  }

  await Promise.all(Array.from({ length: 4 }, () => worker()));

  let imported = 0;
  let updated = 0;
  let unchanged = 0;
  store.update(data => {
    if (!Array.isArray(data.articles)) data.articles = [];
    const byKey = new Map(data.articles.map(article => [articleKey(article.url || article.sourceUrl), article]));
    for (const article of parsedArticles) {
      const key = articleKey(article.url);
      const old = byKey.get(key);
      if (old) {
        const oldText = clean(old.fullText || old.content || "");
        const changed = article.fullText.length > oldText.length ||
          !old.title || !old.publishedAt || !old.category ||
          (!old.imageUrl && article.imageUrl) || (!old.summary && article.summary);
        if (!changed) {
          unchanged++;
          continue;
        }
        Object.assign(old, {
          title: article.title || old.title,
          fullText: article.fullText.length > oldText.length ? article.fullText : old.fullText,
          summary: article.summary || old.summary || "",
          category: article.category || old.category || "חדשות",
          publishedAt: article.publishedAt || old.publishedAt || null,
          imageUrl: article.imageUrl || old.imageUrl || "",
          sourceUrl: article.url,
          url: old.url || article.url
        });
        updated++;
      } else {
        const fresh = {
          id: crypto.randomUUID(), ...article, source: base.href,
          sourceUrl: article.url, createdAt: now, status: "published", audioUrl: ""
        };
        data.articles.unshift(fresh);
        byKey.set(key, fresh);
        imported++;
      }
    }
    data.lastSync = now;
    data.archiveImport = {
      completedAt: now, source: base.href, sitemaps: checked,
      sitemapArticleUrls: urls.length, attempted: queue.length,
      imported, updated, unchanged, skipped, failed: failures.length,
      totalArchived: data.articles.length
    };
  });

  const finalDb = store.read();
  const fullTextCount = finalDb.articles.filter(a => clean(a.fullText || a.content).length >= 60).length;
  return {
    source: base.href, sitemaps: checked, discoveredArticleUrls: urls.length,
    attempted: queue.length, imported, updated, unchanged, skipped,
    failed: failures.length, failures: failures.slice(0, 40),
    totalArchived: finalDb.articles.length, fullTextCount,
    lastSync: now
  };
}

async function scrape() {
  return importArchive();
}

module.exports = { scrape, importArchive };
