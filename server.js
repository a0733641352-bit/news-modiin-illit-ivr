const express = require("express");
const helmet = require("helmet");
const path = require("node:path");
const crypto = require("node:crypto");
const store = require("./src/store");
const { scrape } = require("./src/scraper");
const { discoverArchive } = require("./src/discovery");
const { handle: ivrHandle } = require("./src/ivr");

const app = express();
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, "public")));
const port = process.env.PORT || 10000;
const password = process.env.ADMIN_PASSWORD || "";

function auth(req, res, next) {
  if (!password) return res.status(503).json({ error: "ADMIN_PASSWORD לא הוגדר בשרת" });
  const token = req.get("x-admin-password") || req.query.adminPassword || "";
  if (crypto.timingSafeEqual(Buffer.from(String(token).padEnd(128).slice(0,128)), Buffer.from(password.padEnd(128).slice(0,128)))) return next();
  return res.status(401).json({ error: "סיסמה שגויה" });
}
app.get("/health", (_, res) => {
  const db = store.read();
  const fullTextCount = db.articles.filter(a => String(a.fullText || a.content || "").trim().length >= 60).length;
  res.json({
    ok: true, service: "news-modiin-illit-ivr", time: new Date().toISOString(),
    archive: {
      totalArticles: db.articles.length, fullTextArticles: fullTextCount,
      lastSync: db.lastSync || null, lastImport: db.archiveImport || null
    }
  });
});
app.get("/api/status", auth, (_, res) => {
  const db = store.read();
  res.json({ articles: db.articles.length, messages: db.messages.length, lastSync: db.lastSync, sourceUrl: db.settings.sourceUrl });
});
app.get("/api/articles", auth, (req, res) => {
  const db = store.read();
  const { category, q, from, to, date } = req.query;
  const term = String(q || "").trim().toLocaleLowerCase("he");
  const filtered = db.articles.filter(article => {
    if (category && category !== "all" && article.category !== category) return false;
    const published = article.publishedAt || article.date || article.createdAt || "";
    const day = String(published).slice(0, 10);
    if (date && day !== String(date)) return false;
    if (from && day < String(from)) return false;
    if (to && day > String(to)) return false;
    if (term) {
      const haystack = [article.title, article.summary, article.fullText, article.category]
        .join(" ").toLocaleLowerCase("he");
      if (!haystack.includes(term)) return false;
    }
    return true;
  });
  res.json(filtered);
});
app.post("/api/articles", auth, (req, res) => {
  const { title, url = "", fullText = "", category = "חדשות", audioUrl = "" } = req.body || {};
  if (!title || !String(title).trim()) return res.status(400).json({ error: "יש להזין כותרת" });
  const article = { id: crypto.randomUUID(), title: String(title).trim(), url, fullText, summary: "", category, audioUrl, source: "manual", createdAt: new Date().toISOString(), status: "published" };
  store.update(db => { db.articles.unshift(article); });
  res.status(201).json(article);
});
app.patch("/api/articles/:id", auth, (req, res) => {
  let updated;
  store.update(db => { const a = db.articles.find(x => x.id === req.params.id); if (a) { Object.assign(a, req.body); updated = a; } });
  updated ? res.json(updated) : res.status(404).json({ error: "הידיעה לא נמצאה" });
});
app.delete("/api/articles/:id", auth, (req, res) => {
  store.update(db => { db.articles = db.articles.filter(a => a.id !== req.params.id); });
  res.json({ ok: true });
});
app.get("/api/messages", auth, (_, res) => res.json(store.read().messages));
app.post("/api/messages", auth, (req, res) => {
  const text = String(req.body?.text || "").trim();
  if (!text) return res.status(400).json({ error: "יש להזין תוכן להודעה" });
  const message = { id: crypto.randomUUID(), text, active: req.body.active !== false, createdAt: new Date().toISOString() };
  store.update(db => db.messages.unshift(message));
  res.status(201).json(message);
});
app.delete("/api/messages/:id", auth, (req, res) => {
  store.update(db => { db.messages = db.messages.filter(m => m.id !== req.params.id); });
  res.json({ ok: true });
});
app.post("/api/sync", auth, async (_, res) => {
  try { res.json(await scrape()); } catch (e) { res.status(502).json({ error: e.message }); }
});
app.get("/api/discovery", auth, async (_, res) => {
  try { res.json(await discoverArchive()); } catch (e) { res.status(502).json({ error: e.message }); }
});
app.post("/api/settings/source", auth, (req, res) => {
  const url = String(req.body?.url || "");
  try { const parsed = new URL(url); if (!["http:", "https:"].includes(parsed.protocol)) throw new Error(); }
  catch { return res.status(400).json({ error: "כתובת אתר לא תקינה" }); }
  store.update(db => { db.settings.sourceUrl = url; });
  res.json({ ok: true, sourceUrl: url });
});
app.all("/yemot", ivrHandle);
app.all("/yemot/*", ivrHandle);
app.listen(port, () => {
  console.log("News IVR listening on", port);
  const minutes = Math.max(5, Number(process.env.SCRAPE_INTERVAL_MINUTES || 5));
  setTimeout(() => scrape()
    .then(report => console.log("ARCHIVE_IMPORT", JSON.stringify(report)))
    .catch(e => console.error("Initial scrape:", e.message)), 8000);
  setTimeout(() => discoverArchive().then(report => console.log("ARCHIVE_DISCOVERY", JSON.stringify(report))).catch(e => console.error("Archive discovery:", e.message)), 12000);
  setInterval(() => scrape()
    .then(report => console.log("ARCHIVE_IMPORT", JSON.stringify(report)))
    .catch(e => console.error("Scheduled scrape:", e.message)), minutes * 60 * 1000);
});
