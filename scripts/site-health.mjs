// Monthly site health check for the recurring ClickUp task "Website Updates & Optimization": uptime, SSL, headers,
// exposure probes, sitemap crawl with on-page SEO, forms and CTAs, legacy redirects, dependencies, and PageSpeed /
// Core Web Vitals. Built-in Node only (18+), no npm install needed.
//
//   node scripts/site-health.mjs                        all checks except PageSpeed
//   node scripts/site-health.mjs --psi                  also run PageSpeed / Core Web Vitals (see "Lab engine" below)
//   node scripts/site-health.mjs --psi-only             PageSpeed only
//   node scripts/site-health.mjs --pages /,/blog/       PageSpeed on these pages instead of KEY_PAGES
//   node scripts/site-health.mjs --devices mobile       PageSpeed on one device only (default mobile,desktop)
//   node scripts/site-health.mjs --lighthouse           force local Lighthouse even when PSI_API_KEY is set
//   node scripts/site-health.mjs --categories accessibility   only these Lighthouse categories (faster sweeps)
//   node scripts/site-health.mjs --out a.md,a.html      also save the report (.md and/or .html, comma-separated)
//   node scripts/site-health.mjs --base https://preview.vercel.app
//   node scripts/site-health.mjs --assets               also check every internal image/script/stylesheet
//   node scripts/site-health.mjs --no-deps              skip npm audit / npm outdated
//
// Lab engine: with PSI_API_KEY set, scores come from the PageSpeed Insights API (Google's servers, plus real-user
// CrUX data). Without a key, or when the API has no quota, Lighthouse runs locally in the installed Chrome through
// npx (same engine and throttling as PageSpeed; scores vary a few points with this machine's CPU, no real-user data).
import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import tls from 'node:tls';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args[i + 1];
};

// ---------------------------------------------------------------- settings: change these per site
const SITE_NAME = 'Sunview Wellness';
const DEFAULT_BASE = 'https://sunviewwellness.com';
const UA = 'SunviewSiteHealth/1.0 (+monthly review)';

// One page per template, money pages first. PageSpeed runs each on mobile and desktop.
const KEY_PAGES = [
  '/',
  '/admissions/',
  '/admissions/insurance/',
  '/programs/php/',
  '/programs/iop/',
  '/what-we-treat/substance-use/alcohol/',
  '/what-we-treat/mental-health/depression/',
  '/therapies/cbt/',
  '/who-we-treat/young-adults/',
  '/locations/west-palm-beach/',
  '/our-team/',
  '/blog/',
  '/blog/what-is-7-oh/',
];

// Every Lighthouse category (Performance, Accessibility, Best Practices, SEO) must reach this on every key page and device.
const PSI_MIN_SCORE = 90;

// Sitemap: either a sitemap index (children are fetched) or a plain urlset. The first one that answers is used.
const SITEMAP_PATHS = ['/sitemap-index.xml', '/sitemap.xml'];

// Redirect lists to sample, first file found wins. Formats: vercel.json, Vercel build output, Netlify _redirects.
const REDIRECT_SOURCES = ['vercel.json', '.vercel/output/config.json', 'public/_redirects'];
const REDIRECT_SAMPLE = 40;

const EXPECTED_HEADERS = {
  'strict-transport-security': (v) => Number(v.match(/max-age=(\d+)/)?.[1] ?? 0) >= 31536000,
  'x-content-type-options': (v) => v.toLowerCase() === 'nosniff',
  'x-frame-options': (v) => /deny|sameorigin/i.test(v),
  'referrer-policy': (v) => v.length > 0,
  'permissions-policy': (v) => v.length > 0,
};
const RECOMMENDED_HEADERS = ['content-security-policy'];

// Paths that must never return content. This is an Astro site, so the WordPress paths must not exist.
// WordPress paths go last: Vercel's firewall blocks this IP for about an hour right after it requests them.
const PROBES = [
  // Retired WordPress demo posts (src/pages/*.ts, src/lib/gone.ts)
  { path: '/hello-world/', expect: [410], note: 'retired demo post' },
  { path: '/web-design-trends-for-2020/', expect: [410], note: 'retired demo post' },
  { path: '/a-simple-guide-to-design-thinking/', expect: [410], note: 'retired demo post' },
  { path: '/.env', expect: [404, 403] },
  { path: '/.env.local', expect: [404, 403] },
  { path: '/.git/config', expect: [404, 403] },
  { path: '/.vercel/project.json', expect: [404, 403] },
  { path: '/package.json', expect: [404, 403] },
  { path: '/astro.config.mjs', expect: [404, 403] },
  { path: '/wp-admin/', expect: [404, 403, 410] },
  { path: '/wp-login.php', expect: [404, 403, 410] },
  { path: '/xmlrpc.php', expect: [404, 403, 405, 410] },
  { path: '/wp-json/wp/v2/users', expect: [404, 403, 410] },
  { path: '/wp-config.php', expect: [404, 403, 410] },
];

// Forms and calls to action
const PHONE_HREF = 'tel:5617861913'; // SITE.phoneHref in src/data/site.js; CTM swaps the shown number per visitor
const OTHER_TEL_OK = ['tel:988', 'tel:911', 'tel:18008523449', 'tel:18776966775']; // crisis lines, privacy-policy hotlines
const FORM_PAGES = ['/admissions/', '/for-professionals/']; // pages that must render the lead form
const LEAD_ENDPOINT = '/api/lead/'; // POST only: a GET must answer 405 (the function is up), never 404 or 5xx

// On-page thresholds, matched to what Semrush Site Audit flags
const TITLE_MAX = 70;
const TEXT_RATIO_MIN = 0.1;
const SLOW_MS = 1500;

const CONCURRENCY = 1;
const DELAY_MS = 700;
const TIMEOUT_MS = 20000;
// ---------------------------------------------------------------- end of settings

const BASE = opt('--base', DEFAULT_BASE).replace(/\/$/, '');
const HOST = new URL(BASE).host;
const OUT = opt('--out', null)?.split(',').map((p) => p.trim()).filter(Boolean) ?? [];
const PSI_ONLY = flag('--psi-only');
const RUN_PSI = flag('--psi') || PSI_ONLY || flag('--lighthouse');
const CHECK_ASSETS = flag('--assets');
const RUN_DEPS = !flag('--no-deps') && !PSI_ONLY;
const PSI_PAGES = opt('--pages', null)?.split(',').map((p) => p.trim()).filter(Boolean) ?? KEY_PAGES;
const DEVICES = opt('--devices', 'mobile,desktop').split(',').map((d) => d.trim()).filter((d) => ['mobile', 'desktop'].includes(d));
const IS_WIN = process.platform === 'win32';

const results = [];
const record = (section, status, check, detail = '') => results.push({ section, status, check, detail });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const local = (u) => u.replace(/^https?:\/\/[^/]+/, BASE);
const pathOf = (u) => { try { const x = new URL(u, BASE); return x.pathname + x.search; } catch { return u; } };
const listSome = (items, max = 15) => items.length <= max ? items.join(', ') : `${items.slice(0, max).join(', ')} and ${items.length - max} more`;
const clip = (s, n = 140) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

class Challenged extends Error {}
let challenged = false;
let phase = 'start';
let challengedAt = '';

