/**
 * Worker חדשות - מעטפת תאימות.
 * כל התזמון עבר למרכז האוטומציות (src/automation): scheduler אחד, נעילות נגד הרצה כפולה,
 * וניהול מ-DB. הקובץ נשאר כדי ש-`npm run worker` והייבואים הקיימים ימשיכו לעבוד.
 * (ה-cron הישן שרץ גם בעת ייבוא הקובץ הוסר - הוא יצר הרצות כפולות.)
 */
require('dotenv').config();
const logger = require('../logger');

async function startWorker() {
  logger.info('Worker חדשות מתחיל (מרכז האוטומציות)');
  await require('../automation').start();
}

async function scanAllSources() {
  const { scanNews } = require('../automation/tasks');
  const r = await scanNews({});
  return [r];
}

async function processNewArticles() {
  return require('../automation/publisher').generatePending();
}

async function updateYemotNewsList() {
  return require('../automation/publisher').publishCycle();
}

module.exports = { startWorker, scanAllSources, processNewArticles, updateYemotNewsList };

if (require.main === module) startWorker();
