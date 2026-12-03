const cheerio = require("cheerio");
const crypto = require("node:crypto");
const store = require("./store");

const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
const absolute = (href, base) => { try { return new URL(href, base).href; } catch { return ""; } };

async function scrape() {
  const db = store.read();
  const source = db.settings.sourceUrl || process.env.NEWS_SOURCE_URL;
  if (!source) throw new Error("NEWS_SOURCE_URL is not configured");
  const response = await fetch(source, { headers: { "user-agent": "ModiinIllitNewsBot/1.0 (+automated news reader)" }, signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error("News source returned HTTP " + response.status);
  const html = await response.text();
  const $ = cheerio.load(html);
  const found = new Map();

  // A verified article supplied with its full text is seeded into the archive.
  // It is keyed by its original hash URL, so repeated scans will not duplicate it.
  const suppliedArticle = {
    title: "לידיעת הנהגים: כביש 446 מתחיל להתמלא שוב במים",
    url: "https://hadashot-modiinillit.co.il/#/a/f1796201197086",
    summary: "כביש 446 מתחיל להתמלא שוב במים בעקבות הגשמים. סעו בזהירות ושמרו על עצמכם!",
    fullText: "כביש 446 מתחיל להתמלא שוב במים בעקבות הגשמים. סעו בזהירות ושמרו על עצמכם!",
    category: "תנועה",
    publishedAt: "2026-12-02T10:46:00+02:00",
    imageUrl: "https://hadashot-modiinillit.co.il/assets/road446-1796201110868.jpg"
  };
  found.set(suppliedArticle.url, suppliedArticle);

  $("article, .post, .news-item, .elementor-post, .jeg_post, .td_module_wrap, .entry").each((_, el) => {
    const node = $(el);
    const link = node.find("h1 a, h2 a, h3 a, .entry-title a, a[href]").first();
    const title = clean(node.find("h1,h2,h3,.entry-title").first().text() || link.text());
    const url = absolute(link.attr("href"), source);
    const summary = clean(node.find("p,.excerpt,.entry-summary").first().text());
    if (title.length > 8 && url.startsWith("http")) found.set(url, { title, url, summary, category: clean(node.find(".category,.cat-links").first().text()) || "חדשות", publishedAt: node.find("time").attr("datetime") || null });
  });

  if (!found.size) {
    $("h1 a,h2 a,h3 a,.entry-title a").each((_, el) => {
      const title = clean($(el).text());
      const url = absolute($(el).attr("href"), source);
      if (title.length > 8 && url.startsWith("http") && new URL(url).hostname === new URL(source).hostname) {
        found.set(url, { title, url, summary: "", category: "חדשות", publishedAt: null });
      }
    });
  }

  const existing = new Set(db.articles.map(a => a.url));
  const now = new Date().toISOString();
  const additions = [];
  for (const item of found.values()) {
    if (existing.has(item.url)) continue;
    let fullText = item.fullText || item.summary;
    if (!item.fullText) {
      try {
        const page = await fetch(item.url, { headers: { "user-agent": "ModiinIllitNewsBot/1.0" }, signal: AbortSignal.timeout(12000) });
        if (page.ok) {
          const articleHtml = await page.text();
          const article$ = cheerio.load(articleHtml);
          const body = article$("article").first().text() || article$(".entry-content").first().text() || article$("main").first().text();
          if (clean(body).length > 80) fullText = clean(body).slice(0, 12000);
        }
      } catch {}
    }
    additions.push({ id: crypto.randomUUID(), ...item, fullText, source, createdAt: now, status: "published", audioUrl: "" });
  }

  store.update(data => {
    // Keep the complete archive: newest articles are placed first, older ones are never trimmed.
    const knownUrls = new Set(data.articles.map(a => a.url));
    const uniqueAdditions = additions.filter(a => !knownUrls.has(a.url));
    data.articles = [...uniqueAdditions, ...data.articles];
    data.lastSync = now;
  });
  return { found: found.size, added: additions.length, totalArchived: store.read().articles.length, source, lastSync: now };
}
module.exports = { scrape };
