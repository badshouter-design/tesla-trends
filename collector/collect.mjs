// Trend collector: Google Trends US RSS + X (trends24.in) US trends.
// Usage: node collector/collect.mjs <siteDir>
// Writes <siteDir>/trends.json, <siteDir>/snapshots/YYYY-MM-DD.json (per-day aggregate, KST),
// <siteDir>/period/{today,7d,30d,1y}.json. Deletes snapshots older than 365 days.
import fs from 'node:fs';
import path from 'node:path';

const OUT = path.resolve(process.argv[2] || 'site');
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const KEEP_DAYS = 365;
const TOP_PER_SOURCE = 50;
const SOURCES = ['google', 'x', 'wiki', 'youtube', 'hn', 'news']; // Reddit removed (API/RSS closed)
const TRIM_AFTER_DAYS = 30; // older daily snapshots lose news/url/context fields to stay small
const API_UA = 'tesla-trends/1.0 (https://github.com/badshouter-design/tesla-trends)';
const MAX_RANK = 50; // rank score = (MAX_RANK + 1 - rank)

// ---------- helpers ----------
const decode = (s) => String(s ?? '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  .trim();
const tag = (xml, name) => { const m = xml.match(new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>')); return m ? decode(m[1]) : ''; };
const tagAll = (xml, name) => [...xml.matchAll(new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>', 'g'))].map((m) => m[1]);

function parseTraffic(t) {
  const m = String(t || '').replace(/,/g, '').match(/([\d.]+)\s*([KMB])?/i);
  if (!m) return null;
  const mult = { K: 1e3, M: 1e6, B: 1e9 }[(m[2] || '').toUpperCase()] || 1;
  return Math.round(parseFloat(m[1]) * mult);
}
const kstDate = (d = new Date()) => new Date(d.getTime() + 9 * 3600e3).toISOString().slice(0, 10);
const addDays = (ymd, n) => { const d = new Date(ymd + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

async function get(url, ua = UA) {
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), 30000);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': ua, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9', 'Upgrade-Insecure-Requests': '1' }, signal: ctrl.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.text();
  } finally { clearTimeout(to); }
}

// ---------- sources ----------
async function collectGoogle() {
  const xml = await get('https://trends.google.com/trending/rss?geo=US');
  const blocks = tagAll(xml, 'item');
  if (!blocks.length) throw new Error('no <item> in RSS');
  return blocks.map((b, i) => {
    const news = [...b.matchAll(/<ht:news_item>([\s\S]*?)<\/ht:news_item>/g)].map((m) => ({
      title: tag(m[1], 'ht:news_item_title'),
      url: tag(m[1], 'ht:news_item_url'),
      source: tag(m[1], 'ht:news_item_source'),
    })).filter((n) => n.title).slice(0, 5);
    const trafficText = tag(b, 'ht:approx_traffic');
    return {
      keyword: tag(b, 'title'), source: 'google', rank: i + 1,
      traffic: parseTraffic(trafficText), trafficText: trafficText || null,
      published: (() => { const d = new Date(tag(b, 'pubDate')); return isNaN(d) ? null : d.toISOString(); })(),
      news,
    };
  }).filter((x) => x.keyword);
}

// X trends are collected by a launchd job on the owner's Mac mini (trends24.in blocks GitHub runner IPs with 403)
// and force-pushed to branch x-data as x.json. Use it if fresh (< 45 min).
const X_MAX_AGE_MS = 45 * 60 * 1000;
async function collectXFromMac() {
  const txt = await get('https://raw.githubusercontent.com/badshouter-design/tesla-trends/x-data/x.json?t=' + Date.now());
  const j = JSON.parse(txt);
  const age = Date.now() - new Date(j.fetchedAt).getTime();
  if (!(age < X_MAX_AGE_MS)) throw new Error('x-data is stale (' + Math.round(age / 60000) + ' min old)');
  const items = (j.items || []).map((x, i) => ({ keyword: x.keyword, source: 'x', rank: x.rank || i + 1, traffic: x.traffic ?? null, trafficText: x.trafficText ?? null, news: [] })).filter((x) => x.keyword);
  if (!items.length) throw new Error('x-data has no items');
  return { items, asOf: j.asOf, via: 'mac', fetchedAt: j.fetchedAt };
}

async function collectXDirect() {
  const html = await get('https://trends24.in/united-states/');
  // each hourly card: <h3 class=title data-timestamp=...> ... <ol class=trend-card__list> <li>...</li> </ol>
  const cards = [...html.matchAll(/<h3[^>]*data-timestamp=["']?([\d.]+)["']?[^>]*>[\s\S]*?<ol[^>]*trend-card__list[^>]*>([\s\S]*?)<\/ol>/g)]
    .map((m) => ({ ts: parseFloat(m[1]), body: m[2] }));
  if (!cards.length) throw new Error('no trend cards found (page structure changed?)');
  cards.sort((a, b) => b.ts - a.ts);
  const latest = cards[0];
  const items = [...latest.body.matchAll(/<li[^>]*>[\s\S]*?<a[^>]*class=["']?trend-link["']?[^>]*>([\s\S]*?)<\/a>(?:[\s\S]*?data-count=["']?(\d*)["']?[^>]*>([^<]*)<)?[\s\S]*?<\/li>/g)]
    .map((m, i) => ({
      keyword: decode(m[1].replace(/<[^>]+>/g, '')), source: 'x', rank: i + 1,
      traffic: m[2] ? parseInt(m[2], 10) : null, trafficText: (m[3] || '').trim() || null, news: [],
    })).filter((x) => x.keyword);
  if (!items.length) throw new Error('no trend items parsed');
  return { items, asOf: new Date(latest.ts * 1000).toISOString(), via: 'direct' };
}

async function collectX() {
  try { return await collectXFromMac(); }
  catch (e1) {
    console.error('x-data failed:', e1.message);
    try { return await collectXDirect(); }
    catch (e2) { throw new Error('x-data: ' + e1.message + '; direct: ' + e2.message); }
  }
}

// ---------- more sources ----------
const fmtCount = (n) => n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M' : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, '') + 'K' : String(n);
const mkItem = (source, rank, keyword, o = {}) => ({ keyword, source, rank, traffic: o.traffic ?? null, trafficText: o.traffic != null ? fmtCount(o.traffic) : null, context: o.context || undefined, url: o.url || undefined, hint: o.hint || undefined, news: [] });

// Wikipedia most-viewed articles (latest day with data; Wikimedia asks for a descriptive User-Agent).
const WIKI_SKIP_NS = /^(Special|Wikipedia|Portal|Help|File|Category|Talk|User|Template|Draft|Module|MediaWiki|Book|TimedText|Wikipedia_talk|User_talk|Template_talk|Category_talk|Help_talk|Portal_talk):/i;
async function collectWiki() {
  for (let back = 1; back <= 4; back++) {
    const d = new Date(Date.now() - back * 86400e3);
    const ymd = d.toISOString().slice(0, 10).replace(/-/g, '/');
    let j;
    try { j = JSON.parse(await get('https://wikimedia.org/api/rest_v1/metrics/pageviews/top/en.wikipedia/all-access/' + ymd, API_UA)); } catch (e) { if (/404/.test(e.message)) continue; throw e; }
    const arts = j.items?.[0]?.articles || [];
    const kept = arts.filter((a) => a.article && a.article !== 'Main_Page' && a.article !== '-' && a.article !== '404.php' && !WIKI_SKIP_NS.test(a.article) && !/^Deaths_in_|^List_of_deaths|^\d{4}$|^Wikipedia$/.test(a.article)).slice(0, 40);
    if (!kept.length) continue;
    return { items: kept.map((a, i) => { let t = a.article; try { t = decodeURIComponent(t); } catch {} return mkItem('wiki', i + 1, t.replace(/_/g, ' '), { traffic: a.views, context: ymd.replace(/\//g, '-') + ' 조회수', url: 'https://en.wikipedia.org/wiki/' + a.article }); }), asOf: ymd.replace(/\//g, '-') };
  }
  throw new Error('no recent Wikipedia pageview data');
}

// Hacker News top stories.
async function collectHN() {
  const ids = JSON.parse(await get('https://hacker-news.firebaseio.com/v0/topstories.json', API_UA)).slice(0, 30);
  const stories = await Promise.all(ids.map((id) => get('https://hacker-news.firebaseio.com/v0/item/' + id + '.json', API_UA).then(JSON.parse).catch(() => null)));
  const items = stories.filter((s) => s && s.title && !s.dead && !s.deleted).map((s, i) => {
    let host = 'news.ycombinator.com';
    try { if (s.url) host = new URL(s.url).hostname.replace(/^www\./, ''); } catch {}
    return mkItem('hn', i + 1, s.title, { traffic: s.score, context: host + ' · 댓글 ' + (s.descendants ?? 0), url: s.url || ('https://news.ycombinator.com/item?id=' + s.id), hint: 'Tech' });
  });
  if (!items.length) throw new Error('no HN stories');
  return { items };
}

// Google News top stories (US).
async function collectNews() {
  const xml = await get('https://news.google.com/rss?hl=en-US&gl=US&ceid=US:en', API_UA);
  const items = tagAll(xml, 'item').slice(0, 30).map((b, i) => {
    let title = tag(b, 'title'); const src = tag(b, 'source');
    if (src && title.endsWith(' - ' + src)) title = title.slice(0, -(' - ' + src).length);
    return mkItem('news', i + 1, title, { context: src, url: tag(b, 'link') });
  }).filter((x) => x.keyword);
  if (!items.length) throw new Error('no Google News items');
  return { items };
}

// YouTube most popular (US). Needs YT_API_KEY (Actions secret); skipped silently when absent.
const YT_CAT = { 1: 'Culture', 10: 'Culture', 17: 'Sports', 20: 'Tech', 23: 'Culture', 24: 'Culture', 25: 'Politics', 28: 'Tech', 44: 'Culture' };
async function collectYouTube() {
  const key = process.env.YT_API_KEY;
  if (!key) return null;
  const u = 'https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics&chart=mostPopular&regionCode=US&maxResults=30&key=' + encodeURIComponent(key);
  const j = JSON.parse(await get(u, API_UA));
  const items = (j.items || []).map((v, i) => mkItem('youtube', i + 1, v.snippet.title, { traffic: parseInt(v.statistics?.viewCount || '0', 10) || null, context: v.snippet.channelTitle, url: 'https://www.youtube.com/watch?v=' + v.id, hint: YT_CAT[v.snippet.categoryId] }));
  if (!items.length) throw new Error('no YouTube items');
  return { items };
}

// ---------- rule-based categories ----------
const TEAMS = 'lakers celtics warriors knicks nets bulls heat bucks sixers 76ers suns nuggets mavericks clippers spurs rockets thunder timberwolves cavaliers pacers hawks hornets magic pistons raptors wizards grizzlies pelicans jazz kings blazers cowboys eagles chiefs bills ravens bengals steelers browns texans colts jaguars titans broncos raiders chargers dolphins patriots jets giants commanders packers vikings lions bears saints falcons panthers buccaneers 49ers seahawks rams cardinals yankees dodgers mets red sox cubs braves astros phillies padres blue jays orioles guardians twins mariners rangers rays bruins rangers penguins capitals maple leafs canadiens oilers flames canucks lightning panthers avalanche golden knights'.split(' ');
const CATS = {
  Sports: ['nfl', 'nba', 'mlb', 'nhl', 'ncaa', 'mls', 'wnba', 'ufc', 'wwe', 'fifa', 'world cup', 'premier league', 'la liga', 'champions league', 'soccer', 'football', 'basketball', 'baseball', 'hockey', 'tennis', 'golf', 'boxing', 'boxer', 'fight', 'playoff', 'playoffs', 'touchdown', 'quarterback', 'coach', 'vs', 'olympics', 'formula 1', 'f1', 'nascar', 'super bowl', 'heisman', 'nba cup', 'bowl game', 'season opener', 'rebounds', 'championship', 'athlete', 'wrestling', 'smackdown', 'raw', 'cricket', 'rugby', 'draft pick', 'trade deadline', 'wta', 'atp', ...TEAMS],
  Tech: ['ai', 'openai', 'chatgpt', 'gpt', 'gemini', 'anthropic', 'claude', 'grok', 'google', 'apple', 'iphone', 'ipad', 'android', 'microsoft', 'windows', 'nvidia', 'tesla', 'spacex', 'starlink', 'nasa', 'meta', 'software', 'app', 'startup', 'crypto', 'bitcoin', 'ethereum', 'cybersecurity', 'hackers', 'data breach', 'outage', 'semiconductor', 'chip', 'chips', 'robot', 'robotaxi', 'rocket', 'satellite', 'samsung', 'playstation', 'xbox', 'nintendo', 'gpu', 'cloud', 'tiktok', 'instagram', 'youtube', 'elon musk', 'quantum', 'electric vehicle', 'battery', 'drone', 'technology', 'tech', 'smartphone', 'laptop', 'video game', 'gaming', 'update', 'chatbot', 'artificial intelligence', 'amazon web services', 'x corp', 'cyberattack', 'ransomware', 'ev'],
  Politics: ['trump', 'biden', 'congress', 'senate', 'senator', 'white house', 'president', 'democrat', 'democrats', 'republican', 'republicans', 'gop', 'election', 'vote', 'voters', 'governor', 'mayor', 'supreme court', 'immigration', 'ice', 'tariff', 'tariffs', 'shutdown', 'bill', 'legislation', 'policy', 'ukraine', 'russia', 'israel', 'gaza', 'iran', 'china', 'war', 'sanctions', 'nato', 'minister', 'vance', 'pelosi', 'hegseth', 'pentagon', 'doj', 'fbi', 'indictment', 'impeach', 'military', 'campaign', 'administration', 'lawmakers', 'border', 'newsom', 'putin', 'zelensky', 'netanyahu', 'cia', 'senators', 'politics', 'political', 'government', 'federal', 'attorney general', 'court', 'judge', 'arrest', 'shooting', 'police'].filter((w) => !['arrest', 'shooting', 'police'].includes(w)),
  Art: ['art', 'artist', 'artists', 'museum', 'gallery', 'painting', 'sculpture', 'exhibit', 'exhibition', 'artwork', 'theater', 'theatre', 'broadway', 'ballet', 'opera', 'photography', 'photographer', 'design', 'architecture', 'literature', 'novel', 'poet', 'poetry', 'author', 'book', 'books', 'nobel', 'auction', 'sotheby', "christie's", 'louvre', 'moma', 'pulitzer', 'illustrator', 'mural', 'art basel', 'orchestra', 'symphony'],
  Culture: ['movie', 'film', 'trailer', 'box office', 'netflix', 'disney', 'hbo', 'series', 'finale', 'episode', 'tv', 'actor', 'actress', 'singer', 'album', 'song', 'music', 'concert', 'tour', 'grammy', 'grammys', 'oscar', 'oscars', 'emmy', 'golden globes', 'celebrity', 'rapper', 'taylor swift', 'beyonce', 'drake', 'kardashian', 'snl', 'saturday night live', 'premiere', 'cast', 'streaming', 'anime', 'k-pop', 'kpop', 'bts', 'billboard', 'reality', 'comedian', 'podcast', 'dancing with the stars', 'hollywood', 'star wars', 'marvel', 'sequel', 'celebrities', 'singer-songwriter', 'dies at', 'christmas', 'holiday', 'fashion', 'influencer', 'viral'],
};
const PRIORITY = ['Sports', 'Tech', 'Politics', 'Art', 'Culture'];
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const CAT_RE = Object.fromEntries(Object.entries(CATS).map(([k, words]) => [k, new RegExp('(^|[^a-z0-9])(' + [...new Set(words)].map((w) => esc(w.toLowerCase())).join('|') + ')(?=$|[^a-z0-9])')]));
function categorize(keyword, news, hint) {
  const kw = keyword.toLowerCase().replace(/^#/, '');
  const titles = (news || []).map((n) => n.title.toLowerCase());
  let best = 'Other', bestScore = 0;
  for (const c of PRIORITY) {
    const re = CAT_RE[c];
    let score = re.test(kw) ? 3 : 0;
    if (c === 'Sports' && /[a-z0-9]vs[a-z0-9]/.test(kw)) score = 3; // hashtags like #SASvsBOS
    for (const t of titles) if (re.test(t)) score += 1;
    if (hint === c) score += 2; // YouTube category / HN hint
    if (score > bestScore) { best = c; bestScore = score; }
  }
  return bestScore >= 2 ? best : 'Other';
}

// ---------- snapshots / periods ----------
const readJson = (p, fb) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fb; } };
const writeJson = (p, o) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(o)); };

function updateSnapshot(items, sources, nowIso) {
  const date = kstDate();
  const file = path.join(OUT, 'snapshots', date + '.json');
  const snap = readJson(file, { date, runs: { total: 0 }, entries: {} });
  snap.runs.total++;
  for (const s of SOURCES) if (sources[s]?.ok) snap.runs[s] = (snap.runs[s] || 0) + 1;
  for (const it of items) {
    const key = it.source + '|' + it.keyword.toLowerCase();
    let e = snap.entries[key];
    if (!e) e = snap.entries[key] = { keyword: it.keyword, source: it.source, appearances: 0, bestRank: it.rank, ranks: {}, maxTraffic: null, firstSeen: nowIso, lastSeen: nowIso, category: it.category, news: [] };
    e.appearances++;
    e.ranks = e.ranks || {};
    e.ranks[it.rank] = (e.ranks[it.rank] || 0) + 1; // rank histogram (for exact median later)
    e.bestRank = Math.min(e.bestRank, it.rank);
    if (it.traffic != null) e.maxTraffic = Math.max(e.maxTraffic ?? 0, it.traffic);
    e.lastSeen = nowIso;
    e.category = it.category;
    if (it.news.length) e.news = it.news.slice(0, 2).map((n) => ({ title: n.title, url: n.url }));
    if (it.url) e.url = it.url;
    if (it.context) e.context = it.context;
  }
  writeJson(file, snap);
  return date;
}

function pruneSnapshots(today) {
  const dir = path.join(OUT, 'snapshots');
  if (!fs.existsSync(dir)) return 0;
  const cutoff = addDays(today, -(KEEP_DAYS - 1));
  let n = 0;
  for (const f of fs.readdirSync(dir)) {
    const m = f.match(/^(\d{4}-\d{2}-\d{2})\.json$/);
    if (m && m[1] < cutoff) { fs.unlinkSync(path.join(dir, f)); n++; continue; }
    // Old days: drop news/url/context (only the stats are needed for long periods).
    if (m && m[1] < addDays(today, -TRIM_AFTER_DAYS)) {
      const fp = path.join(dir, f); const snap = readJson(fp, null);
      if (snap && !snap.trimmed) { for (const e of Object.values(snap.entries)) { delete e.news; delete e.url; delete e.context; } snap.trimmed = true; writeJson(fp, snap); }
    }
  }
  return n;
}

function buildPeriod(name, windowDays, today, nowIso) {
  const dir = path.join(OUT, 'snapshots');
  const days = [];
  for (let i = windowDays - 1; i >= 0; i--) {
    const d = addDays(today, -i);
    const s = readJson(path.join(dir, d + '.json'), null);
    if (s) days.push(s);
  }
  // Merge the per-day aggregates of the window per keyword+source.
  const merged = new Map();
  let runs = 0;
  for (const s of days) {
    runs += s.runs.total;
    for (const [key, e] of Object.entries(s.entries)) {
      let m = merged.get(key);
      if (!m) { m = { keyword: e.keyword, source: e.source, appearances: 0, bestRank: e.bestRank, hist: {}, daily: [], maxTraffic: null, firstSeen: e.firstSeen, lastSeen: e.lastSeen, category: e.category, news: e.news || [], url: e.url, context: e.context }; merged.set(key, m); }
      m.appearances += e.appearances;
      m.daily.push(e.appearances);               // one entry per day the keyword appeared
      m.bestRank = Math.min(m.bestRank, e.bestRank);
      for (const [r, c] of Object.entries(e.ranks || {})) m.hist[r] = (m.hist[r] || 0) + c;
      if (e.maxTraffic != null) m.maxTraffic = Math.max(m.maxTraffic ?? 0, e.maxTraffic);
      if (e.firstSeen < m.firstSeen) m.firstSeen = e.firstSeen;
      if (e.lastSeen >= m.lastSeen) { m.lastSeen = e.lastSeen; m.category = e.category; if (e.news?.length) m.news = e.news; if (e.url) m.url = e.url; if (e.context) m.context = e.context; }
    }
  }
  // Exact median of a rank histogram {rank: count}.
  const medianHist = (hist) => {
    const rs = Object.keys(hist).map(Number).sort((x, y) => x - y);
    const n = rs.reduce((t, r) => t + hist[r], 0);
    if (!n) return null;
    const at = (idx) => { let c = 0; for (const r of rs) { c += hist[r]; if (idx < c) return r; } return rs[rs.length - 1]; };
    return n % 2 ? at((n - 1) / 2) : (at(n / 2 - 1) + at(n / 2)) / 2;
  };
  const medianArr = (arr) => { const a = [...arr].sort((x, y) => x - y); const n = a.length; return n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2; };
  const all = [...merged.values()].map((e) => {
    const medianRank = medianHist(e.hist) ?? e.bestRank;
    return {
      keyword: e.keyword, source: e.source,
      appearances: e.appearances,                       // total 15-min runs it appeared in
      days: e.daily.length,                             // distinct days it appeared
      bestRank: e.bestRank,
      medianRank,                                       // exact median over all appearances
      medianDailyAppearances: medianArr(e.daily),       // median of daily counts (days it appeared)
      // Combined score: frequent AND high-ranked keywords win. A lower medianRank number = better rank.
      score: Math.round(e.appearances * (MAX_RANK + 1 - medianRank) * 10) / 10,
      maxTraffic: e.maxTraffic, firstSeen: e.firstSeen, lastSeen: e.lastSeen, category: e.category, news: e.news, url: e.url, context: e.context,
    };
  });
  const items = [];
  for (const src of SOURCES) {
    items.push(...all.filter((x) => x.source === src).sort((a, b) => b.score - a.score || a.bestRank - b.bestRank).slice(0, TOP_PER_SOURCE));
  }
  items.sort((a, b) => b.score - a.score || a.bestRank - b.bestRank);
  const out = { period: name, windowDays, updatedAt: nowIso, to: today, daysCovered: days.length, firstDay: days[0]?.date || null, runs, items };
  writeJson(path.join(OUT, 'period', name + '.json'), out);
  return out;
}


// ---------- Korean translations (cached in translations.json on gh-pages) ----------
// Free, keyless: Google gtx endpoint (same as tesla-lyrics), MyMemory as fallback. Failures are non-fatal.
const TR_FILE = () => path.join(OUT, 'translations.json');
const hasKorean = (s) => /[\uac00-\ud7a3]/.test(s);
const norm = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
async function gtxBatch(lines) {
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=ko&dt=t&q=' + encodeURIComponent(lines.join('\n'));
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error('gtx ' + res.status);
  const j = await res.json();
  const text = (j[0] || []).map((seg) => seg[0]).join('');
  const parts = text.replace(/\n$/, '').split('\n');
  if (parts.length !== lines.length) throw new Error('gtx align');
  return parts.map((x) => x.trim());
}
async function myMemoryOne(line) {
  const res = await fetch('https://api.mymemory.translated.net/get?langpair=en|ko&q=' + encodeURIComponent(line.slice(0, 450)), { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error('mymemory ' + res.status);
  const j = await res.json();
  const t = j?.responseData?.translatedText;
  if (!t || /MYMEMORY WARNING|INVALID|QUERY LENGTH/i.test(t)) throw new Error('mymemory quota');
  return String(t).trim();
}
async function translateAll(lists) {
  const cache = readJson(TR_FILE(), {});
  const all = [...new Set(lists.flat().map((it) => it.keyword.trim()).filter(Boolean))];
  const todo = all.filter((k) => !(k in cache) && !hasKorean(k) && /[a-z]/i.test(k)).slice(0, 250);
  let gtxDown = false, done = 0;
  for (let i = 0; i < todo.length; i += 25) {
    const batch = todo.slice(i, i + 25);
    let out = null;
    if (!gtxDown) {
      try { out = await gtxBatch(batch); } catch (e) {
        // batch alignment failed? try single lines below. If gtx is blocked (429), fall back to MyMemory.
        if (/429|403/.test(e.message)) gtxDown = true;
      }
    }
    for (let j = 0; j < batch.length; j++) {
      let ko = out ? out[j] : null;
      if (ko == null && !gtxDown) { try { ko = (await gtxBatch([batch[j]]))[0]; } catch (e) { if (/429|403/.test(e.message)) gtxDown = true; } }
      if (ko == null) { try { ko = await myMemoryOne(batch[j]); } catch { ko = null; } }
      if (ko != null) { cache[batch[j]] = ko; done++; }
    }
  }
  // keep cache bounded
  const keys = Object.keys(cache);
  if (keys.length > 20000) for (const k of keys.slice(0, keys.length - 20000)) delete cache[k];
  writeJson(TR_FILE(), cache);
  for (const list of lists) for (const it of list) {
    const ko = cache[it.keyword.trim()];
    if (ko && norm(ko) !== norm(it.keyword)) it.ko = ko; // skip when translation equals the original (names, numbers)
  }
  return { todo: todo.length, done, cached: Object.keys(cache).length, gtxDown };
}

// ---------- main ----------
const now = new Date();
const nowIso = now.toISOString();
const sources = {};
const items = [];
const jobs = {
  google: async () => ({ items: await collectGoogle() }),
  x: collectX,
  wiki: collectWiki,
  youtube: collectYouTube,
  hn: collectHN,
  news: collectNews,
};
await Promise.all(SOURCES.map(async (id) => {
  try {
    const r = await jobs[id]();
    if (r === null) { sources[id] = { ok: false, count: 0, skipped: true, error: 'not configured' }; return; } // e.g. no YT_API_KEY
    sources[id] = { ok: true, count: r.items.length, ...(r.asOf ? { asOf: r.asOf } : {}), ...(r.via ? { via: r.via } : {}) };
    items.push(...r.items);
  } catch (e) { sources[id] = { ok: false, count: 0, error: String(e.message || e) }; console.error(id + ' failed:', e.message || e); }
}));
items.sort((a, b) => SOURCES.indexOf(a.source) - SOURCES.indexOf(b.source) || a.rank - b.rank);

if (!items.length) { console.error('All sources failed; not publishing.'); process.exit(1); }
for (const it of items) { it.category = categorize(it.keyword, it.news, it.hint); delete it.hint; }


const today = updateSnapshot(items, sources, nowIso.slice(0, 19) + 'Z');
const pruned = pruneSnapshots(today);
const p = [buildPeriod('today', 1, today, nowIso), buildPeriod('7d', 7, today, nowIso), buildPeriod('30d', 30, today, nowIso), buildPeriod('1y', 365, today, nowIso)];
let tr = null;
try {
  tr = await translateAll([items, ...p.map((x) => x.items)]);
} catch (e) { console.error('translation failed:', e.message || e); }
writeJson(path.join(OUT, 'trends.json'), { updatedAt: nowIso, sources, items });
for (const x of p) writeJson(path.join(OUT, 'period', x.period + '.json'), x);
console.log(JSON.stringify({ updatedAt: nowIso, translation: tr, sources: Object.fromEntries(Object.entries(sources).map(([k, v]) => [k, v.ok ? v.count : (v.skipped ? 'skipped' : 'FAIL: ' + v.error)])), kstDate: today, pruned, periodItems: p.map((x) => x.items.length), daysCovered: p.map((x) => x.daysCovered) }));
