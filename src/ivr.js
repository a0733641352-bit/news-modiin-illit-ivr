const store = require("./store");

const safe = value => String(value || "")
  .replace(/[&\r\n]/g, " ")
  .replace(/[<>]/g, "")
  .trim();

function speakAndReturn(text) {
  const cleaned = safe(text).slice(0, 900) || "אין כרגע מידע להשמעה.";
  return `id_list_message=t-${cleaned}&go_to_folder=/`;
}

function menuResponse() {
  const menu = "ברוכים הבאים לקו החדשות של מודיעין עילית. להאזנה לחדשות האחרונות הקישו 1. למבזקים הקישו 2. להודעות חשובות הקישו 3. לחזרה לתפריט הקישו 9.";
  // read must include a destination variable and input settings;
  // otherwise Yemot has no digit to return to the API.
  return `read=t-${menu}=ROUTE,,1,1,NO,yes`;
}

function handle(req, res) {
  try {
    const db = store.read();
    const q = { ...req.query, ...(req.body || {}) };
    const route = String(q.ROUTE || q.route || q.Digits || q.digits || "").trim();
    const articles = (db.articles || []).filter(a => a.status === "published");

    if (!route) {
      res.type("text/plain; charset=utf-8").send(menuResponse());
      return;
    }

    let answer;
    if (route === "1") {
      const item = articles[0];
      answer = item
        ? "החדשות האחרונות. " + item.title + ". " + (item.fullText || item.summary || "לפרטים נוספים באתר.")
        : "אין כרגע עדכוני חדשות במערכת.";
    } else if (route === "2") {
      const flash = articles.find(a => /מבזק|דחוף/.test((a.category || "") + " " + (a.title || "")));
      answer = flash
        ? "מבזק. " + flash.title + ". " + (flash.fullText || flash.summary || "")
        : "אין כרגע מבזקים.";
    } else if (route === "3") {
      const urgent = (db.messages || []).find(m => m.active);
      answer = urgent ? "הודעה חשובה. " + urgent.text : "אין הודעות חשובות.";
    } else if (route === "9") {
      res.type("text/plain; charset=utf-8").send(menuResponse());
      return;
    } else {
      answer = "הקשה לא תקינה.";
    }

    res.type("text/plain; charset=utf-8").send(speakAndReturn(answer));
  } catch (error) {
    console.error("Yemot IVR handler error:", error);
    res.type("text/plain; charset=utf-8").send("id_list_message=t-אירעה תקלה זמנית בקו&go_to_folder=/");
  }
}

module.exports = { handle };
