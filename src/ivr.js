const store = require("./store");

const cleanTts = value => String(value || "")
  .replace(/[&\\r\\n<>.-]/g, " ")
  .replace(/\\s+/g, " ")
  .trim();

const menu = "ברוכים הבאים לקו החדשות של מודיעין עילית. להאזנה לכל החדשות הקישו 1. להאזנה לכל המבזקים הקישו 2. להודעות חשובות הקישו 3. לחזרה לתפריט הקישו 9";

function readPrompt(text) {
  const prompt = cleanTts(text) || "אין כרגע מידע להשמעה";
  // Preserve the existing Yemot read-command parameters; do not alter key capture.
  return `read=t-${prompt}=ROUTE,,1,1,NO,yes`;
}

function articleText(item) {
  return cleanTts(item.fullText || item.content || item.summary || "");
}

function isFlash(item) {
  return /מבזק|דחוף|עדכון|התראה/i.test([
    item.category, item.title, item.tags
  ].join(" "));
}

function numbered(items, prefix) {
  if (!items.length) return "";
  return items.map((item, index) => {
    const body = articleText(item);
    return `${prefix} מספר ${index + 1}. ${cleanTts(item.title)}. ${body}`;
  }).join(". ");
}

function handle(req, res) {
  try {
    const db = store.read();
    const q = { ...req.query, ...(req.body || {}) };
    const route = String(q.ROUTE || "").trim();
    const articles = (db.articles || []).filter(a => a.status === "published");
    const flashes = articles.filter(isFlash);

    if (!route || route === "9") {
      return res.type("text/plain; charset=utf-8").send(readPrompt(menu));
    }

    let answer = "ההקשה אינה תקינה.";
    if (route === "1") {
      answer = articles.length
        ? "החדשות האחרונות. " + numbered(articles, "כתבה")
        : "אין כרגע עדכוני חדשות במערכת.";
    } else if (route === "2") {
      answer = flashes.length
        ? "המבזקים האחרונים. " + numbered(flashes, "מבזק")
        : "אין כרגע מבזקים במערכת.";
    } else if (route === "3") {
      const active = (db.messages || []).filter(m => m.active);
      answer = active.length
        ? active.map((m, i) => "הודעה חשובה מספר " + (i + 1) + ". " + m.text).join(". ")
        : "אין הודעות חשובות.";
    }

    return res.type("text/plain; charset=utf-8").send(readPrompt(answer + ". " + menu));
  } catch (error) {
    console.error("Yemot IVR handler error:", error);
    return res.type("text/plain; charset=utf-8").send(readPrompt("אירעה תקלה זמנית בקו. " + menu));
  }
}

module.exports = { handle };
