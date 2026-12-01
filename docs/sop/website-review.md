# SOP: Monthly website review

**Site:** https://sunviewwellness.com (Astro 7 + Tailwind, static pages plus one serverless function, hosted on Vercel)
**Cadence:** monthly, first week of the month
**Owner:** Web Developer (currently Daniel Martinez)
**Time:** about 1 hour when nothing is wrong
**Record results in:** `docs/sop/reviews/YYYY-MM.md` (copy the template at the bottom), then post the summary on the recurring ClickUp task "Website Updates & Optimization".

The goal is to catch problems before visitors or Google do. Every check below has a pass line. Anything below it either gets fixed during the review (if it is small and safe) or becomes a ClickUp task with an owner and a date.

The automated report ends with a **"ClickUp checklist: Website Updates & Optimization"** block that maps each of the task's 15 checklist items to the sections that cover it. Items 14 (document) and 15 (prioritise and notify the PM) are always manual; this SOP's section 7 covers them.

---

## 0. Before you start

- `npm ci` in the repo root so `npm audit` reflects the lockfile.
- **Node:** the health script runs on Node 18+, but `npm run build` needs **Node 22.12 or newer** (`engines` in `package.json`). If your machine has Node 20, run Node 22 through npx without installing it:
  ```
  npx -y -p node@22 -c "npm run build"
  ```
  For `npm audit fix` or anything that rewrites `package-lock.json`, also use npm 11 (`npx -y -p node@22 -p npm@11 -c "npm audit fix"`). npm 10 drops the `libc` fields Vercel uses to pick Linux binaries.
- Optional: a free PageSpeed API key in `PSI_API_KEY` (see "Getting a PageSpeed API key" below). Without it the script runs Lighthouse locally in your installed Chrome instead, which is fine (see step 2).

## 1. Run the automated checks

```
npm run health -- --psi --out docs/sop/reviews/YYYY-MM-health.md,docs/sop/reviews/YYYY-MM-health.html
```

This takes 15 to 25 minutes and covers, in this order: backups (git), dependencies (`npm audit`, `npm outdated`, Astro and Node versions), uptime, SSL, security headers, every sitemap URL (about 70, one request at a time) with on-page checks (titles, descriptions, canonicals, alt text, image sizes, viewport, mixed content), phone links and forms, a 40-rule sample of the redirects in `vercel.json`, PageSpeed for the key pages on mobile and desktop, and finally the exposure probes. It exits non-zero if anything FAILs. The `.html` file is the one to attach to ClickUp.

Useful flags: `--psi-only` (just PageSpeed), `--pages /,/admissions/` (subset), `--devices mobile`, `--base http://localhost:4400` (test a local build, see section 8), `--assets` (also check every image, script and stylesheet link).

**If the crawl gets blocked:** Vercel's firewall challenges an IP that sends a burst of requests, and the report will say "Crawl incomplete: Vercel firewall challenged this IP during …". This is the firewall doing its job, not a site problem. It reacts fastest to requests for WordPress paths (`/wp-admin/`, `/wp-login.php`…), so the script runs those probes last; if the challenge happened only during the probes, everything above them in the report is complete. In December 2026 the challenge blocked the whole site for this IP (403) for a while afterwards. Wait it out or use a different network (phone hotspot), and **do not run the script repeatedly back to back**.

## 2. Performance: PageSpeed and Core Web Vitals

The script tests these pages on mobile and desktop:

| Page | What it represents |
| --- | --- |
| `/` | Homepage |
| `/admissions/` | Main lead form |
| `/admissions/insurance/` | Insurance verification |
| `/programs/php/`, `/programs/iop/` | Program pages |
| `/what-we-treat/substance-use/alcohol/` | Substance-use condition template |
| `/what-we-treat/mental-health/depression/` | Mental-health condition template |
| `/therapies/cbt/` | Therapy template |
| `/who-we-treat/young-adults/` | Audience template |
| `/locations/west-palm-beach/` | Location page (map) |
| `/our-team/` | Team grid (photos) |
| `/blog/`, `/blog/what-is-7-oh/` | Blog index and post template |

