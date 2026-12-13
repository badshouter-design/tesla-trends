// X (Twitter) US trends from trends24.in -> x.json, force-pushed as a single orphan commit to branch x-data. (Reddit removed.)
// Runs on the Mac via launchd every 15 min. DRY=1 only writes x.json (no push).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const DIR = path.dirname(new URL(import.meta.url).pathname);
const KEY = path.join(os.homedir(), '.ssh', 'tesla_trends_deploy');
const REMOTE = 'git@github.com:badshouter-design/tesla-trends.git';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const LOG = path.join(DIR, 'log.txt');

function log(msg) {
  const line = new Date().toISOString() + ' ' + msg + '\n';
  process.stdout.write(line);
  try {
    fs.appendFileSync(LOG, line);
    const lines = fs.readFileSync(LOG, 'utf8').split('\n');
    if (lines.length > 600) fs.writeFileSync(LOG, lines.slice(-400).join('\n'));
  } catch {}
}
const decode = (s) => String(s ?? '')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();

async function getHtml() {
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), 30000);
      const res = await fetch('https://trends24.in/united-states/', { headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9' }, signal: ctrl.signal });
      clearTimeout(to);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.text();
    } catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 5000)); }
  }
  throw lastErr;
}

function parse(html) {
  const cards = [...html.matchAll(/<h3[^>]*data-timestamp=["']?([\d.]+)["']?[^>]*>[\s\S]*?<ol[^>]*trend-card__list[^>]*>([\s\S]*?)<\/ol>/g)]
    .map((m) => ({ ts: parseFloat(m[1]), body: m[2] }));
  if (!cards.length) throw new Error('no trend cards found (page structure changed?)');
  cards.sort((a, b) => b.ts - a.ts);
  const latest = cards[0];
  const items = [...latest.body.matchAll(/<li[^>]*>[\s\S]*?<a[^>]*class=["']?trend-link["']?[^>]*>([\s\S]*?)<\/a>(?:[\s\S]*?data-count=["']?(\d*)["']?[^>]*>([^<]*)<)?[\s\S]*?<\/li>/g)]
    .map((m, i) => ({ keyword: decode(m[1].replace(/<[^>]+>/g, '')), rank: i + 1, traffic: m[2] ? parseInt(m[2], 10) : null, trafficText: (m[3] || '').trim() || null }))
    .filter((x) => x.keyword);
  if (!items.length) throw new Error('no trend items parsed');
  return { items, asOf: new Date(latest.ts * 1000).toISOString() };
}

try { fs.rmSync(path.join(DIR, 'reddit.json'), { force: true }); } catch {} // leftover from the removed Reddit source
let updated = 0;
try {
  const { items, asOf } = parse(await getHtml());
  fs.writeFileSync(path.join(DIR, 'x.json'), JSON.stringify({ fetchedAt: new Date().toISOString(), asOf, count: items.length, items }));
  log('X: fetched ' + items.length + ' items (asOf ' + asOf + ')'); updated++;
} catch (e) { log('X ERROR ' + (e.message || e)); }

// Always push, even if the X fetch failed, so the x-data push keeps triggering collect-and-publish.
if (!updated) {
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(path.join(DIR, 'x.json'), 'utf8')); } catch {}
  fs.writeFileSync(path.join(DIR, 'x.json'), JSON.stringify({ ...prev, heartbeatAt: new Date().toISOString(), lastFetchFailed: true }));
  log('X fetch failed; pushing heartbeat so the collector workflow still runs');
} else {
  // collectedAt changes every run, so every push is a new commit even when trends are unchanged.
  const cur = JSON.parse(fs.readFileSync(path.join(DIR, 'x.json'), 'utf8'));
  fs.writeFileSync(path.join(DIR, 'x.json'), JSON.stringify({ ...cur, collectedAt: new Date().toISOString() }));
}
if (process.env.DRY) { log('DRY run: no push'); process.exit(0); }
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-x-'));
try {
  for (const f of ['x.json']) if (fs.existsSync(path.join(DIR, f))) fs.copyFileSync(path.join(DIR, f), path.join(work, f)); // consumers check fetchedAt for staleness
  const sshCmd = 'ssh -i ' + KEY + ' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=' + path.join(DIR, 'known_hosts');
  const git = (...a) => execFileSync('/usr/bin/git', ['-c', 'core.sshCommand=' + sshCmd, '-c', 'user.name=tesla-trends-x', '-c', 'user.email=tesla-trends-x@users.noreply.github.com', ...a], { cwd: work, stdio: ['ignore', 'pipe', 'pipe'], timeout: 90000 }).toString();
  git('init', '-q', '-b', 'x-data');
  // A push only starts workflows that exist in the pushed commit, and x-data is an orphan branch, so carry the workflow file along.
  try {
    const wf = await fetch('https://api.github.com/repos/badshouter-design/tesla-trends/contents/.github/workflows/collect.yml?ref=main&t=' + Date.now(), { headers: { 'User-Agent': UA, 'Accept': 'application/vnd.github.raw', 'Cache-Control': 'no-cache' } }); // API is not CDN-cached like raw.githubusercontent
    if (wf.ok) {
      fs.mkdirSync(path.join(work, '.github', 'workflows'), { recursive: true });
      fs.writeFileSync(path.join(work, '.github', 'workflows', 'collect.yml'), await wf.text());
    } else log('workflow download HTTP ' + wf.status);
  } catch (e) { log('workflow download failed: ' + (e.message || e)); }
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', 'mac data ' + new Date().toISOString());
  git('push', '-q', '--force', REMOTE, 'x-data');
  log('pushed to x-data');
} catch (e) {
  log('PUSH ERROR ' + (e.stderr ? e.stderr.toString() : '') + (e.message || e));
  process.exit(1);
} finally { fs.rmSync(work, { recursive: true, force: true }); }
