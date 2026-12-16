const axios = require('axios');

const client = axios.create({
  timeout: Number(process.env.SOURCE_HTTP_TIMEOUT_MS || 20000),
  headers: {
    'User-Agent': process.env.SCRAPER_USER_AGENT || 'ModiinEliteOnline/2.1 (+news aggregation for local phone line)',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'he,en;q=0.5',
  },
  maxRedirects: 5,
  responseType: 'text',
  transformResponse: [d => d],
  validateStatus: s => s >= 200 && s < 300,
});

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
});

/**
 * GET עם ניסיונות חוזרים לכשלים זמניים (רשת / 5xx / 429) והמתנה הולכת וגדלה.
 * שגיאות 4xx אחרות (404 וכו') לא נוסות שוב.
 */
async function getText(url, { signal, retries = 2, baseDelayMs = 1500 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await client.get(url, { signal });
      return { text: res.data, finalUrl: res.request?.res?.responseUrl || url, status: res.status };
    } catch (err) {
      lastErr = err;
      const status = err.response?.status;
      const transient = !status || status >= 500 || status === 429 || status === 408;
      if (signal?.aborted || !transient || attempt === retries) break;
      await sleep(baseDelayMs * (attempt + 1), signal);
    }
  }
  const status = lastErr.response?.status;
  const e = new Error(status ? `HTTP ${status} for ${url}` : `${lastErr.code || lastErr.message} for ${url}`);
  e.status = status;
  throw e;
}

module.exports = { getText, sleep };
