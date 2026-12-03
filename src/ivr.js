const store = require("./store");

const cleanTts = value => String(value || "")
  .replace(/[&\r\n<>.-]/g, " ")
  .replace(/\s+/g, " ")
  .trim();

const menu = "ברוכים הבאים לקו החדשות של מודיעין עילית. להאזנה לחדשות האחרונות הקישו 1. להאזנה למבזקים הקישו 2. להודעות חשובות הקישו 3. לארכיון הכתבות והמבזקים הישנים הקישו 4. לחזרה לתפריט הקישו 9";

function readPrompt(text) {
  const prompt = cleanTts(text) || "אין כרגע מידע להשמעה";
  // Keep the existing Yemot read-command parameters unchanged.
  return `read=t-${prompt}=ROUTE,,1,1,NO,yes`;
}

function itemDate(item) {
  const value = item.publishedAt || item.date || item.createdAt;
  if (!value) return "תאריך לא צוין";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return cleanTts(value);
  return new Intl.DateTimeFormat("he-IL", {
    year: "numeric", month: "long", day: "numeric"
  }).format(date);
}

function articleText(item) {
  return cleanTts(item.fullText || item.content || item.summary || "");
}

function isFlash(item) {
  return /מבזק|דחוף|עדכון|התראה/i.test([
    item.category, item.title, item.tags
  ].join(" "));
}

function sortNewest(items) {
  return [...items].sort((a, b) => {
    const aTime = new Date(a.publishedAt || a.date || a.createdAt || 0).getTime() || 0;
    const bTime = new Date(b.publishedAt || b.date || b.createdAt || 0).getTime() || 0;
    return bTime - aTime;
  });
}

function numbered(items, prefix, includeMetadata = false) {
  if (!items.length) return "";
  return items.map((item, index) => {
    const body = articleText(item);
    const metadata = includeMetadata
      ? ` מתאריך ${itemDate(item)}. בקטגוריית ${cleanTts(item.category || "חדשות")}.`
      : "";
    return `${prefix} מספר ${index + 1}. ${cleanTts(item.title)}.${metadata} ${body}`;
  }).join(". ");
}

function handle(req, res) {
  try {
    const db = store.read();
    const q = { ...req.query, ...(req.body || {}) };
    const route = String(q.ROUTE || "").trim();
    const articles = sortNewest((db.articles || []).filter(a => a.status === "published"));
    const flashes = articles.filter(isFlash);

    if (!route || route === "9") {
      return res.type("text/plain; charset=utf-8").send(readPrompt(menu));
    }

    let answer = "ההקשה אינה תקינה.";
    if (route === "1") {
      const latest = articles.slice(0, 10);
      answer = latest.length
        ? "החדשות האחרונות. " + numbered(latest, "כתבה", true)
        : "אין כרגע עדכוני חדשות במערכת.";
    } else if (route === "2") {
      answer = flashes.length
        ? "המבזקים האחרונים. " + numbered(flashes, "מבזק", true)
        : "אין כרגע מבזקים במערכת.";
    } else if (route === "3") {
      const active = (db.messages || []).filter(m => m.active);
      answer = active.length
        ? active.map((m, i) => "הודעה חשובה מספר " + (i + 1) + ". " + cleanTts(m.text)).join(". ")
        : "אין הודעות חשובות.";
    } else if (route === "4") {
      answer = articles.length
        ? "ארכיון החדשות והמבזקים. לפניכם הידיעות השמורות במערכת, מהחדשה לישנה. " +
          numbered(articles, "ידיעה בארכיון", true)
        : "הארכיון עדיין ריק. לא נשמרו במערכת ידיעות ישנות.";
    }

    return res.type("text/plain; charset=utf-8").send(readPrompt(answer + ". " + menu));
  } catch (error) {
    console.error("Yemot IVR handler error:", error);
    return res.type("text/plain; charset=utf-8").send(readPrompt("אירעה תקלה זמנית בקו. " + menu));
  }
}

module.exports = { handle };
