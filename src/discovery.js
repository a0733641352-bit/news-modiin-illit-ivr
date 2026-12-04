const cheerio = require("cheerio");

const BASE = "https://hadashot-modiinillit.co.il/";
const headers = { "user-agent": "ModiinIllitArchiveBot/1.1 (+archive discovery)" };
const clean = value => String(value || "").replace(/\s+/g, " ").trim();

async function get(url, timeout = 15000) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeout), redirect: "follow" });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return { response, text: await response.text() };
}

async function discoverArchive() {
  const report = {
    source: BASE, checkedAt: new Date().toISOString(), reachable: false,
    robots: null, sitemaps: [], sitemapUrls: [], scriptFiles: [],
    apiCandidates: [], appHints: [], scriptInsights: [], firestoreCollections: [], firebaseProjectId: null, errors: []
  };
  let home;
  try {
    home = await get(BASE);
    report.reachable = true;
    report.finalUrl = home.response.url;
    report.contentType = home.response.headers.get("content-type") || "";
  } catch (error) {
    report.errors.push(`Homepage: ${error.message}`);
    return report;
  }

  const $ = cheerio.load(home.text);
  const sameHost = value => { try { return new URL(value, BASE).hostname === new URL(BASE).hostname; } catch { return false; } };
  const sitemapQueue = new Set();
  const visitedSitemaps = new Set();
  const pageUrls = new Set();

  try {
    const robots = await get(new URL("/robots.txt", BASE).href);
    report.robots = robots.text.slice(0, 12000);
    for (const line of robots.text.split(/\r?\n/)) {
      const match = line.match(/^\s*Sitemap:\s*(\S+)/i);
      if (match) sitemapQueue.add(match[1]);
    }
  } catch (error) { report.errors.push(`robots.txt: ${error.message}`); }

  for (const path of ["/sitemap.xml", "/sitemap_index.xml", "/wp-sitemap.xml", "/sitemap-index.xml"]) {
    sitemapQueue.add(new URL(path, BASE).href);
  }

  // Traverse nested sitemap indexes as well as ordinary URL sets.
  while (sitemapQueue.size && visitedSitemaps.size < 30) {
    const sitemapUrl = sitemapQueue.values().next().value;
    sitemapQueue.delete(sitemapUrl);
    if (visitedSitemaps.has(sitemapUrl)) continue;
    visitedSitemaps.add(sitemapUrl);
    try {
      const result = await get(sitemapUrl);
      const xml = cheerio.load(result.text, { xmlMode: true });
      const locs = xml("loc").map((_, el) => clean(xml(el).text())).get().filter(Boolean);
      if (!locs.length && !/xml|text\//i.test(result.response.headers.get("content-type") || "")) continue;
      report.sitemaps.push(sitemapUrl);
      for (const loc of locs) {
        if (!/^https?:/i.test(loc)) continue;
        if (/sitemap[^/]*\.xml(?:$|\?)/i.test(loc) && sameHost(loc)) sitemapQueue.add(loc);
        else if (sameHost(loc)) pageUrls.add(loc);
      }
    } catch (error) { report.errors.push(`Sitemap ${sitemapUrl}: ${error.message}`); }
  }

  const scriptSet = new Set();
  $("script[src]").each((_, el) => {
    try { const url = new URL($(el).attr("src"), BASE).href; if (sameHost(url)) scriptSet.add(url); } catch {}
  });
  report.scriptFiles = [...scriptSet].slice(0, 40);

  const apiSet = new Set();
  const hintSet = new Set();
  const patterns = [
    /(?:https?:\/\/[^"'\s]+)?\/(?:api|graphql|wp-json|v[0-9]+)\/[^"'\s]{2,}/gi,
    /https?:\/\/[^"'\s<>]+(?:supabase\.co|firebaseio\.com|firebasedatabase\.app|appwrite\.io)[^"'\s<>]*/gi
  ];
  for (const scriptUrl of report.scriptFiles) {
    try {
      const result = await get(scriptUrl, 20000);
      const source = result.text.slice(0, 3000000);
      const projectMatch = source.match(/projectId\s*:\s*["'`]([^"'`]+)["'`]/i);
      if (projectMatch && !report.firebaseProjectId) report.firebaseProjectId = projectMatch[1];
      const collectionPatterns = [
        /\bcollection\s*\(\s*(?:[A-Za-z_$][\w$]*\s*,\s*)?["'`]([^"'`]{1,100})["'`]/gi,
        /\.collection\s*\(\s*["'`]([^"'`]{1,100})["'`]/gi,
        /\bcollectionGroup\s*\(\s*["'`]([^"'`]{1,100})["'`]/gi,
        /\/documents\/([A-Za-z0-9_-]{1,100})/g
      ];
      for (const pattern of collectionPatterns) {
        let found;
        while ((found = pattern.exec(source)) !== null) report.firestoreCollections.push(found[1]);
      }
      const interesting = ["firestore", "getDocs(", "onSnapshot(", "collection(", "articleBody", "fullText", "publishedAt", "slug", "documents/", "orderBy(", "where(", "flashes", "articles", "news"];
      const snippets = [];
      for (const marker of interesting) {
        let at = -1, count = 0, from = 0;
        while ((at = source.toLowerCase().indexOf(marker.toLowerCase(), from)) >= 0 && count < 5) {
          snippets.push(source.slice(Math.max(0, at - 220), Math.min(source.length, at + 650)));
          from = at + marker.length;
          count++;
        }
      }
      const firestoreRefs = [];
      const refPatterns = [
        /(?:https?:\\/\\/firestore\\.googleapis\\.com[^"'\\s`]{0,500})/gi,
        /(?:\\$\\{nl\\}[^"'\\s`]{0,300})/g,
        /(?:documents\\/[^"'\\s`]{1,180})/gi,
        /(?:collection\\s*\\([^)]{1,220}\\))/gi
      ];
      for (const pattern of refPatterns) {
        let match, count = 0;
        while ((match = pattern.exec(source)) && count++ < 30) firestoreRefs.push(match[0]);
      }
      if (snippets.length || firestoreRefs.length) report.scriptInsights.push({
        file: scriptUrl,
        projectId: projectMatch ? projectMatch[1] : null,
        snippets: snippets.slice(0, 35).map(value => value.replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_API_KEY]")),
        firestoreRefs: [...new Set(firestoreRefs)].slice(0, 80).map(value => value.replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_API_KEY]"))
      });
      for (const pattern of patterns) {
        pattern.lastIndex = 0;
        let match;
        while ((match = pattern.exec(source)) !== null) {
          const candidate = match[0];
          try { apiSet.add(new URL(candidate, BASE).href); } catch {}
        }
      }
      for (const marker of ["supabase", "firebase", "axios", "fetch(", "graphql", "firestore", "posts", "articles", "flashes", "#/a/"]) {
        if (source.toLowerCase().includes(marker.toLowerCase())) hintSet.add(marker);
      }
      // Include JSON-like data endpoints referenced as string literals.
      const jsonPattern = /["'`]([^"'`]{1,180}\.(?:json|jsonl)(?:\?[^"'`]*)?)["'`]/gi;
      let match;
      while ((match = jsonPattern.exec(source)) !== null) {
        try { const candidate = new URL(match[1], scriptUrl).href; if (sameHost(candidate)) apiSet.add(candidate); } catch {}
      }
    } catch (error) { report.errors.push(`Script ${scriptUrl}: ${error.message}`); }
  }

  report.sitemapUrls = [...pageUrls].slice(0, 10000);
  report.apiCandidates = [...apiSet].slice(0, 200).map(value =>
    value.replace(/([?&]key=)[^&]+/gi, "$1[REDACTED]")
  );
  report.firestoreCollections = [...new Set(report.firestoreCollections)].slice(0, 100);
  report.scriptInsights = report.scriptInsights.slice(0, 20);
  report.appHints = [...hintSet];
  report.checkedSitemapCount = visitedSitemaps.size;
  report.checkedScriptCount = report.scriptFiles.length;
  return report;
}
module.exports = { discoverArchive };