async function get(url, init = {}) {
  const started = performance.now();
  const res = await fetch(url, { redirect: 'manual', headers: { 'user-agent': UA }, signal: AbortSignal.timeout(TIMEOUT_MS), ...init });
  const ms = Math.round(performance.now() - started);
  if (res.headers.get('x-vercel-mitigated') === 'challenge' || res.status === 429) {
    if (!challenged) challengedAt = `${phase} (${pathOf(url)})`;
    challenged = true;
    throw new Challenged('Vercel firewall challenged this IP');
  }
  return { res, ms };
}

async function pool(items, worker) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (i < items.length && !challenged) {
      const idx = i++;
      out[idx] = await worker(items[idx]);
      await sleep(DELAY_MS);
    }
  }));
  return out;
}

// Runs a command without a shell where possible; on Windows npm/npx are .cmd files and need one.
function run(cmd, cmdArgs, timeout = 180000) {
  const quote = (a) => (IS_WIN && /[\s&|<>^"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
  return spawnSync(IS_WIN ? `${cmd}.cmd` : cmd, IS_WIN ? cmdArgs.map(quote) : cmdArgs, { encoding: 'utf8', timeout, shell: IS_WIN, maxBuffer: 64 * 1024 * 1024 });
}

// ---------------------------------------------------------------- uptime, host, SSL, headers, probes

async function checkUptime() {
  try {
    const { res, ms } = await get(`${BASE}/`);
    record('Uptime', res.status === 200 ? 'PASS' : 'FAIL', 'Homepage responds 200', `${res.status} in ${ms} ms`);
    record('Uptime', ms < 800 ? 'PASS' : 'WARN', 'Homepage server response under 800 ms', `${ms} ms (${res.headers.get('x-vercel-cache') ?? 'no cache header'})`);
    return res;
  } catch (e) {
    record('Uptime', 'FAIL', 'Homepage responds 200', e.message);
    return null;
  }
}

const ALT_HOST = HOST.startsWith('www.') ? HOST.slice(4) : `www.${HOST}`;
const IS_PREVIEW = /\.vercel\.app$|localhost|^\d/.test(HOST);

async function checkHostRedirect() {
  if (IS_PREVIEW) return;
  try {
    const { res } = await get(`https://${ALT_HOST}/`);
    const loc = res.headers.get('location') ?? '';
    const ok = [301, 308].includes(res.status) && loc.startsWith(`https://${HOST}`);
    record('Uptime', ok ? 'PASS' : 'FAIL', `${ALT_HOST} redirects to ${HOST}`, `${res.status} -> ${loc || '(none)'}`);
  } catch (e) {
    record('Uptime', 'FAIL', `${ALT_HOST} redirects to ${HOST}`, e.message);
  }
}

function checkHeaders(res) {
  if (!res) return;
  for (const [name, valid] of Object.entries(EXPECTED_HEADERS)) {
    const v = res.headers.get(name);
    record('Headers', v && valid(v) ? 'PASS' : 'FAIL', name, v ?? 'missing');
  }
  for (const name of RECOMMENDED_HEADERS) {
    const v = res.headers.get(name) ?? res.headers.get(`${name}-report-only`);
    record('Headers', v ? 'PASS' : 'WARN', `${name} (recommended)`, v ? clip(v) : 'missing');
  }
  const hsts = res.headers.get('strict-transport-security') ?? '';
  record('Headers', /includesubdomains/i.test(hsts) ? 'PASS' : 'WARN', 'HSTS includeSubDomains (recommended)', hsts || 'missing');
  const powered = res.headers.get('x-powered-by');
  record('Headers', powered ? 'WARN' : 'PASS', 'No x-powered-by banner', powered ?? 'absent');
}

function certFor(host) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port: 443, servername: host, timeout: 10000 }, () => {
      const cert = socket.getPeerCertificate();
      const { authorized } = socket;
      const protocol = socket.getProtocol();
      socket.end();
      resolve({ cert, authorized, protocol });
    });
    socket.on('error', reject);
    socket.on('timeout', () => { socket.destroy(); reject(new Error('TLS timeout')); });
  });
}

async function checkTls() {
  const hosts = IS_PREVIEW ? [HOST] : [HOST, ALT_HOST];
  for (const host of hosts) {
    try {
      const { cert, authorized, protocol } = await certFor(host);
      const days = Math.floor((new Date(cert.valid_to) - Date.now()) / 86400000);
      record('SSL', authorized ? 'PASS' : 'FAIL', `${host} certificate trusted`, `issuer ${cert.issuer?.O ?? cert.issuer?.CN ?? '?'}, ${protocol}`);
      record('SSL', days >= 30 ? 'PASS' : days >= 7 ? 'WARN' : 'FAIL', `${host} certificate valid 30+ days`, `${days} days left (expires ${cert.valid_to})`);
    } catch (e) {
      record('SSL', 'FAIL', `${host} TLS handshake`, e.message);
    }
  }
  try {
    const { res } = await get(`http://${HOST}/`);
    const loc = res.headers.get('location') ?? '';
    record('SSL', [301, 308].includes(res.status) && loc.startsWith('https://') ? 'PASS' : 'FAIL', 'HTTP redirects to HTTPS', `${res.status} -> ${loc || '(none)'}`);
  } catch (e) {
    record('SSL', 'FAIL', 'HTTP redirects to HTTPS', e.message);
  }
}

async function checkProbes() {
  await pool(PROBES, async ({ path, expect, note }) => {
    try {
      let { res } = await get(`${BASE}${path}`);
      let loc = res.headers.get('location');
      // A trailing-slash redirect is not exposure; judge the response at path/
      let hop = '';
      if ([301, 308].includes(res.status) && pathOf(loc ?? '') === `${path}/`) {
        hop = `${res.status} -> ${pathOf(loc)} -> `;
        ({ res } = await get(`${BASE}${path}/`));
        loc = res.headers.get('location');
      }
      record('Exposure', expect.includes(res.status) ? 'PASS' : 'FAIL', path, `${hop}${res.status}${loc ? ` -> ${loc}` : ''}${note ? ` (${note})` : ''}`);
    } catch (e) {
      record('Exposure', 'FAIL', path, e.message);
    }
  });
}

// ---------------------------------------------------------------- sitemap crawl + on-page SEO, forms, CTAs

const locs = (xml) => [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1].replace(/&amp;/g, '&'));

async function sitemapUrls() {
  for (const path of SITEMAP_PATHS) {
    const { res } = await get(`${BASE}${path}`);
    if (res.status !== 200) continue;
    const xml = await res.text();
    if (!/<sitemapindex/i.test(xml)) return { source: path, children: [path], urls: [...new Set(locs(xml))] };
    const children = locs(xml);
    const urls = [];
    for (const child of children) {
      const { res: c } = await get(local(child));
      if (c.status !== 200) throw new Error(`${pathOf(child)} returned ${c.status}`);
      urls.push(...locs(await c.text()));
    }
    return { source: path, children, urls: [...new Set(urls)] };
  }
  throw new Error(`none of ${SITEMAP_PATHS.join(', ')} returned 200`);
}