Edit `KEY_PAGES` in `scripts/site-health.mjs` when the money pages change.

**Pass:** Performance, Accessibility, Best Practices and SEO all **≥ 90** on mobile and desktop for every key page. Core Web Vitals targets: LCP ≤ 2.5 s, INP ≤ 200 ms, CLS ≤ 0.1.

Two kinds of numbers appear in the report:

1. **Real users (p75)**, from the Chrome UX Report over 28 days. This is what Google ranks on. Only filled in when the PageSpeed API is used (with a key) and the page has enough traffic; otherwise "n/a". Also check **Search Console → Core Web Vitals** for any URL group marked "Poor" or "Needs improvement".
2. **Lab scores** from one simulated load. With `PSI_API_KEY` set they come from Google's servers; without it, from Lighthouse 12 running in your local Chrome (the report's PageSpeed section says which, plus the Chrome version and the machine's CPU benchmark). Local and Google numbers differ by a few points, so compare a run with the previous month's run **from the same engine**.

Lab scores move a few points between runs. Only act on a drop of 10+ points or a metric crossing into "needs work", and re-run once before treating it as real. The report's "Diagnostics" lines name the LCP element, any layout-shift culprit and the third-party scripts that blocked the main thread, so start there.

**Google Tag Manager is delayed on purpose.** `src/layouts/Base.astro` loads GTM-NCTDLZMC on the visitor's first interaction (tap, scroll, key press, mouse move) or 3 seconds after the page loads, whichever comes first. Loading it immediately cost 300 to 1,000 ms of main-thread blocking on mobile and kept mobile Performance at 65 to 88. The consent defaults and the `dataLayer` still run immediately, so no events are lost; the trade-off is that a visitor who leaves within 3 seconds without touching the page is not counted in GA4, and the CTM number swap happens up to 3 seconds later (the hard-coded number in the HTML is the main line, so calls are never lost). Do not move the GTM snippet back to a normal `async` load without re-running PageSpeed.

## 3. Uptime, broken pages, forms and CTAs

From the step 1 report:

- Homepage responds 200, server response under 800 ms. `www.` and `http://` redirect to `https://sunviewwellness.com`.
- **Every sitemap URL returns 200.** A non-200 means a page in the sitemap is broken or redirects.
- **Redirect sample is 40/40.** Redirects are hand-maintained in `vercel.json`. Retired WordPress demo posts (`/hello-world/` etc.) answer **410 Gone** on purpose (`src/lib/gone.ts`).
- **Forms and CTAs:** every page has the main phone link `tel:5617861913`, no unexpected `tel:` numbers appear (988, 911 and the listed hotlines are allowed), `/admissions/` and `/for-professionals/` render a form, and `GET /api/lead/` answers 405 (the lead endpoint is alive and only accepts POST).
- **Console errors:** none on the key pages.

By hand:

- **Submit a test lead** on `/admissions/` with an obviously fake name ("TEST - monthly review") and confirm it arrives in CallTrackingMetrics (account 362771). Delete it afterwards. The form posts to our own `/api/lead/` function, which forwards it to the CTM FormReactor with the server-only `CTM_FORMREACTOR_*` variables in Vercel. A failed test lead with a 500 usually means those variables are missing or the reactor key was rotated.
- **Tap the header phone number on a phone:** it must dial (561) 786-1913.
- **Search Console → Pages → "Not indexed"** for new 404s or 5xx since last month.
- **Vercel → Project → Logs** for spikes of 404 or 5xx, and errors from `/api/lead/`.

## 4. Security

### 4a. Dependencies

From the "Dependencies" section of the report (or `npm audit` / `npm outdated` by hand):

- Pass: **zero critical and zero high** vulnerabilities.
- Most dependencies run at build time only; `@astrojs/vercel` and Astro's server runtime also run in the `/api/lead/` function, so treat advisories in those as production.
- If the fix is within the current version range (no `--force`): run it with Node 22 and npm 11 (section 0), rebuild, compare the built pages, and ship it as its own pull request.
- Anything that needs `--force` or a major version bump becomes its own ClickUp task. Do not force-upgrade during the review.

