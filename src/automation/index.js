const logger = require('../logger');
const db = require('../db');
const scheduler = require('./scheduler');
const { registerAll } = require('./tasks');

let started = false;

async function start() {
  if (started) return;
  started = true;
  registerAll();
  const attempt = async n => {
    try {
      if (process.env.AUTO_MIGRATE !== 'false') await require('../../migrations/run').runMigrations({ log: m => logger.info(m) });
      await scheduler.init();
      await require('./maintenance').setState('boot_at', new Date().toISOString());
      scheduler.start();
      logger.info('מרכז האוטומציות הופעל');
    } catch (err) {
      const wait = Math.min(15000 * n, 120000);
      logger.error(`הפעלת מרכז האוטומציות נכשלה (ניסיון ${n}): ${err.message} - ניסיון חוזר בעוד ${wait / 1000} שניות`);
      setTimeout(() => attempt(n + 1), wait).unref?.();
    }
  };
  await attempt(1);
}

function stop() { scheduler.stop(); started = false; }

module.exports = { start, stop, scheduler };