const decode = (s) => s
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));
const textOf = (html) => decode(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const attr = (tag, name) => tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'))?.slice(2).find((v) => v !== undefined);

function analysePage(url, html) {
  const head = html.match(/<head[\s\S]*?<\/head>/i)?.[0] ?? '';
  const title = textOf(head.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
  const metaTags = [...head.matchAll(/<meta\b[^>]*>/gi)].map((m) => m[0]);
  const meta = (name) => attr(metaTags.find((t) => new RegExp(`name\\s*=\\s*["']?${name}["'\\s>]`, 'i').test(t)) ?? '', 'content') ?? '';
  const canonical = attr(head.match(/<link\b[^>]*rel\s*=\s*["']?canonical[^>]*>/i)?.[0] ?? '', 'href') ?? '';
  const body = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ');
  const h1s = [...body.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)].map((m) => textOf(m[1]));
  const visible = textOf((body.match(/<body[\s\S]*<\/body>/i)?.[0] ?? body).replace(/<svg[\s\S]*?<\/svg>/gi, ' '));
  const links = [...body.matchAll(/<a\b[^>]*\shref\s*=\s*("([^"]*)"|'([^']*)')/gi)].map((m) => m[2] ?? m[3]);
  const assets = [...html.matchAll(/<(?:img|script|source)\b[^>]*\ssrc\s*=\s*("([^"]*)"|'([^']*)')|<link\b[^>]*rel\s*=\s*["']?stylesheet[^>]*href\s*=\s*("([^"]*)"|'([^']*)')/gi)]
    .map((m) => m[2] ?? m[3] ?? m[5] ?? m[6]).filter(Boolean);
  const imgs = [...body.matchAll(/<img\b[^>]*>/gi)].map((m) => m[0]);
  return {
    url, title, canonical, h1s, links, assets,
    description: meta('description'),
    robots: meta('robots'),
    viewport: meta('viewport'),
    ratio: visible.length / Math.max(html.length, 1),
    // A bare `alt` is the same as alt="" (decorative), which is how Astro writes an empty alt
    imgNoAlt: imgs.filter((t) => !/\salt(\s|=|\/?>)/i.test(t)).map((t) => attr(t, 'src') ?? '?'),
    imgNoSize: imgs.filter((t) => !attr(t, 'width') || !attr(t, 'height')).map((t) => attr(t, 'src') ?? '?'),
    mixed: assets.filter((a) => a.startsWith('http://')),
    tels: links.filter((h) => /^tel:/i.test(h)).map((h) => h.replace(/[^\d+:a-z]/gi, '').toLowerCase()),
    hasForm: /<form\b/i.test(body),
  };
}

const internal = (href, from) => {
  if (!href || /^(#|mailto:|tel:|sms:|javascript:|data:)/i.test(href)) return null;
  try {
    const u = new URL(decode(href), from);
    if (u.host !== HOST && u.host !== ALT_HOST && u.host !== new URL(DEFAULT_BASE).host) return null;
    return u.pathname + u.search;
  } catch { return null; }
};

async function fetchPage(u) {
  try {
    const { res, ms } = await get(local(u));
    const page = { u, status: res.status, ms, location: res.headers.get('location') };
    if (res.status === 200 && /html/.test(res.headers.get('content-type') ?? '')) Object.assign(page, analysePage(u, await res.text()));
    else await res.body?.cancel();
    return page;
  } catch (e) {
    return { u, status: 0, ms: 0, error: e.message };
  }
}

async function checkSitemaps() {
  let source, children, urls;
  try {
    ({ source, children, urls } = await sitemapUrls());
  } catch (e) {
    if (!(e instanceof Challenged)) record('Sitemap', 'FAIL', 'Sitemap readable', e.message);
    return;
  }
  record('Sitemap', urls.length > 0 ? 'PASS' : 'FAIL', 'Sitemap readable', `${source}: ${children.length} sitemap file(s), ${urls.length} URLs`);
  const offHost = urls.filter((u) => new URL(u).host !== new URL(DEFAULT_BASE).host);
  record('Sitemap', offHost.length ? 'FAIL' : 'PASS', 'Every sitemap URL uses the canonical host', offHost.length ? listSome(offHost) : `all on ${new URL(DEFAULT_BASE).host}`);

  const pages = await pool(urls, fetchPage);
  if (challenged) return;

  const bad = pages.filter((p) => p.status !== 200);
  record('Sitemap', bad.length ? 'FAIL' : 'PASS', 'Every sitemap URL returns 200', `${urls.length - bad.length}/${urls.length} OK`);
  for (const b of bad) record('Sitemap', 'FAIL', pathOf(b.u), `${b.status}${b.location ? ` -> ${b.location}` : ''}${b.error ? ` ${b.error}` : ''}`);
  const ok = pages.filter((p) => p.status === 200 && p.title !== undefined);

  const notCanonical = ok.filter((p) => p.canonical && p.canonical.replace(/\/$/, '') !== p.u.replace(/\/$/, ''));
  record('Sitemap', notCanonical.length ? 'FAIL' : 'PASS', 'Sitemap URLs are their own canonical', notCanonical.length ? listSome(notCanonical.map((p) => `${pathOf(p.u)} -> ${p.canonical}`)) : `${ok.length} pages`);
  const noindex = ok.filter((p) => /noindex/i.test(p.robots));
  record('Sitemap', noindex.length ? 'FAIL' : 'PASS', 'No noindex pages in the sitemap', noindex.length ? listSome(noindex.map((p) => pathOf(p.u))) : 'none');
  const slow = pages.filter((p) => p.status === 200 && p.ms > SLOW_MS);
  if (slow.length) record('Sitemap', 'WARN', `Pages slower than ${SLOW_MS / 1000} s to respond`, listSome(slow.map((p) => `${pathOf(p.u)} ${p.ms}ms`)));

  const onPage = [
    ['FAIL', 'Missing <title>', (p) => !p.title],
    ['WARN', `Title longer than ${TITLE_MAX} characters`, (p) => p.title.length > TITLE_MAX, (p) => `${pathOf(p.u)} (${p.title.length})`],
    ['WARN', 'Missing meta description', (p) => !p.description],
    ['WARN', 'Missing canonical', (p) => !p.canonical],
    ['FAIL', 'Missing H1', (p) => p.h1s.length === 0],
    ['WARN', 'More than one H1', (p) => p.h1s.length > 1, (p) => `${pathOf(p.u)} (${p.h1s.length})`],
    ['WARN', 'H1 identical to the title', (p) => p.h1s.some((h) => h.toLowerCase() === p.title.toLowerCase())],
    ['WARN', `Text-to-HTML ratio under ${TEXT_RATIO_MIN * 100}%`, (p) => p.ratio < TEXT_RATIO_MIN, (p) => `${pathOf(p.u)} (${(p.ratio * 100).toFixed(1)}%)`],
  ];
  for (const [failStatus, check, test, show = (p) => pathOf(p.u)] of onPage) {
    const hits = ok.filter(test);
    record('On-page SEO', hits.length ? failStatus : 'PASS', check, hits.length ? `${hits.length} page(s): ${listSome(hits.map(show))}` : `0 of ${ok.length} pages`);
  }
  const dupes = (key) => Object.entries(ok.reduce((g, p) => (p[key] && (g[p[key].toLowerCase()] ??= []).push(p), g), {})).filter(([, ps]) => ps.length > 1);
  for (const [key, label] of [['title', 'Duplicate titles'], ['description', 'Duplicate meta descriptions']]) {
    const d = dupes(key);
    record('On-page SEO', d.length ? 'WARN' : 'PASS', label, d.length ? listSome(d.map(([, ps]) => ps.map((p) => pathOf(p.u)).join(' = '))) : 'none');
  }

  // Responsive and layout-stability basics, readable from the HTML
  const layout = [
    ['FAIL', 'Viewport meta tag (mobile layout)', (p) => !/width\s*=\s*device-width/i.test(p.viewport), (p) => pathOf(p.u)],
    ['WARN', 'Images without width/height (layout shift risk)', (p) => p.imgNoSize.length > 0, (p) => `${pathOf(p.u)} (${listSome(p.imgNoSize.map(pathOf), 3)})`],
    ['WARN', 'Images without alt attribute', (p) => p.imgNoAlt.length > 0, (p) => `${pathOf(p.u)} (${listSome(p.imgNoAlt.map(pathOf), 3)})`],
    ['FAIL', 'Mixed content (http:// assets on an https page)', (p) => p.mixed.length > 0, (p) => `${pathOf(p.u)} (${listSome(p.mixed, 3)})`],
  ];
  for (const [failStatus, check, test, show] of layout) {
    const hits = ok.filter(test);
    record('Responsive and layout', hits.length ? failStatus : 'PASS', check, hits.length ? `${hits.length} page(s): ${listSome(hits.map(show), 8)}` : `0 of ${ok.length} pages`);
  }

  await checkFormsAndCtas(ok);
  await checkInternalLinks(ok, new Set(urls.map(pathOf)));
}

async function checkFormsAndCtas(pages) {
  const noPhone = pages.filter((p) => !p.tels.includes(PHONE_HREF));
  record('Forms and CTAs', noPhone.length ? 'FAIL' : 'PASS', `Every page has a call link to ${PHONE_HREF}`, noPhone.length ? listSome(noPhone.map((p) => pathOf(p.u))) : `${pages.length} pages`);
  const wrong = pages.flatMap((p) => p.tels.filter((t) => t !== PHONE_HREF && !OTHER_TEL_OK.includes(t)).map((t) => `${pathOf(p.u)} (${t})`));
  record('Forms and CTAs', wrong.length ? 'FAIL' : 'PASS', 'No outdated or unknown phone numbers in call links', wrong.length ? listSome([...new Set(wrong)]) : 'none');

  for (const path of FORM_PAGES) {
    const page = pages.find((p) => pathOf(p.u) === path) ?? (await fetchPage(`${BASE}${path}`));
    if (challenged) return;
    record('Forms and CTAs', page.hasForm ? 'PASS' : 'FAIL', `${path} renders the lead form`, page.hasForm ? '<form> present' : `no <form> (status ${page.status})`);
  }
  try {
    const { res } = await get(`${BASE}${LEAD_ENDPOINT}`);
    await res.body?.cancel();
    record('Forms and CTAs', res.status === 405 ? 'PASS' : 'FAIL', `${LEAD_ENDPOINT} function is up`, `GET answered ${res.status} (expected 405: POST only). Submit a real test lead by hand to confirm CTM receives it.`);
  } catch (e) {
    if (!(e instanceof Challenged)) record('Forms and CTAs', 'FAIL', `${LEAD_ENDPOINT} function is up`, e.message);
  }
}

async function checkInternalLinks(pages, known) {
  const linkedFrom = new Map();
  for (const p of pages) {
    const targets = [...p.links, ...(CHECK_ASSETS ? p.assets : [])].map((h) => internal(h, p.u)).filter(Boolean);
    for (const t of new Set(targets)) {
      if (!linkedFrom.has(t)) linkedFrom.set(t, []);
      linkedFrom.get(t).push(pathOf(p.u));
    }
  }
  const unknown = [...linkedFrom.keys()].filter((t) => !known.has(t.split('#')[0]));
  const checked = await pool(unknown, async (t) => {
    try {
      let { res } = await get(`${BASE}${t}`, { method: 'HEAD' });
      if (res.status === 405) ({ res } = await get(`${BASE}${t}`));
      return { t, status: res.status, location: res.headers.get('location') };
    } catch (e) {
      return { t, status: 0, error: e.message };
    }
  });
  if (challenged) return;
  const broken = checked.filter((c) => c.status === 0 || c.status >= 400);
  const redirected = checked.filter((c) => c.status >= 300 && c.status < 400);
  record('Internal links', broken.length ? 'FAIL' : 'PASS', 'No broken internal links', `${linkedFrom.size} unique internal targets, ${broken.length} broken${CHECK_ASSETS ? ' (pages and assets)' : ' (pages only, add --assets for images)'}`);
  for (const b of broken) {
    const from = linkedFrom.get(b.t);
    record('Internal links', 'FAIL', b.t, `${b.status || b.error}, linked from ${from.length} page(s): ${listSome(from, 5)}`);
  }
  record('Internal links', redirected.length ? 'WARN' : 'PASS', 'Internal links point straight at the final URL', redirected.length
    ? listSome(redirected.map((r) => `${r.t} -> ${pathOf(r.location ?? '')} (from ${linkedFrom.get(r.t).length} page(s))`), 10)
    : 'no internal links go through a redirect');
}

// ---------------------------------------------------------------- legacy redirects

function loadRedirects() {
  for (const file of REDIRECT_SOURCES) {
    if (!existsSync(file)) continue;
    const raw = readFileSync(file, 'utf8');
    if (file.endsWith('_redirects')) {
      const rows = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
        .map((l) => l.split(/\s+/)).filter(([s, d, code]) => s && d && !s.includes('*') && /^30[178]$/.test(code ?? '301'));
      return { file, rows: rows.map(([s, d]) => [s, d]) };
    }
    const json = JSON.parse(raw);
    if (Array.isArray(json.redirects)) return { file, rows: json.redirects.filter((r) => !/[:(*]/.test(r.source)).map((r) => [r.source, r.destination]) };
    if (Array.isArray(json.routes)) {
      const rows = json.routes
        .filter((r) => [301, 308].includes(r.status) && r.headers?.Location)
        .map((r) => [r.src.replace(/^\^/, '').replace(/\/\?\$$|\$$/, '/').replace(/\\(.)/g, '$1'), r.headers.Location])
        .filter(([s]) => !/[()[\]*+?|]/.test(s));
      return { file, rows };
    }
  }
  return null;
}

async function checkRedirectSample() {
  const map = loadRedirects();
  if (!map) {
    record('Redirects', 'WARN', 'Legacy redirect sample', `none of ${REDIRECT_SOURCES.join(', ')} found; run from the repo root (or build first)`);
    return;
  }
  const { file, rows } = map;
  const sample = [];
  const step = Math.max(1, Math.floor(rows.length / REDIRECT_SAMPLE));
  for (let i = 0; i < rows.length && sample.length < REDIRECT_SAMPLE; i += step) sample.push(rows[i]);
  const outcomes = await pool(sample, async ([source, destination]) => {
    try {
      const { res } = await get(`${BASE}${source}`);
      const loc = res.headers.get('location') ?? '';
      const got = new URL(loc || '/', BASE);
      const want = new URL(destination, `${BASE}/`);
      const ok = [301, 308].includes(res.status) && got.host === want.host && got.pathname === want.pathname;
      return { source, destination, ok, got: `${res.status} -> ${loc || '(none)'}` };
    } catch (e) {
      return { source, destination, ok: false, got: e.message };
    }
  });
  if (challenged) return;
  const bad = outcomes.filter((o) => !o.ok);
  record('Redirects', bad.length ? 'FAIL' : 'PASS', `Legacy redirects (sample of ${outcomes.length} from ${rows.length})`, `${outcomes.length - bad.length}/${outcomes.length} OK, source ${file}`);
  for (const b of bad) record('Redirects', 'FAIL', b.source, `expected ${b.destination}, got ${b.got}`);
}

// ---------------------------------------------------------------- dependencies (the "plugins" of a static site), framework, backups

const major = (v) => Number(String(v).replace(/^[^\d]*/, '').split('.')[0]);
const satisfiesMin = (have, range) => {
  const want = String(range).match(/(\d+)\.(\d+)\.(\d+)/);
  if (!want) return true;
  const h = have.replace(/^v/, '').split('.').map(Number);
  const w = want.slice(1).map(Number);
  for (let i = 0; i < 3; i++) if (h[i] !== w[i]) return h[i] > w[i];
  return true;
};

function checkDependencies() {
  if (!existsSync('package.json')) {
    record('Dependencies', 'WARN', 'package.json', 'not found; run from the repo root');
    return;
  }
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  record('Dependencies', 'PASS', 'Installed packages reviewed', `${Object.keys(deps).length} direct packages: ${Object.entries(deps).map(([n, v]) => `${n} ${v}`).join(', ')}`);

  const audit = run('npm', ['audit', '--json'], 120000);
  try {
    const v = JSON.parse(audit.stdout).metadata.vulnerabilities;
    const names = Object.entries(JSON.parse(audit.stdout).vulnerabilities ?? {}).map(([n, x]) => `${n} (${x.severity}${x.fixAvailable ? ', fix available' : ''})`);
    const status = v.critical + v.high > 0 ? 'FAIL' : v.moderate + v.low > 0 ? 'WARN' : 'PASS';
    record('Dependencies', status, 'npm audit: zero critical and high', `${v.critical} critical, ${v.high} high, ${v.moderate} moderate, ${v.low} low${names.length ? `: ${listSome(names, 10)}` : ''}`);
  } catch {
    record('Dependencies', 'WARN', 'npm audit: zero critical and high', `could not run npm audit (${clip((audit.stderr || audit.error?.message || 'no output').trim(), 160)})`);
  }

  const outdated = run('npm', ['outdated', '--json'], 120000);
  try {
    const list = Object.entries(JSON.parse(outdated.stdout || '{}'));
    const inRange = list.filter(([, o]) => o.current && o.wanted && o.current !== o.wanted);
    const majors = list.filter(([, o]) => o.current && o.latest && major(o.latest) > major(o.current));
    record('Dependencies', inRange.length ? 'WARN' : 'PASS', 'Updates available within the allowed range', inRange.length
      ? listSome(inRange.map(([n, o]) => `${n} ${o.current} -> ${o.wanted}`)) : 'all packages at their wanted version');
    record('Dependencies', majors.length ? 'WARN' : 'PASS', 'Major versions behind (own ClickUp task, never during the review)', majors.length
      ? listSome(majors.map(([n, o]) => `${n} ${o.current} -> ${o.latest}`)) : 'none');
  } catch {
    record('Dependencies', 'WARN', 'npm outdated', `could not run npm outdated (${clip((outdated.stderr || 'no output').trim(), 160)})`);
  }

  const astroPkg = 'node_modules/astro/package.json';
  const astro = existsSync(astroPkg) ? JSON.parse(readFileSync(astroPkg, 'utf8')).version : null;
  record('Framework', astro ? 'PASS' : 'WARN', 'Astro version (the site has no CMS or PHP)', astro ? `astro ${astro} installed, ${deps.astro} in package.json` : 'node_modules missing: run npm ci');
  const engine = pkg.engines?.node;
  if (engine) {
    const ok = satisfiesMin(process.version, engine);
    record('Framework', ok ? 'PASS' : 'WARN', `Local Node meets engines.node (${engine})`, ok
      ? `${process.version}` : `${process.version}: this machine cannot run npm run build; Vercel builds on its own Node. Install Node 22 to test builds locally.`);
  }
}

function checkBackups() {
  const git = (...a) => spawnSync('git', a, { encoding: 'utf8' });
  const remote = git('remote', 'get-url', 'origin').stdout.trim();
  if (!remote) {
    record('Backups', 'FAIL', 'Source is in git with a remote', 'no origin remote');
    return;
  }
  git('fetch', '--quiet', 'origin');
  const head = git('log', '-1', '--format=%h %cs %s', 'origin/main').stdout.trim();
  const days = Math.floor((Date.now() - Number(git('log', '-1', '--format=%ct', 'origin/main').stdout.trim()) * 1000) / 86400000);
  record('Backups', 'PASS', 'Source is in git with a remote (no database or uploads to back up)', `${remote.replace(/\/\/[^@]+@/, '//')}, origin/main ${head} (${days} days ago)`);
  const dirty = git('status', '--porcelain').stdout.trim().split('\n').filter(Boolean).length;
  const ahead = Number(git('rev-list', '--count', '@{u}..HEAD').stdout.trim() || 0);
  record('Backups', dirty || ahead ? 'WARN' : 'PASS', 'Local work is pushed', dirty || ahead ? `${dirty} uncommitted file(s), ${ahead} unpushed commit(s) on ${git('branch', '--show-current').stdout.trim()}` : 'clean and pushed');
}

// ---------------------------------------------------------------- PageSpeed / Core Web Vitals

// Field (CrUX) p75 thresholds, from web.dev
const CWV = {
  LARGEST_CONTENTFUL_PAINT_MS: { label: 'LCP', good: 2500, poor: 4000, fmt: (v) => `${(v / 1000).toFixed(1)}s` },
  INTERACTION_TO_NEXT_PAINT: { label: 'INP', good: 200, poor: 500, fmt: (v) => `${v}ms` },
  CUMULATIVE_LAYOUT_SHIFT_SCORE: { label: 'CLS', good: 10, poor: 25, fmt: (v) => (v / 100).toFixed(2) },
};
// Lab thresholds. TBT stands in for INP, which a lab run cannot measure.
const LAB = {
  'largest-contentful-paint': { label: 'LCP', good: 2500, poor: 4000 },
  'cumulative-layout-shift': { label: 'CLS', good: 0.1, poor: 0.25 },
  'total-blocking-time': { label: 'TBT', good: 200, poor: 600 },
  'first-contentful-paint': { label: 'FCP', good: 1800, poor: 3000 },
};
const rate = (v, { good, poor }) => (v <= good ? 'good' : v <= poor ? 'needs work' : 'poor');
const ALL_CATEGORIES = { performance: 'Perf', accessibility: 'A11y', 'best-practices': 'Best pr.', seo: 'SEO' };
const PICKED = opt('--categories', null)?.split(',').map((c) => c.trim());
const CATEGORIES = Object.fromEntries(Object.entries(ALL_CATEGORIES).filter(([k]) => !PICKED || PICKED.includes(k)));

class NoQuota extends Error {
  constructor() { super('PageSpeed API has no anonymous quota from this network'); }
}

async function psi(path, strategy) {
  const q = new URLSearchParams({ url: `${BASE}${path}`, strategy });
  for (const c of Object.keys(CATEGORIES)) q.append('category', c);
  if (process.env.PSI_API_KEY) q.set('key', process.env.PSI_API_KEY);
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${q}`, { signal: AbortSignal.timeout(120000) }).catch((e) => ({ ok: false, status: 599, text: async () => e.message }));
    if (res.ok) return res.json();
    const body = await res.text();
    if (res.status === 429 && (/"quota_limit_value":\s*"0"/.test(body) || !process.env.PSI_API_KEY)) throw new NoQuota();
    if (res.status !== 429 && res.status < 500) throw new Error(`PSI ${res.status}: ${body.slice(0, 200)}`);
    await sleep(5000 * (attempt + 1));
  }
  throw new Error('PSI kept failing (rate limited? set PSI_API_KEY)');
}

// Lighthouse 13 needs Node 22.19+; 12 runs on Node 18.20+. Same scoring and throttling as PageSpeed mobile/desktop.
const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
const LIGHTHOUSE = nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 19) ? 'lighthouse@13' : 'lighthouse@12';

function localLighthouse(path, strategy) {
  const file = join(tmpdir(), `site-health-${process.pid}-${Date.now()}.json`);
  const a = ['-y', LIGHTHOUSE, `${BASE}${path}`, '--output=json', `--output-path=${file}`, '--quiet',
    `--only-categories=${Object.keys(CATEGORIES).join(',')}`, '--chrome-flags=--headless=new', '--max-wait-for-load=60000'];
  if (strategy === 'desktop') a.push('--preset=desktop');
  const r = run('npx', a, 240000);
  // On Windows Lighthouse often exits non-zero after writing the report (EPERM deleting its Chrome profile); the file decides.
  if (!existsSync(file)) throw new Error(`local Lighthouse failed: ${clip((r.stderr || r.error?.message || 'no output').trim().split('\n').pop(), 200)}`);
  const lhr = JSON.parse(readFileSync(file, 'utf8'));
  unlinkSync(file);
  if (lhr.runtimeError?.code && lhr.runtimeError.code !== 'NO_ERROR') throw new Error(`Lighthouse: ${lhr.runtimeError.message}`);
  return { lighthouseResult: lhr };
}

function failingAudits(lhr, category) {
  return (lhr.categories[category]?.auditRefs ?? [])
    .filter((ref) => ref.weight > 0)
    .map((ref) => lhr.audits[ref.id])
    .filter((a) => a && a.score !== null && a.score < 0.9 && a.scoreDisplayMode !== 'informative' && a.scoreDisplayMode !== 'notApplicable')
    .map((a) => a.title);
}

function opportunities(lhr) {
  return Object.values(lhr.audits)
    .map((a) => ({ a, savings: a.details?.overallSavingsMs ?? Math.max(0, ...Object.values(a.metricSavings ?? {}).map((v) => (v < 1 ? 0 : v))) }))
    .filter(({ a, savings }) => a.score !== null && a.score < 0.9 && savings >= 100)
    .sort((x, y) => y.savings - x.savings)
    .slice(0, 4)
    .map(({ a, savings }) => `${a.title} (~${Math.round(savings)}ms)${a.displayValue ? `: ${a.displayValue}` : ''}`);
}

// First DOM node an audit points at (LCP element, layout-shift culprit), as an HTML snippet
const findNode = (x) => {
  if (!x || typeof x !== 'object') return null;
  if (x.type === 'node' && x.snippet) return x;
  for (const v of Object.values(x)) {
    const n = findNode(v);
    if (n) return n;
  }
  return null;
};

function diagnostics(lhr) {
  const a = lhr.audits;
  const lcp = findNode(a['largest-contentful-paint-element']?.details ?? a['lcp-discovery-insight']?.details);
  const cls = findNode(a['layout-shifts']?.details ?? a['layout-shift-elements']?.details ?? a['cls-culprits-insight']?.details);
  const thirdParty = (a['third-party-summary']?.details?.items ?? [])
    .filter((i) => (i.blockingTime ?? 0) >= 50)
    .sort((x, y) => y.blockingTime - x.blockingTime)
    .slice(0, 3)
    .map((i) => `${i.entity?.text ?? i.entity ?? '?'} ${Math.round(i.blockingTime)}ms`);
  const consoleErrors = (a['errors-in-console']?.details?.items ?? []).map((i) => `${i.source ?? 'error'}: ${clip(String(i.description ?? ''), 160)}${i.sourceLocation?.url ? ` (${clip(i.sourceLocation.url, 80)})` : ''}`);
  return {
    lcpElement: lcp ? clip(lcp.snippet, 120) : null,
    clsCulprit: cls ? clip(cls.snippet, 120) : null,
    thirdParty,
    consoleErrors,
  };
}

const psiRows = [];
let engineNote = '';

async function checkPageSpeed() {
  let engine = flag('--lighthouse') || !process.env.PSI_API_KEY ? 'local' : 'psi';
  if (engine === 'local' && challenged) {
    record('PageSpeed', 'WARN', 'PageSpeed skipped', 'the Vercel firewall challenged this IP, so a local Lighthouse run would measure the challenge page');
    return;
  }
  const jobs = PSI_PAGES.flatMap((p) => DEVICES.map((s) => [p, s]));
  let i = 0;
  const worker = async () => {
    while (i < jobs.length) {
      const [path, strategy] = jobs[i++];
      try {
        let data;
        try {
          data = engine === 'psi' ? await psi(path, strategy) : localLighthouse(path, strategy);
        } catch (e) {
          if (!(e instanceof NoQuota)) throw e;
          engine = 'local';
          data = localLighthouse(path, strategy);
        }
        const lhr = data.lighthouseResult;
        if (!engineNote) {
          engineNote = engine === 'psi'
            ? `PageSpeed Insights API (Lighthouse ${lhr.lighthouseVersion}, Google's servers).`
            : `Local Lighthouse ${lhr.lighthouseVersion} in Chrome ${lhr.environment?.hostUserAgent?.match(/Chrome\/([\d]+)/)?.[1] ?? '?'} on this machine `
              + `(CPU benchmark ${Math.round(lhr.environment?.benchmarkIndex ?? 0)}), same simulated throttling as PageSpeed. `
              + 'Set PSI_API_KEY to also get real-user (CrUX) data.';
        }
        const scores = Object.fromEntries(Object.keys(CATEGORIES).map((k) => [k, Math.round((lhr.categories[k]?.score ?? 0) * 100)]));
        const lab = Object.fromEntries(Object.entries(LAB).map(([id, t]) => {
          const a = lhr.audits[id];
          return [t.label, { value: a?.displayValue ?? '?', rating: a?.numericValue !== undefined ? rate(a.numericValue, t) : '?' }];
        }));
        const field = data.loadingExperience?.metrics ?? {};
        const fieldParts = Object.entries(CWV).map(([k, m]) => {
          const p75 = field[k]?.percentile;
          return p75 === undefined ? `${m.label} n/a` : `${m.label} ${m.fmt(p75)}`;
        });
        const fieldVerdict = data.loadingExperience?.overall_category ?? 'NO_DATA';
        const failing = Object.fromEntries(Object.keys(CATEGORIES).filter((k) => k !== 'performance').map((k) => [k, failingAudits(lhr, k)]));
        const diag = diagnostics(lhr);
        psiRows.push({
          path, strategy, scores, lab, failing, ...diag,
          field: engine === 'local' ? 'n/a (local run)' : fieldVerdict === 'NO_DATA' ? 'no field data' : `${fieldVerdict}: ${fieldParts.join(', ')}`,
          opportunities: opportunities(lhr),
        });

        const low = Object.entries(scores).filter(([, v]) => v < PSI_MIN_SCORE);
        record('PageSpeed', low.length === 0 ? 'PASS' : low.some(([, v]) => v < PSI_MIN_SCORE - 20) ? 'FAIL' : 'WARN',
          `${path} (${strategy}) all scores >= ${PSI_MIN_SCORE}`,
          Object.entries(scores).map(([k, v]) => `${CATEGORIES[k]} ${v}`).join(', '));
        const poorLab = Object.entries(lab).filter(([, m]) => m.rating === 'poor');
        if (poorLab.length) record('PageSpeed', 'FAIL', `${path} (${strategy}) lab Core Web Vitals`, poorLab.map(([k, m]) => `${k} ${m.value} poor`).join(', '));
        if (fieldVerdict === 'SLOW') record('PageSpeed', 'FAIL', `${path} (${strategy}) real-user Core Web Vitals`, fieldParts.join(', '));
        if (strategy === DEVICES[0]) {
          record('Console errors', diag.consoleErrors.length ? 'WARN' : 'PASS', `${path} browser console`, diag.consoleErrors.length ? diag.consoleErrors.join(' / ') : 'no errors logged');
        }
        console.error(`  ${path} (${strategy}): ${Object.entries(scores).map(([k, v]) => `${CATEGORIES[k]} ${v}`).join(', ')}`);
      } catch (e) {
        record('PageSpeed', 'WARN', `${path} (${strategy})`, e.message);
      }
    }
  };
  // PageSpeed's API takes two at a time; local Lighthouse shares one machine, so it runs one by one
  await Promise.all((engine === 'psi' ? [0, 1] : [0]).map(worker));
  if (engine !== 'psi') return;
  const origin = await psi('/', 'mobile').catch(() => null);
  const om = origin?.originLoadingExperience;
  if (om?.metrics) {
    const parts = Object.entries(CWV).map(([k, m]) => {
      const p75 = om.metrics[k]?.percentile;
      return p75 === undefined ? `${m.label} n/a` : `${m.label} ${m.fmt(p75)}`;
    });
    record('PageSpeed', om.overall_category === 'SLOW' ? 'FAIL' : 'PASS', 'Whole-site real-user Core Web Vitals (mobile, 28 days)', `${om.overall_category}: ${parts.join(', ')}`);
  } else {
    record('PageSpeed', 'WARN', 'Whole-site real-user Core Web Vitals', 'No CrUX field data (not enough Chrome traffic on this origin yet)');
  }
}

// ---------------------------------------------------------------- ClickUp checklist ("Website Updates & Optimization")

// Each item maps to report sections; the worst result in them is the item's status. `manual` = what a person still does.
const CHECKLIST = [
  ['Confirm a recent full-site backup exists (files + database) and verify restore access', ['Backups'], 'No database: git + Vercel deployments are the backup. Confirm Vercel shows the previous production deployment with Instant Rollback.'],
  ['Confirm automated backups are active and completing successfully', ['Backups'], 'Every push is a versioned copy on GitHub; every deploy is kept in Vercel → Deployments.'],
  ['Review installed plugins and remove or flag unused, deprecated, or risky plugins', ['Dependencies'], 'Static site: npm packages are the plugins.'],
  ['Update plugins carefully (one at a time), reviewing changelogs and testing after each update', ['Dependencies'], 'In-range updates one at a time, build and preview after each; major versions get their own task.'],
  ['Verify CMS core and PHP version compatibility and overall platform stability', ['Framework', 'Uptime'], 'No CMS or PHP: Astro + Node on Vercel.'],
  ['Review Core Web Vitals for top money pages (mobile and desktop)', ['PageSpeed'], 'Also check Search Console → Core Web Vitals.'],
  ['Identify and address obvious LCP, CLS, or interaction issues where low risk', ['PageSpeed', 'Responsive and layout'], 'See "What is holding scores back".'],
  ['Review homepage and top money pages on mobile for layout, CTA, and usability issues', ['PageSpeed|\\(mobile\\)', 'Forms and CTAs'], 'Lighthouse mobile covers tap targets, font sizes and viewport; still scroll each page on a phone.'],
  ['Review homepage and top money pages on desktop for visual or functional issues', ['PageSpeed|\\(desktop\\)'], 'Lighthouse desktop run; visual check by hand.'],
  ['Check responsiveness across key breakpoints (mobile, tablet, desktop)', ['Responsive and layout'], 'Viewport and image sizing are automated; check 375 / 768 / 1280 px in DevTools by hand.'],
  ['Test primary CTAs, forms, navigation, and key user paths', ['Forms and CTAs', 'Internal links'], 'Submit one test lead and tap the header phone number on a phone.'],
  ['Check for console errors, broken elements, or obvious script conflicts', ['Console errors', 'Internal links'], 'Console errors come from the Lighthouse run of each key page.'],
  ['Confirm SSL, security plugins, and basic site security health', ['SSL', 'Headers', 'Exposure'], 'Also securityheaders.com grade.'],
  ['Document issues found and fixes completed during the sweep', [], 'This report plus docs/sop/reviews/YYYY-MM.md.'],
  ['Decide what to prioritize next and notify the PM of items requiring follow-up tasks', [], 'Follow-up table in the review file; post the summary on the ClickUp task.'],
];

function checklistRows() {
  const rank = { FAIL: 3, WARN: 2, PASS: 1 };
  // A source is a section name, optionally "Section|regex" to keep only the checks whose name matches
  const matches = (r, source) => {
    const [section, pattern] = source.split('|');
    return r.section === section && (!pattern || new RegExp(pattern).test(r.check));
  };
  return CHECKLIST.map(([item, sources, manual], n) => {
    const sections = [...new Set(sources.map((s) => s.split('|')[0]))];
    const hits = results.filter((r) => sources.some((s) => matches(r, s)));
    const status = !sections.length ? 'MANUAL' : !hits.length ? 'NOT RUN' : hits.reduce((w, r) => (rank[r.status] > rank[w] ? r.status : w), 'PASS');
    const counts = ['FAIL', 'WARN'].map((s) => [s, hits.filter((r) => r.status === s).length]).filter(([, c]) => c).map(([s, c]) => `${c} ${s}`);
    return [String(n + 1), item, status, `${counts.length ? `${counts.join(', ')} in ${sections.join(' / ')}. ` : hits.length ? `${hits.length} checks pass. ` : ''}${manual}`];
  });
}

// ---------------------------------------------------------------- report

function buildReport() {
  const counts = results.reduce((c, r) => ({ ...c, [r.status]: (c[r.status] ?? 0) + 1 }), {});
  const blocks = [];
  if (psiRows.length) {
    psiRows.sort((a, b) => PSI_PAGES.indexOf(a.path) - PSI_PAGES.indexOf(b.path) || b.strategy.localeCompare(a.strategy));
    const below = psiRows.filter((r) => Object.values(r.scores).some((v) => v < PSI_MIN_SCORE));
    const mins = Object.fromEntries(Object.keys(CATEGORIES).map((k) => [k, Math.min(...psiRows.map((r) => r.scores[k]))]));
    blocks.push({
      heading: 'Core Web Vitals and PageSpeed summary',
      text: `${psiRows.length} runs (${new Set(psiRows.map((r) => r.path)).size} pages x ${DEVICES.join('/')}). Target: every score ${PSI_MIN_SCORE}+. `
        + `${below.length ? `${below.length} run(s) below target: ${below.map((r) => `${r.path} (${r.strategy})`).join(', ')}.` : 'All runs meet the target.'} `
        + `Lowest scores: ${Object.entries(mins).map(([k, v]) => `${CATEGORIES[k]} ${v}`).join(', ')}. Engine: ${engineNote}`,
      table: {
        cols: ['Page', 'Device', ...Object.values(CATEGORIES), 'LCP', 'CLS', 'TBT', 'FCP', 'Real users (p75)'],
        rows: psiRows.map((r) => [r.path, r.strategy, ...Object.values(r.scores).map(String),
          ...['LCP', 'CLS', 'TBT', 'FCP'].map((k) => `${r.lab[k].value} (${r.lab[k].rating})`), r.field]),
      },
    });
    const notes = psiRows.flatMap((r) => {
      const items = [
        ...r.opportunities,
        ...Object.entries(r.failing).flatMap(([k, list]) => list.map((t) => `${CATEGORIES[k]}: ${t}`)),
        ...(r.thirdParty.length ? [`third-party blocking: ${r.thirdParty.join(', ')}`] : []),
        ...(r.lab.LCP.rating !== 'good' && r.lcpElement ? [`LCP element: ${r.lcpElement}`] : []),
        ...(r.lab.CLS.rating !== 'good' && r.clsCulprit ? [`CLS culprit: ${r.clsCulprit}`] : []),
      ];
      return items.length ? [`${r.path} (${r.strategy}): ${items.join('; ')}`] : [];
    });
    if (notes.length) blocks.push({ heading: 'What is holding scores back', list: notes });
  }
  if (!PSI_ONLY) {
    blocks.push({
      heading: 'ClickUp checklist: Website Updates & Optimization',
      text: 'Status is the worst automated result for that item. MANUAL items and the notes column are what a person still does.',
      table: { cols: ['#', 'Checklist item', 'Status', 'Evidence / still to do'], rows: checklistRows() },
    });
  }
  for (const section of [...new Set(results.map((r) => r.section))]) {
    blocks.push({
      heading: section,
      table: { cols: ['Result', 'Check', 'Detail'], rows: results.filter((x) => x.section === section).map((r) => [r.status, r.check, String(r.detail)]) },
    });
  }
  return {
    title: `Site health: ${SITE_NAME} (${HOST})`,
    summary: `Run ${new Date().toISOString()} | ${counts.PASS ?? 0} pass, ${counts.WARN ?? 0} warn, ${counts.FAIL ?? 0} fail`,
    blocks,
    failed: (counts.FAIL ?? 0) > 0,
  };
}

function toMarkdown({ title, summary, blocks }) {
  const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const lines = [`# ${title}`, '', summary, ''];
  for (const b of blocks) {
    lines.push(`## ${b.heading}`, '');
    if (b.text) lines.push(b.text, '');
    if (b.table) {
      lines.push(`| ${b.table.cols.join(' | ')} |`, `| ${b.table.cols.map(() => '---').join(' | ')} |`);
      for (const row of b.table.rows) lines.push(`| ${row.map((c) => (c === 'FAIL' ? '**FAIL**' : cell(c))).join(' | ')} |`);
      lines.push('');
    }
    if (b.list) lines.push(...b.list.map((l) => `- ${l}`), '');
  }
  return lines.join('\n');
}

function toHtml({ title, summary, blocks }) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const tone = (c) => /^(FAIL|poor)$|\(poor\)/.test(c) ? 'bad' : /^(WARN|NOT RUN)$|needs work/.test(c) ? 'warn' : /^PASS$|\(good\)/.test(c) ? 'good' : /^MANUAL$/.test(c) ? 'info' : '';
  const score = (c) => /^\d{1,3}$/.test(c) && Number(c) <= 100 ? (Number(c) >= PSI_MIN_SCORE ? 'good' : Number(c) >= 50 ? 'warn' : 'bad') : '';
  const body = blocks.map((b) => [
    `<h2>${esc(b.heading)}</h2>`,
    b.text ? `<p>${esc(b.text)}</p>` : '',
    b.table ? `<table><thead><tr>${b.table.cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${
      b.table.rows.map((r) => `<tr>${r.map((c, i) => `<td class="${b.table.cols[i] === '#' ? '' : tone(c) || score(c)}">${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>` : '',
    b.list ? `<ul>${b.list.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : '',
  ].join('')).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title><style>
body{font:14px/1.45 system-ui,sans-serif;color:#1f2a2a;max-width:1200px;margin:2rem auto;padding:0 1rem}
h1{font-size:1.6rem;color:#126e6e}h2{margin-top:2rem;border-bottom:2px solid #d8ecec;padding-bottom:.3rem}
table{border-collapse:collapse;width:100%}th,td{border:1px solid #d5e2e2;padding:.35rem .5rem;text-align:left;vertical-align:top}
th{background:#e8f3f3}.good{background:#e3f5e8}.warn{background:#fff4d6}.bad{background:#fde2e1;font-weight:600}.info{background:#eef1f6}
</style></head><body><h1>${esc(title)}</h1><p>${esc(summary)}</p>${body}</body></html>`;
}

// ---------------------------------------------------------------- run

if (!PSI_ONLY) {
  phase = 'backups and dependencies';
  checkBackups();
  if (RUN_DEPS) checkDependencies();
  phase = 'uptime, SSL and headers';
  const home = await checkUptime();
  await Promise.all([checkHostRedirect(), checkTls()]);
  checkHeaders(home);
  phase = 'sitemap crawl';
  await checkSitemaps();
  phase = 'redirect sample';
  await checkRedirectSample();
}
// Before the probes: local Lighthouse loads pages from this IP, and the probes are what get it challenged
phase = 'PageSpeed';
if (RUN_PSI) await checkPageSpeed();
// Last: the firewall blocks an IP soon after it requests WordPress paths, which would cut the crawl short
phase = 'exposure probes';
if (!PSI_ONLY) await checkProbes();
if (challenged) {
  for (let i = results.length - 1; i >= 0; i--) {
    if (String(results[i].detail).includes('Vercel firewall challenged')) results.splice(i, 1);
  }
  const onlyProbes = challengedAt.startsWith('exposure probes');
  results.unshift({
    section: 'Run', status: 'WARN', check: `Crawl incomplete: Vercel firewall challenged this IP during ${challengedAt}`,
    detail: onlyProbes
      ? 'Every section above the exposure probes is complete; only the remaining probes are missing. The firewall blocking WordPress-path probes is expected.'
      : 'Results from that step on are partial. Wait about an hour or run from another network; see SOP "If the crawl gets blocked".',
  });
}

const report = buildReport();
console.log(toMarkdown(report));
for (const file of OUT) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, file.endsWith('.html') ? toHtml(report) : toMarkdown(report));
  console.error(`Wrote ${file}`);
}
process.exit(report.failed ? 1 : 0);
