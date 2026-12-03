const store = require("./store");

// Yemot API extension endpoint. Responds with a compact command string and
// uses the platform's text-to-speech command for Hebrew prompts.
const safe = value => String(value || "").replace(/[&\r\n]/g, " ").replace(/[<>]/g, "");
function responseText(text, extra = "") {
  const cleaned = safe(text).slice(0, 900);
  return ["read=t-" + cleaned, extra].filter(Boolean).join("&");
}
function handle(req, res) {
  const db = store.read();
  const q = { ...req.query, ...(req.body || {}) };
  const page = Math.max(0, parseInt(q.page || "0", 10) || 0);
  const articles = db.articles.filter(a => a.status === "published");
  const item = articles[page];
  const menu = "ברוכים הבאים לקו החדשות של מודיעין עילית. להאזנה לחדשות האחרונות הקישו 1. למבזקים הקישו 2. להודעות חשובות הקישו 3.";
  const key = String(q.Digits || q.digits || q.ApiKey || q.key || "");
  let answer = menu;
  if (key === "1") answer = item ? "הכותרת: " + item.title + ". " + (item.fullText || item.summary || "לפרטים נוספים באתר.") : "אין כרגע עדכוני חדשות במערכת.";
  if (key === "2") {
    const flash = articles.find(a => /מבזק|דחוף/.test(a.category + " " + a.title));
    answer = flash ? "מבזק. " + flash.title + ". " + (flash.fullText || flash.summary) : "אין כרגע מבזקים.";
  }
  if (key === "3") {
    const urgent = db.messages.find(m => m.active);
    answer = urgent ? "הודעה חשובה. " + urgent.text : "אין הודעות חשובות.";
  }
  if (key === "9") answer = item ? item.title + ". " + (item.fullText || item.summary) : "אין ידיעה נוספת.";
  res.type("text/plain; charset=utf-8").send(responseText(answer));
}
module.exports = { handle };
