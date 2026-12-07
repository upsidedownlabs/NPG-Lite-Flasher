// Collects repository traffic and release downloads, keeps a history beyond
// GitHub's 14-day traffic window, and renders an SVG card for the README.
//
// Usage: node scripts/traffic-stats.mjs <output-dir>
// Env:   REPO           owner/name
//        TRAFFIC_TOKEN  token with "Administration: read" on the repo (traffic API)
//        GITHUB_TOKEN   optional, used for the releases API
//
// Writes <output-dir>/traffic.json (history) and <output-dir>/traffic.svg (card).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const outDir = process.argv[2];
const repo = process.env.REPO;
const trafficToken = process.env.TRAFFIC_TOKEN;
if (!outDir || !repo) throw new Error('usage: REPO=owner/name node scripts/traffic-stats.mjs <output-dir>');
if (!trafficToken) throw new Error('TRAFFIC_TOKEN is not set (needs "Administration: read" on the repo)');

async function api(path, token) {
  const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!res.ok) throw new Error(`GET ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

const day = ts => ts.slice(0, 10);

// ---- Load history ----
mkdirSync(outDir, { recursive: true });
const dataFile = join(outDir, 'traffic.json');
const data = existsSync(dataFile)
  ? JSON.parse(readFileSync(dataFile, 'utf8'))
  : { views: {}, clones: {}, downloads: {}, referrers: [] };

// ---- Traffic (last 14 days). The newest fetch of a day is the most complete, so it wins. ----
const views = await api('/traffic/views?per=day', trafficToken);
for (const v of views.views) data.views[day(v.timestamp)] = { count: v.count, uniques: v.uniques };

const clones = await api('/traffic/clones?per=day', trafficToken);
for (const c of clones.clones) data.clones[day(c.timestamp)] = { count: c.count, uniques: c.uniques };

data.referrers = await api('/traffic/popular/referrers', trafficToken);

// ---- Release downloads (all time, per OS), one snapshot per day ----
const osOf = name =>
  /\.(msi|exe)$/i.test(name) ? 'Windows'
    : /\.dmg$/i.test(name) ? 'macOS'
      : /\.(deb|rpm|AppImage)$/i.test(name) ? 'Linux'
        : null;
const downloads = { total: 0, Windows: 0, macOS: 0, Linux: 0 };
for (let page = 1; ; page++) {
  const releases = await api(`/releases?per_page=100&page=${page}`, process.env.GITHUB_TOKEN);
  for (const r of releases) {
    for (const a of r.assets) {
      const os = osOf(a.name);
      if (!os) continue;
      downloads[os] += a.download_count;
      downloads.total += a.download_count;
    }
  }
  if (releases.length < 100) break;
}
const today = new Date().toISOString().slice(0, 10);
data.downloads[today] = downloads;
data.updated = new Date().toISOString();

writeFileSync(dataFile, JSON.stringify(data, null, 2) + '\n');

// ---- Render the SVG card ----
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = n => n.toLocaleString('en-US');
const sum = (obj, key) => Object.values(obj).reduce((t, v) => t + v[key], 0);

const firstDay = Object.keys(data.views).sort()[0] ?? today;
const tiles = [
  ['Downloads', downloads.total, 'all releases'],
  ['Page views', sum(data.views, 'count'), `since ${firstDay}`],
  ['Visitors', sum(data.views, 'uniques'), 'daily uniques, summed'],
  ['Clones', sum(data.clones, 'count'), `since ${firstDay}`],
];

// Daily views for the last 30 days (missing days count as 0).
const last30 = [];
for (let i = 29; i >= 0; i--) {
  const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
  last30.push({ d, n: data.views[d]?.count ?? 0 });
}
const maxViews = Math.max(1, ...last30.map(x => x.n));

const W = 800, H = 330;
const ink = '#1f2328', muted = '#59636e', line = '#d1d9e0', accent = '#0969da';
let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="-apple-system,Segoe UI,Helvetica,Arial,sans-serif">
<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="8" fill="#ffffff" stroke="${line}"/>
<text x="24" y="36" font-size="18" font-weight="600" fill="${ink}">NPG Lite Flasher: downloads and traffic</text>
<text x="${W - 24}" y="36" font-size="12" fill="${muted}" text-anchor="end">updated ${esc(today)}</text>
`;

// Stat tiles
const tileW = (W - 48 - 3 * 12) / 4;
tiles.forEach(([label, value, note], i) => {
  const x = 24 + i * (tileW + 12);
  svg += `<rect x="${x}" y="56" width="${tileW}" height="78" rx="6" fill="#f6f8fa" stroke="${line}"/>
<text x="${x + 14}" y="78" font-size="12" fill="${muted}">${esc(label)}</text>
<text x="${x + 14}" y="108" font-size="26" font-weight="600" fill="${ink}">${fmt(value)}</text>
<text x="${x + 14}" y="125" font-size="11" fill="${muted}">${esc(note)}</text>
`;
});

// Views bar chart (left)
const cx = 24, cy = 170, cw = 470, ch = 120;
svg += `<text x="${cx}" y="160" font-size="13" font-weight="600" fill="${ink}">Page views, last 30 days</text>
<line x1="${cx}" y1="${cy + ch}" x2="${cx + cw}" y2="${cy + ch}" stroke="${line}"/>
<text x="${cx}" y="${cy + ch + 16}" font-size="11" fill="${muted}">${esc(last30[0].d.slice(5))}</text>
<text x="${cx + cw}" y="${cy + ch + 16}" font-size="11" fill="${muted}" text-anchor="end">${esc(last30[29].d.slice(5))}</text>
<text x="${cx + cw}" y="${cy + 8}" font-size="11" fill="${muted}" text-anchor="end">max ${fmt(maxViews)}/day</text>
`;
const slot = cw / 30;
last30.forEach(({ d, n }, i) => {
  const h = Math.round((n / maxViews) * (ch - 16));
  if (h > 0) svg += `<rect x="${(cx + i * slot + 1.5).toFixed(1)}" y="${cy + ch - h}" width="${(slot - 3).toFixed(1)}" height="${h}" rx="2" fill="${accent}"><title>${esc(d)}: ${n} views</title></rect>\n`;
});

// Downloads by OS + top referrers (right)
const rx = 530;
svg += `<text x="${rx}" y="160" font-size="13" font-weight="600" fill="${ink}">Downloads by OS</text>\n`;
['Windows', 'macOS', 'Linux'].forEach((os, i) => {
  const y = 182 + i * 20;
  const pct = downloads.total ? Math.round((downloads[os] / downloads.total) * 100) : 0;
  svg += `<text x="${rx}" y="${y}" font-size="12" fill="${ink}">${os}</text>
<rect x="${rx + 64}" y="${y - 10}" width="120" height="10" rx="3" fill="#f6f8fa" stroke="${line}"/>
<rect x="${rx + 64}" y="${y - 10}" width="${(120 * pct) / 100}" height="10" rx="3" fill="${accent}"/>
<text x="${W - 24}" y="${y}" font-size="12" fill="${muted}" text-anchor="end">${fmt(downloads[os])} (${pct}%)</text>
`;
});
svg += `<text x="${rx}" y="252" font-size="13" font-weight="600" fill="${ink}">Top referrers, last 14 days</text>\n`;
const refs = data.referrers.slice(0, 3);
if (!refs.length) svg += `<text x="${rx}" y="272" font-size="12" fill="${muted}">No data yet</text>\n`;
refs.forEach((r, i) => {
  const y = 272 + i * 18;
  svg += `<text x="${rx}" y="${y}" font-size="12" fill="${ink}">${esc(r.referrer.slice(0, 26))}</text>
<text x="${W - 24}" y="${y}" font-size="12" fill="${muted}" text-anchor="end">${fmt(r.count)} views</text>
`;
});

svg += '</svg>\n';
writeFileSync(join(outDir, 'traffic.svg'), svg);
console.log(`Updated ${dataFile}: ${downloads.total} downloads, ${tiles[1][1]} views recorded.`);