### 4b. Exposed pages

From the "Exposure" section. All must pass:

- `/.env`, `/.env.local`, `/.git/config`, `/.vercel/project.json`, `/package.json` → 404 or 403.
- WordPress paths (`/wp-admin/`, `/wp-login.php`, `/xmlrpc.php`, `/wp-json/…`, `/wp-config.php`) → 403, 404 or 410. The site is not WordPress anymore; bots probing them is normal.

The only server code is `/api/lead/`. If another endpoint or a login is ever added, add it to `PROBES` in `scripts/site-health.mjs` and to this list.

Also check that no secret was committed (the repo is public): `git log -p -S "<first 6 characters of the CTM key>"` must return nothing, and client source material stays in the gitignored paths.

### 4c. Security headers

From the "Headers" section; also run https://securityheaders.com on the homepage and record the grade. Headers are defined in the `headers` block of `vercel.json`.

Required (FAIL if missing): `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`.

Recommended (WARN): `Content-Security-Policy`, and `includeSubDomains` on HSTS. The site loads GTM, GA4, Google Ads, CTM (362771.tctm.co) and Google Maps, so a CSP must ship as `Content-Security-Policy-Report-Only` first and be watched for a few weeks before it is enforced. Only add `includeSubDomains` after confirming every subdomain of sunviewwellness.com serves HTTPS.

### 4d. SSL

- Pass: certificate trusted, **30+ days** until expiry.
- Vercel renews certificates automatically, so under 30 days means renewal is failing. Check Vercel → Settings → Domains.
- Once a quarter, run https://www.ssllabs.com/ssltest/ and record the grade (target A or A+).

## 5. Backups and restore

The site has no database and no uploads: everything that builds it is in git. A backup is the git repository plus Vercel's deployment history. The report's "Backups" section checks the remote, how old `origin/main` is, and whether your clone has uncommitted or unpushed work.

| What | Where | Pass |
| --- | --- | --- |
| Source (pages, images, redirects, headers) | GitHub `elizabeth752/Sunview-Wellness`, plus at least one up-to-date local clone | `main` on GitHub is what is deployed |
| Deployed builds | Vercel → Project → Deployments | Production deployment is recent and Ready; earlier ones are listed (they are the instant rollback) |
| Secrets | `CTM_FORMREACTOR_ENDPOINT` / `CTM_FORMREACTOR_KEY` in Vercel environment variables | Also stored in the team password manager |

**Deploys:** merging to `main` on GitHub deploys production automatically (Vercel Git integration). Every other branch gets a preview deployment, which is behind Vercel login, so PageSpeed and the health script cannot reach previews. Test performance fixes locally (section 8) before merging, and run the live check after the deploy.

**Restore test (once a quarter):** in Vercel → Deployments, open the previous production deployment and confirm "Instant Rollback" is available (do not click it unless needed). Separately, `git clone` the repo into a new folder, `npm ci` and build on Node 22, and confirm it finishes.

## 6. Access review

Tools cannot check this. Confirm that **only current people** have access, **2FA is on**, and **no one has more access than they need**. Remove anyone who has left.

| System | Where to look |
| --- | --- |
| Vercel | Team → Members; Project → Settings → Environment Variables |
| GitHub `elizabeth752/Sunview-Wellness` | Settings → Collaborators; Deploy keys; Secrets |
| Domain registrar and DNS | Account users; domain lock on; auto-renew on; expiry date |
| Google Search Console | Settings → Users and permissions |
| Google Analytics (G-ZKGN4CDZMV) | Admin → Account access management |
| Google Ads (AW-10794150078) | Admin → Access and security |
| Google Tag Manager (GTM-NCTDLZMC) | Admin → User management; Versions → anything published you did not expect |
| CallTrackingMetrics (362771) | Settings → Users; API keys; FormReactor keys |
| Google Cloud (PageSpeed key, if used) | IAM; key restricted to the PageSpeed Insights API |

