const cheerio = require("cheerio");

const BASE = "https://hadashot-modiinillit.co.il/";
const headers = { "user-agent": "ModiinIllitArchiveBot/1.0 (+archive discovery)" };
const clean = value => String(value || "").replace(/\s+/g, " ").trim();

async function get(url) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(12000), redirect: "follow" });
  if (!response.ok) throw new Error(\`HTTP \${response.status} for \${url}\`);
  return { response, text: await response.text() };
}

async function discoverArchive() {
  const report = { source: BASE, checkedAt: new Date().toISOString(), robots: null, sitemaps: [], sitemapUrls: [], scriptFiles: [], apiCandidates: [], errors: [] };
  let home;
  try { home = await get(BASE); }
  catch (error) { report.errors.push(\`Homepage: \${error.message}\`); return report; }

  const $ = cheerio.load(home.text);
  const sameHost = value => { try { return new URL(value, BASE).hostname === new URL(BASE).hostname; } catch { return false; } };
  const sitemapSet = new Set();

  try {
    const robots = await get(new URL("/robots.txt", BASE).href);
    report.robots = robots.text.slice(0, 12000);
    for (const line of robots.text.split(/\r?\n/)) {
      const match = line.match(/^\s*Sitemap:\s*(\S+)/i);
      if (match) sitemapSet.add(match[1]);
    }
  } catch (error) { report.errors.push(\`robots.txt: \${error.message}\`); }

  for (const path of ["/sitemap.xml", "/sitemap_index.xml", "/wp-sitemap.xml"]) sitemapSet.add(new URL(path, BASE).href);
  for (const sitemapUrl of [...sitemapSet]) {
    try {
      const result = await get(sitemapUrl);
      if (!/xml|text\//i.test(result.response.headers.get("content-type") || "") && !result.text.trim().startsWith("<?xml")) continue;
      report.sitemaps.push(sitemapUrl);
      const xml = cheerio.load(result.text, { xmlMode: true });
      for (const loc of xml("loc").map((_, el) => clean(xml(el).text())).get().filter(Boolean)) {
        if (/sitemap/i.test(loc)) sitemapSet.add(loc);
        else if (sameHost(loc)) report.sitemapUrls.push(loc);
      }
    } catch (error) { report.errors.push(\`Sitemap \${sitemapUrl}: \${error.message}\`); }
  }

  const scripts = $("script[src]").map((_, el) => new URL($(el).attr("src"), BASE).href).get().filter(sameHost).slice(0, 30);
  report.scriptFiles = scripts;
  const candidateSet = new Set();
  const apiPattern = /["'\x60]((?:https?:\/\/[^"'\x60\s]+)?\/(?:api|graphql|wp-json|v[0-9]+)\/[A-Za-z0-9_./?=&%-]{2,})["'\x60]/gi;
  for (const scriptUrl of scripts) {
    try {
      const result = await get(scriptUrl);
      const source = result.text.slice(0, 2000000);
      let match;
      while ((match = apiPattern.exec(source)) !== null) {
        try { const candidate = new URL(match[1], BASE).href; if (sameHost(candidate)) candidateSet.add(candidate); } catch {}
      }
    } catch (error) { report.errors.push(\`Script \${scriptUrl}: \${error.message}\`); }
  }
  report.apiCandidates = [...candidateSet].slice(0, 100);
  report.sitemapUrls = [...new Set(report.sitemapUrls)].slice(0, 5000);
  return report;
}
module.exports = { discoverArchive };
