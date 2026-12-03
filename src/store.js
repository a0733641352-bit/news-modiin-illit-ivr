const fs = require("node:fs");
const path = require("node:path");

const dir = path.resolve(process.env.DATA_DIR || ".data");
const file = path.join(dir, "database.json");
const initial = { articles: [], messages: [], settings: { sourceUrl: process.env.NEWS_SOURCE_URL || "https://hadashot-modiinillit.co.il/" }, lastSync: null };

function ensure() {
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(initial, null, 2));
}
function read() {
  ensure();
  try { return { ...initial, ...JSON.parse(fs.readFileSync(file, "utf8")) }; }
  catch { return structuredClone(initial); }
}
function write(data) {
  ensure();
  const temp = file + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(data, null, 2));
  fs.renameSync(temp, file);
  return data;
}
function update(fn) { const data = read(); fn(data); return write(data); }
module.exports = { read, write, update };
