#!/usr/bin/env node
// Generates the profile dashboard (light and dark SVG) from the GitHub GraphQL API.
//
// Usage: GITHUB_TOKEN=... node scripts/generate-dashboard.mjs [login]
// Output: assets/dashboard-light.svg, assets/dashboard-dark.svg
//
// Only public repositories are named in the output. Contributions to private
// repositories count towards the totals but are never listed.

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const LOGIN = process.argv[2] || process.env.PROFILE_LOGIN || 'asteriscos';
const TOKEN = process.env.PROFILE_TOKEN || process.env.GITHUB_TOKEN;
const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets');

if (!TOKEN) {
  console.error('Set GITHUB_TOKEN (or PROFILE_TOKEN) to call the GitHub API.');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

async function graphql(query, variables = {}) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      'User-Agent': 'profile-dashboard',
    },
    body: JSON.stringify({ query, variables }),
  });
  const body = await res.json();
  if (!res.ok || body.errors) {
    throw new Error(`GraphQL error: ${JSON.stringify(body.errors || body)}`);
  }
  return body.data;
}

const USER_QUERY = `
query ($login: String!) {
  user(login: $login) {
    login name company location createdAt
    contributionsCollection { contributionYears }
    pullRequests(states: MERGED) { totalCount }
    issues { totalCount }
  }
}`;

const REPO_FIELDS = `repository { nameWithOwner isPrivate primaryLanguage { name color } }
  contributions { totalCount }`;

const YEAR_QUERY = `
query ($login: String!, $from: DateTime!, $to: DateTime!) {
  user(login: $login) {
    contributionsCollection(from: $from, to: $to) {
      totalCommitContributions
      totalPullRequestContributions
      totalPullRequestReviewContributions
      totalIssueContributions
      contributionCalendar {
        totalContributions
        weeks { contributionDays { date contributionCount } }
      }
      commitContributionsByRepository(maxRepositories: 100) { ${REPO_FIELDS} }
      pullRequestContributionsByRepository(maxRepositories: 100) { ${REPO_FIELDS} }
      pullRequestReviewContributionsByRepository(maxRepositories: 100) { ${REPO_FIELDS} }
      issueContributionsByRepository(maxRepositories: 100) { ${REPO_FIELDS} }
    }
  }
}`;

async function collect(login) {
  const { user } = await graphql(USER_QUERY, { login });
  const years = [...user.contributionsCollection.contributionYears].sort();

  const totals = { contributions: 0, commits: 0, prs: 0, reviews: 0, issues: 0 };
  const days = new Map(); // YYYY-MM-DD -> count
  const repos = new Map(); // nameWithOwner -> { name, language, color, count }

  for (const year of years) {
    const { user: y } = await graphql(YEAR_QUERY, {
      login,
      from: `${year}-01-01T00:00:00Z`,
      to: `${year}-12-31T23:59:59Z`,
    });
    const c = y.contributionsCollection;
    totals.contributions += c.contributionCalendar.totalContributions;
    totals.commits += c.totalCommitContributions;
    totals.prs += c.totalPullRequestContributions;
    totals.reviews += c.totalPullRequestReviewContributions;
    totals.issues += c.totalIssueContributions;

    for (const week of c.contributionCalendar.weeks) {
      for (const d of week.contributionDays) {
        if (d.date.startsWith(String(year))) days.set(d.date, d.contributionCount);
      }
    }

    for (const list of [
      c.commitContributionsByRepository,
      c.pullRequestContributionsByRepository,
      c.pullRequestReviewContributionsByRepository,
      c.issueContributionsByRepository,
    ]) {
      for (const { repository: r, contributions } of list) {
        if (r.isPrivate) continue;
        const entry = repos.get(r.nameWithOwner) || {
          name: r.nameWithOwner,
          language: r.primaryLanguage?.name ?? null,
          color: r.primaryLanguage?.color ?? null,
          count: 0,
        };
        entry.count += contributions.totalCount;
        repos.set(r.nameWithOwner, entry);
      }
    }
  }

  return { user, totals, days, repos: [...repos.values()], months: await lastMonths(login) };
}

