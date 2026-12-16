/** ייבוא ארכיון מלא חד-פעמי משורת פקודה: npm run archive:sync (ממשיך עד שאין מה להשלים) */
require('dotenv').config();
const hadashot = require('../src/automation/hadashot');
(async () => {
  const src = await hadashot.getHadashotSource();
  if (!src) throw new Error('אין מקור hadashot פעיל - הרץ npm run migrate');
  for (let i = 1; i <= 500; i++) {
    const r = await hadashot.importArchive(src, { batchSize: 100 });
    console.log(`סבב ${i}:`, JSON.stringify(r));
    if (r.remaining === 0) break;
  }
  process.exit(0);
})().catch(e => { console.error('נכשל:', e.message); process.exit(1); });