If someone has left, also rotate any secret they could have seen (the CTM FormReactor key, Vercel tokens).

## 7. Write up and follow up

1. Copy the template below into `docs/sop/reviews/YYYY-MM.md`, fill it in, commit it with the `-health.md` / `-health.html` reports.
2. Fix anything small and safe on the spot (a broken link, a missing redirect, a contrast issue, an in-range `npm audit fix`).
3. For everything else, create a ClickUp task with what failed, the measured value, the target, and a link to the review file.
4. Post a 3 to 5 line summary on the recurring ClickUp task, attach the `.html` report, and tag the PM (checklist items 14 and 15).

**Escalate the same day** (do not wait for the write-up) if: the site or the lead form is down, the phone number is wrong, a page serves something it should not (a `.env`, a login), the SSL certificate is under 7 days, or `npm audit` shows a critical vulnerability with a known exploit in a package the live site or `/api/lead/` uses.

## 8. Testing a fix locally

PageSpeed only tests public URLs and previews are behind Vercel login, so test performance and accessibility fixes on a local production build:

```
npx -y -p node@22 -c "npm run build"
npx -y serve .vercel/output/static -l 4400
npm run health -- --base http://localhost:4400 --psi-only --lighthouse
```

Compare **before and after on the same machine**, not local against live. One known difference: on `http://localhost` the CTM script (loaded by GTM with a protocol-relative URL) comes over plain HTTP, so mobile Best Practices shows 82 ("uses HTTPS") locally. On the live HTTPS site that audit passes.

## Getting a PageSpeed API key

Google gives the anonymous PageSpeed API no quota from most networks. A key is free and adds real-user (CrUX) data to the report.

1. https://console.cloud.google.com → create a project (e.g. "sunview-site-health").
2. APIs & Services → Library → enable **PageSpeed Insights API**.
3. APIs & Services → Credentials → Create credentials → API key. Restrict it to the PageSpeed Insights API.
4. Store it in your password manager. Set it for the session only:
   - PowerShell: `$env:PSI_API_KEY = "..."; npm run health -- --psi`
   - bash: `PSI_API_KEY=... npm run health -- --psi`

Never commit the key.

---

## Review template

```markdown
# Website review YYYY-MM

Reviewer:
Date:
Automated report: docs/sop/reviews/YYYY-MM-health.md (.html attached to ClickUp)

## Summary

## ClickUp checklist
(paste the "ClickUp checklist" block from the report, then fill in the manual items)

## Performance
| Page | Mobile Perf / A11y / BP / SEO | Desktop Perf / A11y / BP / SEO | Mobile LCP | Real users (CWV) |
| --- | --- | --- | --- | --- |
| / |  |  |  |  |
| /admissions/ |  |  |  |  |
| ... |  |  |  |  |

Search Console CWV: Poor __ / Needs improvement __ / Good __ URLs

## Uptime, forms and CTAs
- [ ] Report: sitemap URLs all 200, redirect sample 40/40, forms and CTAs pass, no console errors
- [ ] Test lead received in CTM; header phone dials (561) 786-1913
- [ ] Search Console: no new 404 / 5xx
- [ ] Vercel logs: no 404 / 5xx spikes, no /api/lead/ errors

## Security
- [ ] npm audit: __ critical / __ high
- [ ] Exposure probes all pass
- [ ] Headers: securityheaders.com grade __
- [ ] SSL: __ days left

## Backups
- [ ] GitHub main matches production  - [ ] Vercel rollback available  - [ ] Secrets in password manager
- [ ] Quarterly: clean clone builds

## Access
- [ ] Vercel  - [ ] GitHub  - [ ] Registrar/DNS  - [ ] Search Console  - [ ] GA4  - [ ] Google Ads  - [ ] GTM  - [ ] CTM

## Changes made

## Follow-up tasks
| Issue | Measured | Target | ClickUp task |
| --- | --- | --- | --- |
```
