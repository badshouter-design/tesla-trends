// X (Twitter) US trends from trends24.in -> x.json -> force-pushed as a single orphan commit to branch x-data.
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

try {
  const { items, asOf } = parse(await getHtml());
  const out = { fetchedAt: new Date().toISOString(), asOf, count: items.length, items };
  fs.writeFileSync(path.join(DIR, 'x.json'), JSON.stringify(out));
  log('fetched ' + items.length + ' items (asOf ' + asOf + ')');
  if (process.env.DRY) { log('DRY run: no push'); process.exit(0); }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-x-'));
  try {
    fs.copyFileSync(path.join(DIR, 'x.json'), path.join(work, 'x.json'));
    const sshCmd = 'ssh -i ' + KEY + ' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=' + path.join(DIR, 'known_hosts');
    const git = (...a) => execFileSync('/usr/bin/git', ['-c', 'core.sshCommand=' + sshCmd, '-c', 'user.name=tesla-trends-x', '-c', 'user.email=tesla-trends-x@users.noreply.github.com', ...a], { cwd: work, stdio: ['ignore', 'pipe', 'pipe'], timeout: 90000 }).toString();
    git('init', '-q', '-b', 'x-data');
    git('add', 'x.json');
    git('commit', '-q', '-m', 'x trends ' + out.fetchedAt);
    git('push', '-q', '--force', REMOTE, 'x-data');
    log('pushed to x-data');
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
} catch (e) {
  log('ERROR ' + (e.stderr ? e.stderr.toString() : '') + (e.message || e));
  process.exit(1);
}
