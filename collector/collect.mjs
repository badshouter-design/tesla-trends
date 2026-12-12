// Trend collector: Google Trends US RSS + X (trends24.in) US trends.
// Usage: node collector/collect.mjs <siteDir>
// Writes <siteDir>/trends.json, <siteDir>/snapshots/YYYY-MM-DD.json (per-day aggregate, KST),
// <siteDir>/period/{today,7d,30d,1y}.json. Deletes snapshots older than 365 days.
import fs from 'node:fs';
import path from 'node:path';

const OUT = path.resolve(process.argv[2] || 'site');
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const KEEP_DAYS = 365;
const TOP_PER_SOURCE = 80;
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

async function get(url) {
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), 30000);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9', 'Upgrade-Insecure-Requests': '1' }, signal: ctrl.signal });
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
function categorize(keyword, news) {
  const kw = keyword.toLowerCase().replace(/^#/, '');
  const titles = (news || []).map((n) => n.title.toLowerCase());
  let best = 'Other', bestScore = 0;
  for (const c of PRIORITY) {
    const re = CAT_RE[c];
    let score = re.test(kw) ? 3 : 0;
    if (c === 'Sports' && /[a-z0-9]vs[a-z0-9]/.test(kw)) score = 3; // hashtags like #SASvsBOS
    for (const t of titles) if (re.test(t)) score += 1;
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
  const snap = readJson(file, { date, runs: { google: 0, x: 0, total: 0 }, entries: {} });
  snap.runs.total++;
  for (const s of ['google', 'x']) if (sources[s].ok) snap.runs[s]++;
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
    if (m && m[1] < cutoff) { fs.unlinkSync(path.join(dir, f)); n++; }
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
      if (!m) { m = { keyword: e.keyword, source: e.source, appearances: 0, bestRank: e.bestRank, hist: {}, daily: [], maxTraffic: null, firstSeen: e.firstSeen, lastSeen: e.lastSeen, category: e.category, news: e.news || [] }; merged.set(key, m); }
      m.appearances += e.appearances;
      m.daily.push(e.appearances);               // one entry per day the keyword appeared
      m.bestRank = Math.min(m.bestRank, e.bestRank);
      for (const [r, c] of Object.entries(e.ranks || {})) m.hist[r] = (m.hist[r] || 0) + c;
      if (e.maxTraffic != null) m.maxTraffic = Math.max(m.maxTraffic ?? 0, e.maxTraffic);
      if (e.firstSeen < m.firstSeen) m.firstSeen = e.firstSeen;
      if (e.lastSeen >= m.lastSeen) { m.lastSeen = e.lastSeen; m.category = e.category; if (e.news?.length) m.news = e.news; }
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
      maxTraffic: e.maxTraffic, firstSeen: e.firstSeen, lastSeen: e.lastSeen, category: e.category, news: e.news,
    };
  });
  const items = [];
  for (const src of ['google', 'x']) {
    items.push(...all.filter((x) => x.source === src).sort((a, b) => b.score - a.score || a.bestRank - b.bestRank).slice(0, TOP_PER_SOURCE));
  }
  items.sort((a, b) => b.score - a.score || a.bestRank - b.bestRank);
  const out = { period: name, windowDays, updatedAt: nowIso, to: today, daysCovered: days.length, firstDay: days[0]?.date || null, runs, items };
  writeJson(path.join(OUT, 'period', name + '.json'), out);
  return out;
}

// ---------- main ----------
const now = new Date();
const nowIso = now.toISOString();
const sources = { google: { ok: false, count: 0 }, x: { ok: false, count: 0 } };
let items = [];
try {
  const g = await collectGoogle();
  sources.google = { ok: true, count: g.length };
  items.push(...g);
} catch (e) { sources.google = { ok: false, count: 0, error: String(e.message || e) }; console.error('Google failed:', e); }
try {
  const x = await collectX();
  sources.x = { ok: true, count: x.items.length, asOf: x.asOf, via: x.via };
  items.push(...x.items);
} catch (e) { sources.x = { ok: false, count: 0, error: String(e.message || e) }; console.error('X failed:', e); }

if (!items.length) { console.error('Both sources failed; not publishing.'); process.exit(1); }
for (const it of items) it.category = categorize(it.keyword, it.news);

writeJson(path.join(OUT, 'trends.json'), { updatedAt: nowIso, sources, items });
const today = updateSnapshot(items, sources, nowIso);
const pruned = pruneSnapshots(today);
const p = [buildPeriod('today', 1, today, nowIso), buildPeriod('7d', 7, today, nowIso), buildPeriod('30d', 30, today, nowIso), buildPeriod('1y', 365, today, nowIso)];
console.log(JSON.stringify({ updatedAt: nowIso, google: sources.google, x: sources.x, kstDate: today, pruned, periodItems: p.map((x) => x.items.length), daysCovered: p.map((x) => x.daysCovered) }));