/** The current month (to date) and the 11 before it, by contribution type. */
async function lastMonths(login, count = 12) {
  const now = new Date();
  const ranges = [];
  for (let i = count - 1; i >= 0; i--) {
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const next = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));
    const to = i === 0 ? now : new Date(next - 1000);
    ranges.push({ from, to });
  }
  const fields = `totalPullRequestContributions totalPullRequestReviewContributions totalIssueContributions`;
  const query = `query ($login: String!) { user(login: $login) {
    ${ranges
      .map((m, i) => `m${i}: contributionsCollection(from: "${m.from.toISOString()}", to: "${m.to.toISOString()}") { ${fields} }`)
      .join('\n    ')}
  } }`;
  const { user } = await graphql(query, { login });
  return ranges.map((m, i) => {
    const c = user[`m${i}`];
    return {
      start: m.from,
      prs: c.totalPullRequestContributions,
      reviews: c.totalPullRequestReviewContributions,
      issues: c.totalIssueContributions,
    };
  });
}

// ---------------------------------------------------------------------------
// Derived stats
// ---------------------------------------------------------------------------

const DAY = 86400000;
const iso = (t) => new Date(t).toISOString().slice(0, 10);

/** Weeks start on Sunday, as in the GitHub contribution graph. */
function toWeeks(days, today) {
  const dates = [...days.keys()].sort();
  const first = Date.parse(dates[0]);
  let start = first - new Date(first).getUTCDay() * DAY;
  const weeks = [];
  for (; start <= today; start += 7 * DAY) {
    let count = 0;
    for (let i = 0; i < 7; i++) count += days.get(iso(start + i * DAY)) || 0;
    weeks.push({ start, count });
  }
  return weeks;
}

function weekStreaks(weeks, today) {
  // The current week is still in progress: an empty one does not end the streak.
  let end = weeks.length - 1;
  if (weeks[end].count === 0) end--;
  let current = 0;
  for (let i = end; i >= 0 && weeks[i].count > 0; i--) current++;
  const currentRange = current
    ? { from: weeks[end - current + 1].start, to: Math.min(weeks[end].start + 6 * DAY, today) }
    : null;

  let longest = 0;
  let longestRange = null;
  let run = 0;
  weeks.forEach((w, i) => {
    run = w.count > 0 ? run + 1 : 0;
    if (run > longest) {
      longest = run;
      longestRange = { from: weeks[i - run + 1].start, to: Math.min(w.start + 6 * DAY, today) };
    }
  });
  return { current, currentRange, longest, longestRange };
}

function languages(repos, limit = 5) {
  const by = new Map();
  for (const r of repos) {
    if (!r.language) continue;
    const l = by.get(r.language) || { name: r.language, color: r.color, count: 0 };
    l.count += r.count;
    by.set(r.language, l);
  }
  const all = [...by.values()].sort((a, b) => b.count - a.count);
  const sum = all.reduce((s, l) => s + l.count, 0) || 1;
  const top = all.slice(0, limit).map((l) => ({ ...l, share: l.count / sum }));
  const rest = all.slice(limit).reduce((s, l) => s + l.count, 0);
  if (rest > 0) top.push({ name: 'Other', color: null, count: rest, share: rest / sum });
  return top;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

// GitHub Primer colours. The contribution scale is the classic graph palette.
const THEMES = {
  light: {
    canvas: '#ffffff',
    border: '#d1d9e0',
    fg: '#1f2328',
    muted: '#59636e',
    subtle: '#818b98',
    track: '#eff2f5',
    green: ['#ebedf0', '#9be9a8', '#40c463', '#30a14e', '#216e39'],
    series: { prs: '#0969da', reviews: '#e16f24', issues: '#bf3989' },
  },
  dark: {
    canvas: '#0d1117',
    border: '#3d444d',
    fg: '#f0f6fc',
    muted: '#9198a1',
    subtle: '#656c76',
    track: '#151b23',
    green: ['#161b22', '#0e4429', '#006d32', '#26a641', '#39d353'],
    series: { prs: '#4493f8', reviews: '#db6d28', issues: '#db61a2' },
  },
};

const FONT = `-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif`;
const W = 840;
const H = 588;
const PAD = 24;

const fmt = (n) => n.toLocaleString('en-US');
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const month = (t, withYear = false) =>
  new Date(t).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(withYear ? { year: 'numeric' } : {}),
    timeZone: 'UTC',
  });
