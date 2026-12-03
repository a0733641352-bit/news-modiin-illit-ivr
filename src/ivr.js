const store = require("./store");

const cleanTts = value => String(value || "")
  .replace(/[&\r\n<>.-]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .slice(0, 850);

const menu = "ברוכים הבאים לקו החדשות של מודיעין עילית להאזנה לחדשות האחרונות הקישו 1 למבזקים הקישו 2 להודעות חשובות הקישו 3 לחזרה לתפריט הקישו 9";

function readPrompt(text) {
  const prompt = cleanTts(text) || "אין כרגע מידע להשמעה";
  // Yemot API read syntax: read=prompt=PARAM,max,min,timeout,play-type,...
  return `read=t-${prompt}=ROUTE,1,1,7,NO,yes`;
}

function handle(req, res) {
  try {
    const db = store.read();
    const q = { ...req.query, ...(req.body || {}) };
    const route = String(q.ROUTE || "").trim();
    const articles = (db.articles || []).filter(a => a.status === "published");

    if (!route || route === "9") {
      return res.type("text/plain; charset=utf-8").send(readPrompt(menu));
    }

    let answer = "הקשה לא תקינה";
    if (route === "1") {
      const item = articles[0];
      answer = item
        ? "החדשות האחרונות " + item.title + " " + (item.fullText || item.summary || "לפרטים נוספים באתר")
        : "אין כרגע עדכוני חדשות במערכת";
    } else if (route === "2") {
      const flash = articles.find(a => /מבזק|דחוף/.test((a.category || "") + " " + (a.title || "")));
      answer = flash
        ? "מבזק " + flash.title + " " + (flash.fullText || flash.summary || "")
        : "אין כרגע מבזקים";
    } else if (route === "3") {
      const urgent = (db.messages || []).find(m => m.active);
      answer = urgent ? "הודעה חשובה " + urgent.text : "אין הודעות חשובות";
    }

    // Keep the API dialog alive: play the selected item, then ask for the next key.
    return res.type("text/plain; charset=utf-8").send(readPrompt(answer + " " + menu));
  } catch (error) {
    console.error("Yemot IVR handler error:", error);
    return res.type("text/plain; charset=utf-8").send(readPrompt("אירעה תקלה זמנית בקו " + menu));
  }
}

module.exports = { handle };