const range = (r) => {
  const sameYear = new Date(r.from).getUTCFullYear() === new Date(r.to).getUTCFullYear();
  return `${month(r.from, !sameYear)} – ${month(r.to, true)}`;
};
const truncate = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function level(count, max) {
  if (count === 0) return 0;
  const q = count / max;
  return q > 0.75 ? 4 : q > 0.5 ? 3 : q > 0.25 ? 2 : 1;
}

function arc(cx, cy, r, a0, a1) {
  const p = (a) => [cx + r * Math.sin(a), cy - r * Math.cos(a)];
  const [x0, y0] = p(a0);
  const [x1, y1] = p(a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 0 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}

function render(data, t) {
  const { user, totals, months, weeks, streak, langs, topRepos, updated } = data;
  const out = [];
  const push = (s) => out.push(s);

  push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="title">`);
  push(`<title id="title">${esc(user.name || user.login)}: ${fmt(totals.contributions)} contributions, ${streak.current} week streak</title>`);
  push(`<style>
  text { font-family: ${FONT}; fill: ${t.fg}; }
  .muted { fill: ${t.muted}; }
  .h { font-size: 14px; font-weight: 600; }
  .s { font-size: 12px; }
  .xs { font-size: 11px; }
  .num { font-size: 26px; font-weight: 600; }
  .in { animation: in .6s ease-out both; }
  .grow { transform-box: fill-box; transform-origin: bottom; animation: grow .7s cubic-bezier(.2,.7,.3,1) both; }
  @keyframes in { from { opacity: 0; } to { opacity: 1; } }
  @keyframes grow { from { transform: scaleY(0); } to { transform: scaleY(1); } }
  @media (prefers-reduced-motion: reduce) { .in, .grow { animation: none; } }
</style>`);
  push(`<rect x=".5" y=".5" width="${W - 1}" height="${H - 1}" rx="6" fill="${t.canvas}" stroke="${t.border}"/>`);

  // Header -------------------------------------------------------------------
  const sub = [`@${user.login}`, user.company, user.location].filter(Boolean).join(' · ');
  const joined = new Date(user.createdAt);
  const years = Math.floor((Date.parse(updated) - joined) / (365.25 * DAY));
  push(`<text x="${PAD}" y="42" style="font-size:20px;font-weight:600">${esc(user.name || user.login)}</text>`);
  push(`<text x="${PAD}" y="64" class="s muted">${esc(sub)}</text>`);
  push(`<text x="${W - PAD}" y="42" class="s muted" text-anchor="end">On GitHub since ${joined.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })} · ${years} years</text>`);
  push(`<text x="${W - PAD}" y="64" class="xs" style="fill:${t.subtle}" text-anchor="end">Updated ${month(Date.parse(updated), true)}</text>`);
  push(`<path d="M0 88H${W}" stroke="${t.border}"/>`);

  // Totals -------------------------------------------------------------------
  const tiles = [
    ['Contributions', totals.contributions],
    ['Commits', totals.commits],
    ['Pull requests merged', user.pullRequests.totalCount],
    ['Code reviews', totals.reviews],
    ['Issues opened', user.issues.totalCount],
  ];
  const tw = W / tiles.length;
  tiles.forEach(([label, value], i) => {
    const x = i * tw + PAD;
    push(`<g class="in" style="animation-delay:${i * 60}ms">`);
    push(`<text x="${x}" y="130" class="num">${fmt(value)}</text>`);
    push(`<text x="${x}" y="152" class="s muted">${label}</text>`);
    push(`</g>`);
    if (i) push(`<path d="M${i * tw} 88V176" stroke="${t.border}"/>`);
  });
  push(`<path d="M0 176H${W}" stroke="${t.border}"/>`);

  // Week streak ring ---------------------------------------------------------
  const LW = 288;
  push(`<text x="${PAD}" y="206" class="h">Weekly streak</text>`);
  const last = weeks.slice(-52);
  const maxWeek = Math.max(...last.map((w) => w.count), 1);
  const cx = LW / 2;
  const cy = 300;
  const r = 66;
  const step = (2 * Math.PI) / last.length;
  const gap = step * 0.22;
  last.forEach((w, i) => {
    const a0 = i * step + gap / 2;
    const color = t.green[level(w.count, maxWeek)];
    push(`<path class="in" style="animation-delay:${200 + i * 12}ms" d="${arc(cx, cy, r, a0, a0 + step - gap)}" stroke="${color}" stroke-width="12" fill="none"/>`);
  });
  push(`<text x="${cx}" y="${cy + 6}" text-anchor="middle" style="font-size:36px;font-weight:600">${streak.current}</text>`);
  push(`<text x="${cx}" y="${cy + 28}" text-anchor="middle" class="s muted">${streak.current === 1 ? 'week' : 'weeks'} in a row</text>`);
  if (streak.currentRange) {
    push(`<text x="${cx}" y="${cy + r + 38}" text-anchor="middle" class="s muted">${range(streak.currentRange)}</text>`);
  }
  push(`<text x="${cx}" y="${cy + r + 58}" text-anchor="middle" class="s muted">Longest streak <tspan style="fill:${t.fg};font-weight:600">${streak.longest} weeks</tspan></text>`);
  push(`<path d="M${LW} 176V444" stroke="${t.border}"/>`);

  // Last 12 months, stacked by contribution type ------------------------------
  const SERIES = [
    ['prs', 'Pull requests'],
    ['reviews', 'Code reviews'],
    ['issues', 'Issues opened'],
  ];
  const chartX = LW + PAD;
  const chartW = W - PAD - chartX;
  const base = 404;
  const maxH = 136;
  const SEG_GAP = 2;
  const total = (m) => SERIES.reduce((s, [k]) => s + m[k], 0);
  const maxMonth = Math.max(...months.map(total), 1);
  const slot = chartW / months.length;
  const bw = Math.min(26, slot * 0.62);
  const mlabel = (d, year) =>
    d.toLocaleDateString('en-US', { month: 'short', ...(year ? { year: 'numeric' } : {}), timeZone: 'UTC' });
  const first = months[0].start;
  const lastM = months[months.length - 1].start;
  const span = first.getUTCFullYear() === lastM.getUTCFullYear()
    ? `${mlabel(first)} – ${mlabel(lastM, true)}`
    : `${mlabel(first, true)} – ${mlabel(lastM, true)}`;
  push(`<text x="${chartX}" y="206" class="h">Last 12 months <tspan class="s muted" style="font-weight:400">· ${span}</tspan></text>`);
  SERIES.forEach(([key, label], i) => {
    const sum = months.reduce((s, m) => s + m[key], 0);
    const x = chartX + i * 168;
    push(`<rect x="${x}" y="222" width="10" height="10" rx="2" fill="${t.series[key]}"/>`);
    push(`<text x="${x + 16}" y="231" class="s">${label} <tspan class="muted">${fmt(sum)}</tspan></text>`);
  });
  push(`<path d="M${chartX} ${base + 0.5}H${W - PAD}" stroke="${t.border}"/>`);
  months.forEach((m, i) => {
    const x = chartX + i * slot + (slot - bw) / 2;
    const sum = total(m);
    const h = (sum / maxMonth) * maxH;
    const top = base - h;
    push(`<g class="grow" style="animation-delay:${300 + i * 40}ms">`);
    push(`<clipPath id="col${i}"><rect x="${x.toFixed(1)}" y="${top.toFixed(1)}" width="${bw.toFixed(1)}" height="${(h + 4).toFixed(1)}" rx="4"/></clipPath>`);
    push(`<g clip-path="url(#col${i})">`);
    let cur = base;
    let first = true;
    for (const [key] of SERIES) {
      if (!m[key]) continue;
      const sh = (m[key] / sum) * h;
      const gap = first ? 0 : SEG_GAP;
      if (sh - gap > 0.5) {
        push(`<rect x="${x.toFixed(1)}" y="${(cur - sh).toFixed(1)}" width="${bw.toFixed(1)}" height="${(sh - gap).toFixed(1)}" fill="${t.series[key]}"/>`);
      }
      cur -= sh;
      first = false;
    }
    push(`</g></g>`);
    push(`<text class="in xs muted" style="animation-delay:${700 + i * 40}ms" x="${(x + bw / 2).toFixed(1)}" y="${(top - 6).toFixed(1)}" text-anchor="middle">${fmt(sum)}</text>`);
    push(`<text x="${(x + bw / 2).toFixed(1)}" y="${base + 20}" class="xs muted" text-anchor="middle">${mlabel(m.start)}</text>`);
  });
  push(`<path d="M0 444H${W}" stroke="${t.border}"/>`);

  // Languages ----------------------------------------------------------------
  const half = W / 2;
  const barW = half - 2 * PAD;
  push(`<text x="${PAD}" y="474" class="h">Languages</text>`);
  push(`<g class="in" style="animation-delay:500ms">`);
  push(`<clipPath id="lang"><rect x="${PAD}" y="488" width="${barW}" height="8" rx="4"/></clipPath>`);
  push(`<g clip-path="url(#lang)"><rect x="${PAD}" y="488" width="${barW}" height="8" fill="${t.track}"/>`);
  let lx = PAD;
  langs.forEach((l) => {
    const w = l.share * barW;
    push(`<rect x="${lx.toFixed(1)}" y="488" width="${Math.max(0, w - 1).toFixed(1)}" height="8" fill="${l.color || t.subtle}"/>`);
    lx += w;
  });
  push(`</g>`);
  langs.forEach((l, i) => {
    const x = PAD + (i % 2) * (barW / 2);
    const y = 522 + Math.floor(i / 2) * 20;
    push(`<circle cx="${x + 4}" cy="${y - 4}" r="4" fill="${l.color || t.subtle}"/>`);
    push(`<text x="${x + 14}" y="${y}" class="s">${esc(l.name)} <tspan class="muted">${(l.share * 100).toFixed(1)}%</tspan></text>`);
  });
  push(`</g>`);
  push(`<path d="M${half} 444V${H}" stroke="${t.border}"/>`);

  // Top repositories -----------------------------------------------------------
  const rx = half + PAD;
  push(`<text x="${rx}" y="474" class="h">Most active in</text>`);
  topRepos.forEach((repo, i) => {
    const y = 504 + i * 22;
    push(`<g class="in" style="animation-delay:${600 + i * 60}ms">`);
    push(`<circle cx="${rx + 4}" cy="${y - 4}" r="4" fill="${repo.color || t.subtle}"/>`);
    push(`<text x="${rx + 14}" y="${y}" class="s">${esc(truncate(repo.name, 44))}</text>`);
    push(`<text x="${W - PAD}" y="${y}" class="s muted" text-anchor="end">${fmt(repo.count)}</text>`);
    push(`</g>`);
  });

  push(`</svg>`);
  return out.join('\n') + '\n';
}

// ---------------------------------------------------------------------------

const data = await collect(LOGIN);
const today = Date.now();
const weeks = toWeeks(data.days, today);
const view = {
  ...data,
  weeks,
  streak: weekStreaks(weeks, today),
  langs: languages(data.repos),
  topRepos: [...data.repos].sort((a, b) => b.count - a.count).slice(0, 3),
  updated: iso(today),
};

await mkdir(OUT_DIR, { recursive: true });
for (const [name, theme] of Object.entries(THEMES)) {
  await writeFile(join(OUT_DIR, `dashboard-${name}.svg`), render(view, theme));
}
console.log(
  `contributions=${view.totals.contributions} streak=${view.streak.current} longest=${view.streak.longest} ` +
    `months=${view.months.map((m) => m.prs + m.reviews + m.issues).join("/")} repos=${view.repos.length} langs=${view.langs.map((l) => l.name).join(',')}`,
);
